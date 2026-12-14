// 主进程（core）与界面（renderer）共享的类型定义。
import type { CliAttach, CliHistoryList, CliHistoryQuery, CliTranscript, CliWindow, CliWindowInput, CliWindowPatch } from './cli';
import type {
  AttachmentUpload,
  AutomationJob,
  AutomationJobInput,
  AutomationPreview,
  ReviewSnapshot,
  ReviewAction,
  AutomationRunRecord,
  BudgetStatus,
  CageNodeStatus,
  CheckpointRecord,
  DocSearchResult,
  ExportReportResult,
  ExtractedArtifact,
  GitDeliveryResult,
  InboxItem,
  PreviewUrlHint,
  RemoteServerConfig,
  RemoteServerStatus,
  SavedAttachment,
  SlashPromptTemplate,
  SummaryHandoffResult,
  TeamPresetId,
  WeComBotConfigPatch,
  WeComBotStatus,
  WeComSyncResult,
  WorkbenchGroupMeta,
  WorkspaceDiffResult,
  WorkspaceFileItem,
  WorkspaceRule,
} from './workbench';

/**
 * 有原生适配的三家：AgentCollab 直接驱动它们的官方命令行（参数映射、流式解析、登录检测都是专门写的）。
 * 和其他 agent 一样，要你自己添加之后才能用（见 Settings.nativeAgents）。
 */
export type NativeAgentId = 'claude' | 'codex' | 'gemini';
/** 代码里自带驱动的 agent：原生适配的三家，加上离线演示用的 mock */
export type BuiltinAgentId = NativeAgentId | 'mock';
/** agent 的编号：原生适配的三家、mock，或者你添加的 ACP / 命令行 agent（以 x- 开头，见 CustomAgentDef） */
export type AgentId = string;
export const NATIVE_AGENT_IDS: NativeAgentId[] = ['claude', 'codex', 'gemini'];

/** 参与者权限：只读 / 可改文件 / 完全自主（不受限地执行命令） */
export type PermissionLevel = 'read' | 'edit' | 'full';

export type ModeId = 'pipeline' | 'lead' | 'roundtable' | 'arena' | 'council' | 'debate' | 'tdd' | 'review';

export type ToolKind = 'read' | 'search' | 'edit' | 'shell' | 'web' | 'mcp' | 'plan' | 'agent' | 'other';
export type ToolStatus = 'running' | 'done' | 'failed';

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

/** 各 CLI 的输出统一归一化成这几种事件 */
export type AgentEvent =
  | { type: 'session'; sessionId: string; model?: string }
  | { type: 'text'; text: string; delta?: boolean }
  | { type: 'reasoning'; text: string; delta?: boolean }
  | { type: 'tool'; id: string; name: string; kind: ToolKind; title: string; status: ToolStatus; output?: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; text: string };

export interface AgentLocation {
  command: string;
  path: string;
  source: string;
  issue?: string;
}

export interface AgentStatus {
  id: AgentId;
  installed: boolean;
  version?: string;
  path?: string;
  /** true 已登录 / false 未登录 / null 无法判断 */
  loggedIn?: boolean | null;
  detail?: string;
  /** 命令找得到，但启动或握手失败 */
  broken?: boolean;
  missingRuntime?: boolean;
  /** ACP agent 自己报告的名称 */
  title?: string;
  /**
   * ACP agent 自己报告的登录方式。
   * terminal 类型的（要在终端里运行一条命令）带 command（复制用）和 run（在 AgentCollab 里运行用）；
   * 其他的由 AgentCollab 用 ACP 的 authenticate 请求发起，agent 自己打开浏览器完成登录。
   */
  authMethods?: { id: string; name: string; description?: string; command?: string; run?: { args: string[]; env: Record<string, string> } }[];
  /** 你在「登录与 API」里给它配置过密钥（API Key、Token 这类） */
  apiConfigured?: boolean;
}

// ---------------- 账号（一个 CLI 登录几个账号，额度用完时一键换一个继续） ----------------

/** 账号的额度用完了：CLI 的原话、预计什么时候恢复（毫秒时间戳，看得出来的话）、是哪个账号 */
export interface UsageLimit {
  text: string;
  resetsAt?: number;
  /** 哪种额度（Claude Code：five_hour、seven_day 这些） */
  kind?: string;
  accountId?: string;
  /** 会话窗口里打开了「自动换账号」时换成的账号（这条消息用它自动重发了） */
  switchedTo?: string;
}

/** 换账号时会话精简前后的大小（字数；图片按 2000 字算，和 token 数大致成正比） */
export interface CarryStats {
  /** 原来要发给模型的会话内容 */
  before: number;
  /** 带到新账号的 */
  after: number;
  /** 没带过去的工具输出有几条（需要时 agent 重新读取、重新运行） */
  masked: number;
}

export interface AgentAccount {
  /** default 是「默认账号」：CLI 平常用的配置目录（~/.claude 这些），不改环境变量 */
  id: string;
  name: string;
  /** 这个账号自己的配置目录；默认账号没有 */
  dir?: string;
  /** 目录是 AgentCollab 建的（删除账号时可以一起删）；你指定的已有目录不会删 */
  managed?: boolean;
  createdAt: number;
  /** 最近一次额度用完 */
  limit?: { at: number; text: string; resetsAt?: number };
}

export interface AgentAccountView extends AgentAccount {
  isDefault: boolean;
  /** 现在用的就是它 */
  active: boolean;
  /** true 已登录 / false 没登录 / null 看不出来 / 没有这一项：还没查 */
  loggedIn?: boolean | null;
  /** 额度用完了，还没到恢复的时候 */
  limited: boolean;
}

export interface AgentAccountsInfo {
  agent: AgentId;
  /** 能不能分账号（原生适配的 Claude Code、Codex CLI、Gemini CLI 可以） */
  supported: boolean;
  /** 分账号用的环境变量（CLAUDE_CONFIG_DIR、CODEX_HOME、GEMINI_CLI_HOME） */
  dirVar?: string;
  active: string;
  /** 额度用完时自动换到下一个能用的账号（不问你） */
  autoSwitch: boolean;
  /** 换号时精简上下文：较早的、能重新拿到的工具输出不带过去（默认开） */
  lean: boolean;
  accounts: AgentAccountView[];
}

export interface AccountInput {
  name: string;
  /** 用一个已有的配置目录（比如你在终端里用 CLAUDE_CONFIG_DIR=~/.claude-work 登录过的）；不填就新建一个 */
  dir?: string;
  /** 新建的目录里带上默认账号的个人设置（Claude Code：settings.json、CLAUDE.md、agents、commands、skills 这些） */
  copySettings?: boolean;
}

export interface AccountPatch {
  name?: string;
  /** 额度已经恢复了：清掉「额度用完」的记号 */
  clearLimit?: boolean;
}

/** 在 AgentCollab 里登录的一种方式 */
export interface LoginMethod {
  id: string;
  name: string;
  description?: string;
  /**
   * cli：运行这个 agent 自己的登录命令，输出和链接显示在对话框里，要粘贴授权码时也在对话框里粘贴；
   * acp：通过 ACP 的 authenticate 请求，由 agent 自己打开浏览器完成登录。
   */
  kind: 'cli' | 'acp';
  /** 实际运行的命令（显示给你看，也可以复制去终端自己运行） */
  commandLine: string;
  /** 授权页交给 Claude 桌面端打开（桌面端已经登录，点「授权」就行），不在浏览器里登录 */
  desktop?: boolean;
}

/** 「登录与 API」里设置过的一个环境变量。值不会回传给界面 */
export interface SecretVar {
  name: string;
  /** 密钥类的只显示末尾几位；地址、模型这类不敏感的显示全文 */
  hint: string;
  secret: boolean;
  /** 解不开（比如在桌面版里保存、在网页调试模式里读） */
  unreadable?: boolean;
}

/** 原生适配的三家在「API」一栏里预置的字段 */
export interface ApiField {
  /** 环境变量名 */
  name: string;
  label: string;
  placeholder?: string;
  secret: boolean;
  help?: string;
}

export interface AgentAuthInfo {
  id: AgentId;
  methods: LoginMethod[];
  /** 能退出登录（有退出命令的） */
  logoutCommand?: string;
  fields: ApiField[];
  vars: SecretVar[];
  /** 密钥怎么保存：keychain 用系统钥匙串加密；basic 只做了简单混淆（Linux 上没有可用的钥匙串时）；plain 明文（网页调试模式） */
  storage: 'keychain' | 'basic' | 'plain';
  /** 在终端里自己登录的命令（复制用） */
  terminalHint?: string;
}

