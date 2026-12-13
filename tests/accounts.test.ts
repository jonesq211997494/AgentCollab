// 多账号：一个 CLI 登录几个账号，一个账号的额度用完了，一键换另一个接着做。
// 用的都是假程序（tests/fixtures/fake-claude.mjs、假的 codex）和替身 driver，不会碰真实账号。
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AccountManager, DEFAULT_ACCOUNT, accountTiming, type AccountHost } from '../src/core/accounts';
import { createClaudeParser } from '../src/core/agents/claude';
import { createCliDriver } from '../src/core/agents/cli';
import { codexSpec } from '../src/core/agents/codex';
import { detectUsageLimit, isLimitText, parseResetTime } from '../src/core/agents/limits';
import { mockDriver } from '../src/core/agents/mock';
import type { AgentRunOptions, AgentRunResult } from '../src/core/agents/types';
import { claudeSlug } from '../src/core/cli/history';
import { CARRY_MARK } from '../src/core/handoff';
import { resetAgentEnvCache } from '../src/core/env';
import { AppService } from '../src/core/service';
import type { AgentAccountsInfo, LoginEvent, PushMessage, RunConfig, RunEventBody } from '../src/shared/types';
import { createService, mockP, ofType, runToEnd, stubDriver, tempDir, type AskEvent } from './helpers';

const NODE = process.execPath;
const FIXTURE = resolve(__dirname, 'fixtures/fake-claude.mjs');
const LIMIT = "You've hit your 5-hour limit · resets 3pm";

