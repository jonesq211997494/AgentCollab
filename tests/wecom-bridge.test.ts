import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WeComBridge } from '../src/core/wecom/bridge';
import { deterministicWeComChatId, readCageSshConfig, WeComAppApiClient } from '../src/core/wecom/app-api';
import { stripLeadingBotMention } from '../src/core/wecom/commands';
import { buildGroupCatalogCard, buildWelcomeText, chunkMarkdownForWeCom, formatGroupEvent, formatHistoryReplay } from '../src/core/wecom/formatter';
import { DEFAULT_WS_URL, parseCallback, parseFrame, type WeComFrame, type WeComTemplateCard } from '../src/core/wecom/protocol';
import { ChatRateLimiter } from '../src/core/wecom/rate-limit';
import { REPORTER_PID } from '../src/shared/groups';
import { PLANNER_PID, SUPERVISOR_PID } from '../src/shared/oversight';
import { CHOOSER_PID, GROWTH_PID_PREFIX } from '../src/shared/staff';
import type { GroupDetail, GroupEventBody, PushMessage } from '../src/shared/types';
import type { CageNodeStatus, WeComBotConfigPatch, WeComBotStatus } from '../src/shared/workbench';
import { createService, tempDir } from './helpers';

interface Peer { send(data: string): void; terminate(): void }
const gateways = vi.hoisted(() => new Map<string, (peer: Peer, data: string) => void>());
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class WebSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    readonly peer: Peer = { send: data => { if (this.readyState === 1) this.emit('message', data); }, terminate: () => this.terminate() };
    constructor(private readonly url: string) {
      super();
      if (!gateways.has(url)) throw new Error('Unexpected WebSocket destination');
      queueMicrotask(() => { if (!this.readyState) { this.readyState = 1; this.emit('open'); } });
    }
    send(data: string, callback: () => void) {
      queueMicrotask(() => { if (this.readyState === 1) gateways.get(this.url)?.(this.peer, data); callback(); });
    }
    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.emit('close'));
    }
  }
  return { WebSocket };
});

