// 「CLI」一栏：终端（用假的 Claude Code 在真的伪终端里跑）、屏幕和会话在重启后还在、会话窗口、历史会话的读取。
// 全部用临时目录：假 CLI 的会话文件写在临时的 CLAUDE_CONFIG_DIR 里，历史会话从临时的用户目录读，不碰真实的会话。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DRIVERS } from '../src/core/agents';
import { mockDriver } from '../src/core/agents/mock';
import { plainText, sessionFromOutput, terminalArgs } from '../src/core/cli/commands';
import {
  claudeSlug,
  cleanClaudeUserText,
  findNewCodexSession,
  parseClaudeRecords,
  parseCodexRecords,
  parseGeminiRecords,
  parseJsonLines,
  summarizeClaude,
  summarizeCodex,
} from '../src/core/cli/history';
import { messagesFromEvents } from '../src/core/cli/manager';
import { resetAgentEnvCache } from '../src/core/env';
import { AppService } from '../src/core/service';
import type { CliMessage, CliWindow } from '../src/shared/cli';
import type { PushMessage } from '../src/shared/types';
import { tempDir } from './helpers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FIXTURE = join(__dirname, 'fixtures', 'fake-claude.mjs');

const home = tempDir('ac-cli-home-');
const savedEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };

beforeAll(() => {
  // 假 CLI 和读会话的代码都用这个临时目录
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  delete process.env.CODEX_HOME;
  resetAgentEnvCache();
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAgentEnvCache();
});

