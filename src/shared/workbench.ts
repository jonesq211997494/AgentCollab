// V1/V2/V3 通用工作台（编程 + 科研/文档）共享类型与预设契约。
// 后端各子模块（diff / workspace / export / rules / budget / artifacts / cage / search / automation / remote / inbox）
// 与前端界面共用这一套类型定义。

// ==================== V1：通用 Diff、Checkpoint、富输入、导出与摘要续接 ====================

export type SnapshotMode = 'git' | 'shadow';

export interface CheckpointRecord {
  id: string;
  groupId: string;
  cwd: string;
  mode: SnapshotMode;
  /** Git ref 或提交哈希（git 仓库走 refs/agentcollab/checkpoints/...，非 Git 目录走影子树） */
  ref: string;
  label: string;
  turnId?: string;
  createdAt: number;
  fileCount: number;
  summary?: string;
}

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFileEntry {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary?: boolean;
  isDoc?: boolean;
  hunks: DiffHunk[];
}

export interface WorkspaceDiffResult {
  mode: SnapshotMode;
  cwd: string;
  baseLabel: string;
  files: DiffFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
  truncated?: boolean;
}

export interface GitDeliveryResult {
  ok: boolean;
  action: 'commit' | 'push' | 'pr';
  message: string;
  commitHash?: string;
  url?: string;
}

export interface WorkspaceFileItem {
  /** 相对工作区路径（统一使用 / 分隔） */
  path: string;
  name: string;
  ext: string;
  size: number;
  isDoc: boolean;
}

export interface SlashPromptTemplate {
  id: string;
  /** 不带前导 / 的命令名，例如 review、文献核查 */
  name: string;
  title: string;
  category: 'coding' | 'research' | 'custom';
  description: string;
  body: string;
  source: 'builtin' | 'project' | 'claude';
}

export interface AttachmentUpload {
  name: string;
  mime: string;
  /** base64 编码内容（不含 data: 前缀或含前缀皆可，后端负责剥离） */
  dataBase64: string;
}

export interface SavedAttachment {
  id: string;
  name: string;
  path: string;
  mime: string;
  size: number;
  isImage: boolean;
}

export interface ExportReportResult {
  format: 'markdown' | 'html';
  filename: string;
  content: string;
  savedPath?: string;
}

export interface SummaryHandoffResult {
  summary: string;
  charCount: number;
  turnCount: number;
  messageCount: number;
}

// ==================== V2：规则引擎、预算硬熔断、细粒度护栏、Artifacts、Cage 状态 ====================

export interface WorkspaceRule {
  id: string;
  name: string;
  path: string;
  source: 'agentcollab' | 'cursor';
  description: string;
  globs: string[];
  alwaysApply: boolean;
  body: string;
  matched?: boolean;
}

export type TeamPresetId = 'coding' | 'research';

export interface TeamPresetMember {
  name: string;
  title: string;
  focus: string;
  intro: string;
  skills: string[];
  defaultPermission: 'read' | 'edit' | 'full';
  suggestedDuty: string;
}

export interface TeamPreset {
  id: TeamPresetId;
  label: string;
  description: string;
  members: TeamPresetMember[];
}

export interface BudgetPolicy {
  enabled: boolean;
  /** 单任务/组美元上限（0 或未填表示不按金额限制） */
  maxCostUsd?: number;
  /** 单任务/组 Token 上限（0 或未填表示不按 Token 限制） */
  maxTokens?: number;
  /** 预警比例，默认 0.8 */
  warnRatio: number;
  /** 达到 100% 时是否自动暂停等待人工确认 */
  pauseOnExceed: boolean;
}

export interface BudgetStatus {
  costUsd: number;
  tokens: number;
  costRatio: number;
  tokenRatio: number;
  /** 离上限更近的是费用还是 Token（界面上显示这一项） */
  by?: 'cost' | 'tokens';
  state: 'ok' | 'warn' | 'exceeded';
  message?: string;
}

export type GuardrailMode = 'standard' | 'docs_only' | 'code_and_test' | 'strict_confirm';