const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  const home = tempDir();
  for (const key of ['LOCALAPPDATA', 'HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  vi.stubGlobal('fetch', async () => { throw new Error('Unexpected HTTP request'); });
  cleanup.push(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
});
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const poll = { interval: 5, timeout: 2000 };
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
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
    expect(cb({ msgtype: 'video', video: { url: 'https://example.test/v' } })?.text).toBe('[收到视频]');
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

// In-memory gateway. Acks and callbacks from one server turn arrive in the same read.
interface Received extends WeComFrame {
  headers: { req_id: string };
  body?: { stream?: { id: string; finish: boolean; content: string }; markdown?: { content: string }; chatid?: string; chat_type?: number;
    msgtype?: string; template_card?: WeComTemplateCard; text?: { content: string }; response_type?: string; userids?: string[] };
}
async function gateway() {
  const url = `ws://mock.test/${gateways.size}`;
  cleanup.push(() => { gateways.delete(url); });
  const frames: Received[] = [];
  const sockets: Peer[] = [];
  const ack = (ws: Peer, frame: Received, code = 0, errmsg?: string) =>
    ws.send(JSON.stringify({ headers: frame.headers, errcode: code, errmsg }));
  const hooks = { onFrame: (ws: Peer, frame: Received) => { if (frame.cmd !== 'aibot_respond_msg') ack(ws, frame); } };
  gateways.set(url, (ws, raw) => {
    if (!sockets.includes(ws)) sockets.push(ws);
    const frame: Received = JSON.parse(raw);
    frames.push(frame);
    hooks.onFrame(ws, frame);
  });
  let seq = 0;
  const send = (text: string, overrides: Record<string, unknown> = {}, cmd = 'aibot_msg_callback') => {
    const id = `req-${++seq}`;
    sockets.at(-1)!.send(JSON.stringify({ cmd, headers: { req_id: id }, body: { msgid: `m-${seq}`, chattype: 'group', chatid: 'room',
      from: { userid: 'li', name: '小李' }, msgtype: 'text', text: { content: text }, ...overrides } }));
    return id;
  };
  // The frame the bridge sent with this req_id and command (respond_msg, respond_welcome_msg, respond_update_msg).
  const frame = async (id: string, cmd = 'aibot_respond_msg') => {
    let result: Received | undefined;
    await vi.waitFor(() => { result = frames.find(f => f.cmd === cmd && f.headers.req_id === id); expect(result).toBeDefined(); }, poll);
    return result!;
  };
  const reply = (id: string) => frame(id);
  return { url, ack, sockets, hooks, frames, send, reply, frame,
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
    answerApproval: vi.fn(async (_groupId: string, _taskId: string, _askId: string, _choice: string) => {}),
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
async function connected(patch: WeComBotConfigPatch = {}, timing: Parameters<typeof fixture>[1] = {}) {
  const gw = await gateway();
  const f = fixture(undefined, timing);
  f.bridge.saveConfig({ botId: 'bot', secret: 'test-secret', wsUrl: gw.url, enabled: true, ...patch });
  await vi.waitFor(() => expect(f.bridge.getStatus().authenticated).toBe(true), poll);
  return { ...f, gw };
}

describe('WeComBridge plan approvals', () => {
  const config: WeComBotConfigPatch = {
    approvalChatIds: ['room'], allowedUserIds: ['li'], chatBindings: { room: 'g1', other: 'g1' },
    pushAsks: true, pushTurns: true, pushTaskStatus: true, pushMode: 'full',
  };
  const start: GroupEventBody = { type: 'group.task', state: 'start', kind: 'task', taskId: 'private-task', title: 'private-title' };
  const plan: GroupEventBody = {
    type: 'ask', planApproval: true, askId: 'private-ask', question: '是否按这个计划开始实现？', detail: 'private-plan',
    options: ['approve', 'revise', 'cancel'].map(id => ({ id, label: `private-${id}` })),
  };

  async function pending() {
    const f = await connected(config);
    f.events('g1', start, plan);
    const token = await vi.waitFor(() => {
      const text = f.gw.pushes().map(frame => frame.body?.markdown?.content).join('\n');
      const match = /\/approve ([0-9a-f]{24})(?=\s|$)/.exec(text);
      expect(match).not.toBeNull();
      expect(text).toContain(`/cancel ${match![1]}`);
      return match![1];
    }, poll);
    return { ...f, token };
  }

  it.each(['approve', 'cancel'])('routes /%s once through the task-scoped hook, not the ordinary command handlers', async choice => {
    const { gw, host, token } = await pending();
    await gw.command(`/${choice} ${token}`);
    expect(host.answerApproval.mock.calls).toEqual([['g1', 'private-task', 'private-ask', choice]]);
    await gw.command(`/approve ${token}`);
    await gw.command(`/cancel ${token}`);
    expect(host.answerApproval).toHaveBeenCalledTimes(1);
    expect(host.answerGroup).not.toHaveBeenCalled();
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
    expect(host.sendGroupMessage).not.toHaveBeenCalled();
  });

  it('rejects the wrong sender, another bound chat and ordinary commands without consuming the token', async () => {
    const { gw, host, token } = await pending();
    await gw.command(`/approve ${token}`, { from: { userid: 'unknown' } });
    await gw.command(`/cancel ${token}`, { chatid: 'other' });
    await gw.command(`/revise ${token}`);
    await gw.command('/answer 1');
    await gw.command('/stop', { chatid: 'other' });
    await gw.command('普通消息', { chatid: 'other' });
    expect(host.answerApproval).not.toHaveBeenCalled();
    expect(host.answerGroup).not.toHaveBeenCalled();
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
    expect(host.sendGroupMessage).not.toHaveBeenCalled();
    await gw.command(`/approve ${token}`);
    expect(host.answerApproval).toHaveBeenCalledTimes(1);
  });

  it('revokes an outstanding token when the plan is answered locally', async () => {
    const { gw, host, events, token } = await pending();
    events('g1', { type: 'answer', askId: 'private-ask', choice: 'revise' });
    await gw.command(`/approve ${token}`);
    expect(host.answerApproval).not.toHaveBeenCalled();
    expect(host.answerGroup).not.toHaveBeenCalled();
  });

  it('rejects a token after five minutes', async () => {
    const { gw, host, token } = await pending();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000);
    try { await gw.command(`/cancel ${token}`); } finally { clock.mockRestore(); }
    expect(host.answerApproval).not.toHaveBeenCalled();
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
  });

  it('requires a user allowlist and an explicit binding for every approval chat, even with a default group', () => {
    const { bridge } = fixture();
    expect(() => bridge.saveConfig({ ...config, allowedUserIds: [] })).toThrow(/白名单/);
    expect(() => bridge.saveConfig({ ...config, approvalChatIds: ['room', 'unbound'], defaultGroupId: 'g1' })).toThrow(/绑定/);
  });

  it('does not issue or accept approval tokens when approval mode is disabled', async () => {
    const { bridge, gw, host, events } = await connected({ ...config, approvalChatIds: [] });
    await gw.command('/help');
    events('g1', start, plan);
    expect(await bridge.testPush('room', 'barrier')).toEqual({ ok: true });
    expect(JSON.stringify(gw.pushes())).not.toMatch(/\/(approve|cancel) [0-9a-f]{24}/);
    await gw.command(`/approve ${'a'.repeat(24)}`);
    await gw.command(`/cancel ${'b'.repeat(24)}`);
    expect(host.answerApproval).not.toHaveBeenCalled();
    expect(host.answerGroup).not.toHaveBeenCalled();
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
    expect(host.sendGroupMessage).not.toHaveBeenCalled();
  });

  it('keeps a queued message on its own /bind route and restores the default after /unbind', async () => {
    const { gw, host, bridge } = await connected({ defaultGroupId: 'g1' });
    const ids = ['/bind 2 --no-history', '第一条', '/unbind', '第二条'].map(text => gw.send(text));
    const replies = await Promise.all(ids.map(id => gw.reply(id)));
    expect(replies[0].body?.stream?.content).toContain('发布项目');
    expect(replies[2].body?.stream?.content).toContain('解除');
    expect(host.sendGroupMessage.mock.calls).toEqual([['g2', '第一条', []], ['g1', '第二条', []]]);
    expect(bridge.getStatus().chatBindings).toEqual({});
  });

  it.each(['/bind 2 --no-history', '/unbind'])('keeps another chat’s slow and queued commands in order across %s', async command => {
    const { gw, bridge, host, groups } = await connected({ defaultGroupId: 'g1', chatBindings: { other: 'g1' } });
    const slow = gate();
    host.getGroup.mockImplementationOnce(async () => { await slow.wait; return groups[0]; });
    const ids = ['第一条', '/bind 2 --no-history', '第二条'].map(text => gw.send(text));
    await vi.waitFor(() => expect(host.getGroup).toHaveBeenCalledTimes(1), poll);
    await gw.command(command, { chatid: 'other' });
    expect(bridge.getStatus().chatBindings.other).toBe(command === '/unbind' ? undefined : 'g2');
    const last = gw.send('第三条');
    slow.release();
    await gw.reply(last);
    expect(host.sendGroupMessage.mock.calls).toEqual([['g1', '第一条', []], ['g2', '第二条', []], ['g2', '第三条', []]]);
    expect(gw.frames.filter(f => ids.includes(f.headers.req_id)).map(f => f.headers.req_id)).toEqual(ids);
  });

  it.each(['rebind', 'config change', 'round trip', 'reconnect'])('abandons a slow command and its queued side effects after a %s', async change => {
    const { gw, bridge, host, groups } = await connected({ ...config, approvalChatIds: [] });
    const slow = gate();
    host.getGroup.mockImplementationOnce(async () => { await slow.wait; return groups[0]; });
    const ids = ['旧消息', '/stop', '/bind 1', '/report'].map(text => gw.send(text));
    await vi.waitFor(() => expect(host.getGroup).toHaveBeenCalledTimes(1), poll);
    if (change === 'rebind') bridge.bindChat('room', 'g2');
    if (change === 'config change') {
      bridge.saveConfig({ pushMode: 'summary' });
      // A subsequent ordered bind must not revive a queue invalidated by an external save.
      await gw.command('/bind 2 --no-history', { chatid: 'other' });
    }
    if (change === 'round trip') {
      bridge.saveConfig({ approvalChatIds: ['room'] });
      bridge.saveConfig({ approvalChatIds: [] });
    }
    if (change === 'reconnect') {
      gw.sockets[0].terminate();
      await vi.waitFor(() => expect(bridge.getStatus()).toMatchObject({ authenticated: true, stats: { reconnectCount: 1 } }), poll);
    }
    // A fresh route must not wait behind a stalled lookup on an invalidated route.
    await gw.command('新消息');
    slow.release();
    await gw.command('/help');
    expect(host.sendGroupMessage.mock.calls).toEqual([[change === 'rebind' ? 'g2' : 'g1', '新消息', []]]);
    expect(host.cancelGroupTask).not.toHaveBeenCalled();
    expect(host.requestGroupReport).not.toHaveBeenCalled();
    expect(gw.frames.some(f => ids.includes(f.headers.req_id))).toBe(false);
  });

  it('does not send queued events, welcome, history, catalogs or tests across a mode round trip', async () => {
    const { gw, bridge, host, groups, events } = await connected({ ...config, approvalChatIds: [] });
    groups[0].events.push(stamp(message('private-history')));
    const slow = gate();
    host.listGroups.mockImplementation(async () => { await slow.wait; return groups.map(g => g.summary); });
    host.getGroup.mockImplementation(async () => { await slow.wait; return groups[0]; });
    gw.send('', { chattype: 'single', chatid: undefined, event: { eventtype: 'enter_chat' } }, 'aibot_event_callback');
    bridge.onGroupChanged('updated', 'g1');
    events('g1', turn('arch', 'private-turn'));
    const replay = bridge.replayHistory('g1', { chatId: 'room' });
    const test = bridge.testPush('room', 'private-test');
    await vi.waitFor(() => {
      expect(host.getGroup).toHaveBeenCalledTimes(2);
      expect(host.listGroups).toHaveBeenCalledTimes(2);
    }, poll);
    bridge.saveConfig({ approvalChatIds: ['room'] });
    const blocked = bridge.testPush('other', 'private-blocked');
    bridge.saveConfig({ approvalChatIds: [] });
    slow.release();
    for (const result of await Promise.all([replay, test, blocked])) expect(result.ok).toBe(false);
    expect(await bridge.testPush('room', 'barrier')).toEqual({ ok: true });
    expect(gw.frames.map(f => f.cmd)).toEqual(['aibot_subscribe', 'aibot_send_msg']);
    expect(gw.pushes()[0].body?.markdown?.content).toBe('barrier');
  });

  it('invalidates throttled replies, cards and test messages on entering approval-only mode', async () => {
    const { gw, bridge } = await connected({ ...config, approvalChatIds: [] }, { chatLimits: [{ windowMs: 60_000, max: 1 }] });
    await gw.command('/help');
    gw.send('/groups');
    await vi.waitFor(() => expect(bridge.getStatus().throttle.queued).toBe(2), poll);
    const pending = bridge.testPush('room', 'private-test');
    bridge.saveConfig({ approvalChatIds: ['room'] });
    expect((await pending).ok).toBe(false);
    expect(bridge.getStatus().throttle.queued).toBe(0);
    expect(gw.frames.map(f => f.cmd)).toEqual(['aibot_subscribe', 'aibot_respond_msg']);
  });

  it('does not reuse tokens or queued approval notices after reconnect', async () => {
    const { gw, bridge, events, host, token } = await pending();
    const before = gw.pushes().length;
    events('g1', turn('arch'), turn('arch'));
    gw.sockets[0].terminate();
    await vi.waitFor(() => expect(bridge.getStatus()).toMatchObject({ authenticated: true, stats: { reconnectCount: 1 } }), poll);
    await gw.command(`/approve ${token}`);
    expect(host.answerApproval).not.toHaveBeenCalled();
    expect(gw.pushes()).toHaveLength(before);
  });

  it('sends only generic notices to the approved chat and issues a token only for a running plan decision', async () => {
    const { gw, events, emit } = await connected(config);
    // Observe each ineligible ask before a later event can revoke its queued token.
    events('g1', plan);
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(1), poll);
    expect(JSON.stringify(gw.pushes())).not.toMatch(/\/(approve|cancel)/);
    events('g1', start, ask('private-other'));
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(3), poll);
    expect(JSON.stringify(gw.pushes())).not.toMatch(/\/(approve|cancel)/);
    events('g1', turn('arch', 'private-turn'), message('private-message', true),
      { type: 'result', title: 'private-result', markdown: 'private-body' });
    emit({ kind: 'groupNotice', groupId: 'g1', level: 'done', title: 'private-notice', body: 'private-details' });
    // The final plan notice follows all preceding notices in the chat's send queue.
    events('g1', plan);
    await vi.waitFor(() => expect(JSON.stringify(gw.pushes())).toContain('/approve '), poll);
    const frames = gw.pushes();
    expect(frames.every(frame => frame.body?.chatid === 'room')).toBe(true);
    const payload = JSON.stringify(frames.map(frame => frame.body));
    expect(payload.match(/\/approve /g)).toHaveLength(1);
    expect(payload).not.toMatch(/private-|登录项目|架构师|李总|继续部署|批准 部署|是否按这个计划开始实现|\/answer/);
  });
});

