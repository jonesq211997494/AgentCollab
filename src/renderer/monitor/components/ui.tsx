// 小组件：分段选择、agent 筛选、上下文占用条、状态标记、空状态等。

import clsx from "clsx";
import type { CSSProperties, ReactNode } from "react";
import { agentMeta } from "../lib/agents";
import { fmtAgo, fmtInt, fmtPct, fmtTokens } from "../lib/format";
import type { AlertLevel } from "../lib/types";
import { useUi } from "../stores/ui";
import { IconCheck, IconWarn } from "./Icons";

/** 最后一次请求在这么久以内算"运行中"（和后端 RUNNING_MS 一致） */
export const RUNNING_MS = 2 * 60_000;

export function Card({
  className,
  style,
  children,
  as: Tag = "article",
  ...rest
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  as?: "article" | "section" | "aside" | "div";
  "aria-label"?: string;
  id?: string;
}) {
  return (
    <Tag className={clsx("card", className)} style={style} {...rest}>
      {children}
    </Tag>
  );
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  label,
  small,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
  small?: boolean;
}) {
  return (
    <div className={clsx("tp-seg", small && "sm")} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Dot({ color, size = 8, className }: { color: string; size?: number; className?: string }) {
  return (
    <span
      className={clsx("inline-block shrink-0 rounded-full", className)}
      style={{ width: size, height: size, background: color }}
    />
  );
}

/** agent 筛选。只有一种 agent 时不显示（没得选） */
export function AgentChips({
  agents,
  value,
  onChange,
}: {
  agents: string[];
  value: string | null;
  onChange: (a: string | null) => void;
}) {
  if (agents.length < 2) return null;
  return (
    <div role="group" aria-label="按 Agent 筛选" className="flex flex-wrap gap-1.5">
      <button type="button" className="tp-chip" aria-pressed={value == null} onClick={() => onChange(null)}>
        全部
      </button>
      {agents.map((a) => (
        <button
          key={a}
          type="button"
          className="tp-chip"
          aria-pressed={value === a}
          onClick={() => onChange(value === a ? null : a)}
        >
          <Dot color={agentMeta(a).color} />
          {agentMeta(a).name}
        </button>
      ))}
    </div>
  );
}

export function contextLevel(pct: number): { color: string; hot: boolean } {
  if (pct >= 0.85) return { color: "var(--serious)", hot: true };
  if (pct >= 0.65) return { color: "var(--warn)", hot: pct >= 0.75 };
  return { color: "var(--accent)", hot: false };
}

/** 上下文占用条；不知道窗口大小时只显示 token 数 */
export function ContextBar({
  context,
  window: win,
  compact,
}: {
  context: number | null;
  window: number | null;
  compact?: boolean;
}) {
  if (context == null) return <span className="text-xs text-fg3">—</span>;
  if (!win) return <span className="num text-xs text-fg2">{fmtTokens(context)}</span>;
  const pct = Math.min(1, context / win);
  const { color, hot } = contextLevel(pct);
  return (
    <span className="flex items-center gap-2" title={`${fmtTokens(context)} / ${fmtTokens(win)}`}>
      <span className="bar-track flex-1" style={{ height: compact ? 6 : 8 }}>
        <span className="bar-fill" style={{ width: `${pct * 100}%`, background: color }} />
      </span>
      <span className="num inline-flex w-[52px] items-center justify-end gap-[3px] text-xs text-fg2">
        {hot && <IconWarn size={12} style={{ color: "var(--warn)" }} aria-label="接近上下文上限" />}
        {fmtPct(pct, 0)}
      </span>
    </span>
  );
}

export function sessionState(lastTs: number, now: number): { label: string; color: string; live: boolean } {
  const d = now - lastTs;
  if (d < RUNNING_MS) return { label: "运行中", color: "var(--good)", live: true };
  if (d < 60 * 60_000) return { label: `空闲 ${Math.max(2, Math.floor(d / 60_000))} 分钟`, color: "var(--text3)", live: false };
  return { label: `${fmtAgo(lastTs, now)}活动`, color: "var(--text3)", live: false };
}

export function StatusMark({ lastTs, now, pill }: { lastTs: number; now: number; pill?: boolean }) {
  const s = sessionState(lastTs, now);
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-fg2",
        pill && "h-6 rounded-full bg-panel2 px-2.5",
      )}
    >
      <span
        className={clsx("inline-block size-[7px] shrink-0 rounded-full", s.live && "live-dot")}
        style={{ background: s.color }}
      />
      {s.label}
    </span>
  );
}

export function Empty({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx("px-3 py-8 text-center text-[13px] text-fg3", className)}>{children}</div>;
}

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <span className={clsx("skeleton block", className)} style={style} />;
}

/** 开关 */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="tp-switch"
      onClick={() => onChange(!checked)}
    />
  );
}

/** 设置项的一行：左边名称和说明，右边控件 */
export function SettingRow({ label, desc, children }: { label: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-3 last:border-b-0">
      <div className="min-w-0 flex-[1_1_220px]">
        <div className="text-[13px] font-medium">{label}</div>
        {desc && <div className="mt-0.5 text-xs leading-relaxed text-fg3">{desc}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** "N 次缺价未计入"：点了跳到数据源页的模型价格，把缺的价格填上 */
export function MissingPrice({ n }: { n: number }) {
  const openPrices = useUi((s) => s.openPrices);
  return (
    <button
      type="button"
      className="underline decoration-dotted underline-offset-2 hover:text-accent"
      title="这些请求的模型不在价格表里。点这里去填价格，填上后会补算"
      onClick={openPrices}
    >
      {fmtInt(n)} 次缺价未计入
    </button>
  );
}

export function ErrorNote({ error, prefix = "查询失败" }: { error: unknown; prefix?: string }) {
  return (
    <div className="flex items-start gap-2 rounded-[10px] border border-line bg-bg px-3 py-2.5 text-xs text-fg2">
      <IconWarn size={14} style={{ color: "var(--warn)", flex: "none", marginTop: 2 }} />
      <span>
        {prefix}：{error instanceof Error ? error.message : String(error)}
      </span>
    </div>
  );
}

/** 提醒级别的图标：状态色总是配图标，不只靠颜色区分 */
export function LevelIcon({ level, size = 14 }: { level: AlertLevel; size?: number }) {
  if (level === "info") return <IconCheck size={size} style={{ color: "var(--good)", flex: "none", marginTop: 2 }} aria-label="提示" />;
  return (
    <IconWarn
      size={size}
      style={{ color: level === "critical" ? "var(--crit)" : "var(--warn)", flex: "none", marginTop: 2 }}
      aria-label={level === "critical" ? "严重" : "注意"}
    />
  );
}
