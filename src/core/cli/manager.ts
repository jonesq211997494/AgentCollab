// 「CLI」一栏的后端：管理 CLI 窗口（每个窗口是 agent 的一个会话）。
// - 终端：在伪终端里运行 CLI 的交互界面，屏幕随时存下来；关掉程序再打开，先显示上次的屏幕，点一下用 --resume 接着那个会话。
// - 会话窗口：发消息时用非交互的方式（和协作里一样）接着同一个会话回答，看得到思考和工具调用；记录从 CLI 自己的会话文件读。
// - 同一个会话不能两边同时写：终端里的 CLI 在运行时，会话窗口不能发消息（参考 orca 的做法）。
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  CLI_COLS,
  CLI_ROWS,
  canUseTerminal,
  defaultCliTitle,
  firstLine,
  type CliAttach,
  type CliCarry,
  type CliHistoryList,
  type CliHistoryQuery,
  type CliMessage,
  type CliPart,
  type CliTranscript,
  type CliView,
  type CliWindow,
  type CliWindowInput,
  type CliWindowPatch,
} from '../../shared/cli';
import type { AgentEvent, AgentId, FolderInfo, NativeAgentId, PermissionLevel, PushMessage, RunEvent, RunEventBody, Settings, UsageLimit } from '../../shared/types';
import { carryText, charsText } from '../../shared/accounts';
import type { CarryResult } from '../accounts';
import type { AgentDriver, AgentRunResult } from '../agents/types';
import type { HandoffStyle } from '../handoff';
import { mergeDelta } from '../engine/events';
import { which } from '../process';
import { redactDeep, redactText } from '../secrets';
import { CliStore } from '../store';
import { errorMessage, newId, truncate } from '../util';
import { plainText, sessionFromOutput, terminalArgs } from './commands';
import { stat } from 'node:fs/promises';
import { HistoryCache, findNewCodexSession, findSessionFile, isSessionId, readTranscript, scanHistory, summarizeFile, type HistoryEnv } from './history';
import { TermSession } from './pty';

/** AppService 提供给 CLI 窗口用的东西 */
export interface CliHost {
  settings(): Settings;
  push(msg: PushMessage): void;
  /** agent 添加了没有；没有就抛出说明 */
  requireKnownAgent(id: AgentId): void;
  /** agent 能不能用（装好了没有）；不能用时抛出说明 */
  checkAgentsUsable(ids: AgentId[]): Promise<AgentId[]>;
  driverFor(id: AgentId): AgentDriver | undefined;
  nameOf(id: AgentId): string;
  /** 运行这个 agent 用的环境变量（基础环境加上「登录与 API」里设置的，再加上现在用的账号的配置目录） */
  agentEnv(id: AgentId): Promise<NodeJS.ProcessEnv>;
  /**
   * 接着会话之前把会话记录带到现在的账号里（换过账号时；能精简就精简）。
   * 接不上时 resume 为 false：开新会话，把 handoff（原来对话的精简记录）带上
   */
  prepareResume?(id: AgentId, sessionId: string, cwd: string, style?: HandoffStyle): Promise<CarryResult>;
  /** 现在用的账号（multi：登录了不止一个账号） */
  accountOf?(id: AgentId): { id: string; name: string; multi: boolean } | undefined;
  /** 会话窗口里碰到额度上限：记下来；打开了「自动换账号」就换号，返回换过去的账号（用它重发这条消息） */
  onChatLimit?(id: AgentId, accountId: string, limit: UsageLimit): Promise<{ id: string; name: string } | undefined>;
  /** 要从屏幕和记录里抹掉的密钥 */
  secretValues(ids: AgentId[]): string[];
  /** 原生适配的那家要运行的命令（「高级设置」里填了路径就用那个） */
  nativeCommand(id: NativeAgentId): string;
  inspectFolder(path: string): Promise<FolderInfo>;
  flushMs: number;
  /** 找三家会话文件用的用户目录（测试时换成临时目录，不去读真实的会话） */
  home?: string;
}

/** 会话窗口里的回合都用这个参与者编号 */
const PID = 'cli';
const PERMISSIONS: PermissionLevel[] = ['read', 'edit', 'full'];
const VIEWS: CliView[] = ['terminal', 'chat'];
/** 输出停下来这么久之后存一次屏幕；一直有输出时最多隔这么久存一次 */
const SAVE_IDLE_MS = 1500;
const SAVE_MAX_MS = 8000;
/** 一次最多送进终端这么多字符（粘贴大段文字也够用） */
const MAX_INPUT = 256 * 1024;

interface ChatTurn {
  controller: AbortController;
  turnId: string;
  startedAt: number;
  /** 这一轮到现在为止的事件（界面中途打开时补上） */
  events: RunEvent[];
  done: Promise<void>;
}

interface Live {
  term?: TermSession;
  /** 第几次启动终端 */
  gen: number;
  termStartedAt?: number;
  /** 最近的输出（找会话编号用） */
  recent: string;
  saveTimer?: NodeJS.Timeout;
  firstDirtyAt?: number;
  saving?: Promise<void>;
  detectTimer?: NodeJS.Timeout;
  chat?: ChatTurn;
  /** 会话窗口事件：已经用过的最大编号（第一次用时从磁盘读） */
  seq?: number;
  buffer: RunEventBody[];
  flushTimer?: NodeJS.Timeout;
}

