// 「CLI」一栏：每个窗口是 agent 的一个会话。可以用终端（CLI 自己的交互界面）或者会话窗口（聊天的样子）两种方式用它，
// 窗口和会话都记在 AgentCollab 里，关掉程序再打开还在，能接着聊。
import type { AgentId, CarryStats, NativeAgentId, PermissionLevel, RunEvent, ToolKind, ToolStatus } from './types';

/** terminal：CLI 自己的交互界面（真的终端）；chat：会话窗口（一问一答，看得到工具调用） */
export type CliView = 'terminal' | 'chat';

/** 能在终端里打开交互界面的：原生适配的三家（别的 agent 只能用会话窗口） */
export const TERMINAL_AGENTS: NativeAgentId[] = ['claude', 'codex', 'gemini'];

export function canUseTerminal(agent: AgentId): agent is NativeAgentId {
  return (TERMINAL_AGENTS as string[]).includes(agent);
}

/** 新开终端的默认大小（界面量好窗口大小后会马上调整） */
export const CLI_COLS = 100;
export const CLI_ROWS = 30;

/** 一个 CLI 窗口（一个会话） */
export interface CliWindow {
  id: string;
  agent: AgentId;
  /** 建窗口时 agent 的名字（agent 以后删掉了也能显示） */
  agentName: string;
  cwd: string;
  title: string;
  /** 标题是你改的（之后不再自动改） */
  titled?: boolean;
  /** 上次用的是哪种方式 */
  view: CliView;
  /** 对应 CLI 自己的会话编号（接着聊的时候用）；还不知道时为空 */
  sessionId?: string;
  /**
   * 会话编号是怎么来的：preset 开终端时指定的（claude、gemini 的 --session-id）；detected 从 CLI 的会话文件或者输出里找到的；
   * reported 会话窗口里 CLI 报告的；history 从「历史会话」打开的
   */
  sessionFrom?: 'preset' | 'detected' | 'reported' | 'history';
  /** 会话窗口里发消息时的权限（终端里由 CLI 自己问你） */
  permission: PermissionLevel;
  /** 指定的模型（留空用 agent 的默认设置） */
  model?: string;
  createdAt: number;
  updatedAt: number;
  /** 终端：没开过 / 正在运行 / 已经退出（还能看到退出时的屏幕） */
  term: 'none' | 'running' | 'exited';
  exitCode?: number | null;
  /** 存着上次的屏幕 */
  hasScreen: boolean;
  /** 会话窗口里有一条消息正在处理 */
  busy: boolean;
  /** 最近说的一句（列表里显示） */
  preview?: string;
  /** 上次用的哪个账号（这个 agent 登录了几个账号时才记，显示用） */
  account?: string;
  /** 最后一条消息因为账号的额度用完了没发成（再发一条消息、或者关掉提示时清掉） */
  limit?: CliLimit;
  /** 换了账号后会话是怎么带过去的、省了多少（再发一条消息、或者关掉提示时清掉） */
  carry?: CliCarry;
}

/** 换了账号接着聊：会话精简后带到新账号 */
export interface CliCarry {
  at: number;
  /** 换到的账号 */
  to?: string;
  /** resume：接着原来的会话，较早的工具输出没带过去；handoff：接不上原来的会话，开了新会话，第一条消息带上之前对话的精简记录 */
  how: 'resume' | 'handoff';
  stats: CarryStats;
}

/** 会话窗口里因为额度用完了没发成的那条消息：界面上一键换账号再发一次 */
export interface CliLimit {
  /** 没发成的那条消息 */
  prompt: string;
  /** 额度用完了的账号（登录了几个账号时才有名字） */
  accountId?: string;
  accountName?: string;
  text: string;
  resetsAt?: number;
  at: number;
  /** 打开了「自动换账号」：已经换成这个账号把消息重发了 */
  switchedTo?: string;
}

/** 新开一个窗口 */
export interface CliWindowInput {
  agent: AgentId;
  cwd: string;
  view: CliView;
  title?: string;
  permission?: PermissionLevel;
  model?: string;
  /** 接着一个已有的会话（从「历史会话」打开时）；已经有窗口在用这个会话时直接返回那个窗口 */
  sessionId?: string;
}

