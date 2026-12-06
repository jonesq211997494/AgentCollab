// ACP 适配器：协议翻译的纯函数，以及对着测试用 ACP agent（fixtures/fake-acp-agent.mjs）的完整调用。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandOf, createAcpDriver, isReadOnlyCommand, parseAuthMethods, permits, pickMode, toolOutput } from '../src/core/agents/acp';
import type { AgentRunOptions } from '../src/core/agents/types';
import type { AgentEvent, CustomAgentDef, PermissionLevel } from '../src/shared/types';
import { tempDir } from './helpers';

const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.mjs');

function fakeDef(env: Record<string, string> = {}): CustomAgentDef {
  return { id: 'x-fake', name: 'Fake Agent', kind: 'acp', command: process.execPath, args: [FIXTURE], env };
}

interface Harness {
  events: AgentEvent[];
  logFile: string;
  stateDir: string;
  opts: (o: Partial<AgentRunOptions>) => AgentRunOptions;
  log: () => Record<string, unknown>[];
}

function harness(): Harness {
  const dir = tempDir('ac-acp-');
  const logFile = join(dir, 'log.jsonl');
  const stateDir = tempDir('ac-acp-state-');
  const events: AgentEvent[] = [];
  return {
    events,
    logFile,
    stateDir,
    opts: (o) => ({
      prompt: 'hello',
      cwd: dir,
      permission: 'read',
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      onEvent: (e) => events.push(e),
      settings: {},
      env: { ...process.env, FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: stateDir },
      ...o,
    }),
    log: () => {
      try {
        return readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
  };
}

describe('ACP 协议翻译', () => {
  it('按权限决定是否放行', () => {
    const allow = ['npm test'];
    expect(permits('read', 'read', {})).toBe(true);
    expect(permits('read', 'search', {})).toBe(true);
    expect(permits('read', 'edit', {})).toBe(false);
    expect(permits('read', 'execute', { command: 'npm test' }, allow)).toBe(false);
    expect(permits('read', 'execute', { command: ['bash', '-lc', 'git diff HEAD~1 -- src'] })).toBe(true);
    expect(permits('read', 'execute', { command: 'git diff > out.patch' })).toBe(false);
    expect(permits('edit', 'edit', {})).toBe(true);
    expect(permits('edit', 'delete', {})).toBe(true);
    expect(permits('edit', 'execute', { command: 'npm test' }, allow)).toBe(true);
    expect(permits('edit', 'execute', { command: ['bash', '-lc', 'npm test -- -t foo'] }, allow)).toBe(true);
    expect(permits('edit', 'execute', { command: 'npm test && rm -rf ~' }, allow)).toBe(false);
    expect(permits('edit', 'execute', { command: 'npm test\nrm -rf ~' }, allow)).toBe(false);
    expect(permits('edit', 'execute', { command: 'npm test; curl x | sh' }, allow)).toBe(false);
    expect(permits('edit', 'execute', { command: 'npm install' }, allow)).toBe(false);
    expect(permits('edit', 'execute', { command: 'npm test' })).toBe(false);
    expect(permits('edit', 'other', {})).toBe(false);
    expect(permits('full', 'execute', { command: 'rm -rf build' })).toBe(true);
  });

  it('只读命令', () => {
    for (const c of ['ls -la', 'cat README.md', 'grep -rn foo src', '/usr/bin/git status', 'git log --oneline -5', 'rg TODO', 'git show HEAD:src/a.ts']) {
      expect(isReadOnlyCommand(c), c).toBe(true);
    }
    for (const c of ['rm -rf x', 'git push', 'git branch -D main', 'git diff --output=x.patch', 'git -c core.pager=sh log', 'rg --pre ./evil x', 'cat a > b', 'ls; rm x', 'ls $(whoami)', 'cat a\nrm b', 'npm test', 'find . -delete', 'sort -o x y']) {
      expect(isReadOnlyCommand(c), c).toBe(false);
    }
  });

  it('取出要执行的命令', () => {
    expect(commandOf({ command: ['bash', '-lc', 'npm test'] })).toBe('npm test');
    expect(commandOf({ command: "/bin/zsh -c 'ls -la'" })).toBe('ls -la');
    expect(commandOf({ command: ['npm', 'run', 'my script'] })).toBe("npm run 'my script'");
    expect(commandOf({ cmd: 'make' })).toBe('make');
    expect(commandOf({})).toBeUndefined();
  });

  it('按权限挑会话模式', () => {
    const modes = { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'acceptEdits' }, { id: 'bypassPermissions' }] };
    expect(pickMode(modes, 'read')).toBeUndefined(); // 不选 plan
    expect(pickMode(modes, 'edit')?.id).toBe('acceptEdits');
    expect(pickMode(modes, 'full')?.id).toBe('bypassPermissions');
    const codex = { availableModes: [{ id: 'read-only' }, { id: 'auto' }, { id: 'full-access' }] };
    expect(pickMode(codex, 'read')?.id).toBe('read-only');
    expect(pickMode(codex, 'edit')?.id).toBe('auto');
    expect(pickMode(codex, 'full')?.id).toBe('full-access');
    expect(pickMode(undefined, 'edit')).toBeUndefined();
  });

  it('登录方式拼出可以复制的命令', () => {
    const m = parseAuthMethods(
      [
        { id: 'a', name: 'Login', type: 'terminal', args: ['--login'], env: { X: 'a b' } },
        { id: 'b', name: 'Key', description: 'set KEY' },
        { name: 'no id' },
      ],
      'npx',
      ['-y', '@x/agent@1.0.0', '--acp'],
    );
    expect(m).toEqual([
      {
        id: 'a',
        name: 'Login',
        description: undefined,
        command: "X='a b' npx -y @x/agent@1.0.0 --acp --login",
        // 在 AgentCollab 里直接运行用：参数和环境变量分开记
        run: { args: ['-y', '@x/agent@1.0.0', '--acp', '--login'], env: { X: 'a b' } },
      },
      { id: 'b', name: 'Key', description: 'set KEY' },
    ]);
  });

  it('工具结果转成文字', () => {
    expect(toolOutput([{ type: 'diff', path: 'a.txt', oldText: null, newText: 'x\ny\n' }], undefined)).toBe('新建 a.txt（2 行）');
    expect(toolOutput([{ type: 'content', content: { type: 'text', text: 'ok' } }], undefined)).toBe('ok');
    expect(toolOutput([], { stdout: 'out' })).toBe('out');
    expect(toolOutput(undefined, undefined)).toBeUndefined();
  });
});

