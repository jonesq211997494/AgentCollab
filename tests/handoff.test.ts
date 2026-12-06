// 换账号时的精简交接：Claude Code 会话里较早的、能重新拿到的工具输出换成占位说明；
// Codex、Gemini 接不上原来的会话，把之前的对话整理成一段精简记录带到新会话里。
import { describe, expect, it } from 'vitest';
import { terminalArgs } from '../src/core/cli/commands';
import { parseClaudeRecords, parseCodexRecords, parseJsonLines, summarizeCodex } from '../src/core/cli/history';
import { buildHandoff, carryPlaceholder, handoffTuning, isCarryPlaceholder, stripHandoff, trimClaudeSession } from '../src/core/handoff';
import { carryText, formatChars, savedPercent } from '../src/shared/accounts';
import type { CliMessage, CliPart } from '../src/shared/cli';

const big = (label: string, n = 3000) => `${label}\n${'x'.repeat(n)}`;

interface FakeTool {
  name: string;
  out: string;
  sidechain?: boolean;
}

/** 一个 Claude Code 会话（JSONL）：每次工具调用是一条 assistant（tool_use）加一条 user（tool_result），和真的一样 */
function claudeSession(tools: FakeTool[], o: { boundaryBefore?: number } = {}): string {
  const lines: string[] = [];
  let parent: string | null = null;
  let n = 0;
  const push = (rec: Record<string, unknown>) => {
    const uuid = `u${++n}`;
    lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, sessionId: 'S', uuid, timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(), ...rec }));
    parent = uuid;
  };
  push({ type: 'user', message: { role: 'user', content: '帮我看看这个仓库' } });
  tools.forEach((t, i) => {
    if (o.boundaryBefore === i) push({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' });
    const id = `toolu_${i}`;
    const side = t.sidechain ? { isSidechain: true } : {};
    push({ type: 'assistant', ...side, message: { id: `msg_${i}`, role: 'assistant', model: 'm', content: [{ type: 'tool_use', id, name: t.name, input: { file_path: `f${i}.ts` } }] } });
    push({
      type: 'user',
      ...side,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: t.out }] },
      toolUseResult: { type: 'text', file: { filePath: `f${i}.ts`, content: t.out } },
    });
  });
  push({ type: 'assistant', message: { id: 'msg_end', role: 'assistant', model: 'm', content: [{ type: 'text', text: '看完了' }] } });
  return `${lines.join('\n')}\n`;
}

type Rec = Record<string, any>;
const toolResults = (jsonl: string) =>
  parseJsonLines(jsonl.split('\n'))
    .filter((o: Rec) => o.type === 'user' && Array.isArray(o.message?.content))
    .map((o: Rec) => o.message.content[0])
    .filter((b: Rec) => b.type === 'tool_result');

