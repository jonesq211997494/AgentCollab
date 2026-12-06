// 手写 SVG 图表：颜色全部引用主题变量，深浅色自动跟随。
// 约定：细柱、顶部小圆角、堆叠段之间留 2px 间隙；悬停显示十字线和提示；单系列不画图例。

import { useMemo, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { agentMeta } from "../lib/agents";
import { fmtClock, fmtHm, fmtMetric, fmtTokens, fmtUsd, metricValue, niceMetricScale, niceScale } from "../lib/format";
import type { Bucket, Metric, RequestBar, RequestRow } from "../lib/types";

const MIN = 60_000;

/** 顶部圆角的柱子 */
function barPath(x: number, yt: number, yb: number, w: number, r: number): string {
  const h = yb - yt;
  if (h <= 0 || w <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  if (rr <= 0.2) return `M${x},${yb}V${yt}H${x + w}V${yb}Z`;
  return `M${x},${yb}V${yt + rr}Q${x},${yt} ${x + rr},${yt}H${x + w - rr}Q${x + w},${yt} ${x + w},${yt + rr}V${yb}Z`;
}

/** 鼠标位置 → 第几个槽位 */
function slotAt(e: MouseEvent<SVGSVGElement>, vbWidth: number, x0: number, slot: number, n: number): number | null {
  const r = e.currentTarget.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * vbWidth;
  const i = Math.floor((x - x0) / slot);
  return i >= 0 && i < n ? i : null;
}

function keyNav(e: KeyboardEvent, cur: number | null, n: number, set: (i: number | null) => void) {
  if (e.key === "ArrowLeft") set(Math.max(0, (cur ?? n) - 1));
  else if (e.key === "ArrowRight") set(Math.min(n - 1, (cur ?? -1) + 1));
  else if (e.key === "Escape") set(null);
  else return;
  e.preventDefault();
}

// ── 迷你折线（KPI 卡片） ──
export function Sparkline({ values, width = 104, height = 34 }: { values: number[]; width?: number; height?: number }) {
  if (values.length === 0) return <svg width={width} height={height} aria-hidden="true" className="shrink-0" />;
  const max = Math.max(...values, 0);
  const span = max || 1;
  const pad = 4;
  const step = values.length > 1 ? (width - pad * 2) / (values.length - 1) : 0;
  const pts = values.map((v, i) => [
    values.length > 1 ? pad + i * step : width - pad,
    height - pad - (Math.max(0, v) / span) * (height - pad * 2),
  ]);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x!.toFixed(1)},${y!.toFixed(1)}`).join("");
  const [lx, ly] = pts[pts.length - 1]!;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="shrink-0 overflow-visible">
      <path d={d} fill="none" stroke="var(--text3)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={lx} cy={ly} r={4} fill="var(--accent)" stroke="var(--panel)" strokeWidth={2} />
    </svg>
  );
}

// ── 近 60 分钟每分钟用量（按 agent 堆叠） ──
interface MinuteSlot {
  start: number;
  values: Map<string, number>;
  total: number;
  requests: number;
}

export function useMinuteSlots(minutes: Bucket[], minuteStart: number, metric: Metric, agents: string[]): MinuteSlot[] {
  const key = agents.join("|");
  return useMemo(() => {
    const slots: MinuteSlot[] = Array.from({ length: 60 }, (_, i) => ({
      start: minuteStart + i * MIN,
      values: new Map(),
      total: 0,
      requests: 0,
    }));
    for (const b of minutes) {
      const i = Math.round((b.start - minuteStart) / MIN);
      const s = slots[i];
      if (!s || !agents.includes(b.agent)) continue;
      const v = metricValue(b.tokens, b.cost, metric);
      s.values.set(b.agent, (s.values.get(b.agent) ?? 0) + v);
      s.total += v;
      s.requests += b.requests;
    }
    return slots;
    // agents 用拼接后的键比较，避免每次渲染新数组触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minutes, minuteStart, metric, key]);
}

export function MinuteChart({ slots, agents, metric }: { slots: MinuteSlot[]; agents: string[]; metric: Metric }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 800;
  const X0 = 52;
  const X1 = 792;
  const YT = 14;
  const YB = 254;
  const n = slots.length;
  const slot = (X1 - X0) / n;
  const bw = Math.min(9, slot * 0.68);
  const max = Math.max(...slots.map((s) => s.total), 0);
  const { top, step } = niceMetricScale(max, metric, 4);
  const y = (v: number) => YB - (v / top) * (YB - YT);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);

  const peakIdx = slots.reduce((best, s, i) => (s.total > (slots[best]?.total ?? 0) ? i : best), 0);
  const total = slots.reduce((a, s) => a + s.total, 0);
  const h = hover != null ? slots[hover] : null;
  const leftPct = hover != null ? ((X0 + (hover + 0.5) * slot) / W) * 100 : 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="relative">
        <svg
          viewBox={`0 0 ${W} 280`}
          role="img"
          aria-label={`近 60 分钟每分钟用量，合计 ${fmtMetric(total, metric)}，峰值 ${fmtMetric(slots[peakIdx]?.total ?? 0, metric)}`}
          tabIndex={0}
          className="block h-auto w-full cursor-crosshair outline-none"
          onMouseMove={(e) => setHover(slotAt(e, W, X0, slot, n))}
          onMouseLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => keyNav(e, hover, n, setHover)}
        >
          {ticks.map((v, i) => (
            <g key={v}>
              <line x1={X0} x2={X1} y1={y(v)} y2={y(v)} stroke={i === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth={1} />
              <text x={X0 - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--text3)">
                {fmtMetric(v, metric)}
              </text>
            </g>
          ))}
          {slots.map((s, i) => {
            if (s.total <= 0) return null;
            const x = X0 + i * slot + (slot - bw) / 2;
            const parts = agents.map((a) => [a, s.values.get(a) ?? 0] as const).filter(([, v]) => v > 0);
            let cum = 0;
            let prevTop = YB;
            const segs: { d: string; color: string }[] = [];
            parts.forEach(([a, v], j) => {
              cum += v;
              let yt = y(cum);
              if (j === parts.length - 1 && YB - yt < 1.5) yt = YB - 1.5;
              const yb = j > 0 ? prevTop - 2 : prevTop;
              if (yb - yt >= 0.6) {
                segs.push({ d: barPath(x, yt, yb, bw, j === parts.length - 1 ? 2 : 0), color: agentMeta(a).color });
              }
              prevTop = yt;
            });
            const op = hover != null ? (hover === i ? 1 : 0.45) : i === n - 1 ? 0.6 : 1;
            return (
              <g key={s.start} opacity={op}>
                {segs.map((g, k) => (
                  <path key={k} d={g.d} fill={g.color} />
                ))}
              </g>
            );
          })}
          {slots.map((s, i) =>
            new Date(s.start).getMinutes() % 10 === 0 ? (
              <text key={s.start} x={X0 + (i + 0.5) * slot} y={272} textAnchor="middle" fontSize={11} fill="var(--text3)">
                {fmtHm(s.start)}
              </text>
            ) : null,
          )}
          {hover != null && (
            <line
              x1={X0 + (hover + 0.5) * slot}
              x2={X0 + (hover + 0.5) * slot}
              y1={YT}
              y2={YB}
              stroke="var(--text2)"
              strokeWidth={1}
              opacity={0.6}
            />
          )}
          {max === 0 && (
            <text x={(X0 + X1) / 2} y={(YT + YB) / 2} textAnchor="middle" fontSize={13} fill="var(--text3)">
              近 60 分钟没有请求
            </text>
          )}
        </svg>
        {h && (
          <div
            className="pointer-events-none absolute top-1.5 min-w-[180px] rounded-[10px] border border-line2 bg-panel px-3 py-2.5 text-xs"
            style={{
              left: `${leftPct}%`,
              transform: leftPct < 18 ? "translateX(-12%)" : leftPct > 82 ? "translateX(-92%)" : "translateX(-50%)",
              boxShadow: "var(--pop)",
            }}
          >
            <div className="text-fg3">
              {fmtHm(h.start)}–{fmtHm(h.start + MIN)}
              {hover === n - 1 ? " · 仍在累计" : ""}
            </div>
            <div className="num mt-0.5 mb-1.5 text-base font-semibold">
              {fmtMetric(h.total, metric)}
              <span className="ml-1.5 text-xs font-normal text-fg3">{h.requests} 次请求</span>
            </div>
            {agents.length > 1 &&
              agents
                .filter((a) => (h.values.get(a) ?? 0) > 0)
                .map((a) => (
                  <div key={a} className="flex items-center gap-2 leading-5">
                    <span className="h-0.5 w-3 shrink-0 rounded-sm" style={{ background: agentMeta(a).color }} />
                    <span className="num min-w-[54px] font-semibold">{fmtMetric(h.values.get(a) ?? 0, metric)}</span>
                    <span className="text-fg2">{agentMeta(a).name}</span>
                  </div>
                ))}
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-x-[18px] gap-y-1 text-xs text-fg3">
        <span>
          合计 <strong className="num font-semibold text-fg">{fmtMetric(total, metric)}</strong>
        </span>
        <span>
          平均 <strong className="num font-semibold text-fg">{fmtMetric(total / n, metric)}</strong>/分
        </span>
        <span>
          峰值 <strong className="num font-semibold text-fg">{fmtMetric(slots[peakIdx]?.total ?? 0, metric)}</strong>
          {max > 0 && `（${fmtHm(slots[peakIdx]!.start)}）`}
        </span>
        <span>
          当前分钟 <strong className="num font-semibold text-fg">{fmtMetric(slots[n - 1]?.total ?? 0, metric)}</strong>，仍在累计
        </span>
      </div>
    </div>
  );
}

// ── 实时会话卡片里的迷你柱图：最近 N 次请求，每次的 token ──
export function MiniBars({ bars, color, count = 30 }: { bars: RequestBar[]; color: string; count?: number }) {
  const shown = bars.slice(-count);
  const W = 300;
  const H = 44;
  const slot = W / count;
  const bw = Math.max(2, slot - 3);
  const offset = (count - shown.length) * slot;
  const max = Math.max(1, ...shown.map((b) => b.tokens));
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`最近 ${shown.length} 次请求的 token 数`}
      className="block h-11 w-full"
    >
      <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--grid)" strokeWidth={1} />
      {shown.map((b, i) => {
        const h = Math.max(1.5, (b.tokens / max) * (H - 2));
        const x = offset + i * slot + (slot - bw) / 2;
        return (
          <path key={`${b.ts}-${i}`} d={barPath(x, H - h, H, bw, 1.5)} fill={color} opacity={b.subagent ? 0.45 : 1}>
            <title>{`${fmtClock(b.ts)} · ${fmtTokens(b.tokens)} token · ${fmtUsd(b.cost, true)}${b.subagent ? " · 子代理" : ""}`}</title>
          </path>
        );
      })}
    </svg>
  );
}

// ── 会话详情：每次请求的构成、上下文增长 ──
export interface Slot {
  /** 第几次请求（从 1 开始，含两端） */
  from: number;
  to: number;
  tsFrom: number;
  tsTo: number;
  cacheRead: number;
  input: number;
  cacheWrite: number;
  output: number;
  cost: number;
  /** 槽位里最后一次主线程请求的上下文；没有主线程请求时沿用上一个 */
  ctx: number | null;
  sub: boolean;
  main: boolean;
  /** 上下文比上一个槽位明显变小：发生了自动压缩 */
  compact: boolean;
}

/** 请求太多时把相邻的请求合并成一个槽位，最多 `max` 个 */
export function buildSlots(requests: RequestRow[], max = 160): Slot[] {
  const k = Math.max(1, Math.ceil(requests.length / max));
  const out: Slot[] = [];
  let lastCtx: number | null = null;
  for (let i = 0; i < requests.length; i += k) {
    const part = requests.slice(i, i + k);
    const s: Slot = {
      from: i + 1,
      to: i + part.length,
      tsFrom: part[0]!.ts,
      tsTo: part[part.length - 1]!.ts,
      cacheRead: 0,
      input: 0,
      cacheWrite: 0,
      output: 0,
      cost: 0,
      ctx: lastCtx,
      sub: false,
      main: false,
      compact: false,
    };
    for (const r of part) {
      s.cacheRead += r.tokens.cacheRead;
      s.input += r.tokens.input;
      s.cacheWrite += r.tokens.cacheWrite;
      s.output += r.tokens.output;
      s.cost += r.cost ?? 0;
      if (r.subagentId) {
        s.sub = true;
      } else {
        s.main = true;
        const ctx = r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite;
        if (lastCtx != null && lastCtx > 20_000 && ctx < lastCtx * 0.6) s.compact = true;
        lastCtx = ctx;
      }
    }
    s.ctx = lastCtx;
    out.push(s);
  }
  return out;
}

export const TOKEN_PARTS = [
  { key: "cacheRead", name: "缓存读取", color: "var(--t1)" },
  { key: "input", name: "输入", color: "var(--t2)" },
  { key: "cacheWrite", name: "缓存写入", color: "var(--t3)" },
  { key: "output", name: "输出", color: "var(--t4)" },
] as const;

export function RequestChart({
  slots,
  hideCacheRead,
  hover,
  onHover,
}: {
  slots: Slot[];
  hideCacheRead: boolean;
  hover: number | null;
  onHover: (i: number | null) => void;
}) {
  const W = 360;
  const X0 = 44;
  const X1 = 354;
  const YT = 8;
  const YB = 128;
  const n = Math.max(1, slots.length);
  const slot = (X1 - X0) / n;
  const bw = Math.max(1, Math.min(10, slot * 0.72));
  const gap = bw >= 4 ? 1 : 0;
  const parts = TOKEN_PARTS.filter((p) => !(hideCacheRead && p.key === "cacheRead"));
  const totals = slots.map((s) => parts.reduce((a, p) => a + s[p.key], 0));
  const { top, step } = niceScale(Math.max(0, ...totals), 3);
  const y = (v: number) => YB - (v / top) * (YB - YT);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  return (
    <svg
      viewBox={`0 0 ${W} 150`}
      role="img"
      aria-label={`每次请求的 token 构成，共 ${slots.at(-1)?.to ?? 0} 次请求`}
      tabIndex={0}
      className="block h-auto w-full cursor-crosshair outline-none"
      onMouseMove={(e) => onHover(slotAt(e, W, X0, slot, slots.length))}
      onMouseLeave={() => onHover(null)}
      onKeyDown={(e) => keyNav(e, hover, slots.length, onHover)}
    >
      {ticks.map((v, i) => (
        <g key={v}>
          <line x1={X0} x2={X1} y1={y(v)} y2={y(v)} stroke={i === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth={1} />
          <text x={X0 - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="var(--text3)">
            {fmtTokens(v)}
          </text>
        </g>
      ))}
      {slots.map((s, i) => {
        const x = X0 + i * slot + (slot - bw) / 2;
        let cum = 0;
        let prevTop = YB;
        const visible = parts.filter((p) => s[p.key] > 0);
        return (
          <g key={s.from} opacity={hover != null && hover !== i ? 0.45 : s.main ? 1 : 0.55}>
            {visible.map((p, j) => {
              cum += s[p.key];
              const yt = y(cum);
              const yb = j > 0 ? prevTop - gap : prevTop;
              prevTop = yt;
              if (yb - yt < 0.5) return null;
              return <path key={p.key} d={barPath(x, yt, yb, bw, j === visible.length - 1 ? 1.5 : 0)} fill={p.color} />;
            })}
          </g>
        );
      })}
      {hover != null && (
        <line x1={X0 + (hover + 0.5) * slot} x2={X0 + (hover + 0.5) * slot} y1={YT} y2={YB} stroke="var(--text2)" strokeWidth={1} opacity={0.5} />
      )}
      <text x={X0} y={144} fontSize={10} fill="var(--text3)">
        第 1 次
      </text>
      <text x={X1} y={144} textAnchor="end" fontSize={10} fill="var(--text3)">
        第 {slots.at(-1)?.to ?? 0} 次
      </text>
    </svg>
  );
}

export function ContextChart({
  slots,
  window: win,
  hover,
  onHover,
}: {
  slots: Slot[];
  window: number | null;
  hover: number | null;
  onHover: (i: number | null) => void;
}) {
  const W = 360;
  const X0 = 44;
  const X1 = 354;
  // 顶部留出空间给"上限"标注：上限常常正好落在最高的刻度线上
  const YT = 20;
  const YB = 104;
  const n = Math.max(1, slots.length);
  const slot = (X1 - X0) / n;
  const maxCtx = Math.max(0, ...slots.map((s) => s.ctx ?? 0));
  const { top, step } = niceScale(Math.max(maxCtx, win ?? 0), 3);
  const y = (v: number) => YB - (v / top) * (YB - YT);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  const pts = slots.flatMap((s, i) => (s.ctx != null ? [[X0 + (i + 0.5) * slot, y(s.ctx)] as const] : []));
  const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
  const area = pts.length > 1 ? `${line}L${pts[pts.length - 1]![0].toFixed(1)},${YB}L${pts[0]![0].toFixed(1)},${YB}Z` : "";
  const hs = hover != null ? slots[hover] : null;
  return (
    <svg
      viewBox={`0 0 ${W} 124`}
      role="img"
      aria-label={`主线程上下文增长，峰值 ${fmtTokens(maxCtx)}${win ? `，上限 ${fmtTokens(win)}` : ""}`}
      className="block h-auto w-full cursor-crosshair"
      onMouseMove={(e) => onHover(slotAt(e, W, X0, slot, slots.length))}
      onMouseLeave={() => onHover(null)}
    >
      {ticks.map((v, i) => (
        <g key={v}>
          <line x1={X0} x2={X1} y1={y(v)} y2={y(v)} stroke={i === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth={1} />
          <text x={X0 - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="var(--text3)">
            {fmtTokens(v)}
          </text>
        </g>
      ))}
      {win != null && win <= top && (
        <g>
          <line x1={X0} x2={X1} y1={y(win)} y2={y(win)} stroke="var(--crit)" strokeWidth={1} opacity={0.7} strokeDasharray="4 3" />
          <text x={X1} y={y(win) - 5} textAnchor="end" fontSize={10} fill="var(--text2)">
            上限 {fmtTokens(win)}
          </text>
        </g>
      )}
      {area && <path d={area} fill="var(--accent)" opacity={0.1} />}
      {line && <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />}
      {slots.map((s, i) =>
        s.compact && s.ctx != null ? (
          <g key={s.from}>
            <circle cx={X0 + (i + 0.5) * slot} cy={y(s.ctx)} r={4} fill="var(--warn)" stroke="var(--panel)" strokeWidth={2} />
            <text x={X0 + (i + 0.5) * slot} y={y(s.ctx) - 8} textAnchor="middle" fontSize={10} fill="var(--text2)">
              压缩
            </text>
          </g>
        ) : null,
      )}
      {hs && hs.ctx != null && hover != null && (
        <g>
          <line x1={X0 + (hover + 0.5) * slot} x2={X0 + (hover + 0.5) * slot} y1={YT} y2={YB} stroke="var(--text2)" strokeWidth={1} opacity={0.5} />
          <circle cx={X0 + (hover + 0.5) * slot} cy={y(hs.ctx)} r={4} fill="var(--accent)" stroke="var(--panel)" strokeWidth={2} />
        </g>
      )}
      {pts.length === 0 && (
        <text x={(X0 + X1) / 2} y={(YT + YB) / 2} textAnchor="middle" fontSize={12} fill="var(--text3)">
          没有主线程请求
        </text>
      )}
    </svg>
  );
}