const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.trim().slice(0, max) : '');

export class CliManager {
  private readonly store: CliStore;
  private readonly windows = new Map<string, CliWindow>();
  private readonly lives = new Map<string, Live>();
  private readonly cache = new HistoryCache();
  private ready?: Promise<void>;

  constructor(
    dataDir: string,
    private readonly host: CliHost,
  ) {
    this.store = new CliStore(dataDir);
  }

  /** 读出所有窗口；上次退出时还在运行的终端标成已退出，在处理的消息标成没在处理 */
  init(): Promise<void> {
    this.ready ??= (async () => {
      await this.store.init();
      for (const w of await this.store.list()) {
        if (!w?.id || typeof w.agent !== 'string') continue;
        const fixed: CliWindow = {
          ...w,
          view: VIEWS.includes(w.view) ? w.view : 'terminal',
          permission: PERMISSIONS.includes(w.permission) ? w.permission : 'edit',
          term: w.term === 'running' ? 'exited' : (w.term ?? 'none'),
          busy: false,
          hasScreen: Boolean(w.hasScreen),
        };
        if (fixed.limit && typeof fixed.limit.prompt !== 'string') delete fixed.limit;
        if (fixed.carry && (typeof fixed.carry.stats?.after !== 'number' || (fixed.carry.how !== 'resume' && fixed.carry.how !== 'handoff'))) delete fixed.carry;
        this.windows.set(w.id, fixed);
        if (w.term === 'running' || w.busy) await this.store.saveMeta(fixed);
      }
    })();
    return this.ready;
  }

  private live(id: string): Live {
    let l = this.lives.get(id);
    if (!l) {
      l = { gen: 0, recent: '', buffer: [] };
      this.lives.set(id, l);
    }
    return l;
  }

  private get(id: string): CliWindow {
    const w = this.windows.get(String(id ?? ''));
    if (!w) throw new Error('找不到这个 CLI 窗口（可能已经被删除）');
    return w;
  }

  private async save(w: CliWindow, touch = true): Promise<void> {
    if (touch) w.updatedAt = Date.now();
    if (!this.windows.has(w.id)) return;
    this.host.push({ kind: 'cliWindow', window: { ...w } });
    await this.store.saveMeta({ ...w });
  }

  /** 有窗口在用这个 agent（终端在运行，或者有消息在处理） */
  usesAgent(agent: AgentId): boolean {
    for (const [id, l] of this.lives) if ((l.term?.running || l.chat) && this.windows.get(id)?.agent === agent) return true;
    return false;
  }

  /** 正在运行的终端和正在处理的消息 */
  get activeCount(): number {
    let n = 0;
    for (const l of this.lives.values()) if (l.term?.running || l.chat) n++;
    return n;
  }

  // ---------------- 窗口 ----------------

  async list(): Promise<CliWindow[]> {
    await this.init();
    return [...this.windows.values()].map((w) => ({ ...w })).sort((a, b) => b.createdAt - a.createdAt);
  }

  async create(input: CliWindowInput): Promise<CliWindow> {
    await this.init();
    const i = (input && typeof input === 'object' ? input : {}) as Partial<CliWindowInput>;
    const agent = typeof i.agent === 'string' ? i.agent : '';
    if (!agent) throw new Error('请选一个 agent');
    this.host.requireKnownAgent(agent);
    const view: CliView = VIEWS.includes(i.view as CliView) ? (i.view as CliView) : 'terminal';
    if (view === 'terminal' && !canUseTerminal(agent)) {
      throw new Error(`只有 Claude Code、Codex CLI、Gemini CLI 能在终端里打开，${this.host.nameOf(agent)} 请用会话窗口`);
    }
    const sessionId = i.sessionId === undefined || i.sessionId === '' ? undefined : String(i.sessionId);
    if (sessionId !== undefined && !isSessionId(sessionId)) throw new Error('会话编号不对');
    if (sessionId) {
      const have = [...this.windows.values()].find((w) => w.agent === agent && w.sessionId === sessionId);
      if (have) return { ...have };
    }
    const cwdRaw = clean(i.cwd, 4096);
    if (!cwdRaw) throw new Error('请选择工作目录');
    const folder = await this.host.inspectFolder(cwdRaw);
    if (!folder.exists) throw new Error(`文件夹不存在：${folder.path}`);
    if (!folder.isDir) throw new Error(`这不是文件夹：${folder.path}`);
    const agentName = this.host.nameOf(agent);
    const title = clean(i.title, 80);
    const model = clean(i.model, 200);
    const now = Date.now();
    const w: CliWindow = {
      id: newId('cli'),
      agent,
      agentName,
      cwd: folder.path,
      title: title || defaultCliTitle(agentName, folder.path),
      ...(title ? { titled: true } : {}),
      view,
      ...(sessionId ? { sessionId, sessionFrom: 'history' as const } : {}),
      permission: PERMISSIONS.includes(i.permission as PermissionLevel) ? (i.permission as PermissionLevel) : 'edit',
      ...(model ? { model } : {}),
      createdAt: now,
      updatedAt: now,
      term: 'none',
      hasScreen: false,
      busy: false,
    };
    this.windows.set(w.id, w);
    await this.save(w, false);
    // 从历史会话打开的：标题换成会话里的（你起的名字，或者第一句话）
    if (sessionId && !title && canUseTerminal(agent)) {
      void this.host
        .agentEnv(agent)
        .then((env) => this.refreshTitle(w, env))
        .catch(() => undefined);
    }
    return { ...w };
  }

