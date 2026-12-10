import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeComBridge } from '../src/core/wecom/bridge';
import { deterministicWeComChatId, readCageSshConfig, WeComAppApiClient } from '../src/core/wecom/app-api';
import { stripLeadingBotMention } from '../src/core/wecom/commands';
import { buildGroupCatalogCard, chunkMarkdownForWeCom, formatGroupEvent, formatHistoryReplay } from '../src/core/wecom/formatter';
import { DEFAULT_WS_URL, parseCallback, parseFrame, type WeComFrame, type WeComTemplateCard } from '../src/core/wecom/protocol';
import { REPORTER_PID } from '../src/shared/groups';
import { PLANNER_PID, SUPERVISOR_PID } from '../src/shared/oversight';
import { CHOOSER_PID, GROWTH_PID_PREFIX } from '../src/shared/staff';
import type { GroupDetail, GroupEventBody, PushMessage } from '../src/shared/types';
import type { CageNodeStatus, WeComBotConfigPatch, WeComBotStatus } from '../src/shared/workbench';
import { createService, tempDir } from './helpers';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const poll = { interval: 5, timeout: 2000 };
const stamp = (body: GroupEventBody, seq = 1) => ({ ...body, seq, ts: seq });
const turn = (pid: string, text = '完成'): GroupEventBody => ({ type: 'turn.end', turnId: 't', pid, text, ok: true, durationMs: 1250 });
const ask = (askId: string): GroupEventBody => ({ type: 'ask', askId, question: '继续部署？', options: [
  { id: 'yes', label: '批准 部署' }, { id: 'no', label: '暂缓' },
] });
const task = (state: 'start' | 'done' | 'failed' | 'cancelled', accepted?: boolean): GroupEventBody => ({
  type: 'group.task', state, taskId: 't', kind: 'task', title: '发布', accepted, error: state === 'failed' ? '检查失败' : undefined,
});
const message = (text: string, ceo = false): GroupEventBody => ({ type: 'group.message', msgId: 'm', text, mentions: [],
  ...(ceo ? { from: { kind: 'ceo', name: '李总' } as const } : {}) });

describe('WeCom protocol and formatting', () => {
  it('parses callback variants, quoted text and incomplete frames', () => {
    const cb = (body: Record<string, unknown>) => parseCallback({ headers: { req_id: 'r' }, body: { from: { userid: 'li', name: '小李' }, ...body } });
    expect(parseFrame('broken')).toBeUndefined();
    expect(parseCallback({})).toBeUndefined();
    expect(cb({ msgtype: 'text', text: { content: '看看' }, msgid: 3, quote: { text: { content: '原文' } } })).toMatchObject({
      reqId: 'r', msgId: '3', chatId: 'li', chatType: 'single', userId: 'li', userName: '小李', text: '看看\n\n> 引用：原文',
    });
    expect(cb({ msgtype: 'voice', voice: { content: '语音' }, chat_type: 2, roomid: '群' })).toMatchObject({ text: '语音', chatId: '群', chatType: 'group' });
    expect(cb({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '截图' } }, { msgtype: 'image' }] } })?.text).toBe('截图\n[图片]');
    expect(cb({ msgtype: 'file' })?.text).toBe('[收到文件]');
    expect(cb({ msgtype: 'image' })?.text).toBe('[收到图片]');
    expect(cb({ msgtype: 'mixed', mixed: null })?.text).toBe('');
    expect(cb({ chattype: 'group' })).toBeUndefined();
  });

  it('strips exactly the leading bot mention and preserves named members and reporter aliases', () => {
    const strip = (s: string, reporter = true) => stripLeadingBotMention(s, ['架构师', 'Claude Code #2'], reporter);
    expect(strip('@机器人\u2005@架构师 修复')).toBe('@架构师 修复');
    expect(strip('@架构师\u00a0修复')).toBe('@架构师\u00a0修复');
    expect(strip('@cLAude Code #2 你好')).toBe('@cLAude Code #2 你好');
    expect(strip('@REPORTER 报告')).toBe('@REPORTER 报告');
    expect(strip('@汇报员 报告', false)).toBe('报告');
  });

  it('preserves characters, whitespace and page numbers across both size limits', () => {
    for (const [text, chars, bytes] of [
      ['首段\n\n第二段\n' + '🧑文x'.repeat(2800), 3500, 3900], ['a'.repeat(8000), 700, 3900],
      [('段落\n\n短句\n' + '中'.repeat(35)).repeat(100), 60, 120],
    ] as const) {
      const chunks = chunkMarkdownForWeCom(text, chars, bytes);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.map((part, i) => {
        const prefix = `(${i + 1}/${chunks.length})\n`;
        expect(part.startsWith(prefix)).toBe(true);
        expect(part.length).toBeLessThanOrEqual(chars);
        expect(Buffer.byteLength(part)).toBeLessThanOrEqual(bytes);
        expect(Buffer.from(part).toString()).toBe(part);
        return part.slice(prefix.length);
      }).join('')).toBe(text);
    }
    expect(chunkMarkdownForWeCom('简短')).toEqual(['简短']);
    expect(chunkMarkdownForWeCom('')).toEqual([]);
  });

  it('applies event switches, speaker names, errors and summary/full distinctions', () => {
    const fmt = (e: GroupEventBody, full = false, switches = {}) => formatGroupEvent(e, '项目', { arch: '架构师' },
      { pushMode: full ? 'full' : 'summary', pushTurns: true, pushAsks: true, pushTaskStatus: true, ...switches });
    for (const [id, name] of [[REPORTER_PID, '汇报员'], [PLANNER_PID, '规划师'], [SUPERVISOR_PID, '监工']]) {
      expect(fmt(turn(id))).toBe(`**【项目】${name}**\n完成`);
    }
    expect(fmt(turn('arch', ' '))).toBeUndefined();
    expect(fmt(turn(GROWTH_PID_PREFIX + '1'), true)).toBeUndefined();
    expect(fmt(turn(CHOOSER_PID))).toBeUndefined();
    expect(fmt(turn(CHOOSER_PID), true)).toContain('1.3s');
    expect(fmt({ type: 'turn.end', turnId: 't', pid: 'arch', text: '部分结果', durationMs: 1200, ok: false, error: '断开' }, true))
      .toBe('**【项目】架构师** · 1.2s ❌\n部分结果\n> 错误：断开');
    expect(fmt(task('done', false))).toContain('未通过验收');
    expect(fmt(task('cancelled'))).toContain('任务已中止');
    expect(fmt(task('failed'))).toContain('检查失败');
    expect(fmt(task('start'))).toBeUndefined();
    expect(fmt(task('start'), true)).toContain('任务已开始');
    expect(fmt(message('办公室'))).toBeUndefined();
    expect(fmt(message('派单', true))).toContain('CEO(李总)');
    expect(fmt(message('办公室'), true)).toContain('电脑端');
    expect(fmt(turn('arch'), true, { pushTurns: false })).toBeUndefined();
    expect(fmt(ask('a'), true, { pushAsks: false })).toBeUndefined();
    expect(fmt({ type: 'result', title: '', markdown: '正文' }, true, { pushTaskStatus: false })).toBeUndefined();
  });
});

