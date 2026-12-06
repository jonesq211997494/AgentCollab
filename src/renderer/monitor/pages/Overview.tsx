import { useMemo, type ReactNode } from "react";
import { MinuteChart, Sparkline, useMinuteSlots } from "../components/charts";
import { Clock, PageHeader } from "../components/PageHeader";
import { IconGauge } from "../components/Icons";
import { StatusBanner } from "../components/StatusBanner";
import { AgentChips, Card, ContextBar, Dot, Empty, ErrorNote, MissingPrice, RUNNING_MS, Seg, Skeleton, StatusMark } from "../components/ui";
import { agentMeta, sortAgents } from "../lib/agents";
import {
  cacheHitRate,
  delta,
  fmtClock,
  fmtDuration,
  fmtInt,
  fmtMetric,
  fmtPct,
  fmtTokens,
  fmtUsd,
  METRIC_LABEL,
  metricValue,
  modelLabel,
  projectName,
} from "../lib/format";
import { useIsNew, useNow, useOfficialQuotas, useOverview, useQuota, useSettings } from "../lib/hooks";
import { CLAUDE_WEEKLY_HINT, CLAUDE_WEEKLY_PENDING, claudeWeekly, hasQuota, quotaSummary, TONE_COLOR } from "../lib/quota";
import type { Metric, Overview } from "../lib/types";
import { useUi } from "../stores/ui";

const HOUR = 3_600_000;

export const METRIC_OPTIONS = [
  { value: "tokens", label: "Token（含缓存）" },
  { value: "noCache", label: "不含缓存读取" },
  { value: "cost", label: "折算费用" },
] as const satisfies readonly { value: Metric; label: string }[];

export function OverviewPage() {
  const now = useNow(5_000);
  const { data: ov, error } = useOverview();
  return (
    <>
      <PageHeader title="总览" sub={<Clock date />} />
      <StatusBanner />
      {error && <ErrorNote error={error} />}
      {ov ? <OverviewBody ov={ov} now={now} /> : <OverviewSkeleton />}
    </>
  );
}

function OverviewSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[122px] rounded-[14px]" />
        ))}
      </div>
      <Skeleton className="h-[380px] rounded-[14px]" />
    </div>
  );
}

