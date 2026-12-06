// 换账号接着做时，把会话精简后带到新账号（精简交接）。
//
// 为什么要精简：提示缓存按组织隔开，新账号用不上旧账号的缓存。接着原来的会话，新账号第一句就要把整段历史
// 从头处理一遍（还要按写缓存算）；Codex、Gemini 接不上原来的会话，只能把之前的记录当成新消息发过去。
// 历史里占大头的是工具输出（读过的文件、命令输出、搜索结果、网页），而这些需要时都能重新拿到。
//
// 做法（参考 Anthropic 的 context editing：清掉较早的工具结果、保留调用；Claude Code 自己在缓存失效后清理旧工具结果；
// JetBrains 的研究：只遮住较早的工具输出、保留推理和操作，效果和让模型写摘要一样好，成本减半。见 docs/设计说明.md §3.10）：
// - 你说的话、agent 的回复和思考、每一次工具调用（调用了什么、参数）原样保留；
// - 最近 10 条工具输出原样保留；更早的、能重新拿到的大段输出换成一句占位说明（写明怎么重新拿到）；
// - 子代理的结果、你回答的问题、待办清单、MCP 工具这些重新拿不到（或者本来就很小）的不动；
// - 不调用模型写摘要：旧账号的额度已经用完了，写摘要还要先把整段历史交给新账号读一遍，研究里摘要的效果也没有更好。
import { charsText } from '../shared/accounts';
import type { CliMessage, CliPart } from '../shared/cli';
import type { CarryStats } from '../shared/types';
import { truncate } from './util';

type Rec = Record<string, unknown>;
type ToolPart = Extract<CliPart, { kind: 'tool' }>;

/** 精简的参数（测试里可以改） */
export const handoffTuning = {
  /** 最近这么多条工具输出原样保留（JetBrains 的研究里留最近 10 条效果最好） */
  keepRecent: 10,
  /** 比这短的工具输出不动（省不了多少，还可能有用） */
  minChars: 1200,
  /** Codex、Gemini 开新会话时带的记录最多这么多字 */
  chatChars: 36_000,
  /** 选了「带完整上下文」时最多这么多字 */
  fullChars: 300_000,
  /** 在终端里开新会话时记录要当命令行参数传进去：Linux 一个参数最多 128 KB，留点余量 */
  terminalBytes: 100_000,
  /** 协同运行里只列做过的操作，最多这么多条 */
  actionsMax: 60,
};

/** 图片、PDF 按这么多字算 */
const IMAGE_CHARS = 2000;

/** 占位说明的开头（界面上认出来，换回原来的输出显示） */
export const CARRY_MARK = '[换账号时没带过来的较早工具输出';

export function carryPlaceholder(size: number): string {
  return `${CARRY_MARK}（约 ${charsText(size)}）。需要的话重新读取文件或重新运行命令。]`;
}

export function isCarryPlaceholder(text: unknown): boolean {
  return typeof text === 'string' && text.startsWith(CARRY_MARK);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// ---------------- Claude Code：接着原来的会话，较早的工具输出换成占位说明 ----------------

/**
 * Claude Code 里结果能重新拿到的工具（和 Claude Code 自己清理旧结果时挑的差不多）。
 * 不在这里的（子代理 Task/Agent、问你的问题、待办、计划、技能、MCP 工具……）一律不动
 */
const CLAUDE_REDOABLE = new Set([
  'Read',
  'Bash',
  'BashOutput',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
  'WebSearch',
  'NotebookRead',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
]);

function blocksOf(r: Rec): Rec[] {
  const c = isRec(r.message) ? r.message.content : undefined;
  return Array.isArray(c) ? c.filter(isRec) : [];
}

/** 一段消息内容有多少字（发给模型的部分） */
export function contentSize(c: unknown): number {
  if (typeof c === 'string') return c.length;
  if (!Array.isArray(c)) return 0;
  let n = 0;
  for (const b of c) {
    if (!isRec(b)) continue;
    switch (b.type) {
      case 'text':
        n += str(b.text).length;
        break;
      case 'thinking':
        n += str(b.thinking).length;
        break;
      case 'redacted_thinking':
        n += Math.round(str(b.data).length / 4);
        break;
      case 'tool_use':
        n += str(b.name).length + JSON.stringify(b.input ?? {}).length;
        break;
      case 'tool_result':
        n += contentSize(b.content);
        break;
      case 'image':
      case 'document':
        n += IMAGE_CHARS;
        break;
      default:
        n += JSON.stringify(b).length;
    }
  }
  return n;
}

/** 会话里接着聊时会发给模型的部分有多少字（最后一次压缩之后的主对话） */
function claudeSize(recs: (Rec | undefined)[], from: number): number {
  let n = 0;
  for (let i = from + 1; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.isSidechain || (r.type !== 'user' && r.type !== 'assistant') || !isRec(r.message)) continue;
    n += contentSize(r.message.content);
  }
  return n;
}

