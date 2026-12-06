import type { Metric, TokenDto } from "./types";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** token 数的短格式：950、12.3K、4.6M、2.04B */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "-";
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${trim(n / 1e3, 1)}K`;
  if (a < 1e9) return `${trim(n / 1e6, 1)}M`;
  return `${trim(n / 1e9, 2)}B`;
}

function trim(x: number, digits: number): string {
  return x.toFixed(digits).replace(/\.0+$/, "");
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

// ── 金额 ──
// 后端的金额一律是美元。显示货币是设置项：选人民币时按设置里的汇率换算，只在格式化时换算一次。

export type Currency = "USD" | "CNY";
let money: { currency: Currency; rate: number } = { currency: "USD", rate: 1 };

/** 切换显示货币。调用方负责让界面重新渲染（App 以货币为 key 重新挂载页面） */
export function setCurrency(currency: Currency, cnyRate: number) {
  money = currency === "CNY" && cnyRate > 0 ? { currency, rate: cnyRate } : { currency: "USD", rate: 1 };
}

export function currencySymbol(): string {
  return money.currency === "CNY" ? "¥" : "$";
}

/** 美元换算成显示货币的数值（输入框里显示用） */
export function toDisplayMoney(usd: number): number {
  return usd * money.rate;
}

/** 显示货币的数值换回美元（输入框保存用） */
export function fromDisplayMoney(x: number): number {
  return x / money.rate;
}

/**
 * 金额（参数是美元，按显示货币输出）。`precise` 用于单次请求：不到 1 时保留 4 位小数。
 * 名字沿用 fmtUsd：调用处很多，换算是透明的。
 */
export function fmtUsd(x: number | null | undefined, precise = false): string {
  if (x == null || !Number.isFinite(x)) return "—";
  const s = currencySymbol();
  if (x === 0) return `${s}0`;
  const v = x * money.rate;
  const a = Math.abs(v);
  if (precise && a < 1) return `${s}${v.toFixed(4)}`;
  if (a < 0.01) return `<${s}0.01`;
  if (a >= 1000) return `${s}${Math.round(v).toLocaleString("en-US")}`;
  return `${s}${v.toFixed(2)}`;
}

/** 金额坐标轴的刻度：按显示货币取整，返回美元 */
export function niceMoneyScale(maxUsd: number, ticks = 4): { top: number; step: number } {
  const { top, step } = niceScale(maxUsd * money.rate, ticks);
  return { top: top / money.rate, step: step / money.rate };
}

/** 按口径取刻度：费用按显示货币取整 */
export function niceMetricScale(max: number, metric: Metric, ticks = 4): { top: number; step: number } {
  return metric === "cost" ? niceMoneyScale(max, ticks) : niceScale(max, ticks);
}

export function fmtPct(x: number, digits?: number): string {
  if (!Number.isFinite(x)) return "—";
  const p = x * 100;
  const d = digits ?? (Math.abs(p) < 10 && p !== 0 ? 1 : 0);
  return `${p.toFixed(d)}%`;
}

export function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 14:32:05 */
export function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 14:32 */
export function fmtHm(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 11月30日 周日 */
export function fmtDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
}

/** 今天 14:32 / 昨天 09:10 / 11月28日 16:05 / 2025年3月2日 */
export function fmtWhen(ms: number, now: number): string {
  const d = new Date(ms);
  const today = startOfDay(now);
  if (ms >= today) return `今天 ${fmtHm(ms)}`;
  if (ms >= today - DAY) return `昨天 ${fmtHm(ms)}`;
  if (d.getFullYear() === new Date(now).getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${fmtHm(ms)}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 以后的时刻（重置时间之类）：今天 16:07 / 明天 09:00 / 12月8日 周二 16:07 / 2027年1月3日 16:07 */
export function fmtUpcoming(ms: number, now: number): string {
  const d = new Date(ms);
  const today = startOfDay(now);
  if (ms < today + DAY) return `今天 ${fmtHm(ms)}`;
  if (ms < today + 2 * DAY) return `明天 ${fmtHm(ms)}`;
  if (d.getFullYear() === new Date(now).getFullYear()) return `${fmtDate(ms)} ${fmtHm(ms)}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${fmtHm(ms)}`;
}

export function startOfDay(ms: number, daysAgo = 0): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
}

/** 45 秒 / 12 分钟 / 1 小时 12 分 / 3 天 2 小时 */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
  const days = Math.floor(h / 24);
  return h % 24 ? `${days} 天 ${h % 24} 小时` : `${days} 天`;
}

/** 刚刚 / 32 秒前 / 5 分钟前 / 2 小时前 / 3 天前 */
export function fmtAgo(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  if (d < 10_000) return "刚刚";
  if (d < MIN) return `${Math.floor(d / 1000)} 秒前`;
  if (d < HOUR) return `${Math.floor(d / MIN)} 分钟前`;
  if (d < DAY) return `${Math.floor(d / HOUR)} 小时前`;
  return `${Math.floor(d / DAY)} 天前`;
}

/** 工作目录的最后一段，作为项目名 */
export function projectName(path: string | null | undefined): string {
  if (!path) return "未知项目";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** claude-opus-4-5-20251101 → Opus 4.5；claude-sonnet-4-6[1m] → Sonnet 4.6 · 1M */
export function modelLabel(model: string | null | undefined): string {
  if (!model) return "—";
  let m = model.trim();
  let suffix = "";
  if (/\[1m\]$/i.test(m)) {
    suffix = " · 1M";
    m = m.replace(/\[1m\]$/i, "");
  }
  // 新命名 claude-<系列>-<主>-<次>[-日期]，旧命名 claude-<主>[-<次>]-<系列>[-日期]；云厂商前缀和 -v1:0 后缀去掉
  const cm =
    /^(?:(?:us|eu|apac|global)\.)?(?:anthropic\.)?claude-(?:(\d)(?:-(\d))?-)?([a-z]+)(?:-(\d{1,2}))?(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/i.exec(
      m,
    );
  if (cm) {
    const [, oldMaj, oldMin, family, maj, min] = cm;
    const name = family!.charAt(0).toUpperCase() + family!.slice(1);
    if (oldMaj) return `Claude ${oldMaj}${oldMin ? `.${oldMin}` : ""} ${name}${suffix}`;
    if (maj) return `${name} ${maj}${min ? `.${min}` : ""}${suffix}`;
    return `${name}${suffix}`;
  }
  return m + suffix;
}

export function shortId(id: string): string {
  return id.replace(/-/g, "").slice(0, 8);
}

/** 按口径取值 */
export function metricValue(t: TokenDto, cost: number, metric: Metric): number {
  if (metric === "cost") return cost;
  if (metric === "noCache") return t.total - t.cacheRead;
  return t.total;
}

export function fmtMetric(v: number, metric: Metric): string {
  return metric === "cost" ? fmtUsd(v) : fmtTokens(v);
}

export const METRIC_LABEL: Record<Metric, string> = {
  tokens: "Token（含缓存）",
  noCache: "不含缓存读取",
  cost: "折算费用",
};

/** 缓存命中率：输入总量里有多少来自缓存读取 */
export function cacheHitRate(t: TokenDto): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  return prompt > 0 ? t.cacheRead / prompt : null;
}

/** 相对昨天同时段的变化 */
export function delta(now: number, before: number): { text: string; up: boolean } | null {
  if (!(before > 0)) return null;
  const d = (now - before) / before;
  if (Math.abs(d) < 0.005) return { text: "持平", up: false };
  return { text: `${d > 0 ? "↑" : "↓"} ${fmtPct(Math.abs(d), 0)}`, up: d > 0 };
}

/** 坐标轴的"好看"刻度：返回不小于 max 的上限和步长 */
export function niceScale(max: number, ticks = 4): { top: number; step: number } {
  if (!(max > 0)) return { top: ticks, step: 1 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = nice * mag;
  return { top: step * Math.ceil(max / step - 1e-9), step };
}