export interface GuardrailPolicy {
  /** 开着才落实（老数据没有这一项，按开着算） */
  enabled: boolean;
  mode: GuardrailMode;
  allowGlobs: string[];
  denyGlobs: string[];
  blockDelete: boolean;
  blockGitPush: boolean;
  blockOutsideCwd: boolean;
  allowedCommands: string[];
  requireConfirmCommands: string[];
}

export interface GuardrailCheckInput {
  action: 'read' | 'write' | 'delete' | 'shell';
  targetPath?: string;
  command?: string;
  cwd: string;
}

export interface GuardrailCheckResult {
  allowed: boolean;
  requireConfirm: boolean;
  reason?: string;
  rule?: string;
}

export type ArtifactKind = 'mermaid' | 'html' | 'svg' | 'latex' | 'table' | 'code' | 'markdown';

export interface ExtractedArtifact {
  id: string;
  turnId?: string;
  author?: string;
  kind: ArtifactKind;
  title: string;
  language?: string;
  content: string;
  createdAt: number;
}

export interface PreviewUrlHint {
  url: string;
  turnId?: string;
  detectedAt: number;
}

export interface CageQuotaInfo {
  supported: boolean;
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  sevenDayPercent?: number;
  sevenDayResetsAt?: string;
  fetchedAt?: number;
}

export interface CageSeatInfo {
  anyBusy: boolean;
  collabBusy: boolean;
  ptyClaudeBusy: boolean;
  desktopRunning: boolean;
  localVmActive: boolean;
  holder: string;
}

export type CageReadOnlyAccountState = 'logged-in' | 'logged-out' | 'unknown';
export type CageReadOnlySeatState = 'idle' | 'busy' | 'unknown';
export type CageReadOnlyAuthorizationState = 'matched' | 'mismatch' | 'none' | 'unknown';
export type CageReadOnlyMountMode = 'vps' | 'vmware' | 'unknown';
export type CageReadOnlyMountState = 'mounted' | 'unmounted' | 'unknown';
export type CageReadOnlyComputeState = 'ready' | 'busy' | 'disabled' | 'unavailable' | 'unknown';

/** Cage 1.2 的白名单只读诊断快照；时间戳均为 Unix 毫秒，未通过时效校验的分组为未知。 */
export interface CageReadOnlyCheck {
  checkedAt: number | null;
  expiresAt: number | null;
}

export interface CageReadOnlyAccount extends CageReadOnlyCheck {
  state: CageReadOnlyAccountState;
}

export interface CageReadOnlySeat extends CageReadOnlyCheck {
  state: CageReadOnlySeatState;
}

export interface CageReadOnlyAuthorization extends CageReadOnlyCheck {
  state: CageReadOnlyAuthorizationState;
  projectCount: number | null;
}

export interface CageReadOnlyMount extends CageReadOnlyCheck {
  mode: CageReadOnlyMountMode;
  state: CageReadOnlyMountState;
}

export interface CageReadOnlyCompute extends CageReadOnlyCheck {
  state: CageReadOnlyComputeState;
  runningCount: number | null;
}

export interface CageReadOnlySnapshot {
  schema: 1;
  account: CageReadOnlyAccount;
  seat: CageReadOnlySeat;
  authorization: CageReadOnlyAuthorization;
  mount: CageReadOnlyMount;
  compute: CageReadOnlyCompute;
}

export interface CageNodeStatus {
  readOnly?: CageReadOnlySnapshot;
  sourceVersion?: 'v1' | 'legacy' | 'unsupported';
  /** 本地项目登记只用于提示；不是双端授权。 */
  available: boolean;
  connected: boolean;
  mode: 'ro' | 'rw' | 'unknown';
  mountActive: boolean;
  enrolled: boolean;
  projectDir?: string;
  detail: string;
  checkedAt: number;
  /** 本机自动发现的 cage-acp.mjs 路径（用于一键添加 Cage-Claude） */
  acpScriptPath?: string;
  acpEndpoint?: 'current' | 'changed' | 'invalid' | 'missing';
  /** 启动命令（node 或已发现的 node.exe 路径） */
  acpCommand?: string;
  /** 若 AgentCollab 已添加 Cage-Claude，返回对应的自定义 Agent ID */
  addedAgentId?: string;
  /** 云端 Cage 当前激活 Claude CLI 账号的实时登录状态 */
  loggedIn?: boolean;
  accountId?: string;
  accountName?: string;
  accountEmail?: string;
  subscriptionType?: string;
  authMethod?: string;
  sharedHistory?: boolean;
  authCheckedAt?: number;
  authSource?: string;
  /** 云端账号 5h / 7d 实时配额 */
  quota?: CageQuotaInfo;
  /** 云端单端互斥席位状态 */
  seat?: CageSeatInfo;
  /** 本机算力桥（GPU / 本地命令代理）是否就绪 */
  localExecReady?: boolean;
  /** 当前项目目录是否已授权本机算力执行（需 RW 且启用 localExec） */
  localExecAllowed?: boolean;
  /** Claude Cage 本地 Web UI 地址 */
  cageUiUrl?: string;
  /** Claude Cage 本地 Web UI 是否运行中 */
  cageUiRunning?: boolean;
  /** 若当前目录通过父级/祖先目录继承了 Cage 授权，记录该祖先目录路径 */
  inheritedFrom?: string;
}