/** 登录过程中推送给界面的内容 */
export type LoginEvent =
  | { type: 'line'; text: string }
  | { type: 'url'; url: string }
  /** 登录命令在等你输入（比如粘贴授权码） */
  | { type: 'prompt'; text: string }
  /** 「用 Claude 桌面端授权」：授权页交给桌面端打开了（ok），或者没能交过去（error） */
  | { type: 'desktop'; ok: boolean; error?: string }
  | { type: 'end'; ok: boolean; error?: string; status?: AgentStatus };

/**
 * 你自己添加的 agent。
 * - acp：支持 Agent Client Protocol 的工具（Zed、JetBrains 用的开放协议）。能看到工具调用、思考过程，能续接会话，权限由 AgentCollab 把关。
 * - cli：普通命令行。每次调用跑一条命令，把提示词交给它，标准输出就是回复。
 */
export interface CustomAgentDef {
  /** x- 开头，添加时生成，之后不变 */
  id: string;
  name: string;
  kind: 'acp' | 'cli';
  /** 启动命令：可执行文件名（从 PATH 找）或完整路径 */
  command: string;
  args: string[];
  /** 额外的环境变量 */
  env?: Record<string, string>;
  description?: string;
  /** 头像图标（data: URL，来自 ACP 目录） */
  icon?: string;
  /** 主页或文档 */
  website?: string;
  /** 登录说明，展示给你看 */
  login?: string;
  /**
   * 从 ACP 目录添加时：目录里的编号、版本、启动方式。
   * binary 方式时 installDir 是下载解压的位置；local 表示用的是本机已经装好的程序。
   */
  registry?: { id: string; version: string; via: 'npx' | 'uvx' | 'binary' | 'local'; installDir?: string };
  /** 仅 cli：提示词怎么交给命令。stdin 走标准输入（默认）；arg 作为参数（替换 {prompt}，没有占位符就放在最后） */
  promptVia?: 'stdin' | 'arg';
  /** 仅 cli：输出格式。json 时从 resultPath（如 result、response.text）取最终回复 */
  output?: 'text' | 'json';
  resultPath?: string;
  /** 仅 cli：各权限下追加的参数 */
  permArgs?: Partial<Record<PermissionLevel, string[]>>;
  /** 仅 cli：指定了模型时追加的参数，{model} 会换成模型名 */
  modelArgs?: string[];
}

/** 添加或修改自定义 agent 时提交的内容（id 和目录信息由后端管） */
export type CustomAgentInput = Omit<CustomAgentDef, 'id' | 'registry'>;

export type AddAgentInput =
  /** 原生适配的三家之一（要先装好它的命令行，或者用 installAgent 一键安装） */
  | { source: 'native'; id: NativeAgentId; path?: string }
  /** ACP 目录里的 agent；useLocal 时用本机已经装好的程序，不走 npx / 下载 */
  | { source: 'registry'; registryId: string; useLocal?: boolean }
  | { source: 'manual'; def: CustomAgentInput };

/** 原生适配的一家在这台电脑上的情况（「本机」页用） */
export interface NativeCandidate {
  id: NativeAgentId;
  status: AgentStatus;
  /** 已经添加过 */
  added: boolean;
  /** 一键安装时运行的命令 */
  install: string;
}

/** ACP 目录里的 agent 在本机已经装好了：找到的程序和添加后会运行的命令 */
export interface LocalAcpInfo {
  /** 程序的完整路径 */
  path: string;
  /** 添加后运行的命令，如 opencode acp */
  commandLine: string;
  /** 本机的版本（从 npm 全局包里读到时才有） */
  version?: string;
  /** npm：找到了 npm 全局安装的同一个包；path：PATH 里有同名程序（不一定是同一个工具，添加后检测能不能连上） */
  foundBy: 'npm' | 'path';
}

/** ACP 目录（https://agentclientprotocol.com/registry）里的一个 agent，以及它在这台电脑上能不能用 */
export interface AcpRegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  website?: string;
  authors: string[];
  license?: string;
  /** data: URL */
  icon?: string;
  /** 在这台电脑上添加时用的安装方式；为空表示用不了，原因见 unavailable */
  via?: 'npx' | 'uvx' | 'binary';
  /** 安装方式的说明，如 npx -y @augmentcode/auggie@0.37.0 --acp */
  installHint?: string;
  unavailable?: string;
  /** 已经添加过：对应的 agent 编号 */
  addedAs?: string;
  /** 同一个工具在 AgentCollab 里有原生适配（走它的官方命令行） */
  builtin?: NativeAgentId;
  /** 本机已经装好了这个 agent */
  local?: LocalAcpInfo;
}

export interface AcpRegistryView {
  agents: AcpRegistryAgent[];
  fetchedAt?: number;
  /** 拉取失败时的说明；stale 表示用的是上次保存的副本 */
  error?: string;
  stale?: boolean;
}

export interface ParticipantConfig {
  id: string;
  role: string;
  agent: AgentId;
  model?: string;
  permission: PermissionLevel;
  label?: string;
}

export interface RunConfig {
  title?: string;
  task: string;
  mode: ModeId;
  cwd: string;
  participants: ParticipantConfig[];
  options: Record<string, unknown>;
  /** 规划师：开工前写 spec 和协同计划（不设置就没有） */
  planner?: PlannerConfig | null;
  /** 监工：盯着进展、防止跑偏，结束前按 spec 验收（不设置就没有） */
  supervisor?: SupervisorConfig | null;
}

// ---------------- 规划师和监工 ----------------

/** 规划师：每个任务开工前把你的要求写成 spec（目标、范围、验收标准）和协同计划；项目组里还维护项目蓝图。只读，不干活 */
export interface PlannerConfig {
  agent: AgentId;
  model?: string;
  /** 计划先给你过目，你同意了再开工 */
  approve: boolean;
  /** 把蓝图、spec 和进度写进项目文件夹的 .agentcollab/ 目录（方便你和 agent 随时翻看） */
  writeDocs: boolean;
}

/** 监工：盯着任务，发现跑偏、停滞及时纠正；收尾前按 spec 的验收标准逐条验收，没通过就返工。只读，不干活 */
export interface SupervisorConfig {
  agent: AgentId;
  model?: string;
  /** 验收没通过时最多返工几轮（0：只验收、不返工） */
  fixRounds: number;
  /** 一个成员一步做了这么多分钟还没做完，监工去看一眼有没有跑偏；0 表示不看 */
  peekMin: number;
  /** 验收前先运行的检查命令（比如 npm test），可以不填 */
  checkCommand?: string;
}

/**
 * 任务的复杂度，决定监督的力度（简单的少花时间，复杂的多把关）：
 * trivial 只是问问题、聊天，不用计划也不用验收；simple 只验收；standard 每隔一步检查一次；complex 计划先审、每步都检查。
 */
export type TaskComplexity = 'trivial' | 'simple' | 'standard' | 'complex';

/** 验收标准（A1、A2…） */
export interface SpecCriterion {
  id: string;
  text: string;
  /** 怎么验证：运行什么命令、看哪个文件、试什么操作 */
  verify?: string;
}

/** 规划师写的 spec */
export interface TaskSpec {
  /** 一句话目标 */
  goal: string;
  /** 要做的范围 */
  scopeIn: string[];
  /** 不做的（防止越做越多） */
  scopeOut: string[];
  requirements: string[];
  criteria: SpecCriterion[];
  /** 约束：不能改坏的东西、要遵守的约定 */
  constraints: string[];
  /** 规划师做的假设（没问你的地方） */
  assumptions: string[];
  risks: string[];
  /** 要问你的问题；blocking 表示不回答就没法开工 */
  questions: { text: string; blocking: boolean }[];
}

/** 计划里的一步（S1、S2…） */
export interface PlanStep {
  id: string;
  title: string;
  /** 负责的成员编号（自主协同）或角色（预设流程）；认不出时为空 */
  owner?: string;
  /** 负责人的称呼（显示用） */
  ownerName?: string;
  /** 要等哪些步骤做完 */
  dependsOn: string[];
  /** 交付什么 */
  deliverable?: string;
  /** 这一步负责满足的验收标准 */
  criteria: string[];
  /** 重新规划时已经做完的步骤 */
  done?: boolean;
}

/** 验收标准的状态：满足 / 部分满足 / 没满足 / 还看不出 */
export type CriterionStatus = 'met' | 'partial' | 'unmet' | 'unknown';

