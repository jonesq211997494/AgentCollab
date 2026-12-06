// 额度与提醒：Claude Code 5 小时窗口的用量、上限估计和预测；提醒设置；预算；提醒记录。

import { useEffect, useMemo, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { IconEdit, IconPlus, IconTrash } from "../components/Icons";
import { Clock, PageHeader } from "../components/PageHeader";
import { Card, Dot, Empty, ErrorNote, LevelIcon, Seg, SettingRow, Skeleton, Switch } from "../components/ui";
import { agentMeta, sortAgents } from "../lib/agents";
import {
  currencySymbol,
  fmtAgo,
  fmtDate,
  fmtDuration,
  fmtHm,
  fmtInt,
  fmtPct,
  fmtUpcoming,
  fmtUsd,
  fmtWhen,
  fromDisplayMoney,
  niceMoneyScale,
  projectName,
  toDisplayMoney,
} from "../lib/format";
import {
  useAlerts,
  useBudgetOptions,
  useBudgets,
  useDeleteBudget,
  useNow,
  useOfficialQuotas,
  useQuota,
  useSaveBudget,
  useSaveSettings,
  useSettings,
  useWidth,
} from "../lib/hooks";
import { CLAUDE_WEEKLY_HINT, hasQuota, quotaSummary, TONE_COLOR, type Tone } from "../lib/quota";
import type { Budget, BudgetPeriod, BudgetScope, BudgetView, QuotaCap, QuotaStatus, QuotaWindow, Settings } from "../lib/types";

const MIN = 60_000;
const HOUR = 3_600_000;

export const PLAN_LABEL: Record<string, string> = {
  "": "未设置",
  pro: "Pro",
  max5: "Max 5x",
  max20: "Max 20x",
  api: "API 按量",
};

export function QuotaPage() {
  const now = useNow(15_000);
  const quota = useQuota();
  const settings = useSettings();
  return (
    <>
      <PageHeader
        title="额度与提醒"
        sub={
          <>
            Claude Code 5 小时窗口 · 上限按本机的触顶记录估算 · <Clock />
          </>
        }
      />
      {quota.error && <ErrorNote error={quota.error} />}
      {quota.data && settings.data ? <QuotaBody q={quota.data} s={settings.data} now={now} /> : <QuotaSkeleton />}
    </>
  );
}

function QuotaSkeleton() {
  return (
    <div className="flex flex-wrap gap-4">
      <Skeleton className="h-[440px] flex-[999_1_560px] rounded-[14px]" />
      <Skeleton className="h-[440px] flex-[1_1_320px] rounded-[14px]" />
    </div>
  );
}

function QuotaBody({ q, s, now }: { q: QuotaStatus; s: Settings; now: number }) {
  return (
    <>
      <div className="flex flex-wrap items-stretch gap-4">
        <WindowCard q={q} s={s} now={now} />
        <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-4">
          <EstimateCard q={q} s={s} now={now} />
          <OfficialQuotas now={now} />
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-4">
        <WindowTable q={q} now={now} />
        <AlertSettings s={s} />
      </div>
      <div className="flex flex-wrap items-start gap-4">
        <BudgetsCard />
        <AlertLog now={now} />
      </div>
    </>
  );
}

// ── 当前窗口 ──

const STATE_LABEL: Record<Tone, string> = { idle: "空闲", ok: "进行中", warn: "快用完了", crit: "已触顶" };

function WindowCard({ q, s, now }: { q: QuotaStatus; s: Settings; now: number }) {
  const sum = quotaSummary(q, now, s.quotaLeadMin);
  const w = q.window;
  const badge = q.state === "active" && q.overCap ? "超过估计上限" : STATE_LABEL[sum.tone];
  return (
    <Card className="flex min-w-0 flex-[999_1_560px] flex-col gap-4 px-5 pt-[18px] pb-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div>
          <h2 className="m-0 text-sm font-semibold">当前窗口</h2>
          <p className="mt-0.5 text-xs text-fg3">
            {w
              ? `${fmtHm(w.start)}–${fmtHm(w.end)} · ${w.anchored ? "起止时间来自限额记录" : "起点按第一次请求推算"} · ${fmtInt(w.requests)} 次请求`
              : "没有进行中的窗口"}
          </p>
        </div>
        <span className="inline-flex h-7 items-center gap-2 rounded-full bg-panel2 px-3 text-xs font-medium text-fg2">
          <Dot color={TONE_COLOR[sum.tone]} />
          {badge}
        </span>
      </div>
      {w ? (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-x-6 gap-y-3">
            <Stat label="已用" value={fmtUsd(w.used)} note={q.cap != null ? `上限 ${fmtUsd(q.cap)} 的 ${fmtPct(q.usedPct ?? 0, 0)}` : "上限未知"} />
            <Stat label="速率" value={fmtUsd(q.rate)} unit="/分" note="近 20 分钟平均" />
            <Stat
              label="预计用完"
              value={q.state === "limited" ? "已用完" : q.eta != null ? fmtHm(q.eta) : "—"}
              note={
                q.state === "limited"
                  ? `${fmtHm(w.hitAt ?? now)} 触顶`
                  : q.eta != null
                    ? `还有 ${fmtDuration(q.eta - now)}`
                    : q.overCap
                      ? "已超过估计上限"
                      : q.cap == null
                        ? "上限未知"
                        : "重置前用不完"
              }
            />
            <Stat label="重置" value={fmtHm(w.end)} note={`还有 ${fmtDuration(w.end - now)}`} />
          </div>
          {q.cap != null && <QuotaBar q={q} w={w} tone={sum.tone} />}
          <QuotaChart q={q} w={w} now={now} />
        </>
      ) : (
        <IdleNote q={q} now={now} />
      )}
    </Card>
  );
}

function Stat({ label, value, unit, note }: { label: string; value: ReactNode; unit?: string; note?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-fg3">{label}</div>
      <div className="num mt-0.5 text-[24px] leading-[1.15] font-semibold tracking-[-0.02em] whitespace-nowrap">
        {value}
        {unit && <span className="ml-0.5 text-[13px] font-medium text-fg3">{unit}</span>}
      </div>
      {note && <div className="mt-0.5 truncate text-xs text-fg3">{note}</div>}
    </div>
  );
}

/** 已用占上限的进度条，带提醒线 */
function QuotaBar({ q, w, tone }: { q: QuotaStatus; w: QuotaWindow; tone: Tone }) {
  const cap = q.cap!;
  const pct = q.state === "limited" ? 1 : Math.min(1, w.used / cap);
  const alertPct = q.alertCap != null && q.alertCap < cap ? q.alertCap / cap : null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <span className="bar-track" style={{ height: 10 }}>
          <span className="bar-fill" style={{ width: `${pct * 100}%`, background: TONE_COLOR[tone] }} />
        </span>
        {alertPct != null && (
          <span
            className="absolute -top-[3px] h-4 w-[3px] rounded-sm"
            style={{ left: `calc(${alertPct * 100}% - 1.5px)`, background: "var(--warn)", boxShadow: "0 0 0 2px var(--panel)" }}
            title={`提醒线 ${fmtUsd(q.alertCap)}`}
          />
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg3">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-3 rounded-sm" style={{ background: TONE_COLOR[tone] }} />
          已用 {fmtUsd(w.used)}
        </span>
        {alertPct != null && (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-3 w-[3px] rounded-sm" style={{ background: "var(--warn)" }} />
            提醒线 {fmtUsd(q.alertCap)}
          </span>
        )}
        <span>
          上限 {fmtUsd(cap)}（{q.capSource === "manual" ? "手动" : "估计中位数"}）
        </span>
      </div>
    </div>
  );
}

/** 当前窗口的累计用量曲线：横轴是整个 5 小时窗口，虚线是按近 20 分钟速率的预测 */
function QuotaChart({ q, w, now }: { q: QuotaStatus; w: QuotaWindow; now: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 800;
  const X0 = 58;
  const X1 = 782;
  const YT = 28;
  const YB = 206;
  const span = w.end - w.start;
  const tNow = Math.min(Math.max(now, w.start), w.end);
  const tx = (t: number) => X0 + ((Math.min(Math.max(t, w.start), w.end) - w.start) / span) * (X1 - X0);

  // 每分钟内线性上升，没请求的分钟保持水平
  const pts = useMemo(() => {
    const out: [number, number][] = [[w.start, 0]];
    let prev = 0;
    for (const [m, acc] of q.curve) {
      const last = out[out.length - 1]![0];
      if (m > last) out.push([m, prev]);
      out.push([Math.max(m, Math.min(m + MIN, tNow)), acc]);
      prev = acc;
    }
    if (tNow > out[out.length - 1]![0]) out.push([tNow, prev]);
    return out;
  }, [q.curve, w.start, tNow]);

  const proj =
    q.state === "active" && q.rate > 0
      ? (() => {
          const t1 = q.eta != null ? Math.min(q.eta, w.end) : w.end;
          return t1 > tNow ? { t1, v1: w.used + (q.rate * (t1 - tNow)) / MIN } : null;
        })()
      : null;

  const yMax = Math.max(w.used, q.cap ?? 0, q.alertCap ?? 0, proj?.v1 ?? 0) * 1.06;
  const { top, step } = niceMoneyScale(yMax, 4);
  const y = (v: number) => YB - (v / top) * (YB - YT);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);

  // 横轴：两端标起止时间，中间标整点
  const xTicks: { t: number; anchor: "start" | "middle" | "end" }[] = [
    { t: w.start, anchor: "start" },
    { t: w.end, anchor: "end" },
  ];
  for (let t = Math.ceil(w.start / HOUR) * HOUR; t < w.end; t += HOUR) {
    if (t - w.start >= 30 * MIN && w.end - t >= 30 * MIN) xTicks.push({ t, anchor: "middle" });
  }

  const line = pts.map(([t, v], i) => `${i ? "L" : "M"}${tx(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const area = `${line}L${tx(pts[pts.length - 1]![0]).toFixed(1)},${YB}L${X0},${YB}Z`;

  const valueAt = (t: number): { v: number; projected: boolean } | null => {
    if (t <= tNow) {
      for (let i = pts.length - 1; i >= 0; i--) {
        const [t0, v0] = pts[i]!;
        if (t0 <= t) {
          const next = pts[i + 1];
          if (!next || next[0] === t0) return { v: v0, projected: false };
          return { v: v0 + ((next[1] - v0) * (t - t0)) / (next[0] - t0), projected: false };
        }
      }
      return { v: 0, projected: false };
    }
    if (proj && t <= proj.t1) return { v: w.used + (q.rate * (t - tNow)) / MIN, projected: true };
    return null;
  };

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    if (x < X0 - 4 || x > X1 + 4) return setHover(null);
    setHover(w.start + ((Math.min(Math.max(x, X0), X1) - X0) / (X1 - X0)) * span);
  };
  const hv = hover != null ? valueAt(hover) : null;
  const hoverPct = hover != null ? (tx(hover) / W) * 100 : 0;

  const xNow = tx(tNow);
  const xEta = q.eta != null && q.eta <= w.end ? tx(q.eta) : null;
  const xHit = q.state === "limited" && w.hitAt != null ? tx(w.hitAt) : null;
  // 顶部标注挤在一起时只留更重要的那个
  const showNowLabel = (xEta == null || Math.abs(xEta - xNow) > 96) && (xHit == null || Math.abs(xHit - xNow) > 80);

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} 232`}
        role="img"
        aria-label={`当前窗口累计用量 ${fmtUsd(w.used)}${q.cap != null ? `，上限 ${fmtUsd(q.cap)}` : ""}${q.eta != null ? `，预计 ${fmtHm(q.eta)} 用完` : ""}`}
        className="block h-auto w-full cursor-crosshair"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((v, i) => (
          <g key={v}>
            <line x1={X0} x2={X1} y1={y(v)} y2={y(v)} stroke={i === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth={1} />
            <text x={X0 - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--text3)">
              {fmtUsd(v)}
            </text>
          </g>
        ))}
        {xTicks.map(({ t, anchor }) => (
          <text key={t} x={tx(t)} y={226} textAnchor={anchor} fontSize={11} fill="var(--text3)">
            {fmtHm(t)}
          </text>
        ))}
        {/* 已经过去的时段和还没到的时段 */}
        <rect x={xNow} y={YT} width={Math.max(0, X1 - xNow)} height={YB - YT} fill="var(--panel2)" opacity={0.45} />
        {q.alertCap != null && q.cap != null && q.alertCap < q.cap && (
          <g>
            <line x1={X0} x2={X1} y1={y(q.alertCap)} y2={y(q.alertCap)} stroke="var(--warn)" strokeWidth={1.5} strokeDasharray="5 4" />
            <text x={X1} y={y(q.alertCap) + 14} textAnchor="end" fontSize={11} fill="var(--text2)">
              提醒线 {fmtUsd(q.alertCap)}
            </text>
          </g>
        )}
        {q.cap != null && (
          <g>
            <line x1={X0} x2={X1} y1={y(q.cap)} y2={y(q.cap)} stroke="var(--crit)" strokeWidth={1.5} opacity={0.8} />
            <text x={X1} y={y(q.cap) - 6} textAnchor="end" fontSize={11} fill="var(--text2)">
              上限 {fmtUsd(q.cap)}
            </text>
          </g>
        )}
        <path d={area} fill="var(--accent)" opacity={0.12} />
        <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {proj && (
          <line
            x1={xNow}
            y1={y(w.used)}
            x2={tx(proj.t1)}
            y2={y(proj.v1)}
            stroke="var(--text2)"
            strokeWidth={1.75}
            strokeDasharray="5 4"
            strokeLinecap="round"
          />
        )}
        <line x1={xNow} x2={xNow} y1={YT} y2={YB} stroke="var(--text3)" strokeWidth={1} strokeDasharray="2 3" />
        {showNowLabel && (
          <text x={xNow} y={YT - 10} textAnchor="middle" fontSize={11} fill="var(--text2)">
            现在
          </text>
        )}
        {xEta != null && q.cap != null && (
          <g>
            <line x1={xEta} x2={xEta} y1={YT} y2={YB} stroke="var(--crit)" strokeWidth={1} strokeDasharray="2 3" opacity={0.7} />
            <text x={xEta} y={YT - 10} textAnchor={xEta > X1 - 70 ? "end" : "middle"} fontSize={11} fontWeight={600} fill="var(--text)">
              预计 {fmtHm(q.eta!)} 用完
            </text>
            <circle cx={xEta} cy={y(q.cap)} r={4.5} fill="var(--crit)" stroke="var(--panel)" strokeWidth={2} />
          </g>
        )}
        {xHit != null && (
          <g>
            <line x1={xHit} x2={xHit} y1={YT} y2={YB} stroke="var(--crit)" strokeWidth={1.5} />
            <text x={xHit} y={YT - 10} textAnchor={xHit > X1 - 50 ? "end" : "middle"} fontSize={11} fontWeight={600} fill="var(--text)">
              {fmtHm(w.hitAt!)} 触顶
            </text>
          </g>
        )}
        <circle cx={xNow} cy={y(w.used)} r={4.5} fill="var(--accent)" stroke="var(--panel)" strokeWidth={2} />
        {hover != null && hv && (
          <g pointerEvents="none">
            <line x1={tx(hover)} x2={tx(hover)} y1={YT} y2={YB} stroke="var(--text2)" strokeWidth={1} opacity={0.6} />
            <circle cx={tx(hover)} cy={y(hv.v)} r={3.5} fill={hv.projected ? "var(--text2)" : "var(--accent)"} stroke="var(--panel)" strokeWidth={2} />
          </g>
        )}
      </svg>
      {hover != null && hv && (
        <div
          className="pointer-events-none absolute top-1 min-w-[150px] rounded-[10px] border border-line2 bg-panel px-3 py-2 text-xs"
          style={{
            left: `${hoverPct}%`,
            transform: hoverPct < 18 ? "translateX(-8%)" : hoverPct > 82 ? "translateX(-92%)" : "translateX(-50%)",
            boxShadow: "var(--pop)",
          }}
        >
          <div className="text-fg3">
            {fmtHm(hover)}
            {hv.projected ? " · 按当前速率预测" : ""}
          </div>
          <div className="num mt-0.5 text-sm font-semibold">
            {fmtUsd(hv.v)}
            {q.cap != null && <span className="ml-1.5 text-xs font-normal text-fg3">{fmtPct(hv.v / q.cap, 0)}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function IdleNote({ q, now }: { q: QuotaStatus; now: number }) {
  const last = q.history[0];
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-dashed border-line2 px-4 py-6 text-center text-[13px] text-fg2">
      <span>下一次请求会开始新的 5 小时窗口</span>
      {last && (
        <span className="text-xs text-fg3">
          上一个窗口 {fmtWhen(last.start, now)}–{fmtHm(last.end)}，用了 {fmtUsd(last.used)}
          {last.hitAt != null ? `，${fmtHm(last.hitAt)} 触顶` : "，没有触顶"}
        </span>
      )}
    </div>
  );
}

// ── 上限估计 ──

function EstimateCard({ q, s, now }: { q: QuotaStatus; s: Settings; now: number }) {
  const est = q.estimate;
  const manual = q.capSource === "manual";
  return (
    <Card className="flex flex-col gap-3 px-5 py-[18px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">上限估计</h3>
        <span className="flex gap-1.5">
          {s.plan && <span className="tag outline">{PLAN_LABEL[s.plan] ?? s.plan}</span>}
          <span className="tag solid">{manual ? "手动设置" : est ? `${est.samples} 次触顶` : "暂无数据"}</span>
        </span>
      </div>
      {q.cap != null ? (
        <div className="flex flex-wrap gap-x-8 gap-y-2">
          <Stat label={manual ? "上限（手动）" : "上限（中位数）"} value={fmtUsd(q.cap)} />
          {q.alertCap != null && q.alertCap !== q.cap && <Stat label="提醒线（保守）" value={fmtUsd(q.alertCap)} />}
        </div>
      ) : (
        <p className="m-0 text-[13px] leading-relaxed text-fg2">
          还没有触顶记录。Claude Code 被限额拒绝过一次之后，就能估计每个窗口大约能用多少；也可以在下面的提醒设置里手动填写上限。
        </p>
      )}
      {est && <SampleStrip history={q.history} est={est} cap={q.cap} manual={manual} now={now} />}
      {est && (
        <p className="m-0 text-xs text-fg3">
          25%–75% 分位 {fmtUsd(est.low)}–{fmtUsd(est.high)} · 最少 {fmtUsd(est.min)} · 最多 {fmtUsd(est.max)}
        </p>
      )}
      <p className="m-0 text-xs leading-relaxed text-fg3">
        金额按 API 价格折算。只看得到本机的用量：同一账号在其他设备或网页上用的部分看不到，所以估计会偏低、提醒会偏早。
      </p>
    </Card>
  );
}

/** 每次触顶前用了多少：一个点一个窗口，竖线是中位数和保守提醒线 */
function SampleStrip({
  history,
  est,
  cap,
  manual,
  now,
}: {
  history: QuotaWindow[];
  est: QuotaCap;
  cap: number | null;
  manual: boolean;
  now: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [box, width] = useWidth<HTMLDivElement>();
  const W = Math.max(220, width || 360);
  const X0 = 12;
  const X1 = W - 12;
  const BASE = 58;
  const { top } = niceMoneyScale(Math.max(est.max, manual && cap != null ? cap : 0) * 1.05, 2);
  const x = (v: number) => X0 + (v / top) * (X1 - X0);
  const dots = useMemo(() => {
    const list = history
      .filter((w) => w.usedAtHit != null && w.usedAtHit > 0)
      .map((w) => ({ w, v: w.usedAtHit! }))
      .sort((a, b) => a.v - b.v);
    // 简单堆叠：和同一行上一个点挨得太近就放到上一行
    const lastX = [-1e9, -1e9, -1e9];
    return list.map((d) => {
      const cx = x(d.v);
      let row = lastX.findIndex((lx) => cx - lx >= 10);
      if (row < 0) row = 0;
      lastX[row] = cx;
      return { ...d, cx, cy: BASE - 7 - row * 10 };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history, top, W]);
  const xm = x(est.median);
  const xl = x(est.low);
  const h = hover != null ? dots[hover] : null;
  return (
    <div ref={box} className="relative">
      <svg
        width={W}
        height={76}
        viewBox={`0 0 ${W} 76`}
        role="img"
        aria-label={`${dots.length} 次触顶前的用量，中位数 ${fmtUsd(est.median)}`}
        className="block max-w-full"
      >
        <line x1={X0} x2={X1} y1={BASE} y2={BASE} stroke="var(--axis)" strokeWidth={1} />
        <line x1={xm} x2={xm} y1={14} y2={BASE} stroke="var(--crit)" strokeWidth={1.5} opacity={0.8} />
        <text x={xm + 4} y={12} fontSize={10} fill="var(--text2)">
          中位数
        </text>
        {!manual && est.low < est.median && (
          <g>
            <line x1={xl} x2={xl} y1={14} y2={BASE} stroke="var(--warn)" strokeWidth={1.5} strokeDasharray="3 3" />
            <text x={xl - 4} y={12} textAnchor="end" fontSize={10} fill="var(--text2)">
              保守
            </text>
          </g>
        )}
        {manual && cap != null && (
          <g>
            <line x1={x(cap)} x2={x(cap)} y1={14} y2={BASE} stroke="var(--accent)" strokeWidth={1.5} />
            <text x={x(cap) - 4} y={12} textAnchor="end" fontSize={10} fill="var(--text2)">
              手动上限
            </text>
          </g>
        )}
        {dots.map((d, i) => (
          <circle
            key={d.w.start}
            cx={d.cx}
            cy={d.cy}
            r={hover === i ? 5.5 : 4.5}
            fill="var(--accent)"
            stroke="var(--panel)"
            strokeWidth={2}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
        <text x={X0} y={72} fontSize={10} fill="var(--text3)">
          {fmtUsd(0)}
        </text>
        <text x={X1} y={72} textAnchor="end" fontSize={10} fill="var(--text3)">
          {fmtUsd(top)}
        </text>
      </svg>
      {h && (
        <div
          className="pointer-events-none absolute -top-12 rounded-[10px] border border-line2 bg-panel px-3 py-2 text-xs whitespace-nowrap"
          style={{
            left: h.cx,
            transform: h.cx < 90 ? "translateX(-10%)" : h.cx > W - 90 ? "translateX(-90%)" : "translateX(-50%)",
            boxShadow: "var(--pop)",
          }}
        >
          <div className="text-fg3">{fmtWhen(h.w.start, now)} 开始的窗口</div>
          <div className="num font-semibold">触顶前用了 {fmtUsd(h.v)}</div>
        </div>
      )}
    </div>
  );
}

// ── agent 自己报告的额度（Codex 的日志；Claude Code 的由 AgentCollab 转来） ──

function limitLabel(limit: string, windowMin: number | null): string {
  if (limit === "five_hour") return "5 小时";
  if (limit === "seven_day") return "每周";
  if (windowMin) return windowMin % 60 === 0 ? `${windowMin / 60} 小时` : `${windowMin} 分钟`;
  return limit;
}

function OfficialQuotas({ now }: { now: number }) {
  const { data } = useOfficialQuotas();
  const { data: q } = useQuota();
  // 用过 Claude Code 但还没有它报告的读数：也显示出来，说明怎么才有
  const claudePending = hasQuota(q) && !data?.some((o) => o.agent === "claude-code");
  if (!data || (data.length === 0 && !claudePending)) return null;
  return (
    <Card className="flex flex-col gap-3 px-5 py-[18px]">
      <div>
        <h3 className="m-0 text-sm font-semibold">官方报告的额度</h3>
        <p className="mt-0.5 text-xs text-fg3">
          agent 自己报告的已用比例：Codex 写在日志里；Claude Code 的在 AgentCollab 运行它时才更新。用到 80%、用完和重置时提醒
        </p>
      </div>
      {claudePending && (
        <div className="flex flex-col gap-1 text-[13px]" data-week-pending>
          <span className="inline-flex items-center gap-2">
            <Dot color={agentMeta("claude-code").color} />
            Claude Code · 5 小时 / 每周
            <span className="ml-auto text-xs text-fg3">还没有读数</span>
          </span>
          <span className="text-xs text-fg3">{CLAUDE_WEEKLY_HINT}</span>
        </div>
      )}
      {data.map((o) => {
        const reset = o.resetsAt != null && o.resetsAt <= now;
        const pct = reset ? 0 : o.usedPct;
        const tone: Tone = pct >= 0.9 ? "crit" : pct >= 0.7 ? "warn" : "ok";
        return (
          <div key={`${o.agent}:${o.limit}`} className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-[13px]">
              <span className="inline-flex items-center gap-2">
                <Dot color={agentMeta(o.agent).color} />
                {agentMeta(o.agent).name} · {limitLabel(o.limit, o.windowMin)}
              </span>
              <span className="num font-semibold">{reset ? "已重置" : fmtPct(pct, 0)}</span>
            </div>
            <span className="bar-track" style={{ height: 6 }}>
              <span className="bar-fill" style={{ width: `${Math.min(1, pct) * 100}%`, background: TONE_COLOR[tone] }} />
            </span>
            <span className="text-xs text-fg3">
              {o.resetsAt != null && !reset ? `${fmtUpcoming(o.resetsAt, now)} 重置 · ` : ""}
              {fmtAgo(o.ts, now)}更新
            </span>
          </div>
        );
      })}
    </Card>
  );
}

// ── 最近的窗口 ──

const WIN_COLS = "grid-cols-[minmax(0,1.7fr)_64px_64px_minmax(0,1fr)_72px_minmax(0,1fr)]";

function WindowTable({ q, now }: { q: QuotaStatus; now: number }) {
  const rows = q.history.slice(0, 12);
  return (
    <Card className="flex min-w-0 flex-[999_1_560px] flex-col gap-2 px-5 py-[18px]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="m-0 text-sm font-semibold">最近的窗口</h3>
        <span className="text-xs text-fg3">
          近 7 天用了 <strong className="num font-semibold text-fg">{fmtUsd(q.weekUsed)}</strong> · 触顶{" "}
          <strong className="num font-semibold text-fg">{q.weekHits}</strong> 次
        </span>
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[560px]">
          <div className={`grid ${WIN_COLS} gap-3 border-b border-line px-2 py-2 text-xs text-fg3`}>
            <span>窗口</span>
            <span title="准确：起止时间来自限额记录；推算：按第一次请求推算">起止</span>
            <span className="text-right">请求</span>
            <span className="text-right">用量</span>
            <span>触顶</span>
            <span className="text-right">触顶前用量</span>
          </div>
          {rows.map((w) => {
            const current = q.window != null && q.window.start === w.start;
            return (
              <div key={w.start} className={`grid ${WIN_COLS} items-center gap-3 border-b border-line px-2 py-2 text-[13px] last:border-b-0`}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">
                    {fmtWhen(w.start, now)}–{fmtHm(w.end)}
                  </span>
                  {current && <span className="tag solid h-5 px-1.5 text-[11px]">进行中</span>}
                </span>
                <span className="text-xs text-fg3">{w.anchored ? "准确" : "推算"}</span>
                <span className="num text-right text-fg2">{fmtInt(w.requests)}</span>
                <span className="num text-right">{fmtUsd(w.used)}</span>
                <span className="num inline-flex items-center gap-1.5">
                  {w.hitAt != null ? (
                    <>
                      <Dot color="var(--crit)" size={6} />
                      {fmtHm(w.hitAt)}
                    </>
                  ) : (
                    <span className="text-fg3">—</span>
                  )}
                </span>
                <span className="num text-right">{w.usedAtHit != null ? fmtUsd(w.usedAtHit) : <span className="text-fg3">—</span>}</span>
              </div>
            );
          })}
          {rows.length === 0 && <Empty>近 30 天没有 Claude Code 的请求</Empty>}
        </div>
      </div>
    </Card>
  );
}

// ── 提醒设置 ──

const LEAD_OPTIONS = [
  { value: "15", label: "15 分" },
  { value: "30", label: "30 分" },
  { value: "45", label: "45 分" },
  { value: "60", label: "60 分" },
] as const;

const BASIS_OPTIONS = [
  { value: "p25", label: "保守" },
  { value: "median", label: "中位数" },
] as const;

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** 金额输入：显示货币，回车或失焦时保存（换回美元）；留空表示没有 */
export function MoneyInput({
  value,
  onCommit,
  placeholder,
  label,
}: {
  value: number | null;
  onCommit: (usd: number | null) => void;
  placeholder?: string;
  label: string;
}) {
  const shown = value == null ? "" : String(round2(toDisplayMoney(value)));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const t = text.trim();
    if (t === "") {
      if (value != null) onCommit(null);
      return;
    }
    const x = Number(t);
    if (!Number.isFinite(x) || x <= 0) {
      setText(shown);
      return;
    }
    const usd = fromDisplayMoney(x);
    if (value == null || Math.abs(usd - value) > 1e-6) onCommit(usd);
  };
  return (
    <label className="tp-money">
      <span>{currencySymbol()}</span>
      <input
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        aria-label={label}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") setText(shown);
        }}
      />
    </label>
  );
}

/** 超出预算后再提醒的间隔（预算的百分比）；设置里存了别的值时也列出来 */
function repeatOptions(cur: number): [number, string][] {
  const list: [number, string][] = [
    [25, "每多 25%"],
    [50, "每多 50%"],
    [100, "每多 100%"],
    [0, "不再提醒"],
  ];
  if (!list.some(([v]) => v === cur)) list.splice(list.length - 1, 0, [cur, `每多 ${cur}%`]);
  return list;
}

/** 预算卡片的说明：什么时候提醒 */
function budgetRule(repeatPct: number | undefined): string {
  const base = "按 API 价格折算的花费；用到一半、80% 和用完时提醒";
  if (repeatPct == null) return base;
  return repeatPct > 0 ? `${base}，超出后每多 ${repeatPct}% 再提醒一次` : `${base}，超出后不再提醒`;
}

function AlertSettings({ s }: { s: Settings }) {
  const save = useSaveSettings();
  const set = (patch: Partial<Settings>) => save.mutate({ ...s, ...patch });
  return (
    <Card className="flex min-w-0 flex-[1_1_400px] flex-col px-5 pt-[18px] pb-2">
      <h3 className="m-0 text-sm font-semibold">提醒设置</h3>
      <p className="mt-0.5 text-xs text-fg3">修改后立即生效</p>
      <div className="mt-1">
        <SettingRow label="系统通知" desc="额度和预算提醒都发系统通知；关掉后只在窗口里提示">
          <Switch checked={s.notify} onChange={(v) => set({ notify: v })} label="系统通知" />
        </SettingRow>
        <SettingRow label="提前提醒" desc="预计这么久之内用完时提醒">
          <Seg<string> small label="提前提醒" value={String(s.quotaLeadMin)} options={LEAD_OPTIONS} onChange={(v) => set({ quotaLeadMin: Number(v) })} />
        </SettingRow>
        <SettingRow
          label="提醒口径"
          desc={
            s.quotaConservative
              ? "保守：按历史触顶用量的 25% 分位提醒，来得早，偶尔会误报"
              : "中位数：误报少，但上限偏低的窗口可能来不及提醒"
          }
        >
          <Seg<string>
            small
            label="提醒口径"
            value={s.quotaConservative ? "p25" : "median"}
            options={BASIS_OPTIONS}
            onChange={(v) => set({ quotaConservative: v === "p25" })}
          />
        </SettingRow>
        <SettingRow label="手动上限" desc="每个 5 小时窗口能用多少（按 API 价格折算）。留空则按触顶记录自动估算">
          <MoneyInput label="手动上限" value={s.quotaCapUsd} placeholder="自动" onCommit={(v) => set({ quotaCapUsd: v })} />
        </SettingRow>
        <SettingRow label="触顶时提醒" desc="Claude 被限额拒绝、Codex 报告额度用完时通知">
          <Switch checked={s.notifyLimited} onChange={(v) => set({ notifyLimited: v })} label="触顶时提醒" />
        </SettingRow>
        <SettingRow label="重置后提醒" desc="用完的额度重置、可以继续用时通知">
          <Switch checked={s.notifyReset} onChange={(v) => set({ notifyReset: v })} label="重置后提醒" />
        </SettingRow>
        <SettingRow label="超出预算后" desc="预算用完以后，花费每多出预算的这么多就再提醒一次">
          <select
            className="tp-field"
            aria-label="超出预算后再提醒"
            value={String(s.budgetRepeatPct)}
            onChange={(e) => set({ budgetRepeatPct: Number(e.target.value) })}
          >
            {repeatOptions(s.budgetRepeatPct).map(([v, label]) => (
              <option key={v} value={String(v)}>
                {label}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow label="订阅类型" desc="只用于显示，不影响估计">
          <select className="tp-field" aria-label="订阅类型" value={s.plan} onChange={(e) => set({ plan: e.target.value })}>
            {Object.entries(PLAN_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </SettingRow>
      </div>
      {save.error && (
        <div className="pb-3">
          <ErrorNote error={save.error} prefix="保存失败" />
        </div>
      )}
    </Card>
  );
}

// ── 预算 ──

const PERIOD_LABEL: Record<BudgetPeriod, string> = { day: "每日", week: "每周", month: "每月" };
const PERIOD_START: Record<BudgetPeriod, string> = { day: "每天 0 点", week: "每周一 0 点", month: "每月 1 号" };
const PERIOD_OPTIONS = [
  { value: "day", label: "每日" },
  { value: "week", label: "每周" },
  { value: "month", label: "每月" },
] as const satisfies readonly { value: BudgetPeriod; label: string }[];
const SCOPE_OPTIONS = [
  { value: "all", label: "全部用量" },
  { value: "agent", label: "某个 Agent" },
  { value: "project", label: "某个项目" },
] as const satisfies readonly { value: BudgetScope; label: string }[];

const NEW_BUDGET: Budget = { id: null, period: "day", scope: "all", scopeValue: null, amountUsd: 0, enabled: true };

function toBudget(b: Budget): Budget {
  return { id: b.id, period: b.period, scope: b.scope, scopeValue: b.scopeValue, amountUsd: b.amountUsd, enabled: b.enabled };
}

function scopeLabel(b: Budget): ReactNode {
  if (b.scope === "agent" && b.scopeValue) {
    return (
      <span className="inline-flex min-w-0 items-center gap-2">
        <Dot color={agentMeta(b.scopeValue).color} />
        {agentMeta(b.scopeValue).name}
      </span>
    );
  }
  if (b.scope === "project" && b.scopeValue) {
    return (
      <span className="truncate" title={b.scopeValue}>
        项目 {projectName(b.scopeValue)}
      </span>
    );
  }
  return "全部用量";
}

function BudgetsCard() {
  const budgets = useBudgets();
  const repeatPct = useSettings().data?.budgetRepeatPct;
  const [editing, setEditing] = useState<Budget | null>(null);
  const rows = budgets.data ?? [];
  return (
    <Card className="flex min-w-0 flex-[999_1_560px] flex-col gap-2 px-5 py-[18px]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="m-0 text-sm font-semibold">预算</h3>
          <p className="mt-0.5 text-xs text-fg3">{budgetRule(repeatPct)}</p>
        </div>
        {!editing && (
          <button type="button" className="tp-btn sm" onClick={() => setEditing(NEW_BUDGET)}>
            <IconPlus />
            添加预算
          </button>
        )}
      </div>
      {budgets.error && <ErrorNote error={budgets.error} />}
      {editing && editing.id == null && <BudgetForm initial={editing} onDone={() => setEditing(null)} />}
      <div className="flex flex-col">
        {rows.map((b) =>
          editing?.id != null && editing.id === b.id ? (
            <BudgetForm key={b.id} initial={b} onDone={() => setEditing(null)} />
          ) : (
            <BudgetRow key={b.id} b={b} onEdit={() => setEditing(toBudget(b))} />
          ),
        )}
      </div>
      {budgets.data && rows.length === 0 && !editing && (
        <Empty className="py-6">还没有预算。可以按天、周、月，给全部用量、某个 agent 或某个项目设一个上限。</Empty>
      )}
    </Card>
  );
}

function BudgetRow({ b, onEdit }: { b: BudgetView; onEdit: () => void }) {
  const save = useSaveBudget();
  const del = useDeleteBudget();
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const id = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(id);
  }, [confirm]);
  const pct = b.amountUsd > 0 ? b.spent / b.amountUsd : 0;
  const color = !b.enabled ? "var(--text3)" : pct >= 1 ? "var(--crit)" : pct >= 0.8 ? "var(--warn)" : "var(--accent)";
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-1 py-3 last:border-b-0">
      <div className="min-w-0 flex-[1_1_260px]" style={{ opacity: b.enabled ? 1 : 0.6 }}>
        <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
          <span className="tag solid h-5 shrink-0 px-1.5 text-[11px]">{PERIOD_LABEL[b.period]}</span>
          {scopeLabel(b)}
          {!b.enabled && <span className="tag outline h-5 shrink-0 px-1.5 text-[11px]">已停用</span>}
        </div>
        <div className="mt-2 flex items-center gap-3">
          <span className="bar-track flex-1" style={{ height: 6 }}>
            <span className="bar-fill" style={{ width: `${Math.min(1, pct) * 100}%`, background: color }} />
          </span>
          <span className="num shrink-0 text-xs text-fg2" title={`本期从 ${fmtDate(b.periodStart)} 开始`}>
            {fmtUsd(b.spent)} / {fmtUsd(b.amountUsd)} · {fmtPct(pct, 0)}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Switch checked={b.enabled} label={b.enabled ? "停用这条预算" : "启用这条预算"} onChange={(on) => save.mutate({ ...toBudget(b), enabled: on })} />
        <button type="button" className="tp-btn ghost icon sm ml-1" aria-label="编辑" title="编辑" onClick={onEdit}>
          <IconEdit />
        </button>
        {confirm ? (
          <button type="button" className="tp-btn sm" style={{ color: "var(--crit)" }} onClick={() => b.id != null && del.mutate(b.id)}>
            确认删除
          </button>
        ) : (
          <button type="button" className="tp-btn ghost icon sm" aria-label="删除" title="删除" onClick={() => setConfirm(true)}>
            <IconTrash />
          </button>
        )}
      </div>
      {(save.error || del.error) && (
        <div className="w-full">
          <ErrorNote error={save.error ?? del.error} prefix="操作失败" />
        </div>
      )}
    </div>
  );
}

function BudgetForm({ initial, onDone }: { initial: Budget; onDone: () => void }) {
  const opts = useBudgetOptions(true);
  const save = useSaveBudget();
  const [period, setPeriod] = useState<BudgetPeriod>(initial.period);
  const [scope, setScope] = useState<BudgetScope>(initial.scope);
  const [value, setValue] = useState(initial.scopeValue ?? "");
  const [amount, setAmount] = useState(initial.id == null ? "" : String(round2(toDisplayMoney(initial.amountUsd))));
  const agents = useMemo(() => {
    const list = sortAgents(opts.data?.agents ?? []);
    return initial.scope === "agent" && initial.scopeValue && !list.includes(initial.scopeValue) ? [initial.scopeValue, ...list] : list;
  }, [opts.data, initial]);
  const projects = useMemo(() => {
    const list = opts.data?.projects ?? [];
    return initial.scope === "project" && initial.scopeValue && !list.includes(initial.scopeValue) ? [initial.scopeValue, ...list] : list;
  }, [opts.data, initial]);
  // 选项加载完、或换了范围之后，默认选第一个
  useEffect(() => {
    if (scope === "agent" && !agents.includes(value)) setValue(agents[0] ?? "");
    if (scope === "project" && !projects.includes(value)) setValue(projects[0] ?? "");
  }, [scope, agents, projects, value]);

  const amt = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(amt) && amt > 0 && (scope === "all" || value !== "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    save.mutate(
      {
        id: initial.id,
        period,
        scope,
        scopeValue: scope === "all" ? null : value,
        amountUsd: fromDisplayMoney(amt),
        enabled: initial.enabled,
      },
      { onSuccess: onDone },
    );
  };
  return (
    <form onSubmit={submit} className="fade-in my-1 flex flex-col gap-3 rounded-xl border border-line2 bg-bg p-4" aria-label={initial.id == null ? "添加预算" : "编辑预算"}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-10 shrink-0 text-xs text-fg3">周期</span>
        <Seg small label="周期" value={period} options={PERIOD_OPTIONS} onChange={setPeriod} />
        <span className="text-xs text-fg3">从{PERIOD_START[period]}算起</span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-10 shrink-0 text-xs text-fg3">范围</span>
        <Seg small label="范围" value={scope} options={SCOPE_OPTIONS} onChange={setScope} />
        {scope === "agent" && (
          <select className="tp-field" aria-label="Agent" value={value} onChange={(e) => setValue(e.target.value)}>
            {agents.map((a) => (
              <option key={a} value={a}>
                {agentMeta(a).name}
              </option>
            ))}
          </select>
        )}
        {scope === "project" && (
          <select className="tp-field max-w-[280px]" aria-label="项目" value={value} onChange={(e) => setValue(e.target.value)}>
            {projects.map((p) => (
              <option key={p} value={p} title={p}>
                {projectName(p)}
              </option>
            ))}
          </select>
        )}
        {scope !== "all" && opts.data && (scope === "agent" ? agents : projects).length === 0 && (
          <span className="text-xs text-fg3">还没有可选的{scope === "agent" ? " agent" : "项目"}</span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-10 shrink-0 text-xs text-fg3">金额</span>
        <label className="tp-money">
          <span>{currencySymbol()}</span>
          <input inputMode="decimal" aria-label="预算金额" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
        </label>
      </div>
      {save.error && <ErrorNote error={save.error} prefix="保存失败" />}
      <div className="flex justify-end gap-2">
        <button type="button" className="tp-btn sm" onClick={onDone}>
          取消
        </button>
        <button type="submit" className="tp-btn sm primary" disabled={!valid || save.isPending}>
          {initial.id == null ? "添加" : "保存"}
        </button>
      </div>
    </form>
  );
}

// ── 提醒记录 ──

function AlertLog({ now }: { now: number }) {
  const { data, error } = useAlerts(50);
  return (
    <Card className="flex min-w-0 flex-[1_1_320px] flex-col gap-1 px-4 pt-[18px] pb-2">
      <div className="flex items-baseline justify-between gap-2 px-1 pb-1">
        <h3 className="m-0 text-sm font-semibold">提醒记录</h3>
        <span className="text-xs text-fg3">最近 50 条</span>
      </div>
      {error && <ErrorNote error={error} />}
      <div className="flex max-h-[460px] flex-col overflow-y-auto">
        {data?.map((a) => (
          <div key={a.id} className="flex gap-2.5 border-b border-line px-1 py-2.5 last:border-b-0">
            <LevelIcon level={a.level} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[13px] font-medium">{a.title}</span>
                <span className="shrink-0 text-xs text-fg3">{fmtWhen(a.ts, now)}</span>
              </div>
              <div className="mt-0.5 text-xs leading-relaxed text-fg3">{a.body}</div>
            </div>
          </div>
        ))}
        {data && data.length === 0 && <Empty className="py-6">还没有提醒</Empty>}
      </div>
    </Card>
  );
}
