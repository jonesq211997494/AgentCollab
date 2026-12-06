// 解析规划师和监工回复末尾的 JSON。agent 写的格式不总是规整：字段名有几种写法、编号可能重复或缺失，这里尽量宽容地认。
import type {
  CriterionCheck,
  CriterionStatus,
  OversightIssue,
  PlanStep,
  SpecCriterion,
  SuperviseVerdict,
  TaskComplexity,
  TaskSpec,
} from '../../shared/types';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown, max = 2000): string {
  if (typeof v === 'string') return v.trim().slice(0, max);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/** 取第一个有值的字段 */
function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

/** 字符串列表：也接受单个字符串、对象（取 text/description/title） */
function list(v: unknown, maxItems = 20, max = 600): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? [v] : [];
  return raw
    .map((x) => (isObj(x) ? str(pick(x, 'text', 'description', 'title', 'question', 'issue'), max) : str(x, max)))
    .filter(Boolean)
    .slice(0, maxItems);
}

export function parseComplexity(v: unknown): TaskComplexity | undefined {
  const s = str(v).toLowerCase();
  if (s === 'trivial' || s === 'simple' || s === 'standard' || s === 'complex') return s;
  if (['none', 'question', 'chat', 'answer'].includes(s)) return 'trivial';
  if (['easy', 'low', 'small'].includes(s)) return 'simple';
  if (['medium', 'moderate', 'normal', 'mid'].includes(s)) return 'standard';
  if (['hard', 'high', 'large', 'big', 'difficult'].includes(s)) return 'complex';
  return undefined;
}

export interface ParsedPlan {
  complexity: TaskComplexity;
  summary: string;
  spec?: TaskSpec;
  /** ownerRef 是规划师写的负责人（M2、称呼、角色），由调用方认成参与者 */
  steps: (Omit<PlanStep, 'owner' | 'ownerName'> & { ownerRef?: string })[];
  /** 规划师挑的、要提醒团队的错误记忆（L3…）；没写这一项时为空（按相关程度挑） */
  useLessons?: string[];
}

