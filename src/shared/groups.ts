// 项目组：后端和界面共用的常量和小工具（协同方式、成员称呼、@ 的识别、智能选择时能用哪些方式、按专长分角色）。
// 代码里仍然叫 group。
import { COMMON_OPTIONS, MODES, MODE_MAP, defaultOptions, type ModeDef, type OptionDef, type RoleDef } from './modes';
import type { AgentId, Employee, GroupMember, GroupStyle, ModeId, PermissionLevel, TaskStyle } from './types';

/** 这个功能在界面上的叫法 */
export const TEAM_NAME = '项目组';

/** 汇报员在事件里的参与者编号 */
export const REPORTER_PID = 'reporter';
/** 自主协同里主持做安排时的参与者编号（主持干活时用的是它自己的成员编号） */
export const COORDINATOR_PID = 'coordinator';
export const REPORTER_NAME = '汇报员';
/** @ 汇报员时可以用的写法 */
export const REPORTER_ALIASES = [REPORTER_NAME, 'reporter'];

export const MAX_GROUP_MEMBERS = 8;

export const AUTO_STYLE = {
  name: '自主协同',
  short: '负责人每一步决定谁来做、做什么，成员在组里交流配合，做完由负责人总结',
  description:
    '不按固定流程：负责人（你指定的一个成员）看完组里的对话，决定下一步让谁做什么——按各人的专长安排，可以同时安排几个人，也可以先问你。成员做完把结果发到组里，负责人再安排下一步，直到完成后写总结。你随时可以插话，负责人会在安排下一步时看到。',
  inspiredBy: 'Magentic-One 的编排者；AutoGen SelectorGroupChat（由模型选下一个发言人）',
};

export const SMART_STYLE = {
  name: '智能选择',
  short: '每个任务开工前，项目负责人按这次的要求和组里的人选一种最合适的协同方式，并按专长分好角色',
  description:
    '不用你事先定好怎么协作：每个任务开工前，项目负责人看这次要做什么、组里有谁、各自擅长什么，从自主协同和预设流程（流水线、测试驱动、评审、辩论……）里选一种最合适的，按专长分好角色再开工。选了什么、为什么，时间线上会写出来。你也可以在发消息时指定这次用哪种。',
  inspiredBy: 'MasRouter（按问题决定协作方式、分配角色）；AgentVerse 按任务招募专家',
};

/** 自主协同的选项 */
export const AUTO_OPTIONS: OptionDef[] = [
  {
    key: 'maxSteps',
    label: '每个任务最多安排几步',
    type: 'number',
    default: 8,
    min: 2,
    max: 30,
    help: '负责人每做一次安排算一步；到了上限会请负责人收尾总结',
  },
];

export function styleName(style: GroupStyle): string {
  return style === 'smart' ? SMART_STYLE.name : style === 'auto' ? AUTO_STYLE.name : (MODE_MAP[style as ModeId]?.name ?? style);
}

export function isGroupStyle(v: unknown): v is GroupStyle {
  return v === 'smart' || v === 'auto' || (typeof v === 'string' && v in MODE_MAP);
}

/** 由负责人主持的方式（自主协同、智能选择）：成员写职责，不分固定角色 */
export function isLedStyle(style: GroupStyle): style is 'smart' | 'auto' {
  return style === 'smart' || style === 'auto';
}

/** 自主协同、智能选择多一个选项：测试命令（填了才能选到、指定测试驱动） */
export const SMART_OPTIONS: OptionDef[] = [
  {
    key: 'testCommand',
    label: '测试命令（可留空）',
    type: 'text',
    default: '',
    placeholder: '例如 npm test 或 pytest -q',
    help: '这次用「测试驱动结对」时用来跑测试；不填就用不了测试驱动',
  },
];