/** 包一层 shell 脚本：用当前的 node 运行假的 Claude Code（临时目录支持可执行权限） */
function fakeClaude(): string {
  const dir = tempDir('ac-fake-bin-');
  if (process.platform === 'win32') {
    const shim = join(dir, 'claude.cmd');
    writeFileSync(shim, `@echo off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${FIXTURE}" %*\r\n`);
    return shim;
  }
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function makeService(dataDir: string, bin: string): AppService {
  const file = join(dataDir, 'settings.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ nativeAgents: ['claude'], agents: { claude: { path: bin } }, showMockAgent: true }));
  return new AppService({ dataDir, flushMs: 5, cliHome: home, drivers: { ...DRIVERS, mock: mockDriver } });
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等太久了：${what}`);
}

/** 收集推送；term(id) 是终端输出的文字（去掉了颜色） */
function collect(svc: AppService) {
  const pushes: PushMessage[] = [];
  svc.on('push', (m: PushMessage) => pushes.push(m));
  return {
    pushes,
    term: (id: string) =>
      plainText(
        pushes
          .filter((m): m is Extract<PushMessage, { kind: 'cliData' }> => m.kind === 'cliData' && m.id === id)
          .map((m) => m.data)
          .join(''),
      ),
  };
}

const win = async (svc: AppService, id: string): Promise<CliWindow> => (await svc.listCliWindows()).find((w) => w.id === id)!;
const texts = (msgs: CliMessage[]) => msgs.flatMap((m) => m.parts.filter((p) => p.kind === 'text').map((p) => `${m.role}:${(p as { text: string }).text}`));

describe('CLI 窗口：终端', () => {
  it('开新会话、输入、调整大小；退出时存下屏幕；重新打开程序后还能看到，并接着同一个会话', async () => {
    const bin = fakeClaude();
    const dataDir = tempDir('ac-cli-data-');
    const project = tempDir('ac-cli-proj-');
    const svc = makeService(dataDir, bin);
    const { term } = collect(svc);

    const w = await svc.createCliWindow({ agent: 'claude', cwd: project, view: 'terminal' });
    expect(w).toMatchObject({ agent: 'claude', view: 'terminal', term: 'none', hasScreen: false, busy: false });
    const att = await svc.cliStart(w.id, 90, 25);
    expect(att.running).toBe(true);
    expect(att.gen).toBe(1);
    await waitFor(() => term(w.id).includes('Fake Claude Code'), '假 CLI 的欢迎语');
    const started = await win(svc, w.id);
    expect(started.term).toBe('running');
    expect(started.sessionId).toMatch(UUID);
    expect(started.sessionFrom).toBe('preset');
    // 欢迎语和编号可能分两批推送，等待完整编号到达。
    await waitFor(() => term(w.id).includes(`session ${started.sessionId}`), '传给 CLI 的会话编号');
    expect(term(w.id)).toContain(`session ${started.sessionId}`);

    await svc.cliInput(w.id, 'hello\r');
    await waitFor(() => term(w.id).includes('收到：hello'), '回答');
    await svc.cliInput(w.id, '/size\r');
    await waitFor(() => term(w.id).includes('size 90x25'), '终端大小');
    await svc.cliResize(w.id, 120, 30);
    // CLI 收到窗口大小变化的信号和收到输入的先后不一定：没变过来就再问一次
    for (let i = 0; i < 20 && !term(w.id).includes('size 120x30'); i++) {
      await svc.cliInput(w.id, '/size\r');
      await waitFor(() => term(w.id).split('size ').length > 2 + i, '再问一次大小').catch(() => undefined);
    }
    expect(term(w.id)).toContain('size 120x30');

    // 中途打开：拿到现在的屏幕
    const live = await svc.cliAttach(w.id);
    expect(live.running).toBe(true);
    expect(live.seq).toBeGreaterThan(0);
    expect(plainText(live.screen)).toContain('收到：hello');

    // 终端在运行时，会话窗口不能发消息（同一个会话不能两边同时写）
    await expect(svc.cliSend(w.id, '另一句')).rejects.toThrow('终端里的');

    await svc.cliInput(w.id, '/exit\r');
    await waitFor(async () => (await win(svc, w.id)).term === 'exited', '退出');
    const exited = await win(svc, w.id);
    expect(exited.exitCode).toBe(0);
    expect(exited.hasScreen).toBe(true);
    const saved = await svc.cliAttach(w.id);
    expect(saved.running).toBe(false);
    expect(plainText(saved.screen)).toContain('收到：hello');
    expect(existsSync(join(dataDir, 'cli', w.id, 'screen.txt'))).toBe(true);

    // 会话记录从 CLI 自己的会话文件读
    const t = await svc.getCliTranscript(w.id);
    expect(t.source).toBe('cli');
    expect(t.file).toContain(join(home, '.claude', 'projects', claudeSlug(project)));
    expect(texts(t.messages)).toEqual(['user:hello', 'assistant:收到：hello']);
    // 没改过标题的窗口用会话里的第一句话做标题；列表里显示的最近一句是会话文件里最后一条
    await waitFor(async () => (await win(svc, w.id)).title === 'hello', '标题');
    await waitFor(async () => (await win(svc, w.id)).preview === '收到：hello', '最近一句');
    await svc.shutdown();

    // 重新打开程序
    const svc2 = makeService(dataDir, bin);
    const c2 = collect(svc2);
    const [w2] = await svc2.listCliWindows();
    expect(w2).toMatchObject({ id: w.id, term: 'exited', hasScreen: true, sessionId: started.sessionId, title: 'hello' });
    expect(plainText((await svc2.cliAttach(w.id)).screen)).toContain('收到：hello');
    const again = await svc2.cliStart(w.id, 90, 25);
    expect(again.running).toBe(true);
    // 接着同一个会话：假 CLI 先把之前的对话打印出来
    await waitFor(() => c2.term(w.id).includes('> hello'), '接着上次的会话');
    expect(c2.term(w.id)).toContain(`session ${started.sessionId}`);
    await svc2.cliStop(w.id);
    await waitFor(async () => (await win(svc2, w.id)).term === 'exited', '结束终端');

    // 切到会话窗口，接着同一个会话发消息（用 claude -p --resume）
    await svc2.updateCliWindow(w.id, { view: 'chat' });
    await svc2.cliSend(w.id, '第二句');
    await waitFor(async () => !(await win(svc2, w.id)).busy, '会话窗口回答完');
    const t2 = await svc2.getCliTranscript(w.id);
    expect(t2.source).toBe('cli');
    expect(texts(t2.messages)).toEqual(['user:hello', 'assistant:收到：hello', 'user:第二句', 'assistant:收到：第二句']);
    const w3 = await win(svc2, w.id);
    expect(w3.sessionId).toBe(started.sessionId);
    expect(w3.preview).toBe('收到：第二句');
    // 会话窗口的事件推给了界面
    const ends = c2.pushes.flatMap((m) => (m.kind === 'cliEvents' && m.id === w.id ? m.events : [])).filter((e) => e.type === 'turn.end');
    expect(ends).toHaveLength(1);
    await svc2.shutdown();
  });

  it('开了没说话就关掉：下次用同一个编号重新开（CLI 还没建会话文件）；删窗口时结束终端、删掉记录', async () => {
    const bin = fakeClaude();
    const dataDir = tempDir('ac-cli-data-');
    const svc = makeService(dataDir, bin);
    const { term, pushes } = collect(svc);
    const w = await svc.createCliWindow({ agent: 'claude', cwd: tempDir('ac-cli-proj-'), view: 'terminal', title: '我的窗口' });
    expect(w.title).toBe('我的窗口');
    await svc.cliStart(w.id, 80, 24);
    await waitFor(() => term(w.id).includes('Fake Claude Code'), '欢迎语');
    const sid = (await win(svc, w.id)).sessionId;
    await svc.cliStop(w.id);
    await waitFor(async () => (await win(svc, w.id)).term === 'exited', '结束');
    const att = await svc.cliStart(w.id, 80, 24);
    expect(att.gen).toBe(2);
    await waitFor(() => term(w.id).split('Fake Claude Code').length === 3, '第二次启动');
    expect((await win(svc, w.id)).sessionId).toBe(sid);
    expect(term(w.id)).not.toContain('No conversation found');
    // 第二次启动的输出带着新的 gen
    expect(pushes.some((m) => m.kind === 'cliData' && m.id === w.id && m.gen === 2)).toBe(true);

    await svc.deleteCliWindow(w.id);
    expect(await svc.listCliWindows()).toEqual([]);
    expect(existsSync(join(dataDir, 'cli', w.id))).toBe(false);
    expect(pushes.some((m) => m.kind === 'cliWindowDeleted' && m.id === w.id)).toBe(true);
    await svc.shutdown();
  });

  it('只有三家原生适配的 CLI 能开终端；agent 没添加时说清楚', async () => {
    const svc = makeService(tempDir('ac-cli-data-'), fakeClaude());
    const cwd = tempDir('ac-cli-proj-');
    await expect(svc.createCliWindow({ agent: 'mock', cwd, view: 'terminal' })).rejects.toThrow('会话窗口');
    await expect(svc.createCliWindow({ agent: 'codex', cwd, view: 'chat' })).rejects.toThrow('还没有添加');
    await expect(svc.createCliWindow({ agent: 'claude', cwd: '/definitely/not/here', view: 'terminal' })).rejects.toThrow('不存在');
    const m = await svc.createCliWindow({ agent: 'mock', cwd, view: 'chat' });
    await expect(svc.updateCliWindow(m.id, { view: 'terminal' })).rejects.toThrow('终端');
    await expect(svc.cliStart(m.id, 80, 24)).rejects.toThrow('终端');
  });
});

describe('CLI 窗口：会话窗口', () => {
  it('演示 agent：发消息、流式事件、记录从 AgentCollab 自己的事件里整理；改权限和标题', async () => {
    const dataDir = tempDir('ac-cli-data-');
    const svc = makeService(dataDir, fakeClaude());
    const { pushes } = collect(svc);
    const w = await svc.createCliWindow({ agent: 'mock', cwd: tempDir('ac-cli-proj-'), view: 'chat', permission: 'read' });
    expect(w.permission).toBe('read');
    await svc.cliSend(w.id, '简单介绍一下这个项目');
    await expect(svc.cliSend(w.id, '再来')).rejects.toThrow('上一条消息还在处理');
    await waitFor(async () => !(await win(svc, w.id)).busy, '回答完');
    const t = await svc.getCliTranscript(w.id);
    expect(t.source).toBe('app');
    expect(t.messages[0]).toMatchObject({ role: 'user', parts: [{ kind: 'text', text: '简单介绍一下这个项目' }] });
    expect(t.messages[1].role).toBe('assistant');
    expect(t.messages[1].parts.some((p) => p.kind === 'text')).toBe(true);
    const done = await win(svc, w.id);
    expect(done.title).toBe('简单介绍一下这个项目');
    expect(done.sessionId).toBeTruthy();
    // 事件编号接着往上加（重启后也是）
    const seqs = pushes.flatMap((m) => (m.kind === 'cliEvents' ? m.events.map((e) => e.seq) : []));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // 记录里写着算到了第几个事件（界面只接着用编号更大的实时事件）；处理完了就没有 live
    expect(t.seq).toBe(Math.max(...seqs));
    expect(t.live).toBeUndefined();
    await svc.shutdown();

    const svc2 = makeService(dataDir, fakeClaude());
    const c2 = collect(svc2);
    await svc2.updateCliWindow(w.id, { permission: 'full', title: '改个名' });
    await svc2.cliSend(w.id, '第二个问题');
    await waitFor(async () => !(await win(svc2, w.id)).busy, '第二次回答完');
    const next = c2.pushes.flatMap((m) => (m.kind === 'cliEvents' ? m.events.map((e) => e.seq) : []));
    expect(Math.min(...next)).toBeGreaterThan(Math.max(...seqs));
    const w2 = await win(svc2, w.id);
    expect(w2).toMatchObject({ permission: 'full', title: '改个名', titled: true });
    const start = c2.pushes.flatMap((m) => (m.kind === 'cliEvents' ? m.events : [])).find((e) => e.type === 'turn.start');
    expect(start).toMatchObject({ permission: 'full', prompt: '第二个问题' });
    expect((await svc2.getCliTranscript(w.id)).messages.filter((m) => m.role === 'user')).toHaveLength(2);
    // 标题清空就回到默认的
    expect((await svc2.updateCliWindow(w.id, { title: '' })).titled).toBeUndefined();
    await svc2.shutdown();
  });

  it('停止正在处理的消息', async () => {
    const svc = makeService(tempDir('ac-cli-data-'), fakeClaude());
    const w = await svc.createCliWindow({ agent: 'mock', cwd: tempDir('ac-cli-proj-'), view: 'chat' });
    await svc.cliSend(w.id, '复杂的任务：写一个完整的模块');
    await svc.cliCancel(w.id);
    await waitFor(async () => !(await win(svc, w.id)).busy, '停下来');
    const t = await svc.getCliTranscript(w.id);
    expect(t.messages.at(-1)!.parts.some((p) => p.kind === 'log' && p.text === '已停止')).toBe(true);
  });
});

// ---------------- 历史会话 ----------------

const ts = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();

function claudeLines(sessionId: string, cwd: string, entry = 'cli'): string {
  const base = { sessionId, cwd, entrypoint: entry, isSidechain: false, version: '2.0.0' };
  return [
    { type: 'user', ...base, timestamp: ts(0), isMeta: true, message: { role: 'user', content: 'Caveat: 系统说明' } },
    { type: 'user', ...base, timestamp: ts(1), message: { role: 'user', content: '<command-name>/model</command-name>\n<command-args>opus</command-args>' } },
    { type: 'user', ...base, timestamp: ts(1), message: { role: 'user', content: '<local-command-stdout>Set model</local-command-stdout>' } },
    { type: 'user', ...base, timestamp: ts(2), message: { role: 'user', content: '帮我看看 README' } },
    { type: 'assistant', ...base, timestamp: ts(3), message: { id: 'm1', model: 'claude-x', content: [{ type: 'thinking', thinking: '先读文件' }] } },
    { type: 'assistant', ...base, timestamp: ts(3), message: { id: 'm1', model: 'claude-x', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/p/README.md' } }] } },
    { type: 'user', ...base, timestamp: ts(4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '# demo' }] }] } },
    { type: 'assistant', ...base, isSidechain: true, timestamp: ts(4), message: { id: 's1', content: [{ type: 'text', text: '子代理的话' }] } },
    { type: 'assistant', ...base, timestamp: ts(5), message: { id: 'm2', model: 'claude-x', content: [{ type: 'text', text: 'README 只有一个标题' }] } },
    { type: 'user', ...base, timestamp: ts(6), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'system', subtype: 'compact_boundary', ...base, timestamp: ts(7) },
    { type: 'custom-title', customTitle: '看 README', sessionId },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n');
}

const CODEX_ID = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
function codexLines(cwd: string, originator = 'codex_cli_rs', id = CODEX_ID): string {
  const r = (type: string, payload: unknown, s: number) => JSON.stringify({ timestamp: ts(s), type, payload });
  return [
    r('session_meta', { id, timestamp: ts(0), cwd, originator, cli_version: '0.172.0' }, 0),
    r('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] }, 1),
    r('turn_context', { cwd, model: 'gpt-5-codex' }, 1),
    r('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '列出文件' }] }, 2),
    r('event_msg', { type: 'user_message', message: '列出文件' }, 2),
    r('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: '想一想' }] }, 3),
    r('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', "'ls'"] }), call_id: 'c1' }, 4),
    r('response_item', { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'a.txt\nb.txt', metadata: { exit_code: 0 } }) }, 5),
    r('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** End Patch', call_id: 'c2' }, 6),
    r('response_item', { type: 'custom_tool_call_output', call_id: 'c2', output: 'Success' }, 7),
    r('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '有两个文件' }] }, 8),
    r('event_msg', { type: 'agent_message', message: '有两个文件' }, 8),
  ].join('\n');
}

const GEMINI_ID = '3f2a1b2c-1111-4222-8333-444455556666';
function geminiLines(): string {
  return [
    { sessionId: GEMINI_ID, projectHash: 'h', startTime: ts(0), lastUpdated: ts(0), kind: 'main' },
    { id: 'u1', timestamp: ts(1), type: 'user', content: [{ text: '你好 gemini' }] },
    { $set: { lastUpdated: ts(1) } },
    { id: 'g1', timestamp: ts(2), type: 'gemini', content: '', thoughts: [{ subject: '计划', description: '看看文件' }], model: 'gemini-2.5-pro' },
    {
      id: 'g1',
      timestamp: ts(2),
      type: 'gemini',
      content: '这里有个文件',
      thoughts: [{ subject: '计划', description: '看看文件' }],
      toolCalls: [{ id: 't1', name: 'read_file', args: { file_path: 'a.txt' }, status: 'success', resultDisplay: '内容' }],
      model: 'gemini-2.5-pro',
    },
    { id: 'e1', timestamp: ts(3), type: 'error', content: '配额用完了' },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n');
}

const lines = (text: string) => parseJsonLines(text.split('\n'));

describe('历史会话：读三家 CLI 的会话文件', () => {
  it('Claude Code：跳过系统内容和子代理，斜杠命令显示成命令，工具调用配上结果；标题用你起的名字', () => {
    const recs = lines(claudeLines('11111111-2222-4333-8444-555566667777', '/p'));
    const { messages } = parseClaudeRecords(recs);
    expect(messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
    expect(messages[0].parts).toEqual([{ kind: 'text', text: '/model opus' }]);
    expect(messages[1].parts).toEqual([{ kind: 'text', text: '帮我看看 README' }]);
    const a = messages[2];
    expect(a.model).toBe('claude-x');
    expect(a.parts.map((p) => p.kind)).toEqual(['reasoning', 'tool', 'text', 'log', 'log']);
    expect(a.parts[1]).toMatchObject({ kind: 'tool', toolKind: 'read', status: 'done', output: '# demo' });
    expect(JSON.stringify(messages)).not.toContain('子代理');
    const s = summarizeClaude(recs, recs);
    expect(s).toMatchObject({ sessionId: '11111111-2222-4333-8444-555566667777', cwd: '/p', title: '看 README', model: 'claude-x', interactive: true, entry: 'cli' });
    const sdk = summarizeClaude(lines(claudeLines('x', '/p', 'sdk-cli')).filter((o) => o.type !== 'custom-title'), []);
    expect(sdk).toMatchObject({ title: '帮我看看 README', interactive: false, entry: 'sdk' });
    expect(cleanClaudeUserText('<bash-input>ls</bash-input>')).toBe('! ls');
    expect(cleanClaudeUserText('前面<system-reminder>提醒</system-reminder>后面')).toBe('前面后面');
  });

  it('Codex CLI：新格式的会话（环境说明不算你说的话；event_msg 不重复）；旧格式也能读', () => {
    const recs = lines(codexLines('/w'));
    const { messages } = parseCodexRecords(recs);
    expect(texts(messages)).toEqual(['user:列出文件', 'assistant:有两个文件']);
    const tools = messages[1].parts.filter((p) => p.kind === 'tool');
    expect(tools).toMatchObject([
      { toolKind: 'shell', title: '$ ls', status: 'done', output: 'a.txt\nb.txt' },
      { toolKind: 'edit', title: '修改 a.txt', status: 'done' },
    ]);
    expect(messages[1].parts[0]).toEqual({ kind: 'reasoning', text: '想一想' });
    expect(messages[1].model).toBe('gpt-5-codex');
    expect(summarizeCodex(recs, recs, `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`)).toMatchObject({
      sessionId: CODEX_ID,
      cwd: '/w',
      title: '列出文件',
      model: 'gpt-5-codex',
      interactive: true,
      entry: 'cli',
    });
    expect(summarizeCodex(lines(codexLines('/w', 'codex_exec')), [], '')).toMatchObject({ interactive: false, entry: 'sdk' });
    // 旧格式：第一行是会话信息，之后直接是条目
    const legacy = lines(
      [
        { id: CODEX_ID, timestamp: ts(0), instructions: null },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧的问题' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '旧的回答' }] },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n'),
    );
    expect(texts(parseCodexRecords(legacy).messages)).toEqual(['user:旧的问题', 'assistant:旧的回答']);
    expect(summarizeCodex(legacy, [], 'x.jsonl')).toMatchObject({ sessionId: CODEX_ID, title: '旧的问题' });
  });

  it('Gemini CLI：同一条消息更新了就用最新的；思考、工具调用、错误都显示；旧版的 JSON 也能读', () => {
    const { messages } = parseGeminiRecords(lines(geminiLines()));
    expect(texts(messages)).toEqual(['user:你好 gemini', 'assistant:这里有个文件']);
    expect(messages[1].parts.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'log']);
    expect(messages[1].parts[2]).toMatchObject({ toolKind: 'read', status: 'done', output: '内容' });
    expect(messages[1].model).toBe('gemini-2.5-pro');
    const old = parseGeminiRecords([{ sessionId: GEMINI_ID, messages: [{ id: 'a', type: 'user', content: '旧版' }, { id: 'b', type: 'gemini', content: '好的' }] }]);
    expect(texts(old.messages)).toEqual(['user:旧版', 'assistant:好的']);
  });

  it('列出三家的会话（按文件夹、文字过滤，默认不列非交互的）；从历史会话开窗口接着聊', async () => {
    const h = tempDir('ac-cli-hist-');
    const project = tempDir('ac-cli-proj-');
    const other = tempDir('ac-cli-proj-');
    const write = (p: string, text: string) => {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text);
    };
    const cid = '11111111-2222-4333-8444-555566667777';
    write(join(h, '.claude', 'projects', claudeSlug(project), `${cid}.jsonl`), claudeLines(cid, project));
    write(join(h, '.claude', 'projects', claudeSlug(other), '22222222-2222-4333-8444-555566667777.jsonl'), claudeLines('22222222-2222-4333-8444-555566667777', other, 'sdk-cli'));
    write(join(h, '.codex', 'sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`), codexLines(project));
    write(join(h, '.gemini', 'tmp', 'proj', 'chats', `session-2026-12-01T09-00-${GEMINI_ID.slice(0, 8)}.jsonl`), geminiLines());
    write(join(h, '.gemini', 'tmp', 'proj', '.project_root'), project);

    const dataDir = tempDir('ac-cli-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: ['claude', 'codex', 'gemini'] }));
    // 这个测试的 CLAUDE_CONFIG_DIR 指向别处：只看 cliHome 里的
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    resetAgentEnvCache();
    try {
      const svc = new AppService({ dataDir, flushMs: 5, cliHome: h, drivers: { ...DRIVERS, mock: mockDriver } });
      const all = await svc.listCliHistory();
      expect(all.items.map((i) => `${i.agent}:${i.title}`).sort()).toEqual(['claude:看 README', 'codex:列出文件', 'gemini:你好 gemini']);
      expect(all.hidden).toBe(1);
      expect(all.items.find((i) => i.agent === 'gemini')!.cwd).toBe(project);
      expect((await svc.listCliHistory({ all: true })).items).toHaveLength(4);
      expect((await svc.listCliHistory({ agent: 'codex' })).items.map((i) => i.sessionId)).toEqual([CODEX_ID]);
      expect((await svc.listCliHistory({ cwd: other, all: true })).items.map((i) => i.agent)).toEqual(['claude']);
      expect((await svc.listCliHistory({ text: 'readme' })).items.map((i) => i.agent)).toEqual(['claude']);

      const preview = await svc.getCliHistorySession('codex', CODEX_ID);
      expect(texts(preview.messages)).toEqual(['user:列出文件', 'assistant:有两个文件']);
      expect((await svc.getCliHistorySession('gemini', GEMINI_ID)).messages).toHaveLength(2);
      expect((await svc.getCliHistorySession('claude', '99999999-2222-4333-8444-555566667777')).source).toBe('none');
      await expect(svc.getCliHistorySession('claude', '--evil')).rejects.toThrow('会话编号不对');

      // 从历史会话开窗口：记住会话编号；同一个会话再开一次就是同一个窗口
      const w = await svc.createCliWindow({ agent: 'codex', cwd: project, view: 'chat', sessionId: CODEX_ID, title: '列出文件' });
      expect(w).toMatchObject({ sessionId: CODEX_ID, sessionFrom: 'history', view: 'chat' });
      // 没给标题的：标题换成会话里的
      const g = await svc.createCliWindow({ agent: 'gemini', cwd: project, view: 'terminal', sessionId: GEMINI_ID });
      expect(g.titled).toBeUndefined();
      await waitFor(async () => (await win(svc, g.id)).title === '你好 gemini', '标题换成会话里的');
      expect((await svc.createCliWindow({ agent: 'codex', cwd: project, view: 'terminal', sessionId: CODEX_ID })).id).toBe(w.id);
      expect((await svc.listCliHistory({ agent: 'codex' })).items[0].windowId).toBe(w.id);
      const t = await svc.getCliTranscript(w.id);
      expect(t.source).toBe('cli');
      expect(texts(t.messages)).toEqual(['user:列出文件', 'assistant:有两个文件']);
      await expect(svc.createCliWindow({ agent: 'claude', cwd: project, view: 'chat', sessionId: 'a b' })).rejects.toThrow('会话编号不对');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      resetAgentEnvCache();
    }
  });

  it('找刚在终端里开的 Codex 会话：同一个文件夹、开终端之后建的、没被别的窗口占用的', async () => {
    const h = tempDir('ac-cli-hist-');
    const cwd = tempDir('ac-cli-proj-');
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dir = join(h, '.codex', 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    mkdirSync(dir, { recursive: true });
    const since = Date.now() - 1000;
    const id2 = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002';
    writeFileSync(join(dir, `rollout-x-${CODEX_ID}.jsonl`), codexLines(cwd));
    writeFileSync(join(dir, `rollout-y-${id2}.jsonl`), codexLines('/elsewhere', 'codex_cli_rs', id2));
    const env = { home: h, env: {} };
    expect(await findNewCodexSession(env, cwd, since, new Set())).toBe(CODEX_ID);
    expect(await findNewCodexSession(env, cwd, since, new Set([CODEX_ID]))).toBeUndefined();
    expect(await findNewCodexSession(env, cwd, Date.now() + 60_000, new Set())).toBeUndefined();
  });
});

