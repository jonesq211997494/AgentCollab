// 分析：一段时间的用量趋势、日历热力图、星期 × 小时热力图、token 构成和缓存、模型 / 项目排行。
// 图表按像素画（量容器宽度），文字大小不随窗口缩放。

import { useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Sparkline, TOKEN_PARTS } from "../components/charts";
import { PageHeader } from "../components/PageHeader";
import { Card, Dot, Empty, ErrorNote, MissingPrice, Seg, Skeleton } from "../components/ui";
import { agentMeta, sortAgents } from "../lib/agents";
import {
  cacheHitRate,
  fmtDate,
  fmtInt,
  fmtMetric,
  fmtPct,
  fmtTokens,
  fmtUsd,
  METRIC_LABEL,
  metricValue,
  modelLabel,
  niceMetricScale,
  projectName,
  startOfDay,
} from "../lib/format";
import { useAnalytics, useWidth } from "../lib/hooks";
import type { Analytics, HourCell, Metric, Share, TokenDto } from "../lib/types";
import { useUi, type Range } from "../stores/ui";
import { ExportButton } from "./Export";
import { METRIC_OPTIONS } from "./Overview";

const RANGE_OPTIONS = [
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
  { value: "90d", label: "近 90 天" },
  { value: "all", label: "全部" },
] as const satisfies readonly { value: Range; label: string }[];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/** 超过这么多天时趋势图按周合并 */
const WEEKLY_OVER = 120;

/** 顺序色阶：没有用量是底色，越多越接近强调色（深浅主题下都是"越多越醒目"） */
const HEAT = [
  "var(--panel2)",
  "color-mix(in oklab, var(--accent) 28%, var(--panel2))",
  "color-mix(in oklab, var(--accent) 50%, var(--panel2))",
  "color-mix(in oklab, var(--accent) 75%, var(--panel2))",
  "var(--accent)",
];

function heatLevel(v: number, max: number): number {
  if (!(v > 0) || !(max > 0)) return 0;
  return Math.min(4, Math.max(1, Math.ceil((v / max) * 4)));
}

// ── 数据整理 ──

interface Point {
  /** 本地 0 点 */
  ts: number;
  /** 下一段的起点 */
  end: number;
  values: Map<string, number>;
  total: number;
  requests: number;
  tokens: TokenDto;
  cost: number;
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function addDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}
function emptyTokens(): TokenDto {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0, total: 0 };
}
function addTokens(a: TokenDto, b: TokenDto) {
  a.input += b.input;
  a.output += b.output;
  a.reasoning += b.reasoning;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  a.webSearch += b.webSearch;
  a.total += b.total;
}
function newPoint(ts: number, end: number): Point {
  return { ts, end, values: new Map(), total: 0, requests: 0, tokens: emptyTokens(), cost: 0 };
}
function merge(into: Point, p: Point) {
  for (const [k, v] of p.values) into.values.set(k, (into.values.get(k) ?? 0) + v);
  into.total += p.total;
  into.requests += p.requests;
  into.cost += p.cost;
  addTokens(into.tokens, p.tokens);
}

/** 每天一个点（没有请求的日子补零） */
function buildDays(a: Analytics, metric: Metric): Point[] {
  const rows = new Map<string, Analytics["days"]>();
  for (const r of a.days) (rows.get(r.day) ?? rows.set(r.day, []).get(r.day)!).push(r);
  const out: Point[] = [];
  const last = startOfDay(a.to);
  for (let t = startOfDay(a.from); t <= last; t = addDays(t, 1)) {
    const p = newPoint(t, addDays(t, 1));
    for (const r of rows.get(dayKey(t)) ?? []) {
      const v = metricValue(r.tokens, r.cost, metric);
      p.values.set(r.agent, (p.values.get(r.agent) ?? 0) + v);
      p.total += v;
      p.requests += r.requests;
      p.cost += r.cost;
      addTokens(p.tokens, r.tokens);
    }
    out.push(p);
  }
  return out;
}