/**
 * 监工的判断。
 * - 检查进展时：on_track 按计划进行；drifting 跑偏了；stalled 停滞（在原地打转）；blocked 卡住了（需要你或者外部条件）；done 验收标准看起来都满足了。
 * - 审查计划时：approved 计划可行；revise 计划需要修改。
 */
export type SuperviseVerdict = 'on_track' | 'drifting' | 'stalled' | 'blocked' | 'done' | 'approved' | 'revise';

export interface CriterionCheck {
  id: string;
  status: CriterionStatus;
  /** 证据，或者还缺什么 */
  note?: string;
}

export interface OversightIssue {
  severity: 'high' | 'medium' | 'low';
  description: string;
  file?: string;
}

// ---------------- 错误记忆 ----------------

/** 一条错误记忆适用的范围：所有项目，或者只在记下它的那个项目文件夹 */
export type LessonScope = 'global' | 'project';
/** active 生效中；pending 等你确认（开了「新记下的先给我确认」）；off 你停用了 */
export type LessonStatus = 'active' | 'pending' | 'off';
export type LessonSeverity = 'high' | 'medium' | 'low';

/** 在哪儿犯的（项目组的一个任务，或者一次协作） */
export interface LessonSource {
  kind: 'group' | 'run';
  id: string;
  /** 组名或协作的标题 */
  name: string;
  /** 当时的任务（第一行） */
  task: string;
  ts: number;
}

/**
 * 错误记忆：agent 做事时犯过的错和以后怎么避免。所有项目共用一份：
 * 开工前挑相关的几条告诉规划师、监工和成员；任务出过错时由监工总结新的（又犯了的记次数）。
 */
export interface Lesson {
  /** L1、L2…（提示词里也用这个编号） */
  id: string;
  /** 一句话：什么错 */
  title: string;
  /** 犯错的经过（怎么发现的） */
  mistake: string;
  /** 以后怎么做 */
  lesson: string;
  scope: LessonScope;
  /** scope 为 project 时：项目文件夹 */
  project?: string;
  /** 只和这些 agent 有关（某个 agent 自己的毛病）；空表示谁都适用 */
  agents: AgentId[];
  tags: string[];
  severity: LessonSeverity;
  status: LessonStatus;
  /** 每次都参考（排在最前面） */
  pinned: boolean;
  /** 谁记的：监工，或者记录员（没配监工的任务）；user 是以前你自己加的（现在都由 agent 自动记） */
  by: 'supervisor' | 'recorder' | 'user';
  /** 犯过几次 */
  count: number;
  /** 给 agent 参考过几次 */
  uses: number;
  createdAt: number;
  updatedAt: number;
  /** 最近一次犯这个错的时间 */
  lastSeenAt: number;
  lastUsedAt?: number;
  /** 最近几次是在哪儿犯的（新的在前） */
  sources: LessonSource[];
}

/** 修改一条错误记忆时填的内容（错误记忆由 agent 自动记，你可以改、停用、置顶、删除） */
export interface LessonInput {
  title: string;
  mistake?: string;
  lesson: string;
  scope: LessonScope;
  project?: string;
  agents?: AgentId[];
  tags?: string[];
  severity?: LessonSeverity;
  pinned?: boolean;
  status?: LessonStatus;
}

/** 时间线上显示的一条错误记忆（参考了哪些、记下了哪些） */
export interface LessonRef {
  id: string;
  title: string;
  lesson: string;
  scope: LessonScope;
  /** 犯过几次 */
  count: number;
}

export interface MemorySettings {
  /** 任务出过错（验收没通过、跑偏、计划被打回…）时，由监工总结教训记下来 */
  record: boolean;
  /** 开工前挑相关的几条告诉规划师、监工和成员 */
  use: boolean;
  /** 新记下的先给你确认，确认后才会用 */
  confirmNew: boolean;
  /** 每个任务最多给成员参考几条 */
  perTask: number;
}

export type RunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface RunSummary {
  id: string;
  title: string;
  mode: ModeId;
  status: RunStatus;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  participants: { id: string; role: string; agent: AgentId; label?: string; agentName?: string }[];
  error?: string;
}

export interface AskOption {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
}

export type RunEventBody =
  | { type: 'run.start'; config: RunConfig }
  | { type: 'run.status'; status: RunStatus; error?: string }
  | { type: 'phase'; title: string; detail?: string }
  | {
      type: 'turn.start';
      turnId: string;
      pid: string;
      agent: AgentId;
      /** agent 当时的名称（自定义 agent 以后删掉了，记录里也还能显示） */
      agentName?: string;
      model?: string;
      title: string;
      prompt: string;
      cwd: string;
      permission: PermissionLevel;
      /** 失败转移时，记录原本应由哪个 agent 执行 */
      replacing?: AgentId;
      /** 用的哪个账号（这个 agent 登录了几个账号时才记） */
      account?: string;
    }
  | { type: 'turn.event'; turnId: string; pid: string; event: AgentEvent }
  | {
      type: 'turn.end';
      turnId: string;
      pid: string;
      ok: boolean;
      text: string;
      error?: string;
      usage?: Usage;
      durationMs: number;
      sessionId?: string;
      cancelled?: boolean;
      /** 账号的额度用完了（CLI 怎么说的、预计什么时候恢复、是哪个账号） */
      limit?: UsageLimit;
    }
  /** mistake：团队自己的评审、复核打回了工作（监工总结错误记忆时参考） */
  | { type: 'note'; level: 'info' | 'success' | 'warn' | 'error'; text: string; mistake?: boolean }
  | { type: 'ask'; planApproval?: true; askId: string; question: string; detail?: string; options: AskOption[]; allowNote?: boolean }
  | { type: 'answer'; askId: string; choice: string; note?: string }
  | {
      type: 'check';
      checkId: string;
      command: string;
      cwd: string;
      ok: boolean;
      exitCode: number | null;
      output: string;
      durationMs: number;
      label?: string;
    }
  | { type: 'result'; title: string; markdown: string; data?: unknown }
  /**
   * 规划师定的计划。reason：initial 第一次；review 按监工的审查意见改；user 按你的意见改；
   * answers 你回答了规划师的问题；replan 任务停滞或跑偏，重新规划。
   */
  | {
      type: 'plan';
      version: number;
      reason: 'initial' | 'review' | 'user' | 'answers' | 'replan';
      complexity: TaskComplexity;
      /** 规划师对计划的一两句说明 */
      summary: string;
      spec?: TaskSpec;
      steps: PlanStep[];
    }
  /** 监工的检查：review 开工前审查计划；checkpoint 两步之间检查进展；peek 某一步做得太久时看一眼 */
  | {
      type: 'supervise';
      kind: 'review' | 'checkpoint' | 'peek';
      verdict: SuperviseVerdict;
      /** 估计完成了多少（0-100） */
      progress?: number;
      summary: string;
      issues: string[];
      /** 给团队的下一步建议 */
      guidance?: string;
      criteria?: CriterionCheck[];
      /** 连续几次没有进展（到 2 次会重新规划） */
      stall?: number;
    }
  /** 监工的验收：round 第几轮；final 不再返工了（通过了，或者返工轮数用完了） */
  | {
      type: 'acceptance';
      round: number;
      passed: boolean;
      final: boolean;
      summary: string;
      criteria: (CriterionCheck & { text: string })[];
      issues: OversightIssue[];
      /** 验收前运行的检查命令 */
      check?: { command: string; ok: boolean };
    }
  /** 这个任务参考的错误记忆。by：planner 规划师挑的；auto 按相关程度挑的 */
  | { type: 'lessons.used'; by: 'planner' | 'auto'; lessons: LessonRef[] }
  /** 监工总结的错误记忆：added 新记下的；repeated 以前记过、这次又犯了的；pending 新记下的要等你确认才会用 */
  /** by：谁总结的（监工，或者没配监工时的记录员；以前的记录没有这一项，都是监工） */
  | { type: 'lessons.recorded'; added: LessonRef[]; repeated: LessonRef[]; pending: boolean; by?: 'supervisor' | 'recorder' };

export type RunEvent = RunEventBody & { seq: number; ts: number };

export interface AgentSettings {
  /** 自定义可执行文件路径，留空则从 PATH 查找 */
  path?: string;
  /** 默认模型，留空用 CLI 自己的默认值 */
  model?: string;
  /** 额外命令行参数（空格分隔，支持引号） */
  extraArgs?: string;
}