function OverviewBody({ ov, now }: { ov: Overview; now: number }) {
  const metric = useUi((s) => s.metric);
  const setMetric = useUi((s) => s.setMetric);
  const filter = useUi((s) => s.agent);
  const setAgent = useUi((s) => s.setAgent);

  const agents = useMemo(
    () => sortAgents([...ov.byAgent.map((a) => a.key), ...ov.minutes.map((b) => b.agent), ...ov.active.map((s) => s.agent)]),
    [ov],
  );
  const shown = filter && agents.includes(filter) ? [filter] : agents;
  const slots = useMinuteSlots(ov.minutes, ov.minuteStart, metric, shown);

  return (
    <>
      <QuotaStrip now={now} />
      <Kpis ov={ov} now={now} />
      <section aria-label="实时动态" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
          <h2 className="m-0 mr-1 text-[15px] font-semibold">实时动态</h2>
          <AgentChips agents={agents} value={filter} onChange={setAgent} />
          <Seg label="统计口径" value={metric} options={METRIC_OPTIONS} onChange={setMetric} />
        </div>
        <div className="flex flex-wrap items-stretch gap-4">
          <div className="flex min-w-0 flex-[999_1_600px] flex-col gap-4">
            <Card className="flex flex-col gap-3 px-5 pt-[18px] pb-3.5">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <div>
                  <h3 className="m-0 text-sm font-semibold">每分钟用量 · 近 60 分钟</h3>
                  <p className="mt-0.5 text-xs text-fg3">
                    {METRIC_LABEL[metric]}
                    {filter ? ` · 只看 ${agentMeta(filter).name}` : ""} · 有新请求立即更新
                  </p>
                </div>
                {shown.length > 1 && (
                  <div aria-label="图例" className="flex flex-wrap gap-x-3.5 gap-y-1.5 text-xs text-fg2">
                    {shown.map((a) => (
                      <span key={a} className="inline-flex items-center gap-1.5">
                        <span className="size-2.5 rounded-[3px]" style={{ background: agentMeta(a).color }} />
                        {agentMeta(a).name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="overflow-x-auto">
                <div className="min-w-[560px]">
                  <MinuteChart slots={slots} agents={shown} metric={metric} />
                </div>
              </div>
            </Card>
            <ActiveSessions ov={ov} now={now} metric={metric} filter={filter} />
          </div>
          <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-4">
            <Breakdown ov={ov} metric={metric} agents={agents} filter={filter} onFilter={setAgent} />
            <EventFeed ov={ov} metric={metric} filter={filter} />
          </div>
        </div>
      </section>
    </>
  );
}

/** Claude 5 小时额度（和每周额度，有读数的话）的一行摘要；没用过 Claude Code 时不显示 */
function QuotaStrip({ now }: { now: number }) {
  const { data: q } = useQuota();
  const { data: s } = useSettings();
  const { data: official } = useOfficialQuotas();
  const setPage = useUi((st) => st.setPage);
  if (!hasQuota(q)) return null;
  const sum = quotaSummary(q, now, s?.quotaLeadMin);
  const week = claudeWeekly(official, now);
  return (
    <Card as="section" aria-label="Claude 5 小时额度" className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3">
      <span className="flex items-center gap-2 text-[13px] font-semibold whitespace-nowrap">
        <IconGauge size={17} style={{ color: TONE_COLOR[sum.tone] }} />
        Claude 5 小时额度
      </span>
      <span className="num text-[13px] font-semibold whitespace-nowrap">{sum.label}</span>
      {sum.pct != null && (
        <span className="bar-track min-w-[120px] flex-[1_1_220px]" style={{ height: 6 }}>
          <span className="bar-fill" style={{ width: `${Math.min(1, sum.pct) * 100}%`, background: TONE_COLOR[sum.tone] }} />
        </span>
      )}
      <span className="text-xs text-fg3">{sum.detail}</span>
      {week ? (
        <span className="flex items-center gap-2 text-xs whitespace-nowrap" data-week>
          <span className="num font-semibold" style={{ color: TONE_COLOR[week.tone] }}>
            {week.label}
          </span>
          <span className="text-fg3">{week.detail}</span>
        </span>
      ) : (
        <span className="cursor-help text-xs whitespace-nowrap text-fg3 underline decoration-dotted underline-offset-2" title={CLAUDE_WEEKLY_HINT} data-week-pending>
          {CLAUDE_WEEKLY_PENDING}
        </span>
      )}
      <button type="button" className="tp-btn sm ml-auto" onClick={() => setPage("quota")}>
        额度详情
      </button>
    </Card>
  );
}

function Kpi({
  label,
  note,
  value,
  title,
  spark,
  foot,
}: {
  label: string;
  note: string;
  value: ReactNode;
  title?: string;
  spark: number[];
  foot: ReactNode;
}) {
  return (
    <Card className="flex min-w-0 flex-col gap-2 px-[18px] py-4">
      <div className="flex items-center justify-between gap-2 text-[13px] text-fg2">
        <span>{label}</span>
        <span className="text-xs text-fg3">{note}</span>
      </div>
      <div className="flex items-end justify-between gap-3">
        <span title={title} className="num text-[28px] leading-[1.1] font-semibold tracking-[-0.02em] whitespace-nowrap">
          {value}
        </span>
        <Sparkline values={spark} />
      </div>
      <div className="text-xs text-fg3">{foot}</div>
    </Card>
  );
}

function Delta({ now, before }: { now: number; before: number }) {
  const d = delta(now, before);
  if (!d) return <>昨日同时段没有数据</>;
  return (
    <>
      <span className="font-medium text-fg2">{d.text}</span> 较昨日同时段
    </>
  );
}

function Kpis({ ov, now }: { ov: Overview; now: number }) {
  const { today, yesterday } = ov;
  const hours = Math.max(1, Math.floor((ov.now - ov.dayStart) / HOUR) + 1);
  const byHour = useMemo(() => {
    const tok = new Array<number>(hours).fill(0);
    const cost = new Array<number>(hours).fill(0);
    const cr = new Array<number>(hours).fill(0);
    const prompt = new Array<number>(hours).fill(0);
    for (const b of ov.hourly) {
      const i = Math.floor((b.start - ov.dayStart) / HOUR);
      if (i < 0 || i >= hours) continue;
      tok[i] += b.tokens.total;
      cost[i] += b.cost;
      cr[i] += b.tokens.cacheRead;
      prompt[i] += b.tokens.input + b.tokens.cacheRead + b.tokens.cacheWrite;
    }
    // 命中率用截至每个小时的累计值，没有请求的小时不会断线
    let c = 0;
    let p = 0;
    const hit = cr.map((v, i) => {
      c += v;
      p += prompt[i]!;
      return p > 0 ? c / p : 0;
    });
    return { tok, cost, hit };
  }, [ov, hours]);
  const perMinute = useMemo(() => {
    const arr = new Array<number>(60).fill(0);
    for (const b of ov.minutes) {
      const i = Math.round((b.start - ov.minuteStart) / 60_000);
      if (i >= 0 && i < 60) arr[i] += b.tokens.total;
    }
    return arr.slice(-30);
  }, [ov]);
  const running = ov.active.filter((s) => now - s.lastTs < RUNNING_MS).length;
  const hit = cacheHitRate(today.tokens);

  return (
    <section aria-label="今日概况" className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
      <Kpi
        label="今日 Token"
        note="含缓存读取"
        value={fmtTokens(today.tokens.total)}
        title={`${fmtInt(today.tokens.total)} token`}
        spark={byHour.tok}
        foot={<Delta now={today.tokens.total} before={yesterday.tokens.total} />}
      />
      <Kpi
        label="今日折算费用"
        note="按 API 价格"
        value={fmtUsd(today.cost)}
        spark={byHour.cost}
        foot={
          <>
            <Delta now={today.cost} before={yesterday.cost} />
            {today.missingPrice > 0 && (
              <>
                {" · "}
                <MissingPrice n={today.missingPrice} />
              </>
            )}
          </>
        }
      />
      <Kpi
        label="实时速率"
        note="近 3 分钟平均"
        value={
          <>
            {fmtTokens(ov.last3m.tokens.total / 3)}
            <span className="ml-1 text-[13px] font-medium text-fg3">token/分</span>
          </>
        }
        spark={perMinute}
        foot={
          <>
            <span className="font-medium text-fg2">{running} 个会话</span> 正在运行 · 按分钟
          </>
        }
      />
      <Kpi
        label="缓存命中率"
        note="今日"
        value={hit == null ? "—" : fmtPct(hit, 1)}
        spark={byHour.hit}
        foot={
          <>
            缓存为你省下约 <span className="font-medium text-fg2">{fmtUsd(ov.cacheSaved)}</span>
          </>
        }
      />
    </section>
  );
}

const SESSION_COLS = "grid-cols-[minmax(0,2.4fr)_minmax(0,1.3fr)_76px_80px_minmax(0,1.5fr)_104px]";

function ActiveSessions({ ov, now, metric, filter }: { ov: Overview; now: number; metric: Metric; filter: string | null }) {
  const openSession = useUi((s) => s.openSession);
  const setPage = useUi((s) => s.setPage);
  const rows = ov.active.filter((s) => !filter || s.agent === filter);
  const colLabel = metric === "cost" ? "费用" : metric === "noCache" ? "不含缓存" : "Token";
  return (
    <Card className="flex flex-[1_1_auto] flex-col gap-2 px-5 py-[18px]">
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">
          活跃会话 <span className="font-medium text-fg3">{rows.length}</span>
          <span className="ml-2 text-xs font-normal text-fg3">近 30 分钟有请求 · 数值为整个会话累计</span>
        </h3>
        <button type="button" className="tp-btn sm" onClick={() => setPage("live")}>
          查看实时会话
        </button>
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[600px]">
          <div className={`grid ${SESSION_COLS} gap-3 px-3 py-1.5 text-xs text-fg3`}>
            <span>项目 / 会话</span>
            <span>模型</span>
            <span>时长</span>
            <span className="text-right">{colLabel}</span>
            <span>上下文占用</span>
            <span>状态</span>
          </div>
          {rows.map((s) => {
            const live = now - s.lastTs < RUNNING_MS;
            return (
              <button
                key={s.sessionId}
                type="button"
                className={`tp-row grid ${SESSION_COLS} items-center gap-3 px-3 py-2.5`}
                onClick={() => openSession(s.sessionId, { agent: s.agent, lastTs: s.lastTs })}
                title="查看会话详情"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Dot color={agentMeta(s.agent).color} />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-semibold" title={s.project ?? undefined}>
                      {projectName(s.project)}
                    </span>
                    <span className="block truncate text-xs text-fg3">
                      {agentMeta(s.agent).name} · {s.title ?? "未命名会话"}
                    </span>
                  </span>
                </span>
                <span className="truncate font-mono text-xs text-fg2" title={s.models.join("\n")}>
                  {modelLabel(s.model)}
                </span>
                <span className="num text-[13px] text-fg2">{fmtDuration((live ? now : s.lastTs) - s.firstTs)}</span>
                <span className="num text-right text-[13px]">{fmtMetric(metricValue(s.tokens, s.cost, metric), metric)}</span>
                <ContextBar context={s.context} window={s.contextWindow} compact />
                <StatusMark lastTs={s.lastTs} now={now} />
              </button>
            );
          })}
          {rows.length === 0 && <Empty>近 30 分钟没有活跃的会话</Empty>}
        </div>
      </div>
    </Card>
  );
}

function Breakdown({
  ov,
  metric,
  agents,
  filter,
  onFilter,
}: {
  ov: Overview;
  metric: Metric;
  agents: string[];
  filter: string | null;
  onFilter: (a: string | null) => void;
}) {
  const val = (s: { tokens: Overview["today"]["tokens"]; cost: number }) => metricValue(s.tokens, s.cost, metric);
  const agentTotal = ov.byAgent.reduce((a, s) => a + val(s), 0);
  const models = [...ov.byModel].sort((a, b) => val(b) - val(a)).slice(0, 5);
  const modelTotal = ov.byModel.reduce((a, s) => a + val(s), 0);
  const maxModel = Math.max(0, ...models.map(val));
  const canFilter = agents.length > 1;
  return (
    <Card className="flex flex-col gap-1 px-3 pt-[18px] pb-3">
      <div className="flex items-baseline justify-between gap-2 px-2.5 pb-1">
        <h3 className="m-0 text-sm font-semibold">按 Agent · 今日</h3>
        {canFilter && <span className="text-xs text-fg3">点击筛选</span>}
      </div>
      {ov.byAgent.length === 0 && <Empty className="py-4">今天还没有请求</Empty>}
      {sortAgents(ov.byAgent.map((a) => a.key)).map((key) => {
        const a = ov.byAgent.find((x) => x.key === key)!;
        const v = val(a);
        const pct = agentTotal > 0 ? v / agentTotal : 0;
        const body = (
          <>
            <span className="flex items-center justify-between gap-2 text-[13px]">
              <span className="inline-flex items-center gap-2">
                <Dot color={agentMeta(key).color} />
                {agentMeta(key).name}
              </span>
              <span className="num">
                {fmtMetric(v, metric)}
                <span className="inline-block min-w-[50px] text-right text-fg3">{fmtPct(pct, 0)}</span>
              </span>
            </span>
            <span className="bar-track mt-[7px]" style={{ height: 6 }}>
              <span className="bar-fill" style={{ width: `${pct * 100}%`, background: agentMeta(key).color }} />
            </span>
          </>
        );
        return canFilter ? (
          <button
            key={key}
            type="button"
            className="tp-row block px-2.5 py-2"
            aria-pressed={filter === key}
            style={{ opacity: filter && filter !== key ? 0.5 : 1 }}
            onClick={() => onFilter(filter === key ? null : key)}
          >
            {body}
          </button>
        ) : (
          <div key={key} className="px-2.5 py-2">
            {body}
          </div>
        );
      })}
      <div className="mx-2.5 my-2 h-px bg-line" />
      <div className="flex items-baseline justify-between gap-2 px-2.5 pb-0.5">
        <h3 className="m-0 text-sm font-semibold">按模型 · 今日</h3>
        {ov.byModel.length > 5 && <span className="text-xs text-fg3">前 5</span>}
      </div>
      {models.map((m) => {
        const v = val(m);
        return (
          <div key={m.key} className="px-2.5 py-[7px]">
            <span className="flex justify-between gap-2 text-xs">
              <span className="truncate font-mono text-fg2" title={m.key}>
                {modelLabel(m.key)}
                {m.missingPrice > 0 && <span className="ml-1 text-fg3">（缺价）</span>}
              </span>
              <span className="num whitespace-nowrap">
                {fmtMetric(v, metric)}
                <span className="inline-block min-w-[50px] text-right text-fg3">{modelTotal > 0 ? fmtPct(v / modelTotal, 0) : "—"}</span>
              </span>
            </span>
            <span className="bar-track mt-1.5" style={{ height: 4 }}>
              <span className="bar-fill" style={{ width: `${maxModel > 0 ? (v / maxModel) * 100 : 0}%`, background: "var(--accent)" }} />
            </span>
          </div>
        );
      })}
      {models.length === 0 && <Empty className="py-4">今天还没有请求</Empty>}
    </Card>
  );
}

function EventFeed({ ov, metric, filter }: { ov: Overview; metric: Metric; filter: string | null }) {
  const rows = ov.recent.filter((e) => !filter || e.agent === filter).slice(0, 14);
  const isNew = useIsNew(ov.recent.map((e) => e.key));
  return (
    <Card className="flex flex-[1_1_auto] flex-col gap-1 px-3.5 pt-[18px] pb-2.5">
      <div className="flex items-baseline justify-between gap-2 px-1.5 pb-1">
        <h3 className="m-0 text-sm font-semibold">实时事件</h3>
        <span className="text-xs text-fg3">每次模型请求一行</span>
      </div>
      <div className="flex flex-col">
        {rows.map((e) => (
          <div
            key={e.key}
            className={`grid grid-cols-[62px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-md border-b border-line px-1.5 py-2 text-xs last:border-b-0 ${isNew(e.key) ? "row-new" : ""}`}
          >
            <span className="font-mono text-fg3">{fmtClock(e.ts)}</span>
            <span className="flex min-w-0 items-center gap-2">
              <Dot color={agentMeta(e.agent).color} size={6} />
              <span className="truncate text-fg2" title={e.project ?? undefined}>
                <span className="font-medium text-fg">{projectName(e.project)}</span>
                {e.subagentId ? " · 子代理" : ""}
              </span>
            </span>
            <span className="num text-right whitespace-nowrap">
              {metric === "cost" ? fmtUsd(e.cost, true) : fmtTokens(metricValue(e.tokens, 0, metric))}
              <span className="ml-1.5 text-fg3">{modelLabel(e.model)}</span>
            </span>
          </div>
        ))}
        {rows.length === 0 && <Empty>还没有请求</Empty>}
      </div>
    </Card>
  );
}
