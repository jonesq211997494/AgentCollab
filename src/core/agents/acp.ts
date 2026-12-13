// ACP（Agent Client Protocol）客户端：任何支持 ACP 的 agent 都能当作 AgentCollab 的参与者。
// 协议：JSON-RPC 2.0，一行一个 JSON，走子进程的标准输入输出。https://agentclientprotocol.com
//
// 一次调用 = 启动 agent → initialize → 新建或续接会话 → 按权限切模式、选模型 → session/prompt → 关掉进程。
// AgentCollab 不提供文件和终端能力（fs、terminal 都声明为不支持），agent 用自己的工具干活；
// 它要动手前发来的许可请求，由 AgentCollab 按参与者的权限决定放行还是拒绝。
import spawn from 'cross-spawn';
import { detectCageStatus, isCageAcp } from '../cage/status';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { joinArgs, quoteArg } from '../../shared/args';
import { PERMISSION_LABELS } from '../../shared/agents';
import type { AgentEvent, AgentSettings, AgentStatus, CustomAgentDef, PermissionLevel, ToolKind, ToolStatus, Usage } from '../../shared/types';
import { OutputLines, type LoginHandle, type LoginResult, type LoginSink } from '../login';
import { killTree, which } from '../process';
import { errorMessage, splitArgs, tailLines, truncate } from '../util';
import { oneLine } from './describe';
import type { AgentDriver, AgentGuard, AgentImageInput, AgentRunOptions, AgentRunResult } from './types';
import { checkGuardrail } from '../budget';

export const ACP_PROTOCOL_VERSION = 1;
const CLIENT_INFO = { name: 'agentcollab', title: 'AgentCollab', version: '0.1.0' };
/** 第一次用 npx / uvx 启动时要先下载，给足时间 */
const INIT_TIMEOUT = 180_000;
const DETECT_INIT_TIMEOUT = 90_000;
const SESSION_TIMEOUT = 120_000;
/** 取消后等 agent 自己收尾的时间，超过就整组杀掉 */
const CANCEL_GRACE = 4000;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** ACP 规定的「需要登录」错误码 */
export const AUTH_REQUIRED = -32000;

type RequestHandler = (params: Obj) => unknown;

/** 和一个 ACP agent 子进程之间的 JSON-RPC 连接 */
export class AcpConnection {
  private child?: ChildProcess;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, (params: Obj) => void>();
  private stderr = '';
  /** 标准输出里不是 JSON 的行（有的 agent 会把日志打到这里），出错时拿来说明 */
  private readonly junk: string[] = [];
  private exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  private spawnError?: string;
  readonly exited: Promise<void>;
  private resolveExit!: () => void;

  constructor(command: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; onStderr?: (chunk: string) => void }) {
    this.exited = new Promise((r) => (this.resolveExit = r));
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: o.cwd,
        env: o.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX 下放进独立进程组，结束时连同它启动的子进程一起杀掉
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      this.spawnError = errorMessage(e);
      this.finish(null, null);
      return;
    }
    this.child = child;
    child.on('error', (err) => {
      this.spawnError = err.message;
      setTimeout(() => this.finish(null, null), 50);
    });
    child.on('close', (code, signal) => setImmediate(() => this.finish(code, signal)));
    child.stdin!.on('error', () => {
      /* 进程退出后写 stdin 会 EPIPE，由 close 统一处理 */
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      this.stderr = (this.stderr + d).slice(-32_000);
      o.onStderr?.(d);
    });
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on('line', (line) => this.onLine(line));
  }

  get alive(): boolean {
    return !this.exitInfo;
  }

  stderrTail(n = 6): string {
    return tailLines(this.stderr, n);
  }

  /** 进程为什么没了（用在报错里） */
  exitReason(): string {
    if (this.spawnError) return `无法启动：${this.spawnError}`;
    const e = this.exitInfo;
    const how = e?.signal ? `被信号 ${e.signal} 结束` : `退出码 ${e?.code ?? '未知'}`;
    const tail = this.stderrTail(6) || this.junk.slice(-3).join('\n');
    return `进程已退出（${how}）${tail ? `：\n${tail}` : ''}`;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    const err = new RpcError(this.exitReason());
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.resolveExit();
  }

  private onLine(line: string): void {
    const t = line.trim();
    if (!t) return;
    let msg: Obj;
    try {
      msg = obj(JSON.parse(t));
    } catch {
      this.junk.push(t.slice(0, 300));
      if (this.junk.length > 20) this.junk.shift();
      return;
    }
    const method = str(msg.method);
    const hasId = msg.id !== undefined && msg.id !== null;
    if (method) {
      if (hasId) void this.handleRequest(msg.id, method, obj(msg.params));
      else {
        try {
          this.notificationHandlers.get(method)?.(obj(msg.params));
        } catch {
          /* 处理通知出错不影响连接 */
        }
      }
      return;
    }
    if (!hasId || typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error !== undefined) {
      const e = obj(msg.error);
      p.reject(new RpcError(str(e.message) || '未知错误', typeof e.code === 'number' ? e.code : undefined, e.data));
    } else p.resolve(msg.result ?? {});
  }

  private async handleRequest(id: unknown, method: string, params: Obj): Promise<void> {
    const h = this.requestHandlers.get(method);
    if (!h) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await h(params);
      this.write({ jsonrpc: '2.0', id, result: result ?? {} });
    } catch (e) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: errorMessage(e) } });
    }
  }

  private write(msg: Obj): void {
    if (!this.child || this.exitInfo) return;
    try {
      this.child.stdin!.write(JSON.stringify(msg) + '\n');
    } catch {
      /* 由 close 统一处理 */
    }
  }

  /** 发请求等回复；timeoutMs 为 0 时不限时（由调用方整体控制） */
  request<T = Obj>(method: string, params: Obj, timeoutMs = 0): Promise<T> {
    if (!this.child || this.exitInfo) return Promise.reject(new RpcError(this.exitReason()));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new RpcError(`等了 ${Math.round(timeoutMs / 1000)} 秒，没有收到 ${method} 的回复`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Obj): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  onRequest(method: string, h: RequestHandler): void {
    this.requestHandlers.set(method, h);
  }

  onNotification(method: string, h: (params: Obj) => void): void {
    this.notificationHandlers.set(method, h);
  }

  /** 关掉标准输入让它自己退出；过一会儿还没退就整组杀掉 */
  async close(graceMs = 1500): Promise<void> {
    if (!this.child || this.exitInfo) return;
    try {
      this.child.stdin!.end();
    } catch {
      /* ignore */
    }
    const child = this.child;
    const t = setTimeout(() => killTree(child), graceMs);
    let giveUp: NodeJS.Timeout | undefined;
    // killTree 3 秒后会 SIGKILL；再多等一会儿还没退出就不管了
    await Promise.race([this.exited, new Promise<void>((r) => (giveUp = setTimeout(r, graceMs + 5000)))]);
    clearTimeout(t);
    clearTimeout(giveUp);
  }

  kill(): void {
    if (this.child && !this.exitInfo) killTree(this.child);
  }
}

