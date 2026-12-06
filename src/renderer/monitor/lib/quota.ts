// 额度状态的一句话摘要：总览的额度条、侧栏的小卡片、额度页共用，保证三处说法一致。

import { fmtDuration, fmtHm, fmtPct, fmtUpcoming, fmtUsd } from "./format";
import type { OfficialQuota, QuotaStatus } from "./types";

export type Tone = "idle" | "ok" | "warn" | "crit";

export const TONE_COLOR: Record<Tone, string> = {
  idle: "var(--text3)",
  ok: "var(--accent)",
  warn: "var(--warn)",
  crit: "var(--crit)",
};

export interface QuotaSummary {
  tone: Tone;
  /** 进度条比例（0–1）；不知道上限时为空 */
  pct: number | null;
  /** 主要的一句：已用 62% / 已触顶 / 空闲 */
  label: string;
  /** 补充：预计几点用完、几点重置 */
  detail: string;
  /** 托盘、侧栏这种窄地方用的短标题 */
  short: string;
}

/** 有没有可显示的内容：从来没用过 Claude Code、也没设上限时不显示额度 */
export function hasQuota(q: QuotaStatus | undefined): q is QuotaStatus {
  return q != null && (q.window != null || q.history.length > 0 || q.capSource === "manual");
}

export function quotaSummary(q: QuotaStatus, now: number, leadMin = 30): QuotaSummary {
  const w = q.window;
  if (q.state === "limited" && w) {
    return {
      tone: "crit",
      pct: 1,
      label: "已触顶",
      detail: `${fmtHm(w.end)} 重置 · 还有 ${fmtDuration(w.end - now)}`,
      short: "已满",
    };
  }
  if (q.state === "active" && w) {
    const reset = `${fmtHm(w.end)} 重置`;
    if (q.cap == null || q.usedPct == null) {
      return {
        tone: "ok",
        pct: null,
        label: `已用 ${fmtUsd(w.used)}`,
        detail: `${reset} · 还没有触顶记录，无法估计上限`,
        short: fmtUsd(w.used),
      };
    }
    const pct = q.usedPct;
    if (q.overCap) {
      return {
        tone: "warn",
        pct: 1,
        label: `已用 ${fmtPct(pct, 0)}`,
        detail: `超过估计上限，随时可能触顶 · ${reset}`,
        short: ">100%",
      };
    }
    const soon =
      (q.alertCap != null && w.used >= q.alertCap) || (q.etaAlert != null && q.etaAlert - now <= leadMin * 60_000);
    return {
      tone: soon ? "warn" : "ok",
      pct,
      label: `已用 ${fmtPct(pct, 0)}`,
      detail:
        q.eta != null
          ? `预计 ${fmtHm(q.eta)} 用完 · ${reset}`
          : q.rate > 0
            ? `按当前速率重置前用不完 · ${reset}`
            : `近 20 分钟没有请求 · ${reset}`,
      short: fmtPct(pct, 0),
    };
  }
  if (q.history.length === 0) {
    return { tone: "idle", pct: null, label: "暂无记录", detail: "还没有 Claude Code 的请求", short: "—" };
  }
  return { tone: "idle", pct: 0, label: "空闲", detail: "下一次请求开始新的 5 小时窗口", short: "0%" };
}

/** 官方已用比例的颜色：和「额度与提醒」页的官方额度一致 */
export function officialTone(pct: number): Tone {
  return pct >= 0.9 ? "crit" : pct >= 0.7 ? "warn" : "ok";
}

export interface WeeklySummary {
  pct: number;
  tone: Tone;
  /** 每周 34% */
  label: string;
  /** 12月9日 10:00 重置 */
  detail: string;
}

/**
 * Claude Code 每周额度的已用比例。它的日志里没有这个数，是 AgentCollab 运行 Claude Code 时
 * CLI 自己报告、转进来的；还没有读数，或者记录的窗口已经重置了，返回空。
 */
export function claudeWeekly(list: OfficialQuota[] | undefined, now: number): WeeklySummary | null {
  const q = list?.find((o) => o.agent === "claude-code" && o.limit === "seven_day");
  if (!q || (q.resetsAt != null && q.resetsAt <= now)) return null;
  return {
    pct: q.usedPct,
    tone: officialTone(q.usedPct),
    label: `每周 ${fmtPct(q.usedPct, 0)}`,
    detail: q.resetsAt != null ? `${fmtUpcoming(q.resetsAt, now)} 重置` : "",
  };
}

/** 还没有每周额度读数时的说明（总览、侧栏、额度页共用） */
export const CLAUDE_WEEKLY_PENDING = "每周：还没有读数";
export const CLAUDE_WEEKLY_HINT =
  "Claude Code 的日志里没有每周额度。要先在「Agent 管理」里登录 Claude Code，再在 AgentCollab 里让 Claude 做一次事，它报告了已用比例，这里才会显示（5 小时额度也会显示官方的比例）。";