describe('Claude Code：接着原来的会话，较早的工具输出换成占位说明', () => {
  it('只换较早的、能重新拿到的大段输出；最近 10 条、短的、子代理和 MCP 工具的不动；别的行一个字都不改', () => {
    const tools: FakeTool[] = [
      { name: 'Read', out: big('A') }, // 换
      { name: 'Bash', out: big('B') }, // 换
      { name: 'Agent', out: big('C') }, // 子代理的结果：重新拿要再跑一遍，不动
      { name: 'mcp__db__query', out: big('D') }, // MCP 工具：不一定能重新拿到，不动
      { name: 'Read', out: '短的输出' }, // 短的不动
      { name: 'Grep', out: big('E') }, // 换
      ...Array.from({ length: 10 }, (_, i) => ({ name: 'Read', out: big(`R${i}`) })), // 最近 10 条不动
    ];
    const src = claudeSession(tools);
    const r = trimClaudeSession(src);
    expect(r.stats.masked).toBe(3);
    expect(r.stats.after).toBeLessThan(r.stats.before);
    expect(r.stats.before - r.stats.after).toBeGreaterThan(3 * 2900);

    const a = src.split('\n');
    const b = r.text.split('\n');
    expect(b).toHaveLength(a.length);
    expect(b.filter((l, i) => l !== a[i])).toHaveLength(3);
    const results = toolResults(r.text);
    expect(results.map((x: Rec) => isCarryPlaceholder(x.content))).toEqual([true, true, false, false, false, true, ...Array(10).fill(false)]);
    expect(results[0].content).toBe(carryPlaceholder(3002));
    expect(results[0].content).toBe('[换账号时没带过来的较早工具输出（约 3002 字）。需要的话重新读取文件或重新运行命令。]');
    // 改过的行只有工具结果的内容变了（调用编号、给界面显示的 toolUseResult 都在）
    const changed = parseJsonLines([b.find((l, i) => l !== a[i])!])[0] as Rec;
    expect(changed.message.content[0].tool_use_id).toBe('toolu_0');
    expect(changed.toolUseResult.file.content).toBe(big('A'));

    // 再精简一遍：没有新的可省
    expect(trimClaudeSession(r.text).stats.masked).toBe(0);
    expect(trimClaudeSession(r.text).text).toBe(r.text);
  });

  it('最后一次压缩之前的（不会再发给模型）和子代理的记录不动；只算压缩之后的大小', () => {
    const tools: FakeTool[] = [
      ...Array.from({ length: 3 }, (_, i) => ({ name: 'Read', out: big(`old${i}`) })),
      { name: 'Read', out: big('side'), sidechain: true },
      ...Array.from({ length: 12 }, (_, i) => ({ name: 'Read', out: big(`new${i}`) })),
    ];
    const r = trimClaudeSession(claudeSession(tools, { boundaryBefore: 3 }));
    expect(r.stats.masked).toBe(2);
    const results = toolResults(r.text);
    expect(results.map((x: Rec) => isCarryPlaceholder(x.content))).toEqual([false, false, false, false, true, true, ...Array(10).fill(false)]);
    // 压缩之前的三条不算在大小里
    expect(trimClaudeSession(claudeSession(tools)).stats.before - r.stats.before).toBeGreaterThan(3 * 3000);
  });

  it('解析不了的行、没有工具调用的会话原样返回', () => {
    const odd = '{"type":"user","message":{"role":"user","content":"hi"}}\nnot json\n{broken\n';
    expect(trimClaudeSession(odd)).toEqual({ text: odd, stats: { before: 2, after: 2, masked: 0 } });
    const r = trimClaudeSession(`garbage line\n${claudeSession(Array.from({ length: 12 }, (_, i) => ({ name: 'Read', out: big(`R${i}`) })))}`);
    expect(r.stats.masked).toBe(2);
    expect(r.text.startsWith('garbage line\n')).toBe(true);
  });

  it('会话窗口里还看得到原来的输出（从 Claude Code 给界面存的那份读）', () => {
    const r = trimClaudeSession(claudeSession(Array.from({ length: 12 }, (_, i) => ({ name: 'Read', out: big(`R${i}`) }))));
    const { messages } = parseClaudeRecords(parseJsonLines(r.text.split('\n')));
    const outs = messages.flatMap((m) => m.parts).flatMap((p) => (p.kind === 'tool' ? [p.output ?? ''] : []));
    expect(outs).toHaveLength(12);
    expect(outs[0]).toBe(big('R0'));
    expect(outs.some((o) => isCarryPlaceholder(o))).toBe(false);
  });
});

// ---------------- Codex、Gemini：整理成精简记录 ----------------

const tool = (i: number, out?: string, failed = false): CliPart => ({
  kind: 'tool',
  id: `t${i}`,
  name: 'Read',
  toolKind: 'read',
  title: `读取 f${i}.ts`,
  status: failed ? 'failed' : 'done',
  ...(out ? { output: out } : {}),
});

