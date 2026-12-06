// 员工：后端和界面共用的常量和小工具（技能等级、主攻方向、成长设置、推荐人选）。
import { terms } from './text';
import type { Employee, EmployeeSkill, GrowthSettings } from './types';

export const STAFF_NAME = '员工';
/** 任务结束后员工总结经验的那次调用的标题；参与者编号是 grow- 加成员编号 */
export const GROWTH_TITLE = '总结经验';
export const GROWTH_PID_PREFIX = 'grow-';
/** 智能选择协同方式那次调用的参与者编号和标题 */
export const CHOOSER_PID = 'chooser';
export const CHOOSER_TITLE = '选择协同方式';

export const STAFF_LIMITS = { name: 24, title: 40, focus: 40, intro: 500, notes: 60, note: 300, skills: 24, skill: 24, learnNotes: 3, learnSkills: 4 };
export const KNOWHOW_PER_TASK = { default: 5, min: 1, max: 10 };

/** 技能等级：用这项技能做过几个任务 */
export const SKILL_LEVELS = [
  { key: 'novice', label: '入门', min: 0 },
  { key: 'skilled', label: '熟练', min: 3 },
  { key: 'proficient', label: '精通', min: 8 },
  { key: 'expert', label: '专家', min: 16 },
] as const;

export type SkillLevelKey = (typeof SKILL_LEVELS)[number]['key'];

export function skillLevel(xp: number): (typeof SKILL_LEVELS)[number] {
  let cur: (typeof SKILL_LEVELS)[number] = SKILL_LEVELS[0];
  for (const l of SKILL_LEVELS) if (xp >= l.min) cur = l;
  return cur;
}

/** 下一级：叫什么、还差几个任务；已经是专家时为空 */
export function nextLevel(xp: number): { label: string; need: number } | undefined {
  const n = SKILL_LEVELS.find((l) => l.min > xp);
  return n ? { label: n.label, need: n.min - xp } : undefined;
}

/** 练得最多的几项（经验值高的在前，一样时最近用过的在前） */
export function topSkills(skills: EmployeeSkill[], n = 3): EmployeeSkill[] {
  return [...skills].sort((a, b) => b.xp - a.xp || b.lastAt - a.lastAt).slice(0, n);
}

/** 主攻方向：自己填的；没填就是练到「熟练」以上的最强一项 */
export function focusOf(e: Pick<Employee, 'focus' | 'skills'>): { text: string; auto: boolean } | undefined {
  const own = e.focus?.trim();
  if (own) return { text: own, auto: false };
  const top = topSkills(e.skills, 1)[0];
  return top && top.xp >= SKILL_LEVELS[1].min ? { text: top.name, auto: true } : undefined;
}

/** 一句话介绍员工的本事（给项目负责人、规划师看）：岗位、主攻、技能和等级 */
export function staffLine(e: Pick<Employee, 'title' | 'focus' | 'skills' | 'intro'>): string {
  const parts: string[] = [];
  if (e.title?.trim()) parts.push(e.title.trim());
  const f = focusOf(e);
  if (f) parts.push(`focus: ${f.text}`);
  const top = topSkills(e.skills, 4);
  if (top.length) parts.push(`skills: ${top.map((s) => `${s.name} (${skillLevel(s.xp).key}, ${s.xp} task${s.xp === 1 ? '' : 's'})`).join(', ')}`);
  return parts.join(' · ');
}

export function defaultGrowthSettings(): GrowthSettings {
  return { learn: true, use: true, perTask: KNOWHOW_PER_TASK.default };
}

export function normalizeGrowthSettings(v: unknown): GrowthSettings {
  const d = defaultGrowthSettings();
  if (!v || typeof v !== 'object') return d;
  const o = v as Partial<GrowthSettings>;
  const n = Math.round(Number(o.perTask));
  return {
    learn: typeof o.learn === 'boolean' ? o.learn : d.learn,
    use: typeof o.use === 'boolean' ? o.use : d.use,
    perTask: Number.isFinite(n) ? Math.min(KNOWHOW_PER_TASK.max, Math.max(KNOWHOW_PER_TASK.min, n)) : d.perTask,
  };
}

/** 员工的名字不能用的（项目组里的这几个称呼另有其人；CEO 的称呼另外检查） */
export const RESERVED_STAFF_NAMES = ['汇报员', 'reporter', '规划师', 'planner', '监工', 'supervisor', '记录员', 'recorder', '你', 'user', 'CEO'];

/**
 * 按项目的需要推荐人选：项目说明、最近的任务和员工的岗位、主攻、介绍、技能、经验对得上的字眼越多越靠前；
 * 练得越多（技能等级高）、在这个项目里待过的也加分。reasons 是给你看的理由。
 */
export function rankStaff(
  staff: Employee[],
  need: string,
  o: { exclude?: Set<string>; inProject?: Set<string> } = {},
): { employee: Employee; score: number; reasons: string[] }[] {
  const q = terms(need);
  const out: { employee: Employee; score: number; reasons: string[] }[] = [];
  for (const e of staff) {
    if (o.exclude?.has(e.id)) continue;
    const reasons: string[] = [];
    let score = 0;
    const hit = (text: string) => {
      const t = terms(text);
      let n = 0;
      for (const w of t) if (q.has(w)) n++;
      return n;
    };
    for (const s of e.skills) {
      const n = hit(s.name);
      if (n) {
        score += n * (2 + Math.log2(1 + s.xp));
        if (reasons.length < 3) reasons.push(`${s.name}${skillLevel(s.xp).label}`);
      }
    }
    const f = focusOf(e);
    if (f && hit(f.text)) {
      score += 3;
      if (!reasons.some((r) => r.startsWith(f.text))) reasons.unshift(`主攻${f.text}`);
    }
    const profile = hit(`${e.title ?? ''} ${e.intro ?? ''}`);
    if (profile) {
      score += profile * 1.5;
      if (e.title && hit(e.title) && reasons.length < 3) reasons.push(e.title);
    }
    const notes = e.notes.reduce((n, k) => n + Math.min(2, hit(`${k.text} ${k.skill ?? ''}`)), 0);
    if (notes) score += Math.min(6, notes * 0.5);
    if (o.inProject?.has(e.id)) {
      score += 1.5;
      reasons.push('在这个项目里干过');
    }
    score += Math.min(2, e.tasks * 0.1);
    out.push({ employee: e, score, reasons: reasons.slice(0, 3) });
  }
  return out.sort((a, b) => b.score - a.score || b.employee.tasks - a.employee.tasks || a.employee.createdAt - b.employee.createdAt);
}
