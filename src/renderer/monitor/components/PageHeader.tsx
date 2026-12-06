import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api, host } from "../lib/api";
import { fmtClock, fmtDate } from "../lib/format";
import { useNow, useStatus } from "../lib/hooks";
import { resolveTheme, useUi } from "../stores/ui";
import { IconMoon, IconPause, IconSearch, IconSun } from "./Icons";

export function PageHeader({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  const setPalette = useUi((s) => s.setPalette);
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
      <div className="min-w-0 flex-[1_1_240px]">
        <h1 className="m-0 text-[24px] leading-tight font-semibold tracking-[-0.01em]">{title}</h1>
        {sub && <p className="mt-0.5 text-[13px] text-fg3">{sub}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {children}
        <button
          type="button"
          className="tp-btn min-w-[200px] justify-between"
          onClick={() => setPalette(true)}
          aria-keyshortcuts="Control+K"
        >
          <span className="inline-flex items-center gap-2 text-fg3">
            <IconSearch size={16} />
            搜索或跳转…
          </span>
          <kbd className="kbd">Ctrl K</kbd>
        </button>
        <LiveToggle />
        {/* 嵌在 AgentCollab 里时主题在「设置 → 常规」里切，这里不再放一个 */}
        {!host && <ThemeToggle />}
      </div>
    </header>
  );
}

/** 每秒走一次的时钟。单独成组件，只有它自己每秒重渲染，页面其余部分不跟着刷新 */
export function Clock({ date }: { date?: boolean }) {
  const now = useNow(1000);
  return (
    <span className="num">
      {date && `${fmtDate(now)} · `}
      {fmtClock(now)}
    </span>
  );
}

export function usePauseToggle() {
  const qc = useQueryClient();
  const { data: st } = useStatus();
  const paused = st?.paused ?? false;
  return {
    paused,
    toggle: async () => {
      const next = await api.setPaused(!paused);
      qc.setQueryData(["status"], next);
    },
  };
}

function LiveToggle() {
  const { paused, toggle } = usePauseToggle();
  const beat = useUi((s) => s.beat);
  return (
    <button
      type="button"
      className="tp-btn"
      onClick={toggle}
      aria-label={paused ? "继续采集" : "暂停采集"}
      title={paused ? "继续采集：补上暂停期间的新请求" : "暂停采集：新请求暂不入库"}
    >
      {paused ? (
        <>
          <IconPause style={{ color: "var(--text3)" }} />
          已暂停 · 点击继续
        </>
      ) : (
        <>
          <span key={beat} className="live-dot inline-block size-2 rounded-full" style={{ background: "var(--good)" }} />
          实时采集中
        </>
      )}
    </button>
  );
}

export function useThemeToggle() {
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const dark = resolveTheme(theme) === "dark";
  return { dark, toggle: () => setTheme(dark ? "light" : "dark") };
}

function ThemeToggle() {
  const { dark, toggle } = useThemeToggle();
  return (
    <button
      type="button"
      className="tp-btn icon"
      onClick={toggle}
      aria-label={dark ? "切换到浅色主题" : "切换到深色主题"}
      title={dark ? "切换到浅色主题" : "切换到深色主题"}
    >
      {dark ? <IconSun /> : <IconMoon />}
    </button>
  );
}
