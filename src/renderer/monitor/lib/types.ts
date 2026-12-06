// 和后端 src-tauri/src/store/views.rs、src-tauri/src/app/mod.rs 的序列化结构一一对应（字段名 camelCase）。

export interface TokenDto {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  /** 5 分钟 + 1 小时两档之和 */
  cacheWrite: number;
  webSearch: number;
  /** 输入 + 输出 + 缓存读 + 缓存写 */
  total: number;
}

export interface Sums {
  requests: number;
  sessions: number;
  tokens: TokenDto;
  cost: number;
  /** 模型不在价格表里、没算进费用的请求数 */
  missingPrice: number;
}

export interface Bucket {
  start: number;
  agent: string;
  requests: number;
  tokens: TokenDto;
  cost: number;
}

export interface Share {
  key: string;
  requests: number;
  tokens: TokenDto;
  cost: number;
  missingPrice: number;
}

export interface EventDto {
  key: string;
  ts: number;
  agent: string;
  sessionId: string;
  subagentId: string | null;
  project: string | null;
  model: string;
  tokens: TokenDto;
  cost: number | null;
  change?: "new" | "updated";
}

export interface SessionBrief {
  sessionId: string;
  agent: string;
  project: string | null;
  title: string | null;
  /** 主线程最近一次请求的模型 */
  model: string | null;
  models: string[];
  firstTs: number;
  lastTs: number;
  requests: number;
  tokens: TokenDto;
  cost: number;
  missingPrice: number;
  subagents: number;
  /** 主线程最近一次请求的输入总量，即当前上下文占用 */
  context: number | null;
  contextWindow: number | null;
}

export interface Overview {
  now: number;
  dayStart: number;
  firstTs: number | null;
  today: Sums;
  yesterday: Sums;
  hourly: Bucket[];
  minuteStart: number;
  minutes: Bucket[];
  last3m: Sums;
  byAgent: Share[];
  byModel: Share[];
  cacheSaved: number;
  active: SessionBrief[];
  recent: EventDto[];
}

export interface RequestBar {
  ts: number;
  tokens: number;
  output: number;
  cost: number | null;
  subagent: boolean;
}

export interface LiveSession extends SessionBrief {
  recent: RequestBar[];
}

export interface Live {
  now: number;
  last3m: Sums;
  minute: Sums;
  today: Sums;
  sessions: LiveSession[];
  events: EventDto[];
}

export interface ThreadRow {
  subagentId: string | null;
  requests: number;
  tokens: TokenDto;
  cost: number;
  firstTs: number;
  lastTs: number;
}

export interface RequestRow {
  ts: number;
  model: string;
  subagentId: string | null;
  tokens: TokenDto;
  cost: number | null;
}

export interface SessionDetail extends SessionBrief {
  byModel: Share[];
  threads: ThreadRow[];
  requestRows: RequestRow[];
}

export interface Progress {
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
}

export type Phase = "starting" | "importing" | "ready" | "error";

export interface ImportSummary {
  files: number;
  filesRead: number;
  bytes: number;
  newEvents: number;
  updatedEvents: number;
  elapsedMs: number;
}

export interface AppStatus {
  phase: Phase;
  progress: Progress | null;
  paused: boolean;
  error: string | null;
  readErrors: number;
  dbPath: string;
  roots: string[];
  pricingVersion: string;
  imported: ImportSummary | null;
  version: string;
  /** 悬浮窗进程在运行 */
  floatRunning: boolean;
  /** 悬浮窗启动失败或意外退出的原因 */
  floatError: string | null;
}

/** 图表和表格的统计口径 */
export type Metric = "tokens" | "noCache" | "cost";

// ── M2：额度、提醒、预算、设置、分析、数据源（对应 src-tauri/src/quota、store/settings.rs、store/analytics.rs、app/sources.rs） ──

/** 一个 5 小时窗口 */
export interface QuotaWindow {
  start: number;
  end: number;
  /** 起止时间来自被拒记录（准确）；否则按第一次请求推算 */
  anchored: boolean;
  /** 第一次被拒的时间 */
  hitAt: number | null;
  requests: number;
  /** 窗口内的本机用量（折算美元） */
  used: number;
  /** 第一次被拒之前的用量：一个上限样本 */
  usedAtHit: number | null;
}