// 临时的主目录；去掉可能存在的真实配置目录和密钥变量
const HOME = tempDir('ac-home-');
const CLEARED = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'GEMINI_API_KEY'];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of CLEARED) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = HOME;
  resetAgentEnvCache();
  accountTiming.waitExtraMs = 50;
});
afterAll(() => {
  for (const k of CLEARED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetAgentEnvCache();
  accountTiming.waitExtraMs = 30_000;
});

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.shutdown(1000)));
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function script(name: string, body: string): string {
  const p = join(tempDir('ac-bin-'), name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

describe('认出额度用完了', () => {
  it('三家 CLI 的原话；服务器忙、请求太快不算', () => {
    expect(isLimitText('claude', LIMIT)).toBe(true);
    expect(isLimitText('claude', "You've reached your weekly limit · resets Dec 5")).toBe(true);
    expect(isLimitText('claude', 'Claude AI usage limit reached|1717000000')).toBe(true);
    expect(isLimitText('claude', "You're out of extra usage · add more at claude.ai/settings")).toBe(true);
    expect(isLimitText('claude', 'Server is temporarily limiting requests (not your usage limit)')).toBe(false);
    expect(isLimitText('claude', 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}')).toBe(false);
    expect(isLimitText('claude', '我已经完成了你要的修改。')).toBe(false);
    expect(isLimitText('codex', "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.")).toBe(true);
    expect(isLimitText('codex', 'unexpected status 429: usage_limit_reached')).toBe(true);
    expect(isLimitText('codex', 'Codex is currently experiencing high demand')).toBe(false);
    expect(isLimitText('gemini', 'You have exhausted your daily quota on this model.')).toBe(true);
    expect(isLimitText('gemini', 'TerminalQuotaError: Your quota will reset after 3h20m.')).toBe(true);
    expect(isLimitText('gemini', 'MODEL_CAPACITY_EXHAUSTED: no capacity available')).toBe(false);
    expect(isLimitText('mock', LIMIT)).toBe(false);
  });

  it('看得出来的恢复时间', () => {
    const now = new Date(2026, 11, 3, 10, 0, 0).getTime();
    expect(parseResetTime('Claude AI usage limit reached|1717000000', now)).toBe(1_717_000_000_000);
    expect(parseResetTime('Your quota will reset after 2h30m.', now)).toBe(now + 2.5 * 3_600_000);
    expect(parseResetTime('try again in 2 hours 5 minutes.', now)).toBe(now + 125 * 60_000);
    expect(parseResetTime(`${LIMIT} (Asia/Shanghai)`, now)).toBe(new Date(2026, 11, 3, 15, 0, 0).getTime());
    // 已经过了这个钟点：算明天的
    expect(parseResetTime('try again at 9:30 AM', now)).toBe(new Date(2026, 11, 4, 9, 30, 0).getTime());
    expect(parseResetTime('no time here', now)).toBeUndefined();
    expect(detectUsageLimit('gemini', [undefined, 'boom', 'You have exhausted your daily quota on this model.\nquota will reset after 1h'], now)).toEqual({
      text: 'You have exhausted your daily quota on this model.',
      resetsAt: now + 3_600_000,
    });
  });

  it('Claude Code 的 stream-json：额度被拒（rate_limit_event）加上出错的结果；回复就是额度提示时也算失败', () => {
    const run = (lines: Record<string, unknown>[], exitCode = 1): AgentRunResult => {
      const p = createClaudeParser(() => undefined);
      for (const l of lines) p.line(l);
      return p.finish({ exitCode, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false });
    };
    const reset = Math.floor(Date.now() / 1000) + 600;
    const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: reset, rateLimitType: 'five_hour' } };
    const r = run([{ type: 'system', subtype: 'init', session_id: 's1' }, rejected, { type: 'result', subtype: 'success', is_error: true, result: LIMIT, session_id: 's1' }]);
    expect(r).toMatchObject({ ok: false, error: LIMIT, sessionId: 's1', limit: { text: LIMIT, resetsAt: reset * 1000, kind: 'five_hour' } });
    // 没标出错，但额度被拒了、回复就是那句提示：不能当成回答交给下一步
    const r2 = run([rejected, { type: 'result', subtype: 'success', is_error: false, result: LIMIT }], 0);
    expect(r2).toMatchObject({ ok: false, limit: { kind: 'five_hour' } });
    // 额度快用完的提醒（allowed_warning）不影响正常的回答
    const r3 = run([{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', utilization: 0.9 } }, { type: 'result', subtype: 'success', is_error: false, result: '好了' }], 0);
    expect(r3).toMatchObject({ ok: true, text: '好了' });
    expect(r3.limit).toBeUndefined();
    // 普通的错误不算额度
    const r4 = run([{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' }]);
    expect(r4.ok).toBe(false);
    expect(r4.limit).toBeUndefined();
  });

  it('命令行驱动：从 Codex 的报错里认出额度用完了', async () => {
    const codex = script(
      'codex',
      `#!${NODE}
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Upgrade to Pro, or try again in 3 hours." } }));
  process.exit(1);
});
`,
    );
    const r = await createCliDriver(codexSpec).run({
      prompt: 'hi',
      cwd: tempDir(),
      permission: 'read',
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      onEvent: () => undefined,
      settings: { path: codex },
      env: process.env,
    });
    expect(r.ok).toBe(false);
    expect(r.limit?.text).toContain("You've hit your usage limit");
    expect(r.limit?.resetsAt).toBeGreaterThan(Date.now() + 2.9 * 3_600_000);
  });
});

/** 不依赖服务的账号管理（登录状态由 logged 决定：配置目录 → 登录了没有） */
function manager(o: { logged?: (dir: string | undefined) => boolean | null; changes?: AgentAccountsInfo[] } = {}) {
  const dataDir = tempDir('ac-data-');
  const home = tempDir('ac-home-');
  const host: AccountHost = {
    baseEnv: async () => ({ PATH: process.env.PATH }),
    loginCheck: async (agent, env) => (o.logged ?? (() => true))(env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME ?? env.GEMINI_CLI_HOME),
    nameOf: (a) => ({ claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI' })[a as string] ?? String(a),
    changed: (info) => o.changes?.push(info),
    home,
  };
  return { m: new AccountManager(dataDir, host), dataDir, home, host };
}

describe('账号名单', () => {
  it('加账号：新建自己的配置目录，可以带上默认账号的个人设置（不带登录信息）；改名、换、删', async () => {
    const changes: AgentAccountsInfo[] = [];
    const { m, dataDir, home, host } = manager({ changes });
    // 默认账号（~/.claude）里有个人设置和登录信息
    mkdirSync(join(home, '.claude', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{"theme":"dark"}');
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# 我的习惯');
    writeFileSync(join(home, '.claude', 'skills', 'demo', 'SKILL.md'), 'demo');
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"fake":true}');

    let info = await m.info('claude');
    expect(info).toMatchObject({ supported: true, dirVar: 'CLAUDE_CONFIG_DIR', active: DEFAULT_ACCOUNT, autoSwitch: false });
    expect(info.accounts).toHaveLength(1);
    expect(m.env('claude')).toEqual({});
    expect(m.current('claude')).toEqual({ id: DEFAULT_ACCOUNT, name: '默认账号', multi: false });

    info = await m.add('claude', { name: '  副号 ', copySettings: true });
    const sub = info.accounts[1]!;
    expect(sub).toMatchObject({ name: '副号', managed: true, isDefault: false, active: false, loggedIn: true, limited: false });
    expect(sub.dir).toBe(join(dataDir, 'accounts', 'claude', sub.id));
    expect(readFileSync(join(sub.dir!, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');
    expect(readFileSync(join(sub.dir!, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('demo');
    expect(existsSync(join(sub.dir!, '.credentials.json'))).toBe(false);
    expect(changes.at(-1)?.accounts).toHaveLength(2);

    await expect(m.add('claude', { name: '副号' })).rejects.toThrow('已经有叫「副号」');
    await expect(m.add('claude', { name: ' ' })).rejects.toThrow('起个名字');
    await expect(m.add('claude', { name: 'x', dir: join(home, '.claude') })).rejects.toThrow('默认账号用的目录');
    await expect(m.add('claude', { name: 'x', dir: join(home, 'nope') })).rejects.toThrow('找不到这个文件夹');
    await expect(m.add('mock', { name: 'x' })).rejects.toThrow('只有 Claude Code、Codex CLI、Gemini CLI');
    // 你在终端里用过的配置目录也可以加进来（不会被删）
    mkdirSync(join(home, '.claude-work'));
    info = await m.add('claude', { name: '工作号', dir: '~/.claude-work' });
    const work = info.accounts[2]!;
    expect(work).toMatchObject({ dir: join(home, '.claude-work') });
    expect(work.managed).toBeUndefined();

    // 换成副号：之后的调用带上它的配置目录
    await m.switchTo('claude', sub.id);
    expect(m.env('claude')).toEqual({ CLAUDE_CONFIG_DIR: sub.dir });
    expect(m.current('claude')).toEqual({ id: sub.id, name: '副号', multi: true });
    expect(m.env('codex')).toEqual({});
    await m.update('claude', DEFAULT_ACCOUNT, { name: '主号' });
    await expect(m.update('claude', sub.id, { name: '主号' })).rejects.toThrow('已经有叫「主号」');

    // 重新读一遍：都还在
    const again = new AccountManager(dataDir, host);
    info = await again.info('claude');
    expect(info.active).toBe(sub.id);
    expect(info.accounts.map((a) => a.name)).toEqual(['主号', '副号', '工作号']);

    // 删掉现在用的副号（连目录一起）：换回默认账号
    info = await again.remove('claude', sub.id, true);
    expect(info.active).toBe(DEFAULT_ACCOUNT);
    expect(existsSync(sub.dir!)).toBe(false);
    // 你指定的目录不会删
    await again.remove('claude', work.id, true);
    expect(existsSync(join(home, '.claude-work'))).toBe(true);
    await expect(again.remove('claude', DEFAULT_ACCOUNT)).rejects.toThrow('默认账号不能删');
  });

  it('名单文件坏了：留一份，从空的开始', async () => {
    const { m, dataDir } = manager();
    writeFileSync(join(dataDir, 'accounts.json'), '{oops');
    const info = await m.info('claude');
    expect(info.accounts.map((a) => a.id)).toEqual([DEFAULT_ACCOUNT]);
    expect(readdirSync(dataDir).some((f) => f.startsWith('accounts.json.broken-'))).toBe(true);
  });

  it('额度用完的记号：有恢复时间的到点就不算；看不出恢复时间的一小时内不算能用', async () => {
    const { m } = manager();
    const info = await m.add('claude', { name: '副号' });
    const sub = info.accounts[1]!.id;
    await m.markLimited('claude', sub, { text: LIMIT, resetsAt: Date.now() + 60_000 });
    expect((await m.info('claude')).accounts[1]).toMatchObject({ limited: true, limit: { text: LIMIT } });
    await m.markLimited('claude', sub, { text: LIMIT, resetsAt: Date.now() - 1 });
    expect((await m.info('claude')).accounts[1]!.limited).toBe(false);
    await m.markLimited('claude', sub, { text: LIMIT });
    expect((await m.info('claude')).accounts[1]!.limited).toBe(true);
    await m.update('claude', sub, { clearLimit: true });
    expect((await m.info('claude')).accounts[1]).toMatchObject({ limited: false });
    expect((await m.info('claude')).accounts[1]!.limit).toBeUndefined();
  });

  it('选了「不换了」：一会儿之内同一个账号再碰到上限不再问（并行的几步只问一次）；换了账号以后照常问', async () => {
    const { m } = manager();
    const sub = (await m.add('claude', { name: '副号' })).accounts[1]!.id;
    const notes: string[] = [];
    let asked = 0;
    const ui = {
      who: '第一步',
      signal: new AbortController().signal,
      note: (t: string) => void notes.push(t),
      askUser: async () => (asked++, { choice: 'fail' }),
    };
    const hit = { text: LIMIT, resetsAt: Date.now() + 3_600_000 };
    expect(await m.onLimit('claude', DEFAULT_ACCOUNT, hit, ui)).toBe('fail');
    expect(asked).toBe(1);
    expect(await m.onLimit('claude', DEFAULT_ACCOUNT, hit, { ...ui, who: '第二步' })).toBe('fail');
    expect(asked).toBe(1);
    expect(notes.at(-1)).toContain('第二步 也碰到了 Claude Code 的额度上限；刚才选了不换账号');
    // 换到副号、副号也用完了：是另一回事，照常问
    await m.switchTo('claude', sub);
    expect(await m.onLimit('claude', sub, hit, ui)).toBe('fail');
    expect(asked).toBe(2);
    // 自动换账号的会话窗口：记下额度用完了；没有能换的就不换
    await m.setOptions('claude', { autoSwitch: true });
    expect(await m.autoNext('claude', sub, hit)).toBeUndefined();
    await m.update('claude', DEFAULT_ACCOUNT, { clearLimit: true });
    expect(await m.autoNext('claude', sub, hit)).toMatchObject({ id: DEFAULT_ACCOUNT });
    expect(m.active('claude')!.id).toBe(DEFAULT_ACCOUNT);
  });
});

describe('会话跟着账号走', () => {
  const SID = '0a1b2c3d-1111-4222-8333-444455556666';

  it('Claude Code：把会话复制到现在的账号；别的账号里有更新的就用更新的', async () => {
    const { m, home } = manager();
    const cwd = '/work/demo';
    const mainFile = join(home, '.claude', 'projects', claudeSlug(cwd), `${SID}.jsonl`);
    mkdirSync(join(mainFile, '..', SID), { recursive: true });
    writeFileSync(mainFile, '{"n":1}\n');
    writeFileSync(join(mainFile, '..', SID, 'agent-1.jsonl'), 'sub');
    // 只有一个账号：什么都不用做
    expect(await m.prepareResume('claude', SID, cwd)).toEqual({ resume: true });

    const info = await m.add('claude', { name: '副号' });
    const sub = info.accounts[1]!;
    await m.switchTo('claude', sub.id);
    // 会话里没有可精简的：原样复制过去
    expect(await m.prepareResume('claude', SID, cwd)).toEqual({ resume: true, from: '默认账号', to: '副号' });
    const subFile = join(sub.dir!, 'projects', claudeSlug(cwd), `${SID}.jsonl`);
    expect(readFileSync(subFile, 'utf8')).toBe('{"n":1}\n');
    expect(readFileSync(join(subFile, '..', SID, 'agent-1.jsonl'), 'utf8')).toBe('sub');

    // 在副号里接着聊了几句，再换回默认账号：用副号里更新的那份
    writeFileSync(subFile, '{"n":1}\n{"n":2}\n');
    utimesSync(subFile, new Date(), new Date(Date.now() + 5000));
    await m.switchTo('claude', DEFAULT_ACCOUNT);
    expect(await m.prepareResume('claude', SID, cwd)).toEqual({ resume: true, from: '副号', to: '默认账号' });
    expect(readFileSync(mainFile, 'utf8')).toBe('{"n":1}\n{"n":2}\n');
    // 哪儿都没有的会话：交给 CLI 自己判断
    expect(await m.prepareResume('claude', '9a1b2c3d-1111-4222-8333-444455556666', cwd)).toEqual({ resume: true });
  });

  it('Claude Code：带过去时较早的大段工具输出换成占位说明（原来的账号里不动）；关掉「精简上下文」就原样复制', async () => {
    const { m, home, dataDir, host } = manager();
    const cwd = '/work/demo';
    const mainFile = join(home, '.claude', 'projects', claudeSlug(cwd), `${SID}.jsonl`);
    mkdirSync(join(mainFile, '..'), { recursive: true });
    writeFileSync(mainFile, claudeReads(12));
    const sub = (await m.add('claude', { name: '副号' })).accounts[1]!;
    expect((await m.info('claude')).lean).toBe(true);
    await m.switchTo('claude', sub.id);
    const r = await m.prepareResume('claude', SID, cwd);
    expect(r).toMatchObject({ resume: true, from: '默认账号', to: '副号', stats: { masked: 2 } });
    expect(r.stats!.after).toBeLessThan(r.stats!.before - 5000);
    const subFile = join(sub.dir!, 'projects', claudeSlug(cwd), `${SID}.jsonl`);
    expect(readFileSync(subFile, 'utf8').split(CARRY_MARK)).toHaveLength(3);
    expect(readFileSync(mainFile, 'utf8')).toBe(claudeReads(12));

    // 关掉精简：原样复制
    await m.setOptions('claude', { lean: false });
    expect((await m.info('claude')).lean).toBe(false);
    rmSync(subFile);
    expect(await m.prepareResume('claude', SID, cwd)).toEqual({ resume: true, from: '默认账号', to: '副号' });
    expect(readFileSync(subFile, 'utf8')).toBe(claudeReads(12));
    // 设置记在名单文件里
    const again = new AccountManager(dataDir, host);
    expect((await again.info('claude')).lean).toBe(false);
  });

  it('Codex CLI：会话在别的账号里时接不上，把原来的对话整理成精简记录带上', async () => {
    const { m, home } = manager();
    const dir = join(home, '.codex', 'sessions', '2026', '12', '03');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-03T10-00-00-${SID}.jsonl`);
    writeFileSync(file, '{}\n');
    const info = await m.add('codex', { name: '副号' });
    expect(info.dirVar).toBe('CODEX_HOME');
    expect(await m.prepareResume('codex', SID, '/work')).toEqual({ resume: true });
    await m.switchTo('codex', info.accounts[1]!.id);
    // 会话文件里没有对话：接不上，也没有可带的
    expect(await m.prepareResume('codex', SID, '/work')).toEqual({ resume: false, from: '默认账号', to: '副号' });
    expect(await m.prepareResume('codex', '9a1b2c3d-1111-4222-8333-444455556666', '/work')).toEqual({ resume: true });

    // 有对话：会话窗口里带上精简记录；协同运行里只列做过的操作
    writeFileSync(file, codexRollout(SID, '/work', 1, '先看看 src'));
    const chat = await m.prepareResume('codex', SID, '/work');
    expect(chat).toMatchObject({ resume: false, from: '默认账号', to: '副号' });
    expect(chat.handoff!.text).toContain('【用户】\n先看看 src');
    expect(chat.handoff!.text).toContain('【你】\n· $ cat src/file1.ts\n```\n内容1\n```\n第 1 次回答');
    const actions = await m.prepareResume('codex', SID, '/work', 'actions');
    expect(actions.handoff!.text).toContain('· $ cat src/file1.ts');
    expect(actions.handoff!.text).not.toContain('先看看 src');
  });
});

/** Claude Code 会话：n 次读大文件（每次的结果三千多字） */
function claudeReads(n: number): string {
  const lines: string[] = [JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: '读一下这些文件' } })];
  for (let i = 1; i <= n; i++) {
    const out = `文件 ${i}\n${'x'.repeat(3000)}`;
    lines.push(JSON.stringify({ type: 'assistant', uuid: `a${i}`, message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Read', input: { file_path: `f${i}.ts` } }] } }));
    lines.push(JSON.stringify({ type: 'user', uuid: `r${i}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: out }] } }));
  }
  return `${lines.join('\n')}\n`;
}

/** Codex 的会话记录（和真的一样的格式）：你说的话、一次 shell 调用和输出、回答 */
function codexRollout(sid: string, cwd: string, n: number, prompt: string, o: { meta?: boolean; limited?: boolean } = {}): string {
  const ts = new Date().toISOString();
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: ts, type, payload });
  const out = o.meta === false ? [] : [line('session_meta', { id: sid, cwd, originator: 'codex_exec' })];
  out.push(line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }));
  if (!o.limited) {
    out.push(line('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', `cat src/file${n}.ts`] }), call_id: `call_${n}` }));
    out.push(line('response_item', { type: 'function_call_output', call_id: `call_${n}`, output: JSON.stringify({ output: `内容${n}`, metadata: { exit_code: 0 } }) }));
    out.push(line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `第 ${n} 次回答` }] }));
  }
  return `${out.join('\n')}\n`;
}