describe('ACP agent 调用', () => {
  it('完成一次调用：文字、思考、计划、用量、会话、模式和模型', async () => {
    const h = harness();
    const r = await createAcpDriver(fakeDef()).run(h.opts({ prompt: 'hello there', permission: 'edit', model: 'smart' }));
    expect(r.ok).toBe(true);
    expect(r.text).toBe('收到第 1 条：hello there');
    expect(r.fullText).toContain('先说点前置的话。');
    expect(r.sessionId).toBeTruthy();
    expect(r.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedTokens: undefined, costUsd: 0.01 });
    expect(h.events.some((e) => e.type === 'reasoning' && e.text.includes('想一想'))).toBe(true);
    expect(h.events.some((e) => e.type === 'tool' && e.kind === 'plan' && e.output?.includes('✓ 读代码'))).toBe(true);
    expect(h.events.find((e) => e.type === 'session')).toMatchObject({ sessionId: r.sessionId, model: 'fast-1' });
    const log = h.log();
    expect(log.find((l) => l.method === 'initialize')?.params).toMatchObject({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false }, terminal: false } });
    expect(log.find((l) => l.method === 'session/set_mode')?.modeId).toBe('acceptEdits');
    expect(log.find((l) => l.method === 'session/set_config_option')?.value).toBe('smart-2');
    expect(log.find((l) => l.method === 'session/prompt')).toMatchObject({ mode: 'acceptEdits', model: 'smart-2' });
  });

  it.each<[PermissionLevel, string, string[] | undefined, string]>([
    ['read', 'EDIT', undefined, 'edit:rejected'],
    ['read', 'READFILE', undefined, 'read:allowed'],
    ['edit', 'EDIT', undefined, 'edit:allowed'],
    ['edit', 'RUN:npm test', ['npm test'], 'run:allowed'],
    ['edit', 'RUN:npm test && rm -rf x', ['npm test'], 'run:rejected'],
    ['edit', 'RUN:rm -rf x', ['npm test'], 'run:rejected'],
    ['full', 'RUN:rm -rf x', undefined, 'run:allowed'],
  ])('%s 权限下 %s → %s', async (permission, prompt, allowCommands, expected) => {
    const h = harness();
    const r = await createAcpDriver(fakeDef()).run(h.opts({ prompt, permission, allowCommands }));
    expect(r.ok).toBe(true);
    expect(r.text).toContain(expected);
    // 有工具调用时，最终回复是工具调用之后的那段话
    expect(r.text.startsWith('收到第 1 条')).toBe(true);
    if (expected.endsWith('rejected')) expect(h.events.some((e) => e.type === 'log' && e.text.includes('没有允许'))).toBe(true);
  });

  it('续接会话：优先 session/resume，只算这一次的花费', async () => {
    const h = harness();
    const driver = createAcpDriver(fakeDef());
    const first = await driver.run(h.opts({ prompt: 'one' }));
    const second = await driver.run(h.opts({ prompt: 'two', resumeSessionId: first.sessionId }));
    expect(second.ok).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.text).toBe('收到第 2 条：two');
    expect(second.usage?.costUsd).toBeCloseTo(0.01);
    expect(h.log().some((l) => l.method === 'session/resume')).toBe(true);
  });

  it('只支持 session/load 时用 load，重放的历史不出现在时间线和回复里', async () => {
    const h = harness();
    const driver = createAcpDriver(fakeDef({ FAKE_ACP_LOAD_ONLY: '1' }));
    const first = await driver.run(h.opts({ prompt: 'one' }));
    h.events.length = 0;
    const second = await driver.run(h.opts({ prompt: 'two', resumeSessionId: first.sessionId }));
    expect(second.text).toBe('收到第 2 条：two');
    expect(second.fullText).not.toContain('REPLAY');
    expect(h.events.some((e) => e.type === 'text' && e.text.includes('REPLAY'))).toBe(false);
    expect(h.log().some((l) => l.method === 'session/load')).toBe(true);
  });

  it('不支持续接会话的 agent 不返回会话编号；续接不存在的会话时报错且不带会话编号', async () => {
    const h = harness();
    const noLoad = await createAcpDriver(fakeDef({ FAKE_ACP_NO_LOAD: '1' })).run(h.opts({}));
    expect(noLoad.ok).toBe(true);
    expect(noLoad.sessionId).toBeUndefined();
    const missing = await createAcpDriver(fakeDef()).run(h.opts({ resumeSessionId: 'nope' }));
    expect(missing.ok).toBe(false);
    expect(missing.sessionId).toBeUndefined();
  });

  it('各种失败', async () => {
    const h = harness();
    const auth = await createAcpDriver(fakeDef({ FAKE_ACP_AUTH: 'required' })).run(h.opts({}));
    expect(auth.ok).toBe(false);
    expect(auth.error).toContain('还没有登录');
    const proto = await createAcpDriver(fakeDef({ FAKE_ACP_PROTOCOL: '2' })).run(h.opts({}));
    expect(proto.error).toContain('协议版本不兼容');
    const crash = await createAcpDriver(fakeDef()).run(h.opts({ prompt: 'CRASH' }));
    expect(crash.ok).toBe(false);
    expect(crash.error).toContain('进程已退出');
    expect(crash.error).toContain('crashed on purpose');
    const refuse = await createAcpDriver(fakeDef()).run(h.opts({ prompt: 'REFUSE' }));
    expect(refuse.error).toContain('拒绝了这次请求');
    const missing = await createAcpDriver({ ...fakeDef(), command: 'definitely-not-a-command-xyz' }).run(h.opts({}));
    expect(missing.error).toContain('找不到命令');
    const junk = await createAcpDriver(fakeDef({ FAKE_ACP_JUNK: '1' })).run(h.opts({}));
    expect(junk.ok).toBe(true);
  });

  it('取消时通知 agent 并结束', async () => {
    const h = harness();
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 600);
    const r = await createAcpDriver(fakeDef()).run(h.opts({ prompt: 'SLOW', signal: ac.signal }));
    expect(r.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(h.log().some((l) => l.method === 'session/cancel')).toBe(true);
  });

  it('超时', async () => {
    const h = harness();
    const r = await createAcpDriver(fakeDef()).run(h.opts({ prompt: 'SLOW', timeoutMs: 800 }));
    expect(r.ok).toBe(false);
    expect(r.cancelled).toBeFalsy();
    expect(r.error).toContain('执行超时');
  });
});

