// 调用后端命令、订阅后端事件。
//
// 这个页面嵌在 AgentCollab 主界面的 iframe 里（「用量」一栏）：调用和事件都经父页面中转，
// 父页面再走 Electron IPC（桌面版）或 WebSocket（网页调试模式），消息格式见 src/shared/monitor-frame.ts。
// 单独打开这个页面（没有父页面）时用 mock.ts 的合成数据，方便预览界面。

import {
  frameTargetOrigin,
  isMonitorTheme,
  type FrameToHost,
  type HostToFrame,
  type MonitorTheme,
} from "../../../shared/monitor-frame";
import type {
  Alert,
  Analytics,
  AppStatus,
  Budget,
  BudgetOptions,
  BudgetView,
  EventDto,
  ExportDone,
  ExportFormat,
  ExportKind,
  HostInfo,
  Live,
  LocalService,
  ModelPrices,
  OfficialQuota,
  Overview,
  PriceOverride,
  QuotaStatus,
  SessionBrief,
  SessionDetail,
  Settings,
  Sources,
} from "./types";

type Mock = typeof import("./mock");
let mockModule: Promise<Mock> | null = null;
function mock(): Promise<Mock> {
  mockModule ??= import("./mock");
  return mockModule;
}

// ── 宿主（AgentCollab 主界面） ──

const params = new URLSearchParams(location.hash.slice(1));
const embedded = window.parent !== window;

/** 嵌在 AgentCollab 里时的宿主信息；单独打开（用合成数据预览）时为 null */
export const host: { platform: "desktop" | "web"; theme: MonitorTheme | null } | null = embedded
  ? {
      platform: params.get("platform") === "desktop" ? "desktop" : "web",
      theme: isMonitorTheme(params.get("theme")) ? (params.get("theme") as MonitorTheme) : null,
    }
  : null;

/** 单个调用最长等多久（后端自己的超时是 60 秒，这里只防主界面没有回应） */
const CALL_TIMEOUT_MS = 90_000;

type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
const waiting = new Map<number, Waiter>();
let seq = 0;
const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
const visibilityListeners = new Set<() => void>();
const resetListeners = new Set<() => void>();
const themeListeners = new Set<(t: MonitorTheme) => void>();
/** 「用量」这一栏是否正在显示（切到「协同」时 iframe 还在，只是藏起来了） */
let hostVisible = true;

function toHost(msg: FrameToHost) {
  window.parent.postMessage(msg, frameTargetOrigin());
}

function setHostVisible(v: boolean) {
  if (v === hostVisible) return;
  hostVisible = v;
  for (const cb of visibilityListeners) cb();
}

function onHostMessage(e: MessageEvent) {
  if (e.source !== window.parent) return;
  const m = e.data as HostToFrame | null;
  if (!m || typeof m !== "object" || typeof m.tp !== "string") return;
  switch (m.tp) {
    case "result": {
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      clearTimeout(w.timer);
      if (typeof m.err === "string") w.reject(new Error(m.err));
      else w.resolve(m.ok ?? null);
      return;
    }
    case "event":
      for (const cb of eventListeners.get(m.name) ?? []) cb(m.payload);
      return;
    case "state":
      if (isMonitorTheme(m.theme)) for (const cb of themeListeners) cb(m.theme);
      setHostVisible(m.visible !== false);
      return;
    case "theme":
      if (isMonitorTheme(m.theme)) for (const cb of themeListeners) cb(m.theme);
      return;
    case "visible":
      setHostVisible(m.visible !== false);
      return;
    case "reset":
      for (const cb of resetListeners) cb();
      return;
  }
}

if (host) {
  window.addEventListener("message", onHostMessage);
  toHost({ tp: "hello" });
}

function callHost(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("主界面没有回应，请切换一下「协同」「用量」再试"));
    }, CALL_TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
    toHost({ tp: "call", id, cmd, args });
  });
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (host) return (await callHost(cmd, args ?? {})) as T;
  return (await mock()).handle(cmd, args) as T;
}