/** 按周合并（周一开始） */
function toWeeks(days: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of days) {
    const monday = addDays(p.ts, -((new Date(p.ts).getDay() + 6) % 7));
    let w = out[out.length - 1];
    if (!w || w.ts !== monday) {
      w = newPoint(monday, addDays(monday, 7));
      out.push(w);
    }
    merge(w, p);
  }
  return out;
}

function md(ms: number, withYear = false): string {
  const d = new Date(ms);
  return `${withYear ? `${d.getFullYear()}年` : ""}${d.getMonth() + 1}月${d.getDate()}日`;
}

function spanLabel(from: number, to: number): string {
  const y = new Date(from).getFullYear() !== new Date(to).getFullYear();
  return `${md(from, y)} – ${md(to, y)}`;
}

// ── 页面 ──

export function AnalyticsPage() {
  const range = useUi((s) => s.aRange);
  const setRange = useUi((s) => s.setARange);
  const metric = useUi((s) => s.metric);
  const setMetric = useUi((s) => s.setMetric);
  const { data, error } = useAnalytics(range);
  return (
    <>
      <PageHeader
        title="分析"
        sub={data ? `${spanLabel(data.from, data.to)} · ${fmtInt(data.totals.requests)} 次请求 · ${fmtInt(data.totals.sessions)} 个会话` : "加载中"}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
        <Seg label="时间范围" value={range} options={RANGE_OPTIONS} onChange={setRange} />
        <Seg label="统计口径" value={metric} options={METRIC_OPTIONS} onChange={setMetric} />
        <ExportButton
          range={range}
          rangeLabel={
            (RANGE_OPTIONS.find((o) => o.value === range)?.label ?? "全部") +
            (data && data.totals.requests > 0 ? ` · ${spanLabel(data.from, data.to)}` : "")
          }
        />
      </div>
      {error && <ErrorNote error={error} />}
      {data ? (
        data.totals.requests === 0 ? (
          <Card>
            <Empty className="py-16">这段时间没有请求</Empty>
          </Card>
        ) : (
          <AnalyticsBody a={data} metric={metric} />
        )
      ) : (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-[122px] rounded-[14px]" />
          <Skeleton className="h-[340px] rounded-[14px]" />
        </div>
      )}
    </>
  );
}

function AnalyticsBody({ a, metric }: { a: Analytics; metric: Metric }) {
  const days = useMemo(() => buildDays(a, metric), [a, metric]);
  const weekly = days.length > WEEKLY_OVER;
  const points = useMemo(() => (weekly ? toWeeks(days) : days), [days, weekly]);
  const agents = useMemo(() => sortAgents(a.byAgent.map((s) => s.key)), [a]);
  return (
    <>
      <Tiles a={a} days={days} />
      <Card className="flex flex-col gap-3 px-5 pt-[18px] pb-3.5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div>
            <h3 className="m-0 text-sm font-semibold">{weekly ? "每周用量" : "每日用量"}</h3>
            <p className="mt-0.5 text-xs text-fg3">
              {METRIC_LABEL[metric]} · 按本机日期{weekly ? " · 天数较多，按周合并" : ""}
            </p>
          </div>
          {agents.length > 1 && (
            <div aria-label="图例" className="flex flex-wrap gap-x-3.5 gap-y-1.5 text-xs text-fg2">
              {agents.map((ag) => (
                <span key={ag} className="inline-flex items-center gap-1.5">
                  <span className="size-2.5 rounded-[3px]" style={{ background: agentMeta(ag).color }} />
                  {agentMeta(ag).name}
                </span>
              ))}
            </div>
          )}
        </div>
        <TrendChart points={points} agents={agents} metric={metric} weekly={weekly} />
      </Card>
      <div className="flex flex-wrap items-stretch gap-4">
        {days.length >= 21 && <CalendarCard days={days} metric={metric} />}
        <HourCard heat={a.heat} metric={metric} />
      </div>
      <div className="flex flex-wrap items-start gap-4">
        <Composition a={a} />
        <Ranking
          title="按模型"
          rows={a.byModel}
          metric={metric}
          limit={10}
          render={(k) => (
            <span className="truncate font-mono" title={k}>
              {modelLabel(k)}
            </span>
          )}
        />
        <Ranking
          title="按项目"
          rows={a.byProject}
          metric={metric}
          limit={12}
          note={a.byProject.length >= 50 ? "只统计费用最高的 50 个项目" : undefined}
          render={(k) => (
            <span className="truncate" title={k || undefined}>
              {k ? projectName(k) : "（没有工作目录）"}
            </span>
          )}
        />
        {agents.length > 1 && (
          <Ranking
            title="按 Agent"
            rows={a.byAgent}
            metric={metric}
            limit={8}
            render={(k) => (
              <span className="inline-flex min-w-0 items-center gap-2">
                <Dot color={agentMeta(k).color} />
                <span className="truncate">{agentMeta(k).name}</span>
              </span>
            )}
          />
        )}
      </div>
    </>
  );
}

