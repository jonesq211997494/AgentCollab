// 认出「账号的额度用完了」：CLI 的报错里有这些话时，换个账号（或者等额度恢复）就能接着做。
// 原话取自本机装的版本（Claude Code 2.1.322、Codex CLI 0.172.0、Gemini CLI 0.71.1）里的提示文字；
// 服务器忙、请求太快这类「过一会儿重试就好」的错误不算（换账号没用）。
import type { AgentId, UsageLimit } from '../../shared/types';

/** Claude Code 自己用来认额度提示的开头（它的 stream-json 结果里就是这句话） */
const CLAUDE_PREFIXES = [
  "you've hit your",
  "you've reached your",
  "you're out of usage credits",
  "you're out of extra usage",
  'your org is out of usage',
  'claude ai usage limit reached',
  'usage limit reached',
];

/** 明确说了不是额度的问题（比如「服务器在限流（不是你的额度）」） */
const NOT_LIMIT = /not your usage limit|temporarily limiting requests|overloaded|capacity exceeded|exhausted your capacity|MODEL_CAPACITY/i;

const CODEX = [
  /you'?ve (?:hit|reached) your usage limit/i,
  /\busage limit reached\b/i,
  /\busage_limit_(?:reached|exceeded)\b/i,
  /\bworkspace_(?:owner|member)_usage_limit_reached\b/i,
  /\bout of credits\b/i,
];

const GEMINI = [/exhausted your (?:daily )?quota/i, /quota will reset after/i, /\bQUOTA_EXHAUSTED\b/, /\bTerminalQuotaError\b/, /quota exceeded for quota metric[^\n]*per ?day/i];

function claudeText(t: string): boolean {
  const s = t.trim().toLowerCase();
  return CLAUDE_PREFIXES.some((p) => s.startsWith(p)) || /\b(?:5-hour|weekly|opus|sonnet|session) limit reached\b/i.test(t);
}

/** 这段话是不是在说额度用完了 */
export function isLimitText(agent: AgentId, text: string | undefined): boolean {
  if (!text || NOT_LIMIT.test(text)) return false;
  if (agent === 'claude') return claudeText(text) || (/usage limit/i.test(text.slice(0, 200)) && /reset/i.test(text));
  if (agent === 'codex') return CODEX.some((r) => r.test(text));
  if (agent === 'gemini') return GEMINI.some((r) => r.test(text));
  return false;
}

/** 从失败的输出里认出额度用完了（看错误信息、回复、错误输出的末尾），附带看得出来的恢复时间 */
export function detectUsageLimit(agent: AgentId, texts: (string | undefined)[], now = Date.now()): UsageLimit | undefined {
  for (const t of texts) {
    if (!t || !isLimitText(agent, t)) continue;
    const line = firstLimitLine(agent, t);
    const resetsAt = parseResetTime(t, now);
    return { text: line, ...(resetsAt ? { resetsAt } : {}) };
  }
  return undefined;
}

function firstLimitLine(agent: AgentId, text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => isLimitText(agent, l)) ?? lines[0] ?? text;
  return hit.length > 300 ? `${hit.slice(0, 297)}…` : hit;
}

/**
 * 看得出来的恢复时间（毫秒时间戳）：
 * - 旧版 Claude Code：「Claude AI usage limit reached|1717000000」
 * - Gemini CLI：「quota will reset after 2h30m」
 * - Codex CLI：「try again in 2 hours 5 minutes」「try again at 3:05 PM」
 * - Claude Code：「resets 3pm」「resets 3:30pm (Asia/Shanghai)」（按本机时区算下一个这个钟点）
 */
export function parseResetTime(text: string, now = Date.now()): number | undefined {
  const pipe = /usage limit reached\|(\d{9,13})/i.exec(text);
  if (pipe) return toMs(Number(pipe[1]));
  const after = /reset(?:s)? (?:after|in)\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
  if (after?.[1]) {
    const ms = durationMs(after[1]);
    if (ms) return now + ms;
  }
  const tryIn = /try again in\s+([^.\n]+)/i.exec(text);
  if (tryIn?.[1]) {
    const ms = wordsDurationMs(tryIn[1]);
    if (ms) return now + ms;
  }
  const at = /(?:try again at|resets(?: at)?)\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(text);
  if (at?.[1] && (at[2] || at[3])) {
    let h = Number(at[1]);
    const m = Number(at[2] ?? 0);
    const ap = at[3]?.toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h > 23 || m > 59) return undefined;
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return undefined;
}

/** 秒或毫秒的时间戳都认 */
export function toMs(t: number): number | undefined {
  if (!Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e12 ? Math.round(t * 1000) : Math.round(t);
}

function durationMs(s: string): number {
  let ms = 0;
  for (const m of s.matchAll(/(\d+)\s*([dhms])/gi)) {
    const n = Number(m[1]);
    const u = m[2]!.toLowerCase();
    ms += n * (u === 'd' ? 86_400_000 : u === 'h' ? 3_600_000 : u === 'm' ? 60_000 : 1000);
  }
  return ms;
}

function wordsDurationMs(s: string): number {
  let ms = 0;
  for (const m of s.matchAll(/(\d+)\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/gi)) {
    const n = Number(m[1]);
    const u = m[2]!.toLowerCase();
    ms += n * (u.startsWith('d') ? 86_400_000 : u.startsWith('h') ? 3_600_000 : u.startsWith('m') ? 60_000 : 1000);
  }
  return ms;
}