function parseLine(line: string): Rec | undefined {
  const t = line.trim();
  if (!t || t[0] !== '{') return undefined;
  try {
    const o = JSON.parse(t) as unknown;
    return isRec(o) ? o : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 精简一个 Claude Code 会话文件（JSONL）：最后一次压缩之后的主对话里，除了最近 keepRecent 条，
 * 能重新拿到的、比 minChars 长的工具结果换成占位说明。别的行一个字都不改（解析不了的行原样留着）。
 * 记录里给界面显示用的 toolUseResult 不动（不发给模型），会话窗口里还能看到原来的输出。
 */
export function trimClaudeSession(
  jsonl: string,
  o: { keepRecent?: number; minChars?: number } = {},
): { text: string; stats: CarryStats } {
  const keep = Math.max(0, o.keepRecent ?? handoffTuning.keepRecent);
  const min = Math.max(1, o.minChars ?? handoffTuning.minChars);
  const lines = jsonl.split('\n');
  const recs = lines.map(parseLine);
  let boundary = -1;
  const names = new Map<string, string>();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r) continue;
    if (r.type === 'system' && r.subtype === 'compact_boundary') boundary = i;
    if (r.type !== 'assistant' || r.isSidechain) continue;
    for (const b of blocksOf(r)) if (b.type === 'tool_use' && typeof b.id === 'string') names.set(b.id, str(b.name));
  }
  const results: { i: number; b: Rec }[] = [];
  for (let i = boundary + 1; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.type !== 'user' || r.isSidechain) continue;
    for (const b of blocksOf(r)) if (b.type === 'tool_result') results.push({ i, b });
  }
  const before = claudeSize(recs, boundary);
  let masked = 0;
  const touched = new Set<number>();
  for (let k = 0; k < results.length - keep; k++) {
    const { i, b } = results[k]!;
    if (!CLAUDE_REDOABLE.has(names.get(str(b.tool_use_id)) ?? '')) continue;
    const size = contentSize(b.content);
    if (size < min || isCarryPlaceholder(b.content)) continue;
    b.content = carryPlaceholder(size);
    masked++;
    touched.add(i);
  }
  if (!masked) return { text: jsonl, stats: { before, after: before, masked: 0 } };
  for (const i of touched) lines[i] = JSON.stringify(recs[i]);
  return { text: lines.join('\n'), stats: { before, after: claudeSize(recs, boundary), masked } };
}

// ---------------- 接不上原来的会话（Codex、Gemini）：把之前的对话整理成一段记录 ----------------

/** chat：会话窗口发新消息时带上；terminal：终端里开新会话时当第一条消息；actions：协同运行里只列做过的操作 */
export type HandoffStyle = 'chat' | 'terminal' | 'actions';

const OPEN = '<agentcollab-handoff>';
const CLOSE = '</agentcollab-handoff>';
const BLOCK = /<agentcollab-handoff>[\s\S]*?<\/agentcollab-handoff>\s*/g;

const HEAD =
  'AgentCollab 说明：换了一个账号接着做，新账号接不上原来的 CLI 会话，所以开了新会话。下面是原来会话的记录（整理过）：' +
  '用户说的话、你的回复和做过的操作都在；较早的工具输出为了省上下文没带过来，需要的话重新读取文件或重新运行命令。已经做完的事不用重做。';
const HEAD_FULL =
  'AgentCollab 说明：换了一个账号接着做，新账号接不上原来的 CLI 会话，所以开了新会话。下面是原来会话的完整记录（整理过）。已经做完的事不用重做。';
const FOOT_CHAT = '（以上是之前的记录。下面是用户现在的消息。）';
const FOOT_TERMINAL = '（以上是之前的记录。先用一两句话说说你理解的进度和下一步打算，然后等用户的指示。）';

/** 消息里的交接记录去掉（界面上显示你自己说的话）；had：有没有 */
export function stripHandoff(text: string): { text: string; had: boolean } {
  if (!text.includes(OPEN)) return { text, had: false };
  return { text: text.replace(BLOCK, '').trim(), had: true };
}

function partSize(p: CliPart): number {
  if (p.kind === 'tool') return p.title.length + (p.output?.length ?? 0);
  return p.text.length;
}

