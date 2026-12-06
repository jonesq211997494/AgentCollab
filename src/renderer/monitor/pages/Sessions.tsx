import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildSlots, ContextChart, RequestChart, TOKEN_PARTS, type Slot } from "../components/charts";
import { IconCheck, IconCopy, IconSearch, IconX } from "../components/Icons";
import { PageHeader } from "../components/PageHeader";
import { StatusBanner } from "../components/StatusBanner";
import { AgentChips, Card, Dot, Empty, ErrorNote, RUNNING_MS, Seg, Skeleton, StatusMark } from "../components/ui";
import { agentMeta, sortAgents } from "../lib/agents";
import { copyText } from "../lib/clipboard";
import {
  cacheHitRate,
  fmtClock,
  fmtDuration,
  fmtInt,
  fmtPct,
  fmtTokens,
  fmtUsd,
  fmtWhen,
  modelLabel,
  projectName,
  shortId,
} from "../lib/format";
import { useMediaQuery, useNow, useSessionDetail, useSessions } from "../lib/hooks";
import type { SessionBrief, SessionDetail } from "../lib/types";
import { useUi, type Range, type SessionSortKey } from "../stores/ui";

const RANGES = [
  { value: "today", label: "今天" },
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
  { value: "all", label: "全部" },
] as const satisfies readonly { value: Range; label: string }[];

// 会话 | 模型 | 开始/时长 | Token/请求 | 费用：两行的单元格让表格在详情面板旁边也放得下
const COLS = "grid-cols-[minmax(0,1fr)_88px_108px_88px_72px]";
const PAGE = 200;
// 窗口窄到列表和详情放不下一行时（侧栏 + 列表 560 + 详情 400），详情改成从右侧滑出的抽屉
const NARROW = "(max-width: 1265px)";