  async update(id: string, patch: CliWindowPatch): Promise<CliWindow> {
    await this.init();
    const w = this.get(id);
    const p = (patch && typeof patch === 'object' ? patch : {}) as CliWindowPatch;
    if (p.title !== undefined) {
      const t = clean(p.title, 80);
      w.title = t || defaultCliTitle(w.agentName, w.cwd);
      if (t) w.titled = true;
      else delete w.titled;
    }
    if (p.view !== undefined) {
      if (!VIEWS.includes(p.view)) throw new Error('不认识的窗口模式');
      if (p.view === 'terminal' && !canUseTerminal(w.agent)) throw new Error(`${w.agentName} 不能在终端里打开，只能用会话窗口`);
      w.view = p.view;
    }
    if (p.permission !== undefined) {
      if (!PERMISSIONS.includes(p.permission)) throw new Error('不认识的权限');
      w.permission = p.permission;
    }
    if (p.model !== undefined) {
      const m = clean(p.model, 200);
      if (m) w.model = m;
      else delete w.model;
    }
    if (p.clearLimit) delete w.limit;
    if (p.clearCarry) delete w.carry;
    await this.save(w, false);
    return { ...w };
  }

  async remove(id: string): Promise<void> {
    await this.init();
    const w = this.windows.get(String(id ?? ''));
    if (!w) return;
    const l = this.lives.get(w.id);
    this.windows.delete(w.id);
    if (l) {
      if (l.saveTimer) clearTimeout(l.saveTimer);
      if (l.detectTimer) clearTimeout(l.detectTimer);
      if (l.flushTimer) clearTimeout(l.flushTimer);
      l.chat?.controller.abort();
      const term = l.term;
      if (term) {
        term.dispose();
        await Promise.race([term.exited, new Promise((r) => setTimeout(r, 4000))]);
      }
      await l.chat?.done.catch(() => undefined);
      await l.saving?.catch(() => undefined);
      this.lives.delete(w.id);
    }
    await this.store.remove(w.id);
    this.host.push({ kind: 'cliWindowDeleted', id: w.id });
  }

  // ---------------- 终端 ----------------

  private onTermData(w: CliWindow, l: Live, gen: number, data: string, seq: number): void {
    if (!this.windows.has(w.id) || l.gen !== gen) return;
    this.host.push({ kind: 'cliData', id: w.id, gen, seq, data });
    l.recent = (l.recent + data).slice(-8000);
    if (w.agent === 'codex' && !w.sessionId && canUseTerminal(w.agent)) {
      const sid = sessionFromOutput(w.agent, l.recent);
      if (sid) void this.setSession(w, sid, 'detected');
    }
    this.scheduleSave(w, l);
  }

  /** 输出停下来一会儿就存一次屏幕（一直有输出时也隔一段时间存一次），程序意外退出时也不会全丢 */
  private scheduleSave(w: CliWindow, l: Live): void {
    const now = Date.now();
    l.firstDirtyAt ??= now;
    if (l.saveTimer) clearTimeout(l.saveTimer);
    const wait = Math.max(0, Math.min(SAVE_IDLE_MS, l.firstDirtyAt + SAVE_MAX_MS - now));
    l.saveTimer = setTimeout(() => void this.saveScreen(w, l), wait);
  }

  private saveScreen(w: CliWindow, l: Live): Promise<void> {
    if (l.saveTimer) {
      clearTimeout(l.saveTimer);
      l.saveTimer = undefined;
    }
    l.firstDirtyAt = undefined;
    const term = l.term;
    if (!term) return l.saving ?? Promise.resolve();
    const prev = l.saving ?? Promise.resolve();
    const job = prev
      .then(() => term.savedScreen())
      .then(async (screen) => {
        if (!this.windows.has(w.id)) return;
        const secrets = this.host.secretValues([w.agent]);
        await this.store.writeScreen(w.id, secrets.length ? redactText(screen, secrets) : screen);
        if (!w.hasScreen) {
          w.hasScreen = true;
          await this.save(w, false);
        }
      })
      .catch((e: unknown) => console.error('[cli] 存屏幕失败', e));
    l.saving = job;
    return job;
  }

  private async setSession(w: CliWindow, sessionId: string, from: NonNullable<CliWindow['sessionFrom']>): Promise<void> {
    if (!isSessionId(sessionId) || w.sessionId === sessionId) return;
    w.sessionId = sessionId;
    w.sessionFrom = from;
    await this.save(w, false);
  }

  private historyEnv(env: NodeJS.ProcessEnv): HistoryEnv {
    return { home: this.host.home ?? homedir(), env };
  }

