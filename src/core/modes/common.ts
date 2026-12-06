// 各模式共用的解析器与格式化工具
import { asArray, asBool, asNumber, asObject, asString } from '../json';
import type { Participant, TurnResult } from '../engine/context';

export interface Issue {
  severity: string;
  description: string;
  file?: string;
}

export interface Verdict {
  approved: boolean;
  summary: string;
  issues: Issue[];
}

export function parseVerdict(v: unknown): Verdict | null {
  const o = asObject(v);
  if (!('approved' in o)) return null;
  return {
    approved: asBool(o.approved),
    summary: asString(o.summary),
    issues: asArray(o.issues)
      .map((x) => {
        const i = asObject(x);
        return {
          severity: asString(i.severity, 'medium').toLowerCase(),
          description: asString(i.description ?? i.issue ?? i.message ?? i.title),
          file: asString(i.file) || undefined,
        };
      })
      .filter((i) => i.description),
  };
}

export const SEVERITY_LABEL: Record<string, string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

export function severityCounts(issues: { severity: string }[]): string {
  const order = ['critical', 'high', 'medium', 'low'];
  return order
    .map((s) => [s, issues.filter((i) => i.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${SEVERITY_LABEL[s] ?? s}`)
    .join(' / ');
}

export function who(p: Participant): string {
  return p.activeAgent === p.agent ? p.name : `${p.name}（由 ${p.activeName} 接手）`;
}

/** 引用某次发言的结论文本；失败时给出说明 */
export function replyOf(t: TurnResult): string {
  if (t.ok) return t.text.trim() || '(no text reply)';
  return `(this step failed: ${t.error ?? 'unknown error'})`;
}

export function mdEscape(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export { asArray, asBool, asNumber, asObject, asString };
