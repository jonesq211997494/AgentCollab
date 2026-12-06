import type { ReactNode } from "react";
import { useNow, useOfficialQuotas, useQuota, useSettings, useStatus } from "../lib/hooks";
import { fmtPct } from "../lib/format";
import { CLAUDE_WEEKLY_HINT, CLAUDE_WEEKLY_PENDING, claudeWeekly, hasQuota, quotaSummary, TONE_COLOR } from "../lib/quota";
import { useUi, type Page } from "../stores/ui";
import {
  IconChart,
  IconDatabase,
  IconGauge,
  IconList,
  IconLive,
  IconLock,
  IconOverview,
  IconPause,
  IconPlug,
  IconPulseLogo,
  IconWarn,
} from "./Icons";

export const NAV: { page: Page; label: string; icon: ReactNode; key: string }[] = [
  { page: "overview", label: "总览", icon: <IconOverview />, key: "1" },
  { page: "live", label: "实时会话", icon: <IconLive />, key: "2" },
  { page: "sessions", label: "会话", icon: <IconList />, key: "3" },
  { page: "analytics", label: "分析", icon: <IconChart />, key: "4" },
  { page: "quota", label: "额度与提醒", icon: <IconGauge />, key: "5" },
  { page: "sources", label: "数据源与设置", icon: <IconPlug />, key: "6" },
];

export function Logo({ size = 32 }: { size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center text-white"
      style={{ width: size, height: size, borderRadius: size * 0.28, background: "var(--accentBg)" }}
    >
      <IconPulseLogo size={size * 0.56} />
    </span>
  );
}

export function Sidebar() {
  const page = useUi((s) => s.page);
  const setPage = useUi((s) => s.setPage);
  return (
    <nav
      aria-label="主导航"
      className="flex w-[260px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-line bg-[var(--side)] px-3 pt-4 pb-4"
    >
      <div className="flex items-center gap-2.5 px-2 py-0.5">
        <Logo />
        <span className="flex flex-col leading-tight">
          <span className="font-display text-base font-bold tracking-[-0.01em]">用量监控</span>
          <span className="text-[11px] text-fg3">本机 Agent 的 token 与费用</span>
        </span>
      </div>
      <div className="flex flex-col gap-0.5">
        {NAV.map((n) => (
          <button
            key={n.page}
            type="button"
            className="tp-nav"
            aria-current={page === n.page ? "page" : undefined}
            onClick={() => setPage(n.page)}
          >
            {n.icon}
            {n.label}
            <span className="ml-auto text-[11px] text-fg3">{n.key}</span>
          </button>
        ))}
      </div>
      <div className="mt-auto flex flex-col gap-2.5">
        <QuotaMini />
        <CollectorCard />
        <div className="flex items-start gap-2 px-2.5 text-[11px] leading-normal text-fg3">
          <IconLock className="mt-0.5 shrink-0" />
          <span>只读取用量字段，不读对话内容；数据只存在本机</span>
        </div>
      </div>
    </nav>
  );
}

/** 侧栏底部：Claude 5 小时额度，点击进入额度页 */
function QuotaMini() {
  const now = useNow(30_000);
  const { data: q } = useQuota();
  const { data: s } = useSettings();
  const { data: official } = useOfficialQuotas();
  const setPage = useUi((st) => st.setPage);
  if (!hasQuota(q)) return null;
  const sum = quotaSummary(q, now, s?.quotaLeadMin);
  const week = claudeWeekly(official, now);
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border border-line bg-bg p-3.5 text-left text-xs hover:border-line2"
      onClick={() => setPage("quota")}
      title="查看额度与提醒"
    >
      <span className="flex w-full items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 font-medium text-fg">
          <IconGauge size={14} style={{ color: TONE_COLOR[sum.tone] }} />
          Claude 5 小时
        </span>
        <span className="num font-semibold text-fg">{sum.short}</span>
      </span>
      {sum.pct != null && (
        <span className="bar-track w-full" style={{ height: 4 }}>
          <span className="bar-fill" style={{ width: `${Math.min(1, sum.pct) * 100}%`, background: TONE_COLOR[sum.tone] }} />
        </span>
      )}
      <span className="line-clamp-2 text-[11px] text-fg3">{sum.detail}</span>
      {week ? (
        <span className="flex w-full items-center justify-between gap-2 text-[11px] text-fg3" data-week>
          <span>{week.label}</span>
          <span>{week.detail}</span>
        </span>
      ) : (
        <span className="text-[11px] text-fg3" title={CLAUDE_WEEKLY_HINT} data-week-pending>
          {CLAUDE_WEEKLY_PENDING}
        </span>
      )}
    </button>
  );
}

/** 侧栏底部：采集状态 */
function CollectorCard() {
  const beat = useUi((s) => s.beat);
  const { data: st } = useStatus();
  if (!st) return null;
  let head: ReactNode;
  let body: ReactNode = null;
  if (st.phase === "error") {
    head = (
      <>
        <IconWarn style={{ color: "var(--serious)" }} />
        采集已停止
      </>
    );
    body = <span className="line-clamp-3 break-all">{st.error}</span>;
  } else if (st.phase === "importing" || st.phase === "starting") {
    const p = st.progress;
    const pct = p && p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : 0;
    head = (
      <>
        <span className="inline-block size-2 rounded-full" style={{ background: "var(--accent)" }} />
        正在导入{p ? ` ${fmtPct(pct, 0)}` : "…"}
      </>
    );
    body = (
      <span className="bar-track mt-1" style={{ height: 4 }}>
        <span className="bar-fill" style={{ width: `${pct * 100}%`, background: "var(--accent)" }} />
      </span>
    );
  } else if (st.paused) {
    head = (
      <>
        <IconPause size={12} style={{ color: "var(--text3)" }} />
        采集已暂停
      </>
    );
    body = "新请求暂不入库，继续后会补上";
  } else {
    head = (
      <>
        <span key={beat} className="live-dot inline-block size-2 rounded-full" style={{ background: "var(--good)" }} />
        实时监听中
      </>
    );
    body = st.roots.length > 0 ? `${st.roots.length} 个日志目录` : "没有找到日志目录";
  }
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-line bg-bg p-3.5 text-xs" title={st.roots.join("\n")}>
      <span className="flex items-center gap-2 font-medium text-fg">{head}</span>
      {body && <span className="text-[11px] text-fg3">{body}</span>}
      {st.readErrors > 0 && st.phase === "ready" && (
        <span className="text-[11px] text-fg3">{st.readErrors} 个文件读取失败，其余正常</span>
      )}
      <span className="mt-1 flex items-start gap-1.5 border-t border-line pt-2 text-[11px] text-fg3" title={st.dbPath}>
        <IconDatabase size={12} style={{ flex: "none", marginTop: 2 }} />
        {/* 有手动价格时一行放不下：在「·」处换行，不把"手动价格"拆开 */}
        <span className="min-w-0">
          <span className="whitespace-nowrap">价格表 {st.pricingVersion}</span>{" "}
          <span className="whitespace-nowrap">· v{st.version}</span>
        </span>
      </span>
    </div>
  );
}