const CODEX_LIMIT = "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.";

/**
 * 替身 Codex：和真的一样把会话记在 $CODEX_HOME/sessions 里（默认账号是 ~/.codex），接着会话时追加到同一个文件；
 * limited(第几次调用, 是不是默认账号) 为 true 时回答「额度用完了」
 */
function fakeCodex(limited: (call: number, isDefault: boolean) => boolean = () => false) {
  const calls: { home: string; isDefault: boolean; prompt: string; resume?: string }[] = [];
  const driver = stubDriver('codex', {
    run: async (o: AgentRunOptions): Promise<AgentRunResult> => {
      const isDefault = !o.env.CODEX_HOME;
      const home = o.env.CODEX_HOME ?? join(HOME, '.codex');
      calls.push({ home, isDefault, prompt: o.prompt, ...(o.resumeSessionId ? { resume: o.resumeSessionId } : {}) });
      const n = calls.length;
      const sid = o.resumeSessionId ?? randomUUID();
      const dir = join(home, 'sessions', '2026', '12', '03');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `rollout-2026-12-03T10-00-00-${sid}.jsonl`);
      const hit = limited(n, isDefault);
      appendFileSync(file, codexRollout(sid, o.cwd, n, o.prompt, { meta: !existsSync(file), limited: hit }));
      if (hit) return { ok: false, text: CODEX_LIMIT, error: CODEX_LIMIT, sessionId: sid, limit: { text: CODEX_LIMIT, resetsAt: Date.now() + 3_600_000 } };
      return { ok: true, text: `第 ${n} 次回答`, sessionId: sid };
    },
  });
  return { driver, calls };
}