  /** 找刚开的 Codex 会话：开头一分钟每 3 秒找一次，之后每 15 秒，找到了或者终端退出了就停 */
  private watchCodexSession(w: CliWindow, l: Live, env: NodeJS.ProcessEnv): void {
    const started = l.termStartedAt ?? Date.now();
    const gen = l.gen;
    const tick = async () => {
      l.detectTimer = undefined;
      if (!this.windows.has(w.id) || w.sessionId || l.gen !== gen) return;
      const taken = new Set([...this.windows.values()].filter((x) => x.agent === 'codex' && x.sessionId).map((x) => x.sessionId!));
      const sid = await findNewCodexSession(this.historyEnv(env), w.cwd, started, taken).catch(() => undefined);
      if (sid) {
        await this.setSession(w, sid, 'detected');
        return;
      }
      if (!l.term?.running) return;
      l.detectTimer = setTimeout(() => void tick(), Date.now() - started < 60_000 ? 3000 : 15_000);
    };
    l.detectTimer = setTimeout(() => void tick(), 3000);
  }

  async start(id: string, cols: number, rows: number): Promise<CliAttach> {
    await this.init();
    const w = this.get(id);
    const l = this.live(w.id);
    if (l.term?.running) return this.attach(id);
    const agent = w.agent;
    if (!canUseTerminal(agent)) throw new Error(`${w.agentName} 不能在终端里打开，只能用会话窗口`);
    if (l.chat) throw new Error('会话窗口里还有一条消息在处理。等它处理完（或者先停止），再打开终端');
    this.host.requireKnownAgent(agent);
    const env = await this.host.agentEnv(agent);
    const command = this.host.nativeCommand(agent);
    const resolved = which(command, env);
    if (!resolved) throw new Error(`找不到 ${command} 命令。请先安装 ${w.agentName}（「设置 → Agent 管理」可以一键安装），或者在「高级设置」里填它的路径`);
    const model = w.model || this.host.settings().agents[agent]?.model?.trim() || undefined;

    // 换过账号：会话记录跟到现在的账号里（Claude Code 复制过去，较早的工具输出精简掉）；
    // 接不上就开新会话，把原来对话的精简记录当第一条消息发给它
    let accountNote: string | undefined;
    let firstPrompt: string | undefined;
    if (w.sessionId && this.host.prepareResume) {
      const prep = await this.host.prepareResume(agent, w.sessionId, w.cwd, 'terminal');
      if (!prep.resume) {
        firstPrompt = prep.handoff?.text;
        accountNote = prep.handoff
          ? `换了账号，${w.agentName} 接不上之前的会话：开了一个新会话，把之前对话的精简记录（约 ${charsText(prep.handoff.stats.after)}）当第一条消息发给了它。`
          : `换了账号，${w.agentName} 接不上之前的会话，开了一个新会话。`;
        w.sessionId = undefined;
        w.sessionFrom = undefined;
      } else if (prep.stats) accountNote = `换到「${prep.to ?? '现在的账号'}」接着这个会话：${carryText(prep.stats)}。`;
    }
    const acc = this.host.accountOf?.(agent);
    w.account = acc?.multi ? acc.name : undefined;

    // 开新会话还是接着上次的：指定了编号但 CLI 还没建会话文件（上次开了没说话就关了）的，用同一个编号重新开
    let plan;
    let newId: string | undefined;
    if (w.sessionId) {
      const exists =
        w.sessionFrom !== 'preset' || Boolean(await findSessionFile(this.historyEnv(env), agent, w.sessionId, w.cwd, this.knownCwds()).catch(() => undefined));
      if (exists) plan = terminalArgs(agent, { resume: w.sessionId, model });
      else {
        newId = w.sessionId;
        plan = terminalArgs(agent, { newId, model });
      }
    } else if (agent === 'codex') {
      plan = terminalArgs(agent, { resumeLast: w.term !== 'none' && !accountNote, model, ...(firstPrompt ? { prompt: firstPrompt } : {}) });
    } else {
      newId = randomUUID();
      plan = terminalArgs(agent, { newId, model, ...(firstPrompt ? { prompt: firstPrompt } : {}) });
    }

    const gen = l.gen + 1;
    l.gen = gen;
    l.recent = '';
    l.termStartedAt = Date.now();
    const term = await TermSession.start({
      command: resolved,
      args: plan.args,
      cwd: w.cwd,
      env,
      cols: Number(cols) || CLI_COLS,
      rows: Number(rows) || CLI_ROWS,
      onData: (data, seq) => this.onTermData(w, l, gen, data, seq),
      onExit: async (code) => {
        if (l.gen !== gen) return;
        if (l.detectTimer) clearTimeout(l.detectTimer);
        l.detectTimer = undefined;
        await this.saveScreen(w, l);
        if (l.term === term) l.term = undefined;
        if (!this.windows.has(w.id)) return;
        w.term = 'exited';
        w.exitCode = code;
        const sid = !w.sessionId ? sessionFromOutput(agent, l.recent) : undefined;
        if (sid) {
          w.sessionId = sid;
          w.sessionFrom = 'detected';
        }
        if (agent === 'codex' && !w.sessionId) {
          const taken = new Set([...this.windows.values()].filter((x) => x.agent === 'codex' && x.sessionId).map((x) => x.sessionId!));
          const found = await findNewCodexSession(this.historyEnv(env), w.cwd, l.termStartedAt ?? 0, taken).catch(() => undefined);
          if (found) {
            w.sessionId = found;
            w.sessionFrom = 'detected';
          }
        }
        await this.save(w);
        // 标题、列表里显示的最近一句换成会话文件里的（在终端里聊的会话窗口那边不知道）
        void this.refreshTitle(w, env).then(() => this.refreshPreview(w, env));
        term.dispose();
      },
    }).catch((e: unknown) => {
      throw new Error(`启动 ${w.agentName} 失败：${errorMessage(e)}`);
    });
    l.term = term;
    if (newId) {
      w.sessionId = newId;
      w.sessionFrom = 'preset';
    }
    w.term = 'running';
    w.exitCode = undefined;
    w.view = 'terminal';
    await this.save(w);
    if (agent === 'codex' && !w.sessionId) this.watchCodexSession(w, l, env);
    const att = await this.attach(id);
    const note = [accountNote, plan.note].filter(Boolean).join(' ');
    return note ? { ...att, note } : att;
  }