// Real loopback gateway. Each received frame remains inspectable even if the client sent it before a test started waiting.
interface Received extends WeComFrame {
  headers: { req_id: string };
  body?: { stream?: { id: string; finish: boolean; content: string }; markdown?: { content: string }; chatid?: string; chat_type?: number;
    msgtype?: string; template_card?: WeComTemplateCard };
}
async function gateway() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  cleanup.push(async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });
  const frames: Received[] = [];
  const sockets: WebSocket[] = [];
  const ack = (ws: WebSocket, frame: Received, code = 0, errmsg?: string) =>
    ws.send(JSON.stringify({ headers: frame.headers, errcode: code, errmsg }));
  const hooks = { onFrame: (ws: WebSocket, frame: Received, _request: IncomingMessage) => { if (frame.cmd !== 'aibot_respond_msg') ack(ws, frame); } };
  server.on('connection', (ws, request) => {
    sockets.push(ws);
    ws.on('message', raw => {
      const frame: Received = JSON.parse(raw.toString());
      frames.push(frame);
      hooks.onFrame(ws, frame, request);
    });
  });
  let seq = 0;
  const send = (text: string, overrides: Record<string, unknown> = {}, cmd = 'aibot_msg_callback') => {
    const id = `req-${++seq}`;
    sockets.at(-1)!.send(JSON.stringify({ cmd, headers: { req_id: id }, body: { msgid: `m-${seq}`, chattype: 'group', chatid: 'room',
      from: { userid: 'li', name: '小李' }, msgtype: 'text', text: { content: text }, ...overrides } }));
    return id;
  };
  const reply = async (id: string) => {
    let result: Received | undefined;
    await vi.waitFor(() => { result = frames.find(f => f.cmd === 'aibot_respond_msg' && f.headers.req_id === id); expect(result).toBeDefined(); }, poll);
    return result!;
  };
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, ack, sockets, hooks, frames, send, reply,
    command: async (s: string, overrides?: Record<string, unknown>) => (await reply(send(s, overrides))).body!.stream!.content,
    pushes: () => frames.filter(f => f.cmd === 'aibot_send_msg') };
}

function group(id: string): GroupDetail {
  const name = id === 'g1' ? '登录项目' : '发布项目';
  const cwd = `C:/projects/${id}`;
  return {
    summary: { id, name, cwd, style: 'auto', status: 'idle', queued: 0, members: [{ id: 'arch', name: '架构师', agent: 'mock' }], createdAt: 0, updatedAt: 0 },
    config: { name, cwd, style: 'auto', options: {}, members: [{ id: 'arch', label: '架构师', agent: 'mock', permission: 'read' }],
      reporter: { agent: 'mock', onStep: true, everyMin: 0 } }, events: [],
  };
}