describe('WeComBridge over a WebSocket gateway', () => {
  it('handles callbacks following auth in the same read and rotates a manually started socket', async () => {
    const gw = await gateway();
    const { bridge, host } = fixture();
    gw.hooks.onFrame = (ws, frame) => {
      if (frame.cmd !== 'aibot_subscribe') return;
      const first = gw.sockets.length === 1;
      const cb = { cmd: 'aibot_msg_callback', headers: { req_id: first ? 'first' : 'second' },
        body: { from: { userid: 'li' }, msgtype: 'text', text: { content: first ? '第一次' : '第二次' } } };
      gw.ack(ws, frame);
      ws.send(JSON.stringify(cb));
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
    for (const part of ['登录项目', '空闲', '@架构师', '继续部署？', '2. 暂缓', 'Claude Cage', '只读', '挂载 未知', '席位 未知']) expect(status).toContain(part);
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
    expect(texts[pieces.length]).toContain('本机');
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
  const approvals = { approvalChatIds: ['room'], allowedUserIds: ['li'], chatBindings: { room: 'g1' } };

  it.each(['gettoken', 'create'])('stops in-flight and queued app sync if approval mode changes during %s', async pause => {
    const slow = gate();
    const calls: string[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      const action = new URL(req.url).pathname.split('/').pop()!;
      calls.push(action);
      if (action === pause) await slow.wait;
      return action === 'gettoken' ? json({ errcode: 0, access_token: 't' }) : json({ errcode: 86215 });
    } });
    const { bridge, host, dir } = fixture(undefined, {}, app);
    bridge.saveConfig({ appSync: appConfig });
    const inFlight = bridge.syncGroups();
    await vi.waitFor(() => expect(calls).toContain(pause), poll);
    const queued = bridge.syncGroups();
    bridge.saveConfig(approvals);
    const blocked = bridge.syncGroups();
    bridge.onGroupChanged('created', 'g2');
    bridge.saveConfig({ approvalChatIds: [] });
    slow.release();
    for (const result of await Promise.all([inFlight, queued, blocked])) expect(result.ok).toBe(false);
    expect(calls).toEqual(pause === 'gettoken' ? ['gettoken'] : ['gettoken', 'create']);
    expect(host.listGroups).toHaveBeenCalledTimes(1);
    expect(host.getGroup).not.toHaveBeenCalled();
    expect(fixture(dir).bridge.getStatus()).toMatchObject({ chatBindings: { room: 'g1' }, appSync: { syncedGroups: {} } });
    expect(bridge.getStatus().appSync.lastSyncAt).toBeUndefined();
  });

  it('refuses to replay through a synced app chat after it is rebound to a different project', async () => {
    const sent: unknown[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      if (req.url.includes('/gettoken?')) return json({ errcode: 0, access_token: 't' });
      if (req.url.includes('/send?')) sent.push(req.body);
      return json({ errcode: 0 });
    } });
    const { bridge, groups, host } = fixture(undefined, {}, app);
    bridge.saveConfig({ appSync: appConfig });
    groups[0].events.push(stamp(message('private-history')));
    expect((await bridge.syncGroups({ groupId: 'g1', replayHistory: false })).ok).toBe(true);
    bridge.bindChat(deterministicWeComChatId('g1'), 'g2');
    expect(await bridge.replayHistory('g1')).toMatchObject({ ok: false, count: 0 });
    expect(host.getGroup).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('stops app replay between chunks without advancing the cursor after a configuration change', async () => {
    const slow = gate();
    const sends: unknown[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      if (req.url.includes('/gettoken?')) return json({ errcode: 0, access_token: 't' });
      if (req.url.includes('/send?')) { sends.push(req.body); await slow.wait; }
      return json({ errcode: 0 });
    } });
    const { bridge, groups, events, dir } = fixture(undefined, {}, app);
    groups[0].events.push(stamp(message('私有'.repeat(2400)), 12));
    bridge.saveConfig({ appSync: appConfig });
    const sync = bridge.syncGroups({ groupId: 'g1' });
    await vi.waitFor(() => expect(sends).toHaveLength(1), poll);
    events('g1', turn('arch', 'private-turn'));
    bridge.saveConfig({ ...approvals, chatBindings: { ...bridge.getStatus().chatBindings, room: 'g1' } });
    slow.release();
    expect((await sync).ok).toBe(false);
    expect((await bridge.replayHistory('g1')).ok).toBe(false);
    expect(fixture(dir).bridge.getStatus().appSync.syncedGroups.g1.replayedSeq).toBeUndefined();
    expect(sends).toHaveLength(1);
  });

  it('does not let a late WS failure or a queued test reach an app chat after reconnect', async () => {
    const gw = await gateway();
    const sent: unknown[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      if (req.url.includes('/gettoken?')) return json({ errcode: 0, access_token: 't' });
      if (req.url.includes('/send?')) sent.push(req.body);
      return json({ errcode: 0 });
    } });
    const { bridge } = fixture(undefined, {}, app);
    bridge.saveConfig({ appSync: appConfig, enabled: true, botId: 'bot', secret: 's', wsUrl: gw.url });
    await vi.waitFor(() => expect(bridge.getStatus().authenticated).toBe(true), poll);
    expect((await bridge.syncGroups({ groupId: 'g1', replayHistory: false })).ok).toBe(true);
    gw.hooks.onFrame = (ws, f) => { if (f.cmd === 'aibot_subscribe') gw.ack(ws, f); };
    const first = bridge.testPush(undefined, 'in-flight');
    const queued = bridge.testPush(undefined, 'queued');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(1), poll);
    gw.sockets[0].terminate();
    await vi.waitFor(() => expect(bridge.getStatus()).toMatchObject({ authenticated: true, stats: { reconnectCount: 1 } }), poll);
    expect((await first).ok).toBe(false);
    expect((await queued).ok).toBe(false);
    expect(sent).toEqual([]);
    expect(gw.pushes()).toHaveLength(1);
  });

  it('keeps app delivery closed when the last approval group is deleted', async () => {
    const { bridge, listeners, dir } = fixture();
    bridge.saveConfig({ ...approvals, appSync: appConfig });
    bridge.onGroupChanged('deleted', 'g1');
    await vi.waitFor(() => expect(bridge.getStatus().approvalChatIds).toEqual([]), poll);
    expect(listeners.size).toBe(0);
    expect(fixture(dir).bridge.getStatus()).toMatchObject({ enabled: false, appSync: { enabled: false }, chatBindings: {} });
  });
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
    // SDK: button text should stay within about 10 characters. Count code points so emoji are never split.
    expect(card?.button_list.slice(0, 5).map(b => b.text)).toEqual(Array(5).fill('📚'.repeat(10)));
    expect(card?.button_list.every(b => Array.from(b.text).length <= 10)).toBe(true);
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
  it('never replays into an unrelated recent chat or an explicitly conflicting binding', async () => {
    const { bridge, gw, host, groups } = await connected({ chatBindings: { other: 'g2' } });
    groups[0].events.push(stamp(message('private-history')));
    await gw.command('/help', { chatid: 'other' });
    expect(await bridge.replayHistory('g1')).toMatchObject({ ok: false, count: 0 });
    expect(await bridge.replayHistory('g1', { chatId: ' other ' })).toMatchObject({ ok: false, count: 0 });
    // Recency alone is not an association, even if no explicit binding conflicts.
    await gw.command('/help', { chatid: 'unbound' });
    expect(await bridge.replayHistory('g1')).toMatchObject({ ok: false, count: 0 });
    expect(host.getGroup).not.toHaveBeenCalled();
    expect(gw.pushes()).toHaveLength(0);

    expect(await bridge.replayHistory('g1', { chatId: ' manual ' })).toEqual({ ok: true, count: 1 });
    bridge.bindChat('room', 'g1');
    expect(await bridge.replayHistory('g1')).toEqual({ ok: true, count: 1 });
    expect(gw.pushes().map(f => f.body?.chatid)).toEqual(['manual', 'room']);
    expect(gw.pushes().every(f => f.body?.markdown?.content.includes('private-history'))).toBe(true);
  });

  it('uses the unbound default chat for history but never a newer chat bound elsewhere', async () => {
    const { bridge, gw, groups } = await connected({ defaultGroupId: 'g1', chatBindings: { other: 'g2' } });
    groups[0].events.push(stamp(message('default-history')));
    await gw.command('/help');
    await gw.command('/help', { chatid: 'other' });
    expect(await bridge.replayHistory('g1')).toEqual({ ok: true, count: 1 });
    expect(gw.pushes().map(f => f.body?.chatid)).toEqual(['room']);
  });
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

  it('welcomes enter_chat with text, pushes the card, updates the clicked card in place and replays on commands', async () => {
    const { gw, bridge, groups } = await connected();
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f);
    groups[0].events.push(stamp(message('原始指令'), 1), stamp(turn('arch', '已处理'), 2));
    const dm = { chatid: undefined, chattype: 'single', from: { userid: 'li' } };
    const sendEvent = (event: object) => gw.send('', { ...dm, event }, 'aibot_event_callback');
    await gw.command('/help');
    // enter_chat: welcome text over aibot_respond_welcome_msg with the event's req_id, never aibot_respond_msg.
    const enterId = sendEvent({ eventtype: 'enter_chat' });
    const welcome = await gw.frame(enterId, 'aibot_respond_welcome_msg');
    expect(welcome.body).toMatchObject({ msgtype: 'text', text: { content: expect.stringContaining('1. 登录项目 · 🟢空闲 · 1人') } });
    expect(welcome.body!.text!.content).toContain('/bind 序号');
    await vi.waitFor(() => expect(gw.pushes().at(-1)?.body?.msgtype).toBe('template_card'), poll);
    expect(gw.frames.filter(f => f.headers.req_id === enterId)).toHaveLength(1);
    const pushed = gw.pushes().at(-1)!.body!;
    expect(pushed).toMatchObject({ chatid: 'li', chat_type: 1, template_card: { card_type: 'button_interaction', button_list: [
      { key: 'ac:bind:g1', style: 2 }, { key: 'ac:bind:g2', style: 2 }] } });
    expect((await bridge.syncGroups()).items.map(i => i.action)).toEqual(['catalog', 'catalog']);
    expect(gw.pushes().map(f => f.body?.chatid)).toEqual(['li', 'li']);

    // template_card_event: replace the clicked card (same task_id, new binding selected), confirm with a push.
    const taskId = pushed.template_card!.task_id;
    const event = { eventtype: 'template_card_event', template_card_event: { event_key: 'ac:bind:g1', task_id: taskId } };
    expect(parseCallback({ headers: { req_id: 'x' }, body: { ...dm, event } })).toMatchObject({ chatId: 'li', eventKey: 'ac:bind:g1', taskId });
    const clickId = sendEvent(event);
    const update = await gw.frame(clickId, 'aibot_respond_update_msg');
    expect(update.body).toMatchObject({ response_type: 'update_template_card', template_card: { task_id: taskId, card_type: 'button_interaction',
      button_list: [{ key: 'ac:bind:g1', style: 1 }, { key: 'ac:bind:g2', style: 2 }] } });
    expect(update.body).not.toHaveProperty('userids');
    expect(bridge.getStatus().chatBindings.li).toBe('g1');
    await vi.waitFor(() => expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('原始指令'), poll);
    const confirmations = gw.pushes().filter(f => f.body?.markdown?.content.includes('已绑定项目组「登录项目」'));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0].body!.markdown!.content).toContain('@架构师');
    expect(gw.frames.filter(f => f.headers.req_id === clickId)).toHaveLength(1);
    const history = await gw.command('/历史 1', dm);
    expect(history).toContain('最近 1 条');
    expect(history).not.toContain('原始指令');

    // A click without task_id cannot update a card; the list still arrives as a push.
    const listId = sendEvent({ eventtype: 'template_card_event', event_key: 'ac:list' });
    await vi.waitFor(() => expect(gw.pushes().at(-1)?.body?.markdown?.content).toContain('2. 发布项目'), poll);
    expect(gw.frames.filter(f => f.headers.req_id === listId)).toHaveLength(0);
    // A rejected update (for example an unknown task_id) is reported; the confirmation is still pushed.
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f, f.cmd === 'aibot_respond_update_msg' ? 42016 : 0, '更新的task_id不存在');
    const stale = sendEvent({ eventtype: 'template_card_event', template_card_event: { event_key: 'ac:bind:g2', task_id: 'ac_cat_old' } });
    expect((await gw.frame(stale, 'aibot_respond_update_msg')).body?.template_card?.task_id).toBe('ac_cat_old');
    await vi.waitFor(() => expect(bridge.getStatus().lastError).toBe('更新卡片失败：更新的task_id不存在'), poll);
    await vi.waitFor(() => expect(gw.pushes().some(f => f.body?.markdown?.content.includes('已绑定项目组「发布项目」'))).toBe(true), poll);
    // The welcome already lists the groups, so a rejected card push after it gets no Markdown copy.
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f, f.body?.template_card ? 400 : 0);
    const sent = gw.pushes().length;
    const again = sendEvent({ eventtype: 'enter_chat' });
    expect((await gw.frame(again, 'aibot_respond_welcome_msg')).body?.text?.content).toContain('★已绑定');
    await vi.waitFor(() => expect(gw.pushes()).toHaveLength(sent + 1), poll);
    expect(await bridge.testPush('li', 'barrier')).toEqual({ ok: true });
    expect(gw.pushes().slice(sent).map(f => f.body?.msgtype ?? '')).toEqual(['template_card', 'markdown']);
    expect(gw.pushes().at(-1)?.body?.markdown?.content).toBe('barrier');
    gw.hooks.onFrame = (ws, f) => gw.ack(ws, f);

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
    expect((await gw.frame(req, 'aibot_respond_welcome_msg')).body?.text?.content).toContain('登录项目');
    await vi.waitFor(() => expect(gw.pushes().some(f => f.body?.msgtype === 'template_card')).toBe(true), poll);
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