// ── 概况 ──

function Tile({ label, value, foot, spark }: { label: string; value: ReactNode; foot: ReactNode; spark: number[] }) {
  return (
    <Card className="flex min-w-0 flex-col gap-2 px-[18px] py-4">
      <div className="text-[13px] text-fg2">{label}</div>
      <div className="flex items-end justify-between gap-3">
        <span className="num text-[28px] leading-[1.1] font-semibold tracking-[-0.02em] whitespace-nowrap">{value}</span>
        <Sparkline values={spark} />
      </div>
      <div className="text-xs text-fg3">{foot}</div>
    </Card>
  );
}

function Tiles({ a, days }: { a: Analytics; days: Point[] }) {
  const t = a.totals;
  const n = Math.max(1, days.length);
  const hit = cacheHitRate(t.tokens);
  return (
    <section aria-label="概况" className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
      <Tile
        label="折算费用"
        value={fmtUsd(t.cost)}
        spark={days.map((p) => p.cost)}
        foot={
          <>
            日均 <span className="font-medium text-fg2">{fmtUsd(t.cost / n)}</span>
            {t.missingPrice > 0 && (
              <>
                {" · "}
                <MissingPrice n={t.missingPrice} />
              </>
            )}
          </>
        }
      />
      <Tile
        label="Token（含缓存）"
        value={fmtTokens(t.tokens.total)}
        spark={days.map((p) => p.tokens.total)}
        foot={
          <>
            不含缓存读取 <span className="font-medium text-fg2">{fmtTokens(t.tokens.total - t.tokens.cacheRead)}</span>
          </>
        }
      />
      <Tile
        label="请求"
        value={fmtInt(t.requests)}
        spark={days.map((p) => p.requests)}
        foot={
          <>
            <span className="font-medium text-fg2">{fmtInt(t.sessions)}</span> 个会话 · 日均 {fmtInt(t.requests / n)} 次
          </>
        }
      />
      <Tile
        label="缓存命中率"
        value={hit == null ? "—" : fmtPct(hit, 1)}
        spark={days.map((p) => cacheHitRate(p.tokens) ?? 0)}
        foot={
          <>
            缓存为你省下约 <span className="font-medium text-fg2">{fmtUsd(a.cacheSaved)}</span>
          </>
        }
      />
    </section>
  );
}

// ── 趋势图：每天（或每周）按 agent 堆叠的柱子 ──

