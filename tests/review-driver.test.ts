import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeSpec } from '../src/core/agents/claude';
import { createCliDriver } from '../src/core/agents/cli';
import { codexSpec } from '../src/core/agents/codex';
import type { AgentDriver, AgentRunOptions } from '../src/core/agents/types';
import { RunContext, type AccountHooks } from '../src/core/engine/context';
import { runProcess, which, type ProcResult } from '../src/core/process';
import { DEFAULT_SETTINGS } from '../src/core/store';
import type { RunEventBody } from '../src/shared/types';

// 不找本机 CLI，不触发登录检测或启动子进程。
vi.mock('../src/core/process', () => ({ which: vi.fn(), runProcess: vi.fn(), execCapture: vi.fn(), execShell: vi.fn() }));

const pid = 'independent-review';
const cwd = join(tmpdir(), 'mock-project');
const overrides = { path: 'alternate-cli', model: 'alternate-model', extraArgs: '--dangerously-skip-permissions --sandbox danger-full-access' };
const ask = { title: '评审', resume: true, fixedIdentity: false, failover: true, permission: 'full' as const, allowCommands: ['custom-command'], fullPrompt: 'evidence' };

function fixture(agent = 'claude', id = pid) {
  const run = vi.fn<AgentDriver['run']>(async () => ({ ok: true, text: 'ok', sessionId: 'new' }));
  const alternate = vi.fn<AgentDriver['run']>(async () => ({ ok: true, text: 'other' }));
  const detect = vi.fn<AgentDriver['detect']>();
  const account = { id: 'a', name: 'A', multi: true };
  const accounts = {
    current: vi.fn<AccountHooks['current']>(() => account),
    onLimit: vi.fn<AccountHooks['onLimit']>(async () => 'retry' as const),
    prepareResume: vi.fn<AccountHooks['prepareResume']>(async () => ({ resume: true })),
  };
  const key = `${id}|${agent}|${cwd}`;
  const sessions = new Map([[key, 'original']]);
  const events: RunEventBody[] = [];
  const ctx = new RunContext({
    runId: 'test', groupId: 'g', config: {
      mode: 'group', cwd, task: 'test', options: { failover: true },
      participants: [{ id, agent, role: pid, label: pid, permission: 'full' }],
    },
    settings: { ...DEFAULT_SETTINGS, nativeAgents: ['claude', 'codex'], agents: { [agent]: overrides } },
    drivers: { codex: { id: 'codex', run: alternate, detect }, [agent]: { id: agent, run, detect } },
    accounts, sessions, env: {}, agentStatus: () => undefined, emit: e => events.push(e),
    signal: new AbortController().signal, worktreeBase: cwd, waitAnswer: vi.fn(),
    turnHooks: { limits: () => ({ note: 'guard note' }) },
  });
  return { ctx, p: ctx.participants[0], run, alternate, accounts, account, sessions, key, events };
}