async function subscribe(name: string, cb: (payload: unknown) => void): Promise<() => void> {
  if (!host) return (await mock()).subscribe(name, cb);
  let set = eventListeners.get(name);
  if (!set) eventListeners.set(name, (set = new Set()));
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/** 页面现在看不见：窗口收到托盘里了，或者切到了「协同」一栏 */
export function pageHidden(): boolean {
  return document.visibilityState === "hidden" || !hostVisible;
}

/** 页面变得可见或不可见时回调；返回取消订阅的函数 */
export function onPageVisibility(cb: () => void): () => void {
  document.addEventListener("visibilitychange", cb);
  visibilityListeners.add(cb);
  return () => {
    document.removeEventListener("visibilitychange", cb);
    visibilityListeners.delete(cb);
  };
}

/** 用量监控进程重新启动过（数据要全部重新查询）；返回取消订阅的函数 */
export function onReset(cb: () => void): () => void {
  resetListeners.add(cb);
  return () => {
    resetListeners.delete(cb);
  };
}

/** 主界面换了主题（主界面的设置页或者这里改的）；返回取消订阅的函数 */
export function onHostTheme(cb: (t: MonitorTheme) => void): () => void {
  themeListeners.add(cb);
  return () => {
    themeListeners.delete(cb);
  };
}

/** 在这里改了主题：告诉主界面，整个程序一起换 */
export function sendTheme(theme: MonitorTheme) {
  if (host) toHost({ tp: "theme", theme });
}

export const api = {
  overview: () => call<Overview>("overview"),
  live: () => call<Live>("live"),
  /** `since`：只看这之后有请求的会话、只汇总这之后的用量；null 表示全部 */
  sessions: (since: number | null) => call<SessionBrief[]>("sessions", { since }),
  sessionDetail: (sessionId: string) => call<SessionDetail | null>("session_detail", { sessionId }),
  status: () => call<AppStatus>("status"),
  setPaused: (paused: boolean) => call<AppStatus>("set_paused", { paused }),
  /** 退出 AgentCollab（有协作在运行时先确认） */
  quit: () => call<void>("quit_app"),

  /** Claude Code 5 小时窗口的状态和预测 */
  quotaStatus: () => call<QuotaStatus>("quota_status"),
  /** 其他 agent 自己报告的额度（例如 Codex），每个限额取最新一条 */
  officialQuotas: () => call<OfficialQuota[]>("official_quotas"),
  alertLog: (limit?: number) => call<Alert[]>("alert_log", { limit: limit ?? null }),
  budgets: () => call<BudgetView[]>("budgets"),
  /** 新建（id 为 null）或修改，返回全部预算 */
  saveBudget: (budget: Budget) => call<BudgetView[]>("save_budget", { budget }),
  deleteBudget: (id: number) => call<BudgetView[]>("delete_budget", { id }),
  budgetOptions: () => call<BudgetOptions>("budget_options"),
  settings: () => call<Settings>("get_settings"),
  /** 返回实际保存的设置（后端会修正不合理的值） */
  saveSettings: (settings: Settings) => call<Settings>("save_settings", { settings }),
  autostart: () => call<boolean>("autostart"),
  setAutostart: (enabled: boolean) => call<boolean>("set_autostart", { enabled }),
  /** 宿主的信息：桌面版还是网页调试模式、关窗口后是否留在托盘、开关悬浮窗的命令 */
  hostInfo: () => call<HostInfo>("host_info"),
  /** 关闭窗口后是否留在托盘里继续运行 */
  setCloseToTray: (enabled: boolean) => call<HostInfo>("set_close_to_tray", { enabled }),

  /** `since`：统计起点；null 表示全部 */
  analytics: (since: number | null) => call<Analytics>("analytics", { since }),
  sources: () => call<Sources>("sources"),
  /** 用到的模型和单价，以及手动价格 */
  modelPrices: () => call<ModelPrices>("model_prices"),
  /** 新建或修改一项手动价格；`previous` 是修改前的模型名（改名时删掉旧的那项）。已入库的请求会按新价格重算 */
  savePriceOverride: (price: PriceOverride, previous: string | null) =>
    call<ModelPrices>("save_price_override", { price, previous }),
  /** 删除手动价格，恢复内置价格（内置价格表里没有的模型回到价格缺失） */
  deletePriceOverride: (model: string) => call<ModelPrices>("delete_price_override", { model }),
  /** 本地服务（OTLP 接收、本地 API、API 代理）的状态和内置的代理上游 */
  localService: () => call<LocalService>("local_service"),
  /** 弹出系统的保存对话框并导出 `since` 之后的用量；用户取消时返回 null */
  exportUsage: (kind: ExportKind, format: ExportFormat, since: number | null) =>
    call<ExportDone | null>("export_usage", { kind, format, since }),
  /** 在文件管理器里显示刚导出的文件 */
  revealExport: () => call<void>("reveal_export"),
};

export const EVENT_STATUS = "tp://status";
export const EVENT_USAGE = "tp://usage";
export const EVENT_ALERT = "tp://alert";
export const EVENT_SERVER = "tp://server";
export const EVENT_SETTINGS = "tp://settings";

/** 订阅采集状态变化；返回取消订阅的函数 */
export function onStatus(cb: (s: AppStatus) => void): Promise<() => void> {
  return subscribe(EVENT_STATUS, (p) => cb(p as AppStatus));
}

/** 订阅新入库的请求。空数组表示数据整体变了（例如导入完成），需要全部重新查询 */
export function onUsage(cb: (rows: EventDto[]) => void): Promise<() => void> {
  return subscribe(EVENT_USAGE, (p) => cb(Array.isArray(p) ? (p as EventDto[]) : []));
}

/** 订阅新提醒（额度、预算）。系统通知由宿主发，这里用于界面内的提示和刷新提醒记录 */
export function onAlert(cb: (a: Alert) => void): Promise<() => void> {
  return subscribe(EVENT_ALERT, (p) => cb(p as Alert));
}

/** 订阅本地服务的启停（改了端口或开关之后） */
export function onServer(cb: () => void): Promise<() => void> {
  return subscribe(EVENT_SERVER, () => cb());
}

/** 订阅后端改设置（托盘菜单、悬浮窗里改的） */
export function onSettings(cb: () => void): Promise<() => void> {
  return subscribe(EVENT_SETTINGS, () => cb());
}