function fixture(dir = tempDir(), timing: Partial<NonNullable<ConstructorParameters<typeof WeComBridge>[2]>> = {}, appApi?: WeComAppApiClient) {
  const groups = [group('g1'), group('g2')];
  const listeners = new Set<(msg: PushMessage) => void>();
  const emit = (msg: PushMessage) => listeners.forEach(fn => fn(msg));
  const host = {
    listGroups: vi.fn(async () => groups.map(g => g.summary)),
    getGroup: vi.fn(async (id: string) => { const g = groups.find(g => g.summary.id === id); if (!g) throw new Error('找不到项目组'); return g; }),
    nameOf: () => 'Mock', sendGroupMessage: vi.fn(async (_id: string, _text: string, _mentions?: string[]) => {}),
    answerGroup: vi.fn(async (id: string, askId: string, choice: string, note?: string) => {
      groups.find(g => g.summary.id === id)!.events.push(stamp({ type: 'answer', askId, choice, note }));
    }),
    cancelGroupTask: vi.fn(async (_id: string) => {}), requestGroupReport: vi.fn(async (_id: string) => {}),
    getCageStatus: vi.fn(async (_cwd: string): Promise<CageNodeStatus> => ({ available: true, connected: true, enrolled: true, mountActive: true,
      mode: 'rw', checkedAt: 1, detail: '', seat: { anyBusy: true, collabBusy: true, ptyClaudeBusy: false, desktopRunning: false, localVmActive: false, holder: 'collab' },
      quota: { supported: true, fiveHourPercent: 0, sevenDayPercent: 42 } })),
    subscribePush: (fn: (msg: PushMessage) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    onStatusChange: vi.fn((_status: WeComBotStatus) => {}),
  };
  const bridge = new WeComBridge(dir, host, { pingIntervalMs: 60_000, reconnectBaseMs: 25, reconnectMaxMs: 50, ackTimeoutMs: 900, ...timing }, appApi);
  cleanup.push(() => { bridge.dispose(); });
  return { bridge, dir, host, groups, emit, listeners,
    events: (id: string, ...events: GroupEventBody[]) => emit({ kind: 'groupEvents', groupId: id, events: events.map(stamp) }) };
}
async function connected(patch: WeComBotConfigPatch = {}) {
  const gw = await gateway();
  const f = fixture();
  f.bridge.saveConfig({ botId: 'bot', secret: 'test-secret', wsUrl: gw.url, enabled: true, ...patch });
  await vi.waitFor(() => expect(f.bridge.getStatus().authenticated).toBe(true), poll);
  return { ...f, gw };
}

describe('WeComBridge over a WebSocket gateway', () => {
  it('handles callbacks following auth in the same read and rotates a manually started socket', async () => {
    const gw = await gateway();
    const { bridge, host } = fixture();
    gw.hooks.onFrame = (ws, frame, request) => {
      if (frame.cmd !== 'aibot_subscribe') return;
      const first = gw.sockets.length === 1;
      const cb = { cmd: 'aibot_msg_callback', headers: { req_id: first ? 'first' : 'second' },
        body: { from: { userid: 'li' }, msgtype: 'text', text: { content: first ? '第一次' : '第二次' } } };
      request.socket.cork();
      gw.ack(ws, frame);
      ws.send(JSON.stringify(cb));
      request.socket.uncork();
    };
    bridge.saveConfig({ wsUrl: gw.url, botId: 'bot', secret: 'first-secret', defaultGroupId: 'g1' });
    bridge.start();
    expect((await gw.reply('first')).body!.stream!.content).toContain('已送达');
    bridge.saveConfig({ enabled: false, secret: 'second-secret' });
    expect((await gw.reply('second')).body!.stream!.content).toContain('已送达');
    expect(host.sendGroupMessage).toHaveBeenCalledTimes(2);
    expect(bridge.getStatus()).toMatchObject({ authenticated: true, enabled: false });
  });

  it('retains the 50 most recent chats and evicts message IDs after 500 entries', async () => {
    const { gw, bridge, dir, host } = await connected({ defaultGroupId: 'g1' });
    await gw.command('原消息', { msgid: 'first' });
    for (let i = 0; i < 500; i++) {
      gw.send('', { chatid: `chat-${i % 55}`, msgid: `entry-${i}`, event: { eventtype: 'enter_chat' } }, 'aibot_event_callback');
    }
    await gw.command('原消息', { msgid: 'first' });
    expect(host.sendGroupMessage).toHaveBeenCalledTimes(2);
    const chats = bridge.getStatus().knownChats;
    expect(chats).toHaveLength(50);
    expect(chats.slice(0, 2).map(c => c.chatId)).toEqual(['room', 'chat-4']);
    expect(fixture(dir).bridge.getStatus().knownChats).toEqual(chats);
  });

  it('correlates subscription acks, masks credentials, persists config and chats, rotates and clears the secret', async () => {
    const gw = await gateway();
    const f = fixture();
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, { ...frame, headers: { req_id: 'unrelated' } });
    expect(f.bridge.getStatus().wsUrl).toBe(DEFAULT_WS_URL);
    const saved = f.bridge.saveConfig({ botId: ' bot ', secret: 'keep-me-private', wsUrl: gw.url, enabled: true, maxMsgChars: 9999, allowedUserIds: [' li ', 'li', ''] });
    expect(saved).toMatchObject({ running: true, secretMasked: 'ke****te', hasSecret: true, maxMsgChars: 3800, allowedUserIds: ['li'] });
    await vi.waitFor(() => expect(gw.frames).toHaveLength(1), poll);
    expect(gw.frames[0]).toMatchObject({ cmd: 'aibot_subscribe', headers: { req_id: expect.any(String) }, body: { bot_id: 'bot', secret: 'keep-me-private' } });
    expect(f.bridge.getStatus()).toMatchObject({ connected: true, authenticated: false });
    gw.ack(gw.sockets[0], gw.frames[0]);
    await vi.waitFor(() => expect(f.bridge.getStatus().authenticated).toBe(true), poll);
    await gw.command('/bind 1');
    expect(f.bridge.saveConfig({ secret: undefined, maxMsgChars: 12 }).maxMsgChars).toBe(500);
    const fresh = fixture(f.dir).bridge.getStatus();
    expect(fresh).toMatchObject({ enabled: true, running: false, secretMasked: 'ke****te', chatBindings: { room: 'g1' },
      knownChats: [{ chatId: 'room', label: '小李', boundGroupId: 'g1' }] });
    expect(JSON.parse(readFileSync(join(f.dir, 'wecom-bot.json'), 'utf8')).config.secret).toBe('keep-me-private');
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, frame, 7, '拒绝 xyz');
    expect(f.bridge.saveConfig({ secret: 'xyz' }).secretMasked).toBe('****');
    await vi.waitFor(() => expect(f.bridge.getStatus().lastError).toBe('拒绝 ****'), poll);
    expect(gw.frames.filter(f => f.cmd === 'aibot_subscribe').at(-1)?.headers.req_id).not.toBe(gw.frames[0].headers.req_id);
    expect(JSON.stringify(f.host.onStatusChange.mock.calls)).not.toContain('keep-me-private');
    expect(JSON.stringify(f.host.onStatusChange.mock.calls)).not.toContain('xyz');
    expect(f.bridge.saveConfig({ clearSecret: true })).toMatchObject({ hasSecret: false, secretMasked: undefined, authenticated: false, running: false });
    expect(fixture(f.dir).bridge.getStatus().hasSecret).toBe(false);
  });

  it('records numeric auth errors, pings, reconnects and cancels reconnection on stop', async () => {
    const gw = await gateway();
    const f = fixture(undefined, { pingIntervalMs: 20 });
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, frame, gw.sockets.length === 1 ? 12 : 0);
    f.bridge.saveConfig({ enabled: true, botId: 'bot', secret: 'value', wsUrl: gw.url });
    await vi.waitFor(() => expect(f.host.onStatusChange.mock.calls.some(([s]) => s.lastError === '企业微信返回错误码 12')).toBe(true), poll);
    await vi.waitFor(() => expect(gw.frames.find(f => f.cmd === 'ping')).toBeDefined(), poll);
    gw.sockets.at(-1)!.terminate();
    await vi.waitFor(() => expect(f.bridge.getStatus()).toMatchObject({ authenticated: true, stats: { reconnectCount: 2 } }), poll);
    const count = gw.sockets.length;
    expect(f.bridge.saveConfig({ enabled: false })).toMatchObject({ running: false, connected: false, authenticated: false });
    const frames = gw.frames.length;
    await new Promise(r => setTimeout(r, 100));
    expect(gw.sockets).toHaveLength(count);
    expect(gw.frames).toHaveLength(frames);
    expect(f.listeners.size).toBe(0);
  });

  it('rejects unlisted users, deduplicates msgid, routes @mentions and immediately echoes req_id in a finished stream', async () => {
    const { gw, host, bridge } = await connected({ defaultGroupId: 'g1', allowedUserIds: ['li'] });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await gw.command('/stop', { chatid: 'untrusted', from: { userid: 'unknown' } })).toContain('白名单');
      expect(log).toHaveBeenCalledWith('[wecom] 已拒绝来自白名单外用户的回调');
    } finally { log.mockRestore(); }
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
    expect(bridge.getStatus().knownChats).toHaveLength(0);
    const id = gw.send('@机器人\u2005@架构师 修复', { msgid: 'replay' });
    expect(await gw.reply(id)).toMatchObject({ cmd: 'aibot_respond_msg', headers: { req_id: id }, body: { msgtype: 'stream',
      stream: { id: expect.any(String), finish: true, content: expect.stringContaining('@架构师') } } });
    gw.send('@机器人\u2005@架构师 修复', { msgid: 'replay' });
    await gw.command('/h');
    expect(host.sendGroupMessage.mock.calls).toEqual([['g1', '@架构师 修复', ['arch']]]);
    expect(bridge.getStatus().stats.inboundCount).toBe(2);
    await gw.command('@REPORTER\u00a0请汇报');
    expect(host.sendGroupMessage).toHaveBeenLastCalledWith('g1', '@REPORTER\u00a0请汇报', [REPORTER_PID]);
  });

  it('lists, binds by number/name/id, switches, reports, stops, unbinds and handles empty groups', async () => {
    const { gw, groups, host, bridge } = await connected();
    expect(await gw.command('帮助')).toContain('/help');
    expect(await gw.command('/H')).toContain('@成员');
    expect(await gw.command('还未绑定')).toContain('/bind');
    expect(await gw.command('/LIST')).toContain('1. 登录项目 · 🟢空闲 · 1人');
    expect(await gw.command('/bind 99')).toContain('/bind');
    expect(await gw.command('@助手 /BIND 2')).toContain('@架构师');
    expect(await gw.command('/ls')).toContain('2. 发布项目 · 🟢空闲 · 1人 ★已绑定');
    expect(await gw.command('/use 登录项目')).toContain('登录项目');
    await gw.command('/cancel');
    expect(host.cancelGroupTask).toHaveBeenCalledWith('g1');
    await gw.command('/use g2');
    await gw.command('/stop');
    expect(host.cancelGroupTask).toHaveBeenLastCalledWith('g2');
    await gw.command('/report');
    expect(host.requestGroupReport).toHaveBeenCalledWith('g2');
    expect(await gw.command('/unbind')).toContain('解除');
    expect(bridge.getStatus().knownChats[0].boundGroupId).toBeUndefined();
    groups.length = 0;
    expect(await gw.command('看看')).toContain('创建项目组');
  });

  it('shows pending options and Cage status, and answers only the latest still-unanswered ask', async () => {
    const { gw, groups, host } = await connected({ defaultGroupId: 'g1' });
    const history = groups[0].events;
    history.push(stamp(ask('older')), stamp(ask('pending')), stamp(ask('closed')), stamp({ type: 'answer', askId: 'closed', choice: 'yes' }));
    const status = await gw.command('/STATUS');
    for (const part of ['登录项目', '空闲', '@架构师', '继续部署？', '2. 暂缓', 'Claude Cage', '在线', '已挂载', 'collab', '5h 0%', '7d 42%']) expect(status).toContain(part);
    expect(host.getCageStatus).toHaveBeenCalledWith(groups[0].config.cwd);
    host.getCageStatus.mockRejectedValueOnce(new Error('offline'));
    expect(await gw.command('/status')).toContain('暂时无法获取');
    expect(await gw.command('/a 无效')).toContain('请选择');
    expect(await gw.command('/answer 批准 部署 分批进行')).toContain('批准 部署');
    expect(host.answerGroup).toHaveBeenLastCalledWith('g1', 'pending', 'yes', '分批进行');
    expect(await gw.command('2')).toContain('暂缓');
    expect(host.answerGroup).toHaveBeenLastCalledWith('g1', 'older', 'no');
    expect(await gw.command('/a 1')).toContain('没有待回复');
    history.push(stamp(ask('next')));
    await gw.command('/answer 2');
    expect(host.answerGroup).toHaveBeenLastCalledWith('g1', 'next', 'no', undefined);
    history.push(stamp(ask('next2')));
    await gw.command('9');
    expect(host.sendGroupMessage).toHaveBeenLastCalledWith('g1', '9', []);
    await gw.command('/a yes OK');
    expect(host.answerGroup).toHaveBeenLastCalledWith('g1', 'next2', 'yes', 'OK');
    await gw.command('1');
    expect(host.sendGroupMessage).toHaveBeenLastCalledWith('g1', '1', []);
  });

  it('pushes ordered chunks and decisions, suppresses WeCom echoes and skips duplicate notices', async () => {
    const { gw, bridge, host, events, emit } = await connected({ pushMode: 'full' });
    await gw.command('/bind 1');
    host.sendGroupMessage.mockImplementationOnce(async (id, text) => events(id, message(text + '\n\n项目规则\n### 示例')));
    await gw.command('检查');
    const long = '第一段\n\n' + '汉字😀'.repeat(1800);
    const pieces = chunkMarkdownForWeCom(`**【登录项目】架构师** · 1.3s\n${long}`);
    events('g1', turn('arch', long), ask('a'), task('done', true), { type: 'result', title: '', markdown: '产物' }, message('检查', true));
    emit({ kind: 'groupNotice', groupId: 'g1', level: 'done', title: '重复', body: '重复' });
    // testPush shares the same ack queue, so its success is a barrier for every preceding event.
    expect(await bridge.testPush(undefined, 'sentinel')).toEqual({ ok: true });
    const frames = gw.pushes();
    expect(frames.every(f => f.body?.chatid === 'room' && f.body.chat_type === 2)).toBe(true);
    const texts = frames.map(f => f.body!.markdown!.content);
    expect(texts.slice(0, pieces.length)).toEqual(pieces);
    expect(texts.slice(pieces.length)).toEqual([expect.stringContaining('1. 批准 部署\n2. 暂缓'),
      '**✅【登录项目】任务已完成**：发布（验收通过）', '**📄【登录项目】任务结果**\n产物', '**💬【登录项目】CEO(李总)**：检查', 'sentinel']);
    expect(texts[pieces.length]).toContain('/answer 1');
  });

  it('routes default pushes to every unbound known chat and prefers explicit bindings', async () => {
    const { gw, bridge, events } = await connected({ defaultGroupId: 'g1' });
    await gw.command('/bind 2', { chatid: 'other' });
    gw.send('', { chatid: undefined, chattype: 'single', event: { eventtype: 'enter_chat' } }, 'aibot_event_callback');
    await gw.command('/groups', { chatid: 'team' });
    expect(bridge.getStatus().knownChats).toContainEqual(expect.objectContaining({ chatId: 'li', chatType: 'single' }));
    events('g1', turn('arch', '同步'));
    await bridge.testPush('team', 'barrier');
    expect(gw.pushes().filter(f => f.body?.markdown?.content.endsWith('同步')).map(f => [f.body!.chatid, f.body!.chat_type]).sort())
      .toEqual([['li', 1], ['team', 2]]);
    bridge.bindChat('team', 'g1');
    events('g1', turn('arch', '显式绑定'));
    await bridge.testPush('team', 'barrier');
    expect(gw.pushes().filter(f => f.body?.markdown?.content.endsWith('显式绑定')).map(f => f.body!.chatid)).toEqual(['team']);
  });

  it('waits for matching proactive acks and reports missing chats, rejection, timeout and shutdown', async () => {
    const { gw, bridge } = await connected();
    expect(await bridge.testPush()).toMatchObject({ ok: false, error: expect.stringContaining('会话') });
    await gw.command('/help', { chatid: 'newest', chattype: 'single' });
    gw.hooks.onFrame = () => {};
    const first = bridge.testPush(undefined, '一');
    const second = bridge.testPush(undefined, '二');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(1), poll);
    expect(gw.pushes()[0].body).toMatchObject({ chatid: 'newest', chat_type: 1, msgtype: 'markdown', markdown: { content: '一' } });
    gw.ack(gw.sockets[0], gw.pushes()[0], 3, '发送失败');
    expect(await first).toEqual({ ok: false, error: '发送失败' });
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(2), poll);
    expect(gw.pushes()[1].body?.markdown?.content).toBe('二');
    expect(await second).toMatchObject({ ok: false, error: expect.stringContaining('超时') });
    const pending = bridge.testPush('chat');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(3), poll);
    bridge.stop();
    expect(await pending).toMatchObject({ ok: false });
    expect(await bridge.testPush()).toMatchObject({ ok: false, error: expect.stringContaining('连接') });
  });

  it('acknowledges a slow command within the callback deadline, then sends its result', async () => {
    const { gw, host } = await connected({ defaultGroupId: 'g1' });
    let finish!: () => void;
    host.sendGroupMessage.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const started = Date.now();
    const id = gw.send('慢操作');
    await vi.waitFor(() => expect(gw.frames.find(f => f.headers.req_id === id)?.body?.stream?.finish).toBe(true), { ...poll, timeout: 4700 });
    expect(Date.now() - started).toBeLessThan(5000);
    finish();
    await vi.waitFor(() => expect(gw.pushes()[0]?.body?.markdown?.content).toContain('已送达'), poll);
    expect(gw.frames.filter(f => f.headers.req_id === id)).toHaveLength(1);
  });

  it('exposes status and all six workbench calls and auto-starts after service restart', async () => {
    const gw = await gateway();
    const dir = tempDir();
    const service = createService(dir);
    cleanup.push(() => service.shutdown());
    const statuses: WeComBotStatus[] = [];
    service.on('push', (msg: PushMessage) => { if (msg.kind === 'wecomStatus') statuses.push(msg.status); });
    expect((await service.wbGetWeComStatus()).enabled).toBe(false);
    expect((await service.wbStartWeCom()).lastError).toContain('Bot ID');
    await service.wbSaveWeComConfig({ enabled: true, wsUrl: gw.url, botId: 'bot', secret: 'persist-value' });
    await vi.waitFor(() => expect(statuses.at(-1)?.authenticated).toBe(true), poll);
    expect((await service.wbBindWeComChat('room', 'g1')).chatBindings.room).toBe('g1');
    expect(await service.wbTestWeComPush()).toEqual({ ok: true });
    expect((await service.wbStopWeCom()).connected).toBe(false);
    expect((await service.wbTestWeComPush()).ok).toBe(false);
    await service.wbStartWeCom();
    await vi.waitFor(async () => expect((await service.wbGetWeComStatus()).authenticated).toBe(true), poll);
    await service.shutdown();
    const next = createService(dir);
    cleanup.push(() => next.shutdown());
    await next.init();
    await vi.waitFor(async () => expect((await next.wbGetWeComStatus()).authenticated).toBe(true), poll);
    expect((await next.wbBindWeComChat('room', null)).chatBindings).toEqual({});
  });
});

