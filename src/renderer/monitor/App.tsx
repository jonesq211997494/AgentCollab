import { useEffect, useLayoutEffect, useRef, type ComponentType } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { EmptyScreen, ImportScreen } from "./components/Setup";
import { Sidebar } from "./components/Sidebar";
import { Toasts } from "./components/Toasts";
import { onAlert, onPageVisibility, onReset, onServer, onSettings, onStatus, onUsage, pageHidden } from "./lib/api";
import { setCurrency } from "./lib/format";
import { useOverview, useSettings, useStatus } from "./lib/hooks";
import type { AppStatus } from "./lib/types";
import { AnalyticsPage } from "./pages/Analytics";
import { LivePage } from "./pages/Live";
import { OverviewPage } from "./pages/Overview";
import { QuotaPage } from "./pages/Quota";
import { SessionsPage } from "./pages/Sessions";
import { SourcesPage } from "./pages/Sources";
import { PAGES, resolveTheme, useUi, type Page } from "./stores/ui";

const PAGE_VIEW: Record<Page, ComponentType> = {
  overview: OverviewPage,
  live: LivePage,
  sessions: SessionsPage,
  analytics: AnalyticsPage,
  quota: QuotaPage,
  sources: SourcesPage,
};

export function App() {
  useThemeSync();
  useBackendEvents();
  useShortcuts();

  const page = useUi((s) => s.page);
  const { data: st } = useStatus();
  const ov = useOverview();
  const { data: settings } = useSettings();
  // 显示货币是模块级的格式化参数：先于子组件渲染设置好，换货币时以它为 key 重新挂载页面
  const currency = settings ? `${settings.currency}:${settings.cnyRate}` : "USD";
  if (settings) setCurrency(settings.currency, settings.cnyRate);
  const mainRef = useRef<HTMLElement>(null);

  const View = PAGE_VIEW[page];

  // 换页回到顶部。用 layout effect：要早于页面自己的 effect（会话页会把选中的行滚到视野里）
  useLayoutEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [page]);

  // 数据库还是空的：首次导入时显示进度，导入完仍没有数据就显示引导
  if (ov.isPending || (ov.data && ov.data.firstTs == null && !st)) return null;
  if (ov.data && ov.data.firstTs == null && st) {
    const importing = st.phase === "starting" || st.phase === "importing";
    // 导入刚结束、总览还没重新查询时，继续显示导入界面，避免闪一下空状态
    const arriving = st.phase === "ready" && (st.imported?.newEvents ?? 0) > 0;
    return (
      <div className="h-full overflow-y-auto">
        {importing || arriving ? <ImportScreen st={st} /> : <EmptyScreen st={st} />}
      </div>
    );
  }

  return (
    <div className="flex h-full">
      <Sidebar />
      <main ref={mainRef} className="min-w-0 flex-1 overflow-y-auto">
        <div key={`${page}|${currency}`} className="mx-auto flex max-w-[1680px] flex-col gap-5 px-7 pt-5 pb-8">
          <ErrorBoundary resetKey={page}>
            <View />
          </ErrorBoundary>
        </div>
      </main>
      <CommandPalette />
      <Toasts />
    </div>
  );
}

/** 把主题写到 <html data-theme>；"跟随系统"时监听系统切换 */
function useThemeSync() {
  const theme = useUi((s) => s.theme);
  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.theme = resolveTheme(theme);
    };
    apply();
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);
}

/** 节流：`ms` 内最多执行一次，最后一次调用一定会执行 */
function throttle(fn: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = 0;
  const call = () => {
    if (timer) return;
    timer = setTimeout(
      () => {
        timer = null;
        last = Date.now();
        fn();
      },
      Math.max(0, ms - (Date.now() - last)),
    );
  };
  call.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return call;
}

/**
 * 后端推送：新请求入库后刷新相关查询（只会重新请求当前页面用到的），采集状态直接写进缓存。
 * 会话列表比较大，刷新得慢一些。
 */