// ==================== V3：本地文献检索、定时巡检、远程控制面、统一收件箱 ====================

export interface DocSearchHit {
  path: string;
  ext: string;
  score: number;
  line?: number;
  heading?: string;
  snippet: string;
  terms: string[];
}

export interface DocIndexStats {
  cwd: string;
  indexedFiles: number;
  skippedFiles: number;
  totalChars: number;
  byExt: Record<string, number>;
  builtAt: number;
}

export interface DocSearchResult {
  query: string;
  hits: DocSearchHit[];
  stats: DocIndexStats;
}

export interface AutomationSchedule {
  kind: 'interval' | 'daily' | 'weekly' | 'cron';
  intervalMin?: number;
  /** HH:MM 格式，用于 daily / weekly */
  time?: string;
  /** 0=周日 .. 6=周六，用于 weekly */
  weekday?: number;
  /** 标准 5 段 cron 表达式 */
  cron?: string;
}

export interface AutomationJob {
  id: string;
  name: string;
  targetKind: 'group' | 'ceo';
  targetId?: string;
  prompt: string;
  cwd?: string;
  useWorktree?: boolean;
  setupScript?: string;
  schedule: AutomationSchedule;
  enabled: boolean;
  lastRunAt?: number;
  nextRunAt?: number;
  createdAt: number;
}

export type AutomationJobInput = Omit<AutomationJob, 'id' | 'createdAt' | 'lastRunAt' | 'nextRunAt'>;

/**
 * running：在跑；pending_review：在独立 worktree 里改了文件，等你合并或丢弃；done：做完了、没有要审查的改动
 * （没开 worktree 隔离的、交给 CEO 的、开了隔离但没改文件的）；merged / discarded：审查过了；failed：没做成
 */
export type AutomationReviewStatus = 'pending_review' | 'merged' | 'discarded' | 'running' | 'done' | 'failed';

export type ReviewAction = 'merged' | 'discarded' | 'cleanup';

export interface ReviewSnapshot {
  head: string;
  targetHead?: string;
}

export interface AutomationPreview extends ReviewSnapshot {
  jobName: string;
  status: AutomationReviewStatus;
  base: string;
  targetBranch?: string;
  legacy: boolean;
  stat: string;
  patch: string;
  truncated: boolean;
  blocked?: string;
  mergeBlocked?: string;
}

export interface AutomationRunRecord {
  cleanupWarning?: string;
  id: string;
  jobId: string;
  jobName: string;
  startedAt: number;
  finishedAt?: number;
  status: AutomationReviewStatus;
  /** 执行对象（项目组名或 CEO）和这次在哪个文件夹里做 */
  target?: string;
  workdir?: string;
  summary: string;
  diffStat?: string;
  worktreePath?: string;
  branch?: string;
  error?: string;
}

export interface RemoteServerConfig {
  enabled: boolean;
  host: string;
  port: number;
  allowLan: boolean;
}

export interface RemoteServerStatus {
  running: boolean;
  host: string;
  port: number;
  urls: string[];
  token: string;
  pairingUrl: string;
  clientCount: number;
  error?: string;
}

export type WeComPushMode = 'summary' | 'full';

export interface WeComKnownChat {
  chatId: string;
  chatType: 'single' | 'group';
  /** 最近发言者或会话展示名 */
  label?: string;
  lastUserId?: string;
  lastSeenAt: number;
  boundGroupId?: string;
}