export interface Settings {
  /** 各 agent 的路径、默认模型、额外参数（原生适配的和你添加的都在这里） */
  agents: Record<AgentId, AgentSettings>;
  /** 你添加的原生适配 agent（Claude Code、Codex CLI、Gemini CLI），按添加顺序 */
  nativeAgents: NativeAgentId[];
  /** 你添加的 ACP / 命令行 agent */
  customAgents: CustomAgentDef[];
  maxParallel: number;
  turnTimeoutMin: number;
  worktreeDir?: string;
  showMockAgent: boolean;
  lastCwd?: string;
  /** 关闭窗口后留在托盘里继续运行（用量监控、提醒、悬浮窗照常工作） */
  closeToTray: boolean;
  /** 错误记忆：要不要记、要不要用 */
  memory: MemorySettings;
  /** 员工的成长：任务结束后总结经验、干活时带上自己的经验 */
  growth: GrowthSettings;
}

// ---------------- 员工 ----------------

/** 员工的一项技能：做过的任务越多，经验值越高，等级越高（入门、熟练、精通、专家） */
export interface EmployeeSkill {
  name: string;
  /** 用这项技能做过几个任务 */
  xp: number;
  lastAt: number;
}

/** 在哪个项目组的哪个任务里学到的 */
export interface StaffSource {
  groupId: string;
  group: string;
  task: string;
  ts: number;
}

/** 员工学到的一条经验（做事的门道、这个项目的约定、踩过的坑），之后干活时带着 */
export interface KnowledgeNote {
  /** K1、K2……（每个员工自己编号） */
  id: string;
  text: string;
  /** 属于哪项技能 */
  skill?: string;
  /** global：哪个项目都用得上；project：只在这个项目文件夹（包括子文件夹）里 */
  scope: 'global' | 'project';
  project?: string;
  /** 带着干活的次数 */
  uses: number;
  /** 员工说用上了的次数（总结经验时它说哪几条帮上了忙） */
  helped: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
  source?: StaffSource;
}

/**
 * 员工：公司里的 AI 员工。用一个 agent 干活，可以在不同的项目组里复用；
 * 每做完一个任务总结一次经验，技能越练越熟，慢慢成为专门负责某个方向的人才。
 */
export interface Employee {
  id: string;
  /** 名字（在项目组里 @ 他用的就是这个，所有员工不重名） */
  name: string;
  /** 用哪个 agent 干活 */
  agent: AgentId;
  model?: string;
  /** 岗位，比如「后端工程师」 */
  title?: string;
  /** 主攻方向；不填就按练得最多的技能来定 */
  focus?: string;
  /** 介绍：擅长什么、做事的风格（项目负责人安排工作时参考） */
  intro?: string;
  skills: EmployeeSkill[];
  notes: KnowledgeNote[];
  /** 下一条经验的编号 */
  nextNote: number;
  /** 参与过的任务数 */
  tasks: number;
  createdAt: number;
  updatedAt: number;
  lastWorkAt?: number;
}

export interface EmployeeInput {
  name: string;
  agent: AgentId;
  model?: string;
  title?: string;
  focus?: string;
  intro?: string;
  /** 技能名：原来有的保留经验值，新加的从「入门」开始；修改时没列出来的技能会被删掉 */
  skills?: string[];
}

/** 修改员工：只传要改的部分 */
export type EmployeePatch = Partial<EmployeeInput>;

export interface KnowledgeInput {
  text?: string;
  skill?: string;
  scope?: 'global' | 'project';
  project?: string;
}

export interface GrowthSettings {
  /** 任务结束后，参与的员工各自总结学到的经验（每人多一次调用） */
  learn: boolean;
  /** 干活时带上和这次任务相关的经验 */
  use: boolean;
  /** 每次最多带几条 */
  perTask: number;
}

/** 保存设置时只需传入要修改的部分（添加、删除 agent 走 addAgent / updateAgent / removeAgent） */
export type SettingsPatch = Omit<Partial<Settings>, 'agents' | 'customAgents' | 'nativeAgents'> & { agents?: Record<AgentId, AgentSettings> };

export interface FolderInfo {
  path: string;
  exists: boolean;
  isDir: boolean;
  isGit: boolean;
  root?: string;
  branch?: string | null;
  dirty?: boolean;
  head?: string | null;
}

// ---------------- 项目组 ----------------

/**
 * 项目组的协同方式。
 * - smart：智能选择。每个任务开工前，项目负责人按这次的要求和组里的人，选一种最合适的方式（自主协同或者某个预设流程）并分好角色。
 * - auto：自主协同。负责人（组里的一个成员，也叫主持）每一步决定谁来做、做什么，成员配合，做完由负责人总结。
 * - 其余是预设流程：每个任务按这个协作模式跑一遍（和「协同运行」里的一样）。
 */
export type GroupStyle = 'smart' | 'auto' | ModeId;
/** 一个任务实际用的协同方式（智能选择选出来的，或者你指定的） */
export type TaskStyle = 'auto' | ModeId;

export interface GroupMember {
  /** 组里的编号（m1、m2…），创建后不变 */
  id: string;
  /** 是哪个员工（agent、模型、称呼都跟着员工走） */
  employeeId?: string;
  agent: AgentId;
  model?: string;
  permission: PermissionLevel;
  /** 组里的称呼（留空用 agent 名称） */
  label?: string;
  /** 预设流程：担任的角色（协作模式里的角色） */
  role?: string;
  /** 自主协同：职责（比如「负责后端和数据库」），主持安排工作时参考 */
  duty?: string;
}

/** 汇报员：专门向你汇报进展的 agent。只读，不参与干活 */
export interface GroupReporter {
  agent: AgentId;
  model?: string;
  /** 每有成员完成一步就汇报（挨得近的合并成一次） */
  onStep: boolean;
  /** 干活时每隔几分钟汇报一次；0 表示不定时 */
  everyMin: number;
}

export interface RecoveryView {
  damaged?: true;
  revision: string;
  taskId: string;
  step: number;
  blocked?: string;
  assignments: {pid: string; name: string; instruction: string; state: 'pending' | 'uncertain' | 'done' | 'skipped'}[];
}
export type RecoveryCommand = {action:'inspect'} | {action:'discard'; revision:string; confirmed:true} |
  {action:'resume'; revision:string; confirmed:true; skipUncertain:string[]};

export interface GroupConfig {
  smartScheduling?: boolean;
  checkpoint?: boolean;
  reviewerId?: string;
  name: string;
  /** 项目文件夹：成员在这里读写代码 */
  cwd: string;
  /** 项目说明：项目背景、目标、约定，每次都会告诉成员 */
  goal?: string;
  style: GroupStyle;
  members: GroupMember[];
  /** 自主协同：主持（成员编号） */
  coordinator?: string;
  /** 预设流程：协作模式的选项；自主协同：maxSteps 等。都可以有 failover */
  options: Record<string, unknown>;
  /** 不设置就没有汇报员（界面上照样能看到实时状态） */
  reporter?: GroupReporter | null;
  /** 规划师：每个交给全组的任务开工前写 spec 和协同计划，维护项目蓝图（不设置就没有） */
  planner?: PlannerConfig | null;
  /** 监工：盯着任务防止跑偏，收尾前验收（不设置就没有） */
  supervisor?: SupervisorConfig | null;
}

/** 项目蓝图：项目的全貌（目标、架构、约定、里程碑、关键决定），规划师每次规划时更新，你也可以自己改 */
export interface GroupBlueprint {
  markdown: string;
  version: number;
  updatedAt: number;
  by: 'planner' | 'user';
}

/** idle：空闲；running：有任务在做；waiting：在等你回复或决定 */
export type GroupStatus = 'idle' | 'running' | 'waiting';

export interface GroupSummary {
  id: string;
  name: string;
  cwd: string;
  style: GroupStyle;
  status: GroupStatus;
  createdAt: number;
  updatedAt: number;
  members: { id: string; agent: AgentId; name: string; employeeId?: string }[];
  reporter?: { agent: AgentId; name: string };
  planner?: { agent: AgentId; name: string };
  supervisor?: { agent: AgentId; name: string };
  /** 最近一条动态（列表里显示） */
  preview?: string;
  /** 排队等处理的消息条数 */
  queued: number;
}

export interface GroupDetail {
  summary: GroupSummary;
  config: GroupConfig;
  events: GroupEvent[];
  /** 项目蓝图（还没有时为空） */
  blueprint?: GroupBlueprint;
}