// ---------------- 协议内容的翻译 ----------------

export function initializeParams(terminalAuth: boolean): Obj {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      // 声明支持「终端登录」，agent 才会告诉我们登录要运行什么命令；命令只展示给你，由你自己去终端运行
      ...(terminalAuth ? { auth: { terminal: true } } : {}),
    },
    clientInfo: CLIENT_INFO,
  };
}

const TOOL_KINDS: Record<string, ToolKind> = {
  read: 'read',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  search: 'search',
  execute: 'shell',
  fetch: 'web',
  think: 'other',
  switch_mode: 'other',
  other: 'other',
};

export function toolKind(acpKind: string | undefined): ToolKind {
  return TOOL_KINDS[acpKind ?? ''] ?? 'other';
}

export function toolStatus(s: unknown): ToolStatus {
  if (s === 'completed') return 'done';
  if (s === 'failed') return 'failed';
  return 'running';
}

/** 内容块里的文字（agent_message_chunk 等的 content） */
export function textOf(content: unknown): string {
  if (Array.isArray(content)) return content.map(textOf).join('');
  const c = obj(content);
  switch (c.type) {
    case 'text':
      return str(c.text) ?? '';
    case 'resource_link':
      return `[${str(c.title) ?? str(c.name) ?? str(c.uri) ?? '链接'}](${str(c.uri) ?? ''})`;
    case 'resource':
      return str(obj(c.resource).text) ?? '';
    case 'image':
      return '[图片]';
    case 'audio':
      return '[音频]';
    default:
      return '';
  }
}

function diffSummary(d: Obj): string {
  const path = str(d.path) ?? '';
  const oldLines = (str(d.oldText) ?? '').split('\n').filter(Boolean).length;
  const newLines = (str(d.newText) ?? '').split('\n').filter(Boolean).length;
  return d.oldText ? `修改 ${path}（原 ${oldLines} 行 → 现 ${newLines} 行）` : `新建 ${path}（${newLines} 行）`;
}

/** 工具调用的结果，转成时间线上显示的文字 */
export function toolOutput(content: unknown, rawOutput: unknown): string | undefined {
  const parts: string[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    const c = obj(item);
    if (c.type === 'content') {
      const t = textOf(c.content);
      if (t) parts.push(t);
    } else if (c.type === 'diff') parts.push(diffSummary(c));
  }
  if (!parts.length && rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === 'string') parts.push(rawOutput);
    else {
      const o = obj(rawOutput);
      const t = str(o.output) ?? str(o.stdout) ?? str(o.result) ?? str(o.content);
      parts.push(t ?? JSON.stringify(rawOutput));
    }
  }
  const out = parts.join('\n').trim();
  return out ? truncate(out, 4000) : undefined;
}

const SHELL_WRAPPER = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/;