/** 上限估计（美元），来自历史触顶窗口 */
export interface QuotaCap {
  samples: number;
  median: number;
  /** 25% 分位：提醒用 */
  low: number;
  high: number;
  min: number;
  max: number;
}

export type QuotaState = "idle" | "active" | "limited";

export interface QuotaStatus {
  now: number;
  state: QuotaState;
  window: QuotaWindow | null;
  /** 显示和预测用的上限：手动设置优先，否则是估算的中位数 */
  cap: number | null;
  capSource: "manual" | "estimate" | "none";
  estimate: QuotaCap | null;
  alertCap: number | null;
  usedPct: number | null;
  /** 近 20 分钟平均速率（美元 / 分钟） */
  rate: number;
  eta: number | null;
  /** 已经超过估计上限却还没被拒 */
  overCap: boolean;
  etaAlert: number | null;
  /** 当前窗口的累计用量：[分钟起点, 累计美元] */
  curve: [number, number][];
  /** 最近的窗口，新的在前 */
  history: QuotaWindow[];
  weekUsed: number;
  weekHits: number;
}

export type AlertLevel = "info" | "warning" | "critical";

export interface Alert {
  id: number;
  key: string;
  ts: number;
  kind: "quota" | "budget";
  level: AlertLevel;
  title: string;
  body: string;
}

export type BudgetPeriod = "day" | "week" | "month";
export type BudgetScope = "all" | "agent" | "project";

export interface Budget {
  id: number | null;
  period: BudgetPeriod;
  scope: BudgetScope;
  scopeValue: string | null;
  amountUsd: number;
  enabled: boolean;
}

export interface BudgetView extends Budget {
  periodStart: number;
  spent: number;
}

export interface BudgetOptions {
  agents: string[];
  projects: string[];
}

export interface Settings {
  notify: boolean;
  quotaLeadMin: number;
  quotaConservative: boolean;
  quotaCapUsd: number | null;
  notifyLimited: boolean;
  notifyReset: boolean;
  trayTitle: "cost" | "quota" | "none";
  plan: string;
  currency: "USD" | "CNY";
  cnyRate: number;
  /** 接收 OpenTelemetry 遥测（OTLP/HTTP） */
  otlpEnabled: boolean;
  otlpPort: number;
  /** 本地 API（/api/v1/…） */
  apiEnabled: boolean;
  /** API 代理 */
  proxyEnabled: boolean;
  /** 本地 API 和代理共用的端口 */
  httpPort: number;
  /** 代理的自定义上游；和内置的同名时代替内置的 */
  upstreams: Upstream[];
  /** 悬浮窗（M3）。位置、展开、不透明度由悬浮窗自己报告，前端只读 */
  floatEnabled: boolean;
  /** right 时 x 是右边缘，否则是左边缘 */
  floatPos: { x: number; y: number; right: boolean } | null;
  floatExpanded: boolean;
  floatOpacity: number;
  /** 手动设置的模型价格；只通过 savePriceOverride / deletePriceOverride 修改，保存设置时后端会忽略这一项 */
  priceOverrides: PriceOverride[];
  /** 超出预算后，每多花预算的百分之几再提醒一次；0 表示不再提醒 */
  budgetRepeatPct: number;
}