/** 这种协同方式能设置的选项（都带上失败转移）。智能选择和自主协同一样（选到自主协同时用），再加上测试命令 */
export function groupOptionDefs(style: GroupStyle): OptionDef[] {
  if (isLedStyle(style)) return [...AUTO_OPTIONS, ...SMART_OPTIONS, ...COMMON_OPTIONS];
  const mode = MODE_MAP[style];
  return mode ? [...mode.options, ...COMMON_OPTIONS] : [...COMMON_OPTIONS];
}

export function defaultGroupOptions(style: GroupStyle): Record<string, unknown> {
  if (!isLedStyle(style) && MODE_MAP[style]) return defaultOptions(MODE_MAP[style]);
  return Object.fromEntries(groupOptionDefs(style).map((o) => [o.key, o.default]));
}

// ---------------- 智能选择：能用哪些方式、按专长分角色 ----------------

/** 分角色时看的：成员编号、权限、本事（岗位、主攻、技能名，小写）、练得多少 */
export interface RoleCandidate {
  id: string;
  permission: PermissionLevel;
  profile: string;
  xp: number;
}

/** 成员分角色时看的资料：员工的岗位、主攻、介绍、技能，加上在这个组里的职责 */
export function roleCandidate(
  m: Pick<GroupMember, 'id' | 'permission' | 'duty'>,
  e?: Pick<Employee, 'title' | 'focus' | 'intro' | 'skills'>,
): RoleCandidate {
  const profile = [e?.title, e?.focus, e?.intro, m.duty, ...(e?.skills.map((s) => s.name) ?? [])].filter(Boolean).join(' ').toLowerCase();
  return { id: m.id, permission: m.permission, profile, xp: e?.skills.reduce((n, s) => n + s.xp, 0) ?? 0 };
}

/** 要能改文件的角色（实现者、工作者、参赛者、测试者、主控） */
export function roleNeedsEdit(r: RoleDef): boolean {
  return r.defaultPermission !== 'read' && !r.permissionFixed;
}

/** 组里的人够不够跑这种方式：每个角色至少几个人，要改文件的角色得有能改文件的人；一个人只担任一个角色 */
export function modeFits(mode: ModeDef, members: Pick<RoleCandidate, 'permission'>[]): boolean {
  const need = mode.roles.reduce((n, r) => n + r.min, 0);
  const needEdit = mode.roles.filter(roleNeedsEdit).reduce((n, r) => n + r.min, 0);
  return members.length >= need && members.filter((m) => m.permission !== 'read').length >= needEdit;
}

/** 有必填选项（比如测试驱动的测试命令）的方式，没给命令时用不了 */
export function modeNeedsCommand(mode: ModeDef): string | undefined {
  return mode.options.find((o) => o.required)?.key;
}

/** 一种方式这次为什么用不了（人手不够、没有测试命令、不是 git 仓库）；用得了返回 undefined */
export function styleBlocker(
  mode: ModeDef,
  members: Pick<RoleCandidate, 'permission'>[],
  o: { commands?: Record<string, unknown>; git?: boolean } = {},
): { code: 'people' | 'command' | 'git'; text: string } | undefined {
  if (!modeFits(mode, members)) {
    const need = mode.roles.map((r) => `${r.label}${r.min > 1 ? ` ${r.min} 人` : ''}${roleNeedsEdit(r) ? '（要能改文件）' : ''}`).join('、');
    return { code: 'people', text: `人手不够：「${mode.name}」需要${need}，一人只担任一个角色` };
  }
  const key = modeNeedsCommand(mode);
  if (key && !String(o.commands?.[key] ?? '').trim()) return { code: 'command', text: `「${mode.name}」要先在项目组设置里填测试命令` };
  if (mode.git === 'required' && o.git === false) return { code: 'git', text: `「${mode.name}」要求项目文件夹是 git 仓库` };
  return undefined;
}

/**
 * 这些人这次能用的协同方式（自主协同总能用）。
 * commands：已知的必填命令（比如 testCommand）；git：项目文件夹是不是有提交记录的 git 仓库（不知道就不管）
 */