export function SessionsPage() {
  const now = useNow(15_000);
  const ui = useUi();
  const { data, error, isPending } = useSessions(ui.range);
  const [limit, setLimit] = useState(PAGE);
  const narrow = useMediaQuery(NARROW);
  // 窄窗口的详情抽屉：点行或从别处打开会话时展开
  const [drawer, setDrawer] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const reveal = useUi((s) => s.reveal);
  useEffect(() => {
    if (!reveal) return;
    setDrawer(true);
    useUi.setState({ reveal: false });
  }, [reveal]);

  const agents = useMemo(() => sortAgents((data ?? []).map((s) => s.agent)), [data]);
  // 只有一种 agent 时，行里不必重复写 agent 名字（左侧圆点的颜色已经表示了）
  const multiAgent = agents.length > 1;
  const rows = useMemo(() => {
    const words = ui.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = (data ?? []).filter((s) => {
      if (ui.agent && s.agent !== ui.agent) return false;
      if (words.length === 0) return true;
      const hay = `${s.project ?? ""} ${s.title ?? ""} ${s.models.join(" ")} ${s.models.map(modelLabel).join(" ")} ${s.sessionId}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    const key: Record<SessionSortKey, (s: SessionBrief) => number> = {
      last: (s) => s.lastTs,
      start: (s) => s.firstTs,
      dur: (s) => s.lastTs - s.firstTs,
      req: (s) => s.requests,
      tok: (s) => s.tokens.total,
      cost: (s) => s.cost,
    };
    const k = key[ui.sort.key];
    return [...list].sort((a, b) => (ui.sort.desc ? k(b) - k(a) : k(a) - k(b)));
  }, [data, ui.query, ui.agent, ui.sort]);

  // 没选中时默认选第一个（窄窗口里只是记下，不弹抽屉）
  const selected = ui.selected;
  const select = ui.select;
  useEffect(() => {
    if (selected == null && rows[0]) select(rows[0].sessionId);
  }, [selected, rows, select]);
  useEffect(() => setLimit(PAGE), [ui.range, ui.query, ui.agent]);

  // 从别的页面或命令面板打开会话时，把选中的行滚到视野里（已经看得见就不动）
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!selected || scrolledTo.current === selected) return;
    const el = document.querySelector<HTMLElement>(`[data-sid="${CSS.escape(selected)}"]`);
    if (!el) return;
    scrolledTo.current = selected;
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) el.scrollIntoView({ block: "center" });
  }, [selected, rows]);

  const total = rows.reduce(
    (a, s) => ({ tok: a.tok + s.tokens.total, cost: a.cost + s.cost }),
    { tok: 0, cost: 0 },
  );
  const rangeLabel = RANGES.find((r) => r.value === ui.range)!.label;

  return (
    <>
      <PageHeader
        title="会话"
        sub={data ? `${rangeLabel} · ${fmtInt(rows.length)} 个会话 · ${fmtTokens(total.tok)} token · ${fmtUsd(total.cost)}` : "加载中"}
      />
      <StatusBanner />
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5">
        <Seg label="时间范围" value={ui.range} options={RANGES} onChange={ui.setRange} />
        <AgentChips agents={agents} value={ui.agent} onChange={ui.setAgent} />
        <div className="relative max-w-[340px] flex-[1_1_220px]">
          <IconSearch size={15} className="absolute top-[11px] left-3 text-fg3" />
          <input
            className="tp-input"
            value={ui.query}
            onChange={(e) => ui.setQuery(e.target.value)}
            placeholder="搜索项目、会话标题或模型"
            aria-label="搜索会话"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      </div>
      {error && <ErrorNote error={error} />}
      <div className="flex flex-wrap items-start gap-4">
        <Card className="min-w-0 flex-[999_1_560px] px-2.5 pt-2.5 pb-3">
          <div className="overflow-x-auto">
            <div className="min-w-[540px]">
              <div className={`grid ${COLS} items-center gap-2.5 border-b border-line px-3 py-2.5 text-xs text-fg3`}>
                <span>
                  <SortHead k="last" label="会话" title="按最近一次请求的时间排序" />
                </span>
                <span>模型</span>
                <span className="flex gap-2.5">
                  <SortHead k="start" label="开始" />
                  <SortHead k="dur" label="时长" />
                </span>
                <span className="flex justify-end gap-2.5">
                  <SortHead k="req" label="请求" />
                  <SortHead k="tok" label="Token" />
                </span>
                <span className="text-right">
                  <SortHead k="cost" label="费用" />
                </span>
              </div>
              {isPending &&
                [0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="mx-3 my-3 h-8" />)}
              {rows.slice(0, limit).map((s) => {
                const live = now - s.lastTs < RUNNING_MS;
                return (
                  <button
                    key={s.sessionId}
                    data-sid={s.sessionId}
                    type="button"
                    className={`tp-row mt-0.5 grid ${COLS} items-center gap-2.5 px-3 py-2.5 text-[13px]`}
                    aria-pressed={s.sessionId === selected && (!narrow || drawer)}
                    onClick={() => {
                      ui.select(s.sessionId);
                      if (narrow) setDrawer(true);
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Dot color={agentMeta(s.agent).color} />
                      <span className="min-w-0">
                        <span className="block truncate font-semibold" title={s.project ?? undefined}>
                          {projectName(s.project)}
                        </span>
                        <span className="block truncate text-xs text-fg3">
                          {multiAgent && `${agentMeta(s.agent).name} · `}
                          {s.title ?? "未命名会话"}
                        </span>
                      </span>
                    </span>
                    <span className="min-w-0" title={s.models.join("\n")}>
                      <span className="block truncate font-mono text-xs text-fg2">{modelLabel(s.model)}</span>
                      {s.models.length > 1 && (
                        <span className="block text-[11px] text-fg3">另 {s.models.length - 1} 个模型</span>
                      )}
                    </span>
                    <span className="min-w-0 whitespace-nowrap">
                      <span className="block text-fg2">{fmtWhen(s.firstTs, now)}</span>
                      <span className="flex items-center gap-1.5 text-xs text-fg3">
                        {live && (
                          <span
                            className="live-dot inline-block size-1.5 rounded-full"
                            style={{ background: "var(--good)" }}
                            title="运行中"
                          />
                        )}
                        {fmtDuration((live ? now : s.lastTs) - s.firstTs)}
                      </span>
                    </span>
                    <span className="text-right whitespace-nowrap">
                      <span className="num block">{fmtTokens(s.tokens.total)}</span>
                      <span className="num block text-xs text-fg3">{fmtInt(s.requests)} 次</span>
                    </span>
                    <span className="num text-right font-semibold">{fmtUsd(s.cost)}</span>
                  </button>
                );
              })}
              {rows.length > limit && (
                <div className="flex justify-center pt-3">
                  <button type="button" className="tp-btn sm" onClick={() => setLimit((l) => l + PAGE)}>
                    再显示 {Math.min(PAGE, rows.length - limit)} 个（共 {fmtInt(rows.length)} 个）
                  </button>
                </div>
              )}
              {!isPending && rows.length === 0 && (
                <Empty className="py-10">没有符合条件的会话。试试放宽时间范围或清空搜索。</Empty>
              )}
            </div>
          </div>
        </Card>
        {!narrow && (
          <Card
            as="aside"
            aria-label="会话详情"
            className="sticky top-5 flex max-h-[calc(100vh-40px)] min-w-0 flex-[1_1_400px] flex-col overflow-y-auto"
          >
            {selected ? <SessionPanel id={selected} now={now} /> : <Empty className="py-10">选择左侧的一个会话查看详情</Empty>}
          </Card>
        )}
      </div>
      {narrow && drawer && selected && <Drawer id={selected} now={now} onClose={closeDrawer} />}
    </>
  );
}

/** 窄窗口里的会话详情：右侧抽屉，点遮罩、关闭按钮或 Esc 收起 */
function Drawer({ id, now, onClose }: { id: string; now: number; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !useUi.getState().palette) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label="会话详情">
      <div className="absolute inset-0" style={{ background: "var(--scrim)" }} onClick={onClose} />
      <aside
        className="card fade-in absolute top-3 right-3 bottom-3 flex w-[min(460px,calc(100vw-24px))] flex-col overflow-hidden"
        style={{ boxShadow: "var(--pop)" }}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-2.5">
          <span className="text-[13px] font-semibold text-fg2">会话详情</span>
          <button type="button" className="tp-btn icon sm" onClick={onClose} aria-label="关闭详情" autoFocus>
            <IconX size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SessionPanel id={id} now={now} />
        </div>
      </aside>
    </div>
  );
}

function SortHead({ k, label, title }: { k: SessionSortKey; label: string; title?: string }) {
  const sort = useUi((s) => s.sort);
  const setSort = useUi((s) => s.setSort);
  const on = sort.key === k;
  return (
    <button type="button" className="tp-sort" aria-pressed={on} onClick={() => setSort(k)} title={title}>
      {label}
      <span aria-hidden="true">{on ? (sort.desc ? "↓" : "↑") : ""}</span>
    </button>
  );
}

function SessionPanel({ id, now }: { id: string; now: number }) {
  const { data: d, isPending, error } = useSessionDetail(id);
  if (error) return <div className="p-5"><ErrorNote error={error} /></div>;
  if (isPending && !d) {
    return (
      <div className="flex flex-col gap-3 p-5">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-[160px]" />
        <Skeleton className="h-[130px]" />
      </div>
    );
  }
  if (!d) return <Empty className="py-10">这个会话已经不在数据库里了</Empty>;
  return <Detail key={d.sessionId} d={d} now={now} />;
}

function Detail({ d, now }: { d: SessionDetail; now: number }) {
  const [hideCache, setHideCache] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const slots = useMemo(() => buildSlots(d.requestRows), [d.requestRows]);
  const peak = useMemo(
    () =>
      d.requestRows.reduce(
        (m, r) => (r.subagentId ? m : Math.max(m, r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite)),
        0,
      ),
    [d.requestRows],
  );
  const hit = cacheHitRate(d.tokens);
  const crShare = d.tokens.total > 0 ? d.tokens.cacheRead / d.tokens.total : 0;
  const merged = slots[0] ? slots[0].to - slots[0].from + 1 : 1;
  const cur: Slot | undefined = hover != null ? slots[hover] : slots[slots.length - 1];
  const live = now - d.lastTs < RUNNING_MS;
  const subs = d.threads.filter((t) => t.subagentId);
  const resume = resumeCommand(d.agent, d.sessionId);

  const copy = async (text: string, what: string) => {
    await copyText(text);
    setCopied(what);
    setTimeout(() => setCopied(null), 1600);
  };

  return (
    <div className="fade-in flex flex-col gap-4 p-5">
      <div className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-xs text-fg2">
          <Dot color={agentMeta(d.agent).color} />
          {agentMeta(d.agent).name} · {fmtWhen(d.firstTs, now)}
          <span className="ml-auto">
            <StatusMark lastTs={d.lastTs} now={now} />
          </span>
        </span>
        <div className="text-lg leading-snug font-semibold break-all" title={d.project ?? undefined}>
          {projectName(d.project)}
        </div>
        <div className="text-[13px] text-fg2">{d.title ?? "未命名会话"}</div>
        <div className="mt-0.5 flex flex-wrap gap-1.5">
          <span className="tag solid font-mono" title={d.model ?? undefined}>
            {modelLabel(d.model)}
          </span>
          <span className="tag outline">{subs.length > 0 ? `${subs.length} 个子代理` : "没有子代理"}</span>
          <span className="tag outline font-mono" title={d.sessionId}>
            {shortId(d.sessionId)}
          </span>
        </div>
        {d.project && <div className="truncate font-mono text-[11px] text-fg3" title={d.project}>{d.project}</div>}
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <Tile label="总 Token" value={fmtTokens(d.tokens.total)} title={`${fmtInt(d.tokens.total)} token`} />
        <Tile
          label="折算费用"
          value={fmtUsd(d.cost)}
          note={d.missingPrice > 0 ? `${d.missingPrice} 次缺价未计入` : undefined}
        />
        <Tile label="缓存命中率" value={hit == null ? "—" : fmtPct(hit, 1)} />
        <Tile
          label="峰值上下文"
          value={fmtTokens(peak)}
          unit={d.contextWindow ? `/ ${fmtTokens(d.contextWindow)}` : undefined}
        />
      </div>

      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-fg3">
        <span>
          请求 <strong className="num font-semibold text-fg">{fmtInt(d.requests)}</strong> 次
        </span>
        <span>
          时长 <strong className="font-semibold text-fg">{fmtDuration((live ? now : d.lastTs) - d.firstTs)}</strong>
        </span>
        <span>
          输出 <strong className="num font-semibold text-fg">{fmtTokens(d.tokens.output)}</strong>
        </span>
        <span>
          当前上下文 <ContextInline context={d.context} window={d.contextWindow} />
        </span>
      </div>

      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-sm font-semibold">每次请求的 token 构成</h3>
          <Seg
            small
            label="是否包含缓存读取"
            value={hideCache ? "hide" : "show"}
            options={[
              { value: "show", label: "含缓存读取" },
              { value: "hide", label: "不含缓存读取" },
            ]}
            onChange={(v) => setHideCache(v === "hide")}
          />
        </div>
        <div aria-label="图例" className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-fg2">
          {TOKEN_PARTS.filter((p) => !(hideCache && p.key === "cacheRead")).map((p) => (
            <span key={p.key} className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-[3px]" style={{ background: p.color }} />
              {p.name}
            </span>
          ))}
        </div>
        <RequestChart slots={slots} hideCacheRead={hideCache} hover={hover} onHover={setHover} />
        <div className="text-xs text-fg3">
          {hideCache
            ? `已隐藏缓存读取：它占本会话 token 的 ${fmtPct(crShare, 0)}，会把其余部分压成细线。`
            : `缓存读取占本会话 token 的 ${fmtPct(crShare, 0)}，按缓存价计费，远低于输入价。`}
          {merged > 1 && ` 请求较多，每根柱子合并了相邻的 ${merged} 次请求。`}
          {subs.length > 0 && " 浅色的柱子含子代理请求。"}
        </div>
      </div>

      <div className="flex flex-col gap-2.5">
        <h3 className="m-0 text-sm font-semibold">
          上下文增长 <span className="text-xs font-normal text-fg3">主线程 · 每次请求的输入总量</span>
        </h3>
        <ContextChart slots={slots} window={d.contextWindow} hover={hover} onHover={setHover} />
      </div>

      {cur && (
        <div
          role="status"
          className="num flex flex-wrap gap-x-3.5 gap-y-1 rounded-[10px] border border-line bg-bg px-3 py-2.5 text-xs text-fg3"
        >
          <span className="font-semibold text-fg">
            {cur.from === cur.to ? `第 ${cur.from} 次` : `第 ${cur.from}–${cur.to} 次`} · {fmtClock(cur.tsTo)}
            {hover == null && "（最近）"}
          </span>
          <span>
            缓存读 <strong className="font-semibold text-fg">{fmtTokens(cur.cacheRead)}</strong>
          </span>
          <span>
            输入 <strong className="font-semibold text-fg">{fmtTokens(cur.input)}</strong>
          </span>
          <span>
            缓存写 <strong className="font-semibold text-fg">{fmtTokens(cur.cacheWrite)}</strong>
          </span>
          <span>
            输出 <strong className="font-semibold text-fg">{fmtTokens(cur.output)}</strong>
          </span>
          <span>
            上下文 <strong className="font-semibold text-fg">{cur.ctx != null ? fmtTokens(cur.ctx) : "—"}</strong>
          </span>
          <span>
            费用 <strong className="font-semibold text-fg">{fmtUsd(cur.cost, true)}</strong>
          </span>
          {cur.sub && <span>含子代理</span>}
        </div>
      )}

      {d.byModel.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <h3 className="m-0 mb-0.5 text-sm font-semibold">模型</h3>
          {d.byModel.map((m) => (
            <div key={m.key} className="grid grid-cols-[minmax(0,1fr)_64px_72px] items-center gap-2.5 text-[13px]">
              <span className="truncate font-mono text-xs text-fg2" title={m.key}>
                {modelLabel(m.key)}
              </span>
              <span className="num text-right text-fg2">{fmtTokens(m.tokens.total)}</span>
              <span className="num text-right">{m.missingPrice > 0 ? "缺价" : fmtUsd(m.cost)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <h3 className="m-0 mb-0.5 text-sm font-semibold">主线程与子代理</h3>
        {d.threads.map((t) => {
          const pct = d.tokens.total > 0 ? t.tokens.total / d.tokens.total : 0;
          return (
            <div key={t.subagentId ?? "main"} className="grid grid-cols-[minmax(0,1fr)_64px_100px] items-center gap-2.5 text-[13px]">
              <span className="truncate" title={t.subagentId ?? undefined}>
                {t.subagentId ? (
                  <>
                    子代理 <span className="font-mono text-xs text-fg3">{t.subagentId.replace(/^agent-/, "").slice(0, 8)}</span>
                  </>
                ) : (
                  "主线程"
                )}
                <span className="ml-1.5 text-xs text-fg3">{fmtInt(t.requests)} 次</span>
              </span>
              <span className="num text-right text-fg2">{fmtTokens(t.tokens.total)}</span>
              <span className="bar-track" style={{ height: 6 }}>
                <span className="bar-fill" style={{ width: `${pct * 100}%`, background: agentMeta(d.agent).color, opacity: t.subagentId ? 0.6 : 1 }} />
              </span>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap gap-2 border-t border-line pt-3.5">
        {resume && (
          <button type="button" className="tp-btn" onClick={() => copy(resume, "resume")}>
            {copied === "resume" ? <IconCheck size={15} style={{ color: "var(--good)" }} /> : <IconCopy />}
            {copied === "resume" ? "已复制" : "复制恢复命令"}
          </button>
        )}
        <button type="button" className="tp-btn" onClick={() => copy(d.sessionId, "id")}>
          {copied === "id" ? <IconCheck size={15} style={{ color: "var(--good)" }} /> : <IconCopy />}
          {copied === "id" ? "已复制" : "复制会话 ID"}
        </button>
      </div>
    </div>
  );
}

/** 在终端里接着这个会话的命令；只收命令行确实支持按 ID 恢复的 agent */
function resumeCommand(agent: string, sessionId: string): string | null {
  switch (agent) {
    case "claude-code":
      return `claude --resume ${sessionId}`;
    case "codex":
      return `codex resume ${sessionId}`;
    default:
      return null;
  }
}

function Tile({ label, value, unit, note, title }: { label: string; value: string; unit?: string; note?: string; title?: string }) {
  return (
    <div className="rounded-xl border border-line bg-bg px-3.5 py-3" title={title}>
      <div className="text-xs text-fg3">{label}</div>
      <div className="num text-xl font-semibold">
        {value}
        {unit && <span className="ml-1 text-xs font-medium text-fg3">{unit}</span>}
      </div>
      {note && <div className="text-[11px] text-fg3">{note}</div>}
    </div>
  );
}

function ContextInline({ context, window: win }: { context: number | null; window: number | null }) {
  if (context == null) return <strong className="font-semibold text-fg">—</strong>;
  return (
    <strong className="num font-semibold text-fg">
      {fmtTokens(context)}
      {win ? <span className="font-normal text-fg3">（{fmtPct(context / win, 0)}）</span> : null}
    </strong>
  );
}

