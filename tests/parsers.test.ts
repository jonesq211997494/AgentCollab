// 三家 CLI 的流式输出解析（事件格式来自各 CLI 的官方 SDK 类型定义与实际输出）
import { describe, expect, it } from 'vitest';
import { claudeSpec, createClaudeParser } from '../src/core/agents/claude';
import { codexSpec, createCodexParser } from '../src/core/agents/codex';
import { createGeminiParser, geminiSpec } from '../src/core/agents/gemini';
import type { AgentRunOptions, StreamParser } from '../src/core/agents/types';
import type { ProcResult } from '../src/core/process';
import type { AgentEvent } from '../src/shared/types';

const proc = (exitCode: number | null, stderr = ''): ProcResult => ({
  exitCode,
  signal: null,
  stdout: '',
  stderr,
  timedOut: false,
  cancelled: false,
});

function feed(make: (emit: (e: AgentEvent) => void) => StreamParser, lines: unknown[], p = proc(0)) {
  const events: AgentEvent[] = [];
  const parser = make((e) => events.push(e));
  for (const l of lines) parser.line(l as Record<string, unknown>);
  return { events, result: parser.finish(p) };
}

const baseOpts = (o: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  prompt: 'hi',
  cwd: '/tmp/x',
  permission: 'read',
  signal: new AbortController().signal,
  timeoutMs: 1000,
  onEvent: () => undefined,
  settings: {},
  env: {},
  ...o,
});

describe('Claude Code 解析', () => {
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '我先看看' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '代码。' } } },
    {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'text', text: '我先看看代码。' },
          { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/repo/src/a.ts' } },
        ],
      },
    },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file body' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: '结论：没问题。' }] } },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-1',
      result: '结论：没问题。',
      usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 20 },
      total_cost_usd: 0.0123,
    },
  ];

  it('流式文本不重复、工具调用成对、结果与用量', () => {
    const { events, result } = feed(createClaudeParser, lines);
    const texts = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text);
    expect(texts).toEqual(['我先看看', '代码。', '结论：没问题。']);
    const tools = events.filter((e) => e.type === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ id: 'tu1', kind: 'read', status: 'running' });
    expect(tools[1]).toMatchObject({ id: 'tu1', status: 'done', output: 'file body' });
    expect(result).toMatchObject({ ok: true, text: '结论：没问题。', sessionId: 'sess-1' });
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, cachedTokens: 90, costUsd: 0.0123 });
    expect(result.fullText).toContain('我先看看代码。');
  });

  it('错误结果与异常退出', () => {
    const err = feed(createClaudeParser, [{ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' }], proc(1));
    expect(err.result.ok).toBe(false);
    expect(err.result.error).toContain('error_max_turns');
    const crash = feed(createClaudeParser, [], proc(1, 'Invalid API key · Please run /login'));
    expect(crash.result.ok).toBe(false);
    expect(crash.result.error).toContain('Invalid API key');
  });

  it('命令行参数：权限映射与续接会话', () => {
    const read = claudeSpec.buildArgs(baseOpts({ permission: 'read' }), []);
    expect(read).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose']));
    expect(read.join(' ')).toContain('--disallowedTools');
    const edit = claudeSpec.buildArgs(baseOpts({ permission: 'edit', allowCommands: ['npm test'], resumeSessionId: 's9', model: 'opus' }), ['--foo']);
    expect(edit.join(' ')).toContain('acceptEdits');
    expect(edit).toEqual(expect.arrayContaining(['--resume', 's9', '--model', 'opus', '--foo']));
    expect(edit.some((a) => a.includes('Bash(npm test'))).toBe(true);
    expect(claudeSpec.buildArgs(baseOpts({ permission: 'full' }), [])).toContain('--dangerously-skip-permissions');
  });
});

describe('Codex CLI 解析', () => {
  const lines = [
    { type: 'thread.started', thread_id: 'th-1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '思考中' } },
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: "bash -lc 'npm test'", status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: "bash -lc 'npm test'", aggregated_output: 'ok', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'completed' } },
    { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: '已完成修改。' } },
    { type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 10 } },
  ];

  it('命令、文件修改、消息与用量', () => {
    const { events, result } = feed(createCodexParser, lines);
    const tools = events.filter((e) => e.type === 'tool') as Extract<AgentEvent, { type: 'tool' }>[];
    expect(tools.map((t) => [t.id, t.status])).toEqual([
      ['c1', 'running'],
      ['c1', 'done'],
      ['f1', 'done'],
    ]);
    expect(tools[0].title).toBe('$ npm test');
    expect(tools[2].title).toBe('修改 src/a.ts');
    expect(result).toMatchObject({ ok: true, text: '已完成修改。', sessionId: 'th-1' });
    expect(result.usage).toMatchObject({ inputTokens: 500, outputTokens: 50, cachedTokens: 100 });
  });

  it('turn.failed 视为失败', () => {
    const { result } = feed(createCodexParser, [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.failed', error: { message: 'usage limit reached' } }], proc(1));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('usage limit');
  });

  it('命令行参数：沙箱映射与续接会话', () => {
    const args = codexSpec.buildArgs(baseOpts({ permission: 'edit', resumeSessionId: 'th-1' }), []);
    expect(args[0]).toBe('exec');
    expect(args).toEqual(expect.arrayContaining(['--json', '--sandbox', 'workspace-write']));
    expect(args.slice(-3)).toEqual(['resume', 'th-1', '-']);
    expect(codexSpec.buildArgs(baseOpts({ permission: 'read' }), [])).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(codexSpec.buildArgs(baseOpts({ permission: 'full' }), [])).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
  });
});

describe('Gemini CLI 解析', () => {
  const lines = [
    { type: 'init', session_id: 'g-1', model: 'gemini-pro' },
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'message', role: 'assistant', content: '让我读一下文件', delta: true },
    { type: 'tool_use', tool_name: 'read_file', tool_id: 'rf1', parameters: { absolute_path: '/r/a.ts' } },
    { type: 'tool_result', tool_id: 'rf1', status: 'success', output: 'content' },
    { type: 'message', role: 'assistant', content: '最终答案', delta: true },
    { type: 'message', role: 'assistant', content: '：可以。', delta: true },
    { type: 'result', status: 'success', stats: { input_tokens: 30, output_tokens: 7 } },
  ];

  it('按工具调用切分文本，最后一段作为回复', () => {
    const { events, result } = feed(createGeminiParser, lines);
    expect(events.filter((e) => e.type === 'tool')).toHaveLength(2);
    expect(result).toMatchObject({ ok: true, text: '最终答案：可以。', sessionId: 'g-1' });
    expect(result.fullText).toBe('让我读一下文件\n\n最终答案：可以。');
    expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 7 });
  });

  it('未登录时给出提示', () => {
    const { result } = feed(createGeminiParser, [], proc(41, 'Please set an Auth method in your settings.json'));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('未登录');
  });

  it('命令行参数：审批模式映射，提示词走 stdin', () => {
    expect(geminiSpec.buildArgs(baseOpts({ permission: 'read' }), [])).toEqual(expect.arrayContaining(['--approval-mode', 'default']));
    expect(geminiSpec.buildArgs(baseOpts({ permission: 'edit' }), [])).toEqual(expect.arrayContaining(['--approval-mode', 'auto_edit']));
    const full = geminiSpec.buildArgs(baseOpts({ permission: 'full', resumeSessionId: 'g-1' }), []);
    expect(full).toEqual(expect.arrayContaining(['--approval-mode', 'yolo', '--resume', 'g-1', '--output-format', 'stream-json']));
  });
});