  async attach(id: string): Promise<CliAttach> {
    await this.init();
    const w = this.get(id);
    const l = this.live(w.id);
    const term = l.term;
    if (term?.running) {
      const gen = l.gen;
      const snap = await term.snapshot((data, seq) => this.onTermData(w, l, gen, data, seq));
      const secrets = this.host.secretValues([w.agent]);
      return { screen: secrets.length ? redactText(snap.screen, secrets) : snap.screen, gen, seq: snap.seq, cols: term.cols, rows: term.rows, running: true };
    }
    await l.saving?.catch(() => undefined);
    return { screen: await this.store.readScreen(w.id), gen: l.gen, seq: 0, cols: CLI_COLS, rows: CLI_ROWS, running: false };
  }

  async input(id: string, data: string): Promise<void> {
    const l = this.lives.get(String(id ?? ''));
    if (typeof data !== 'string' || !data) return;
    if (data.length > MAX_INPUT) throw new Error('一次输入的内容太长了');
    l?.term?.write(data);
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    this.lives.get(String(id ?? ''))?.term?.resize(Number(cols), Number(rows));
  }

  async stop(id: string): Promise<void> {
    await this.init();
    const l = this.lives.get(String(id ?? ''));
    const term = l?.term;
    if (!term?.running) return;
    term.kill();
    await Promise.race([term.exited, new Promise((r) => setTimeout(r, 5000))]);
  }

  // ---------------- 会话窗口 ----------------

  private async ensureSeq(id: string, l: Live): Promise<void> {
    if (l.seq !== undefined) return;
    const evs = await this.store.readEvents(id);
    l.seq = evs.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
  }

  private emit(w: CliWindow, l: Live, body: RunEventBody): void {
    if (body.type === 'turn.event') {
      const merged = mergeDelta(l.buffer[l.buffer.length - 1], body);
      if (merged) l.buffer[l.buffer.length - 1] = merged;
      else l.buffer.push(body);
      l.flushTimer ??= setTimeout(() => this.flushEvents(w, l), this.host.flushMs);
      return;
    }
    l.buffer.push(body);
    this.flushEvents(w, l);
  }

  private flushEvents(w: CliWindow, l: Live): void {
    if (l.flushTimer) {
      clearTimeout(l.flushTimer);
      l.flushTimer = undefined;
    }
    if (!l.buffer.length) return;
    const ts = Date.now();
    const secrets = this.host.secretValues([w.agent]);
    const events = l.buffer.splice(0).map((b) => ({ ...redactDeep(b, secrets), seq: (l.seq = (l.seq ?? 0) + 1), ts }) as RunEvent);
    l.chat?.events.push(...events);
    if (!this.windows.has(w.id)) return;
    void this.store.appendEvents(w.id, events);
    this.host.push({ kind: 'cliEvents', id: w.id, events });
  }

