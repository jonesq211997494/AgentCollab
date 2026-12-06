// 账号（一个 CLI 登录几个账号，额度用完时换着用）：界面和后台都用的小工具
import type { CarryStats, NativeAgentId } from './types';

/** 「默认账号」的编号：CLI 平常用的配置目录，不改环境变量 */
export const DEFAULT_ACCOUNT = 'default';

/** 默认账号用的目录（界面上提示用；你在环境变量里改过的话以那个为准） */
export const DEFAULT_ACCOUNT_DIR: Record<NativeAgentId, string> = {
  claude: '~/.claude',
  codex: '~/.codex',
  gemini: '~/.gemini',
};

/** 恢复时间：今天的只写钟点，明天的写「明天」，再往后写日期 */
export function formatClock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === new Date(now).toDateString()) return hm;
  if (d.toDateString() === new Date(now + 86_400_000).toDateString()) return `明天 ${hm}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
}

/** 字数：一万以下照写，以上写「1.2 万」（换账号时说精简前后多大） */
export function formatChars(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 10_000) return String(v);
  const w = v / 10_000;
  return `${w >= 100 ? Math.round(w) : w.toFixed(1).replace(/\.0$/, '')} 万`;
}

/** 「3002 字」「9.6 万字」 */
export function charsText(n: number): string {
  const f = formatChars(n);
  return f.endsWith('万') ? `${f}字` : `${f} 字`;
}

/** 精简掉了百分之几（四舍五入；没省就是 0） */
export function savedPercent(before: number, after: number): number {
  return before > 0 && after < before ? Math.round(((before - after) / before) * 100) : 0;
}

/** 换账号接着会话时精简掉了什么：「较早的 23 条工具输出没带过去（会话约 9.6 万字 → 2.1 万字，省了 78%），需要时会重新读取」 */
export function carryText(s: CarryStats): string {
  const pct = savedPercent(s.before, s.after);
  return `较早的 ${s.masked} 条工具输出没带过去（会话约 ${charsText(s.before)} → ${charsText(s.after)}${pct ? `，省了 ${pct}%` : ''}），需要时会重新读取`;
}
