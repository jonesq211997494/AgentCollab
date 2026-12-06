// Ctrl K 命令面板：跳转页面、常用操作、按项目 / 标题 / 模型搜索会话。

import { useEffect, useMemo, useRef, useState } from "react";
import { api, host } from "../lib/api";
import { useNow, useSessions } from "../lib/hooks";
import { fmtWhen, METRIC_LABEL, modelLabel, projectName } from "../lib/format";
import type { Metric } from "../lib/types";
import { useUi } from "../stores/ui";
import { IconSearch } from "./Icons";
import { usePauseToggle, useThemeToggle } from "./PageHeader";

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
}

export function CommandPalette() {
  const open = useUi((s) => s.palette);
  if (!open) return null;
  return <Palette />;
}

function Palette() {
  const ui = useUi();
  const close = () => ui.setPalette(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { paused, toggle: togglePause } = usePauseToggle();
  const { dark, toggle: toggleTheme } = useThemeToggle();
  const sessions = useSessions("30d");
  const now = useNow(60_000);

  useEffect(() => input.current?.focus(), []);

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [
      { id: "p1", group: "页面", label: "总览", hint: "1", keywords: "overview zonglan", run: () => ui.setPage("overview") },
      { id: "p2", group: "页面", label: "实时会话", hint: "2", keywords: "live shishi", run: () => ui.setPage("live") },
      { id: "p3", group: "页面", label: "会话", hint: "3", keywords: "sessions huihua", run: () => ui.setPage("sessions") },
      { id: "p4", group: "页面", label: "分析", hint: "4", keywords: "analytics fenxi trend heatmap qushi", run: () => ui.setPage("analytics") },
      {
        id: "p5",
        group: "页面",
        label: "额度与提醒",
        hint: "5",
        keywords: "quota limit budget alert edu yusuan tixing",
        run: () => ui.setPage("quota"),
      },
      {
        id: "p6",
        group: "页面",
        label: "数据源与设置",
        hint: "6",
        keywords: "sources settings shujuyuan shezhi currency autostart",
        run: () => ui.setPage("sources"),
      },
      {
        id: "a-prices",
        group: "操作",
        label: "模型价格：查看、填写缺的价格",
        keywords: "price pricing model jiage moxing quejia",
        run: () => ui.openPrices(),
      },
      {
        id: "a-pause",
        group: "操作",
        label: paused ? "继续采集" : "暂停采集",
        keywords: "pause resume zanting jixu",
        run: () => void togglePause(),
      },
      {
        id: "a-theme",
        group: "操作",
        label: dark ? "切换到浅色主题" : "切换到深色主题",
        keywords: "theme dark light zhuti",
        run: toggleTheme,
      },
      { id: "a-sys", group: "操作", label: "主题跟随系统", keywords: "theme system zhuti", run: () => ui.setTheme("system") },
      ...(Object.keys(METRIC_LABEL) as Metric[])
        .filter((m) => m !== ui.metric)
        .map((m) => ({
          id: `m-${m}`,
          group: "操作",
          label: `统计口径改为 ${METRIC_LABEL[m]}`,
          keywords: "metric koujing",
          run: () => ui.setMetric(m),
        })),
    ];
    if (host?.platform === "desktop") {
      out.push({ id: "a-quit", group: "操作", label: "退出 AgentCollab", hint: "Ctrl Q", keywords: "quit exit tuichu", run: () => void api.quit() });
    }
    for (const s of sessions.data ?? []) {
      out.push({
        id: `s-${s.sessionId}`,
        group: "会话（近 30 天）",
        label: `${projectName(s.project)} · ${s.title ?? "未命名会话"}`,
        hint: fmtWhen(s.lastTs, now),
        keywords: `${s.project ?? ""} ${s.models.join(" ")} ${s.models.map(modelLabel).join(" ")} ${s.sessionId}`,
        run: () => ui.openSession(s.sessionId, { agent: s.agent, lastTs: s.lastTs }),
      });
    }
    return out;
    // ui 的方法是稳定的，只需关心会变的状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions.data, paused, dark, ui.metric, now]);

  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const match = (it: Item) => {
      const hay = `${it.label} ${it.keywords ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    };
    const res = items.filter(match);
    // 没有输入时会话只列最近 6 个
    let n = 0;
    return res.filter((it) => !it.id.startsWith("s-") || words.length > 0 || n++ < 6).slice(0, 60);
  }, [items, q]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const runAt = (i: number) => {
    const it = shown[i];
    if (!it) return;
    close();
    it.run();
  };

  let lastGroup = "";
  return (
    <div
      className="fixed inset-0 z-30 flex items-start justify-center px-4 pt-24 pb-4"
      style={{ background: "var(--scrim)" }}
      onMouseDown={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="fade-in w-full max-w-[580px] overflow-hidden rounded-2xl border border-line2 bg-panel"
        style={{ boxShadow: "var(--pop)" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3.5">
          <IconSearch size={18} className="shrink-0 text-fg3" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") setSel((s) => Math.min(shown.length - 1, s + 1));
              else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
              else if (e.key === "Enter") runAt(sel);
              else if (e.key === "Escape") close();
              else return;
              e.preventDefault();
            }}
            placeholder="输入页面、操作，或搜索项目 / 会话标题 / 模型…"
            aria-label="搜索命令、页面或会话"
            autoComplete="off"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 border-0 bg-transparent text-[15px] text-fg outline-none placeholder:text-fg3"
          />
          <button type="button" className="kbd cursor-pointer" onClick={close}>
            Esc
          </button>
        </div>
        <div ref={listRef} className="max-h-[380px] overflow-auto px-2 pt-1.5 pb-2.5" role="listbox">
          {shown.map((it, i) => {
            const header = it.group !== lastGroup;
            lastGroup = it.group;
            return (
              <div key={it.id}>
                {header && <div className="px-3 pt-2.5 pb-1 text-[11px] font-semibold tracking-[0.04em] text-fg3">{it.group}</div>}
                <button
                  type="button"
                  role="option"
                  data-idx={i}
                  aria-selected={i === sel}
                  className="tp-cmd"
                  onMouseMove={() => setSel(i)}
                  onClick={() => runAt(i)}
                >
                  <span className="min-w-0 truncate">{it.label}</span>
                  {it.hint && <span className="shrink-0 text-xs text-fg3">{it.hint}</span>}
                </button>
              </div>
            );
          })}
          {shown.length === 0 && <div className="px-3 py-5 text-[13px] text-fg3">没有匹配的命令或会话</div>}
        </div>
        <div className="flex gap-4 border-t border-line px-4 py-2.5 text-xs text-fg3">
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>数字键 1–6 切换页面</span>
        </div>
      </div>
    </div>
  );
}