// ---------------- 运行中碰到额度上限 ----------------

/**
 * 替身 Claude Code：按配置目录（CLAUDE_CONFIG_DIR，默认账号没有）判断是哪个账号；
 * limited 里的账号回答「额度用完了」，别的照常回答（交给演示 agent）
 */
function limitedClaude(limited: (dir: string) => number | false) {
  const calls: { dir: string; resume?: string; prompt: string }[] = [];
  const driver = stubDriver('claude', {
    run: async (o: AgentRunOptions): Promise<AgentRunResult> => {
      const dir = o.env.CLAUDE_CONFIG_DIR ?? 'default';
      calls.push({ dir, prompt: o.prompt, ...(o.resumeSessionId ? { resume: o.resumeSessionId } : {}) });
      const until = limited(dir);
      if (until) return { ok: false, text: LIMIT, error: LIMIT, sessionId: `s-${calls.length}`, limit: { text: LIMIT, resetsAt: until, kind: 'five_hour' } };
      const r = await mockDriver.run(o);
      return { ...r, text: `${r.text}\n（${dir === 'default' ? '默认账号' : '副号'}答的）` };
    },
  });
  return { driver, calls };
}

const council = (cwd: string, extra: Partial<RunConfig['options']> = {}): RunConfig => ({
  task: '解释一下这个仓库是做什么的',
  mode: 'council',
  cwd,
  participants: [
    { id: 'm1', role: 'member', agent: 'claude', permission: 'read' },
    { id: 'm2', role: 'member', agent: 'claude', permission: 'read' },
    mockP('chair', 'chair'),
  ],
  options: { peerReview: false, ...extra },
});

const limitAsks = (events: { type: string }[]) => ofType(events as never, 'ask').filter((a: AskEvent) => a.question.includes('额度用完了'));