export type GroupTaskState = 'start' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/**
 * 项目组的事件流：agent 回合、提示、提问、验证命令、结果和运行记录里的一样，另外加上：
 * 项目组设置、你发的消息、任务的开始和结束、主持的安排。
 */
/** 项目组里一条消息不是你亲自发的：CEO 替你交代的，或者定时巡检到点交下来的 */
export type MessageSource = { kind: 'ceo'; name: string } | { kind: 'automation'; name: string };

export type GroupEventBody =
  | Exclude<RunEventBody, { type: 'run.start' } | { type: 'run.status' }>
  | { type: 'group.config'; config: GroupConfig; reason: 'created' | 'updated' }
  /**
   * 你在项目组里发的消息；mentions 是 @ 到的成员编号（汇报员是 reporter）；style 是你给这个任务指定的协同方式。
   * from：不是你亲自发的——CEO 替你交给这个组的任务（name 是 CEO 的称呼），或者定时巡检到点交下来的（name 是巡检的名字）。
   * context：随消息一起交给 agent、但不显示在你的消息里的内容（匹配到的目录规则）；rules 是这些规则的文件名。
   * cwd：这条消息的任务在哪个文件夹里做（定时巡检的独立 worktree），不填就是项目组的文件夹
   */
  | {
      type: 'group.message';
      msgId: string;
      text: string;
      mentions: string[];
      style?: GroupStyle;
      from?: MessageSource;
      context?: string;
      rules?: string[];
      cwd?: string;
    }
  /**
   * kind：task 交给全组按协同方式处理；direct 只让 @ 到的成员回复。
   * accepted：有监工时，任务结束时验收通过了没有（没验收就没有这一项）。msgIds：开始时，这个任务处理的是哪几条消息
   */
  | {
      type: 'group.task';
      taskId: string;
      state: GroupTaskState;
      kind: 'task' | 'direct';
      title: string;
      style?: GroupStyle;
      error?: string;
      accepted?: boolean;
      review?: { verdict: 'approved' | 'needs_changes' | 'unknown'; summary: string };
      resumedFrom?: string;
      msgIds?: string[];
    }
  /** 项目蓝图更新了：规划师规划时改的，或者你自己改的 */
  | { type: 'group.blueprint'; markdown: string; version: number; by: 'planner' | 'user' }
  /**
   * 这个任务用哪种协同方式：agent 智能选的（by agent），你指定的（user），
   * 组里的人只够用自主协同（only），智能选择没选成、退回自主协同（fallback）。roles：预设流程里谁担任什么角色（成员编号 → 角色）
   */
  | { type: 'group.style'; taskId: string; style: TaskStyle; by: 'agent' | 'user' | 'only' | 'fallback'; reason?: string; roles?: Record<string, string> }
  /** 员工总结了这次学到的：新的经验、练到的技能（xp 是现在的，before 是之前的）、说帮上了忙的旧经验 */
  | {
      type: 'staff.growth';
      pid: string;
      employeeId: string;
      name: string;
      notes: { id: string; text: string; skill?: string }[];
      skills: { name: string; xp: number; before: number }[];
      helped: string[];
    }
  /** 自主协同里主持的决定：安排成员（assign）、问你（ask）、收尾（finish） */
  | {
      type: 'group.decision';
      taskId: string;
      step: number;
      action: 'assign' | 'ask' | 'finish';
      say?: string;
      assignments?: { pid: string; instruction: string }[];
      parallel?: boolean;
      question?: string;
    };

export type GroupEvent = GroupEventBody & { seq: number; ts: number };

/** 项目组发给你的提示：进展汇报、汇报员回答了你的问题、在等你回复、任务完成、任务没有完成、监工发现任务跑偏或者停滞 */
export type GroupNoticeLevel = 'report' | 'answer' | 'ask' | 'done' | 'failed' | 'alert';

// ---------------- CEO ----------------

/** CEO 招人：auto 需要时直接招；ask 先问你（你点了同意才招） */
export type CeoHirePolicy = 'auto' | 'ask';

/** CEO 的设置（整个公司只有一个 CEO） */
export interface CeoConfig {
  /** 称呼（对话里、它交给项目组的任务上显示的名字） */
  name: string;
  /** 用哪个 agent 思考（只读，不改文件） */
  agent: AgentId;
  model?: string;
  /** 经营方针：你希望 CEO 怎么管（用人偏好、成本、汇报习惯……），每次都会告诉它 */
  guidance?: string;
  hire: CeoHirePolicy;
  /** 公司最多多少员工：CEO 招人不会超过这个数 */
  maxStaff: number;
  /** 交给项目组的任务结束后，CEO 主动向你汇报结果（关掉的话只在对话里记一笔） */
  report: boolean;
}

/** idle：空闲；running：在想、在安排；waiting：有提议等你批准 */
export type CeoStatus = 'idle' | 'running' | 'waiting';

export interface CeoSummary {
  board?: import('./ceoBoard').BoardItem[];
  /** 还没任命时为空 */
  config?: CeoConfig;
  status: CeoStatus;
  /** 等 CEO 处理的事（处理上一件事时你又说的话、项目组交回来的结果） */
  queued: number;
  /** 等你批准的提议（招聘、解聘） */
  pending: number;
  /** CEO 交给项目组、还没做完的任务 */
  delegated: number;
  /** 这些任务各是什么（started：组里已经开始做了，否则还在排队） */
  tasks: CeoTaskBrief[];
  updatedAt: number;
  /** 最近一条动态 */
  preview?: string;
}

/** CEO 交给项目组、还没做完的一个任务 */
export interface CeoTaskBrief {
  groupId: string;
  group: string;
  title: string;
  started: boolean;
  ts: number;
}

export interface CeoDetail {
  summary: CeoSummary;
  events: CeoEvent[];
}

/**
 * CEO 能做的事：招聘、组建项目组、调人进组、调出项目组、给项目组安排任务、调整员工的岗位和技能、解聘（要你批准）、
 * 查看某个项目组的进展或者某个员工的资料
 */
export type CeoActionType = 'hire' | 'create_team' | 'add_to_team' | 'remove_from_team' | 'assign' | 'update_employee' | 'fire' | 'look';

/** CEO 要招的人（等你批准时也是这些） */
export interface CeoHireInput {
  name: string;
  agent: AgentId;
  model?: string;
  title?: string;
  focus?: string;
  intro?: string;
  skills?: string[];
}

/** CEO 处理的一件事是怎么来的：你的消息、项目组做完了交给它的任务、你批准或拒绝了它的提议 */
export type CeoTrigger = 'message' | 'team' | 'decision';

export type CeoTurnState = 'start' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/** CEO 的对话记录：agent 回合、提示、提问和项目组一样，另外加上下面这些 */
export type CeoEventBody =
  | Exclude<RunEventBody, { type: 'run.start' } | { type: 'run.status' }>
  | { type: 'ceo.config'; config: CeoConfig; reason: 'created' | 'updated' }
  /** 你对 CEO 说的话 */
  | { type: 'ceo.message'; msgId: string; text: string; boardIds?: string[]; planOnly?: boolean }
  | { type: 'ceo.board'; items: import('./ceoBoard').BoardItem[] }
  | { type: 'ceo.link'; id: string; task: import('./ceoBoard').BoardTask }
  | { type: 'ceo.started'; msgId: string }
  /** CEO 开始、结束处理一件事 */
  | { type: 'ceo.turn'; turnKey: string; state: CeoTurnState; trigger: CeoTrigger; title: string; error?: string }
  /** CEO 对你说的话 */
  | { type: 'ceo.reply'; text: string }
  /** CEO 做了的事（做成了或者没做成）：text 一句话说明；employeeId、groupId 方便在界面上点过去；detail 是查看到的内容 */
  | { type: 'ceo.action'; action: CeoActionType; ok: boolean; text: string; error?: string; employeeId?: string; groupId?: string; detail?: string }
  /** CEO 想做、得先等你批准的事 */
  | { type: 'ceo.proposal'; proposalId: string; action: 'hire' | 'fire'; text: string; reason?: string; hire?: CeoHireInput; employeeId?: string }
  /** 你批准或者拒绝了提议；批准时 ok 是做成了没有 */
  | { type: 'ceo.decision'; proposalId: string; approved: boolean; ok?: boolean; error?: string; employeeId?: string; note?: string }
  /** CEO 交给项目组的任务：做完了、没做成、被停止、被中断，或者组里在等你回复 */
  | {
      type: 'ceo.team';
      groupId: string;
      group: string;
      /** CEO 交下去的那条消息（重启后据此认出已经记过结果的） */
      msgId?: string;
      taskId?: string;
      title: string;
      state: 'done' | 'failed' | 'cancelled' | 'interrupted' | 'waiting';
      /** 结果的摘要、出错的原因，或者组里问你的问题 */
      text?: string;
      accepted?: boolean;
    };