describe('独立评审按参与者编号隔离', () => {
  it.each(['claude', 'codex', 'mock'])('%s：包括补发 JSON，所有轮次只拿完整材料，不共享会话', async agent => {
    const { ctx, p, run, accounts, sessions, key, events } = fixture(agent);
    ctx.setGuidance('supervisor');
    ctx.setKnowhow(pid, 'knowhow');
    ctx.setLessons([{ id: 'L1', agents: [], line: 'lesson' }]);
    run.mockImplementationOnce(async o => {
      o.onEvent({ type: 'session', sessionId: 'temporary' });
      return { ok: true, text: 'bad json', sessionId: 'temporary' };
    }).mockResolvedValueOnce({ ok: true, text: '{"pass":true}', sessionId: 'temporary-2' });
    const { turn, data } = await ctx.askJson(p, 'delta', { ...ask, parse: x => x as { pass: boolean } | null });
    expect(data).toEqual({ pass: true });
    expect(turn.sessionId).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].prompt).toBe('evidence');
    expect(run.mock.calls[1][0].prompt).toMatch(/^evidence\n\n---/);
    for (const [o] of run.mock.calls) {
      expect(o).toMatchObject({ independentReview: true, permission: 'read' });
      expect(o.settings).toEqual({});
      expect(o.model).toBeUndefined();
      expect(o.resumeSessionId).toBeUndefined();
      expect(o.allowCommands).toBeUndefined();
      expect(o.pinnedMember).toBeUndefined();
    }
    expect(events.filter(e => e.type === 'turn.start').map(e => e.permission)).toEqual(['read', 'read']);
    expect(events.map(e => e.type)).toEqual(['turn.start', 'turn.end', 'turn.start', 'turn.end']);
    expect(JSON.stringify(events)).not.toMatch(/temporary|evidence|bad json|pass|previous reply/);
    expect(accounts.prepareResume).not.toHaveBeenCalled();
    expect(sessions.get(key)).toBe('original');
  });

  it('事件和订阅者只收到安全的回合信息，解析仍能读取完整回复', async () => {
    const { ctx, p, run, account, events } = fixture();
    const observed: RunEventBody[] = [];
    ctx.onEvent(e => observed.push(e));
    account.name = 'private-account';
    const fullText = JSON.stringify({ verdict: 'approved', summary: 'private-summary' });
    const usage = { inputTokens: 12, outputTokens: 0, costUsd: 0.01 };
    // 模拟驱动在运行时附带的非法值和类型定义以外的字段。
    Object.assign(usage, { totalTokens: Infinity, cachedInputTokens: -1, cacheReadTokens: 'private-value',
      raw: { text: 'private-raw' }, 'private-key': 42 });
    run.mockImplementationOnce(async o => {
      o.onEvent({ type: 'session', sessionId: 'private-session' });
      o.onEvent(JSON.parse('{"type":"text","text":"private-stream"}'));
      return { ok: true, text: 'private-text', fullText, sessionId: 'private-session', usage };
    });
    const { turn, data } = await ctx.askJson(p, 'private-prompt', {
      title: 'private-title', fullPrompt: 'private-diff', retries: 0, parse: v => v ?? null,
    });
    expect(run.mock.calls[0][0].prompt).toBe('private-diff');
    expect(data).toEqual(JSON.parse(fullText));
    expect(turn).toMatchObject({ text: 'private-text', fullText });
    expect(observed).toEqual(events);
    expect(events.map(e => e.type)).toEqual(['turn.start', 'turn.end']);
    expect(events[0]).toMatchObject({ pid, permission: 'read', prompt: '' });
    expect(events[0]).not.toHaveProperty('account');
    expect(events[1]).toMatchObject({ pid, ok: true, text: '' });
    expect(events[1].type === 'turn.end' && events[1].usage).toEqual({ inputTokens: 12, outputTokens: 0, costUsd: 0.01 });
    expect(JSON.stringify(events)).not.toMatch(/private-|approved/);
  });

  it('失败、额度和异常不通过结束事件或额外提示泄露，内部仍能区分失败原因', async () => {
    const { ctx, p, run, account, events } = fixture();
    account.id = 'private-id';
    run.mockResolvedValueOnce({ ok: false, text: 'private-text', error: 'private-error', limit: { text: 'private-quota' } })
      .mockRejectedValueOnce(new Error('private-exception'));
    expect(await ctx.ask(p, 'private-prompt', ask)).toMatchObject({
      ok: false, text: 'private-text', error: 'private-error', limit: { accountId: account.id, text: 'private-quota' },
    });
    expect((await ctx.ask(p, 'private-prompt', ask)).error).toContain('private-exception');
    expect(events.map(e => e.type)).toEqual(['turn.start', 'turn.end', 'turn.start', 'turn.end']);
    for (const end of events.filter(e => e.type === 'turn.end')) {
      expect(end).toMatchObject({ ok: false, text: '' });
      expect(end).not.toHaveProperty('error');
      expect(end).not.toHaveProperty('limit');
    }
    expect(JSON.stringify(events)).not.toMatch(/private-|evidence/);
  });

  it('普通成员即使固定身份也保留原始回合事件', async () => {
    const { ctx, p, run, events, account } = fixture('claude', 'regular');
    run.mockImplementationOnce(async o => {
      o.onEvent({ type: 'session', sessionId: 'original' });
      return { ok: false, text: 'reply', error: 'reason', limit: { text: 'quota' } };
    });
    await ctx.ask(p, 'delta', { ...ask, fixedIdentity: true });
    expect(events).toMatchObject([
      { type: 'turn.start', prompt: 'deltaguard note', account: account.name, title: ask.title },
      { type: 'turn.event', event: { type: 'session', sessionId: 'original' } },
      { type: 'turn.end', text: 'reply', error: 'reason', limit: { text: 'quota', accountId: account.id } },
    ]);
  });

  it('extra 评审不在额度耗尽时换账号或换成员', async () => {
    const { ctx, run, alternate, accounts } = fixture('claude', 'member');
    const extra = ctx.extra({ id: pid, agent: 'claude', model: 'opus', role: 'other', permission: 'edit' });
    run.mockResolvedValueOnce({ ok: false, text: '', limit: { text: 'quota' } });
    expect((await ctx.ask(extra, 'delta', ask)).ok).toBe(false);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ independentReview: true, permission: 'read', model: 'opus' }));
    expect(accounts.onLimit).not.toHaveBeenCalled();
    expect(alternate).not.toHaveBeenCalled();
  });

  it.each(['gemini', 'x-custom', 'x-acp'])('拒绝 %s，不调用替补', async agent => {
    const { ctx, p, run, alternate } = fixture(agent);
    expect((await ctx.ask(p, 'x', ask)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(alternate).not.toHaveBeenCalled();
  });

  it('拒绝改变已固定的评审身份', async () => {
    const { ctx, p, account, run, alternate } = fixture();
    expect((await ctx.ask(p, 'x', ask)).ok).toBe(true);
    account.id = 'b';
    expect((await ctx.ask(p, 'x', ask)).ok).toBe(false);
    account.id = 'a';
    p.activeAgent = 'codex';
    expect((await ctx.ask(p, 'x', ask)).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(alternate).not.toHaveBeenCalled();
  });

  it('同名、同角色的普通成员保留设置、续接、权限和失败转移', async () => {
    const { ctx, p, accounts, run, alternate } = fixture('claude', 'regular');
    run.mockResolvedValueOnce({ ok: false, text: '', limit: { text: 'quota' } }).mockResolvedValueOnce({ ok: false, text: '', limit: { text: 'quota' } });
    accounts.onLimit.mockResolvedValueOnce('retry').mockResolvedValueOnce('fail');
    const turn = await ctx.ask(p, 'delta', ask);
    expect(turn.agent).toBe('codex');
    expect(alternate).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
    const opts = run.mock.calls[0][0];
    expect(opts.independentReview).toBeUndefined();
    expect(opts).toMatchObject({ settings: overrides, prompt: 'deltaguard note', permission: 'full', allowCommands: ask.allowCommands, resumeSessionId: 'original', model: 'alternate-model' });
  });
});

describe('fixedIdentity 续接', () => {
  it.each(['fresh', 'carry', 'error'])('prepareResume 返回 %s 时不派发、不删除原会话', async mode => {
    const { ctx, p, accounts, run, sessions, key, alternate } = fixture('claude', 'member');
    if (mode === 'error') accounts.prepareResume.mockRejectedValueOnce(new Error('unavailable'));
    else accounts.prepareResume.mockResolvedValueOnce({ resume: mode === 'carry', from: 'a', to: 'b' });
    const turn = await ctx.ask(p, 'delta', { ...ask, fixedIdentity: true });
    expect(turn.ok).toBe(false);
    expect(turn.error).toContain('固定身份');
    expect(run).not.toHaveBeenCalled();
    expect(alternate).not.toHaveBeenCalled();
    expect(sessions.get(key)).toBe('original');
  });

  it('仅接受原会话；非固定模式仍可改发完整上下文', async () => {
    const { ctx, p, accounts, run, sessions, key } = fixture('claude', 'member');
    run.mockResolvedValueOnce({ ok: true, text: 'ok', sessionId: 'original' });
    expect((await ctx.ask(p, 'delta', { ...ask, fixedIdentity: true })).ok).toBe(true);
    expect(run.mock.calls[0][0].resumeSessionId).toBe('original');
    expect((await ctx.ask(p, 'delta', { ...ask, fixedIdentity: true })).ok).toBe(false);
    expect(sessions.get(key)).toBe('original');
    accounts.prepareResume.mockResolvedValueOnce({ resume: false });
    expect((await ctx.ask(p, 'delta', ask)).ok).toBe(true);
    expect(run.mock.calls[2][0].prompt).toBe('evidenceguard note');
    expect(sessions.get(key)).toBe('new');
  });
});

const opts = (): AgentRunOptions => ({
  independentReview: true, prompt: 'evidence', permission: 'full', allowCommands: ['custom-command'], resumeSessionId: 'old-session',
  settings: overrides, env: { NODE_OPTIONS: 'not-inherited', ANTHROPIC_MODEL: 'not-inherited' },
  cwd, signal: new AbortController().signal, timeoutMs: 1000, onEvent: vi.fn(),
});
const proc: ProcResult = { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false };

describe('原生 CLI 独立评审', () => {
  beforeEach(() => {
    vi.mocked(which).mockReset().mockImplementation(command => join(tmpdir(), command));
    vi.mocked(runProcess).mockReset().mockResolvedValue(proc);
  });

  it('Claude 不加载工具、MCP、设置来源或历史', () => {
    const args = claudeSpec.buildArgs(opts(), ['--dangerously-skip-permissions']);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']));
    expect(args.join(' ')).not.toMatch(/--allowedTools|--dangerously|--resume|old-session|custom-command/);
  });

  it('Codex 固定只读沙箱，禁用外部工具和配置覆盖', () => {
    const args = codexSpec.buildArgs(opts(), ['--sandbox', 'danger-full-access', '--config', 'web_search="live"']);
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', 'mcp_servers={}', 'web_search="disabled"', 'features.shell_tool=false', 'approval_policy="never"']));
    expect(args.join(' ')).not.toMatch(/danger-full-access|live|resume|old-session|custom-command/);
    expect(args.at(-1)).toBe('-');
  });

  it.each([claudeSpec, codexSpec])('$id 驱动忽略任意命令、环境和参数，进程使用临时空目录', async spec => {
    const o = opts();
    await createCliDriver(spec).run(o);
    const call = vi.mocked(runProcess).mock.calls[0][0];
    expect(call.command).toBe(join(tmpdir(), spec.defaultCommand));
    expect(call.env).toEqual({});
    expect(call.stdin).toBe('evidence');
    expect(call.cwd).not.toBe(cwd);
    expect(existsSync(call.cwd)).toBe(false);
    expect(call.args.join(' ')).not.toMatch(/alternate|--dangerously|danger-full-access|old-session|mock-project/);
    await createCliDriver(spec).run({ ...o, independentReview: false });
    const normal = vi.mocked(runProcess).mock.calls[1][0];
    expect(normal.command).toBe(join(tmpdir(), overrides.path));
    expect(normal.cwd).toBe(cwd);
    expect(normal.args).toContain('old-session');
    expect(normal.args).toContain('--dangerously-skip-permissions');
  });

  it('不支持的 CLI 或无法解析的可执行文件均不启动进程', async () => {
    expect((await createCliDriver({ ...claudeSpec, id: 'gemini' }).run(opts())).ok).toBe(false);
    vi.mocked(which).mockReturnValueOnce(undefined);
    expect((await createCliDriver(codexSpec).run(opts())).ok).toBe(false);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it.each([claudeSpec, codexSpec])('$id 拒绝伪装成模型的参数，不启动进程', async spec => {
    const result = await createCliDriver(spec).run({ ...opts(), model: '--config' });
    expect(result.ok).toBe(false);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('无工具的评审可成功，不返回可续接的会话', async () => {
    vi.mocked(runProcess).mockImplementationOnce(async ({ onLine }) => {
      onLine?.(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'private' }));
      onLine?.(JSON.stringify({ type: 'result', subtype: 'success', result: 'verdict', session_id: 'private' }));
      return proc;
    });
    const o = opts();
    const result = await createCliDriver(claudeSpec).run({ ...o, model: 'opus[1m]' });
    expect(result).toMatchObject({ ok: true, text: 'verdict' });
    expect(result.sessionId).toBeUndefined();
    expect(o.onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session' }));
  });

  it('出现意外工具调用时中止进程，不接受成功结果', async () => {
    vi.mocked(runProcess).mockImplementationOnce(async ({ onLine }) => {
      onLine?.(JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', id: 't' } }));
      onLine?.(JSON.stringify({ type: 'turn.completed' }));
      return { ...proc, cancelled: true };
    });
    const result = await createCliDriver(codexSpec).run(opts());
    expect(vi.mocked(runProcess).mock.calls[0][0].signal?.aborted).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeFalsy();
    expect(result.error).toContain('工具');
  });
});