/** 手动价格：美元 / 百万 token。模型名后端会统一成小写、去掉日期等后缀 */
export interface PriceOverride {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** 一个模型的单价（美元 / 百万 token）；分档计价的是最低一档 */
export type PriceDto = Omit<PriceOverride, "model">;

export interface ModelPriceRow {
  /** 统一后的模型名 */
  model: string;
  /** 库里出现过、和统一后的名字不同的原名（最多 5 个） */
  names: string[];
  requests: number;
  /** 算不出费用的请求数 */
  unpriced: number;
  lastTs: number | null;
  origin: "manual" | "builtin" | "missing";
  /** 现在用的价格 */
  price: PriceDto | null;
  /** 内置价格表里的价格（手动改过的模型可以对照） */
  builtin: PriceDto | null;
  /** 内置价格按上下文长度分档 */
  tiered: boolean;
}

export interface ModelPrices {
  /** 计价口径：价格表版本，有手动价格时注明几项 */
  label: string;
  tableVersion: string;
  /** 价格表的出处 */
  source: string;
  rows: ModelPriceRow[];
  /** 刚改过价格，已入库的请求还在重算 */
  repricing: boolean;
}

/** 代理的上游：客户端的 base URL 设成 http://127.0.0.1:<端口>/<id>，请求转发到 baseUrl */
export interface Upstream {
  id: string;
  baseUrl: string;
  /** 流式请求自动加上 stream_options.include_usage（OpenAI 兼容接口） */
  includeUsage: boolean;
}

export interface UpstreamPreset extends Upstream {
  name: string;
}

export interface ServicePort {
  enabled: boolean;
  port: number;
  listening: boolean;
  /** 监听失败的原因（端口被占用等） */
  error: string | null;
}

/** 发来过数据的服务或客户端 */
export interface Seen {
  name: string;
  lastAt: number;
  used: number;
}

export interface OtelStats {
  requests: number;
  rejected: number;
  items: number;
  used: number;
  /** 日志里已经有的（以日志为准） */
  merged: number;
  /** 已经在读日志的 agent 发来的，没有用 */
  skipped: number;
  lastAt: number | null;
  services: Seen[];
  lastError: string | null;
}

export interface ProxyStats {
  requests: number;
  recorded: number;
  merged: number;
  noUsage: number;
  skipped: number;
  failed: number;
  lastAt: number | null;
  clients: Seen[];
  lastError: string | null;
}

export interface ServerStatus {
  otlp: ServicePort;
  http: ServicePort;
  api: boolean;
  proxy: boolean;
  otel: OtelStats;
  proxied: ProxyStats;
  writeError: string | null;
}

export interface LocalService {
  /** 全关时为 null */
  status: ServerStatus | null;
  /** 启动失败的原因 */
  error: string | null;
  presets: UpstreamPreset[];
}

export interface DayRow {
  /** 本地日期 YYYY-MM-DD */
  day: string;
  agent: string;
  requests: number;
  tokens: TokenDto;
  cost: number;
}

export interface HourCell {
  /** 0 = 周日 */
  weekday: number;
  hour: number;
  requests: number;
  tokens: TokenDto;
  cost: number;
}

export interface Analytics {
  from: number;
  to: number;
  totals: Sums;
  days: DayRow[];
  heat: HourCell[];
  byAgent: Share[];
  byModel: Share[];
  byProject: Share[];
  cacheSaved: number;
}

/** agent 自己报告的额度（例如 Codex 日志里的 rate_limits），每个限额取最新一条 */
export interface OfficialQuota {
  agent: string;
  /** `five_hour` / `seven_day` / 其他 */
  limit: string;
  /** 这条记录的时间 */
  ts: number;
  /** 已用比例 0–1 */
  usedPct: number;
  resetsAt: number | null;
  windowMin: number | null;
}

export interface AgentSource {
  id: string;
  name: string;
  /** 格式已用本机真实日志核对过 */
  verified: boolean;
  /** 默认会去找的位置 */
  candidates: string[];
  /** 实际找到的目录 */
  roots: string[];
  files: number;
  events: number;
  firstTs: number | null;
  lastTs: number | null;
  note: string;
}

export interface DbInfo {
  path: string;
  sizeBytes: number;
  events: number;
  sessions: number;
  quotaEvents: number;
  firstTs: number | null;
  lastTs: number | null;
  schemaVersion: string;
  pricingVersion: string;
}

export interface Sources {
  agents: AgentSource[];
  db: DbInfo;
}

/** 导出的内容：每次请求 / 按天 × agent × 模型汇总 / 每个会话 */
export type ExportKind = "requests" | "daily" | "sessions";
export type ExportFormat = "csv" | "json";

export interface ExportDone {
  path: string;
  rows: number;
  bytes: number;
}

/** AgentCollab（宿主）的信息，「数据源与设置」页用 */
export interface HostInfo {
  platform: "desktop" | "web";
  /** 关闭窗口后留在托盘里继续运行 */
  closeToTray: boolean;
  /** 开关悬浮窗的命令，可以设成系统快捷键；网页调试模式下为空 */
  toggleFloatCommand: string;
}