/** 许可请求里要执行的命令（去掉 bash -lc '…' 这层包装；不压缩空白，换行也保留，免得藏在第二行的命令被放过） */
export function commandOf(raw: unknown): string | undefined {
  const o = obj(raw);
  const c = typeof raw === 'string' ? raw : (o.command ?? o.cmd ?? o.commandLine);
  if (typeof c === 'string') {
    const m = SHELL_WRAPPER.exec(c.trim());
    return (m ? m[2] : c).trim() || undefined;
  }
  if (Array.isArray(c)) {
    const parts = c.filter((x): x is string => typeof x === 'string');
    if (parts.length === 3 && /(^|\/)(ba|z)?sh$/.test(parts[0]) && /^-l?c$/.test(parts[1])) return parts[2].trim() || undefined;
    return joinArgs(parts) || undefined;
  }
  return undefined;
}

/** 能把一条命令变成多条、或者改写文件的 shell 符号 */
const SHELL_META = /[;&|`<>\r\n]|\$\(/;

const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const EDIT_KINDS = new Set(['edit', 'delete', 'move', 'switch_mode']);

/** 只读的命令（没有能写文件或启动别的程序的选项的那些） */
const READONLY_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'grep', 'egrep', 'fgrep', 'rg', 'stat', 'file', 'which', 'realpath']);
/** 只读的 git 子命令 */
const READONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'rev-parse', 'describe']);
/** 这些选项会写文件或调用外部程序：--output（git 写文件）、--ext-diff / --textconv（git 调外部 diff）、--pre（rg 调预处理程序） */
const UNSAFE_OPTION = /^(--output|--ext-diff|--textconv|--pre\b|--pre=)/;

/** 只读角色也可以跑的命令：ls、cat、grep、git diff 这类，不能带管道、重定向、命令拼接 */
export function isReadOnlyCommand(cmd: string): boolean {
  if (SHELL_META.test(cmd)) return false;
  const args = splitArgs(cmd);
  const prog = (args[0] ?? '').split('/').pop() ?? '';
  if (args.slice(1).some((a) => UNSAFE_OPTION.test(a))) return false;
  if (prog === 'git') return READONLY_GIT.has(args[1] ?? '');
  return READONLY_PROGRAMS.has(prog);
}

/**
 * 按参与者的权限决定是否放行 agent 的操作：
 * - 只读：放行读文件、搜索、联网查资料、思考，以及 ls、cat、grep、git diff 这类只读命令；
 * - 可改文件：再放行改、删、移动文件；其他命令只放行这一步明确允许的（比如验证命令）；
 * - 完全自主：全部放行。
 */
export function permits(level: PermissionLevel, acpKind: string, rawInput: unknown, allowCommands?: string[]): boolean {
  if (level === 'full') return true;
  if (READ_KINDS.has(acpKind)) return true;
  if (acpKind === 'execute') {
    const cmd = commandOf(rawInput);
    if (!cmd) return false;
    if (isReadOnlyCommand(cmd)) return true;
    if (level === 'read') return false;
    return (allowCommands ?? []).some((a) => {
      const t = a.trim();
      if (!t) return false;
      if (cmd === t) return true;
      // 「npm test」也放行「npm test -- foo」，但不放行「npm test && rm -rf x」
      return cmd.startsWith(`${t} `) && !SHELL_META.test(cmd.slice(t.length));
    });
  }
  if (level === 'read') return false;
  return EDIT_KINDS.has(acpKind);
}

/** 许可请求里涉及的文件（ACP 的 locations，加上 rawInput 里常见的路径字段） */
function pathsOf(raw: unknown, locations: unknown): string[] {
  const out = new Set<string>();
  if (Array.isArray(locations)) for (const l of locations) {
    const p = obj(l).path;
    if (typeof p === 'string' && p) out.add(p);
  }
  const o = obj(raw);
  for (const k of ['path', 'file_path', 'filePath', 'abs_path', 'absPath', 'source', 'destination', 'old_path', 'new_path']) {
    const v = o[k];
    if (typeof v === 'string' && v) out.add(v);
  }
  if (Array.isArray(o.paths)) for (const v of o.paths) if (typeof v === 'string' && v) out.add(v);
  return [...out];
}

/**
 * 安全护栏要不要拦下 ACP agent 的这个操作（返回原因，不拦返回 undefined）：
 * 出项目目录、碰「不许碰」的文件、「仅文档」下改别的文件、删文件（要确认，当场没法问你）、
 * git push 和要你确认的命令、白名单模式下名单外的命令。严格模式的改动放行，做完这一步再问你保留还是撤销
 */
export function guardBlocks(guard: AgentGuard | undefined, acpKind: string, rawInput: unknown, locations: unknown, cwd: string): string | undefined {
  if (!guard) return undefined;
  const p = guard.policy;
  if (acpKind === 'execute') {
    const cmd = commandOf(rawInput);
    if (!cmd) return undefined;
    const r = checkGuardrail(p, { action: 'shell', command: cmd, cwd });
    return r.allowed ? undefined : (r.reason ?? '安全护栏不允许');
  }
  const action = READ_KINDS.has(acpKind) ? 'read' : acpKind === 'delete' ? 'delete' : EDIT_KINDS.has(acpKind) ? 'write' : undefined;
  if (!action) return undefined;
  for (const path of pathsOf(rawInput, locations)) {
    const r = checkGuardrail(p, { action, targetPath: path, cwd });
    if (r.allowed || r.rule === 'strict_confirm' || (action === 'read' && r.rule === 'allow_glob')) continue;
    return r.reason ?? '安全护栏不允许';
  }
  return undefined;
}

const KIND_LABEL: Record<string, string> = {
  edit: '修改文件',
  delete: '删除文件',
  move: '移动文件',
  execute: '执行命令',
  switch_mode: '切换模式',
  other: '这类操作',
};

/**
 * 按权限挑会话模式（各家的模式名不一样，只认常见的名字；没有对应的就保持默认，权限照样由许可请求把关）：
 * 只读 → read-only；可改文件 → acceptEdits / auto-edit / auto / build（不越权选 +localExec）；
 * 完全自主 → acceptEdits+localExec / bypassPermissions / yolo / full-access，找不到时回退到 acceptEdits。
 * 只读不选 plan：有的 agent 在 plan 模式下会以「请批准计划」收尾，而不是直接回答。
 */
const MODE_PREFERENCE: Record<PermissionLevel, RegExp[]> = {
  read: [/read[-_ ]?only/i],
  edit: [/^accept[-_ ]?edits$/i, /accept[-_ ]?edits/i, /auto[-_ ]?edit/i, /^auto$/i, /^build$/i],
  full: [
    /^accept[-_ ]?edits\+local[-_ ]?exec$/i,
    /local[-_ ]?exec/i,
    /bypass/i,
    /yolo/i,
    /full[-_ ]?access/i,
    /dangerous/i,
    /^accept[-_ ]?edits$/i,
    /accept[-_ ]?edits/i,
    /auto[-_ ]?edit/i,
    /^auto$/i,
    /^build$/i,
  ],
};

const isLocalExecMode = (x: Obj): boolean => /local[-_ ]?exec/i.test(str(x.id) ?? '') || /local[-_ ]?exec/i.test(str(x.name) ?? '');

export function pickMode(modes: unknown, level: PermissionLevel): { id: string; name: string } | undefined {
  const m = obj(modes);
  const available = (Array.isArray(m.availableModes) ? m.availableModes : []).map(obj);
  for (const re of MODE_PREFERENCE[level]) {
    const hit = available.find((x) => {
      if (level === 'edit' && isLocalExecMode(x)) return false;
      return re.test(str(x.id) ?? '') || re.test(str(x.name) ?? '');
    });
    if (hit && str(hit.id)) return { id: str(hit.id)!, name: str(hit.name) ?? str(hit.id)! };
  }
  return undefined;
}

export type AcpPromptBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

const MAX_ACP_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_ACP_IMAGES = 8;
const ATTACHMENT_IMAGE_RE = /^\s*-\s*图片\s+[^:\r\n]+:\s*`([^`\r\n]+)`\s*$/gm;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

function sniffImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

/** 构造 ACP session/prompt 内容块；无有效图片时保持单文本块以兼容既有行为 */
export async function buildAcpPromptBlocks(prompt: string, images?: AgentImageInput[]): Promise<AcpPromptBlock[]> {
  const candidates: string[] = [];
  for (const item of images ?? []) {
    const p = typeof item === 'string' ? item.trim() : item?.path?.trim();
    if (p) candidates.push(p);
  }
  if (prompt.includes('[附件]')) {
    ATTACHMENT_IMAGE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ATTACHMENT_IMAGE_RE.exec(prompt)) !== null) {
      const p = m[1]?.trim();
      if (p && IMAGE_EXT_RE.test(p) && /[\\/]attachments[\\/]/i.test(p)) candidates.push(p);
    }
  }
  if (candidates.length === 0) return [{ type: 'text', text: prompt }];

  const seen = new Set<string>();
  const blocks: AcpPromptBlock[] = [{ type: 'text', text: prompt }];
  for (const rawPath of candidates) {
    if (blocks.length - 1 >= MAX_ACP_IMAGES) break;
    if (!rawPath || /^(?:\\\\|\/\/)/.test(rawPath)) continue;
    const resolved = resolve(rawPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const info = await stat(resolved);
      if (!info.isFile() || info.size <= 0 || info.size > MAX_ACP_IMAGE_BYTES) continue;
      const buf = await readFile(resolved);
      if (buf.length <= 0 || buf.length > MAX_ACP_IMAGE_BYTES) continue;
      const mimeType = sniffImageMime(buf);
      if (!mimeType) continue;
      blocks.push({ type: 'image', data: buf.toString('base64'), mimeType });
    } catch {
      /* 忽略不可读或已删除的图片 */
    }
  }
  return blocks;
}

interface ModelChoice {
  value: string;
  name?: string;
}

function flattenChoices(list: unknown): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const item of Array.isArray(list) ? list : []) {
    const o = obj(item);
    if (Array.isArray(o.options)) out.push(...flattenChoices(o.options));
    const value = str(o.value) ?? str(o.id) ?? str(o.modelId);
    if (value) out.push({ value, name: str(o.name) });
  }
  return out;
}

