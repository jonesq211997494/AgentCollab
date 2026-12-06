// 解析员工总结经验的回复、负责人选协同方式的回复。字段名尽量宽容地认，格式不对返回 null（会请它补发一次）。
import { checkRoles } from '../../shared/groups';
import { MODES, MODE_MAP } from '../../shared/modes';
import { STAFF_LIMITS } from '../../shared/staff';
import type { PermissionLevel, TaskStyle } from '../../shared/types';
import type { Learned, LearnedNote } from './store';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

function list(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(/[,，、;；\n]+/);
  return [];
}

/** 总结经验：{"skills": [...], "notes": [{text, skill, scope}], "used": ["K2"]}；三项都空也算对（这次没学到什么） */
export function parseGrowth(v: unknown): Learned | null {
  if (!isObj(v)) return null;
  const rawSkills = pick(v, 'skills', 'skill', 'practiced', 'exercised');
  const rawNotes = pick(v, 'notes', 'lessons', 'knowledge', 'learned', 'learnings');
  const rawUsed = pick(v, 'used', 'helped', 'useful');
  if (rawSkills === undefined && rawNotes === undefined && rawUsed === undefined && !('skills' in v) && !('notes' in v)) return null;
  const skills: string[] = [];
  for (const s of list(rawSkills)) {
    const name = typeof s === 'string' ? str(s, STAFF_LIMITS.skill) : isObj(s) ? str(pick(s, 'name', 'skill'), STAFF_LIMITS.skill) : '';
    if (name && !skills.some((x) => x.toLowerCase() === name.toLowerCase())) skills.push(name);
  }
  const notes: LearnedNote[] = [];
  for (const n of list(rawNotes)) {
    let text = '';
    let skill = '';
    let scope: LearnedNote['scope'] = 'global';
    if (typeof n === 'string') text = str(n, STAFF_LIMITS.note);
    else if (isObj(n)) {
      text = str(pick(n, 'text', 'note', 'lesson', 'content'), STAFF_LIMITS.note);
      skill = str(pick(n, 'skill', 'area', 'topic'), STAFF_LIMITS.skill);
      scope = str(n.scope, 20).toLowerCase() === 'project' ? 'project' : 'global';
    }
    if (text) notes.push({ text, ...(skill ? { skill } : {}), scope });
  }
  const used = list(rawUsed)
    .map((x) => (typeof x === 'string' ? x.trim().toUpperCase() : typeof x === 'number' ? `K${x}` : ''))
    .filter((x) => /^K\d+$/.test(x));
  return { skills: skills.slice(0, STAFF_LIMITS.learnSkills), notes: notes.slice(0, STAFF_LIMITS.learnNotes), used: [...new Set(used)] };
}

/** 负责人的选择：用哪种方式、谁担任什么角色（成员编号 → 角色）、给你看的理由 */
export interface ParsedChoice {
  style: TaskStyle;
  roles?: Record<string, string>;
  /** 给了角色但不对（人数、权限）：说明，由程序按专长重新分 */
  rolesProblem?: string;
  reason: string;
}

/** 方式的写法：auto、模式编号、中文名都认 */
export function resolveStyle(v: unknown): TaskStyle | undefined {
  const s = str(v, 40).toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return undefined;
  if (['auto', 'selforganized', 'selforganised', 'free', '自主协同', '自主'].includes(s)) return 'auto';
  const m = MODES.find((x) => x.id === s || x.name.replace(/\s+/g, '').toLowerCase() === s);
  return m?.id;
}

/**
 * 解析选协同方式的回复；style 不在这次能用的里面就返回 null（会请它补发一次）。
 * members：成员（编号 → 权限）和认成员的办法（M2、称呼）。
 */
export function parseChoice(
  v: unknown,
  o: { feasible: TaskStyle[]; members: { id: string; permission: PermissionLevel }[]; resolveMember: (ref: string) => string | undefined },
): ParsedChoice | null {
  if (!isObj(v)) return null;
  const style = resolveStyle(pick(v, 'style', 'mode', 'collaboration', 'choice'));
  if (!style || !o.feasible.includes(style)) return null;
  const reason = str(pick(v, 'reason', 'why', 'explanation'), 300);
  if (style === 'auto') return { style, reason };
  const mode = MODE_MAP[style];
  const raw = pick(v, 'roles', 'assignments', 'team');
  const roles: Record<string, string> = {};
  let problem: string | undefined;
  const put = (who: unknown, role: unknown) => {
    const id = typeof who === 'string' ? o.resolveMember(who) : typeof who === 'number' ? o.resolveMember(`M${who}`) : undefined;
    const r = str(role, 40).toLowerCase();
    const def = mode.roles.find((x) => x.key.toLowerCase() === r || x.label.toLowerCase() === r);
    if (!id) problem ??= `unknown member ${String(who)}`;
    else if (!def) problem ??= `unknown role ${String(role)}`;
    else if (roles[id]) problem ??= `${String(who)} got two roles`;
    else roles[id] = def.key;
  };
  if (isObj(raw)) for (const [who, role] of Object.entries(raw)) put(who, role);
  else if (Array.isArray(raw)) for (const x of raw) if (isObj(x)) put(pick(x, 'member', 'id', 'who'), pick(x, 'role', 'as'));
  if (raw === undefined) return { style, reason, rolesProblem: 'no roles given' };
  problem ??= checkRoles(mode, roles, o.members);
  return problem ? { style, reason, rolesProblem: problem } : { style, reason, roles };
}