const appConfig = { enabled: true, corpId: 'corp', appSecret: 'private-app-secret', memberUserIds: ['li', 'wu'], viaCageSsh: false,
  groupNamePrefix: 'AC·', apiBaseUrl: 'https://wecom.test' };
const json = (body: unknown) => ({ status: 200, text: JSON.stringify(body) });

describe('WeCom self-built app sync', () => {
  it('expires tokens early, isolates routes, and rejects non-local HTTP before sending credentials', async () => {
    let tokens = 0;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    cleanup.push(() => clock.mockRestore());
    const transport = vi.fn(async ({ url }: { url: string }) => url.includes('/gettoken?')
      ? json({ errcode: 0, access_token: `token-${++tokens}`, expires_in: 300 }) : json({ errcode: 0, chat_info: { chatid: 'ac1' } }));
    const client = new WeComAppApiClient({ transport });
    expect(await client.getAppChat(appConfig, 'ac1')).toMatchObject({ chat_info: { chatid: 'ac1' } });
    clock.mockReturnValue(180999);
    await client.getAppChat(appConfig, 'ac1');
    expect(tokens).toBe(1);
    clock.mockReturnValue(181000);
    await client.getAppChat(appConfig, 'ac1');
    await client.getAppChat({ ...appConfig, viaCageSsh: true }, 'ac1');
    expect(tokens).toBe(3);
    expect(transport.mock.calls.at(-1)?.[0]).toMatchObject({ url: 'https://wecom.test/cgi-bin/appchat/get?access_token=token-3&chatid=ac1',
      method: 'GET', viaCageSsh: true });
    transport.mockClear();
    await expect(client.getAppChat({ ...appConfig, apiBaseUrl: 'http://localhost.example.com' }, 'ac1')).rejects.toThrow('HTTPS');
    expect(transport).not.toHaveBeenCalled();
  });

  it('creates stable API-compatible IDs and enforces the six-button catalog limit', () => {
    const id = deterministicWeComChatId('组一');
    expect(id).toMatch(/^ac[0-9a-f]{24}$/);
    expect(deterministicWeComChatId('组一')).toBe(id);
    expect(deterministicWeComChatId('组二')).not.toBe(id);
    const groups = Array.from({ length: 7 }, (_, i) => ({ ...group('g1').summary, id: String(i), name: '📚'.repeat(12) + i }));
    const { card, markdown } = buildGroupCatalogCard(groups, '0', new Set(['6']));
    expect(card?.button_list).toHaveLength(6);
    expect(card?.button_list[0]).toMatchObject({ key: 'ac:bind:0', style: 1 });
    expect(card?.button_list.every(b => b.text.length <= 16)).toBe(true);
    expect(card?.button_list.at(-1)?.key).toBe('ac:list');
    expect(card?.task_id).toMatch(/^ac_cat_.{12}$/);
    expect(markdown).toContain('★已绑定');
    expect(markdown).toContain('🔗已建企微群');
    expect(buildGroupCatalogCard(groups.slice(0, 6)).card?.button_list.at(-1)?.key).toBe('ac:bind:5');
    expect(buildGroupCatalogCard([]).card).toBeUndefined();
  });

  it('validates Cage config and reports direct, relayed and configured fallback IPv4 through the service', async () => {
    const base = tempDir(), cage = join(base, 'ClaudeCage');
    mkdirSync(cage);
    vi.stubEnv('LOCALAPPDATA', base);
    cleanup.push(() => { vi.unstubAllEnvs(); });
    expect(readCageSshConfig(cage)).toBeUndefined();
    const file = join(cage, 'app-config.json');
    writeFileSync(file, 'bad json');
    expect(readCageSshConfig(cage)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ connectionMode: 'vps', vmIp: '203.0.113.20', sshKey: '/test/key', sshPort: '2222', vmUser: 'tester' }));
    expect(readCageSshConfig(cage)).toMatchObject({ sshPort: 2222, vmUser: 'tester' });
    const service = createService();
    cleanup.push(() => service.shutdown());
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ip: '198.51.100.1' }));
    cleanup.push(() => fetchSpy.mockRestore());
    expect(await service.wbGetWeComEgressIp(false)).toEqual({ ok: true, source: 'direct', ip: '198.51.100.1' });
    expect(fetchSpy.mock.calls[0][0]).toBe('https://api.ipify.org?format=json');
    const transport = vi.fn().mockResolvedValueOnce(json({ ip: '198.51.100.2' })).mockRejectedValueOnce(new Error('offline'));
    const client = new WeComAppApiClient({ transport });
    // Exercise the service entry point with an isolated relay transport, never the user's actual VPS.
    const probeViaTransport = client.probeEgressIp.bind(client);
    const probe = vi.spyOn(WeComAppApiClient.prototype, 'probeEgressIp').mockImplementation(probeViaTransport);
    cleanup.push(() => probe.mockRestore());
    expect((await service.wbGetWeComStatus()).appSync.cageVpsIp).toBe('203.0.113.20');
    expect(await service.wbGetWeComEgressIp()).toEqual({ ok: true, source: 'cage-ssh', ip: '198.51.100.2' });
    expect(await service.wbGetWeComEgressIp(true)).toEqual({ ok: true, source: 'cage-config', ip: '203.0.113.20' });
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({ viaCageSsh: true, timeoutMs: 5000 }));
  });

  it('creates and adopts via workbench sync, caches and refreshes tokens once, and persists bindings and masked status', async () => {
    const dir = tempDir(), service = createService(dir);
    cleanup.push(() => service.shutdown());
    const cfg = { ...group('g1').config, cwd: tempDir() };
    const id = await service.createGroup(cfg);
    const second = await service.createGroup({ ...cfg, name: '第二组' });
    const calls: { path: string; token: string | null; body?: Record<string, unknown> }[] = [];
    let tokens = 0, fail = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, req) => {
      const u = new URL(String(url));
      const body = req?.body ? JSON.parse(String(req.body)) : undefined;
      const path = u.pathname.split('/').pop()!;
      calls.push({ path, token: u.searchParams.get('access_token'), body });
      if (path === 'gettoken') {
        expect(u.searchParams.get('corpsecret')).toBe(appConfig.appSecret);
        return Response.json({ errcode: 0, access_token: 'token' + ++tokens, expires_in: 7200 });
      }
      if (fail) return Response.json({ errcode: fail, errmsg: appConfig.appSecret });
      if (calls.at(-1)?.token === 'token1') return Response.json({ errcode: 42001 });
      if (path === 'create' && body.chatid === deterministicWeComChatId(second)) return Response.json({ errcode: 86215 });
      return Response.json({ errcode: 0 });
    });
    cleanup.push(() => fetchSpy.mockRestore());
    await service.wbSaveWeComConfig({ appSync: appConfig });
    const result = await service.wbSyncWeComGroups();
    expect(result.ok).toBe(true);
    expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ groupId: id, action: 'created' }), expect.objectContaining({ groupId: second, action: 'adopted' })]));
    expect(tokens).toBe(2);
    const chatId = deterministicWeComChatId(id);
    expect(calls).toContainEqual({ path: 'create', token: 'token2', body: { chatid: chatId, name: 'AC·登录项目', owner: 'li', userlist: ['li', 'wu'] } });
    expect(calls).toContainEqual({ path: 'update', token: 'token2', body: { chatid: deterministicWeComChatId(second), name: 'AC·第二组' } });
    const restarted = fixture(dir).bridge.getStatus();
    expect(restarted.chatBindings[chatId]).toBe(id);
    expect(restarted.appSync).toMatchObject({ hasAppSecret: true, appSecretMasked: '****', syncedGroups: { [id]: { chatId, name: 'AC·登录项目' } } });
    expect(JSON.stringify(restarted)).not.toContain(appConfig.appSecret);
    const actual = await service.getGroup(id);
    const getGroup = vi.spyOn(service, 'getGroup').mockResolvedValue({ ...actual, events: [stamp(message('工作台历史回放'), 10)] });
    cleanup.push(() => getGroup.mockRestore());
    expect(await service.wbReplayWeComHistory(id, { count: 1 })).toEqual({ ok: true, count: 1 });
    expect(calls.at(-1)).toMatchObject({ path: 'send', body: { chatid: chatId, markdown: { content: expect.stringContaining('工作台历史回放') } } });
    fail = 60020;
    expect((await service.wbSyncWeComGroups({ groupId: id })).error).toMatch(/60020.*企业可信 IP.*Claude Cage VPS/);
    fail = 42001;
    const before = calls.length;
    expect((await service.wbSyncWeComGroups({ groupId: id })).ok).toBe(false);
    expect(calls.slice(before).map(c => c.path)).toEqual(['update', 'gettoken', 'update']);
    expect(JSON.stringify(await service.wbGetWeComStatus())).not.toContain(appConfig.appSecret);
  });

  it('automatically syncs service group creation, rename and deletion while the bot is stopped', async () => {
    const service = createService();
    cleanup.push(() => service.shutdown());
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => Response.json(String(url).includes('/gettoken?')
      ? { errcode: 0, access_token: 'token' } : { errcode: 0 }));
    cleanup.push(() => fetchSpy.mockRestore());
    await service.wbSaveWeComConfig({ appSync: appConfig });
    const config = { ...group('g1').config, cwd: tempDir() };
    const id = await service.createGroup(config);
    const record = async () => (await service.wbGetWeComStatus()).appSync.syncedGroups[id];
    await vi.waitFor(async () => expect((await record())?.name).toBe('AC·登录项目'), poll);
    await service.updateGroup(id, { ...config, name: '完成组' });
    await vi.waitFor(async () => expect((await record())?.name).toBe('AC·完成组'), poll);
    expect(await service.wbReplayWeComHistory(id)).toEqual({ ok: true, count: 0 });
    await service.wbBindWeComChat('manual', id);
    await service.deleteGroup(id);
    await vi.waitFor(async () => expect(await service.wbGetWeComStatus()).toMatchObject({ chatBindings: {}, appSync: { syncedGroups: {} } }), poll);
    expect(await record()).toBeUndefined();
    expect(Object.values((await service.wbGetWeComStatus()).chatBindings)).not.toContain(id);
    expect(fetchSpy.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/cgi-bin/gettoken', '/cgi-bin/appchat/create', '/cgi-bin/appchat/update']);
  });

  it('replays only newer sequences on sync and pushes live events with REST when offline or after a WS rejection', async () => {
    const sent: string[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      if (req.url.includes('/gettoken?')) return json({ errcode: 0, access_token: 't' });
      if (req.url.includes('/send?')) {
        const body = req.body as { markdown: { content: string } };
        expect(req.method).toBe('POST');
        expect(body).toMatchObject({ chatid: deterministicWeComChatId('g1'), msgtype: 'markdown', safe: 0 });
        sent.push(body.markdown.content);
      }
      return json({ errcode: 0 });
    } });
    const gw = await gateway();
    const { bridge, groups, events, listeners, dir } = fixture(undefined, {}, app);
    bridge.saveConfig({ appSync: appConfig });
    expect(bridge.start()).toMatchObject({ running: false, lastError: undefined });
    groups[0].events.push(stamp(message('第一条'), 1), stamp(task('start'), 2), stamp(turn('arch', '第一次答复'), 3));
    const sync = () => bridge.syncGroups({ groupId: 'g1' });
    const initial = await Promise.all([sync(), sync()]);
    expect(initial.map(s => s.items[0].replayedCount)).toEqual([2, 0]);
    expect(sent[0]).toContain('**🧑【登录项目】指令**：第一条');
    expect(sent[0]).not.toContain('已开始');
    groups[0].events.push(stamp(message('第二条'), 4));
    expect((await sync()).items[0].replayedCount).toBe(1);
    expect(sent[1]).not.toContain('第一条');
    expect(fixture(dir).bridge.getStatus().appSync.syncedGroups.g1.replayedSeq).toBe(4);
    expect(await bridge.replayHistory('g1', { count: 1 })).toEqual({ ok: true, count: 1 });
    expect(sent[2]).toContain('第二条');
    events('g1', turn('arch', '离线推送'));
    await vi.waitFor(() => expect(sent.at(-1)).toContain('离线推送'), poll);
    bridge.saveConfig({ enabled: true, botId: 'bot', secret: 's', wsUrl: gw.url });
    await vi.waitFor(() => expect(bridge.getStatus().authenticated).toBe(true), poll);
    events('g1', turn('arch', '首选长连接'));
    await vi.waitFor(() => expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('首选长连接'), poll);
    expect(sent.join('')).not.toContain('首选长连接');
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, frame, 7, '不支持此群');
    events('g1', turn('arch', '回退 REST'));
    await vi.waitFor(() => expect(sent.at(-1)).toContain('回退 REST'), poll);
    expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('回退 REST');
    bridge.stop();
    expect(listeners.size).toBe(1);
    expect((await bridge.replayHistory('g1', { chatId: 'unrelated' })).ok).toBe(false);
    bridge.saveConfig({ appSync: { enabled: false } });
    expect(listeners.size).toBe(0);
  });
});

