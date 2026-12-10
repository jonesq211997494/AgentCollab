import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { memberNames } from '../../shared/groups';
import type { GroupSummary, PushMessage } from '../../shared/types';
import type { WeComAppSyncConfig, WeComBotConfig, WeComBotConfigPatch, WeComBotStatus, WeComGroupSyncItem, WeComKnownChat, WeComSyncedGroupRecord, WeComSyncResult } from '../../shared/workbench';
import { DEFAULT_WECOM_API_BASE, deterministicWeComChatId, readCageSshConfig, validateApiUrl, WeComAppApiClient } from './app-api';
import { handleCommand, handleCardEvent, type CommandContext, type CommandHost, type CommandOutput } from './commands';
import { buildGroupCatalogCard, chunkMarkdownForWeCom, formatGroupEvent, formatHistoryReplay } from './formatter';
import { DEFAULT_WS_URL, parseCallback, parseFrame, pingFrame, pushCardFrame, pushFrame, replyCardFrame, replyFrame, subscribeFrame, type Callback, type WeComFrame } from './protocol';

interface BridgeHost extends CommandHost {
  subscribePush(fn: (msg: PushMessage) => void): () => void;
  onStatusChange(status: WeComBotStatus): void;
}
interface Timings { pingIntervalMs: number; reconnectBaseMs: number; reconnectMaxMs: number; ackTimeoutMs: number }
const timings: Timings = { pingIntervalMs: 30_000, reconnectBaseMs: 2_000, reconnectMaxMs: 30_000, ackTimeoutMs: 10_000 };
type Config = WeComBotConfig & { appSync: WeComAppSyncConfig; autoPushCatalog: boolean };
function defaults(): Config {
  return {
    enabled: false, wsUrl: DEFAULT_WS_URL, botId: '', secret: '', chatBindings: {}, pushMode: 'summary',
    pushTurns: true, pushAsks: true, pushTaskStatus: true, allowedUserIds: [], maxMsgChars: 3500,
    autoPushCatalog: true, appSync: { enabled: false, corpId: '', appSecret: '', memberUserIds: [], autoCreateOnGroupChange: true,
      replayHistoryCount: 8, viaCageSsh: Boolean(readCageSshConfig()), apiBaseUrl: DEFAULT_WECOM_API_BASE, groupNamePrefix: '' },
  };
}

function normalize(old: Config, patch: WeComBotConfigPatch): Config {
  const c = { ...old, appSync: { ...old.appSync } };
  const app = patch.appSync;
  if (app) {
    for (const key of ['enabled', 'viaCageSsh', 'autoCreateOnGroupChange'] as const) {
      if (typeof app[key] === 'boolean') c.appSync[key] = app[key];
    }
    for (const key of ['corpId', 'appSecret', 'ownerUserId', 'groupNamePrefix'] as const) {
      if (typeof app[key] === 'string') c.appSync[key] = app[key].trim();
    }
    if (app.clearAppSecret) c.appSync.appSecret = '';
    if (typeof app.apiBaseUrl === 'string') {
      const url = validateApiUrl(app.apiBaseUrl.trim() || DEFAULT_WECOM_API_BASE);
      if (url.search || url.hash) throw new Error('请输入企业微信 API 基地址');
      c.appSync.apiBaseUrl = url.href.replace(/\/$/, '');
    }
    if (app.memberUserIds !== undefined) {
      if (!Array.isArray(app.memberUserIds) || app.memberUserIds.some(id => typeof id !== 'string')) throw new Error('成员应为 UserID 列表');
      c.appSync.memberUserIds = [...new Set(app.memberUserIds.map(id => id.trim()).filter(Boolean))];
    }
    if (Number.isFinite(app.replayHistoryCount)) c.appSync.replayHistoryCount = Math.max(0, Math.min(30, Math.floor(app.replayHistoryCount!)));
  }
  for (const key of ['enabled', 'pushTurns', 'pushAsks', 'pushTaskStatus', 'autoPushCatalog'] as const) {
    if (typeof patch[key] === 'boolean') c[key] = patch[key];
  }
  if (typeof patch.wsUrl === 'string') {
    const url = new URL(patch.wsUrl.trim() || DEFAULT_WS_URL);
    if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('请输入有效的 WebSocket 网关地址');
    c.wsUrl = patch.wsUrl.trim() || DEFAULT_WS_URL;
  }
  if (typeof patch.botId === 'string') c.botId = patch.botId.trim();
  if (patch.clearSecret === true) c.secret = '';
  else if (typeof patch.secret === 'string') c.secret = patch.secret.trim();
  if (Object.hasOwn(patch, 'defaultGroupId')) c.defaultGroupId = patch.defaultGroupId?.trim() || undefined;
  if (patch.pushMode === 'summary' || patch.pushMode === 'full') c.pushMode = patch.pushMode;
  if (Number.isFinite(patch.maxMsgChars)) c.maxMsgChars = Math.max(500, Math.min(3800, Math.floor(patch.maxMsgChars!)));
  if (patch.allowedUserIds !== undefined) {
    if (!Array.isArray(patch.allowedUserIds) || patch.allowedUserIds.some(id => typeof id !== 'string')) throw new Error('白名单应为 UserID 列表');
    c.allowedUserIds = [...new Set(patch.allowedUserIds.map(id => id.trim()).filter(Boolean))];
  }
  // Null prototype: chat IDs come from the network and must only resolve explicit bindings.
  c.chatBindings = Object.create(null);
  for (const [id, group] of Object.entries(patch.chatBindings ?? old.chatBindings)) {
    if (id.trim() && typeof group === 'string' && group.trim()) c.chatBindings[id.trim()] = group.trim();
  }
  return c;
}

