// agent 自己报告的额度读数（官方的已用比例），转给「用量」显示。
//
// Claude Code 的会话日志里没有 5 小时 / 每周额度的已用比例（只有被拒那一刻的记录），
// 但 AgentCollab 用 `claude -p --output-format stream-json` 运行它时，它会输出 rate_limit_event：
//   { type: 'rate_limit_event', rate_limit_info: { status, rateLimitType?, utilization?, resetsAt?,
//     unifiedWindows?: { five_hour?: { utilization, resetsAt }, seven_day?: { utilization, resetsAt }, … } } }
// utilization 是 0–1，resetsAt 是 Unix 秒（看过 2.1.322 的代码）。这是 CLI 自己打印的，不碰任何登录凭据。
// 只有 AgentCollab 运行 Claude Code 时才有新读数；在别处用 Claude 不会更新这里。

export type QuotaLimit = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet';

export interface AgentQuotaReading {
  /** 「用量」里的 agent id */
  agent: 'claude-code';
  limit: QuotaLimit;
  /** 已用百分比 0–100 */
  usedPct: number;
  /** 重置时间（Unix 毫秒） */
  resetsAt?: number;
  windowMin: number;
  /** 读数的时间（Unix 毫秒） */
  ts: number;
}

const WINDOW_MIN: Record<QuotaLimit, number> = {
  five_hour: 300,
  seven_day: 7 * 24 * 60,
  seven_day_opus: 7 * 24 * 60,
  seven_day_sonnet: 7 * 24 * 60,
};

function isLimit(k: string): k is QuotaLimit {
  return Object.hasOwn(WINDOW_MIN, k);
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function reading(limit: QuotaLimit, utilization: unknown, resetsAt: unknown, ts: number): AgentQuotaReading | undefined {
  if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return undefined;
  const usedPct = Math.min(100, Math.max(0, utilization * 100));
  const r: AgentQuotaReading = { agent: 'claude-code', limit, usedPct, windowMin: WINDOW_MIN[limit], ts };
  if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0) {
    // 秒；万一给的是毫秒也认
    r.resetsAt = resetsAt < 1e12 ? Math.round(resetsAt * 1000) : Math.round(resetsAt);
  }
  return r;
}

/** 从 Claude Code 的 rate_limit_info 里取出各个窗口的已用比例；没有就是空数组 */
export function claudeQuotaReadings(info: unknown, ts: number = Date.now()): AgentQuotaReading[] {
  const i = obj(info);
  if (!i) return [];
  const out = new Map<QuotaLimit, AgentQuotaReading>();
  const windows = obj(i.unifiedWindows);
  if (windows) {
    for (const [k, v] of Object.entries(windows)) {
      const w = obj(v);
      if (!w || !isLimit(k)) continue;
      const r = reading(k, w.utilization, w.resetsAt, ts);
      if (r) out.set(k, r);
    }
  }
  // 老一些的版本只带着当前那一种额度
  if (typeof i.rateLimitType === 'string' && isLimit(i.rateLimitType) && !out.has(i.rateLimitType)) {
    const r = reading(i.rateLimitType, i.utilization, i.resetsAt, ts);
    if (r) out.set(i.rateLimitType, r);
  }
  return [...out.values()];
}

type Sink = (readings: AgentQuotaReading[]) => void;
let sink: Sink | undefined;

/** 桌面版主进程设置：读数交给「用量」的后台进程。返回取消设置的函数 */
export function setAgentQuotaSink(fn: Sink): () => void {
  sink = fn;
  return () => {
    if (sink === fn) sink = undefined;
  };
}

/** 解析器调用：有读数就交出去（没人接就算了，出错也不影响运行） */
export function reportAgentQuota(readings: AgentQuotaReading[]): void {
  if (!readings.length || !sink) return;
  try {
    sink(readings);
  } catch {
    // 只是显示用，不影响 agent 运行
  }
}