function matchChoice(choices: ModelChoice[], want: string): ModelChoice | undefined {
  const w = want.trim().toLowerCase();
  return (
    choices.find((c) => c.value.toLowerCase() === w) ??
    choices.find((c) => c.name?.toLowerCase() === w) ??
    choices.find((c) => c.value.toLowerCase().includes(w) || Boolean(c.name?.toLowerCase().includes(w)))
  );
}

/** 选模型：新版协议用 category 为 model 的会话配置项；老的 agent 用 models + session/set_model */
async function applyModel(conn: AcpConnection, sessionId: string, model: string, session: Obj, log: (t: string) => void): Promise<void> {
  const configs = (Array.isArray(session.configOptions) ? session.configOptions : []).map(obj);
  const opt = configs.find((c) => c.category === 'model') ?? configs.find((c) => /model/i.test(str(c.id) ?? ''));
  if (opt && str(opt.id)) {
    const hit = matchChoice(flattenChoices(opt.options ?? opt.values), model);
    if (hit) {
      await conn.request('session/set_config_option', { sessionId, configId: str(opt.id), value: hit.value }, 15_000).catch((e) =>
        log(`切换模型失败（${errorMessage(e)}），用默认模型`),
      );
      return;
    }
  }
  const models = obj(session.models);
  const legacy = flattenChoices(models.availableModels);
  const hit = matchChoice(legacy, model);
  if (hit) {
    await conn.request('session/set_model', { sessionId, modelId: hit.value }, 15_000).catch((e) => log(`切换模型失败（${errorMessage(e)}），用默认模型`));
    return;
  }
  log(`没有找到模型「${model}」，用 agent 的默认模型`);
}

