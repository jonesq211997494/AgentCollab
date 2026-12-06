import { useMemo, type ReactNode } from "react";
import { MiniBars } from "../components/charts";
import { Clock, PageHeader, usePauseToggle } from "../components/PageHeader";
import { StatusBanner } from "../components/StatusBanner";
import { IconWarn } from "../components/Icons";
import { AgentChips, Card, contextLevel, Dot, Empty, ErrorNote, RUNNING_MS, Seg, Skeleton, StatusMark } from "../components/ui";
import { agentMeta, sortAgents } from "../lib/agents";
import {
  fmtAgo,
  fmtClock,
  fmtDuration,
  fmtHm,
  fmtInt,
  fmtPct,
  fmtTokens,
  fmtUsd,
  modelLabel,
  projectName,
} from "../lib/format";
import { useIsNew, useLive, useNow } from "../lib/hooks";
import type { Live, LiveSession } from "../lib/types";
import { useUi, type LiveSort } from "../stores/ui";

const SORTS = [
  { value: "recent", label: "最近活动" },
  { value: "tokens", label: "Token" },
  { value: "cost", label: "费用" },
] as const satisfies readonly { value: LiveSort; label: string }[];

export function LivePage() {
  const now = useNow(5_000);
  const { data: lv, error } = useLive();
  const running = lv ? lv.sessions.filter((s) => now - s.lastTs < RUNNING_MS).length : 0;
  return (
    <>
      <PageHeader
        title="实时会话"
        sub={
          <>
            <Clock /> · {lv ? (running > 0 ? `${running} 个会话正在运行` : "当前没有运行中的会话") : "加载中"} · 显示最近 3
            小时有活动的会话
          </>
        }
      />
      <StatusBanner />
      {error && <ErrorNote error={error} />}
      {lv ? (
        <LiveBody lv={lv} now={now} running={running} />
      ) : (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-[74px] rounded-[14px]" />
          <div className="grid grid-cols-[repeat(auto-fill,minmax(330px,1fr))] gap-4">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-[360px] rounded-[14px]" />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function Stat({ label, children, last }: { label: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={`flex-[1_1_160px] px-[18px] py-3.5 ${last ? "" : "border-r border-line"}`}>
      <div className="text-xs text-fg3">{label}</div>
      <div className="num mt-0.5 text-xl font-semibold">{children}</div>
    </div>
  );
}

function Unit({ children }: { children: ReactNode }) {
  return <span className="ml-1 text-xs font-medium text-fg3">{children}</span>;
}

function LiveBody({ lv, now, running }: { lv: Live; now: number; running: number }) {
  const filter = useUi((s) => s.agent);
  const setAgent = useUi((s) => s.setAgent);
  const sort = useUi((s) => s.liveSort);
  const setSort = useUi((s) => s.setLiveSort);
  const agents = useMemo(() => sortAgents([...lv.sessions.map((s) => s.agent), ...lv.events.map((e) => e.agent)]), [lv]);
  const cards = useMemo(() => {
    const list = lv.sessions.filter((s) => !filter || s.agent === filter);
    const by: Record<LiveSort, (a: LiveSession, b: LiveSession) => number> = {
      recent: (a, b) => b.lastTs - a.lastTs,
      tokens: (a, b) => b.tokens.total - a.tokens.total,
      cost: (a, b) => b.cost - a.cost,
    };
    return [...list].sort(by[sort]);
  }, [lv, filter, sort]);
  const lastTs = lv.events[0]?.ts;

  return (
    <>
      <Card as="section" aria-label="实时指标" className="flex flex-wrap overflow-hidden">
        <Stat label="当前速率 · 近 3 分钟">
          {fmtTokens(lv.last3m.tokens.total / 3)}
          <Unit>token/分</Unit>
        </Stat>
        <Stat label="本分钟折算费用">{fmtUsd(lv.minute.cost)}</Stat>
        <Stat label="运行中的会话">
          {running}
          <Unit>/ {lv.sessions.length}</Unit>
        </Stat>
        <Stat label="最近一次请求">{lastTs ? fmtAgo(lastTs, now) : "—"}</Stat>
        <Stat label="今日折算费用" last>
          {fmtUsd(lv.today.cost)}
          <Unit>{fmtInt(lv.today.requests)} 次请求</Unit>
        </Stat>
      </Card>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
        <AgentChips agents={agents} value={filter} onChange={setAgent} />
        <div className="ml-auto inline-flex items-center gap-2 text-[13px] text-fg3">
          排序
          <Seg label="会话排序" value={sort} options={SORTS} onChange={setSort} />
        </div>
      </div>

      {cards.length > 0 ? (
        <section aria-label="会话卡片" className="grid grid-cols-[repeat(auto-fill,minmax(330px,1fr))] gap-4">
          {cards.map((s) => (
            <SessionCard key={s.sessionId} s={s} now={now} />
          ))}
        </section>
      ) : (
        <Card>
          <Empty className="py-12">最近 3 小时没有活动的会话。开始使用 Claude Code 后，这里会实时出现会话卡片。</Empty>
        </Card>
      )}

      <EventStream lv={lv} filter={filter} />
    </>
  );
}

function SessionCard({ s, now }: { s: LiveSession; now: number }) {
  const openSession = useUi((st) => st.openSession);
  const meta = agentMeta(s.agent);
  const live = now - s.lastTs < RUNNING_MS;
  const pct = s.context != null && s.contextWindow ? Math.min(1, s.context / s.contextWindow) : null;
  const level = pct != null ? contextLevel(pct) : null;
  return (
    <Card className="fade-in flex min-w-0 flex-col gap-3.5 p-[18px]">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-xs text-fg2">
          <Dot color={meta.color} />
          {meta.name}
        </span>
        <StatusMark lastTs={s.lastTs} now={now} pill />
      </div>
      <div className="min-w-0">
        <div className="truncate text-base font-semibold" title={s.project ?? undefined}>
          {projectName(s.project)}
        </div>
        <div className="truncate text-[13px] text-fg2">{s.title ?? "未命名会话"}</div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <span className="tag solid font-mono" title={s.model ?? undefined}>
          {modelLabel(s.model)}
        </span>
        <span className="tag outline">{s.subagents > 0 ? `${s.subagents} 个子代理` : "仅主线程"}</span>
      </div>
      <div className="grid grid-cols-3 gap-3">
        {[
          [fmtTokens(s.tokens.total), "累计 Token"],
          [fmtUsd(s.cost), "折算费用"],
          [fmtInt(s.requests), "请求次数"],
        ].map(([v, l]) => (
          <div key={l}>
            <div className="num text-[22px] font-semibold tracking-[-0.02em]">{v}</div>
            <div className="text-xs text-fg3">{l}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex justify-between gap-2 text-xs text-fg2">
          <span>
            上下文 {s.context != null ? fmtTokens(s.context) : "—"}
            {s.contextWindow ? ` / ${fmtTokens(s.contextWindow)}` : ""}
          </span>
          <span className="num text-fg">{pct != null ? fmtPct(pct, 0) : ""}</span>
        </div>
        <span className="bar-track" style={{ height: 8 }}>
          <span className="bar-fill" style={{ width: `${(pct ?? 0) * 100}%`, background: level?.color ?? "var(--accent)" }} />
        </span>
        {level?.hot && (
          <div className="flex items-center gap-1.5 text-xs text-fg2">
            <IconWarn style={{ color: level.color, flex: "none" }} />
            接近上下文上限，可能很快会自动压缩
          </div>
        )}
      </div>
      <div>
        <div className="mb-1.5 flex justify-between gap-2 text-xs text-fg3">
          <span>最近 {Math.min(30, s.recent.length)} 次请求 · 每次的 token</span>
          <span>{live ? `上次 ${fmtAgo(s.lastTs, now)}` : fmtAgo(s.lastTs, now)}</span>
        </div>
        <MiniBars bars={s.recent} color={meta.color} />
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-xs text-fg3">
        <span className="min-w-0 truncate">
          开始于 {fmtHm(s.firstTs)} · 已持续 {fmtDuration((live ? now : s.lastTs) - s.firstTs)}
        </span>
        <button type="button" className="tp-btn sm shrink-0" onClick={() => openSession(s.sessionId, { agent: s.agent, lastTs: s.lastTs })}>
          详情
        </button>
      </div>
    </Card>
  );
}

const EV_COLS = "grid-cols-[72px_116px_minmax(0,1fr)_minmax(0,1.1fr)_60px_64px_72px_72px_72px_76px]";

function EventStream({ lv, filter }: { lv: Live; filter: string | null }) {
  const { paused, toggle } = usePauseToggle();
  const rows = lv.events.filter((e) => !filter || e.agent === filter).slice(0, 100);
  const isNew = useIsNew(lv.events.map((e) => e.key));
  return (
    <Card className="flex flex-col gap-2.5 px-5 py-[18px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="m-0 text-sm font-semibold">事件流</h3>
          <p className="mt-0.5 text-xs text-fg3">每次模型请求一行，新的在上 · 最近 {rows.length} 条</p>
        </div>
        <button type="button" className="tp-btn sm" onClick={toggle}>
          {paused ? "继续采集" : "暂停采集"}
        </button>
      </div>
      <div className="max-h-[560px] overflow-auto">
        <div role="table" aria-label="事件流" className="min-w-[920px]">
          <div
            role="row"
            className={`sticky top-0 z-[1] grid ${EV_COLS} gap-2.5 border-b border-line bg-panel px-2.5 py-2 text-xs text-fg3`}
          >
            <span role="columnheader">时间</span>
            <span role="columnheader">Agent</span>
            <span role="columnheader">项目</span>
            <span role="columnheader">模型</span>
            <span role="columnheader" className="text-right">
              输入
            </span>
            <span role="columnheader" className="text-right">
              输出
            </span>
            <span role="columnheader" className="text-right">
              缓存读
            </span>
            <span role="columnheader" className="text-right">
              缓存写
            </span>
            <span role="columnheader" className="text-right">
              上下文
            </span>
            <span role="columnheader" className="text-right">
              费用
            </span>
          </div>
          {rows.map((e) => (
            <div
              key={e.key}
              role="row"
              className={`grid ${EV_COLS} items-center gap-2.5 border-b border-line px-2.5 py-[9px] text-[13px] hover:bg-panel2 ${isNew(e.key) ? "row-new" : ""}`}
            >
              <span role="cell" className="font-mono text-xs text-fg3">
                {fmtClock(e.ts)}
              </span>
              <span role="cell" className="inline-flex min-w-0 items-center gap-2 whitespace-nowrap">
                <Dot color={agentMeta(e.agent).color} size={7} />
                {agentMeta(e.agent).name}
              </span>
              <span role="cell" className="truncate" title={e.project ?? undefined}>
                {projectName(e.project)}
                {e.subagentId && <span className="ml-1.5 text-xs text-fg3">子代理</span>}
              </span>
              <span role="cell" className="truncate font-mono text-xs text-fg2" title={e.model}>
                {modelLabel(e.model)}
              </span>
              <span role="cell" className="num text-right text-fg2">
                {fmtTokens(e.tokens.input)}
              </span>
              <span role="cell" className="num text-right">
                {fmtTokens(e.tokens.output)}
              </span>
              <span role="cell" className="num text-right text-fg2">
                {fmtTokens(e.tokens.cacheRead)}
              </span>
              <span role="cell" className="num text-right text-fg2">
                {fmtTokens(e.tokens.cacheWrite)}
              </span>
              <span role="cell" className="num text-right">
                {fmtTokens(e.tokens.input + e.tokens.cacheRead + e.tokens.cacheWrite)}
              </span>
              <span role="cell" className="num text-right font-medium">
                {e.cost == null ? <span className="text-fg3">缺价</span> : fmtUsd(e.cost, true)}
              </span>
            </div>
          ))}
          {rows.length === 0 && <Empty>还没有请求</Empty>}
        </div>
      </div>
    </Card>
  );
}
