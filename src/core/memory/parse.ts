// 解析监工总结教训的回复：{"lessons": [...], "repeated": ["L3"]}，字段名尽量宽容地认。
import type { LessonSeverity } from '../../shared/types';
import type { ReflectedLesson } from './store';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

function strList(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、\s]+/) : [];
  return raw.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
}

function severity(v: unknown): LessonSeverity {
  const s = str(v, 20).toLowerCase();
  if (['high', 'critical', 'severe', 'major'].includes(s)) return 'high';
  if (['low', 'minor', 'small', 'trivial'].includes(s)) return 'low';
  return 'medium';
}

export interface ParsedReflection {
  lessons: ReflectedLesson[];
  /** 以前记过、这次又犯了的编号 */
  repeated: string[];
}

/** 格式不对返回 null（会请它补发一次）；两项都是空的也算对（这次没什么值得记的） */
export function parseReflection(v: unknown): ParsedReflection | null {
  if (!isObj(v)) return null;
  const raw = pick(v, 'lessons', 'new_lessons', 'newLessons', 'items');
  const rep = pick(v, 'repeated', 'repeats', 'seen_again', 'existing');
  if (raw === undefined && rep === undefined && !('lessons' in v) && !('repeated' in v)) return null;
  const lessons: ReflectedLesson[] = (Array.isArray(raw) ? raw : [])
    .filter(isObj)
    .map((x) => {
      const mistake = str(pick(x, 'mistake', 'what_happened', 'whatHappened', 'problem', 'error'), 1200);
      const lesson = str(pick(x, 'lesson', 'rule', 'do_instead', 'doInstead', 'avoid', 'advice', 'fix'), 1200);
      const title = str(pick(x, 'title', 'name', 'summary'), 200) || (mistake || lesson).slice(0, 60);
      return {
        title,
        mistake,
        lesson,
        scope: /project/i.test(str(pick(x, 'scope'), 40)) ? ('project' as const) : ('global' as const),
        tags: strList(pick(x, 'tags', 'keywords')).slice(0, 8),
        agents: strList(pick(x, 'agents', 'agent')).map((a) => a.toLowerCase()),
        severity: severity(pick(x, 'severity', 'level', 'importance')),
      };
    })
    .filter((x) => x.title && x.lesson);
  const repeated = [...new Set(strList(rep).map((s) => /L\d+/i.exec(s)?.[0]?.toUpperCase()).filter((s): s is string => Boolean(s)))];
  return { lessons, repeated };
}