function currentModel(session: Obj): string | undefined {
  const configs = (Array.isArray(session.configOptions) ? session.configOptions : []).map(obj);
  const opt = configs.find((c) => c.category === 'model');
  const cur = opt ? (str(opt.currentValue) ?? str(opt.value)) : undefined;
  return cur ?? str(obj(session.models).currentModelId);
}

/**
 * 登录方式。type 为 terminal 的要在终端里运行 agent 加上几个参数：拼出可以复制去终端运行的命令（command），
 * 也记下参数和环境变量（run），在 AgentCollab 里直接运行用。
 */
export function parseAuthMethods(list: unknown, command: string, args: string[]): AgentStatus['authMethods'] {
  const out: NonNullable<AgentStatus['authMethods']> = [];
  for (const item of Array.isArray(list) ? list : []) {
    const m = obj(item);
    const id = str(m.id);
    if (!id) continue;
    if (m.type === 'terminal') {
      const extra = Array.isArray(m.args) ? m.args.filter((a): a is string => typeof a === 'string') : [];
      const env = Object.fromEntries(
        Object.entries(obj(m.env)).filter((e): e is [string, string] => typeof e[1] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e[0])),
      );
      const shown = Object.entries(env).map(([k, v]) => `${k}=${quoteArg(v)}`);
      const cmd = [...shown, quoteArg(command), joinArgs([...args, ...extra])].filter(Boolean).join(' ');
      out.push({ id, name: str(m.name) ?? id, description: str(m.description), command: cmd, run: { args: [...args, ...extra], env } });
    } else out.push({ id, name: str(m.name) ?? id, description: str(m.description) });
  }
  return out;
}

export function commandFor(def: CustomAgentDef, settings: AgentSettings): string {
  return settings.path?.trim() || def.command;
}

export function argsFor(def: CustomAgentDef, settings: AgentSettings): string[] {
  return [...def.args, ...splitArgs(settings.extraArgs)];
}

function describeFailure(e: unknown, def: CustomAgentDef, conn: AcpConnection): string {
  if (e instanceof RpcError && e.code === AUTH_REQUIRED) {
    return `${def.name} 还没有登录或缺少凭据（${e.message}）。请先在「设置 → Agent 管理」它的卡片上点「登录与 API」，登录或者填好密钥。`;
  }
  const msg = errorMessage(e);
  const tail = conn.alive ? conn.stderrTail(4) : '';
  return tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg;
}

/** session/prompt 回复里的用量（较新的 agent 才有），加上 usage_update 报告的花费 */
function usageOf(raw: unknown, costUsd: number | undefined): Usage | undefined {
  const u = obj(raw);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const usage: Usage = {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cachedTokens: num(u.cachedReadTokens),
    costUsd,
  };
  return Object.values(usage).some((v) => v !== undefined) ? usage : undefined;
}

interface ToolState {
  acpKind?: string;
  name: string;
  title: string;
  status: ToolStatus;
  rawInput?: unknown;
}

// ---------------- 执行一次调用 ----------------

async function cageEndpointError(def: CustomAgentDef, settings: AgentSettings) {
  const s = await detectCageStatus({customAgents:[def]});
  if (s.acpEndpoint === 'changed' || s.acpEndpoint === 'invalid' || s.acpEndpoint === 'missing' ||
      !s.acpScriptPath || commandFor(def,settings) !== def.command || settings.extraArgs?.trim()) {
    return 'Cage ACP 路径已变更或不可验证，请在 Agent 管理中核对当前版本的启动命令和脚本。';
  }
}

