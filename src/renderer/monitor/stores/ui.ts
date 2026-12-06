import { create } from "zustand";
import { startOfDay } from "../lib/format";
import type { Alert, Metric } from "../lib/types";

export type Page = "overview" | "live" | "sessions" | "analytics" | "quota" | "sources";
export type Theme = "dark" | "light" | "system";
export type Range = "today" | "7d" | "30d" | "90d" | "all";
export type SessionSortKey = "last" | "start" | "dur" | "req" | "tok" | "cost";
export type LiveSort = "recent" | "tokens" | "cost";

interface UiState {
  page: Page;
  theme: Theme;
  /** 图表、表格的统计口径 */
  metric: Metric;
  /** agent 筛选；null 表示全部 */
  agent: string | null;
  /** 会话页选中的会话 */
  selected: string | null;
  range: Range;
  sort: { key: SessionSortKey; desc: boolean };
  query: string;
  liveSort: LiveSort;
  palette: boolean;
  /** openSession 刚选中了会话：窄窗口的会话页据此自动打开详情抽屉，用完清掉 */
  reveal: boolean;
  /** 收到新请求的次数：采集状态的圆点以它为 key，每来一次请求跳一下 */
  beat: number;
  /** 分析页的时间范围 */
  aRange: Range;
  /** 界面内的提醒浮层（系统通知之外，窗口开着时也能看到） */
  toasts: Alert[];
  /** openPrices 刚跳到数据源页：模型价格卡片据此滚到眼前，用完清掉 */
  pricesFocus: boolean;

  setPage: (p: Page) => void;
  setTheme: (t: Theme) => void;
  setMetric: (m: Metric) => void;
  setAgent: (a: string | null) => void;
  select: (id: string | null) => void;
  /**
   * 跳到会话页并选中这个会话。给出会话的 agent 和最后活动时间时，
   * 如果当前的 agent 筛选或时间范围会把它藏起来，就顺带放宽筛选。
   */
  openSession: (id: string, hint?: { agent: string; lastTs: number }) => void;
  setRange: (r: Range) => void;
  setSort: (key: SessionSortKey) => void;
  setQuery: (q: string) => void;
  setLiveSort: (s: LiveSort) => void;
  setPalette: (open: boolean) => void;
  setARange: (r: Range) => void;
  pushToast: (a: Alert) => void;
  dismissToast: (id: number) => void;
  /** 跳到数据源页的模型价格（"缺价未计入"的链接） */
  openPrices: () => void;
}

// 偏好存在本机浏览器存储里；读不到（隐私模式等）就用默认值。
// 页面也记下来：桌面版关窗口会销毁网页，从托盘重新打开时回到原来那一页
const KEY = "tokenpulse.ui";
type Saved = Partial<Pick<UiState, "page" | "theme" | "metric" | "range" | "liveSort" | "aRange">>;
export const PAGES: readonly Page[] = ["overview", "live", "sessions", "analytics", "quota", "sources"];

function load(): Saved {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Saved) : {};
  } catch {
    return {};
  }
}

function save(s: UiState) {
  try {
    const v: Saved = {
      page: s.page,
      theme: s.theme,
      metric: s.metric,
      range: s.range,
      liveSort: s.liveSort,
      aRange: s.aRange,
    };
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // 存不了就算了，只是下次启动回到默认值
  }
}

const saved = load();

export const useUi = create<UiState>()((set) => ({
  page: saved.page && PAGES.includes(saved.page) ? saved.page : "overview",
  theme: saved.theme ?? "dark",
  metric: saved.metric ?? "tokens",
  agent: null,
  selected: null,
  range: saved.range ?? "7d",
  sort: { key: "last", desc: true },
  query: "",
  liveSort: saved.liveSort ?? "recent",
  palette: false,
  reveal: false,
  beat: 0,
  aRange: saved.aRange ?? "30d",
  toasts: [],
  pricesFocus: false,

  setPage: (page) => set({ page }),
  openPrices: () => set({ page: "sources", pricesFocus: true }),
  setTheme: (theme) => set({ theme }),
  setMetric: (metric) => set({ metric }),
  setAgent: (agent) => set({ agent }),
  select: (selected) => set({ selected }),
  openSession: (id, hint) =>
    set((s) => {
      const next: Partial<UiState> = { page: "sessions", selected: id, query: "", reveal: true };
      if (hint) {
        if (s.agent && s.agent !== hint.agent) next.agent = null;
        const now = Date.now();
        const since = rangeSince(s.range, now);
        if (since != null && hint.lastTs < since) {
          next.range = hint.lastTs >= (rangeSince("30d", now) ?? 0) ? "30d" : "all";
        }
      }
      return next;
    }),
  setRange: (range) => set({ range }),
  setSort: (key) =>
    set((s) => ({
      sort: s.sort.key === key ? { key, desc: !s.sort.desc } : { key, desc: true },
    })),
  setQuery: (query) => set({ query }),
  setLiveSort: (liveSort) => set({ liveSort }),
  setPalette: (palette) => set({ palette }),
  setARange: (aRange) => set({ aRange }),
  // 同一条提醒只显示一次；最多叠 3 条，新的在上
  pushToast: (a) => set((s) => (s.toasts.some((t) => t.id === a.id) ? {} : { toasts: [a, ...s.toasts].slice(0, 3) })),
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

useUi.subscribe(save);

/** 时间范围的起点（本地时间的零点）；null 表示不限 */
export function rangeSince(range: Range, now: number): number | null {
  switch (range) {
    case "today":
      return startOfDay(now);
    case "7d":
      return startOfDay(now, 6);
    case "30d":
      return startOfDay(now, 29);
    case "90d":
      return startOfDay(now, 89);
    default:
      return null;
  }
}

/** 当前实际生效的主题 */
export function resolveTheme(t: Theme): "dark" | "light" {
  if (t !== "system") return t;
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}