export interface WeComAppSyncConfig {
  /** 开启后支持调用企微自建应用 API (appchat/create & update & send) 自动同步建同名群 */
  enabled: boolean;
  /** 企业 ID (corpid) */
  corpId: string;
  /** 自建应用 Secret（仅服务端保存，状态中脱敏返回） */
  appSecret: string;
  /** 建群群主 UserID（留空默认取 memberUserIds 第一个） */
  ownerUserId?: string;
  /** 自动建群初始成员 UserID 列表（企微官方要求至少 2 人） */
  memberUserIds: string[];
  /** AgentCollab 新建或改名项目组时自动同步企微群 */
  autoCreateOnGroupChange: boolean;
  /** 同步建群或绑定时自动回放最近 N 条历史消息（0 表示不回放，默认 8） */
  replayHistoryCount: number;
  /** 通过 Claude Cage 配置的 VPS SSH 转发 qyapi.weixin.qq.com（获得固定公网可信 IP） */
  viaCageSsh: boolean;
  /** 企微开放平台 API 基地址，默认 https://qyapi.weixin.qq.com */
  apiBaseUrl: string;
  /** 同步群名可选前缀（例如 "AC·"，留空直接使用项目组原名） */
  groupNamePrefix?: string;
}

export interface WeComAppSyncConfigPatch extends Partial<WeComAppSyncConfig> {
  clearAppSecret?: boolean;
}

export interface WeComSyncedGroupRecord {
  chatId: string;
  name: string;
  syncedAt: number;
  replayedSeq?: number;
}

export interface WeComAppSyncStatus {
  enabled: boolean;
  corpId: string;
  hasAppSecret: boolean;
  appSecretMasked?: string;
  ownerUserId?: string;
  memberUserIds: string[];
  autoCreateOnGroupChange: boolean;
  replayHistoryCount: number;
  viaCageSsh: boolean;
  apiBaseUrl: string;
  groupNamePrefix?: string;
  /** 已由自建应用同步/接管的 groupId -> 企微群记录 */
  syncedGroups: Record<string, WeComSyncedGroupRecord>;
  /** 从 Claude Cage 配置检测到的 VPS 固定公网 IP（若有） */
  cageVpsIp?: string;
  lastSyncAt?: number;
  lastSyncError?: string;
}

export interface WeComGroupSyncItem {
  groupId: string;
  groupName: string;
  chatId?: string;
  action: 'created' | 'updated' | 'adopted' | 'catalog' | 'skipped' | 'failed';
  replayedCount?: number;
  error?: string;
}

export interface WeComSyncResult {
  ok: boolean;
  items: WeComGroupSyncItem[];
  summary: string;
  error?: string;
}

export interface WeComBotConfig {
  enabled: boolean;
  /** 企业微信智能机器人 WebSocket 长连接地址，默认 wss://openws.work.weixin.qq.com */
  wsUrl: string;
  botId: string;
  secret: string;
  /** 未显式绑定会话时默认路由的项目组 ID */
  defaultGroupId?: string;
  /** WeCom chatId -> AgentCollab groupId 绑定表 */
  chatBindings: Record<string, string>;
  /** summary: 精简推送；full: 详细推送（含耗时、任务开始等细节） */
  pushMode: WeComPushMode;
  /** 推送成员回合发言（turn.end） */
  pushTurns: boolean;
  /** 推送需要决策的提问（ask） */
  pushAsks: boolean;
  /** 推送任务完成/失败/验收/结果状态 */
  pushTaskStatus: boolean;
  /** 项目组新建/改名/删除时自动向已知企微单聊推送更新后的项目组目录卡片 */
  autoPushCatalog?: boolean;
  /** 允许下指令的企业微信 UserID 白名单（空数组表示不限制） */
  allowedUserIds: string[];
  approvalChatIds?: string[];
  /** 单条推送最大字符数，超出自动分段发送（默认 3500） */
  maxMsgChars: number;
  /** 企业微信自建应用同步建群与历史回放配置 */
  appSync?: WeComAppSyncConfig;
}