describe('额度用完时换账号接着做', () => {
  it('问你一次（并行的两步等同一个答复），点「换成副号继续」后这一步重来，之后都用副号', async () => {
    const { driver, calls } = limitedClaude((dir) => (dir === 'default' ? Date.now() + 3_600_000 : false));
    const svc = track(createService(undefined, { claude: driver }));
    const info = await svc.addAccount('claude', { name: '副号' });
    const sub = info.accounts[1]!;
    const asked: AskEvent[] = [];
    const { summary, events } = await runToEnd(svc, council(tempDir()), (ask) => {
      asked.push(ask);
      return { choice: ask.options.find((o) => o.id.startsWith('switch:'))!.id };
    });
    expect(summary.status).toBe('done');
    const asks = limitAsks(events);
    expect(asks).toHaveLength(1);
    expect(asks[0]!.question).toContain('Claude Code 的「默认账号」额度用完了，预计');
    expect(asks[0]!.options.map((o) => o.id)).toEqual([`switch:${sub.id}`, 'wait', 'recheck', 'fail']);
    expect(asks[0]!.options[0]).toMatchObject({ label: '换成「副号」继续', primary: true });
    expect(asks[0]!.detail).toContain(LIMIT);
    // 两个委员都碰到了上限，换过去以后都用副号重做
    const ends = ofType(events, 'turn.end');
    expect(ends.filter((e) => e.limit)).toHaveLength(2);
    expect(ends.filter((e) => e.limit).every((e) => e.limit!.accountId === DEFAULT_ACCOUNT && e.limit!.kind === 'five_hour')).toBe(true);
    const starts = ofType(events, 'turn.start').filter((t) => t.agent === 'claude');
    expect(starts.map((t) => t.account)).toEqual(['默认账号', '默认账号', '副号', '副号']);
    expect(calls.map((c) => c.dir)).toEqual(['default', 'default', sub.dir, sub.dir]);
    expect(ofType(events, 'turn.end').filter((e) => e.ok && e.text.includes('（副号答的）'))).toHaveLength(2);
    // 现在用的是副号；默认账号记着额度用完了
    const after = await svc.getAccounts('claude');
    expect(after.active).toBe(sub.id);
    expect(after.accounts[0]).toMatchObject({ limited: true, limit: { text: LIMIT } });
    // agent 的环境也跟着换了：再开一次，直接用副号，不再问
    const second = await runToEnd(svc, council(tempDir()), () => ({ choice: 'fail' }));
    expect(second.summary.status).toBe('done');
    expect(limitAsks(second.events)).toHaveLength(0);
    expect(calls.slice(4).every((c) => c.dir === sub.dir)).toBe(true);
  });

  it('打开「自动换」：不问你，换到下一个能用的账号（跳过没登录的），记一条说明', async () => {
    const { driver, calls } = limitedClaude((dir) => (dir === 'default' ? Date.now() + 3_600_000 : false));
    const dataDir = tempDir('ac-data-');
    const svc = track(createService(dataDir, { claude: driver }));
    let info = await svc.addAccount('claude', { name: '没登录的' });
    const offline = info.accounts[1]!;
    info = await svc.addAccount('claude', { name: '副号' });
    const sub = info.accounts[2]!;
    // 「没登录的」那个账号检测出来没登录（替身 driver 看配置目录）
    (driver as { detect: unknown }).detect = async (env: NodeJS.ProcessEnv) => ({ id: 'claude', installed: true, loggedIn: env.CLAUDE_CONFIG_DIR !== offline.dir });
    await svc.setAccountOptions('claude', { autoSwitch: true });
    expect((await svc.getAccounts('claude')).accounts.map((a) => a.loggedIn)).toEqual([true, false, true]);
    const { summary, events } = await runToEnd(svc, council(tempDir()), () => ({ choice: 'fail' }));
    expect(summary.status).toBe('done');
    expect(limitAsks(events)).toHaveLength(0);
    expect(ofType(events, 'note').some((n) => n.text.includes('额度用完了') && n.text.includes('自动换成「副号」接着做'))).toBe(true);
    expect(calls.filter((c) => c.dir === offline.dir)).toHaveLength(0);
    expect((await svc.getAccounts('claude')).active).toBe(sub.id);
  });

  it('等到额度恢复后接着做（还用原来的账号），恢复后清掉记号', async () => {
    let until = 0;
    const { driver, calls } = limitedClaude((dir) => (dir === 'default' && Date.now() < until ? until : false));
    const svc = track(createService(undefined, { claude: driver }));
    await svc.addAccount('claude', { name: '副号' });
    until = Date.now() + 400;
    const { summary, events } = await runToEnd(
      svc,
      { ...council(tempDir()), participants: [{ id: 'm1', role: 'member', agent: 'claude', permission: 'read' }, mockP('m2', 'member'), mockP('chair', 'chair')] },
      (ask) => ({ choice: ask.options.some((o) => o.id === 'wait') ? 'wait' : 'fail' }),
    );
    expect(summary.status).toBe('done');
    expect(ofType(events, 'note').some((n) => n.text.startsWith('等到 '))).toBe(true);
    expect(calls.map((c) => c.dir)).toEqual(['default', 'default']);
    const after = await svc.getAccounts('claude');
    expect(after.active).toBe(DEFAULT_ACCOUNT);
    expect(after.accounts[0]!.limit).toBeUndefined();
  });

  it('两个账号都用完了：卡片上没有能换的账号，说明去哪儿登录别的；选「不换了」这一步照常失败', async () => {
    const { driver, calls } = limitedClaude(() => Date.now() + 3_600_000);
    const svc = track(createService(undefined, { claude: driver }));
    const sub = (await svc.addAccount('claude', { name: '副号' })).accounts[1]!;
    const { summary, events } = await runToEnd(svc, council(tempDir(), { failover: false }), (ask) => ({
      choice: ask.options.find((o) => o.id.startsWith('switch:'))?.id ?? 'fail',
    }));
    // 关了失败转移：两个委员都没答出来，整个任务失败
    expect(summary.status).toBe('failed');
    expect(summary.error).toContain('所有委员都未能给出答案');
    expect(ofType(events, 'note').filter((n) => n.text.includes(`未能作答：${LIMIT}`))).toHaveLength(2);
    const asks = limitAsks(events);
    expect(asks).toHaveLength(2);
    expect(asks[0]!.options[0]!.id).toBe(`switch:${sub.id}`);
    expect(asks[1]!.question).toContain('「副号」额度用完了');
    expect(asks[1]!.options.map((o) => o.id)).toEqual(['wait', 'recheck', 'fail']);
    expect(asks[1]!.detail).toContain('别的账号现在都用不了');
    expect(calls.map((c) => c.dir)).toEqual(['default', 'default', sub.dir, sub.dir]);
  });

  it('只有一个账号：不拦着，提醒可以加账号，照常换别的 agent 接手', async () => {
    const { driver } = limitedClaude(() => Date.now() + 3_600_000);
    const svc = track(createService(undefined, { claude: driver }));
    const { summary, events } = await runToEnd(svc, council(tempDir()), () => ({ choice: 'fail' }));
    expect(summary.status).toBe('done');
    expect(limitAsks(events)).toHaveLength(0);
    expect(ofType(events, 'note').some((n) => n.text.includes('额度用完了') && n.text.includes('再加一个账号'))).toBe(true);
    const starts = ofType(events, 'turn.start');
    expect(starts.some((t) => t.replacing === 'claude' && t.agent !== 'claude')).toBe(true);
    expect(starts.every((t) => t.account === undefined)).toBe(true);
  });
});

// ---------------- 用假的 claude 命令走一遍：登录、额度用完、换号 ----------------