describe('WeCom protocol limits', () => {
  it('reserves per-chat slots within 30 per minute and 1000 per hour, honours deadlines and back-off', () => {
    let now = 0;
    const limiter = new ChatRateLimiter(undefined, () => now);
    const times = Array.from({ length: 1001 }, () => limiter.reserve('a')!);
    expect(times.slice(0, 30)).toEqual(Array(30).fill(0));
    expect(times[30]).toBe(60_000);
    expect(times[999]).toBe(33 * 60_000);
    expect(times[1000]).toBe(3_600_000);
    expect(limiter.reserve('b')).toBe(0);
    // A passive reply with a 5-second window gets no slot (and takes none) when the chat is full.
    expect(limiter.reserve('a', 4_500)).toBeUndefined();
    expect(limiter.reserve('a')).toBe(3_600_000);
    limiter.block('b', 5_000);
    expect(limiter.reserve('b')).toBe(5_000);
    now = 10_000;
    expect(limiter.reserve('b')).toBe(10_000);
  });

  it('keeps the plain-text welcome within 2048 bytes and points to the full list', () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ ...group('g1').summary, id: `g${i}`, name: `很长的项目组名称第${i}号` }));
    const text = buildWelcomeText(many, 'g0', new Set(['g1']));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    expect(text).toContain('1. 很长的项目组名称第0号 · 🟢空闲 · 1人 ★已绑定');
    expect(text).toContain('🔗已建企微群');
    expect(text).toMatch(/……共 120 个项目组，发送 \/groups 查看全部（还有 \d+ 个）/);
    expect(text).not.toContain('**');
    expect(text.endsWith('/help 查看全部指令。')).toBe(true);
    expect(buildWelcomeText([])).toContain('暂无项目组');
  });

  it('stops reconnecting after disconnected_event and reconnects only when started by hand', async () => {
    const { gw, bridge, host, listeners } = await connected();
    // Sent to the old connection when the same bot connects elsewhere; it carries no chat or sender.
    gw.sockets[0].send(JSON.stringify({ cmd: 'aibot_event_callback', headers: { req_id: 'kick' },
      body: { msgid: 'k', create_time: 1, aibot_id: 'bot', msgtype: 'event', event: { eventtype: 'disconnected_event' } } }));
    await vi.waitFor(() => expect(bridge.getStatus()).toMatchObject({ running: false, connected: false, authenticated: false,
      displacedAt: expect.any(Number), lastError: expect.stringContaining('顶替') }), poll);
    expect(host.onStatusChange).toHaveBeenLastCalledWith(expect.objectContaining({ displacedAt: expect.any(Number) }));
    expect(listeners.size).toBe(0);
    // Reconnect delays are 25–50ms here; give them several rounds.
    await new Promise(r => setTimeout(r, 200));
    expect(gw.sockets).toHaveLength(1);
    expect(gw.frames.filter(f => f.cmd === 'aibot_subscribe')).toHaveLength(1);
    expect(bridge.getStatus().stats.reconnectCount).toBe(0);
    expect(bridge.start()).toMatchObject({ running: true, displacedAt: undefined, lastError: undefined });
    await vi.waitFor(() => expect(bridge.getStatus().authenticated).toBe(true), poll);
    expect(gw.sockets).toHaveLength(2);
    // An ordinary drop still reconnects on its own.
    gw.sockets[1].terminate();
    await vi.waitFor(() => expect(bridge.getStatus()).toMatchObject({ authenticated: true, stats: { reconnectCount: 1 } }), poll);
  });

  it('splits REST fallback messages at 2048 bytes, both when offline and when a long-connection chunk is rejected', async () => {
    const sent: string[] = [];
    const app = new WeComAppApiClient({ transport: async req => {
      if (req.url.includes('/gettoken?')) return json({ errcode: 0, access_token: 't' });
      if (req.url.includes('/send?')) sent.push((req.body as { markdown: { content: string } }).markdown.content);
      return json({ errcode: 0 });
    } });
    const gw = await gateway();
    const { bridge, events } = fixture(undefined, {}, app);
    bridge.saveConfig({ appSync: appConfig });
    expect((await bridge.syncGroups({ groupId: 'g1', replayHistory: false })).ok).toBe(true);
    const long = '汉字，' + '中文内容'.repeat(1200);
    const text = formatGroupEvent(turn('arch', long), '登录项目', { arch: '架构师' },
      { pushMode: 'summary', pushTurns: true, pushAsks: true, pushTaskStatus: true })!;
    const offline = chunkMarkdownForWeCom(text, 2048, 2048);
    expect(offline.length).toBeGreaterThan(5);
    events('g1', turn('arch', long));
    await vi.waitFor(() => expect(sent).toEqual(offline), poll);
    expect(sent.every(part => Buffer.byteLength(part) <= 2048)).toBe(true);

    sent.length = 0;
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, frame, frame.cmd === 'aibot_send_msg' ? 7 : 0, '不支持此群');
    bridge.saveConfig({ enabled: true, botId: 'bot', secret: 's', wsUrl: gw.url });
    await vi.waitFor(() => expect(bridge.getStatus().authenticated).toBe(true), poll);
    events('g1', turn('arch', long));
    const viaWs = chunkMarkdownForWeCom(text);
    await vi.waitFor(() => expect(gw.pushes().map(f => f.body?.markdown?.content)).toEqual(viaWs), poll);
    expect(viaWs.some(chunk => Buffer.byteLength(chunk) > 2048)).toBe(true);
    await vi.waitFor(() => expect(sent).toEqual(viaWs.flatMap(chunk => chunkMarkdownForWeCom(chunk, 2048, 2048))), poll);
    expect(sent.every(part => Buffer.byteLength(part) <= 2048)).toBe(true);
    // A rate limit on the long connection is shown, but does not delay the app channel (back-off here is 60s).
    sent.length = 0;
    gw.hooks.onFrame = (ws, frame) => gw.ack(ws, frame, frame.cmd === 'aibot_send_msg' ? 846607 : 0, '发送消息命中限制');
    events('g1', turn('arch', '限流转备用'));
    await vi.waitFor(() => expect(sent).toEqual([expect.stringContaining('限流转备用')]), poll);
    expect(bridge.getStatus().throttle).toMatchObject({ queued: 0, lastHitError: '发送消息命中限制（错误码 846607）' });
  });

  it('queues sends beyond the per-chat limit instead of dropping them, counts passive replies and keeps other chats moving', async () => {
    const window = 400;
    const { gw, bridge, events, host } = await connected({}, { chatLimits: [{ windowMs: window, max: 3 }] });
    await gw.command('/bind 2', { chatid: 'other' });
    await gw.command('/bind 1');
    const times: number[] = [];
    gw.hooks.onFrame = (ws, frame) => {
      if (frame.cmd === 'aibot_respond_msg' || frame.body?.chatid === 'room') times.push(Date.now());
      if (frame.cmd !== 'aibot_respond_msg') gw.ack(ws, frame);
    };
    const words = ['一', '二', '三', '四', '五'];
    events('g1', ...words.map(w => turn('arch', w)));
    // The /bind reply already used one of the three slots in this window.
    await vi.waitFor(() => expect(gw.pushes().filter(f => f.body?.chatid === 'room')).toHaveLength(2), poll);
    await vi.waitFor(() => expect(bridge.getStatus().throttle).toMatchObject({ queued: 3, nextAt: expect.any(Number) }), poll);
    expect(host.onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ throttle: expect.objectContaining({ queued: 3 }) }));
    // Another chat is not held up by this one.
    events('g2', turn('arch', '并行'));
    await vi.waitFor(() => expect(gw.pushes().some(f => f.body?.chatid === 'other' && f.body.markdown?.content.endsWith('并行'))).toBe(true), poll);
    expect(gw.pushes().filter(f => f.body?.chatid === 'room')).toHaveLength(2);
    // A passive reply waits for a slot too, but is not dropped.
    const reply = gw.send('/h');
    await vi.waitFor(() => expect(gw.pushes().filter(f => f.body?.chatid === 'room')).toHaveLength(5), { ...poll, timeout: 4 * window + 1000 });
    expect((await gw.reply(reply)).body?.stream?.content).toContain('/help');
    expect(gw.pushes().filter(f => f.body?.chatid === 'room').map(f => f.body!.markdown!.content.slice(-1))).toEqual(words);
    expect(times).toHaveLength(6);
    // No more than three sends in any window (allowing a little network jitter).
    for (let i = 0; i + 3 < times.length; i++) expect(times[i + 3] - times[i]).toBeGreaterThanOrEqual(window - 25);
    expect(bridge.getStatus().throttle).toMatchObject({ queued: 0, nextAt: undefined, lastHitAt: undefined });
  });

  it('backs off and retries on frequency error codes, shows the last hit, and gives up after the retry limit', async () => {
    const { gw, bridge } = await connected({}, { rateBackoffMs: 80 });
    await gw.command('/help');
    let rejections = 2;
    const times: number[] = [];
    gw.hooks.onFrame = (ws, frame) => {
      if (frame.cmd === 'aibot_send_msg') {
        times.push(Date.now());
        if (rejections-- > 0) return gw.ack(ws, frame, 846607, '发送消息命中限制');
      }
      if (frame.cmd !== 'aibot_respond_msg') gw.ack(ws, frame);
    };
    expect(await bridge.testPush('room', '限流后重试')).toEqual({ ok: true });
    expect(times).toHaveLength(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(70);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(150);
    expect(gw.pushes().map(f => f.body?.markdown?.content)).toEqual(Array(3).fill('限流后重试'));
    expect(bridge.getStatus().throttle).toMatchObject({ queued: 0, lastHitAt: expect.any(Number), lastHitError: '发送消息命中限制（错误码 846607）' });
    // Other error codes are not retried.
    gw.hooks.onFrame = (ws, frame) => { if (frame.cmd === 'aibot_send_msg') times.push(Date.now()); gw.ack(ws, frame, frame.cmd === 'aibot_send_msg' ? 3 : 0, '发送失败'); };
    expect(await bridge.testPush('room', '普通错误')).toEqual({ ok: false, error: '发送失败' });
    expect(times).toHaveLength(4);
    rejections = Infinity;
    gw.hooks.onFrame = (ws, frame) => { if (frame.cmd === 'aibot_send_msg') times.push(Date.now()); gw.ack(ws, frame, frame.cmd === 'aibot_send_msg' ? 45009 : 0, 'api freq out of limit'); };
    expect(await bridge.testPush('room', '一直限流')).toEqual({ ok: false, error: 'api freq out of limit' });
    // One attempt plus three retries.
    expect(times).toHaveLength(8);
    expect(bridge.getStatus().throttle.lastHitError).toBe('api freq out of limit（错误码 45009）');
  });
});