  /** autoResends：额度用完自动换账号后重发的第几次（防止几个账号来回换） */
  async send(id: string, text: string, autoResends = 0): Promise<void> {
    await this.init();
    const w = this.get(id);
    const l = this.live(w.id);
    if (l.chat) throw new Error('上一条消息还在处理。等它处理完，或者先停止');
    if (l.term?.running) {
      throw new Error(`终端里的 ${w.agentName} 还在运行。同一个会话不能两边同时用：先在终端里退出它（或者点「结束终端」），再在这里发消息`);
    }
    const prompt = typeof text === 'string' ? text.trim() : '';
    if (!prompt) throw new Error('消息是空的');
    if (prompt.length > 200_000) throw new Error('消息太长了（最多 20 万个字）');
    this.host.requireKnownAgent(w.agent);
    await this.host.checkAgentsUsable([w.agent]);
    const driver = this.host.driverFor(w.agent);
    if (!driver) throw new Error(`${w.agentName} 现在用不了`);
    await this.ensureSeq(w.id, l);
    // 换过账号：会话记录跟到现在的账号里（Claude Code 复制过去，较早的工具输出精简掉）；
    // 接不上就开新会话（CLI 会报告新的会话编号），把原来对话的精简记录加在这条消息前面
    let resumeId = w.sessionId;
    let sendText = prompt;
    let carry: CliCarry | undefined;
    if (resumeId && this.host.prepareResume) {
      const prep = await this.host.prepareResume(w.agent, resumeId, w.cwd, 'chat');
      const to = prep.to ? { to: prep.to } : {};
      if (!prep.resume) {
        resumeId = undefined;
        if (prep.handoff) {
          sendText = `${prep.handoff.text}\n\n${prompt}`;
          carry = { at: Date.now(), ...to, how: 'handoff', stats: prep.handoff.stats };
        }
      } else if (prep.stats) carry = { at: Date.now(), ...to, how: 'resume', stats: prep.stats };
    }
    const acc = this.host.accountOf?.(w.agent);
    w.account = acc?.multi ? acc.name : undefined;
    const env = await this.host.agentEnv(w.agent);
    const settings = this.host.settings();
    const model = w.model || settings.agents[w.agent]?.model?.trim() || undefined;
    const controller = new AbortController();
    const turnId = newId('turn');
    const startedAt = Date.now();
    const chat: ChatTurn = { controller, turnId, startedAt, events: [], done: Promise.resolve() };
    l.chat = chat;
    // 新会话的第一句话当标题；接着已有会话的（历史会话、终端里开过的）标题从 CLI 的会话文件里读
    if (!w.titled && !w.preview && !w.sessionId) w.title = firstLine(prompt) || w.title;
    w.preview = firstLine(prompt, 80);
    // 你自己发了新消息：之前「额度用完了」的提示不要了（自动换账号重发的那次留着说明）
    if (!autoResends) delete w.limit;
    // 这次换了账号：说一声省了多少；你自己接着发消息时，之前的那条说明不要了
    if (carry) w.carry = carry;
    else if (!autoResends) delete w.carry;
    w.busy = true;
    w.view = 'chat';
    await this.save(w);
    this.emit(w, l, {
      type: 'turn.start',
      turnId,
      pid: PID,
      agent: w.agent,
      agentName: w.agentName,
      ...(model ? { model } : {}),
      title: firstLine(prompt, 60),
      prompt,
      cwd: w.cwd,
      permission: w.permission,
      ...(w.account ? { account: w.account } : {}),
    });
    chat.done = (async () => {
      let r: AgentRunResult;
      try {
        r = await driver.run({
          prompt: sendText,
          cwd: w.cwd,
          permission: w.permission,
          ...(model ? { model } : {}),
          ...(resumeId ? { resumeSessionId: resumeId } : {}),
          signal: controller.signal,
          timeoutMs: Math.max(1, settings.turnTimeoutMin) * 60_000,
          onEvent: (e: AgentEvent) => {
            this.emit(w, l, { type: 'turn.event', turnId, pid: PID, event: e });
            if (e.type === 'session' && !w.sessionId && isSessionId(e.sessionId)) void this.setSession(w, e.sessionId, 'reported');
          },
          settings: settings.agents[w.agent] ?? {},
          env,
        });
      } catch (e) {
        r = { ok: false, text: '', error: errorMessage(e) };
      }
      if (controller.signal.aborted) r = { ...r, ok: false, cancelled: true, error: '已停止' };
      // 额度用完了：记到账号上；打开了「自动换账号」就换号，等这条结束后用新账号重发
      const limit: UsageLimit | undefined = !r.ok && !r.cancelled && r.limit ? { ...r.limit, ...(acc ? { accountId: acc.id } : {}) } : undefined;
      const next =
        limit && acc && this.host.onChatLimit
          ? await this.host
              .onChatLimit(w.agent, acc.id, limit)
              .then((a) => (autoResends < 3 ? a : undefined))
              .catch(() => undefined)
          : undefined;
      if (limit && next) limit.switchedTo = next.name;
      this.emit(w, l, {
        type: 'turn.end',
        turnId,
        pid: PID,
        ok: r.ok,
        text: r.text,
        ...(r.error ? { error: r.error } : {}),
        ...(r.usage ? { usage: r.usage } : {}),
        durationMs: Date.now() - startedAt,
        ...(r.sessionId ? { sessionId: r.sessionId } : {}),
        ...(r.cancelled ? { cancelled: true } : {}),
        ...(limit ? { limit } : {}),
      });
      this.flushEvents(w, l);
      l.chat = undefined;
      if (!this.windows.has(w.id)) return;
      // CLI 接着会话时一般还是原来的编号；换了（比如复制了一份会话）就跟着新的走
      if (r.sessionId && isSessionId(r.sessionId) && r.sessionId !== w.sessionId) {
        w.sessionId = r.sessionId;
        w.sessionFrom = w.sessionFrom ?? 'reported';
      }
      const reply = r.ok ? r.text : r.cancelled ? '' : r.error || '';
      if (reply) w.preview = firstLine(reply, 80);
      if (limit) {
        w.limit = {
          prompt,
          ...(acc ? { accountId: acc.id } : {}),
          ...(acc?.multi ? { accountName: acc.name } : {}),
          text: limit.text,
          ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
          at: Date.now(),
          ...(next ? { switchedTo: next.name } : {}),
        };
      }
      w.busy = false;
      await this.save(w);
      // 换了账号：同一条消息用新账号重发（发不出去的话界面上还有「再发一次」）
      if (next && this.windows.has(w.id)) await this.send(w.id, prompt, autoResends + 1).catch(() => undefined);
    })();
  }

  async cancel(id: string): Promise<void> {
    const l = this.lives.get(String(id ?? ''));
    l?.chat?.controller.abort();
  }