export type CeoEvent = CeoEventBody & { seq: number; ts: number };

/** CEO 发给你的提示：它回复了、有提议等你批准（或者项目组在等你回复）、交给项目组的任务做完了、没做成 */
export type CeoNoticeLevel = 'reply' | 'ask' | 'done' | 'failed';

/** 暴露给界面的后端接口（Electron 走 IPC，网页调试模式走 WebSocket） */
export interface CollabApi {
  getAgents(refresh?: boolean): Promise<AgentStatus[]>;
  getSettings(): Promise<Settings>;
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  listRuns(): Promise<RunSummary[]>;
  getRunEvents(runId: string): Promise<RunEvent[]>;
  startRun(config: RunConfig): Promise<string>;
  cancelRun(runId: string): Promise<void>;
  answer(runId: string, askId: string, choice: string, note?: string): Promise<void>;
  deleteRun(runId: string): Promise<void>;
  inspectFolder(path: string): Promise<FolderInfo>;
  /** ACP 目录（会缓存；refresh 时重新拉取），带上每个 agent 在本机是否已经装好 */
  getAcpRegistry(refresh?: boolean): Promise<AcpRegistryView>;
  /** 检测原生适配的三家在本机装了没有、登录了没有（不管添加了没有） */
  scanNativeAgents(refresh?: boolean): Promise<NativeCandidate[]>;
  /** 添加 agent：原生适配的、ACP 目录里的（需要时下载安装）或手动填写的 */
  addAgent(input: AddAgentInput): Promise<Settings>;
  /** 一键安装原生适配的一家（npm install -g），装好后添加；过程中推送 agentInstall */
  installAgent(id: NativeAgentId): Promise<Settings>;
  updateAgent(id: string, def: CustomAgentInput): Promise<Settings>;
  /** 删除 agent（不会卸载它的命令行）；从 ACP 目录下载的文件一起删掉 */
  removeAgent(id: string): Promise<Settings>;
  /** 一个 agent 的登录方式和设置过的密钥（只有掩码，不含值） */
  getAgentAuth(id: AgentId): Promise<AgentAuthInfo>;
  /** 设置或删除（值为 null）环境变量，加密保存，只在运行这个 agent 时传给它 */
  setAgentSecrets(id: AgentId, patch: Record<string, string | null>): Promise<AgentAuthInfo>;
  /** 开始登录，返回这次登录的编号；过程中推送 login。accountId：给哪个账号登录（不传就是现在用的） */
  startLogin(id: AgentId, methodId: string, accountId?: string): Promise<string>;
  /** 把一行文字（比如授权码）交给正在运行的登录命令 */
  loginInput(loginId: string, text: string): Promise<void>;
  cancelLogin(loginId: string): Promise<void>;
  /** 退出登录（运行 agent 自己的退出命令），返回重新检测的结果；accountId：退出哪个账号（不传就是现在用的） */
  logoutAgent(id: AgentId, accountId?: string): Promise<AgentStatus>;
  /** 这个 agent 登录的几个账号（带登录状态、额度用完没有） */
  getAccounts(id: AgentId): Promise<AgentAccountsInfo>;
  /** 加一个账号（新建配置目录，之后在「登录与 API」里给它登录） */
  addAccount(id: AgentId, input: AccountInput): Promise<AgentAccountsInfo>;
  /** 改名字、清掉「额度用完」的记号 */
  updateAccount(id: AgentId, accountId: string, patch: AccountPatch): Promise<AgentAccountsInfo>;
  /** 删掉账号；deleteDir：连它的配置目录（登录信息、会话记录）一起删（只删 AgentCollab 建的） */
  removeAccount(id: AgentId, accountId: string, deleteDir?: boolean): Promise<AgentAccountsInfo>;
  /** 换成这个账号：之后的调用都用它（正在做的那一步做完才换） */
  switchAccount(id: AgentId, accountId: string): Promise<AgentAccountsInfo>;
  /** autoSwitch：额度用完时自动换；lean：换号时精简上下文 */
  setAccountOptions(id: AgentId, options: { autoSwitch?: boolean; lean?: boolean }): Promise<AgentAccountsInfo>;
  listGroups(): Promise<GroupSummary[]>;
  /** 项目组的设置和全部事件 */
  getGroup(groupId: string): Promise<GroupDetail>;
  /** 建一个项目组，返回编号 */
  createGroup(config: GroupConfig): Promise<string>;
  /** 改项目组设置（组里有任务在做时不能改） */
  updateGroup(groupId: string, config: GroupConfig): Promise<GroupSummary>;
  /** 删除项目组和它的聊天记录（不会动项目文件夹） */
  deleteGroup(groupId: string): Promise<void>;
  /**
   * 在项目组里发消息：不 @ 人就是交给全组的任务；@ 了成员只让他们回复；@ 汇报员是问进展。
   * style：这个任务用哪种协同方式（不传就按项目组的设置）
   */
  sendGroupMessage(groupId: string, text: string, mentions?: string[], style?: GroupStyle): Promise<void>;
  /** 停止正在做的任务（排队的消息也不再处理） */
  cancelGroupTask(groupId: string): Promise<void>;
  /** 回答预设流程里需要你决定的问题 */
  answerGroup(groupId: string, askId: string, choice: string, note?: string): Promise<void>;
  /** 让汇报员现在汇报一次 */
  requestGroupReport(groupId: string): Promise<void>;
  /** 修改项目蓝图（规划师下次规划时以你改的为准） */
  saveGroupBlueprint(groupId: string, markdown: string): Promise<GroupBlueprint>;
  /** 员工（公司的花名册，所有项目组共用） */
  listEmployees(): Promise<Employee[]>;
  /** 招聘一个员工 */
  createEmployee(input: EmployeeInput): Promise<Employee>;
  /** 改员工的资料；改名字、换 agent 会同步到他所在的项目组（他在干活时不能改这几项） */
  updateEmployee(id: string, patch: EmployeePatch): Promise<Employee>;
  /** 删除员工（还在项目组里时不能删） */
  deleteEmployee(id: string): Promise<void>;
  /** 修改员工的一条经验 */
  updateEmployeeNote(id: string, noteId: string, patch: KnowledgeInput): Promise<Employee>;
  deleteEmployeeNote(id: string, noteId: string): Promise<Employee>;
  /** CEO（还没任命时 summary.config 为空）和你们的对话记录 */
  getCeo(): Promise<CeoDetail>;
  /** 任命 CEO，或者改它的设置（它正在处理事情时不能换 agent） */
  setupCeo(config: CeoConfig): Promise<CeoSummary>;
  /** 对 CEO 说话 */
  sendCeoMessage(text: string): Promise<void>;
  updateCeoBoard(command: import('./ceoBoard').BoardCommand): Promise<void>;
  /** 让 CEO 停下手上的事（已经交给项目组的任务不受影响，要停去项目组里停） */
  cancelCeo(): Promise<void>;
  /** 批准或者拒绝 CEO 的提议（招聘、解聘） */
  decideCeoProposal(proposalId: string, approve: boolean, note?: string): Promise<void>;
  /** 回答 CEO 处理事情时问你的问题（比如额度用完了要不要换账号） */
  answerCeo(askId: string, choice: string, note?: string): Promise<void>;
  /** 错误记忆（所有项目共用；都由 agent 自动记，界面上只能浏览和修改） */
  listLessons(): Promise<Lesson[]>;
  /** 修改一条（也用来确认、停用、置顶） */
  updateLesson(id: string, patch: Partial<LessonInput>): Promise<Lesson>;
  deleteLesson(id: string): Promise<void>;
  /** 「CLI」一栏的窗口（每个窗口是 agent 的一个会话） */
  listCliWindows(): Promise<CliWindow[]>;
  /** 新开一个窗口；sessionId 是「历史会话」里的会话时接着它（已经有窗口在用就返回那个窗口） */
  createCliWindow(input: CliWindowInput): Promise<CliWindow>;
  updateCliWindow(id: string, patch: CliWindowPatch): Promise<CliWindow>;
  /** 删掉窗口：结束它的终端，删掉 AgentCollab 记下的屏幕和消息（CLI 自己的会话文件不动） */
  deleteCliWindow(id: string): Promise<void>;
  /** 打开终端：CLI 没在运行就启动它（有会话编号就接着那个会话） */
  cliStart(id: string, cols: number, rows: number): Promise<CliAttach>;
  /** 终端现在的屏幕（正在运行的，或者上次关掉时存下的） */
  cliAttach(id: string): Promise<CliAttach>;
  /** 你在终端里敲的键 */
  cliInput(id: string, data: string): Promise<void>;
  cliResize(id: string, cols: number, rows: number): Promise<void>;
  /** 结束终端里的 CLI（会话已经存在 CLI 里，之后能接着聊） */
  cliStop(id: string): Promise<void>;
  /** 会话窗口：发一条消息（CLI 用非交互的方式接着同一个会话回答） */
  cliSend(id: string, text: string): Promise<void>;
  /** 停止会话窗口里正在处理的消息 */
  cliCancel(id: string): Promise<void>;
  /** 窗口的会话记录：从 CLI 自己的会话文件读；读不到时用 AgentCollab 记下的 */
  getCliTranscript(id: string): Promise<CliTranscript>;
  /** 历史会话：三家 CLI 自己存的会话（AgentCollab 之外开的也有） */
  listCliHistory(query?: CliHistoryQuery): Promise<CliHistoryList>;
  /** 一个历史会话的内容（打开之前先看看） */
  getCliHistorySession(agent: NativeAgentId, sessionId: string): Promise<CliTranscript>;
  // ---- V1/V2/V3 通用工作台（编程 + 科研/文档） ----
  wbListCheckpoints(groupId: string): Promise<CheckpointRecord[]>;
  wbCreateCheckpoint(groupId: string, label: string, turnId?: string): Promise<CheckpointRecord>;
  wbGetDiff(groupId: string, baseCheckpointId?: string): Promise<WorkspaceDiffResult>;
  wbRevertCheckpoint(groupId: string, checkpointId: string): Promise<{ ok: boolean; restoredRef: string; backupCheckpointId: string }>;
  wbCommitChanges(groupId: string, message: string): Promise<GitDeliveryResult>;
  wbCreatePr(groupId: string, opts: { title: string; body?: string; draft?: boolean }): Promise<GitDeliveryResult>;
  wbListFiles(cwd: string, query?: string, limit?: number): Promise<WorkspaceFileItem[]>;
  wbListSlashPrompts(cwd?: string): Promise<SlashPromptTemplate[]>;
  wbSaveAttachment(groupId: string, upload: AttachmentUpload): Promise<SavedAttachment>;
  wbExportReport(groupId: string, format: 'markdown' | 'html', saveToDisk?: boolean): Promise<ExportReportResult>;
  wbBuildSummaryHandoff(groupId: string): Promise<SummaryHandoffResult>;
  wbOpenExternalApp(cwd: string, app: 'explorer' | 'vscode' | 'cursor' | 'terminal'): Promise<{ ok: boolean; message?: string }>;
  wbGetGroupMeta(groupId: string): Promise<WorkbenchGroupMeta>;
  wbSaveGroupMeta(groupId: string, patch: Partial<WorkbenchGroupMeta>): Promise<WorkbenchGroupMeta>;
  wbGetBudgetStatus(groupId: string): Promise<BudgetStatus>;
  wbListRules(cwd: string, activePaths?: string[]): Promise<WorkspaceRule[]>;
  wbSaveRule(cwd: string, input: { name: string; description: string; globs: string[]; alwaysApply: boolean; body: string }): Promise<WorkspaceRule>;
  wbDeleteRule(cwd: string, name: string): Promise<void>;
  wbGetArtifacts(groupId: string): Promise<{ artifacts: ExtractedArtifact[]; previewUrls: PreviewUrlHint[] }>;
  wbSaveArtifact(groupId: string, artifact: ExtractedArtifact, filename?: string): Promise<{ path: string }>;
  wbGetCageStatus(cwd?: string, live?: boolean, force?: boolean): Promise<CageNodeStatus>;
  wbOpenCageView(view: 'collab' | 'accounts' | 'storage', projectDir?: string): Promise<{ ok: boolean; url: string; error?: string }>;
  wbHireTeamPreset(presetId: TeamPresetId): Promise<Employee[]>;
  wbSearchDocs(cwd: string, query: string, opts?: { limit?: number; extFilter?: string[] }): Promise<DocSearchResult>;
  wbListAutomations(): Promise<AutomationJob[]>;
  wbCreateAutomation(input: AutomationJobInput): Promise<AutomationJob>;
  wbUpdateAutomation(id: string, patch: Partial<AutomationJobInput>): Promise<AutomationJob>;
  wbDeleteAutomation(id: string): Promise<void>;
  wbRunAutomationNow(id: string): Promise<AutomationRunRecord>;
  wbListAutomationRuns(limit?: number): Promise<AutomationRunRecord[]>;
  wbPreviewAutomationRun(runId: string): Promise<AutomationPreview>;
  wbDecideAutomationRun(runId: string, decision: ReviewAction, expected: ReviewSnapshot): Promise<AutomationRunRecord>;
  wbGetRemoteStatus(): Promise<RemoteServerStatus>;
  wbStartRemote(override?: Partial<RemoteServerConfig>): Promise<RemoteServerStatus>;
  wbStopRemote(): Promise<RemoteServerStatus>;
  wbRotateRemoteToken(): Promise<RemoteServerStatus>;
  wbGetWeComStatus(): Promise<WeComBotStatus>;
  wbSaveWeComConfig(patch: WeComBotConfigPatch): Promise<WeComBotStatus>;
  wbStartWeCom(): Promise<WeComBotStatus>;
  wbStopWeCom(): Promise<WeComBotStatus>;
  wbBindWeComChat(chatId: string, groupId: string | null): Promise<WeComBotStatus>;
  wbTestWeComPush(chatId?: string, text?: string): Promise<{ ok: boolean; error?: string }>;
  wbSyncWeComGroups(opts?: { groupId?: string; replayHistory?: boolean }): Promise<WeComSyncResult>;
  wbReplayWeComHistory(groupId: string, opts?: { chatId?: string; count?: number }): Promise<{ ok: boolean; count: number; error?: string }>;
  wbGetWeComEgressIp(viaCageSsh?: boolean): Promise<{ ok: boolean; ip?: string; source: 'cage-config' | 'cage-ssh' | 'direct'; error?: string }>;
  wbListInbox(): Promise<InboxItem[]>;
}