/** 代码块：输出里有 ``` 的话用更长的围栏 */
function fence(s: string): string {
  const longest = Math.max(2, ...(s.match(/`{3,}/g) ?? []).map((r) => r.length));
  const f = '`'.repeat(longest + 1);
  return `${f}\n${s}\n${f}`;
}

function toolLine(t: ToolPart): string {
  return `· ${t.title}${t.status === 'failed' ? '（失败）' : ''}`;
}

function renderMessage(m: CliMessage, keep: Set<ToolPart>, recent: boolean, full: boolean): string {
  if (m.role === 'user') {
    const t = m.parts
      .filter((p) => p.kind === 'text')
      .map((p) => stripHandoff(p.text).text)
      .filter(Boolean)
      .join('\n\n');
    return t ? `【用户】\n${full ? t : truncate(t, 4000)}` : '';
  }
  const lines: string[] = [];
  for (const p of m.parts) {
    if (p.kind === 'text') lines.push(full ? p.text : truncate(p.text, recent ? 6000 : 1200));
    else if (p.kind === 'tool') {
      lines.push(toolLine(p));
      if (p.output && keep.has(p)) lines.push(fence(full ? p.output : truncate(p.output, 1500)));
    } else if (p.kind === 'log' && p.level !== 'info') lines.push(`· ${p.level === 'error' ? '出错' : '注意'}：${p.text}`);
  }
  return lines.length ? `【你】\n${lines.join('\n')}` : '';
}

/**
 * 把之前的对话整理成一段记录，加在新会话的第一条消息前面（或者协同运行里这一步的说明后面）。
 * full：选了「带完整上下文」，工具输出都带上（每条最多 4000 字，读会话文件时就截过）。
 * 没有可带的内容时返回 undefined
 */
export function buildHandoff(messages: CliMessage[], style: HandoffStyle, full = false): { text: string; stats: CarryStats } | undefined {
  const tools = messages.flatMap((m) => m.parts.filter((p): p is ToolPart => p.kind === 'tool'));
  const withOutput = tools.filter((t) => t.output);
  const before = messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + partSize(p), 0), 0);

  if (style === 'actions') {
    if (!tools.length) return undefined;
    const list = tools.slice(-handoffTuning.actionsMax);
    const more = tools.length - list.length;
    const text = [
      OPEN,
      'AgentCollab 说明：换了一个账号接着做，接不上你原来的会话。你在原来的会话里已经做过下面这些操作（结果没带过来，需要的话重新读取或运行）；已经做完的事不用重做。',
      ...(more ? [`（更早的 ${more} 次操作没列出）`] : []),
      ...list.map(toolLine),
      CLOSE,
    ].join('\n');
    return { text, stats: { before, after: text.length, masked: withOutput.length } };
  }

  if (!messages.some((m) => m.parts.length)) return undefined;
  const keep = new Set(full ? withOutput : withOutput.slice(-handoffTuning.keepRecent));
  const assistants = messages.map((m, i) => (m.role === 'assistant' ? i : -1)).filter((i) => i >= 0);
  const recent = new Set(assistants.slice(-3));
  const blocks = messages.map((m, i) => renderMessage(m, keep, recent.has(i), full));
  if (!blocks.some(Boolean)) return undefined;
  const head = full ? HEAD_FULL : HEAD;
  const foot = style === 'terminal' ? FOOT_TERMINAL : FOOT_CHAT;
  const maxChars = full ? handoffTuning.fullChars : handoffTuning.chatChars;
  const maxBytes = style === 'terminal' ? handoffTuning.terminalBytes : Infinity;
  const compose = (note?: string, at = -1) =>
    [OPEN, head, ...blocks.flatMap((b, i) => (i === at && note ? [b, note] : b ? [b] : [])), foot, CLOSE].join('\n\n');
  const fits = (t: string) => t.length <= maxChars && Buffer.byteLength(t, 'utf8') <= maxBytes;

  let text = compose();
  if (!fits(text)) {
    // 太长：留下第一句（一般是要做的事），从最早的开始往后省略，直到放得下
    const first = blocks.findIndex(Boolean);
    let dropped = 0;
    for (let i = first + 1; i < blocks.length - 1 && !fits(text); i++) {
      if (!blocks[i]) continue;
      blocks[i] = '';
      dropped++;
      text = compose(`（中间省略了 ${dropped} 段较早的记录）`, first);
    }
    if (!fits(text)) {
      // 剩下的几段还是太长（比如最后一段特别长）：整体截短（按一个字最多 3 个字节算，留点余量）
      const budget = Math.min(maxChars, Math.floor(maxBytes / 3)) - 100;
      const body = truncate(text.slice(OPEN.length, -CLOSE.length), budget - OPEN.length - CLOSE.length - 40);
      text = `${OPEN}${body}${CLOSE}`;
    }
  }
  return { text, stats: { before, after: text.length, masked: withOutput.length - keep.size } };
}