  private knownCwds(): string[] {
    return [...new Set([...this.windows.values()].map((w) => w.cwd))];
  }

  /** 会话窗口里显示的记录 */
  async transcript(id: string): Promise<CliTranscript> {
    await this.init();
    const w = this.get(id);
    let note: string | undefined;
    let fromCli: CliTranscript | undefined;
    if (w.sessionId && canUseTerminal(w.agent)) {
      const env = await this.host.agentEnv(w.agent);
      const file = await findSessionFile(this.historyEnv(env), w.agent, w.sessionId, w.cwd, this.knownCwds()).catch(() => undefined);
      if (file) {
        try {
          fromCli = await readTranscript(w.agent, file);
          void this.refreshTitle(w, env, file);
        } catch (e) {
          note = `读 ${w.agentName} 的会话文件失败：${errorMessage(e)}`;
        }
      } else if (w.term !== 'none' || w.sessionFrom === 'history') {
        note = `没找到 ${w.agentName} 的会话文件（会话编号 ${w.sessionId}）。可能还没开始聊，或者会话文件被删了`;
      }
    } else if (w.agent === 'codex' && w.term !== 'none' && !w.sessionId) {
      note = '还不知道终端里用的是 Codex 的哪个会话（Codex 没有告诉我们编号）。在这里发消息会开一个新的会话';
    }
    const events = fromCli ? [] : await this.store.readEvents(w.id);
    // 从这里到返回不再等待：正在处理的消息、事件编号和上面读到的内容是同一时刻的
    const l = this.lives.get(w.id);
    const chat = l?.chat;
    const live = chat ? [...chat.events] : undefined;
    const seq = l?.seq ?? 0;
    if (fromCli) {
      // 正在处理的那条消息 CLI 可能已经写进会话文件了：那部分由 live 显示
      const messages = chat ? fromCli.messages.filter((m) => !m.ts || m.ts < chat.startedAt - 2000) : fromCli.messages;
      return this.redactTranscript(w, { ...fromCli, messages, seq, ...(live ? { live } : {}) });
    }
    const messages = messagesFromEvents(chat ? events.filter((e) => !('turnId' in e) || e.turnId !== chat.turnId) : events);
    return this.redactTranscript(w, {
      source: messages.length ? 'app' : 'none',
      messages,
      seq,
      ...(note ? { note } : {}),
      ...(live ? { live } : {}),
    });
  }

  private redactTranscript(w: CliWindow, t: CliTranscript): CliTranscript {
    const secrets = this.host.secretValues([w.agent]);
    return secrets.length ? redactDeep(t, secrets) : t;
  }

  /** 没改过标题的窗口：用 CLI 会话里的标题（你起的名字，或者第一句话） */
  private async refreshTitle(w: CliWindow, env: NodeJS.ProcessEnv, known?: string): Promise<void> {
    const agent = w.agent;
    const sessionId = w.sessionId;
    if (w.titled || !sessionId || !canUseTerminal(agent)) return;
    try {
      const file = known ?? (await findSessionFile(this.historyEnv(env), agent, sessionId, w.cwd, this.knownCwds()));
      if (!file) return;
      const st = await stat(file);
      const s = await this.cache.get(file, st.mtimeMs, st.size, () => summarizeFile(agent, file, st.size));
      const title = s?.title;
      if (!title || title.startsWith('（') || w.titled || w.sessionId !== sessionId || !this.windows.has(w.id)) return;
      const next = title.length > 60 ? `${title.slice(0, 60)}…` : title;
      if (next === w.title) return;
      w.title = next;
      await this.save(w, false);
    } catch {
      /* 读不到就不改 */
    }
  }

  /** 列表里显示的最近一句：换成会话文件里最后一条有文字的消息 */
  private async refreshPreview(w: CliWindow, env: NodeJS.ProcessEnv): Promise<void> {
    const sessionId = w.sessionId;
    if (!sessionId || !canUseTerminal(w.agent)) return;
    try {
      const file = await findSessionFile(this.historyEnv(env), w.agent, sessionId, w.cwd, this.knownCwds());
      if (!file) return;
      const t = await readTranscript(w.agent, file);
      let text = '';
      for (let i = t.messages.length - 1; i >= 0 && !text; i--) {
        for (const p of t.messages[i].parts) if (p.kind === 'text' && p.text.trim()) text = p.text;
      }
      const preview = firstLine(text, 80);
      if (!preview || preview === w.preview || w.sessionId !== sessionId || !this.windows.has(w.id)) return;
      w.preview = preview;
      await this.save(w, false);
    } catch {
      /* 读不到就不改 */
    }
  }

  // ---------------- 历史会话 ----------------

