// 读三家 CLI 自己存的会话（「历史会话」和会话窗口里的记录都从这里来）。只在本机读，不上传。
// - Claude Code：~/.claude/projects/<把路径里的符号换成 - 的文件夹名>/<会话编号>.jsonl（也看 $CLAUDE_CONFIG_DIR、~/.config/claude）
// - Codex CLI：~/.codex/sessions/年/月/日/rollout-<时间>-<会话编号>.jsonl（也看 archived_sessions；$CODEX_HOME）
// - Gemini CLI：~/.gemini/tmp/<项目>/chats/session-<时间>-<编号前 8 位>.jsonl（旧版是 .json，项目文件夹是路径的 sha256）
// 会话文件可能很大（几十上百 MB）：列表只读开头和结尾各一小段，看内容时只读最后一部分。
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CliHistoryItem, CliHistorySource, CliMessage, CliPart, CliTranscript } from '../../shared/cli';
import { firstLine } from '../../shared/cli';
import type { NativeAgentId, ToolKind } from '../../shared/types';
import { cleanShellCommand, describeClaudeTool, describeGeminiTool, oneLine, shortPath } from '../agents/describe';
import { isCarryPlaceholder, stripHandoff } from '../handoff';
import { asArray, asObject } from '../json';
import { mapLimit, truncate } from '../util';

type Rec = Record<string, unknown>;

/** 列表时读开头、结尾各这么多字节 */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 128 * 1024;
/** 看内容时最多读最后这么多字节 */
const TRANSCRIPT_BYTES = 16 * 1024 * 1024;
/** 最多显示最近这么多条消息 */
const MAX_MESSAGES = 300;
const MAX_TEXT = 30_000;
const MAX_OUTPUT = 4_000;

export interface HistoryEnv {
  home: string;
  /** 运行 CLI 的环境变量（看 CLAUDE_CONFIG_DIR、CODEX_HOME 这些） */
  env: NodeJS.ProcessEnv;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const tsOf = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string' || !v) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 会话编号能不能放心地拼进命令行和路径 */
export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID.test(id);
}

// ---------------- 读文件 ----------------

async function readSlice(file: string, start: number, length: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

export function parseJsonLines(lines: string[]): Rec[] {
  const out: Rec[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    try {
      const o = JSON.parse(t) as unknown;
      if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o as Rec);
    } catch {
      /* 写到一半的行、坏行跳过 */
    }
  }
  return out;
}

async function headRecords(file: string, size: number, bytes = HEAD_BYTES): Promise<Rec[]> {
  const text = await readSlice(file, 0, Math.min(size, bytes));
  const lines = text.split('\n');
  if (size > bytes) lines.pop();
  return parseJsonLines(lines);
}

async function tailRecords(file: string, size: number, bytes = TAIL_BYTES): Promise<Rec[]> {
  if (size <= bytes) return headRecords(file, size, bytes);
  const lines = (await readSlice(file, size - bytes, bytes)).split('\n');
  lines.shift();
  return parseJsonLines(lines);
}

