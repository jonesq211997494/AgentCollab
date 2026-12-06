import type { AgentEvent, AgentId, AgentSettings, AgentStatus, PermissionLevel, Usage, UsageLimit } from '../../shared/types';
import type { ProcResult } from '../process';

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  permission: PermissionLevel;
  model?: string;
  /** 继续之前的会话（由该 CLI 返回的 session id） */
  resumeSessionId?: string;
  signal: AbortSignal;
  timeoutMs: number;
  onEvent: (e: AgentEvent) => void;
  settings: AgentSettings;
  env: NodeJS.ProcessEnv;
  /** 在「可改文件」权限下额外允许执行的命令（如验证命令） */
  allowCommands?: string[];
}

export interface AgentRunResult {
  ok: boolean;
  /** 最终回复（通常是最后一段 assistant 文本） */
  text: string;
  /** 全部 assistant 文本（用于兜底提取 JSON） */
  fullText?: string;
  sessionId?: string;
  usage?: Usage;
  error?: string;
  cancelled?: boolean;
  /** 失败的原因是账号的额度用完了（换个账号或者等额度恢复就能接着做） */
  limit?: UsageLimit;
}

export interface AgentDriver {
  id: AgentId;
  run(o: AgentRunOptions): Promise<AgentRunResult>;
  detect(env: NodeJS.ProcessEnv, settings: AgentSettings): Promise<AgentStatus>;
}

/** 把一行 JSONL 解析成统一事件的解析器 */
export interface StreamParser {
  line(obj: Record<string, unknown>): void;
  /** 非 JSON 行 */
  text(line: string): void;
  finish(proc: ProcResult): AgentRunResult;
}

export interface CliSpec {
  id: AgentId;
  defaultCommand: string;
  buildArgs(o: AgentRunOptions, extra: string[]): string[];
  createParser(emit: (e: AgentEvent) => void): StreamParser;
  /** 检查登录状态：true/false，无法判断返回 null */
  loginCheck?(command: string, env: NodeJS.ProcessEnv): Promise<boolean | null>;
}