export function feasibleStyles(members: Pick<RoleCandidate, 'permission'>[], o: { commands?: Record<string, unknown>; git?: boolean } = {}): TaskStyle[] {
  const out: TaskStyle[] = ['auto'];
  for (const m of MODES) if (!styleBlocker(m, members, o)) out.push(m.id);
  return out;
}

/** 各角色对得上的本事（岗位、主攻、技能名里出现这些字眼的优先） */
const ROLE_HINTS: Record<string, string[]> = {
  planner: ['规划', '架构', '设计', '需求', '产品', 'plan', 'architect', 'design'],
  implementer: ['开发', '实现', '编码', '编程', '前端', '后端', '全栈', '工程', 'code', 'dev', 'engineer'],
  worker: ['开发', '实现', '编码', '前端', '后端', '全栈', 'dev', 'code'],
  contestant: ['开发', '实现', '编码', '全栈', 'dev', 'code'],
  lead: ['负责人', '架构', '主程', '规划', 'lead', 'architect'],
  reviewer: ['评审', '审查', '审核', '质量', '安全', '测试', 'review', 'quality', 'security', 'test'],
  tester: ['测试', '质量', 'test', 'qa'],
  aggregator: ['评审', '文档', '总结', '架构', 'review', 'doc'],
  chair: ['架构', '负责人', '产品', '规划', 'lead', 'architect'],
  moderator: ['负责人', '产品', '规划', '主持', 'lead'],
  judge: ['架构', '评审', '负责人', '产品', 'lead', 'review'],
};

function fit(c: RoleCandidate, r: RoleDef): number {
  const hints = ROLE_HINTS[r.key] ?? [];
  const hit = hints.filter((h) => c.profile.includes(h)).length;
  return hit * 3 + (roleNeedsEdit(r) && c.permission !== 'read' ? 0.5 : 0) + Math.min(1, c.xp * 0.01);
}

/** 在给的几个角色里挑这个人最对口的（要改文件的角色只给能改文件的人）；一个都不行时为空 */
export function bestRole(c: RoleCandidate, roles: RoleDef[]): RoleDef | undefined {
  const ok = roles.filter((r) => !roleNeedsEdit(r) || c.permission !== 'read');
  return ok.length ? ok.reduce((a, b) => (fit(c, b) > fit(c, a) ? b : a)) : undefined;
}

/**
 * 按专长分角色（不调用模型）：先排要改文件的角色（能改文件的人少），每个角色挑本事最对得上的；
 * 多出来的人加进人数可多可少的角色（讨论成员、参赛者、评审者、工作者），其余这次旁听。人不够时返回 null。
 */
export function assignRoles(mode: ModeDef, cands: RoleCandidate[]): Record<string, string> | null {
  if (!modeFits(mode, cands)) return null;
  const free = [...cands];
  const out: Record<string, string> = {};
  const count = (r: RoleDef) => Object.values(out).filter((k) => k === r.key).length;
  const slots: RoleDef[] = [];
  for (const r of [...mode.roles].sort((a, b) => Number(roleNeedsEdit(b)) - Number(roleNeedsEdit(a)))) for (let i = 0; i < r.min; i++) slots.push(r);
  for (const r of slots) {
    const pool = free.filter((c) => !roleNeedsEdit(r) || c.permission !== 'read');
    if (!pool.length) return null;
    const best = pool.reduce((a, b) => (fit(b, r) > fit(a, r) ? b : a));
    out[best.id] = r.key;
    free.splice(free.indexOf(best), 1);
  }
  for (const c of free) {
    const options = mode.roles.filter((r) => r.max > r.min && count(r) < r.max && (!roleNeedsEdit(r) || c.permission !== 'read'));
    if (!options.length) continue;
    const r = options.reduce((a, b) => (fit(c, b) > fit(c, a) ? b : a));
    out[c.id] = r.key;
  }
  return out;
}