export type CliWindowPatch = Partial<Pick<CliWindow, 'title' | 'view' | 'permission' | 'model'>> & {
  /** 关掉「额度用完了」的提示 */
  clearLimit?: boolean;
  /** 关掉「换了账号，省了多少」的提示 */
  clearCarry?: boolean;
};

/** 打开终端时拿到的东西：先把屏幕写进终端，再接着写编号比 seq 大的实时输出 */
export interface CliAttach {
  /** 屏幕内容（带颜色的转义序列）；没有就是空字符串 */
  screen: string;
  /** 第几次启动的终端（每次启动 CLI 加一；实时输出只接同一次的） */
  gen: number;
  seq: number;
  cols: number;
  rows: number;
  running: boolean;
  /** 启动时的说明（比如接着的是哪个会话） */
  note?: string;
}

export type CliPart =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; toolKind: ToolKind; title: string; status: ToolStatus; output?: string }
  | { kind: 'log'; level: 'info' | 'warn' | 'error'; text: string };

/** 会话里的一条消息（三家 CLI 的会话文件都整理成这个样子） */
export interface CliMessage {
  role: 'user' | 'assistant';
  ts?: number;
  model?: string;
  parts: CliPart[];
}

export interface CliTranscript {
  /** cli：从 CLI 自己的会话文件读的；app：AgentCollab 自己记下的（读不到会话文件时）；none：还没有内容 */
  source: 'cli' | 'app' | 'none';
  messages: CliMessage[];
  /** 会话太长，只读了最近的部分 */
  truncated?: boolean;
  /** 会话文件的位置 */
  file?: string;
  /** 补充说明（比如为什么读不到会话文件） */
  note?: string;
  /** 会话窗口里正在处理的那条消息到现在为止的事件（不在 messages 里） */
  live?: RunEvent[];
  /** 编号到这里为止的事件都已经算在里面了（界面只接着用编号更大的实时事件） */
  seq?: number;
}

/** 「历史会话」里的一条：CLI 自己存的会话（在终端里用过的、AgentCollab 之外开的也算） */
export interface CliHistoryItem {
  agent: NativeAgentId;
  sessionId: string;
  /** 会话的工作目录（读不出来时为空） */
  cwd?: string;
  title: string;
  createdAt?: number;
  updatedAt: number;
  /** 会话文件大小（字节） */
  size: number;
  file: string;
  model?: string;
  /** 在终端里交互用的（false：claude -p、codex exec 这类程序调用，包括协作里的调用） */
  interactive: boolean;
  /** 从哪儿开的会话：cli 命令行；desktop 桌面版；sdk 程序调用（读得出来时才有） */
  entry?: 'cli' | 'desktop' | 'sdk' | 'ide';
  /** 已经有窗口在用这个会话 */
  windowId?: string;
}

export interface CliHistoryQuery {
  agent?: NativeAgentId;
  /** 只看这个文件夹里的 */
  cwd?: string;
  /** 按标题、文件夹搜索 */
  text?: string;
  /** 也列出非交互的会话（claude -p、codex exec、协作里的调用） */
  all?: boolean;
  limit?: number;
}

export interface CliHistorySource {
  agent: NativeAgentId;
  /** 找过的目录 */
  dirs: string[];
  found: number;
  note?: string;
}

export interface CliHistoryList {
  items: CliHistoryItem[];
  /** 符合条件的总数（items 可能只是前面一部分） */
  total: number;
  /** 被隐藏的非交互会话有几个 */
  hidden: number;
  sources: CliHistorySource[];
}

/** 路径的最后一段（界面里也要用，不能用 node:path） */
export function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** 窗口的默认标题 */
export function defaultCliTitle(agentName: string, cwd: string): string {
  return `${agentName} · ${baseName(cwd) || cwd}`;
}

/** 一段话的第一行，太长截断（标题、预览用） */
export function firstLine(text: string, max = 48): string {
  const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