export const API_METHODS: (keyof CollabApi)[] = [
  'getAgents',
  'getSettings',
  'saveSettings',
  'listRuns',
  'getRunEvents',
  'startRun',
  'cancelRun',
  'answer',
  'deleteRun',
  'inspectFolder',
  'getAcpRegistry',
  'scanNativeAgents',
  'addAgent',
  'installAgent',
  'updateAgent',
  'removeAgent',
  'getAgentAuth',
  'setAgentSecrets',
  'startLogin',
  'loginInput',
  'cancelLogin',
  'logoutAgent',
  'getAccounts',
  'addAccount',
  'updateAccount',
  'removeAccount',
  'switchAccount',
  'setAccountOptions',
  'listGroups',
  'getGroup',
  'createGroup',
  'updateGroup',
  'deleteGroup',
  'sendGroupMessage',
  'cancelGroupTask',
  'answerGroup',
  'requestGroupReport',
  'saveGroupBlueprint',
  'listEmployees',
  'createEmployee',
  'updateEmployee',
  'deleteEmployee',
  'updateEmployeeNote',
  'deleteEmployeeNote',
  'getCeo',
  'setupCeo',
  'sendCeoMessage',
  'updateCeoBoard',
  'cancelCeo',
  'decideCeoProposal',
  'answerCeo',
  'listLessons',
  'updateLesson',
  'deleteLesson',
  'listCliWindows',
  'createCliWindow',
  'updateCliWindow',
  'deleteCliWindow',
  'cliStart',
  'cliAttach',
  'cliInput',
  'cliResize',
  'cliStop',
  'cliSend',
  'cliCancel',
  'getCliTranscript',
  'listCliHistory',
  'getCliHistorySession',
  'wbListCheckpoints',
  'wbCreateCheckpoint',
  'wbGetDiff',
  'wbRevertCheckpoint',
  'wbCommitChanges',
  'wbCreatePr',
  'wbListFiles',
  'wbListSlashPrompts',
  'wbSaveAttachment',
  'wbExportReport',
  'wbBuildSummaryHandoff',
  'wbOpenExternalApp',
  'wbGetGroupMeta',
  'wbSaveGroupMeta',
  'wbGetBudgetStatus',
  'wbListRules',
  'wbSaveRule',
  'wbDeleteRule',
  'wbGetArtifacts',
  'wbSaveArtifact',
  'wbGetCageStatus',
  'wbOpenCageView',
  'wbHireTeamPreset',
  'wbSearchDocs',
  'wbListAutomations',
  'wbCreateAutomation',
  'wbUpdateAutomation',
  'wbDeleteAutomation',
  'wbRunAutomationNow',
  'wbListAutomationRuns',
  'wbPreviewAutomationRun',
  'wbDecideAutomationRun',
  'wbGetRemoteStatus',
  'wbStartRemote',
  'wbStopRemote',
  'wbRotateRemoteToken',
  'wbGetWeComStatus',
  'wbSaveWeComConfig',
  'wbStartWeCom',
  'wbStopWeCom',
  'wbBindWeComChat',
  'wbTestWeComPush',
  'wbSyncWeComGroups',
  'wbReplayWeComHistory',
  'wbGetWeComEgressIp',
  'wbListInbox',
];