/** 检查一份角色分配：都是这种方式里的角色、人数在范围内、要改文件的角色给了能改文件的人；不对返回说明 */
export function checkRoles(mode: ModeDef, roles: Record<string, string>, members: Pick<RoleCandidate, 'id' | 'permission'>[]): string | undefined {
  for (const [id, key] of Object.entries(roles)) {
    const m = members.find((x) => x.id === id);
    const r = mode.roles.find((x) => x.key === key);
    if (!m) return `unknown member ${id}`;
    if (!r) return `unknown role ${key}`;
    if (roleNeedsEdit(r) && m.permission === 'read') return `${id} is read-only but ${key} needs to edit files`;
  }
  for (const r of mode.roles) {
    const n = Object.values(roles).filter((k) => k === r.key).length;
    if (n < r.min || n > r.max) return `${r.key} needs ${r.min}-${r.max} members, got ${n}`;
  }
  return undefined;
}

/** 成员在组里的称呼：自己起的名字；没起名字的用 agent 名称，同一个 agent 有好几个时加编号 */
export function memberNames(members: Pick<GroupMember, 'id' | 'agent' | 'label'>[], nameOf: (id: AgentId) => string): Record<string, string> {
  const out: Record<string, string> = {};
  const count = new Map<AgentId, number>();
  for (const m of members) if (!m.label?.trim()) count.set(m.agent, (count.get(m.agent) ?? 0) + 1);
  const seen = new Map<AgentId, number>();
  for (const m of members) {
    const label = m.label?.trim();
    if (label) {
      out[m.id] = label;
      continue;
    }
    const n = (seen.get(m.agent) ?? 0) + 1;
    seen.set(m.agent, n);
    out[m.id] = (count.get(m.agent) ?? 0) > 1 ? `${nameOf(m.agent)} #${n}` : nameOf(m.agent);
  }
  return out;
}

/** 成员在组里的分工：自主协同、智能选择写的职责，预设流程里的角色 */
export function memberRole(style: GroupStyle, m: Pick<GroupMember, 'role' | 'duty'>): string {
  if (isLedStyle(style)) return m.duty?.trim() || '成员';
  const mode = MODE_MAP[style as ModeId];
  return mode?.roles.find((r) => r.key === m.role)?.label ?? m.role ?? '成员';
}

const WORD = /[A-Za-z0-9_]/;

/**
 * 从消息里认出 @ 了谁：成员称呼（长的先认，免得「Claude Code」被当成「Claude」），以及「@汇报员」。
 * 返回成员编号；汇报员是 REPORTER_PID。
 */
export function findMentions(text: string, names: Record<string, string>, withReporter: boolean): string[] {
  let rest = text.toLowerCase();
  const found: string[] = [];
  /** 各人第一次被 @ 的位置（按在消息里出现的先后返回） */
  const pos: Record<string, number> = {};
  const candidates: [string, string][] = Object.entries(names).map(([id, name]) => [id, name.trim().toLowerCase()]);
  if (withReporter) for (const a of REPORTER_ALIASES) candidates.push([REPORTER_PID, a.toLowerCase()]);
  candidates.sort((a, b) => b[1].length - a[1].length);
  for (const [id, name] of candidates) {
    if (!name) continue;
    const needle = `@${name}`;
    let i = rest.indexOf(needle);
    let hit = false;
    while (i >= 0) {
      const after = rest[i + needle.length];
      // 英文名后面紧跟字母数字时不算（@Claude 不能匹配 @Claudette）
      if (after === undefined || !WORD.test(after) || !WORD.test(name[name.length - 1])) {
        hit = true;
        pos[id] = Math.min(pos[id] ?? i, i);
        rest = `${rest.slice(0, i)}${' '.repeat(needle.length)}${rest.slice(i + needle.length)}`;
      }
      i = rest.indexOf(needle, i + 1);
    }
    if (hit && !found.includes(id)) found.push(id);
  }
  return found.sort((a, b) => pos[a] - pos[b]);
}

/** 消息的第一行，用作任务标题 */
export function firstLine(text: string, max = 48): string {
  const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