export interface WeComBotConfigPatch extends Omit<Partial<WeComBotConfig>, 'appSync'> {
  /** 显式清空已保存的 secret */
  clearSecret?: boolean;
  appSync?: WeComAppSyncConfigPatch;
}

export interface WeComBotStatus {
  enabled: boolean;
  running: boolean;
  connected: boolean;
  authenticated: boolean;
  wsUrl: string;
  botId: string;
  hasSecret: boolean;
  secretMasked?: string;
  defaultGroupId?: string;
  chatBindings: Record<string, string>;
  knownChats: WeComKnownChat[];
  pushMode: WeComPushMode;
  pushTurns: boolean;
  pushAsks: boolean;
  pushTaskStatus: boolean;
  autoPushCatalog: boolean;
  allowedUserIds: string[];
  approvalChatIds?: string[];
  maxMsgChars: number;
  appSync: WeComAppSyncStatus;
  lastError?: string;
  connectedAt?: number;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  /** 收到 disconnected_event 的时间：同一个机器人在别处建立了新长连接，本机已被顶替，不再自动重连 */
  displacedAt?: number;
  /** 频率限制（每个会话每分钟 30 条、每小时 1000 条）：排队等待的消息，以及最近一次被企业微信限流 */
  throttle: {
    /** 因频率限制正在排队、等待发送时间的消息条数 */
    queued: number;
    /** 排队中下一条消息的预计发送时间 */
    nextAt?: number;
    /** 最近一次收到频率类错误码的时间 */
    lastHitAt?: number;
    lastHitError?: string;
  };
  stats: {
    inboundCount: number;
    outboundCount: number;
    reconnectCount: number;
  };
}

export type InboxItemKind = 'group_waiting' | 'ceo_proposal' | 'budget_paused' | 'automation_review' | 'lesson_pending';

export interface InboxItem {
  id: string;
  kind: InboxItemKind;
  priority: 'high' | 'normal';
  title: string;
  subtitle: string;
  targetSection: 'ceo' | 'group' | 'settings';
  groupId?: string;
  refId?: string;
  ts: number;
}

export interface WorkbenchGroupMeta {
  projectKind?: 'auto' | 'coding' | 'research';
  budget?: BudgetPolicy;
  guardrail?: GuardrailPolicy;
  useWorktree?: boolean;
  worktreeBranch?: string;
  setupScript?: string;
}

// ==================== 共享默认配置与内置预设 ====================

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  enabled: false,
  maxCostUsd: 2,
  maxTokens: 300_000,
  warnRatio: 0.8,
  pauseOnExceed: true,
};

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicy = {
  enabled: true,
  mode: 'standard',
  allowGlobs: [],
  denyGlobs: ['.env*', '**/*.pem', '**/*.key'],
  blockDelete: false,
  blockGitPush: true,
  blockOutsideCwd: true,
  allowedCommands: ['npm test', 'npm run typecheck', 'npm run build', 'git status', 'git diff'],
  requireConfirmCommands: ['rm ', 'del ', 'git push', 'git reset --hard', 'curl ', 'wget '],
};