/** 后端主动推送给界面的消息 */
export type PushMessage =
  | { kind: 'events'; runId: string; events: RunEvent[] }
  | { kind: 'run'; summary: RunSummary }
  | { kind: 'runDeleted'; runId: string }
  /** 某个 agent 检测完成（检测很慢的 agent 不必等其他的） */
  | { kind: 'agentStatus'; status: AgentStatus }
  /** 一键安装的输出（一行一条） */
  | { kind: 'agentInstall'; id: AgentId; line: string }
  /** 登录过程：输出、链接、等待输入、结束 */
  | { kind: 'login'; loginId: string; agent: AgentId; event: LoginEvent }
  /** 账号变了：加了、删了、换了、登录了、额度用完了 */
  | { kind: 'accounts'; info: AgentAccountsInfo }
  | { kind: 'groupEvents'; groupId: string; events: GroupEvent[] }
  | { kind: 'group'; summary: GroupSummary }
  | { kind: 'groupDeleted'; groupId: string }
  /** 值得告诉你的事：汇报员的汇报、需要你回复、任务结束。桌面版在窗口不在前台时发系统通知 */
  | { kind: 'groupNotice'; groupId: string; title: string; body: string; level: GroupNoticeLevel }
  /** 打开某个项目组（点了系统通知时） */
  | { kind: 'showGroup'; groupId: string }
  /** CEO 的对话记录有新事件 */
  | { kind: 'ceoEvents'; events: CeoEvent[] }
  /** CEO 的状态变了（任命、开始或做完一件事、有提议等你批准） */
  | { kind: 'ceo'; summary: CeoSummary }
  /** CEO 回复了、有事等你批准、交给项目组的任务结束了。桌面版在窗口不在前台时发系统通知 */
  | { kind: 'ceoNotice'; title: string; body: string; level: CeoNoticeLevel }
  /** 打开 CEO 那一栏（点了 CEO 的系统通知时） */
  | { kind: 'showCeo' }
  /** 错误记忆有变化（监工记下了新的、你改了）：全部重发；added 是这次新记下的条数 */
  | { kind: 'lessons'; lessons: Lesson[]; added: number }
  /** 员工有变化（招聘、改资料、总结了经验）：全部重发；levelUps 是这次升了级的技能 */
  | { kind: 'employees'; employees: Employee[]; levelUps?: { employeeId: string; name: string; skill: string; level: string }[] }
  /** CLI 窗口有变化：新建、改名、终端启动或退出、会话窗口开始或结束处理消息 */
  | { kind: 'cliWindow'; window: CliWindow }
  | { kind: 'cliWindowDeleted'; id: string }
  /** 终端的输出（每个窗口的 seq 依次加一） */
  | { kind: 'cliData'; id: string; gen: number; seq: number; data: string }
  /** 会话窗口里的消息事件（和协作运行里 agent 回合的事件一样） */
  | { kind: 'cliEvents'; id: string; events: RunEvent[] }
  /** 用量监控的事件（tp://status、tp://usage 等），原样转给监控界面 */
  | { kind: 'monitorEvent'; name: string; payload: unknown }
  /** 用量监控子进程的状态变了 */
  | { kind: 'monitorState'; state: MonitorState }
  /** 软件更新的状态变了（检查、下载进度、下载好了） */
  | { kind: 'update'; state: UpdateState }
  /** 切到用量监控（悬浮窗菜单、通知被点击） */
  | { kind: 'showMonitor' }
  /** 企业微信智能机器人长连接状态或绑定列表变了 */
  | { kind: 'wecomStatus'; status: WeComBotStatus }
  /** 定时巡检有变化（开始跑、跑完、审查过）：界面重新读一遍 */
  | { kind: 'automations' };

/** 用量监控（内置的 TokenPulse 核心）子进程的状态 */
/** 软件更新的状态（见 src/main/updater.ts、docs/发布与更新.md） */
export interface UpdateState {
  /** 现在的版本 */
  version: string;
  /** 能不能自动更新：安装版才能；从源码运行、不支持的安装方式时为 false，reason 说明原因 */
  supported: boolean;
  reason?: string;
  /** 实际用的更新地址（空字符串：还没有） */
  url: string;
  /** 地址从哪来：设置里填的、打包时写进去的、都没有 */
  urlSource: 'settings' | 'build' | 'none';
  /** 打包时写进去的默认地址（package.json 的 agentcollab.updateUrl） */
  buildUrl: string;
  /** 启动后、之后每隔几小时自动检查 */
  autoCheck: boolean;
  phase: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'downloaded' | 'error';
  /** 有新版本时：版本号、更新说明、发布日期 */
  available?: { version: string; notes?: string; date?: string };
  /** 下载进度 0–1 */
  progress?: number;
  /** 上次检查的时间（Unix 毫秒） */
  checkedAt?: number;
  error?: string;
}

export interface UpdateBridge {
  state(): Promise<UpdateState>;
  /** 改更新地址（空字符串：用打包时的默认地址）、自动检查 */
  configure(c: { url?: string; autoCheck?: boolean }): Promise<UpdateState>;
  check(): Promise<UpdateState>;
  download(): Promise<UpdateState>;
  /** 退出并安装下载好的新版本（还有协作在运行时先问你） */
  install(): Promise<void>;
}

export interface MonitorState {
  /**
   * missing：还没有构建（npm run build:monitor）；starting：正在启动；running：运行中；
   * restarting：意外退出，稍后自动重启；failed：反复退出，不再重启；stopped：已停止
   */
  phase: 'missing' | 'starting' | 'running' | 'restarting' | 'failed' | 'stopped';
  /** 子进程的路径 */
  bin?: string;
  /** 出错时的说明 */
  error?: string;
}

/** 界面可用的桥接对象（Electron preload 注入为 window.collab；网页调试模式由 WebSocket 实现） */
export interface CollabBridge {
  /** Windows 桌面主窗口专用。自选目录通过系统对话框授权。 */
  scanLaunchers?: (pick: boolean, command?: string) => Promise<AgentLocation[] | null>;
  /** Desktop main frame only; never register in API_METHODS. */
  recovery?: (id: string, command: RecoveryCommand) => Promise<RecoveryView | null>;
  call<K extends keyof CollabApi>(method: K, ...args: Parameters<CollabApi[K]>): ReturnType<CollabApi[K]>;
  subscribe(listener: (msg: PushMessage) => void): () => void;
  /** 打开系统目录选择框；不支持时返回 null */
  pickFolder(defaultPath?: string): Promise<string | null>;
  /** 用系统文件管理器打开目录 */
  openPath(path: string): Promise<void>;
  /** 用系统浏览器打开链接 */
  openExternal(url: string): Promise<void>;
  /** 调用用量监控的命令（命令名和参数同 TokenPulse 界面原来的 Tauri 命令） */
  monitorCall(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  /** 用量监控子进程的当前状态 */
  monitorState(): Promise<MonitorState>;
  /** 软件更新（只有桌面版有） */
  update?: UpdateBridge;
  /** 运行环境：desktop 为 Electron，web 为浏览器调试模式 */
  platform: 'desktop' | 'web';
  /** 手机、平板通过「远程访问」打开的页面：没有文件管理器、文件夹选择框和用量监控 */
  remote?: boolean;
}