type Pending = { finish(error?: Error): void };
type Echo = { groupId: string; text: string; until: number };

export class WeComBridge {
  private config = normalize(defaults(), {});
  private readonly syncedGroups: Record<string, WeComSyncedGroupRecord> = Object.create(null);
  private lastSyncAt?: number;
  private lastSyncError?: string;
  private syncQueue = Promise.resolve();
  private disposed = false;
  private chats: WeComKnownChat[] = [];
  private readonly file: string;
  private readonly timing: Timings;
  private socket?: WebSocket;
  private running = false;
  private authenticated = false;
  private connectedAt?: number;
  private lastInboundAt?: number;
  private lastOutboundAt?: number;
  private lastError?: string;
  private lastDeniedLog = 0;
  private readonly stats = { inboundCount: 0, outboundCount: 0, reconnectCount: 0 };
  private retries = 0;
  private heartbeat?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private pending = new Map<string, Pending>();
  private seen = new Set<string>();
  private echoes: Echo[] = [];
  private outbound = Promise.resolve();
  private commands = new Map<string, Promise<void>>();

  constructor(private readonly dataDir: string, private readonly host: BridgeHost, timing: Partial<Timings> = {}, private readonly appApi = new WeComAppApiClient()) {
    this.timing = { ...timings, ...timing };
    this.file = join(dataDir, 'wecom-bot.json');
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      const config = normalize(this.config, saved.config);
      const chats: WeComKnownChat[] = Array.isArray(saved.knownChats) ? saved.knownChats.filter((c: WeComKnownChat) =>
        c && typeof c.chatId === 'string' && (c.chatType === 'single' || c.chatType === 'group') && Number.isFinite(c.lastSeenAt)) : [];
      this.chats = chats.sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, 50);
      this.config = config;
      for (const [id, record] of Object.entries(saved.syncedGroups ?? {}) as [string, WeComSyncedGroupRecord][]) {
        if (record && typeof record.chatId === 'string' && record.chatId && typeof record.name === 'string' && Number.isFinite(record.syncedAt)) {
          this.syncedGroups[id] = { chatId: record.chatId, name: record.name, syncedAt: record.syncedAt,
            replayedSeq: Number.isFinite(record.replayedSeq) ? record.replayedSeq : undefined };
        }
      }
      this.lastSyncAt = Number.isFinite(saved.lastSyncAt) ? saved.lastSyncAt : undefined;
      this.lastSyncError = typeof saved.lastSyncError === 'string' ? this.safeError(saved.lastSyncError) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.lastError = '无法读取企业微信机器人配置';
    }
    this.updateSubscription();
  }

  private persist(config: Config, chats: WeComKnownChat[]) {
    const knownChats = chats.map(c => ({ ...c, boundGroupId: config.chatBindings[c.chatId] }));
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify({ config, knownChats, syncedGroups: this.syncedGroups,
      lastSyncAt: this.lastSyncAt, lastSyncError: this.lastSyncError }), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
    this.config = config;
    this.chats = knownChats;
  }

  getStatus(): WeComBotStatus {
    const { secret, appSync, ...publicConfig } = this.config;
    const { appSecret, ...publicApp } = appSync;
    return structuredClone({ ...publicConfig, running: this.running, connected: this.socket?.readyState === WebSocket.OPEN,
      authenticated: this.authenticated, hasSecret: Boolean(secret),
      secretMasked: secret.length >= 6 ? `${secret.slice(0, 2)}****${secret.slice(-2)}` : secret ? '****' : undefined,
      knownChats: this.chats, connectedAt: this.connectedAt, lastInboundAt: this.lastInboundAt, lastOutboundAt: this.lastOutboundAt,
      appSync: { ...publicApp, hasAppSecret: Boolean(appSecret), appSecretMasked: appSecret ? '****' : undefined,
        syncedGroups: this.syncedGroups, lastSyncAt: this.lastSyncAt, lastSyncError: this.lastSyncError, cageVpsIp: this.cageVpsIp },
      stats: this.stats, lastError: this.lastError });
  }

  private cageVpsIp = readCageSshConfig()?.vmIp;

  private changed() { this.host.onStatusChange(this.getStatus()); }
  private safeError(error: unknown) {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of [this.config.secret, this.config.appSync.appSecret].filter(Boolean).sort((a, b) => b.length - a.length)) {
      message = message.replaceAll(secret, '****').replaceAll(encodeURIComponent(secret), '****');
    }
    return message.replace(/((?:corpsecret|access_token)=)[^&\s]+/gi, '$1****').slice(0, 500);
  }

  saveConfig(patch: WeComBotConfigPatch): WeComBotStatus {
    const old = this.config;
    const c = normalize(old, patch);
    const changedLogin = old.wsUrl !== c.wsUrl || old.botId !== c.botId || old.secret !== c.secret;
    const restart = changedLogin && this.running;
    this.persist(c, this.chats);
    this.cageVpsIp = readCageSshConfig()?.vmIp;
    this.updateSubscription();
    const disabled = old.enabled && !c.enabled;
    if (this.running && (restart || disabled)) this.stop();
    if (changedLogin) { this.lastError = undefined; this.seen.clear(); }
    if (c.botId && c.secret && !disabled && (restart || (c.enabled && (!old.enabled || changedLogin)))) return this.start();
    this.changed();
    return this.getStatus();
  }

  bindChat(chatId: string, groupId: string | null): WeComBotStatus {
    const id = chatId.trim();
    if (!id) throw new Error('请输入会话 ID');
    const bindings: Record<string, string> = Object.assign(Object.create(null), this.config.chatBindings);
    if (groupId?.trim()) bindings[id] = groupId.trim();
    else delete bindings[id];
    return this.saveConfig({ chatBindings: bindings });
  }

  start(): WeComBotStatus {
    if (this.running) return this.getStatus();
    if (!this.config.botId || !this.config.secret) {
      this.lastError = this.config.appSync.enabled ? undefined : '请先配置 Bot ID 和 Secret';
    } else {
      this.running = true;
      this.retries = 0;
      this.lastError = undefined;
      this.updateSubscription();
      this.connect();
    }
    this.changed();
    return this.getStatus();
  }

  stop(): WeComBotStatus {
    this.running = false;
    clearTimeout(this.reconnect);
    this.updateSubscription();
    const ws = this.socket;
    this.resetConnection();
    ws?.terminate();
    this.changed();
    return this.getStatus();
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }

  private updateSubscription() {
    if (!this.disposed && (this.running || this.config.appSync.enabled)) {
      this.unsubscribe ??= this.host.subscribePush(msg => this.onPush(msg));
    } else {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  }

  private resetConnection() {
    this.socket = undefined;
    this.connectedAt = undefined;
    this.authenticated = false;
    clearTimeout(this.heartbeat);
    for (const ack of this.pending.values()) ack.finish(new Error('连接已关闭'));
  }

  private scheduleReconnect() {
    if (!this.running) return;
    const delay = Math.min(this.timing.reconnectMaxMs, this.timing.reconnectBaseMs * 2 ** this.retries++);
    this.reconnect = setTimeout(() => { this.stats.reconnectCount++; this.connect(); }, delay);
  }

  private connect() {
    let ws: WebSocket;
    try { ws = new WebSocket(this.config.wsUrl, { handshakeTimeout: this.timing.ackTimeoutMs, maxPayload: 2 * 1024 * 1024 }); }
    catch (error) {
      this.lastError = this.safeError(error);
      this.scheduleReconnect();
      this.changed();
      return;
    }
    this.socket = ws;
    const fail = (error: unknown) => {
      if (ws !== this.socket) return;
      this.lastError = this.safeError(error);
      ws.terminate();
    };
    ws.once('open', () => {
      if (ws !== this.socket) return;
      this.connectedAt = Date.now();
      // Mark the socket authenticated while resolving the matching ack. ws can deliver the next callback
      // synchronously in the same read, before a promise continuation has had a chance to run.
      void this.request(ws, subscribeFrame(this.config.botId, this.config.secret), () => {
        if (ws !== this.socket) return;
        this.authenticated = true;
        this.retries = 0;
        this.lastError = undefined;
        const ping = () => {
          this.heartbeat = setTimeout(() => {
            void this.request(ws, pingFrame()).then(() => { if (ws === this.socket) ping(); }, fail);
          }, this.timing.pingIntervalMs);
        };
        ping();
        this.changed();
      }).catch(fail);
      this.changed();
    });
    ws.on('message', raw => {
      if (ws !== this.socket) return;
      const frame = parseFrame(raw.toString());
      if (!frame) return;
      if (typeof frame.errcode === 'number' && frame.headers?.req_id) {
        this.pending.get(frame.headers.req_id)?.finish(frame.errcode === 0 ? undefined : new Error(frame.errmsg || `企业微信返回错误码 ${frame.errcode}`));
      } else if (this.authenticated && (frame.cmd === 'aibot_msg_callback' || frame.cmd === 'aibot_event_callback')) {
        const cb = parseCallback(frame);
        if (cb) this.inbound(ws, cb, frame.cmd === 'aibot_event_callback');
      }
    });
    ws.on('error', fail);
    ws.once('close', () => {
      if (ws !== this.socket) return;
      this.resetConnection();
      this.scheduleReconnect();
      this.changed();
    });
  }

  private request(ws: WebSocket, frame: WeComFrame, onAck?: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      if (ws !== this.socket || ws.readyState !== WebSocket.OPEN) return reject(new Error('连接已关闭'));
      const id = frame.headers!.req_id!;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else { resolve(); onAck?.(); }
      };
      const timer = setTimeout(() => finish(new Error('等待企业微信确认超时')), this.timing.ackTimeoutMs);
      this.pending.set(id, { finish });
      try { ws.send(JSON.stringify(frame), error => { if (error) finish(error); }); }
      catch (error) { finish(new Error(this.safeError(error))); }
    });
  }

  private allowed(cb: Callback) {
    return !this.config.allowedUserIds.length || this.config.allowedUserIds.includes(cb.userId);
  }

  private inbound(ws: WebSocket, cb: Callback, event: boolean) {
    if (event && cb.eventType !== 'enter_chat' && cb.eventType !== 'template_card_event') return;
    if (!this.allowed(cb)) {
      if (Date.now() - this.lastDeniedLog > 60_000) {
        this.lastDeniedLog = Date.now();
        console.warn('[wecom] 已拒绝来自白名单外用户的回调');
      }
      if (!event) this.reply(ws, cb.reqId, '当前用户不在白名单中，请联系管理员。');
      return;
    }
    if (cb.msgId && this.seen.has(cb.msgId)) return;
    const now = Date.now();
    const chat = { chatId: cb.chatId, chatType: cb.chatType, label: cb.userName || cb.userId, lastUserId: cb.userId, lastSeenAt: now };
    try { this.persist(this.config, [chat, ...this.chats.filter(c => c.chatId !== cb.chatId)].slice(0, 50)); }
    catch (error) {
      this.lastError = this.safeError(error);
      if (!event) this.reply(ws, cb.reqId, '会话保存失败，请稍后重试。');
      this.changed();
      return;
    }
    if (cb.msgId) {
      this.seen.add(cb.msgId);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value!);
    }
    this.lastInboundAt = now;
    this.stats.inboundCount++;
    this.changed();
    if (event && cb.eventType === 'enter_chat') {
      void this.host.listGroups().then(async groups => {
        if (!groups.length || ws !== this.socket || !this.allowed(cb)) return;
        const catalog = buildGroupCatalogCard(groups, this.config.chatBindings[cb.chatId] ?? this.config.defaultGroupId, this.syncedIds());
        await this.deliverCatalog(ws, cb.chatId, catalog, cb.reqId);
      }).catch(error => { if (ws === this.socket) { this.lastError = this.safeError(error); this.changed(); } });
      return;
    }

    // Keep /bind, subsequent messages and approvals in arrival order for each chat.
    // A slow Cage lookup or disk operation must not consume WeCom's 5s passive reply window.
    let deferred = false;
    const timer = setTimeout(() => {
      deferred = true;
      this.reply(ws, cb.reqId, '已收到，正在处理。结果会发到当前会话。');
    }, 3000);
    const work = (this.commands.get(cb.chatId) ?? Promise.resolve()).then(async () => {
      if (ws !== this.socket || !this.authenticated || !this.allowed(cb)) return;
      let result: CommandOutput;
      try {
        const syncedIds = () => this.syncedIds();
        const ctx: CommandContext = {
          groupId: this.config.chatBindings[cb.chatId] ?? this.config.defaultGroupId,
          get syncedGroupIds() { return syncedIds(); },
          replayHistoryCount: this.config.appSync.replayHistoryCount,
          syncGroups: () => this.syncGroups(), replayHistory: (group, count) => this.history(group, count),
          bind: group => this.bindChat(cb.chatId, group), recordEcho: (id, text) => this.recordEcho(id, text),
          checkActive: () => {
            if (ws !== this.socket || !this.authenticated || !this.allowed(cb)) throw new Error('会话已关闭或权限已更改');
          },
        };
        result = event ? await handleCardEvent(this.host, ctx, cb.eventKey ?? '') : await handleCommand(this.host, ctx, cb.text);
      } catch (error) { result = `处理失败：${this.safeError(error)}`; }
      if (ws !== this.socket || !this.authenticated || !this.allowed(cb)) return;
      clearTimeout(timer);
      const { text, card, followUpChunks } = typeof result === 'string' ? { text: result, card: undefined, followUpChunks: undefined } : result;
      const chunks = chunkMarkdownForWeCom(text, this.config.maxMsgChars);
      if (!deferred) this.reply(ws, cb.reqId, chunks.shift()!);
      chunks.push(...(followUpChunks ?? []));
      if (chunks.length || card) this.background(async () => {
        if (ws !== this.socket || !this.allowed(cb)) return;
        await this.sendChunks(cb.chatId, chunks);
        // Commands already supplied the complete Markdown catalog, including entries beyond the six-button cap.
        if (card) {
          try { await this.request(ws, pushCardFrame(cb.chatId, cb.chatType, card)); this.sent(); }
          catch { /* The text response above is the fallback for clients that reject cards. */ }
        }
      });
    }).catch(error => {
      if (ws === this.socket) { this.lastError = this.safeError(error); this.changed(); }
    }).finally(() => {
      clearTimeout(timer);
      if (this.commands.get(cb.chatId) === work) this.commands.delete(cb.chatId);
    });
    this.commands.set(cb.chatId, work);
  }

  private reply(ws: WebSocket, reqId: string, text: string) {
    if (ws !== this.socket || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(replyFrame(reqId, text)), error => {
      if (ws !== this.socket) return;
      if (error) this.lastError = this.safeError(error);
      else { this.stats.outboundCount++; this.lastOutboundAt = Date.now(); }
      this.changed();
    });
  }

  private recordEcho(groupId: string, text: string) {
    const now = Date.now();
    this.echoes = this.echoes.filter(e => e.until > now);
    const entry = { groupId, text, until: now + 15_000 };
    this.echoes.push(entry);
    return () => { this.echoes = this.echoes.filter(e => e !== entry); };
  }

  private consumeEcho(groupId: string, text: string) {
    this.echoes = this.echoes.filter(e => e.until > Date.now());
    // 匹配到的目录规则放在 group.message 的 context 里，不改消息原文；老版本把规则接在原文后面，也认
    const i = this.echoes.findIndex(e => e.groupId === groupId && (text === e.text || text.startsWith(`${e.text}\n\n项目规则\n`)));
    if (i < 0) return false;
    this.echoes.splice(i, 1);
    return true;
  }

  private targets(groupId: string) {
    const bound = Object.keys(this.config.chatBindings).filter(id => this.config.chatBindings[id] === groupId);
    if (bound.length || this.config.defaultGroupId !== groupId) return bound;
    return this.chats.filter(c => !this.config.chatBindings[c.chatId]).map(c => c.chatId);
  }

  private enqueue(job: () => Promise<void>) {
    const next = this.outbound.then(job);
    this.outbound = next.catch(() => {});
    return next;
  }

  private background(job: () => Promise<void>) {
    void this.enqueue(job).catch(error => {
      if (!this.disposed) { this.lastError = this.safeError(error); this.changed(); }
    });
  }

  private sent() {
    this.stats.outboundCount++;
    this.lastOutboundAt = Date.now();
    this.changed();
  }

  private async sendToChat(id: string, chunk: string, groupId?: string) {
    let failure: unknown = new Error('企业微信尚未连接或认证');
    if (this.disposed) throw failure;
    if (this.socket && this.authenticated) {
      const type = this.chats.find(c => c.chatId === id)?.chatType ?? 'group';
      try { await this.request(this.socket, pushFrame(id, type, chunk)); this.sent(); return; }
      catch (error) { failure = error; }
    }
    const group = groupId ?? this.config.chatBindings[id];
    if (this.disposed || !this.config.appSync.enabled || !group || this.syncedGroups[group]?.chatId !== id) throw failure;
    await this.appApi.sendAppChatMarkdown(this.config.appSync, id, chunk);
    this.sent();
  }

  private async sendChunks(id: string, chunks: string[], groupId?: string) {
    for (const chunk of chunks) {
      await this.sendToChat(id, chunk, groupId);
    }
  }

  private onPush(msg: PushMessage) {
    if (!this.authenticated && !this.config.appSync.enabled) return;
    if (msg.kind !== 'groupEvents' && !(msg.kind === 'groupNotice' && msg.level === 'alert')) return;
    const ids = this.targets(msg.groupId);
    if (!ids.length) return;
    const events = msg.kind === 'groupEvents' ? msg.events.filter(e => {
      if (e.type === 'group.message') return Boolean(e.from) || !this.consumeEcho(msg.groupId, e.text);
      return e.type === 'turn.end' || e.type === 'ask' || e.type === 'group.task' || e.type === 'result';
    }) : [];
    if (!events.length && msg.kind !== 'groupNotice') return;
    this.background(async () => {
      const { config } = await this.host.getGroup(msg.groupId);
      const names = memberNames(config.members, id => this.host.nameOf(id));
      const texts = msg.kind === 'groupNotice' ? [this.config.pushTaskStatus && `**⚠️【${config.name}】${msg.title}**\n${msg.body}`] :
        events.map(e => formatGroupEvent(e, config.name, names, this.config));
      for (const text of texts) {
        if (!text) continue;
        const chunks = chunkMarkdownForWeCom(text, this.config.maxMsgChars);
        for (const id of ids) {
          try {
            for (const chunk of chunks) {
              if (!this.targets(msg.groupId).includes(id)) break;
              await this.sendToChat(id, chunk, msg.groupId);
            }
          }
          catch (error) {
            this.lastError = this.safeError(error);
            this.changed();
          }
        }
      }
    });
  }

  private syncedIds() { return new Set(Object.keys(this.syncedGroups)); }

  private async deliverCatalog(ws: WebSocket, id: string, catalog: ReturnType<typeof buildGroupCatalogCard>, reqId?: string) {
    const type = this.chats.find(c => c.chatId === id)?.chatType ?? 'group';
    if (catalog.card) {
      try {
        await this.request(ws, reqId ? replyCardFrame(reqId, catalog.card) : pushCardFrame(id, type, catalog.card));
        this.sent();
        return;
      } catch (error) { if (ws !== this.socket) throw error; }
    }
    const chunks = chunkMarkdownForWeCom(catalog.markdown, this.config.maxMsgChars);
    if (reqId && chunks.length) this.reply(ws, reqId, chunks.shift()!);
    await this.sendChunks(id, chunks);
  }

  private async history(groupId: string, count = this.config.appSync.replayHistoryCount || 8, afterSeq?: number) {
    const detail = await this.host.getGroup(groupId);
    const names = memberNames(detail.config.members, id => this.host.nameOf(id));
    return formatHistoryReplay(afterSeq === undefined ? detail : { ...detail, events: detail.events.filter(e => e.seq > afterSeq) }, names, count, this.config);
  }

  async replayHistory(groupId: string, opts: { chatId?: string; count?: number } = {}) {
    try {
      const chatId = opts.chatId?.trim() || this.syncedGroups[groupId]?.chatId || this.targets(groupId)[0] || this.chats[0]?.chatId;
      if (!chatId) throw new Error('尚无可用会话，请先同步项目组或绑定企业微信会话。');
      const replay = await this.history(groupId, opts.count);
      await this.enqueue(() => this.sendChunks(chatId, replay.chunks, groupId));
      return { ok: true, count: replay.count };
    } catch (error) { return { ok: false, count: 0, error: this.safeError(error) }; }
  }

  getEgressIp(viaCageSsh = this.config.appSync.viaCageSsh) { return this.appApi.probeEgressIp(viaCageSsh); }

  syncGroups(opts: { groupId?: string; replayHistory?: boolean } = {}): Promise<WeComSyncResult> {
    // Manual syncs and lifecycle hooks share one order, including ownership of the replay cursor.
    const next = this.syncQueue.then(() => this.runSync(opts));
    this.syncQueue = next.then(() => {}, () => {});
    return next;
  }

  private async syncAppGroup(group: GroupSummary, cfg: WeComAppSyncConfig, replayHistory: boolean): Promise<WeComGroupSyncItem> {
    const old = this.syncedGroups[group.id];
    const name = ((cfg.groupNamePrefix || '') + group.name).slice(0, 50);
    let chatId = old?.chatId || deterministicWeComChatId(group.id);
    let action: WeComGroupSyncItem['action'] = 'updated';
    if (!old) {
      const created = await this.appApi.createAppChat(cfg, { chatid: chatId, name, owner: cfg.ownerUserId, userlist: cfg.memberUserIds });
      chatId = created.chatId;
      action = created.alreadyExisted ? 'adopted' : 'created';
    }
    if (action !== 'created') await this.appApi.updateAppChat(cfg, { chatid: chatId, name });

    const record = { ...old, chatId, name, syncedAt: Date.now() };
    this.syncedGroups[group.id] = record;
    this.config.chatBindings[chatId] = group.id;
    const chat: WeComKnownChat = { chatId, chatType: 'group', label: name, lastSeenAt: record.syncedAt };
    this.persist(this.config, [chat, ...this.chats.filter(c => c.chatId !== chatId)].slice(0, 50));

    const item: WeComGroupSyncItem = { groupId: group.id, groupName: group.name, action, chatId };
    if (replayHistory && cfg.replayHistoryCount > 0) {
      const replay = await this.history(group.id, cfg.replayHistoryCount, record.replayedSeq);
      await this.enqueue(() => this.sendChunks(chatId, replay.chunks, group.id));
      item.replayedCount = replay.count;
      if (replay.lastSeq !== undefined) {
        record.replayedSeq = replay.lastSeq;
        this.persist(this.config, this.chats);
      }
    }
    return item;
  }

  private async runSync(opts: { groupId?: string; replayHistory?: boolean }): Promise<WeComSyncResult> {
    const items: WeComSyncResult['items'] = [];
    let error: string | undefined;
    try {
      if (this.disposed) throw new Error('企业微信桥接已关闭');
      const groups = (await this.host.listGroups()).filter(g => opts.groupId === undefined || g.id === opts.groupId);
      if (opts.groupId && !groups.length) throw new Error('找不到指定的项目组。');
      const cfg = this.config.appSync;
      if (cfg.enabled) {
        if (!cfg.corpId || !cfg.appSecret || cfg.memberUserIds.length < 2) throw new Error('请配置企业 ID、自建应用 Secret 和至少 2 个不同的成员 UserID。');
        for (const group of groups) {
          try { items.push(await this.syncAppGroup(group, cfg, opts.replayHistory !== false)); }
          catch (err) {
            error = this.safeError(err);
            items.push({ groupId: group.id, groupName: group.name, chatId: this.syncedGroups[group.id]?.chatId, action: 'failed', error });
          }
        }
      } else {
        const ws = this.socket;
        if (!ws || !this.authenticated) throw new Error('请先连接企业微信机器人，或开启自建应用自动建群。');
        if (!this.chats.length) throw new Error('尚无已知会话，请先在企业微信中打开机器人并发送消息。');
        const singles = this.chats.filter(c => c.chatType === 'single');
        for (const chat of singles.length ? singles : this.chats) {
          const catalog = buildGroupCatalogCard(groups, this.config.chatBindings[chat.chatId], this.syncedIds());
          try { await this.deliverCatalog(ws, chat.chatId, catalog); }
          catch (err) { error = this.safeError(err); }
        }
        for (const g of groups) items.push({ groupId: g.id, groupName: g.name, action: error ? 'failed' : 'catalog', error });
      }
    } catch (err) { error = this.safeError(err); }
    this.lastSyncAt = Date.now();
    this.lastSyncError = error;
    try { this.persist(this.config, this.chats); }
    catch (err) { error = this.lastSyncError = this.safeError(err); }
    this.changed();
    return { ok: !error, items, summary: error ? `同步出错：${error}` : `已同步 ${items.length} 个项目组${this.config.appSync.enabled ? '到企业微信' : '的目录'}。`, error };
  }

  onGroupChanged(kind: 'created' | 'updated' | 'deleted', groupId: string) {
    const report = (err: unknown) => {
      this.lastSyncError = this.safeError(err);
      this.changed();
    };
    if (kind === 'deleted') {
      this.syncQueue = this.syncQueue.then(() => {
        delete this.syncedGroups[groupId];
        for (const [chat, group] of Object.entries(this.config.chatBindings)) if (group === groupId) delete this.config.chatBindings[chat];
        this.persist(this.config, this.chats);
        this.changed();
      }).catch(report);
    } else if (this.config.appSync.enabled && this.config.appSync.autoCreateOnGroupChange) {
      void this.syncGroups({ groupId, replayHistory: kind === 'created' }).catch(report);
    }
    const ws = this.socket;
    if (ws && this.authenticated && this.config.autoPushCatalog) {
      void this.syncQueue.then(async () => {
        if (ws !== this.socket || !this.config.autoPushCatalog) return;
        const groups = await this.host.listGroups();
        for (const chat of this.chats.filter(c => c.chatType === 'single')) {
          try { await this.deliverCatalog(ws, chat.chatId, buildGroupCatalogCard(groups, this.config.chatBindings[chat.chatId], this.syncedIds())); }
          catch (err) { report(err); }
        }
      }).catch(report);
    }
  }

  async testPush(chatId?: string, text?: string): Promise<{ ok: boolean; error?: string }> {
    const ws = this.socket;
    if (!this.authenticated || !ws) return { ok: false, error: '企业微信尚未连接或认证' };
    const id = chatId?.trim() || Object.keys(this.config.chatBindings)[0] || this.chats[0]?.chatId;
    if (!id) return { ok: false, error: '尚无可用会话，请先在企业微信中给机器人发消息。' };
    try {
      const chunks = chunkMarkdownForWeCom(text?.trim() || '✅ AgentCollab 企业微信测试推送', this.config.maxMsgChars);
      await this.enqueue(() => this.sendChunks(id, chunks));
      return { ok: true };
    } catch (error) { return { ok: false, error: this.safeError(error) }; }
  }
}