/** 规划师挑的错误记忆编号（L1、L2…）；没写这一项返回 undefined，写了空列表就是一条都不用 */
function lessonIds(v: Obj): string[] | undefined {
  const raw = pick(v, 'use_lessons', 'useLessons', 'relevant_lessons', 'lessons');
  if (raw === undefined) return undefined;
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，\s]+/) : [];
  const out: string[] = [];
  for (const x of arr) {
    const id = /L\d+/i.exec(isObj(x) ? str(pick(x, 'id', 'lesson'), 40) : str(x, 40))?.[0]?.toUpperCase();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 编号重新排成 A1、A2…（S1、S2…），返回原编号到新编号的对照（步骤里引用的编号据此换掉） */
function renumber(items: Obj[], prefix: string): Map<string, string> {
  const map = new Map<string, string>();
  // 先认它自己写的编号（以及编号里的数字），再按位置补上（第 1 条就是 1、A1）
  items.forEach((x, i) => {
    const old = str(x.id ?? x.key ?? x.name, 40).toUpperCase();
    const id = `${prefix}${i + 1}`;
    if (old && !map.has(old)) map.set(old, id);
    const num = /\d+$/.exec(old)?.[0];
    if (num && !map.has(num)) map.set(num, id);
  });
  items.forEach((_x, i) => {
    const id = `${prefix}${i + 1}`;
    if (!map.has(String(i + 1))) map.set(String(i + 1), id);
    if (!map.has(id)) map.set(id, id);
  });
  return map;
}

function refs(v: unknown, map: Map<string, string>): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，\s]+/) : typeof v === 'number' ? [v] : [];
  const out: string[] = [];
  for (const r of raw) {
    const k = str(r, 40).toUpperCase();
    const id = map.get(k) ?? map.get(/\d+$/.exec(k)?.[0] ?? '');
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 规划师的计划；格式不对返回 null（会请它补发一次） */
export function parsePlan(v: unknown): ParsedPlan | null {
  if (!isObj(v)) return null;
  const complexity = parseComplexity(pick(v, 'complexity', 'level'));
  if (!complexity) return null;
  const summary = str(pick(v, 'summary', 'approach', 'overview'), 1500);
  const useLessons = lessonIds(v);
  const lessons = useLessons ? { useLessons } : {};
  if (complexity === 'trivial') return { complexity, summary, steps: [], ...lessons };

  const sp = isObj(v.spec) ? v.spec : v;
  const goal = str(pick(sp, 'goal', 'objective'), 1000) || summary;
  if (!goal) return null;
  const rawCriteria = [pick(sp, 'acceptance', 'acceptance_criteria', 'acceptanceCriteria', 'criteria')].flat().filter((x) => x !== undefined);
  const critObjs: Obj[] = rawCriteria
    .map((c) => (isObj(c) ? c : typeof c === 'string' && c.trim() ? { text: c } : null))
    .filter((c): c is Obj => Boolean(c && str(pick(c, 'text', 'criterion', 'description', 'title'))))
    .slice(0, 20);
  const critMap = renumber(critObjs, 'A');
  const criteria: SpecCriterion[] = critObjs.map((c, i) => {
    const verify = str(pick(c, 'verify', 'how', 'check', 'verification'), 600);
    return { id: `A${i + 1}`, text: str(pick(c, 'text', 'criterion', 'description', 'title'), 600), ...(verify ? { verify } : {}) };
  });
  const questions = [pick(v, 'questions'), pick(sp, 'questions')]
    .flat()
    .filter((q) => q !== undefined)
    .map((q) => (isObj(q) ? { text: str(pick(q, 'question', 'text'), 600), blocking: q.blocking === true } : { text: str(q, 600), blocking: false }))
    .filter((q) => q.text)
    .slice(0, 8);
  const spec: TaskSpec = {
    goal,
    scopeIn: list(pick(sp, 'in_scope', 'inScope', 'scope_in', 'scope')),
    scopeOut: list(pick(sp, 'out_of_scope', 'outOfScope', 'scope_out', 'non_goals', 'nonGoals')),
    requirements: list(pick(sp, 'requirements', 'reqs')),
    criteria,
    constraints: list(pick(sp, 'constraints')),
    assumptions: list(pick(sp, 'assumptions')),
    risks: list(pick(sp, 'risks')),
    questions,
  };

  const rawSteps = pick(v, 'steps', 'plan', 'tasks');
  const stepObjs: Obj[] = (Array.isArray(rawSteps) ? rawSteps : [])
    .map((x) => (isObj(x) ? x : typeof x === 'string' && x.trim() ? { title: x } : null))
    .filter((x): x is Obj => Boolean(x && str(pick(x, 'title', 'task', 'description', 'name'))))
    .slice(0, 20);
  const stepMap = renumber(stepObjs, 'S');
  const steps = stepObjs.map((x, i) => {
    const id = `S${i + 1}`;
    const ownerRef = str(pick(x, 'owner', 'member', 'assignee', 'role', 'who'), 80);
    const deliverable = str(pick(x, 'deliverable', 'output', 'result'), 600);
    return {
      id,
      title: str(pick(x, 'title', 'task', 'description', 'name'), 300),
      ...(ownerRef ? { ownerRef } : {}),
      dependsOn: refs(pick(x, 'depends_on', 'dependsOn', 'after', 'deps'), stepMap).filter((d) => d !== id),
      ...(deliverable ? { deliverable } : {}),
      criteria: refs(pick(x, 'covers', 'criteria', 'acceptance'), critMap),
      ...(x.done === true || str(x.status).toLowerCase() === 'done' ? { done: true } : {}),
    };
  });
  return { complexity, summary, spec, steps, ...lessons };
}

/** 回复里 <blueprint>…</blueprint> 之间的蓝图（取最后一段） */
export function extractBlueprint(text: string): string | undefined {
  const all = [...String(text ?? '').matchAll(/<blueprint>\s*([\s\S]*?)\s*<\/blueprint>/gi)];
  const md = all[all.length - 1]?.[1]?.trim();
  return md ? md.slice(0, 20_000) : undefined;
}

/** 回复里去掉蓝图和 JSON 之后剩下的话 */
export function proseOf(text: string): string {
  return String(text ?? '')
    .replace(/<blueprint>[\s\S]*?<\/blueprint>/gi, '')
    .replace(/```(?:json)?\s*[{[][\s\S]*?```\s*$/i, '')
    .trim();
}

export interface ParsedReview {
  approved: boolean;
  issues: string[];
  suggestions: string;
}

/** 监工对计划的审查 */
export function parseReview(v: unknown): ParsedReview | null {
  if (!isObj(v)) return null;
  const ok = pick(v, 'plan_ok', 'planOk', 'approved', 'ok');
  if (typeof ok !== 'boolean') return null;
  return { approved: ok, issues: list(pick(v, 'issues', 'problems')), suggestions: str(pick(v, 'suggestions', 'suggestion', 'changes'), 2000) };
}

export function parseStatus(v: unknown): CriterionStatus {
  if (v === true) return 'met';
  if (v === false) return 'unmet';
  const s = str(v).toLowerCase().replace(/[\s-]+/g, '_');
  if (['met', 'pass', 'passed', 'done', 'yes', 'ok', 'satisfied', 'complete', 'completed'].includes(s)) return 'met';
  if (['partial', 'partially', 'partially_met', 'in_progress', 'some'].includes(s)) return 'partial';
  if (['unmet', 'not_met', 'fail', 'failed', 'no', 'missing', 'not_done', 'broken', 'todo'].includes(s)) return 'unmet';
  return 'unknown';
}

function criteriaChecks(v: unknown): CriterionCheck[] {
  const out: CriterionCheck[] = [];
  const raw = Array.isArray(v) ? v : isObj(v) ? Object.entries(v).map(([id, x]) => (isObj(x) ? { id, ...x } : { id, status: x })) : [];
  for (const x of raw) {
    if (!isObj(x)) continue;
    const id = str(pick(x, 'id', 'criterion'), 40).toUpperCase();
    if (!id || out.some((c) => c.id === id)) continue;
    const note = str(pick(x, 'note', 'evidence', 'reason', 'comment'), 600);
    out.push({ id: /^\d+$/.test(id) ? `A${id}` : id, status: parseStatus(pick(x, 'status', 'met', 'result')), ...(note ? { note } : {}) });
  }
  return out.slice(0, 30);
}

const VERDICTS: Record<string, SuperviseVerdict> = {
  on_track: 'on_track',
  ok: 'on_track',
  good: 'on_track',
  fine: 'on_track',
  progressing: 'on_track',
  drifting: 'drifting',
  drift: 'drifting',
  off_track: 'drifting',
  off_course: 'drifting',
  stalled: 'stalled',
  stall: 'stalled',
  stuck: 'stalled',
  loop: 'stalled',
  looping: 'stalled',
  blocked: 'blocked',
  done: 'done',
  complete: 'done',
  completed: 'done',
  finished: 'done',
  satisfied: 'done',
};

export interface ParsedCheck {
  verdict: Exclude<SuperviseVerdict, 'approved' | 'revise'>;
  progress?: number;
  summary: string;
  issues: string[];
  guidance: string;
  criteria: CriterionCheck[];
  askUser: string;
}

/** 监工检查进展的结论 */
export function parseCheck(v: unknown): ParsedCheck | null {
  if (!isObj(v)) return null;
  let verdict = VERDICTS[str(pick(v, 'verdict', 'status', 'state')).toLowerCase().replace(/[\s-]+/g, '_')];
  if (!verdict && v.satisfied === true) verdict = 'done';
  if (!verdict) return null;
  const n = Number(pick(v, 'progress', 'percent'));
  return {
    verdict: verdict as ParsedCheck['verdict'],
    ...(Number.isFinite(n) ? { progress: Math.max(0, Math.min(100, Math.round(n))) } : {}),
    summary: str(pick(v, 'summary', 'assessment'), 1500),
    issues: list(pick(v, 'issues', 'problems', 'concerns')),
    guidance: str(pick(v, 'guidance', 'next', 'next_step', 'advice', 'instruction'), 2000),
    criteria: criteriaChecks(pick(v, 'criteria', 'acceptance')),
    askUser: str(pick(v, 'ask_user', 'askUser', 'question'), 1000),
  };
}

export interface ParsedAcceptance {
  passed: boolean;
  summary: string;
  criteria: (CriterionCheck & { text: string })[];
  issues: OversightIssue[];
}

const SEVERITIES = ['high', 'medium', 'low'] as const;

/** 监工的验收。spec 里的验收标准没提到的记成「还看不出」；有没满足的就算没通过 */
export function parseAcceptance(v: unknown, spec: SpecCriterion[]): ParsedAcceptance | null {
  if (!isObj(v)) return null;
  const passedRaw = pick(v, 'passed', 'accepted', 'pass', 'approved');
  if (typeof passedRaw !== 'boolean') return null;
  const checks = criteriaChecks(pick(v, 'criteria', 'acceptance'));
  const criteria = spec.length
    ? spec.map((c) => {
        const k = checks.find((x) => x.id === c.id);
        return { id: c.id, text: c.text, status: k?.status ?? 'unknown', ...(k?.note ? { note: k.note } : {}) };
      })
    : checks.map((c) => ({ ...c, text: c.note ?? '' }));
  const rawIssues = pick(v, 'issues', 'gaps', 'problems');
  const issues: OversightIssue[] = (Array.isArray(rawIssues) ? rawIssues : [])
    .map((x): OversightIssue | null => {
      if (typeof x === 'string') return x.trim() ? { severity: 'medium', description: x.trim().slice(0, 800) } : null;
      if (!isObj(x)) return null;
      const description = str(pick(x, 'description', 'text', 'issue', 'title'), 800);
      if (!description) return null;
      const sev = str(x.severity).toLowerCase();
      const file = str(x.file, 300);
      return { severity: (SEVERITIES as readonly string[]).includes(sev) ? (sev as OversightIssue['severity']) : 'medium', description, ...(file ? { file } : {}) };
    })
    .filter((x): x is OversightIssue => Boolean(x))
    .slice(0, 20);
  const passed = passedRaw && !criteria.some((c) => c.status === 'unmet');
  return { passed, summary: str(pick(v, 'summary', 'verdict', 'comment'), 2000), criteria, issues };
}