/** 看内容用：整个文件，太大时只读最后一部分 */
async function transcriptRecords(file: string, maxBytes = TRANSCRIPT_BYTES): Promise<{ records: Rec[]; truncated: boolean }> {
  const st = await stat(file);
  if (st.size <= maxBytes) return { records: parseJsonLines((await readFile(file, 'utf8')).split('\n')), truncated: false };
  const lines = (await readSlice(file, st.size - maxBytes, maxBytes)).split('\n');
  lines.shift();
  return { records: parseJsonLines(lines), truncated: true };
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// ---------------- 会话记录整理 ----------------

/** 一步步拼出消息列表 */
class Builder {
  readonly messages: CliMessage[] = [];
  private readonly tools = new Map<string, Extract<CliPart, { kind: 'tool' }>>();

  /** max：最多留最近这么多条消息 */
  constructor(private readonly max = MAX_MESSAGES) {}

  user(text: string, ts?: number): void {
    // 换账号时 AgentCollab 加在消息前面的交接记录：不当成你说的话，显示一行说明
    const h = stripHandoff(text);
    const t = h.text.trim();
    if (h.had) {
      if (t) this.pushUser(t, ts);
      this.messages.push({
        role: 'assistant',
        ...(ts !== undefined ? { ts } : {}),
        parts: [{ kind: 'log', level: 'info', text: '换了账号：AgentCollab 把之前对话的精简记录附在了这条消息前面' }],
      });
      return;
    }
    if (t) this.pushUser(t, ts);
  }

  private pushUser(t: string, ts?: number): void {
    const last = this.messages[this.messages.length - 1];
    // 同一条消息被拆成几段记下的，合在一起
    if (last?.role === 'user' && ts !== undefined && last.ts === ts) {
      last.parts.push({ kind: 'text', text: clip(t) });
      return;
    }
    this.messages.push({ role: 'user', ...(ts !== undefined ? { ts } : {}), parts: [{ kind: 'text', text: clip(t) }] });
  }

  /** 当前的回复（没有就新开一条） */
  assistant(ts?: number, model?: string): CliMessage {
    let last = this.messages[this.messages.length - 1];
    if (last?.role !== 'assistant') {
      last = { role: 'assistant', ...(ts !== undefined ? { ts } : {}), parts: [] };
      this.messages.push(last);
    }
    if (model && !last.model) last.model = model;
    return last;
  }

  text(text: string, ts?: number, model?: string): void {
    if (!text.trim()) return;
    const m = this.assistant(ts, model);
    const prev = m.parts[m.parts.length - 1];
    if (prev?.kind === 'text') prev.text = clip(`${prev.text}\n\n${text}`);
    else m.parts.push({ kind: 'text', text: clip(text) });
  }

  reasoning(text: string, ts?: number): void {
    if (!text.trim()) return;
    this.assistant(ts).parts.push({ kind: 'reasoning', text: clip(text) });
  }

  tool(id: string, name: string, kind: ToolKind, title: string, ts?: number): void {
    const part: Extract<CliPart, { kind: 'tool' }> = { kind: 'tool', id: id || `t${this.tools.size + 1}`, name, toolKind: kind, title, status: 'running' };
    this.assistant(ts).parts.push(part);
    if (id) this.tools.set(id, part);
  }

  toolResult(id: string, output: string, failed: boolean): void {
    const part = this.tools.get(id);
    if (!part) return;
    part.status = failed ? 'failed' : 'done';
    if (output.trim()) part.output = truncate(output, MAX_OUTPUT);
  }

  log(level: 'info' | 'warn' | 'error', text: string, ts?: number): void {
    if (!text.trim()) return;
    this.assistant(ts).parts.push({ kind: 'log', level, text: oneLine(text, 600) });
  }

  /** 结束：没有结果的工具调用当作做完了；只留最近的一部分 */
  finish(): { messages: CliMessage[]; cut: boolean } {
    for (const p of this.tools.values()) if (p.status === 'running') p.status = 'done';
    const msgs = this.messages.filter((m) => m.parts.length);
    return msgs.length > this.max ? { messages: msgs.slice(-this.max), cut: true } : { messages: msgs, cut: false };
  }
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…（后面还有 ${text.length - MAX_TEXT} 个字符）` : text;
}

// ---------------- Claude Code ----------------

/** Claude Code 存会话的根目录（有 projects 子目录的） */
export function claudeRoots(h: HistoryEnv): string[] {
  const list = [h.env.CLAUDE_CONFIG_DIR, join(h.home, '.claude'), join(h.home, '.config', 'claude')].filter((d): d is string => Boolean(d));
  return [...new Set(list.map((d) => resolve(d)))].filter((d) => existsSync(join(d, 'projects')));
}

/** Claude Code 给项目文件夹起的目录名：路径里字母数字以外的字符都换成 - */
export function claudeSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** 去掉 Claude Code 塞进用户消息里的系统内容；斜杠命令显示成 /命令 参数；纯系统内容返回空 */
export function cleanClaudeUserText(text: string): string {
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    const name = cmd[1].trim();
    return `${name.startsWith('/') ? name : `/${name}`}${args ? ` ${args}` : ''}`;
  }
  if (/^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|command-message|command-stdout)\b/.test(text)) return '';
  const bash = /^\s*<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
  if (bash) return `! ${bash[1].trim()}`;
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

function claudeUserTexts(o: Rec): string[] {
  const c = asObject(o.message).content;
  if (typeof c === 'string') return [c];
  return asArray(c)
    .map(asObject)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string);
}

/** 你在 Claude Code 里说的话（不是工具结果、不是系统塞进来的） */
function claudePrompt(o: Rec): string {
  if (o.type !== 'user' || o.isMeta || o.isSidechain) return '';
  return claudeUserTexts(o)
    .map(cleanClaudeUserText)
    .filter((t) => t && !/^\[Request interrupted/.test(t))
    .join('\n');
}

function claudeToolOutput(content: unknown): string {
  if (typeof content === 'string') return content;
  return asArray(content)
    .map(asObject)
    .map((b) => (typeof b.text === 'string' ? b.text : b.type === 'image' ? '[图片]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** Claude Code 给界面显示存的工具结果（toolUseResult，不发给模型）：换账号时精简掉的输出从这里显示 */
function claudeUseResult(v: unknown): string {
  if (typeof v === 'string') return v;
  const o = asObject(v);
  const out = [o.stdout, o.stderr].filter((x): x is string => typeof x === 'string' && Boolean(x.trim()));
  if (out.length) return out.join('\n');
  const file = asObject(o.file);
  if (typeof file.content === 'string') return file.content;
  if (typeof o.content === 'string') return o.content;
  if (Array.isArray(o.content)) return claudeToolOutput(o.content);
  if (Array.isArray(o.filenames)) return o.filenames.filter((x) => typeof x === 'string').join('\n');
  return '';
}

export function parseClaudeRecords(records: Rec[], max?: number): { messages: CliMessage[]; cut: boolean } {
  const b = new Builder(max);
  for (const o of records) {
    if (o.isSidechain) continue;
    const ts = tsOf(o.timestamp);
    if (o.type === 'user') {
      if (o.isMeta) continue;
      const content = asObject(o.message).content;
      if (typeof content === 'string') {
        const t = cleanClaudeUserText(content);
        if (/^\[Request interrupted/.test(t)) b.log('warn', '你打断了回答');
        else b.user(t, ts);
        continue;
      }
      const texts: string[] = [];
      for (const raw of asArray(content)) {
        const blk = asObject(raw);
        if (blk.type === 'tool_result') {
          const trimmed = isCarryPlaceholder(blk.content);
          const out = (trimmed && claudeUseResult(o.toolUseResult)) || claudeToolOutput(blk.content);
          b.toolResult(str(blk.tool_use_id), out, Boolean(blk.is_error));
        }
        else if (blk.type === 'text' && typeof blk.text === 'string') {
          const t = cleanClaudeUserText(blk.text);
          if (/^\[Request interrupted/.test(t)) b.log('warn', '你打断了回答');
          else if (t) texts.push(t);
        } else if (blk.type === 'image') texts.push('[图片]');
      }
      if (texts.length) b.user(texts.join('\n\n'), ts);
    } else if (o.type === 'assistant') {
      const msg = asObject(o.message);
      const model = str(msg.model);
      const realModel = model && model !== '<synthetic>' ? model : undefined;
      if (o.isApiErrorMessage) {
        const t = asArray(msg.content)
          .map(asObject)
          .map((x) => str(x.text))
          .join(' ');
        b.log('error', t || '调用接口出错', ts);
        continue;
      }
      for (const raw of asArray(msg.content)) {
        const blk = asObject(raw);
        if (blk.type === 'text') b.text(str(blk.text), ts, realModel);
        else if (blk.type === 'thinking') b.reasoning(str(blk.thinking), ts);
        else if (blk.type === 'tool_use') {
          const info = describeClaudeTool(str(blk.name) || 'tool', blk.input);
          b.tool(str(blk.id), info.name, info.kind, info.title, ts);
        }
      }
      if (realModel) b.assistant(ts, realModel);
    } else if (o.type === 'system' && o.subtype === 'compact_boundary') {
      b.log('info', '（之前的对话被压缩成了摘要）', ts);
    }
  }
  return b.finish();
}

function claudeEntry(v: unknown): CliHistoryItem['entry'] | undefined {
  const e = str(v);
  if (!e) return undefined;
  if (e === 'cli') return 'cli';
  if (e.includes('desktop')) return 'desktop';
  if (e.startsWith('sdk')) return 'sdk';
  if (e.includes('vscode') || e.includes('jetbrains') || e.includes('ide')) return 'ide';
  return undefined;
}

export function summarizeClaude(head: Rec[], tail: Rec[]): Omit<CliHistoryItem, 'agent' | 'sessionId' | 'size' | 'file' | 'updatedAt'> & { sessionId?: string } {
  let cwd: string | undefined;
  let sessionId: string | undefined;
  let entry: CliHistoryItem['entry'];
  let createdAt: number | undefined;
  let prompt = '';
  let custom = '';
  let summary = '';
  let lastPrompt = '';
  let model: string | undefined;
  for (const o of head) {
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (!sessionId && typeof o.sessionId === 'string') sessionId = o.sessionId;
    entry ??= claudeEntry(o.entrypoint);
    createdAt ??= tsOf(o.timestamp);
    if (!prompt) {
      const p = stripHandoff(claudePrompt(o)).text;
      if (p && !p.startsWith('/')) prompt = p;
    }
  }
  for (const o of [...head, ...tail]) {
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') custom = o.customTitle;
    else if (o.type === 'summary' && typeof o.summary === 'string') summary = o.summary;
    else if (o.type === 'last-prompt' && typeof o.lastPrompt === 'string') lastPrompt = o.lastPrompt;
  }
  for (const o of tail) {
    if (o.type === 'assistant') {
      const m = str(asObject(o.message).model);
      if (m && m !== '<synthetic>') model = m;
    }
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
  }
  const title = firstLine(custom || summary || prompt || cleanClaudeUserText(lastPrompt), 80) || '（没有标题）';
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    title,
    ...(createdAt ? { createdAt } : {}),
    ...(model ? { model } : {}),
    interactive: entry !== 'sdk',
    ...(entry ? { entry } : {}),
  };
}

async function findClaudeFile(h: HistoryEnv, sessionId: string, cwd?: string): Promise<string | undefined> {
  const name = `${sessionId}.jsonl`;
  const roots = claudeRoots(h);
  if (cwd) {
    for (const r of roots) {
      const f = join(r, 'projects', claudeSlug(cwd), name);
      if (existsSync(f)) return f;
    }
  }
  for (const r of roots) {
    for (const d of await listDir(join(r, 'projects'))) {
      const f = join(r, 'projects', d, name);
      if (existsSync(f)) return f;
    }
  }
  return undefined;
}

// ---------------- Codex CLI ----------------

export function codexRoot(h: HistoryEnv): string {
  return resolve(h.env.CODEX_HOME || join(h.home, '.codex'));
}

/** 塞进用户消息里的环境说明、项目说明，不是你说的话 */
function codexSystemText(t: string): boolean {
  return /^\s*(<environment_context>|<user_instructions>|<permissions instructions>|<developer_instructions>|<collaboration_mode>|# AGENTS\.md instructions|<INSTRUCTIONS>)/i.test(t);
}

function codexContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  return asArray(content)
    .map(asObject)
    .map((c) => (typeof c.text === 'string' ? c.text : c.type === 'input_image' ? '[图片]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** 新格式每行是 { timestamp, type, payload }；旧格式直接是条目 */
function codexItem(o: Rec): { kind: string; p: Rec; ts?: number } {
  if (o.payload && typeof o.payload === 'object' && typeof o.type === 'string') return { kind: o.type, p: o.payload as Rec, ts: tsOf(o.timestamp) };
  if (o.record_type === 'state') return { kind: 'state', p: o };
  if ('instructions' in o && 'id' in o && !('type' in o)) return { kind: 'session_meta', p: o, ts: tsOf(o.timestamp) };
  return { kind: 'response_item', p: o, ts: tsOf(o.timestamp) };
}

function codexToolInfo(name: string, argsRaw: unknown): { kind: ToolKind; title: string } {
  let args: Rec = {};
  if (typeof argsRaw === 'string') {
    try {
      args = asObject(JSON.parse(argsRaw));
    } catch {
      args = { input: argsRaw };
    }
  } else args = asObject(argsRaw);
  const n = name.toLowerCase();
  if (n === 'shell' || n === 'container.exec' || n === 'exec_command' || n === 'local_shell' || n === 'shell_command')
    return { kind: 'shell', title: `$ ${cleanShellCommand(args.command ?? args.cmd)}` };
  if (n === 'apply_patch') {
    const patch = typeof argsRaw === 'string' ? argsRaw : str(args.input ?? args.patch);
    const files = [...patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => m[1].trim());
    return { kind: 'edit', title: files.length === 1 ? `修改 ${shortPath(files[0])}` : files.length ? `修改 ${files.length} 个文件` : '修改文件' };
  }
  if (n === 'update_plan') return { kind: 'plan', title: '更新计划' };
  if (n === 'view_image') return { kind: 'read', title: `查看图片 ${shortPath(args.path)}` };
  if (n.includes('__') || n.startsWith('mcp')) return { kind: 'mcp', title: `MCP ${name}` };
  return { kind: 'other', title: `${name} ${oneLine(JSON.stringify(args), 80)}` };
}

function codexOutput(raw: unknown): { text: string; failed: boolean } {
  let out: unknown = raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('{')) {
      try {
        out = JSON.parse(t);
      } catch {
        out = raw;
      }
    }
  }
  if (typeof out === 'string') return { text: out, failed: false };
  const o = asObject(out);
  const meta = asObject(o.metadata);
  const exit = typeof meta.exit_code === 'number' ? meta.exit_code : undefined;
  const text = typeof o.output === 'string' ? o.output : typeof o.content === 'string' ? o.content : codexContentText(o.content);
  return { text, failed: o.success === false || (exit !== undefined && exit !== 0) };
}

export function parseCodexRecords(records: Rec[], max?: number): { messages: CliMessage[]; cut: boolean } {
  const b = new Builder(max);
  const items = records.map(codexItem);
  // 新版会话里，你说的话和回复在 response_item 里都有；只有 event_msg 的（更早的版本）用 event_msg
  const hasResponse = items.some((i) => i.kind === 'response_item' && i.p.type === 'message');
  let model: string | undefined;
  for (const { kind, p, ts } of items) {
    if (kind === 'turn_context') {
      if (typeof p.model === 'string') model = p.model;
      continue;
    }
    if (kind === 'compacted') {
      b.log('info', '（之前的对话被压缩成了摘要）', ts);
      continue;
    }
    if (kind === 'event_msg') {
      if (p.type === 'turn_aborted') b.log('warn', '这一轮被打断了', ts);
      if (hasResponse) continue;
      if (p.type === 'user_message' && typeof p.message === 'string' && !codexSystemText(p.message)) b.user(p.message, ts);
      else if (p.type === 'agent_message' && typeof p.message === 'string') b.text(p.message, ts, model);
      else if (p.type === 'agent_reasoning' && typeof p.text === 'string') b.reasoning(p.text, ts);
      continue;
    }
    if (kind !== 'response_item') continue;
    switch (p.type) {
      case 'message': {
        const text = codexContentText(p.content);
        if (p.role === 'user') {
          if (!codexSystemText(text)) b.user(text, ts);
        } else if (p.role === 'assistant') b.text(text, ts, model);
        break;
      }
      case 'reasoning': {
        const parts = asArray(p.summary)
          .map(asObject)
          .map((s) => str(s.text))
          .filter(Boolean);
        if (parts.length) b.reasoning(parts.join('\n\n'), ts);
        break;
      }
      case 'function_call':
      case 'custom_tool_call': {
        const name = str(p.name) || 'tool';
        const info = codexToolInfo(name, p.type === 'custom_tool_call' ? (p.input ?? p.arguments) : p.arguments);
        b.tool(str(p.call_id) || str(p.id), name, info.kind, info.title, ts);
        break;
      }
      case 'local_shell_call': {
        const action = asObject(p.action);
        b.tool(str(p.call_id) || str(p.id), 'shell', 'shell', `$ ${cleanShellCommand(action.command)}`, ts);
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'local_shell_call_output': {
        const r = codexOutput(p.output);
        b.toolResult(str(p.call_id), r.text, r.failed);
        break;
      }
      case 'web_search_call': {
        const q = str(asObject(p.action).query);
        const id = str(p.id) || `ws${ts ?? ''}`;
        b.tool(id, 'web_search', 'web', q ? `网页搜索 “${oneLine(q, 60)}”` : '网页搜索', ts);
        b.toolResult(id, '', p.status === 'failed');
        break;
      }
      default:
        break;
    }
  }
  return b.finish();
}

export function summarizeCodex(head: Rec[], tail: Rec[], fileName: string): Omit<CliHistoryItem, 'agent' | 'size' | 'file' | 'updatedAt' | 'sessionId'> & { sessionId?: string } {
  let sessionId = UUID.exec(fileName)?.[0];
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let originator = '';
  let source = '';
  let prompt = '';
  let model: string | undefined;
  for (const o of head) {
    const { kind, p, ts } = codexItem(o);
    createdAt ??= ts;
    if (kind === 'session_meta') {
      if (typeof p.id === 'string') sessionId = p.id;
      if (typeof p.cwd === 'string') cwd = p.cwd;
      originator = str(p.originator);
      source = typeof p.source === 'string' ? p.source : str(asObject(p.source).type);
      createdAt = tsOf(p.timestamp) ?? createdAt;
    } else if (kind === 'turn_context') {
      if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
      if (typeof p.model === 'string') model = p.model;
    } else if (!prompt) {
      if (kind === 'response_item' && p.type === 'message' && p.role === 'user') {
        const t = codexContentText(p.content);
        if (!codexSystemText(t)) prompt = stripHandoff(t).text;
        else if (!cwd) cwd = /<cwd>([^<]+)<\/cwd>/.exec(t)?.[1]?.trim();
      } else if (kind === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string' && !codexSystemText(p.message)) {
        prompt = stripHandoff(p.message).text;
      }
    }
  }
  for (const o of tail) {
    const { kind, p } = codexItem(o);
    if (kind === 'turn_context' && typeof p.model === 'string') model = p.model;
  }
  const exec = /exec/i.test(originator) || /exec|sdk/i.test(source);
  const ide = /vscode|ide|jetbrains/i.test(`${originator} ${source}`);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    title: firstLine(prompt, 80) || '（没有标题）',
    ...(createdAt ? { createdAt } : {}),
    ...(model ? { model } : {}),
    interactive: !exec,
    entry: exec ? 'sdk' : ide ? 'ide' : 'cli',
  };
}

/** Codex 会话文件（新的在前） */
async function codexFiles(h: HistoryEnv): Promise<string[]> {
  const root = codexRoot(h);
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const name of await listDir(dir)) {
      const p = join(dir, name);
      if (/^rollout-.*\.jsonl$/.test(name)) out.push(p);
      else if (depth < 4 && !name.includes('.') && (await isDir(p))) await walk(p, depth + 1);
    }
  };
  await walk(join(root, 'sessions'), 0);
  await walk(join(root, 'archived_sessions'), 3);
  return out.sort().reverse();
}

/** Codex 给会话起的名字（session_index.jsonl，有的版本才有） */
async function codexNames(h: HistoryEnv): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const text = await readFile(join(codexRoot(h), 'session_index.jsonl'), 'utf8');
    for (const o of parseJsonLines(text.split('\n'))) {
      const id = str(o.id) || str(o.session_id) || str(o.thread_id);
      const name = str(o.thread_name) || str(o.name) || str(o.title);
      if (id && name) names.set(id, name);
    }
  } catch {
    /* 没有这个文件 */
  }
  return names;
}

async function findCodexFile(h: HistoryEnv, sessionId: string): Promise<string | undefined> {
  return (await codexFiles(h)).find((f) => f.endsWith(`${sessionId}.jsonl`));
}

/**
 * 找刚在终端里开的 Codex 会话：since 之后建的、工作目录是 cwd 的会话文件（新版 Codex 开新会话时不能指定编号）。
 * 只看最近两天的文件夹。
 */
export async function findNewCodexSession(h: HistoryEnv, cwd: string, since: number, exclude: Set<string>): Promise<string | undefined> {
  const root = join(codexRoot(h), 'sessions');
  const dirs = new Set<string>();
  for (const t of [since, Date.now()]) {
    for (const d of [new Date(t), new Date(t - 86_400_000)]) {
      const pad = (n: number) => String(n).padStart(2, '0');
      dirs.add(join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
      dirs.add(join(root, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
    }
  }
  const want = resolve(cwd);
  const found: { id: string; mtime: number }[] = [];
  for (const dir of dirs) {
    for (const name of await listDir(dir)) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const f = join(dir, name);
      try {
        const st = await stat(f);
        if (st.mtimeMs < since - 5000) continue;
        const s = summarizeCodex(await headRecords(f, st.size, 64 * 1024), [], name);
        if (!s.sessionId || exclude.has(s.sessionId) || !s.cwd || resolve(s.cwd) !== want || !s.interactive) continue;
        found.push({ id: s.sessionId, mtime: st.mtimeMs });
      } catch {
        /* 跳过 */
      }
    }
  }
  return found.sort((a, b) => a.mtime - b.mtime)[0]?.id;
}

// ---------------- Gemini CLI ----------------

export function geminiRoot(h: HistoryEnv): string {
  // GEMINI_CLI_HOME：Gemini CLI 认的「家目录」（分账号时每个账号一个）
  return resolve(join(h.env.GEMINI_CLI_HOME || h.home, '.gemini'));
}

function geminiText(content: unknown): string {
  if (typeof content === 'string') return content;
  const list = Array.isArray(content) ? content : content && typeof content === 'object' ? [content] : [];
  return list
    .map(asObject)
    .map((c) => (typeof c.text === 'string' ? c.text : c.inlineData ? '[图片]' : ''))
    .filter(Boolean)
    .join('');
}

function geminiToolOutput(tc: Rec): string {
  if (typeof tc.resultDisplay === 'string') return tc.resultDisplay;
  const parts = asArray(tc.result);
  const texts: string[] = [];
  for (const raw of parts) {
    const r = asObject(asObject(raw).functionResponse).response;
    const o = asObject(r);
    const v = o.output ?? o.content ?? o.error;
    if (typeof v === 'string') texts.push(v);
  }
  return texts.join('\n');
}

/** Gemini 会话：新版是 JSONL（第一行是会话信息，之后每行一条消息，同一条消息更新时整条重写一遍；$set 改会话信息），旧版是一个 JSON */
export function geminiConversation(records: Rec[]): { header: Rec; messages: Rec[] } {
  const header: Rec = {};
  const byId = new Map<string, Rec>();
  const order: string[] = [];
  let n = 0;
  for (const o of records) {
    if (Array.isArray(o.messages)) {
      Object.assign(header, o);
      for (const m of o.messages.map(asObject)) {
        const id = str(m.id) || `m${n++}`;
        if (!byId.has(id)) order.push(id);
        byId.set(id, m);
      }
      continue;
    }
    if (o.$set && typeof o.$set === 'object') {
      Object.assign(header, o.$set);
      continue;
    }
    if (typeof o.type === 'string' && ('content' in o || 'toolCalls' in o || 'thoughts' in o)) {
      const id = str(o.id) || `m${n++}`;
      if (!byId.has(id)) order.push(id);
      byId.set(id, { ...(byId.get(id) ?? {}), ...o });
      continue;
    }
    if (typeof o.sessionId === 'string') Object.assign(header, o);
  }
  return { header, messages: order.map((id) => byId.get(id)!).filter(Boolean) };
}

export function parseGeminiRecords(records: Rec[], max?: number): { messages: CliMessage[]; cut: boolean } {
  const b = new Builder(max);
  for (const m of geminiConversation(records).messages) {
    const ts = tsOf(m.timestamp);
    const model = str(m.model) || undefined;
    switch (m.type) {
      case 'user':
        b.user(geminiText(m.content), ts);
        break;
      case 'gemini':
      case 'model':
      case 'assistant': {
        for (const th of asArray(m.thoughts).map(asObject)) {
          const subject = str(th.subject);
          const desc = str(th.description);
          b.reasoning(subject && desc ? `${subject}：${desc}` : subject || desc, ts);
        }
        b.text(geminiText(m.content), ts, model);
        for (const tc of asArray(m.toolCalls).map(asObject)) {
          const info = describeGeminiTool(str(tc.name) || 'tool', tc.args);
          const id = str(tc.id) || `${info.name}-${ts ?? ''}`;
          b.tool(id, info.name, info.kind, str(tc.description) && info.kind === 'other' ? oneLine(tc.description, 120) : info.title, ts);
          const status = str(tc.status);
          b.toolResult(id, geminiToolOutput(tc), status === 'error' || status === 'cancelled');
        }
        if (model) b.assistant(ts, model);
        break;
      }
      case 'info':
        b.log('info', geminiText(m.content), ts);
        break;
      case 'warning':
        b.log('warn', geminiText(m.content), ts);
        break;
      case 'error':
        b.log('error', geminiText(m.content), ts);
        break;
      default:
        break;
    }
  }
  return b.finish();
}

export function summarizeGemini(records: Rec[]): Omit<CliHistoryItem, 'agent' | 'size' | 'file' | 'updatedAt' | 'sessionId'> & { sessionId?: string } {
  const { header, messages } = geminiConversation(records);
  const first = messages.find((m) => m.type === 'user' && stripHandoff(geminiText(m.content)).text.trim());
  let model: string | undefined;
  for (const m of messages) if (typeof m.model === 'string' && m.model) model = m.model;
  const createdAt = tsOf(header.startTime) ?? tsOf(messages[0]?.timestamp);
  return {
    ...(typeof header.sessionId === 'string' ? { sessionId: header.sessionId } : {}),
    title: firstLine(str(header.summary) || (first ? stripHandoff(geminiText(first.content)).text : ''), 80) || '（没有标题）',
    ...(createdAt ? { createdAt } : {}),
    ...(model ? { model } : {}),
    interactive: true,
  };
}

/** Gemini 的项目文件夹 → 工作目录：.project_root 文件、projects.json，或者旧版用路径 sha256 做文件夹名 */
async function geminiProjectDirs(h: HistoryEnv, knownCwds: string[]): Promise<{ dir: string; cwd?: string }[]> {
  const root = geminiRoot(h);
  const tmp = join(root, 'tmp');
  const byName = new Map<string, string>();
  try {
    const pj = asObject(asObject(JSON.parse(await readFile(join(root, 'projects.json'), 'utf8'))).projects);
    for (const [path, name] of Object.entries(pj)) if (typeof name === 'string') byName.set(name, path);
  } catch {
    /* 没有这个文件 */
  }
  const byHash = new Map<string, string>();
  for (const c of knownCwds) byHash.set(createHash('sha256').update(c).digest('hex'), c);
  const out: { dir: string; cwd?: string }[] = [];
  for (const name of await listDir(tmp)) {
    const dir = join(tmp, name);
    if (!(await isDir(join(dir, 'chats')))) continue;
    let cwd: string | undefined;
    try {
      cwd = (await readFile(join(dir, '.project_root'), 'utf8')).trim() || undefined;
    } catch {
      cwd = undefined;
    }
    cwd ??= byName.get(name) ?? byHash.get(name);
    out.push({ dir, ...(cwd ? { cwd } : {}) });
  }
  return out;
}

async function geminiRecords(file: string, size: number, mode: 'summary' | 'all'): Promise<{ records: Rec[]; truncated: boolean }> {
  if (file.endsWith('.jsonl')) {
    if (mode === 'all') return transcriptRecords(file);
    return { records: await headRecords(file, size), truncated: false };
  }
  // 旧版的整个 JSON：太大的不读
  if (size > 40 * 1024 * 1024) return { records: [], truncated: true };
  try {
    return { records: [asObject(JSON.parse(await readFile(file, 'utf8')))], truncated: false };
  } catch {
    return { records: [], truncated: false };
  }
}

async function findGeminiFile(h: HistoryEnv, sessionId: string, knownCwds: string[]): Promise<string | undefined> {
  const short = sessionId.slice(0, 8);
  for (const { dir } of await geminiProjectDirs(h, knownCwds)) {
    const chats = join(dir, 'chats');
    for (const name of await listDir(chats)) {
      if (!/^session-.*\.jsonl?$/.test(name)) continue;
      const f = join(chats, name);
      // 文件名里带着编号前 8 位；对上了再看文件里的完整编号
      if (!name.includes(short)) continue;
      try {
        const st = await stat(f);
        const { records } = await geminiRecords(f, st.size, 'summary');
        if (geminiConversation(records).header.sessionId === sessionId) return f;
      } catch {
        /* 跳过 */
      }
    }
  }
  return undefined;
}

// ---------------- 对外 ----------------

export type Summary = Omit<CliHistoryItem, 'agent' | 'size' | 'file' | 'updatedAt' | 'sessionId'> & { sessionId?: string };

/** 一个会话文件的列表信息（只读开头和结尾） */
export async function summarizeFile(agent: NativeAgentId, file: string, size: number): Promise<Summary> {
  const name = file.split(/[\\/]/).pop() ?? '';
  if (agent === 'claude') {
    const s = summarizeClaude(await headRecords(file, size), await tailRecords(file, size));
    return { ...s, sessionId: s.sessionId ?? UUID.exec(name)?.[0] };
  }
  if (agent === 'codex') return summarizeCodex(await headRecords(file, size, 128 * 1024), await tailRecords(file, size, 64 * 1024), name);
  return summarizeGemini((await geminiRecords(file, size, 'summary')).records);
}

/** 按文件缓存列表信息（文件没变就不再读） */
export class HistoryCache {
  private readonly map = new Map<string, { mtime: number; size: number; s: Summary | null }>();

  async get(file: string, mtime: number, size: number, read: () => Promise<Summary | null>): Promise<Summary | null> {
    const c = this.map.get(file);
    if (c && c.mtime === mtime && c.size === size) return c.s;
    let s: Summary | null = null;
    try {
      s = await read();
    } catch {
      s = null;
    }
    this.map.set(file, { mtime, size, s });
    return s;
  }
}

/** 扫一遍三家的会话（不排序、不过滤） */
export async function scanHistory(h: HistoryEnv, cache: HistoryCache, knownCwds: string[], only?: NativeAgentId): Promise<{ items: CliHistoryItem[]; sources: CliHistorySource[] }> {
  const items: CliHistoryItem[] = [];
  const sources: CliHistorySource[] = [];
  const add = async (agent: NativeAgentId, files: { file: string; cwd?: string }[], read: (f: string, size: number) => Promise<Summary | null>) => {
    let found = 0;
    await mapLimit(files, 8, async ({ file, cwd }) => {
      let st;
      try {
        st = await stat(file);
      } catch {
        return;
      }
      if (!st.isFile() || st.size === 0) return;
      const s = await cache.get(file, st.mtimeMs, st.size, () => read(file, st.size));
      if (!s?.sessionId || !isSessionId(s.sessionId)) return;
      found++;
      items.push({ ...s, agent, sessionId: s.sessionId, ...(s.cwd || cwd ? { cwd: s.cwd ?? cwd } : {}), size: st.size, file, updatedAt: st.mtimeMs });
    });
    return found;
  };

  if (!only || only === 'claude') {
    const roots = claudeRoots(h);
    const files: { file: string }[] = [];
    for (const r of roots) {
      for (const d of await listDir(join(r, 'projects'))) {
        for (const name of await listDir(join(r, 'projects', d))) {
          if (UUID.test(name) && name.endsWith('.jsonl')) files.push({ file: join(r, 'projects', d, name) });
        }
      }
    }
    const found = await add('claude', files, (f, size) => summarizeFile('claude', f, size));
    sources.push({ agent: 'claude', dirs: roots.map((r) => join(r, 'projects')), found, ...(roots.length ? {} : { note: '没找到 Claude Code 的会话目录（~/.claude/projects）' }) });
  }

  if (!only || only === 'codex') {
    const root = codexRoot(h);
    const names = await codexNames(h);
    const files = (await codexFiles(h)).map((file) => ({ file }));
    const found = await add('codex', files, async (f, size) => {
      const s = await summarizeFile('codex', f, size);
      const name = s.sessionId ? names.get(s.sessionId) : undefined;
      return name ? { ...s, title: firstLine(name, 80) } : s;
    });
    sources.push({
      agent: 'codex',
      dirs: [join(root, 'sessions'), join(root, 'archived_sessions')],
      found,
      ...(files.length ? {} : { note: existsSync(root) ? '没找到 Codex 的会话文件（新版 Codex 可能把会话存在了数据库里，这里读不到）' : '没找到 Codex 的目录（~/.codex）' }),
    });
  }

  if (!only || only === 'gemini') {
    const root = geminiRoot(h);
    const projects = await geminiProjectDirs(h, knownCwds);
    const files: { file: string; cwd?: string }[] = [];
    for (const p of projects) {
      for (const name of await listDir(join(p.dir, 'chats'))) {
        if (/^session-.*\.jsonl?$/.test(name)) files.push({ file: join(p.dir, 'chats', name), ...(p.cwd ? { cwd: p.cwd } : {}) });
      }
    }
    const found = await add('gemini', files, (f, size) => summarizeFile('gemini', f, size));
    sources.push({ agent: 'gemini', dirs: [join(root, 'tmp')], found, ...(files.length ? {} : { note: '没找到 Gemini CLI 的会话文件（~/.gemini/tmp/*/chats）' }) });
  }
  return { items, sources };
}

/** 找会话文件 */
export async function findSessionFile(h: HistoryEnv, agent: NativeAgentId, sessionId: string, cwd: string | undefined, knownCwds: string[]): Promise<string | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  if (agent === 'claude') return findClaudeFile(h, sessionId, cwd);
  if (agent === 'codex') return findCodexFile(h, sessionId);
  return findGeminiFile(h, sessionId, cwd ? [cwd, ...knownCwds] : knownCwds);
}

/** 读一个会话文件的内容；max：最多留最近这么多条消息（换账号整理记录时要全部） */
export async function readTranscript(agent: NativeAgentId, file: string, o: { max?: number } = {}): Promise<CliTranscript> {
  const st = await stat(file);
  const { records, truncated } = agent === 'gemini' ? await geminiRecords(file, st.size, 'all') : await transcriptRecords(file);
  const r =
    agent === 'claude' ? parseClaudeRecords(records, o.max) : agent === 'codex' ? parseCodexRecords(records, o.max) : parseGeminiRecords(records, o.max);
  return {
    source: 'cli',
    messages: r.messages,
    file,
    ...(truncated || r.cut ? { truncated: true } : {}),
  };
}