  async history(query?: CliHistoryQuery): Promise<CliHistoryList> {
    await this.init();
    const q = (query && typeof query === 'object' ? query : {}) as CliHistoryQuery;
    const only = q.agent && canUseTerminal(q.agent) ? q.agent : undefined;
    // 三家的环境变量合在一起（只用来找 CLAUDE_CONFIG_DIR、CODEX_HOME 这类目录）
    const env: NodeJS.ProcessEnv = {};
    for (const a of ['gemini', 'codex', 'claude'] as const) Object.assign(env, await this.host.agentEnv(a));
    const { items, sources } = await scanHistory(this.historyEnv(env), this.cache, this.knownCwds(), only);
    const cwd = q.cwd?.trim() ? resolve(q.cwd.trim()) : undefined;
    const text = q.text?.trim().toLowerCase();
    let hidden = 0;
    const byWindow = new Map<string, string>();
    for (const w of this.windows.values()) if (w.sessionId) byWindow.set(`${w.agent}:${w.sessionId}`, w.id);
    const list = items
      .filter((it) => {
        if (cwd && (!it.cwd || resolve(it.cwd) !== cwd)) return false;
        if (text && !`${it.title}\n${it.cwd ?? ''}\n${it.sessionId}`.toLowerCase().includes(text)) return false;
        if (!q.all && !it.interactive && !byWindow.has(`${it.agent}:${it.sessionId}`)) {
          hidden++;
          return false;
        }
        return true;
      })
      .map((it) => {
        const windowId = byWindow.get(`${it.agent}:${it.sessionId}`);
        return windowId ? { ...it, windowId } : it;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = Math.min(1000, Math.max(1, Math.round(Number(q.limit) || 300)));
    return { items: list.slice(0, limit), total: list.length, hidden, sources };
  }

  async historySession(agent: NativeAgentId, sessionId: string): Promise<CliTranscript> {
    await this.init();
    if (!canUseTerminal(agent)) throw new Error('不认识的 CLI');
    if (!isSessionId(sessionId)) throw new Error('会话编号不对');
    const env = await this.host.agentEnv(agent);
    const file = await findSessionFile(this.historyEnv(env), agent, sessionId, undefined, this.knownCwds());
    if (!file) return { source: 'none', messages: [], note: '没找到这个会话的文件（可能已经被删了）' };
    const t = await readTranscript(agent, file);
    const secrets = this.host.secretValues([agent]);
    return secrets.length ? redactDeep(t, secrets) : t;
  }

  // ---------------- 退出 ----------------

  /** 退出程序前：存下每个终端的屏幕，结束所有 CLI 和正在处理的消息 */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const [id, l] of this.lives) {
      const w = this.windows.get(id);
      l.chat?.controller.abort();
      if (l.chat) jobs.push(l.chat.done.catch(() => undefined));
      if (l.detectTimer) clearTimeout(l.detectTimer);
      const term = l.term;
      if (w && term?.running) {
        jobs.push(
          this.saveScreen(w, l).then(() => {
            term.dispose();
            return term.exited;
          }),
        );
      }
    }
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, timeoutMs))]);
  }
}

/** 会话窗口里记下的事件整理成消息（读不到 CLI 的会话文件时用） */
export function messagesFromEvents(events: RunEvent[]): CliMessage[] {
  const out: CliMessage[] = [];
  const turns = new Map<string, CliMessage>();
  const tools = new Map<string, Extract<CliPart, { kind: 'tool' }>>();
  for (const e of events) {
    if (e.type === 'turn.start') {
      out.push({ role: 'user', ts: e.ts, parts: [{ kind: 'text', text: e.prompt }] });
      const a: CliMessage = { role: 'assistant', ts: e.ts, ...(e.model ? { model: e.model } : {}), parts: [] };
      turns.set(e.turnId, a);
      out.push(a);
    } else if (e.type === 'turn.event') {
      const a = turns.get(e.turnId);
      if (!a) continue;
      const ev = e.event;
      const last = a.parts[a.parts.length - 1];
      if (ev.type === 'text' || ev.type === 'reasoning') {
        if (!ev.text) continue;
        if (last && last.kind === ev.type && ev.delta) last.text += ev.text;
        else a.parts.push({ kind: ev.type, text: ev.text });
      } else if (ev.type === 'tool') {
        const key = `${e.turnId}:${ev.id}`;
        const have = tools.get(key);
        if (have) {
          have.status = ev.status;
          if (ev.title) have.title = ev.title;
          if (ev.output !== undefined) have.output = truncate(ev.output, 4000);
        } else {
          const p: Extract<CliPart, { kind: 'tool' }> = {
            kind: 'tool',
            id: ev.id,
            name: ev.name,
            toolKind: ev.kind,
            title: ev.title || ev.name,
            status: ev.status,
            ...(ev.output ? { output: truncate(ev.output, 4000) } : {}),
          };
          tools.set(key, p);
          a.parts.push(p);
        }
      } else if (ev.type === 'log' && ev.level !== 'info') a.parts.push({ kind: 'log', level: ev.level, text: ev.text });
      else if (ev.type === 'session' && ev.model && !a.model) a.model = ev.model;
    } else if (e.type === 'turn.end') {
      const a = turns.get(e.turnId);
      if (!a) continue;
      for (const p of a.parts) if (p.kind === 'tool' && p.status === 'running') p.status = e.ok ? 'done' : 'failed';
      if (!a.parts.some((p) => p.kind === 'text') && e.text) a.parts.push({ kind: 'text', text: e.text });
      if (e.cancelled) a.parts.push({ kind: 'log', level: 'warn', text: '已停止' });
      else if (!e.ok && e.error) a.parts.push({ kind: 'log', level: 'error', text: e.error });
    }
  }
  return out.filter((m) => m.parts.length).slice(-300);
}

/** 屏幕上的文字（测试和调试用） */
export function screenText(screen: string): string {
  return plainText(screen);
}