/** 假的 claude 命令（每个配置目录是一个账号，见 fixtures/fake-claude.mjs） */
const fakeClaude = () => process.platform === 'win32'
  ? script('claude.cmd', `@echo off\r\nchcp 65001 >nul\r\nset "FAKE_CLAUDE_STRICT_LOGIN=1"\r\nset "USERPROFILE=${HOME}"\r\n"${NODE}" "${FIXTURE}" %*\r\n`)
  : script('claude', `#!/bin/sh\nFAKE_CLAUDE_STRICT_LOGIN=1 exec "${NODE}" "${FIXTURE}" "$@"\n`);

function loginEvents(svc: AppService) {
  const list: { loginId: string; event: LoginEvent }[] = [];
  svc.on('push', (m: PushMessage) => {
    if (m.kind === 'login') list.push({ loginId: m.loginId, event: m.event });
  });
  return async (id: string, type: LoginEvent['type']): Promise<LoginEvent> => {
    const t0 = Date.now();
    for (;;) {
      const hit = list.find((x) => x.loginId === id && x.event.type === type);
      if (hit) return hit.event;
      if (Date.now() - t0 > 30_000) throw new Error(`等不到 ${type}`);
      await sleep(20);
    }
  };
}

describe('用假的 claude 命令走一遍', () => {
  it('给新账号登录（登录信息存进它自己的目录），主号额度用完后一键换过去接着做；退出也只退那一个', async () => {
    const claude = fakeClaude();
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['claude'], agents: { claude: { path: claude } } }));
    const svc = track(new AppService({ dataDir, flushMs: 5, cliHome: HOME }));
    // 主号（默认账号，~/.claude）已经登录了
    mkdirSync(join(HOME, '.claude'), { recursive: true });
    writeFileSync(join(HOME, '.claude', '.fake-login'), 'code-main');
    expect((await svc.getAgents()).find((a) => a.id === 'claude')).toMatchObject({ installed: true, loggedIn: true });

    let info = await svc.addAccount('claude', { name: '副号' });
    const sub = info.accounts[1]!;
    expect(sub.loggedIn).toBe(false);
    await svc.updateAccount('claude', DEFAULT_ACCOUNT, { name: '主号' });

    // 给副号登录：登录命令带着副号的配置目录
    const wait = loginEvents(svc);
    const loginId = await svc.startLogin('claude', 'claudeai', sub.id);
    await wait(loginId, 'prompt');
    await svc.loginInput(loginId, 'code-sub');
    const end = (await wait(loginId, 'end')) as Extract<LoginEvent, { type: 'end' }>;
    expect(end).toMatchObject({ ok: true });
    expect(end.status).toBeUndefined(); // 现在用的还是主号，它的状态没变
    expect(readFileSync(join(sub.dir!, '.fake-login'), 'utf8')).toBe('code-sub');
    expect(readFileSync(join(HOME, '.claude', '.fake-login'), 'utf8')).toBe('code-main');
    info = await svc.getAccounts('claude');
    expect(info.accounts.map((a) => [a.name, a.loggedIn, a.active])).toEqual([
      ['主号', true, true],
      ['副号', true, false],
    ]);

    // 主号的额度用完了：一键换成副号，这一步重来，答的是副号
    writeFileSync(join(HOME, '.claude', '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
    const cwd = tempDir('ac-proj-');
    const { summary, events } = await runToEnd(
      svc,
      { task: '你好', mode: 'council', cwd, participants: [{ id: 'm1', role: 'member', agent: 'claude', permission: 'read' }, mockP('m2', 'member'), mockP('chair', 'chair')], options: { peerReview: false } },
      (ask) => ({ choice: ask.options.find((o) => o.id === `switch:${sub.id}`)?.id ?? 'fail' }),
    );
    expect(summary.status).toBe('done');
    const ask = limitAsks(events)[0]!;
    expect(ask.question).toMatch(/^Claude Code 的「主号」额度用完了，预计 /);
    const answers = ofType(events, 'turn.end').filter((e) => e.pid === 'm1');
    expect(answers[0]).toMatchObject({ ok: false, limit: { text: LIMIT, kind: 'five_hour', accountId: DEFAULT_ACCOUNT } });
    expect(answers[1]!.ok).toBe(true);
    expect(answers[1]!.text).toContain('收到（code-sub）');
    expect((await svc.getAgents()).find((a) => a.id === 'claude')).toMatchObject({ loggedIn: true });

    // 退出副号的登录：主号的登录还在
    await svc.logoutAgent('claude', sub.id);
    expect(existsSync(join(sub.dir!, '.fake-login'))).toBe(false);
    expect(existsSync(join(HOME, '.claude', '.fake-login'))).toBe(true);
    info = await svc.getAccounts('claude');
    expect(info.accounts.map((a) => a.loggedIn)).toEqual([true, false]);
    await expect(svc.startLogin('claude', 'claudeai', 'nope')).rejects.toThrow('找不到这个账号');
  });

  it('CLI 会话窗口：打开「自动换」时额度用完了自动换成副号，把那条消息再发一次，会话跟着过去；都用完了就停下', async () => {
    const claude = fakeClaude();
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['claude'], agents: { claude: { path: claude } } }));
    const svc = track(new AppService({ dataDir, flushMs: 5, cliHome: HOME }));
    const events: RunEventBody[] = [];
    svc.on('push', (m: PushMessage) => {
      if (m.kind === 'cliEvents') events.push(...m.events);
    });
    const ends = () => events.filter((e): e is Extract<RunEventBody, { type: 'turn.end' }> => e.type === 'turn.end');
    const until = async (check: () => boolean, what: string) => {
      const t0 = Date.now();
      while (!check()) {
        if (Date.now() - t0 > 30_000) throw new Error(`等不到${what}：${JSON.stringify(ends().map((e) => ({ ok: e.ok, text: e.text, error: e.error, limit: e.limit })))}`);
        await sleep(20);
      }
    };
    const main = join(HOME, '.claude');
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, '.fake-login'), 'code-main');
    rmSync(join(main, '.fake-limit'), { force: true });
    const sub = (await svc.addAccount('claude', { name: '副号' })).accounts[1]!;
    writeFileSync(join(sub.dir!, '.fake-login'), 'code-sub');
    await svc.setAccountOptions('claude', { autoSwitch: true });

    const cwd = tempDir('ac-proj-');
    const w = await svc.createCliWindow({ agent: 'claude', cwd, view: 'chat' });
    await svc.cliSend(w.id, '第一句');
    await until(() => ends().length === 1, '第一句的回答');
    expect(ends()[0]).toMatchObject({ ok: true, text: '收到（code-main）：第一句' });
    const sid = ends()[0]!.sessionId!;

    // 主号的额度用完了：这条记着额度用完、自动换成了副号，同一条消息用副号重发，接着同一个会话
    writeFileSync(join(main, '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
    await svc.cliSend(w.id, '第二句');
    await until(() => ends().length === 3, '换号后重发的回答');
    expect(ends()[1]).toMatchObject({ ok: false, limit: { text: LIMIT, kind: 'five_hour', accountId: DEFAULT_ACCOUNT, switchedTo: '副号' } });
    expect(ends()[2]).toMatchObject({ ok: true, text: '收到（code-sub）：第二句', sessionId: sid });
    const starts = events.filter((e): e is Extract<RunEventBody, { type: 'turn.start' }> => e.type === 'turn.start');
    expect(starts.map((t) => [t.prompt, t.account])).toEqual([
      ['第一句', '默认账号'],
      ['第二句', '默认账号'],
      ['第二句', '副号'],
    ]);
    // 会话复制到了副号的目录里，接着聊的也记在那儿
    const carried = readFileSync(join(sub.dir!, 'projects', claudeSlug(cwd), `${sid}.jsonl`), 'utf8');
    expect(carried).toContain('第一句');
    expect(carried).toContain('收到（code-sub）：第二句');
    let info = await svc.getAccounts('claude');
    expect(info.active).toBe(sub.id);
    expect(info.accounts.map((a) => a.limited)).toEqual([true, false]);
    const win = async () => (await svc.listCliWindows()).find((x) => x.id === w.id)!;
    // 窗口上记着刚才那条自动换号重发了（界面上说明一下）
    expect(await win()).toMatchObject({ account: '副号', sessionId: sid, limit: { prompt: '第二句', accountId: DEFAULT_ACCOUNT, accountName: '默认账号', switchedTo: '副号' } });

    // 副号也用完了：没有能换的了，就停在这儿（界面上提示去登录别的账号或者等恢复）
    writeFileSync(join(sub.dir!, '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
    await svc.cliSend(w.id, '第三句');
    await until(() => ends().length === 4, '第三句的结果');
    await sleep(200);
    expect(ends()).toHaveLength(4);
    expect(ends()[3]).toMatchObject({ ok: false, limit: { accountId: sub.id } });
    expect(ends()[3]!.limit!.switchedTo).toBeUndefined();
    info = await svc.getAccounts('claude');
    expect(info.accounts.map((a) => a.limited)).toEqual([true, true]);
    // 没发成的那条记在窗口上（界面上一键换号再发一次用；重新读记录、重开程序都还在）
    const left = (await win()).limit!;
    expect(left).toMatchObject({ prompt: '第三句', accountId: sub.id, accountName: '副号', text: LIMIT });
    expect(left.switchedTo).toBeUndefined();
    // 关掉提示就清掉；自己再发一条也清掉
    expect((await svc.updateCliWindow(w.id, { clearLimit: true })).limit).toBeUndefined();
    rmSync(join(sub.dir!, '.fake-limit'), { force: true });
    await svc.updateAccount('claude', sub.id, { clearLimit: true });
    await svc.cliSend(w.id, '第四句');
    await until(() => ends().length === 5, '第四句的回答');
    expect(ends()[4]).toMatchObject({ ok: true, text: '收到（code-sub）：第四句' });
    expect((await win()).limit).toBeUndefined();
    rmSync(join(main, '.fake-limit'), { force: true });
  });

  it('CLI 会话窗口：换号接着会话时较早的大段工具输出不带过去，窗口上说一声省了多少；会话窗口里还看得到原来的输出', async () => {
    const claude = fakeClaude();
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['claude'], agents: { claude: { path: claude } } }));
    const svc = track(new AppService({ dataDir, flushMs: 5, cliHome: HOME }));
    const { ends, until } = chatEvents(svc);
    const main = join(HOME, '.claude');
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, '.fake-login'), 'code-main');
    rmSync(join(main, '.fake-limit'), { force: true });
    const sub = (await svc.addAccount('claude', { name: '副号' })).accounts[1]!;
    writeFileSync(join(sub.dir!, '.fake-login'), 'code-sub');

    const cwd = tempDir('ac-proj-');
    const w = await svc.createCliWindow({ agent: 'claude', cwd, view: 'chat' });
    await svc.cliSend(w.id, '读12个大文件');
    await until(() => ends().length === 1, '第一句的回答');
    const sid = ends()[0]!.sessionId!;

    // 换成副号接着聊：会话带过去时，较早的 2 次读文件结果换成了占位说明（最近 10 次的原样带过去）
    await svc.switchAccount('claude', sub.id);
    await svc.cliSend(w.id, '接着改');
    await until(() => ends().length === 2, '换号后的回答');
    expect(ends()[1]).toMatchObject({ ok: true, text: '收到（code-sub）：接着改', sessionId: sid });
    const carried = readFileSync(join(sub.dir!, 'projects', claudeSlug(cwd), `${sid}.jsonl`), 'utf8');
    expect(carried.split(CARRY_MARK)).toHaveLength(3);
    expect(carried).toContain('收到（code-sub）：接着改');
    expect(readFileSync(join(main, 'projects', claudeSlug(cwd), `${sid}.jsonl`), 'utf8')).not.toContain(CARRY_MARK);
    const win = async () => (await svc.listCliWindows()).find((x) => x.id === w.id)!;
    const carry = (await win()).carry!;
    expect(carry).toMatchObject({ how: 'resume', to: '副号', stats: { masked: 2 } });
    expect(carry.stats.after).toBeLessThan(carry.stats.before - 5000);

    // 会话窗口里 12 次读文件的输出都还看得到（不是占位说明）
    const t = await svc.getCliTranscript(w.id);
    const outs = t.messages.flatMap((m) => m.parts).flatMap((p) => (p.kind === 'tool' ? [p.output ?? ''] : []));
    expect(outs).toHaveLength(12);
    expect(outs.every((o) => o.startsWith('大文件 ') && !o.includes(CARRY_MARK))).toBe(true);

    // 自己接着发消息（没再换号）：这条说明就不要了
    await svc.cliSend(w.id, '再来一句');
    await until(() => ends().length === 3, '再来一句的回答');
    expect(ends()[2]).toMatchObject({ ok: true, text: '收到（code-sub）：再来一句', sessionId: sid });
    expect((await win()).carry).toBeUndefined();
    // 再换回默认账号：会话从副号带回来，已经省略过的不再算，没有新的可省就不说
    await svc.switchAccount('claude', DEFAULT_ACCOUNT);
    await svc.cliSend(w.id, '换回来');
    await until(() => ends().length === 4, '换回来的回答');
    expect(ends()[3]).toMatchObject({ ok: true, text: '收到（code-main）：换回来', sessionId: sid });
    expect((await win()).carry).toBeUndefined();
    expect(readFileSync(join(main, 'projects', claudeSlug(cwd), `${sid}.jsonl`), 'utf8').split(CARRY_MARK)).toHaveLength(3);
  });
});

