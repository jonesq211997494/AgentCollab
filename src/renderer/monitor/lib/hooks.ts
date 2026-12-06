import { useCallback, useEffect, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { Budget, ModelPrices, PriceOverride, Settings } from "./types";
import { rangeSince, type Range } from "../stores/ui";

/** 每 `ms` 毫秒更新一次的当前时间（时钟、"x 秒前"、运行状态） */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/**
 * 元素的实际宽度（像素），尺寸变化时更新。图表按像素画，文字不会随容器缩放变形。
 * 返回的 ref 回调挂到要量的元素上。
 */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [width, setWidth] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el) return;
    setWidth(Math.round(el.getBoundingClientRect().width));
    ro.current = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w != null) setWidth(Math.round(w));
    });
    ro.current.observe(el);
  }, []);
  return [ref, width];
}

/** 媒体查询是否命中，窗口尺寸变化时更新 */
export function useMediaQuery(query: string): boolean {
  const [hit, setHit] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const update = () => setHit(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [query]);
  return hit;
}

export function useStatus() {
  return useQuery({ queryKey: ["status"], queryFn: api.status, staleTime: Infinity });
}

export function useOverview() {
  // 有新请求时由事件触发刷新；定时刷新让分钟图的时间轴照常走
  return useQuery({ queryKey: ["overview"], queryFn: api.overview, refetchInterval: 15_000 });
}

export function useLive() {
  return useQuery({ queryKey: ["live"], queryFn: api.live, refetchInterval: 15_000 });
}

export function useSessions(range: Range) {
  // 起点按天取整，同一天内查询键不变
  const since = rangeSince(range, Date.now());
  return useQuery({
    queryKey: ["sessions", since],
    queryFn: () => api.sessions(since),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

export function useSessionDetail(id: string | null) {
  return useQuery({
    queryKey: ["session", id],
    queryFn: () => api.sessionDetail(id!),
    enabled: id != null,
    placeholderData: keepPreviousData,
  });
}

// ── 额度、提醒、预算、设置 ──

export function useQuota() {
  // 新请求入库时由事件触发刷新；定时刷新让"预计用完时间"和窗口状态随时间推进
  return useQuery({ queryKey: ["quota"], queryFn: api.quotaStatus, refetchInterval: 30_000 });
}

export function useOfficialQuotas() {
  return useQuery({ queryKey: ["officialQuotas"], queryFn: api.officialQuotas, refetchInterval: 60_000 });
}

export function useAlerts(limit = 50) {
  return useQuery({ queryKey: ["alerts", limit], queryFn: () => api.alertLog(limit), refetchInterval: 60_000 });
}

export function useBudgets() {
  return useQuery({ queryKey: ["budgets"], queryFn: api.budgets, refetchInterval: 60_000 });
}

export function useBudgetOptions(enabled: boolean) {
  return useQuery({ queryKey: ["budgetOptions"], queryFn: api.budgetOptions, enabled, staleTime: 60_000 });
}

export function useSettings() {
  return useQuery({ queryKey: ["settings"], queryFn: api.settings, staleTime: Infinity });
}

/** 保存设置：成功后写回缓存，并刷新受影响的查询（上限、提醒口径会改变额度状态） */
export function useSaveSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: Settings) => api.saveSettings(s),
    // 先写进缓存：连续改几项时，后一次保存基于前一次的结果，不会把刚改的值盖回去
    onMutate: (s) => {
      const prev = qc.getQueryData<Settings>(["settings"]);
      qc.setQueryData(["settings"], s);
      return { prev };
    },
    onError: (_e, _s, ctx) => {
      if (ctx?.prev) qc.setQueryData(["settings"], ctx.prev);
    },
    onSuccess: (saved) => {
      qc.setQueryData(["settings"], saved);
      void qc.invalidateQueries({ queryKey: ["quota"] });
    },
  });
}

export function useSaveBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Budget) => api.saveBudget(b),
    onSuccess: (views) => qc.setQueryData(["budgets"], views),
  });
}

export function useDeleteBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteBudget(id),
    onSuccess: (views) => qc.setQueryData(["budgets"], views),
  });
}

/** 开机自启（单独打开页面预览时由 mock 模拟） */
export function useAutostart() {
  return useQuery({ queryKey: ["autostart"], queryFn: api.autostart, staleTime: Infinity });
}

export function useSetAutostart() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => api.setAutostart(on),
    onSuccess: (on) => qc.setQueryData(["autostart"], on),
  });
}

/** 宿主（AgentCollab）的信息：桌面版还是网页调试模式、关窗口后是否留在托盘、开关悬浮窗的命令 */
export function useHostInfo() {
  return useQuery({ queryKey: ["hostInfo"], queryFn: api.hostInfo, staleTime: Infinity });
}

export function useSetCloseToTray() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => api.setCloseToTray(on),
    onSuccess: (info) => qc.setQueryData(["hostInfo"], info),
  });
}

// ── 分析、数据源 ──

export function useAnalytics(range: Range) {
  const since = rangeSince(range, Date.now());
  return useQuery({
    queryKey: ["analytics", since],
    queryFn: () => api.analytics(since),
    placeholderData: keepPreviousData,
    refetchInterval: 5 * 60_000,
  });
}

/** 本地服务的状态：在数据源页时每 3 秒刷新一次 */
export function useLocalService() {
  return useQuery({ queryKey: ["localService"], queryFn: api.localService, refetchInterval: 3_000 });
}

export function useSources() {
  return useQuery({ queryKey: ["sources"], queryFn: api.sources, refetchInterval: 60_000 });
}

/** 模型和单价。正在按新价格重算时每秒查一次，算完由后端的全量刷新事件再更新一次 */
export function useModelPrices() {
  return useQuery({
    queryKey: ["modelPrices"],
    queryFn: api.modelPrices,
    refetchInterval: (q) => (q.state.data?.repricing ? 1_000 : 60_000),
  });
}

/** 改手动价格：结果直接写进缓存；计价口径变了，数据源页的"价格表"一栏也要刷新 */
function useOnPrices() {
  const qc = useQueryClient();
  return (p: ModelPrices) => {
    qc.setQueryData(["modelPrices"], p);
    void qc.invalidateQueries({ queryKey: ["sources"] });
  };
}

export function useSavePriceOverride() {
  const onPrices = useOnPrices();
  return useMutation({
    mutationFn: ({ price, previous }: { price: PriceOverride; previous: string | null }) =>
      api.savePriceOverride(price, previous),
    onSuccess: onPrices,
  });
}

export function useDeletePriceOverride() {
  const onPrices = useOnPrices();
  return useMutation({ mutationFn: (model: string) => api.deletePriceOverride(model), onSuccess: onPrices });
}

/**
 * 判断一行是不是打开页面之后才出现的。这样的行带上 `row-new` 类：
 * CSS 动画只在元素插入时播放一次，所以新行会闪一下，已有的行不受影响。
 */
export function useIsNew(keys: string[] | undefined): (key: string) => boolean {
  const initial = useRef<Set<string> | null>(null);
  if (initial.current == null && keys && keys.length > 0) initial.current = new Set(keys);
  return (k) => initial.current != null && !initial.current.has(k);
}
