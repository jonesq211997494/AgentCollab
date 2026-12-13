import type { AgentEvent, AgentId, AgentSettings, AgentStatus, PermissionLevel, Usage, UsageLimit } from '../../shared/types';
import type { ProcResult } from '../process';
import type { GuardrailPolicy } from '../../shared/workbench';

export type AgentImageInput = string | { path: string; mimeType?: string };

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  permission: PermissionLevel;
  /** 独立评审：只评估输入材料，不使用工具、外部配置或已有会话。由 RunContext 按参与者编号设置。 */
  independentReview?: boolean;
  model?: string;
  /** 继续之前的会话（由该 CLI 返回的 session id） */
  resumeSessionId?: string;
  /** Pinned ACP: stable group/member identity; never derived from a prompt or display name. */
  pinnedMember?: { groupId: string; memberId: string };
  /** 随提示词透传的本地图片附件（ACP 等支持多模态的驱动会编码发送） */
  images?: AgentImageInput[];
  signal: AbortSignal;
  timeoutMs: number;
  onEvent: (e: AgentEvent) => void;
  settings: AgentSettings;
  env: NodeJS.ProcessEnv;
  /** 在「可改文件」权限下额外允许执行的命令（如验证命令） */
  allowCommands?: string[];
  /** 项目组设置了安全护栏时，这一步的限制（各 driver 尽力落实：Claude 用权限规则、Codex 用沙箱、ACP 在请求权限时拦） */
  guard?: AgentGuard;
}

/** 安全护栏给这一步的限制 */
export interface AgentGuard {
  /** 完整的护栏策略（ACP 逐个操作判断时用） */
  policy: GuardrailPolicy;
  /** 不许跑的命令（前缀：git push、rm、curl…，没法当场问你，一律不让跑） */
  denyCommands: string[];
  /** 命令只放行这些（「仅文档」「代码 + 白名单命令」「严格」模式）；不填就照权限来 */
  onlyCommands?: string[];
  /** 不用「完全放开」的模式：Claude 改用 acceptEdits（只能改项目目录里的文件）、Codex 改用 workspace-write 沙箱 */
  noBypass: boolean;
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