function barPath(x: number, yt: number, yb: number, w: number, r: number): string {
  const h = yb - yt;
  if (h <= 0 || w <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  if (rr <= 0.2) return `M${x},${yb}V${yt}H${x + w}V${yb}Z`;
  return `M${x},${yb}V${yt + rr}Q${x},${yt} ${x + rr},${yt}H${x + w - rr}Q${x + w},${yt} ${x + w},${yt + rr}V${yb}Z`;
}

function TrendChart({ points, agents, metric, weekly }: { points: Point[]; agents: string[]; metric: Metric; weekly: boolean }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(320, width || 800);
  const H = 262;
  const X0 = 58;
  const X1 = W - 10;
  const YT = 16;
  const YB = 230;
  const n = points.length;
  const slot = (X1 - X0) / Math.max(1, n);
  const bw = Math.max(2, Math.min(22, slot * 0.66));
  const max = Math.max(0, ...points.map((p) => p.total));
  const { top, step } = niceMetricScale(max, metric, 4);
  const y = (v: number) => YB - (v / top) * (YB - YT);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  const avg = points.reduce((s, p) => s + p.total, 0) / Math.max(1, n);
  // 标签间距至少 60px；从最近的一天往前数，保证最后一根柱子有标签
  const every = Math.max(1, Math.ceil(60 / slot));
  const today = startOfDay(Date.now());

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const i = Math.floor((x - X0) / slot);
    setHover(i >= 0 && i < n ? i : null);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft") setHover((h) => Math.max(0, (h ?? n) - 1));
    else if (e.key === "ArrowRight") setHover((h) => Math.min(n - 1, (h ?? -1) + 1));
    else if (e.key === "Escape") setHover(null);
    else return;
    e.preventDefault();
  };
  const h = hover != null ? points[hover] : null;
  const hx = hover != null ? X0 + (hover + 0.5) * slot : 0;

  return (
    <div ref={box} className="relative">
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${weekly ? "每周" : "每日"}用量，平均 ${fmtMetric(avg, metric)}，最高 ${fmtMetric(max, metric)}`}
        tabIndex={0}
        className="block max-w-full cursor-crosshair outline-none"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        onBlur={() => setHover(null)}
        onKeyDown={onKey}
      >
        {ticks.map((v, i) => (
          <g key={v}>
            <line x1={X0} x2={X1} y1={y(v)} y2={y(v)} stroke={i === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth={1} />
            <text x={X0 - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--text3)">
              {fmtMetric(v, metric)}
            </text>
          </g>
        ))}
        {points.map((p, i) => {
          if (p.total <= 0) return null;
          const x = X0 + i * slot + (slot - bw) / 2;
          const parts = agents.map((a) => [a, p.values.get(a) ?? 0] as const).filter(([, v]) => v > 0);
          let cum = 0;
          let prevTop = YB;
          const segs: { d: string; color: string }[] = [];
          parts.forEach(([a, v], j) => {
            cum += v;
            let yt = y(cum);
            if (j === parts.length - 1 && YB - yt < 1.5) yt = YB - 1.5;
            const yb = j > 0 ? prevTop - 2 : prevTop;
            if (yb - yt >= 0.6) segs.push({ d: barPath(x, yt, yb, bw, j === parts.length - 1 ? 3 : 0), color: agentMeta(a).color });
            prevTop = yt;
          });
          const current = p.end > today && p.ts <= today;
          const op = hover != null ? (hover === i ? 1 : 0.45) : current ? 0.65 : 1;
          return (
            <g key={p.ts} opacity={op}>
              {segs.map((g, k) => (
                <path key={k} d={g.d} fill={g.color} />
              ))}
            </g>
          );
        })}
        {avg > 0 && (
          <g pointerEvents="none">
            <line x1={X0} x2={X1} y1={y(avg)} y2={y(avg)} stroke="var(--text2)" strokeWidth={1} strokeDasharray="4 4" opacity={0.7} />
            <text
              x={X1}
              y={y(avg) - 6}
              textAnchor="end"
              fontSize={11}
              fill="var(--text2)"
              stroke="var(--panel)"
              strokeWidth={4}
              strokeLinejoin="round"
              paintOrder="stroke"
            >
              {weekly ? "周均" : "日均"} {fmtMetric(avg, metric)}
            </text>
          </g>
        )}
        {points.map((p, i) =>
          (n - 1 - i) % every === 0 ? (
            <text key={p.ts} x={X0 + (i + 0.5) * slot} y={250} textAnchor="middle" fontSize={11} fill="var(--text3)">
              {new Date(p.ts).getMonth() + 1}/{new Date(p.ts).getDate()}
            </text>
          ) : null,
        )}
      </svg>
      {h && (
        <div
          className="pointer-events-none absolute top-1 min-w-[180px] rounded-[10px] border border-line2 bg-panel px-3 py-2.5 text-xs"
          style={{
            left: hx,
            transform: hx < W * 0.18 ? "translateX(-12%)" : hx > W * 0.82 ? "translateX(-92%)" : "translateX(-50%)",
            boxShadow: "var(--pop)",
          }}
        >
          <div className="text-fg3">
            {weekly ? `${md(h.ts)} – ${md(addDays(h.end, -1))}` : fmtDate(h.ts)}
            {h.end > today && h.ts <= today ? " · 仍在累计" : ""}
          </div>
          <div className="num mt-0.5 mb-1.5 text-base font-semibold">
            {fmtMetric(h.total, metric)}
            <span className="ml-1.5 text-xs font-normal text-fg3">{fmtInt(h.requests)} 次请求</span>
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
  );
}

// ── 日历热力图 ──

function HeatLegend() {
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-fg3">
      少
      {HEAT.map((c) => (
        <span key={c} className="inline-block size-[11px] rounded-[3px]" style={{ background: c }} />
      ))}
      多
    </span>
  );
}

function CalendarCard({ days, metric }: { days: Point[]; metric: Metric }) {
  const [hover, setHover] = useState<Point | null>(null);
  // 最多显示最近 53 周
  const shown = days.slice(-371);
  const first = shown[0]!.ts;
  const firstMonday = addDays(first, -((new Date(first).getDay() + 6) % 7));
  const C = 13;
  const G = 3;
  const LW = 26;
  const TH = 18;
  const cells = shown.map((p) => {
    const idx = Math.round((p.ts - firstMonday) / 86_400_000);
    return { p, col: Math.floor(idx / 7), row: idx % 7 };
  });
  const cols = (cells[cells.length - 1]?.col ?? 0) + 1;
  const W = LW + cols * (C + G);
  const H = TH + 7 * (C + G);
  const max = Math.max(0, ...shown.map((p) => p.total));
  const months: { col: number; label: string }[] = [];
  for (const c of cells) {
    const d = new Date(c.p.ts);
    if ((d.getDate() === 1 || c === cells[0]) && !months.some((m) => m.col === c.col)) {
      const prev = months[months.length - 1];
      if (!prev || c.col - prev.col >= 3) months.push({ col: c.col, label: `${d.getMonth() + 1}月` });
    }
  }
  const active = shown.filter((p) => p.total > 0).length;
  return (
    <Card className="flex min-w-0 flex-[1_1_380px] flex-col gap-3 px-5 py-[18px]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">日历</h3>
        <span className="text-xs text-fg3">
          {shown.length} 天里有 {active} 天在用
        </span>
      </div>
      <div className="relative overflow-x-auto">
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`每日用量日历，${active} 天有请求`} className="block">
          {months.map((m) => (
            <text key={m.col} x={LW + m.col * (C + G)} y={11} fontSize={10} fill="var(--text3)">
              {m.label}
            </text>
          ))}
          {["一", "三", "五"].map((t, i) => (
            <text key={t} x={0} y={TH + (i * 2) * (C + G) + C - 2} fontSize={10} fill="var(--text3)">
              {t}
            </text>
          ))}
          {cells.map(({ p, col, row }) => (
            <rect
              key={p.ts}
              x={LW + col * (C + G)}
              y={TH + row * (C + G)}
              width={C}
              height={C}
              rx={3}
              fill={HEAT[heatLevel(p.total, max)]}
              stroke={hover === p ? "var(--text)" : "none"}
              strokeWidth={1.5}
              onMouseEnter={() => setHover(p)}
              onMouseLeave={() => setHover(null)}
            />
          ))}
        </svg>
      </div>
      <div className="flex min-h-[18px] flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-fg2">
          {hover ? (
            <>
              {fmtDate(hover.ts)} · <span className="num font-semibold text-fg">{fmtMetric(hover.total, metric)}</span> ·{" "}
              {fmtInt(hover.requests)} 次请求
            </>
          ) : (
            <span className="text-fg3">鼠标移到格子上看当天的用量</span>
          )}
        </span>
        <HeatLegend />
      </div>
    </Card>
  );
}

// ── 星期 × 小时热力图 ──

function HourCard({ heat, metric }: { heat: HourCell[]; metric: Metric }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ wd: number; h: number } | null>(null);
  const W = Math.max(300, width || 560);
  const LW = 34;
  const G = 3;
  const cw = (W - LW) / 24 - G;
  const ch = 20;
  const BH = 18;
  const H = 7 * (ch + G) + BH;
  const cell = useMemo(() => {
    const m = new Map<string, { v: number; requests: number }>();
    for (const c of heat) m.set(`${c.weekday}|${c.hour}`, { v: metricValue(c.tokens, c.cost, metric), requests: c.requests });
    return m;
  }, [heat, metric]);
  const max = Math.max(0, ...[...cell.values()].map((c) => c.v));
  // 行：周一在上，周日在下
  const rows = [1, 2, 3, 4, 5, 6, 0];
  let peak: { wd: number; h: number; v: number } | null = null;
  for (const [k, c] of cell) {
    if (!peak || c.v > peak.v) {
      const [wd, h] = k.split("|").map(Number);
      peak = { wd: wd!, h: h!, v: c.v };
    }
  }
  const hv = hover ? cell.get(`${hover.wd}|${hover.h}`) : null;
  return (
    <Card className="flex min-w-0 flex-[999_1_480px] flex-col gap-3 px-5 py-[18px]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">一周里的什么时候</h3>
        {peak && peak.v > 0 && (
          <span className="text-xs text-fg3">
            最忙：{WEEKDAYS[peak.wd]} {peak.h}:00–{peak.h + 1}:00
          </span>
        )}
      </div>
      <div ref={box}>
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="按星期和小时的用量分布" className="block max-w-full">
          {rows.map((wd, r) => (
            <g key={wd}>
              <text x={0} y={r * (ch + G) + ch - 6} fontSize={10} fill="var(--text3)">
                {WEEKDAYS[wd]}
              </text>
              {Array.from({ length: 24 }, (_, h) => {
                const c = cell.get(`${wd}|${h}`);
                const on = hover?.wd === wd && hover.h === h;
                return (
                  <rect
                    key={h}
                    x={LW + h * (cw + G)}
                    y={r * (ch + G)}
                    width={Math.max(2, cw)}
                    height={ch}
                    rx={3}
                    fill={HEAT[heatLevel(c?.v ?? 0, max)]}
                    stroke={on ? "var(--text)" : "none"}
                    strokeWidth={1.5}
                    onMouseEnter={() => setHover({ wd, h })}
                    onMouseLeave={() => setHover(null)}
                  />
                );
              })}
            </g>
          ))}
          {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
            <text key={h} x={LW + h * (cw + G)} y={H - 4} fontSize={10} fill="var(--text3)">
              {h}时
            </text>
          ))}
        </svg>
      </div>
      <div className="flex min-h-[18px] flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-fg2">
          {hover ? (
            <>
              {WEEKDAYS[hover.wd]} {hover.h}:00–{hover.h + 1}:00 ·{" "}
              <span className="num font-semibold text-fg">{fmtMetric(hv?.v ?? 0, metric)}</span> · {fmtInt(hv?.requests ?? 0)} 次请求
            </>
          ) : (
            <span className="text-fg3">这段时间内同一星期几、同一小时的合计 · 按本机时区</span>
          )}
        </span>
        <HeatLegend />
      </div>
    </Card>
  );
}

// ── 构成和缓存 ──

function Composition({ a }: { a: Analytics }) {
  const t = a.totals.tokens;
  const hit = cacheHitRate(t);
  return (
    <Card className="flex min-w-0 flex-[1_1_320px] flex-col gap-3 px-5 py-[18px]">
      <h3 className="m-0 text-sm font-semibold">Token 构成</h3>
      <div className="flex h-3 gap-0.5 overflow-hidden rounded-full" role="img" aria-label="token 构成">
        {TOKEN_PARTS.map((p) =>
          t[p.key] > 0 ? <span key={p.key} style={{ flexGrow: t[p.key], flexBasis: 2, background: p.color }} /> : null,
        )}
      </div>
      <div className="flex flex-col">
        {TOKEN_PARTS.map((p) => (
          <div key={p.key} className="flex items-center justify-between gap-2 border-b border-line py-2 text-[13px] last:border-b-0">
            <span className="inline-flex items-center gap-2">
              <span className="size-2.5 rounded-[3px]" style={{ background: p.color }} />
              {p.name}
            </span>
            <span className="num">
              {fmtTokens(t[p.key])}
              <span className="inline-block min-w-[52px] text-right text-fg3">{t.total > 0 ? fmtPct(t[p.key] / t.total, 1) : "—"}</span>
            </span>
          </div>
        ))}
      </div>
      <p className="m-0 text-xs leading-relaxed text-fg3">
        缓存命中率 <span className="font-medium text-fg2">{hit == null ? "—" : fmtPct(hit, 1)}</span>：输入里有这么多来自缓存读取，按缓存价计费。
        这段时间缓存省下约 <span className="font-medium text-fg2">{fmtUsd(a.cacheSaved)}</span>。
        {t.reasoning > 0 && (
          <>
            {" "}
            输出里有 <span className="font-medium text-fg2">{fmtTokens(t.reasoning)}</span> 是推理 token。
          </>
        )}
      </p>
    </Card>
  );
}

// ── 排行 ──

function Ranking({
  title,
  rows,
  metric,
  limit,
  note,
  render,
}: {
  title: string;
  rows: Share[];
  metric: Metric;
  limit: number;
  note?: string;
  render: (key: string) => ReactNode;
}) {
  const sorted = useMemo(
    () => rows.map((r) => ({ r, v: metricValue(r.tokens, r.cost, metric) })).sort((x, y) => y.v - x.v),
    [rows, metric],
  );
  const total = sorted.reduce((s, x) => s + x.v, 0);
  const top = sorted.slice(0, limit);
  const rest = sorted.slice(limit);
  const max = top[0]?.v ?? 0;
  return (
    <Card className="flex min-w-0 flex-[1_1_340px] flex-col gap-1 px-3 pt-[18px] pb-3">
      <div className="flex items-baseline justify-between gap-2 px-2.5 pb-1">
        <h3 className="m-0 text-sm font-semibold">{title}</h3>
        <span className="text-xs text-fg3">{note ?? `${rows.length} 项`}</span>
      </div>
      {top.map(({ r, v }) => (
        <div key={r.key} className="px-2.5 py-[7px]">
          <span className="flex items-center justify-between gap-3 text-[13px]">
            <span className="flex min-w-0 items-center text-fg2">
              {render(r.key)}
              {metric === "cost" && r.missingPrice > 0 && <span className="ml-1 shrink-0 text-xs text-fg3">（缺价）</span>}
            </span>
            <span className="num shrink-0 whitespace-nowrap">
              {fmtMetric(v, metric)}
              <span className="inline-block min-w-[50px] text-right text-fg3">{total > 0 ? fmtPct(v / total, 0) : "—"}</span>
            </span>
          </span>
          <span className="bar-track mt-1.5" style={{ height: 4 }}>
            <span className="bar-fill" style={{ width: `${max > 0 ? (v / max) * 100 : 0}%`, background: "var(--accent)" }} />
          </span>
        </div>
      ))}
      {rest.length > 0 && (
        <div className="px-2.5 pt-1.5 text-xs text-fg3">
          其余 {rest.length} 项合计 {fmtMetric(rest.reduce((s, x) => s + x.v, 0), metric)}
        </div>
      )}
      {top.length === 0 && <Empty className="py-4">没有数据</Empty>}
    </Card>
  );
}