describe('WeCom interactive catalog and history', () => {
  it('publishes catalog changes to DMs and honors the autoPushCatalog switch', async () => {
    const { gw, bridge, groups } = await connected();
    const dm = { chatid: undefined, chattype: 'single' };
    await gw.command('/help', dm);
    await gw.command('/help');
    groups[0].summary.name = '新名称';
    bridge.onGroupChanged('updated', 'g1');
    await vi.waitFor(() => expect(gw.pushes()[0]?.body?.template_card?.button_list[0].text).toBe('新名称'), poll);
    expect(gw.pushes()[0]?.body?.chatid).toBe('li');
    bridge.saveConfig({ autoPushCatalog: false });
    groups.pop();
    bridge.onGroupChanged('deleted', 'g2');
    expect(await gw.command('/同步', dm)).toContain('已同步 1 个项目组');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(3), poll);
    // The manual sync delivers a catalog to the known DM and a card alongside the command response.
    expect(gw.pushes().every(f => f.body?.chatid === 'li')).toBe(true);
  });

  it('syncs cards to DMs, handles enter_chat and click-to-bind without chatid, and replays on commands', async () => {
    const { gw, bridge, groups } = await connected();
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f);
    groups[0].events.push(stamp(message('原始指令'), 1), stamp(turn('arch', '已处理'), 2));
    const dm = { chatid: undefined, chattype: 'single', from: { userid: 'li' } };
    const sendEvent = (event: object) => gw.send('', { ...dm, event }, 'aibot_event_callback');
    await gw.command('/help');
    const enter = await gw.reply(sendEvent({ eventtype: 'enter_chat' }));
    expect(enter.body?.template_card).toMatchObject({ card_type: 'button_interaction', button_list: [
      { key: 'ac:bind:g1' }, { key: 'ac:bind:g2' }] });
    expect((await bridge.syncGroups()).items.map(i => i.action)).toEqual(['catalog', 'catalog']);
    expect(gw.pushes().map(f => f.body?.chatid)).toEqual(['li']);
    const event = { eventtype: 'template_card_event', template_card_event: { event_key: 'ac:bind:g1', task_id: enter.body!.template_card!.task_id } };
    expect(parseCallback({ headers: { req_id: 'x' }, body: { ...dm, event } })).toMatchObject({ chatId: 'li', eventKey: 'ac:bind:g1', taskId: event.template_card_event.task_id });
    const click = await gw.reply(sendEvent(event));
    expect(click.body?.stream?.content).toContain('@架构师');
    expect(bridge.getStatus().chatBindings.li).toBe('g1');
    await vi.waitFor(() => expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('原始指令'), poll);
    const history = await gw.command('/历史 1', dm);
    expect(history).toContain('最近 1 条');
    expect(history).not.toContain('原始指令');
    expect((await gw.reply(sendEvent({ eventtype: 'template_card_event', event_key: 'ac:list' }))).body?.stream?.content).toContain('2. 发布项目');
    const before = gw.pushes().length;
    expect(await gw.command('/bind 登录 --no-history', dm)).toContain('登录项目');
    expect(await gw.command('/bind 项目', dm)).toContain('请使用 /bind');
    expect(gw.pushes()).toHaveLength(before);
    expect(await gw.command('/use G1', dm)).toContain('已绑定');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(before + 1), poll);
    expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('最近 2 条');
  });

  it('provides workbench hints and falls back to Markdown when passive and proactive cards are rejected', async () => {
    const gw = await gateway();
    const service = createService();
    cleanup.push(() => service.shutdown());
    expect((await service.wbSyncWeComGroups()).error).toContain('连接');
    await service.wbSaveWeComConfig({ appSync: { enabled: true } });
    expect((await service.wbSyncWeComGroups()).error).toContain('至少 2');
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f, f.body?.template_card ? 400 : 0);
    await service.wbSaveWeComConfig({ enabled: true, botId: 'bot', secret: 's', wsUrl: gw.url, appSync: { enabled: false } });
    await vi.waitFor(async () => expect((await service.wbGetWeComStatus()).authenticated).toBe(true), poll);
    expect((await service.wbSyncWeComGroups()).error).toContain('会话');
    await service.createGroup({ ...group('g1').config, cwd: tempDir() });
    const req = gw.send('', { eventtype: 'enter_chat', chattype: 'single', chatid: undefined }, 'aibot_event_callback');
    await vi.waitFor(() => expect(gw.frames.find(f => f.headers.req_id === req && f.body?.stream)?.body?.stream?.content).toContain('登录项目'), poll);
    expect(await service.wbSyncWeComGroups()).toMatchObject({ ok: true, items: [{ action: 'catalog' }] });
    expect(gw.pushes().slice(-2).map(f => f.body?.msgtype)).toEqual(['template_card', 'markdown']);
    expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('登录项目');
  });

  it('caps history at 30 meaningful items and skips disabled event types and task starts', () => {
    const detail = group('g1');
    detail.events = Array.from({ length: 35 }, (_, i) => stamp(message(`消息${i}!`), i));
    detail.events.push(stamp(task('start'), 35), stamp(turn('arch'), 36));
    const replay = formatHistoryReplay(detail, {}, 100, { pushMode: 'full', pushAsks: false, pushTurns: false, pushTaskStatus: true, maxMsgChars: 200 });
    expect(replay).toMatchObject({ count: 30, lastSeq: 34 });
    expect(replay.chunks.length).toBeGreaterThan(1);
    expect(replay.chunks.join('')).not.toContain('消息4!');
  });
});