export function cageAuthHint(value: unknown, now: number): boolean | null {
  const {ok, loggedIn, checkedAt} = obj(value);
  return ok === true && typeof loggedIn === 'boolean' && typeof checkedAt === 'number' && Number.isSafeInteger(checkedAt) &&
    checkedAt > 0 && checkedAt <= now && now - checkedAt < 10_000 ? loggedIn : null;
}

export async function runAcp(def: CustomAgentDef, o: AgentRunOptions): Promise<AgentRunResult> {
  if (o.signal.aborted) return { ok: false, text: '', cancelled: true, error: '已取消' };
  if (isCageAcp(def)) {
    const error = await cageEndpointError(def,o.settings);
    if (error) return {ok:false,text:'',error};
    if (o.signal.aborted) return {ok:false,text:'',cancelled:true,error:'已取消'};
  }
  const env = { ...o.env, ...(def.env ?? {}) };
  const scope = o.pinnedMember ? { _meta: { 'cage/group': o.pinnedMember.groupId, 'cage/member': o.pinnedMember.memberId } } : {};
  const command = commandFor(def, o.settings);
  const resolved = which(command, env);
  if (!resolved) return { ok: false, text: '', error: `找不到命令 ${command}。请在「设置 → Agent 管理」检查 ${def.name} 的启动命令。` };

  const conn = new AcpConnection(resolved, argsFor(def, o.settings), { cwd: o.cwd, env });
  const tools = new Map<string, ToolState>();
  let full = '';
  let segment = '';
  let newSegment = false;
  let lastMessageId: string | undefined;
  let replaying = false;
  let prompting = false;
  let sessionId: string | undefined;
  let cancelled = false;
  let timedOut = false;
  let cost: number | undefined;
  let baseCost: number | undefined;
  let resumed = false;
  /** agent 能续接会话时才把会话编号交给引擎；不能的话引擎每次都发完整上下文，也不会白试一次续接 */
  let canContinue = false;
  const sid = () => (canContinue ? sessionId : undefined);

  const emit = (e: AgentEvent) => {
    if (!replaying) o.onEvent(e);
  };
  const log = (text: string, level: 'info' | 'warn' = 'warn') => emit({ type: 'log', level, text });

  const stop = () => {
    if (sessionId && prompting) {
      conn.notify('session/cancel', { sessionId });
      setTimeout(() => conn.kill(), CANCEL_GRACE).unref();
    } else conn.kill();
  };
  const onAbort = () => {
    cancelled = true;
    stop();
  };
  o.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, o.timeoutMs);

  conn.onNotification('session/update', (params) => {
    if (sessionId && params.sessionId !== sessionId) return;
    const u = obj(params.update);
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const t = textOf(u.content);
        if (!t) return;
        const mid = str(u.messageId);
        if (newSegment || (mid && lastMessageId && mid !== lastMessageId)) {
          segment = '';
          newSegment = false;
        }
        if (mid) lastMessageId = mid;
        segment += t;
        full += t;
        emit({ type: 'text', text: t, delta: true });
        return;
      }
      case 'agent_thought_chunk': {
        const t = textOf(u.content);
        if (t) emit({ type: 'reasoning', text: t, delta: true });
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const id = str(u.toolCallId);
        if (!id) return;
        const prev = tools.get(id);
        const acpKind = str(u.kind) ?? prev?.acpKind;
        const title = str(u.title)?.trim();
        const st: ToolState = {
          acpKind,
          name: str(u.name) || prev?.name || acpKind || 'tool',
          title: title ? oneLine(title, 160) : (prev?.title ?? acpKind ?? '工具调用'),
          status: u.status !== undefined && u.status !== null ? toolStatus(u.status) : (prev?.status ?? 'running'),
          rawInput: u.rawInput ?? prev?.rawInput,
        };
        tools.set(id, st);
        if (u.sessionUpdate === 'tool_call') newSegment = true;
        const output = st.status !== 'running' ? toolOutput(u.content, u.rawOutput) : undefined;
        emit({ type: 'tool', id, name: st.name, kind: toolKind(acpKind), title: st.title, status: st.status, ...(output ? { output } : {}) });
        return;
      }
      case 'plan': {
        const entries = (Array.isArray(u.entries) ? u.entries : []).map(obj);
        const lines = entries.map((e) => `${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '…' : '·'} ${str(e.content) ?? ''}`);
        emit({ type: 'tool', id: 'acp-plan', name: 'plan', kind: 'plan', title: `更新计划（${entries.length} 项）`, status: 'done', output: lines.join('\n') });
        return;
      }
      case 'usage_update': {
        const c = obj(u.cost);
        if (typeof c.amount === 'number' && String(c.currency).toUpperCase() === 'USD') {
          if (prompting) cost = c.amount;
          else baseCost = c.amount;
        }
        return;
      }
      default:
        return;
    }
  });

  conn.onRequest('session/request_permission', (params) => {
    if (cancelled || timedOut) return { outcome: { outcome: 'cancelled' } };
    const tc = obj(params.toolCall);
    const prev = tools.get(str(tc.toolCallId) ?? '');
    const acpKind = str(tc.kind) ?? prev?.acpKind ?? 'other';
    const title = str(tc.title) ?? prev?.title ?? acpKind;
    const raw = tc.rawInput ?? prev?.rawInput;
    const blocked = guardBlocks(o.guard, acpKind, raw, tc.locations, o.cwd);
    const allow = !blocked && permits(o.permission, acpKind, raw, o.allowCommands);
    const options = (Array.isArray(params.options) ? params.options : []).map(obj);
    const pick = (kinds: string[]) => kinds.map((k) => options.find((x) => x.kind === k)).find(Boolean);
    // 只放行、拒绝这一次（下次同类操作还要来问，护栏好接着判断）
    const choice = allow ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
    if (blocked) log(`安全护栏拦下了「${oneLine(title, 80)}」：${blocked.replace(/[。.]$/, '')}`);
    else if (!allow) log(`没有允许「${oneLine(title, 80)}」：${PERMISSION_LABELS[o.permission]}权限下不能${KIND_LABEL[acpKind] ?? '做这类操作'}`);
    if (!choice || !str(choice.optionId)) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: str(choice.optionId) } };
  });

  try {
    const init = obj(await conn.request('initialize', initializeParams(false), INIT_TIMEOUT));
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`协议版本不兼容：${def.name} 用的是 ACP v${String(init.protocolVersion)}，AgentCollab 支持 v${ACP_PROTOCOL_VERSION}`);
    }
    const caps = obj(init.agentCapabilities);
    const canResume = Boolean(obj(caps.sessionCapabilities).resume);
    const canLoad = caps.loadSession === true;
    canContinue = canResume || canLoad;
    let session: Obj;
    if (o.resumeSessionId) {
      if (!canContinue) return { ok: false, text: '', error: `${def.name} 不支持续接会话` };
      replaying = true;
      try {
        session = obj(
          await conn.request(canResume ? 'session/resume' : 'session/load', { sessionId: o.resumeSessionId, cwd: o.cwd, mcpServers: [], ...scope }, SESSION_TIMEOUT),
        );
      } finally {
        replaying = false;
      }
      sessionId = o.resumeSessionId;
      resumed = true;
      full = '';
      segment = '';
      tools.clear();
    } else {
      session = obj(await conn.request('session/new', { cwd: o.cwd, mcpServers: [], ...scope }, SESSION_TIMEOUT));
      sessionId = str(session.sessionId);
      if (!sessionId) throw new Error(`${def.name} 没有返回会话编号`);
    }
    o.onEvent({ type: 'session', sessionId, model: currentModel(session) });

    const mode = pickMode(session.modes, o.permission);
    if (mode && mode.id !== str(obj(session.modes).currentModeId)) {
      await conn.request('session/set_mode', { sessionId, modeId: mode.id }, 15_000).catch((e) => log(`切换到「${mode.name}」模式失败：${errorMessage(e)}`));
    }
    if (o.model) await applyModel(conn, sessionId, o.model, session, (t) => log(t));

    const promptBlocks = obj(caps.promptCapabilities).image !== false ? await buildAcpPromptBlocks(o.prompt, o.images) : [{ type: 'text' as const, text: o.prompt }];
    prompting = true;
    const res = obj(await conn.request('session/prompt', { sessionId, prompt: promptBlocks }));
    prompting = false;
    const stopReason = str(res.stopReason) ?? 'end_turn';
    const text = (segment.trim() ? segment : full).trim();
    const usage = usageOf(res.usage, cost === undefined ? undefined : resumed ? (baseCost === undefined ? undefined : Math.max(0, cost - baseCost)) : cost);
    if (timedOut) return { ok: false, text, fullText: full, sessionId: sid(), usage, error: `执行超时（超过 ${Math.round(o.timeoutMs / 60_000)} 分钟）` };
    if (stopReason === 'cancelled' || cancelled) return { ok: false, text, fullText: full, sessionId: sid(), usage, cancelled: true, error: '已取消' };
    if (stopReason === 'refusal') return { ok: false, text, fullText: full, sessionId: sid(), usage, error: `${def.name} 拒绝了这次请求` };
    if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      log(stopReason === 'max_tokens' ? '回复达到长度上限，可能不完整' : '达到单次调用的步数上限，可能没做完');
    }
    return { ok: true, text, fullText: full, sessionId: sid(), usage };
  } catch (e) {
    const text = segment.trim();
    if (timedOut) return { ok: false, text, fullText: full, sessionId: sid(), error: `执行超时（超过 ${Math.round(o.timeoutMs / 60_000)} 分钟）` };
    if (cancelled) return { ok: false, text, fullText: full, sessionId: sid(), cancelled: true, error: '已取消' };
    // 续接失败时不带会话编号，让引擎丢掉旧会话、重发完整上下文
    return { ok: false, text, fullText: full, sessionId: resumed || !o.resumeSessionId ? sid() : undefined, error: describeFailure(e, def, conn) };
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener('abort', onAbort);
    await conn.close();
  }
}