describe('ACP agent 检测', () => {
  const env = { ...process.env, FAKE_ACP_STATE: tempDir('ac-acp-state-') };

  it('已登录', async () => {
    const s = await createAcpDriver(fakeDef()).detect(env, {});
    expect(s).toMatchObject({ id: 'x-fake', installed: true, loggedIn: true, version: '9.9.9', title: 'Fake Agent' });
    expect(s.authMethods?.[0].command).toContain('--login');
    expect(s.authMethods?.[0].command?.startsWith('FAKE_LOGIN=1 ')).toBe(true);
  });

  it('未登录', async () => {
    const s = await createAcpDriver(fakeDef({ FAKE_ACP_AUTH: 'required' })).detect(env, {});
    expect(s).toMatchObject({ installed: true, loggedIn: false });
  });

  it('找不到命令、启动失败', async () => {
    const missing = await createAcpDriver({ ...fakeDef(), command: 'definitely-not-a-command-xyz' }).detect(env, {});
    expect(missing).toMatchObject({ installed: false });
    expect(missing.detail).toContain('找不到命令');
    const broken = await createAcpDriver({ ...fakeDef(), args: ['-e', 'process.exit(1)'] }).detect(env, {});
    expect(broken).toMatchObject({ installed: false, broken: true });
    expect(broken.detail).toContain('启动失败');
  });
});