const sample = (): CliMessage[] => [
  { role: 'user', parts: [{ kind: 'text', text: '把登录页改成两栏' }] },
  {
    role: 'assistant',
    parts: [
      { kind: 'reasoning', text: '想一想怎么改' },
      { kind: 'text', text: '好的，先看看代码' },
      ...Array.from({ length: 12 }, (_, i) => tool(i, `OUT-${i}-END`, i === 3)),
      { kind: 'log', level: 'error', text: '调用接口出错' },
    ],
  },
  { role: 'user', parts: [{ kind: 'text', text: '再加个记住我' }] },
  { role: 'assistant', parts: [{ kind: 'text', text: '加好了' }] },
];

describe('接不上原来的会话：把之前的对话整理成精简记录', () => {
  it('你说的话、回复、每一步操作都在；只带最近 10 条工具输出；思考不带', () => {
    const h = buildHandoff(sample(), 'chat')!;
    expect(h.text.startsWith('<agentcollab-handoff>\n\nAgentCollab 说明：换了一个账号接着做')).toBe(true);
    expect(h.text.endsWith('（以上是之前的记录。下面是用户现在的消息。）\n\n</agentcollab-handoff>')).toBe(true);
    expect(h.text).toContain('【用户】\n把登录页改成两栏');
    expect(h.text).toContain('【你】\n好的，先看看代码\n· 读取 f0.ts\n· 读取 f1.ts');
    expect(h.text).toContain('· 读取 f3.ts（失败）');
    expect(h.text).toContain('· 出错：调用接口出错');
    expect(h.text).toContain('【用户】\n再加个记住我');
    expect(h.text).toContain('【你】\n加好了');
    expect(h.text).not.toContain('想一想怎么改');
    for (let i = 0; i < 12; i++) expect(h.text).toContain(`· 读取 f${i}.ts`);
    expect(h.text).not.toContain('OUT-0-END');
    expect(h.text).not.toContain('OUT-1-END');
    for (let i = 2; i < 12; i++) expect(h.text).toContain(`OUT-${i}-END`);
    expect(h.stats).toMatchObject({ masked: 2, after: h.text.length });
    // 界面上显示时去掉，只留你自己说的话
    expect(stripHandoff(`${h.text}\n\n现在的消息`)).toEqual({ text: '现在的消息', had: true });
    expect(stripHandoff('普通的消息')).toEqual({ text: '普通的消息', had: false });
  });

  it('太长时留下第一句和最近的，中间省略；终端里当参数传进去时按字节算', () => {
    const many: CliMessage[] = [{ role: 'user', parts: [{ kind: 'text', text: '第一件事：重构支付模块' }] }];
    for (let i = 0; i < 200; i++) {
      many.push({ role: 'assistant', parts: [{ kind: 'text', text: `第 ${i} 步：${'说明'.repeat(400)}` }] });
      many.push({ role: 'user', parts: [{ kind: 'text', text: `继续 ${i}` }] });
    }
    const h = buildHandoff(many, 'chat')!;
    expect(h.text.length).toBeLessThanOrEqual(handoffTuning.chatChars);
    expect(h.text).toContain('第一件事：重构支付模块');
    expect(h.text).toContain('继续 199');
    expect(h.text).toMatch(/【用户】\n第一件事：重构支付模块\n\n（中间省略了 \d+ 段较早的记录）/);
    const t = buildHandoff(many, 'terminal')!;
    expect(Buffer.byteLength(t.text, 'utf8')).toBeLessThanOrEqual(handoffTuning.terminalBytes);
    expect(t.text).toContain('先用一两句话说说你理解的进度和下一步打算');
    expect(t.text).toContain('继续 199');
    // 最后一段特别长：整体截短，开头的说明和结尾都在
    const huge = buildHandoff([{ role: 'user', parts: [{ kind: 'text', text: '开始' }] }, { role: 'assistant', parts: [{ kind: 'text', text: '长'.repeat(200_000) }] }], 'terminal', true)!;
    expect(Buffer.byteLength(huge.text, 'utf8')).toBeLessThanOrEqual(handoffTuning.terminalBytes);
    expect(huge.text.startsWith('<agentcollab-handoff>')).toBe(true);
    expect(huge.text.endsWith('</agentcollab-handoff>')).toBe(true);
  });

  it('协同运行里只列做过的操作；带完整上下文时工具输出全带上；没有内容就不带', () => {
    const a = buildHandoff(sample(), 'actions')!;
    expect(a.text).toContain('你在原来的会话里已经做过下面这些操作');
    expect(a.text).toContain('· 读取 f0.ts\n');
    expect(a.text).toContain('· 读取 f3.ts（失败）');
    expect(a.text).not.toContain('把登录页改成两栏');
    expect(a.text).not.toContain('OUT-11-END');
    expect(buildHandoff([{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }], 'actions')).toBeUndefined();
    expect(buildHandoff([], 'chat')).toBeUndefined();

    const f = buildHandoff(sample(), 'chat', true)!;
    expect(f.text).toContain('OUT-0-END');
    expect(f.text).toContain('原来会话的完整记录');
    expect(f.stats.masked).toBe(0);
  });

  it('Codex 的会话记录里：带着记录的那条消息只显示你说的话，标题也是', () => {
    const h = buildHandoff(sample(), 'chat')!;
    const line = (type: string, payload: object) => ({ timestamp: '2026-12-03T10:00:00.000Z', type, payload });
    const records = [
      line('session_meta', { id: '0a1b2c3d-1111-4222-8333-444455556666', cwd: '/w', originator: 'codex_exec' }),
      line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${h.text}\n\n现在的消息` }] }),
      line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好的' }] }),
    ];
    const { messages } = parseCodexRecords(records);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: 'user', parts: [{ kind: 'text', text: '现在的消息' }] });
    expect(messages[1]!.parts).toEqual([
      { kind: 'log', level: 'info', text: '换了账号：AgentCollab 把之前对话的精简记录附在了这条消息前面' },
      { kind: 'text', text: '好的' },
    ]);
    expect(summarizeCodex(records, [], 'rollout.jsonl').title).toBe('现在的消息');
  });

  it('终端里开新会话时把记录当第一条消息', () => {
    expect(terminalArgs('codex', { model: 'm', prompt: '记录' }).args).toEqual(['-m', 'm', '记录']);
    expect(terminalArgs('gemini', { newId: 'id', prompt: '记录' }).args).toEqual(['--session-id', 'id', '--prompt-interactive', '记录']);
    expect(terminalArgs('claude', { newId: 'id', model: 'm', prompt: '记录' }).args).toEqual(['--session-id', 'id', '--model', 'm', '记录']);
    expect(terminalArgs('claude', { resume: 'id', prompt: '记录' }).args).toEqual(['--resume', 'id']);
  });
});

describe('说一声省了多少', () => {
  it('字数、百分比', () => {
    expect(formatChars(3456)).toBe('3456');
    expect(formatChars(12_345)).toBe('1.2 万');
    expect(formatChars(100_000)).toBe('10 万');
    expect(formatChars(1_234_567)).toBe('123 万');
    expect(savedPercent(100, 22)).toBe(78);
    expect(savedPercent(0, 0)).toBe(0);
    expect(savedPercent(100, 120)).toBe(0);
    expect(carryText({ before: 96_000, after: 21_000, masked: 23 })).toBe('较早的 23 条工具输出没带过去（会话约 9.6 万字 → 2.1 万字，省了 78%），需要时会重新读取');
    expect(carryText({ before: 8000, after: 3000, masked: 2 })).toBe('较早的 2 条工具输出没带过去（会话约 8000 字 → 3000 字，省了 63%），需要时会重新读取');
  });
});