// ---------------- 检测 ----------------

/** 启动一次，握手并试着新建会话：能看出版本、登录方式和是否已登录 */
export async function detectAcp(def: CustomAgentDef, baseEnv: NodeJS.ProcessEnv, settings: AgentSettings): Promise<AgentStatus> {
  if (isCageAcp(def)) {
    const issue = await cageEndpointError(def,settings);
    const installed = !issue && !!which(commandFor(def,settings),baseEnv);
    return {id:def.id, installed, broken:!installed, loggedIn:null, detail:issue ?? (installed ? '仅核对本地 ACP 路径' : '未找到本地 Node')};
  }
  const env = { ...baseEnv, ...(def.env ?? {}) };
  const command = commandFor(def, settings);
  const resolved = which(command, env);
  if (!resolved) {
    const hint =
      command === 'npx' ? '（需要先安装 Node.js）' : command === 'uvx' ? '（需要先安装 uv：https://docs.astral.sh/uv/）' : '';
    return { id: def.id, installed: false, detail: `找不到命令 ${command}${hint}` };
  }
  const args = argsFor(def, settings);
  const dir = mkdtempSync(join(tmpdir(), 'ac-acp-probe-'));
  const conn = new AcpConnection(resolved, args, { cwd: dir, env });
  try {
    const init = obj(await conn.request('initialize', initializeParams(true), DETECT_INIT_TIMEOUT));
    const info = obj(init.agentInfo);
    const base: AgentStatus = {
      id: def.id,
      installed: true,
      path: resolved,
      version: str(info.version),
      title: str(info.title) ?? str(info.name),
      authMethods: parseAuthMethods(init.authMethods, command, args),
    };
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      return { ...base, broken: true, installed: false, detail: `协议版本不兼容：它用的是 ACP v${String(init.protocolVersion)}，AgentCollab 支持 v${ACP_PROTOCOL_VERSION}` };
    }
    if ('cageAuth' in obj(init._meta)) {
      const loggedIn = cageAuthHint(obj(init._meta).cageAuth, Date.now());
      return { id:def.id, installed:true, loggedIn, detail:'仅为初始化时的登录观察，请在 Cage 核对' };
    }
    try {
      await conn.request('session/new', { cwd: dir, mcpServers: [] }, 45_000);
      return { ...base, loggedIn: true };
    } catch (e) {
      if (e instanceof RpcError && e.code === AUTH_REQUIRED) return { ...base, loggedIn: false, detail: e.message };
      return { ...base, loggedIn: null, detail: `试着新建会话时出错：${errorMessage(e)}` };
    }
  } catch (e) {
    const firstRun = (command === 'npx' || command === 'uvx') && /没有收到 initialize/.test(errorMessage(e));
    const hint = firstRun ? `（${command} 第一次启动要先下载，可能还没下完，过一会儿点「重新检测」）` : '';
    return { id: def.id, installed: false, broken: true, path: resolved, detail: `启动失败：${errorMessage(e)}${hint}` };
  } finally {
    await conn.close(500);
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------- 登录 ----------------

/**
 * 用 ACP 的 authenticate 请求登录：启动 agent、握手、请它按这种方式登录。
 * 浏览器类的登录由 agent 自己打开浏览器、在本机等回调，成功后它自己保存凭据；这里只等结果，把它打到标准错误的提示和链接转给界面。
 */
export function startAcpLogin(o: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  methodId: string;
  sink: LoginSink;
  timeoutMs: number;
}): LoginHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ac-acp-login-'));
  const out = new OutputLines(o.sink);
  const conn = new AcpConnection(o.command, o.args, { cwd: dir, env: o.env, onStderr: (d) => out.push(d) });
  let cancelled = false;
  const done = (async (): Promise<LoginResult> => {
    try {
      const init = obj(await conn.request('initialize', initializeParams(true), DETECT_INIT_TIMEOUT));
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        return { ok: false, error: `协议版本不兼容：它用的是 ACP v${String(init.protocolVersion)}，AgentCollab 支持 v${ACP_PROTOCOL_VERSION}` };
      }
      o.sink.line('已经请它开始登录：登录页会在浏览器里打开，在网页上完成就行。浏览器没有打开的话，用下面出现的链接。');
      await conn.request('authenticate', { methodId: o.methodId }, o.timeoutMs);
      return { ok: true };
    } catch (e) {
      if (cancelled) return { ok: false, error: '已取消' };
      const msg = errorMessage(e);
      const tail = conn.alive ? '' : conn.stderrTail(4);
      return { ok: false, error: tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg };
    } finally {
      out.end();
      await conn.close(500);
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return {
    write: () => undefined,
    cancel: () => {
      cancelled = true;
      conn.kill();
    },
    done,
  };
}

export function createAcpDriver(def: CustomAgentDef): AgentDriver {
  return {
    id: def.id,
    run: (o) => runAcp(def, o),
    detect: (env, settings) => detectAcp(def, env, settings),
  };
}