describe('CLI 窗口：小工具', () => {
  it('三家开新会话、接着会话的参数', () => {
    expect(terminalArgs('claude', { newId: 'abc', model: 'opus' }).args).toEqual(['--session-id', 'abc', '--model', 'opus']);
    expect(terminalArgs('claude', { resume: 'abc' }).args).toEqual(['--resume', 'abc']);
    expect(terminalArgs('gemini', { newId: 'abc' }).args).toEqual(['--session-id', 'abc']);
    expect(terminalArgs('gemini', { resume: 'abc', model: 'pro' }).args).toEqual(['--resume', 'abc', '--model', 'pro']);
    expect(terminalArgs('codex', {}).args).toEqual([]);
    expect(terminalArgs('codex', { resume: 'abc', model: 'o3' }).args).toEqual(['resume', '-m', 'o3', 'abc']);
    const last = terminalArgs('codex', { resumeLast: true });
    expect(last.args).toEqual(['resume', '--last']);
    expect(last.note).toContain('最近');
  });

  it('从退出时的提示里找会话编号（去掉颜色）', () => {
    const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
    expect(sessionFromOutput('codex', `To continue this session, run \x1b[1mcodex resume ${id}\x1b[0m`)).toBe(id);
    expect(sessionFromOutput('claude', `Resume this session with:\r\nclaude --resume ${id}\r\n`)).toBe(id);
    expect(sessionFromOutput('codex', 'nothing here')).toBeUndefined();
  });

  it('会话窗口的事件整理成消息（读不到 CLI 会话文件时用）', () => {
    const base = { seq: 1, ts: 1 };
    const msgs = messagesFromEvents([
      { ...base, type: 'turn.start', turnId: 't', pid: 'cli', agent: 'mock', title: 'x', prompt: '问题', cwd: '/', permission: 'read' },
      { ...base, type: 'turn.event', turnId: 't', pid: 'cli', event: { type: 'text', text: '回', delta: true } },
      { ...base, type: 'turn.event', turnId: 't', pid: 'cli', event: { type: 'text', text: '答', delta: true } },
      { ...base, type: 'turn.event', turnId: 't', pid: 'cli', event: { type: 'tool', id: 'a', name: 'Read', kind: 'read', title: '读取 a', status: 'running' } },
      { ...base, type: 'turn.end', turnId: 't', pid: 'cli', ok: false, text: '', error: '出错了', durationMs: 1 },
    ]);
    expect(msgs).toEqual([
      { role: 'user', ts: 1, parts: [{ kind: 'text', text: '问题' }] },
      {
        role: 'assistant',
        ts: 1,
        parts: [
          { kind: 'text', text: '回答' },
          { kind: 'tool', id: 'a', name: 'Read', toolKind: 'read', title: '读取 a', status: 'failed' },
          { kind: 'log', level: 'error', text: '出错了' },
        ],
      },
    ]);
  });
});
