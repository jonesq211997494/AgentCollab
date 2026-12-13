// 解析 CEO 的决定：对你说的话（reply）加上要做的事（actions）。字段名尽量宽容地认；
// 整个回复格式不对返回 null（会请它补发一次），其中某件事写得不全就跳过它、记下原因（下一步告诉它）。
import { CEO_MAX_ACTIONS } from '../../shared/ceo';
import { STAFF_LIMITS } from '../../shared/staff';
import type { CeoActionType } from '../../shared/types';

export type CeoAction =
  | { type: 'hire'; name: string; title?: string; focus?: string; intro?: string; skills: string[]; agent?: string; model?: string; reason?: string }
  | { type: 'create_team'; name: string; folder: string; goal?: string; members: string[]; lead?: string; style?: string }
  | { type: 'add_to_team'; team: string; members: string[] }
  | { type: 'remove_from_team'; team: string; member: string }
  | { type: 'assign'; team: string; task: string; style?: string; itemId?: string }
  | { type: 'update_employee'; employee: string; title?: string; focus?: string; intro?: string; skills?: string[] }
  | { type: 'fire'; employee: string; reason?: string }
  | { type: 'look'; team?: string; employee?: string };

export interface CeoDecision {
  /** 对你说的话（可以为空：只做事、或者查看资料后下一步再说） */
  reply: string;
  actions: CeoAction[];
  /** 写得不全、不认识的几件事（下一步告诉它） */
  skipped: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

/** 一行文字（去掉多余空白） */
function line(v: unknown, max: number): string {
  if (typeof v === 'number') return String(v);
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** 一段文字（保留换行） */
function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** 名单：数组，或者用逗号、顿号隔开的一串 */
function names(v: unknown, max = 16): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、;；\n]+/) : v === undefined ? [] : [v];
  const out: string[] = [];
  for (const x of raw) {
    const s = isObj(x) ? line(pick(x, 'name', 'id', 'employee', 'member'), 60) : line(x, 60);
    if (s && !out.some((y) => y.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

const ALIASES: Record<string, CeoActionType> = {
  hire: 'hire',
  recruit: 'hire',
  hire_employee: 'hire',
  create_team: 'create_team',
  new_team: 'create_team',
  create_group: 'create_team',
  form_team: 'create_team',
  add_to_team: 'add_to_team',
  add_members: 'add_to_team',
  add_member: 'add_to_team',
  invite: 'add_to_team',
  staff_team: 'add_to_team',
  remove_from_team: 'remove_from_team',
  remove_member: 'remove_from_team',
  assign: 'assign',
  delegate: 'assign',
  assign_task: 'assign',
  send_task: 'assign',
  update_employee: 'update_employee',
  edit_employee: 'update_employee',
  reassign: 'update_employee',
  promote: 'update_employee',
  fire: 'fire',
  dismiss: 'fire',
  fire_employee: 'fire',
  look: 'look',
  view: 'look',
  inspect: 'look',
  check: 'look',
};

/** 事情的类型：hire、create_team… 认几种常见的别名 */
export function actionType(v: unknown): CeoActionType | undefined {
  const k = line(v, 40).toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[k];
}

function parseAction(o: Obj): CeoAction | string {
  const type = actionType(pick(o, 'type', 'action', 'kind', 'do'));
  if (!type) return `unknown action type "${line(pick(o, 'type', 'action', 'kind'), 40) || '(missing)'}"`;
  const team = line(pick(o, 'team', 'group', 'team_id', 'teamId', 'project'), 80);
  const employee = line(pick(o, 'employee', 'member', 'who', 'id', 'employee_id', 'employeeId'), 60);
  switch (type) {
    case 'hire': {
      const name = line(pick(o, 'name'), STAFF_LIMITS.name);
      if (!name) return 'hire: missing "name"';
      const skills = names(pick(o, 'skills', 'skill'), STAFF_LIMITS.learnSkills).map((s) => s.slice(0, STAFF_LIMITS.skill));
      const agent = line(pick(o, 'agent', 'agent_id', 'agentId'), 80);
      const model = line(pick(o, 'model'), 120);
      const title = line(pick(o, 'title', 'position', 'role', 'job'), STAFF_LIMITS.title);
      const focus = line(pick(o, 'focus', 'specialty'), STAFF_LIMITS.focus);
      const intro = text(pick(o, 'intro', 'description', 'about', 'bio'), STAFF_LIMITS.intro);
      const reason = line(pick(o, 'reason', 'why'), 300);
      return {
        type,
        name,
        skills,
        ...(title ? { title } : {}),
        ...(focus ? { focus } : {}),
        ...(intro ? { intro } : {}),
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    case 'create_team': {
      const name = line(pick(o, 'name', 'team_name', 'title'), 60);
      const folder = line(pick(o, 'folder', 'cwd', 'path', 'dir', 'directory'), 1000);
      const members = names(pick(o, 'members', 'staff', 'employees'), 8);
      if (!name) return 'create_team: missing "name"';
      if (!folder) return 'create_team: missing "folder"';
      if (!members.length) return 'create_team: missing "members"';
      const goal = text(pick(o, 'goal', 'notes', 'description'), 4000);
      const lead = line(pick(o, 'lead', 'leader', 'coordinator'), 60);
      const style = line(pick(o, 'style', 'mode'), 40);
      return { type, name, folder, members, ...(goal ? { goal } : {}), ...(lead ? { lead } : {}), ...(style ? { style } : {}) };
    }
    case 'add_to_team': {
      const members = names(pick(o, 'members', 'employees', 'employee', 'member', 'who'), 8);
      if (!team) return 'add_to_team: missing "team"';
      if (!members.length) return 'add_to_team: missing "members"';
      return { type, team, members };
    }
    case 'remove_from_team': {
      if (!team) return 'remove_from_team: missing "team"';
      if (!employee) return 'remove_from_team: missing "member"';
      return { type, team, member: employee };
    }
    case 'assign': {
      const task = text(pick(o, 'task', 'instruction', 'message', 'text', 'work'), 20_000);
      if (!team) return 'assign: missing "team"';
      if (!task) return 'assign: missing "task"';
      const style = line(pick(o, 'style', 'mode'), 40);
      const itemId = line(o.itemId, 100);
      return { type, team, task, ...(style ? { style } : {}), ...(itemId ? { itemId } : {}) };
    }
    case 'update_employee': {
      if (!employee) return 'update_employee: missing "employee"';
      const out: Extract<CeoAction, { type: 'update_employee' }> = { type, employee };
      const title = pick(o, 'title', 'position');
      const focus = pick(o, 'focus', 'specialty');
      const intro = pick(o, 'intro', 'description');
      const skills = pick(o, 'skills');
      if (title !== undefined) out.title = line(title, STAFF_LIMITS.title);
      if (focus !== undefined) out.focus = line(focus, STAFF_LIMITS.focus);
      if (intro !== undefined) out.intro = text(intro, STAFF_LIMITS.intro);
      if (skills !== undefined) out.skills = names(skills, STAFF_LIMITS.skills);
      if (out.title === undefined && out.focus === undefined && out.intro === undefined && out.skills === undefined) return 'update_employee: nothing to change';
      return out;
    }
    case 'fire': {
      if (!employee) return 'fire: missing "employee"';
      const reason = line(pick(o, 'reason', 'why'), 300);
      return { type, employee, ...(reason ? { reason } : {}) };
    }
    case 'look': {
      const who = line(pick(o, 'employee'), 60);
      if (!team && !who) return 'look: give a "team" or an "employee"';
      return { type, ...(team ? { team } : {}), ...(who ? { employee: who } : {}) };
    }
  }
}

/** CEO 的决定：{"reply": "...", "actions": [...]}；两样都没有就返回 null */
export function parseCeoDecision(v: unknown): CeoDecision | null {
  if (!isObj(v)) return null;
  const reply = text(pick(v, 'reply', 'message', 'say', 'answer', 'text'), 20_000);
  const raw = pick(v, 'actions', 'action_list', 'steps');
  const list: unknown[] = Array.isArray(raw) ? raw : isObj(raw) ? [raw] : isObj(v.action) ? [v.action] : [];
  if (!reply && !list.length && !('actions' in v) && !('reply' in v)) return null;
  const actions: CeoAction[] = [];
  const skipped: string[] = [];
  for (const x of list) {
    if (!isObj(x)) {
      skipped.push('an action that is not a JSON object');
      continue;
    }
    if (actions.length >= CEO_MAX_ACTIONS) {
      skipped.push(`more than ${CEO_MAX_ACTIONS} actions in one step (the rest were not done)`);
      break;
    }
    const a = parseAction(x);
    if (typeof a === 'string') skipped.push(a);
    else actions.push(a);
  }
  return { reply, actions, skipped };
}

/** 去掉回复末尾的 JSON 代码块（CEO 没给出有效的 JSON 时，把它说的话当作回复） */
export function withoutJson(t: string): string {
  return t.replace(/```(?:json)?\s*[{[][\s\S]*?```\s*$/i, '').trim();
}