/** 会话窗口的事件：每条消息的结果；等到某个条件 */
function chatEvents(svc: AppService) {
  const events: RunEventBody[] = [];
  svc.on('push', (m: PushMessage) => {
    if (m.kind === 'cliEvents') events.push(...m.events);
  });
  const ends = () => events.filter((e): e is Extract<RunEventBody, { type: 'turn.end' }> => e.type === 'turn.end');
  const starts = () => events.filter((e): e is Extract<RunEventBody, { type: 'turn.start' }> => e.type === 'turn.start');
  const until = async (check: () => boolean, what: string) => {
    const t0 = Date.now();
    while (!check()) {
      if (Date.now() - t0 > 30_000) throw new Error(`等不到${what}：${JSON.stringify(ends().map((e) => ({ ok: e.ok, text: e.text, error: e.error, limit: e.limit })))}`);
      await sleep(20);
    }
  };
  return { events, ends, starts, until };
}

describe('换号时把上下文精简后带过去（Codex 接不上原来的会话）', () => {
  it('CLI 会话窗口：开新会话，把之前对话的精简记录加在这条消息前面；窗口里只显示你说的话；之后接着新会话', async () => {
    const codex = fakeCodex();
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['codex'] }));
    const svc = track(new AppService({ dataDir, flushMs: 5, cliHome: HOME, drivers: { codex: codex.driver, mock: mockDriver } }));
    const { ends, starts, until } = chatEvents(svc);
    const sub = (await svc.addAccount('codex', { name: '副号' })).accounts[1]!;
    const cwd = tempDir('ac-proj-');
    const w = await svc.createCliWindow({ agent: 'codex', cwd, view: 'chat' });
    await svc.cliSend(w.id, '先看看 src');
    await until(() => ends().length === 1, '第一句的回答');
    const sid = ends()[0]!.sessionId!;
    expect(codex.calls[0]).toMatchObject({ isDefault: true, prompt: '先看看 src' });

    await svc.switchAccount('codex', sub.id);
    await svc.cliSend(w.id, '接着改');
    await until(() => ends().length === 2, '换号后的回答');
    const second = codex.calls[1]!;
    expect(second.isDefault).toBe(false);
    expect(second.resume).toBeUndefined();
    expect(second.prompt.startsWith('<agentcollab-handoff>')).toBe(true);
    expect(second.prompt).toContain('【用户】\n先看看 src');
    expect(second.prompt).toContain('【你】\n· $ cat src/file1.ts\n```\n内容1\n```\n第 1 次回答');
    expect(second.prompt.endsWith('</agentcollab-handoff>\n\n接着改')).toBe(true);
    // 界面上这一轮显示的还是你说的话；窗口上记着换号时带了多少
    expect(starts()[1]!.prompt).toBe('接着改');
    const win = async () => (await svc.listCliWindows()).find((x) => x.id === w.id)!;
    const w2 = await win();
    expect(w2.carry).toMatchObject({ how: 'handoff', to: '副号' });
    expect(w2.carry!.stats.after).toBe(second.prompt.length - '\n\n接着改'.length);
    expect(w2.sessionId).toBeTruthy();
    expect(w2.sessionId).not.toBe(sid);
    // 会话记录里那条消息只显示你说的话，加一行说明
    const t = await svc.getCliTranscript(w.id);
    expect(t.messages[0]).toMatchObject({ role: 'user', parts: [{ kind: 'text', text: '接着改' }] });
    expect(t.messages[1]!.parts[0]).toMatchObject({ kind: 'log', level: 'info', text: expect.stringContaining('精简记录') });
    expect(JSON.stringify(t.messages)).not.toContain('agentcollab-handoff');
    // 关掉提示就没了
    expect((await svc.updateCliWindow(w.id, { clearCarry: true })).carry).toBeUndefined();

    // 接着聊：新会话在副号里，直接接着，不再带记录
    await svc.cliSend(w.id, '再改改');
    await until(() => ends().length === 3, '第三句的回答');
    expect(codex.calls[2]).toMatchObject({ isDefault: false, prompt: '再改改', resume: w2.sessionId });
    expect((await win()).carry).toBeUndefined();
  });

  it('协同运行：换号后接不上原来的会话，这一步发完整说明，后面附上原来会话里做过的操作', async () => {
    const codex = fakeCodex((n, isDefault) => isDefault && n === 2);
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['codex'] }));
    const svc = track(new AppService({ dataDir, flushMs: 5, cliHome: HOME, drivers: { codex: codex.driver, mock: mockDriver } }));
    const sub = (await svc.addAccount('codex', { name: '副号' })).accounts[1]!;
    const cwd = tempDir('ac-proj-');
    const { summary, events } = await runToEnd(
      svc,
      {
        task: '讨论一下怎么拆分支付模块',
        mode: 'roundtable',
        cwd,
        participants: [{ id: 'm1', role: 'member', agent: 'codex', permission: 'read' }, mockP('m2', 'member'), mockP('mod', 'moderator')],
        options: { rounds: 2, stopOnConsensus: false },
      },
      (ask) => ({ choice: ask.options.find((o) => o.id === `switch:${sub.id}`)?.id ?? 'fail' }),
    );
    expect(summary.status).toBe('done');
    // 第一轮用默认账号；第二轮接着会话时额度用完了，换成副号重来：接不上原来的会话，不带会话编号
    expect(codex.calls.map((c) => [c.isDefault, Boolean(c.resume)])).toEqual([
      [true, false],
      [true, true],
      [false, false],
    ]);
    const third = codex.calls[2]!.prompt;
    expect(third).toContain('Discussion so far');
    expect(third).toContain('<agentcollab-handoff>');
    expect(third).toContain('你在原来的会话里已经做过下面这些操作');
    expect(third).toContain('· $ cat src/file1.ts');
    expect(third.indexOf('Discussion so far')).toBeLessThan(third.indexOf('<agentcollab-handoff>'));
    const notes = ofType(events, 'note').map((e) => e.text);
    expect(notes.some((t) => t.includes('换了账号，接不上之前的会话：这一步重新发送完整说明，附上原来会话里做过的操作。'))).toBe(true);
  });
});