export const TEAM_PRESETS: Record<TeamPresetId, TeamPreset> = {
  coding: {
    id: 'coding',
    label: '研发小队',
    description: '适合软件开发：统筹拆解任务、主程实现、审查把关。',
    members: [
      {
        name: '统筹',
        title: '项目经理',
        focus: '需求拆解与协同调度',
        intro: '负责把需求拆成清晰步骤、协调成员分工并在收尾时做整体总结。',
        skills: ['需求分析', '任务规划', '风险把控'],
        defaultPermission: 'read',
        suggestedDuty: '统筹调度、拆解任务与总结交付',
      },
      {
        name: '开发',
        title: '全栈开发工程师',
        focus: '功能实现与缺陷修复',
        intro: '熟悉前后端工程实现，注重代码简洁与单元测试覆盖。',
        skills: ['TypeScript', '系统架构', '单元测试'],
        defaultPermission: 'edit',
        suggestedDuty: '核心代码编写与测试修复',
      },
      {
        name: '审查',
        title: '质量与安全工程师',
        focus: '代码评审与边界验证',
        intro: '以只读视角严格检查逻辑漏洞、性能瓶颈与安全边界。',
        skills: ['代码评审', '安全审计', '性能分析'],
        defaultPermission: 'read',
        suggestedDuty: '代码评审、边界条件核查与验收',
      },
    ],
  },
  research: {
    id: 'research',
    label: '科研写作小队',
    description: '适合论文开题、综述撰写与学术评审：文献核查、主笔撰写、严苛审稿。',
    members: [
      {
        name: '文献核查',
        title: '文献与方法论研究员',
        focus: '文献溯源与实验可行性核验',
        intro: '只读核查已有草稿、参考文献与实验设计，指出论据缺口与引用失实。',
        skills: ['文献综述', '实验设计', '引用核查'],
        defaultPermission: 'read',
        suggestedDuty: '检索核对本地资料、提出论据与文献缺口',
      },
      {
        name: '论文主笔',
        title: '学术写作主笔',
        focus: '章节起草、结构优化与学术润色',
        intro: '擅长按研究问题组织严密论证，规范术语、图表说明与 LaTeX/Markdown 排版。',
        skills: ['学术写作', '结构梳理', '图表表达'],
        defaultPermission: 'edit',
        suggestedDuty: '起草与修订论文/开题报告正文',
      },
      {
        name: '审稿人',
        title: '严苛同行评议审稿人',
        focus: '逻辑挑刺、创新点审视与拒稿风险排查',
        intro: '模拟顶刊/答辩委员会专家视角，提出尖锐、可执行且带证据链的修改意见。',
        skills: ['论文评审', '逻辑推演', '答辩质询'],
        defaultPermission: 'read',
        suggestedDuty: '模拟审稿人与答辩专家进行严苛评审',
      },
    ],
  },
};

export const BUILTIN_SLASH_PROMPTS: SlashPromptTemplate[] = [
  {
    id: 'builtin-review',
    name: 'review',
    title: '全面代码评审',
    category: 'coding',
    description: '从正确性、边界条件、安全性和可维护性逐项审查当前改动。',
    body: '请针对当前工作区最新改动做一次全面代码评审，按「阻断问题 / 潜在风险 / 优化建议」三级输出，并给出具体文件路径与行号。',
    source: 'builtin',
  },
  {
    id: 'builtin-fix-test',
    name: 'fix-test',
    title: '定位并修复测试失败',
    category: 'coding',
    description: '分析报错根因，做最小改动修复并重新验证测试通过。',
    body: '请先定位当前失败测试或类型检查的根因，说明原因后再做最小必要修改，并重新运行相关测试确认全部通过。',
    source: 'builtin',
  },
  {
    id: 'builtin-refactor',
    name: 'refactor',
    title: '安全重构方案',
    category: 'coding',
    description: '先给重构计划与风险点，再分步重构并保持行为不变。',
    body: '请先梳理目标模块的职责边界和坏味道，给出不破坏外部行为的分步重构计划，再按步骤实施并核对回归风险。',
    source: 'builtin',
  },
  {
    id: 'builtin-lit-check',
    name: '文献核查',
    title: '文献支撑与论据核查',
    category: 'research',
    description: '核对草稿中的研究假设、论据链与已有文献是否充分匹配。',
    body: '请逐段核查当前文档中的核心论点与研究假设，指出：1) 缺少文献支撑的断言；2) 引用范围过旧或口径不一致之处；3) 建议补充的对照实验或文献方向。',
    source: 'builtin',
  },
  {
    id: 'builtin-critique',
    name: '逻辑挑刺',
    title: '审稿人/答辩视角挑刺',
    category: 'research',
    description: '以严苛审稿人或开题答辩专家视角找出致命逻辑漏洞。',
    body: '请以严苛审稿人及开题答辩评委的视角审查当前方案，列出最可能被质疑的 5 个关键问题（研究问题清晰度、创新性边界、实验可验证性、控制变量），并给出逐条回应策略。',
    source: 'builtin',
  },
  {
    id: 'builtin-polish',
    name: '学术润色',
    title: '去 AI 味学术润色',
    category: 'research',
    description: '压缩空话套话，提升学术表达的严谨度、连贯性与术语一致性。',
    body: '请在严格保留原意、不编造任何数据或引用的前提下，对目标段落做学术润色：删去空泛过渡句，统一专业术语，强化因果衔接，并用对比列表说明主要修改原因。',
    source: 'builtin',
  },
];