function useBackendEvents() {
  const qc = useQueryClient();
  useEffect(() => {
    let all = false;
    const touched = new Set<string>();
    const fast = throttle(() => {
      void qc.invalidateQueries({ queryKey: ["overview"] });
      void qc.invalidateQueries({ queryKey: ["live"] });
      if (all) void qc.invalidateQueries({ queryKey: ["session"] });
      else for (const id of touched) void qc.invalidateQueries({ queryKey: ["session", id] });
      all = false;
      touched.clear();
    }, 800);
    const slow = throttle(() => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["quota"] });
      void qc.invalidateQueries({ queryKey: ["officialQuotas"] });
      void qc.invalidateQueries({ queryKey: ["budgets"] });
    }, 3000);
    // 分析、数据源的查询比较重，新请求不影响大局，慢慢刷新；数据整体变了（导入完成、按新价格重算完）时马上刷新
    const lazyNow = () => {
      void qc.invalidateQueries({ queryKey: ["analytics"] });
      void qc.invalidateQueries({ queryKey: ["sources"] });
      void qc.invalidateQueries({ queryKey: ["modelPrices"] });
    };
    const lazy = throttle(lazyNow, 30_000);
    // 看不见时（窗口收在托盘里，或者切到了「协同」一栏）不刷新界面，只记下"错过了更新"，再出现时一次补上
    const hidden = pageHidden;
    let missed = false;
    const refresh = () => {
      if (hidden()) {
        missed = true;
        return;
      }
      const everything = all;
      fast();
      slow();
      if (everything) {
        lazy.cancel();
        lazyNow();
      } else lazy();
    };
    const onVisibility = () => {
      if (hidden() || !missed) return;
      missed = false;
      all = true;
      refresh();
    };
    const offVisibility = onPageVisibility(onVisibility);
    // 用量监控进程重新启动过：之前失败的查询、错过的事件一律重新查询
    const offReset = onReset(() => void qc.invalidateQueries());

    const offs = [
      onUsage((rows) => {
        if (rows.length === 0) all = true;
        else if (!hidden()) useUi.setState((s) => ({ beat: s.beat + 1 }));
        for (const r of rows) touched.add(r.sessionId);
        refresh();
      }),
      onAlert((a) => {
        void qc.invalidateQueries({ queryKey: ["alerts"] });
        void qc.invalidateQueries({ queryKey: ["quota"] });
        void qc.invalidateQueries({ queryKey: ["budgets"] });
        useUi.getState().pushToast(a);
      }),
      onServer(() => void qc.invalidateQueries({ queryKey: ["localService"] })),
      onSettings(() => void qc.invalidateQueries({ queryKey: ["settings"] })),
      onStatus((next) => {
        const prev = qc.getQueryData<AppStatus>(["status"]);
        qc.setQueryData(["status"], next);
        if (next.phase === "ready" && prev?.phase !== "ready") {
          all = true;
          refresh();
        }
      }),
    ];
    return () => {
      fast.cancel();
      slow.cancel();
      lazy.cancel();
      offVisibility();
      offReset();
      for (const off of offs) void off.then((f) => f());
    };
  }, [qc]);
}

/** 数字键 1–6 对应侧栏的页面顺序 */
const PAGE_KEYS: Record<string, Page> = Object.fromEntries(PAGES.map((p, i) => [String(i + 1), p]));

/**
 * Ctrl+K 命令面板，1–6 切换页面（不在输入框里时）。
 * Ctrl+Q 退出由 AgentCollab 窗口的菜单快捷键处理，这里不拦。
 */
function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ui = useUi.getState();
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && !e.shiftKey && key === "k") {
        e.preventDefault();
        ui.setPalette(!ui.palette);
        return;
      }
      if (mod || e.altKey || ui.palette || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const page = PAGE_KEYS[e.key];
      if (page) {
        e.preventDefault();
        ui.setPage(page);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
