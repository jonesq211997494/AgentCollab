// 告诉规划师和监工「这个团队怎么干活」：自主协同的说明、预设流程的步骤和角色，以及把计划里写的负责人认成参与者。
import type { ModeDef } from '../../shared/modes';
import type { Participant } from '../engine/context';

export const AUTO_FLOW =
  'A coordinator (one of the members) decides each step: it assigns work to members — several in parallel when their work is independent and does not touch the same files — members post their results to the group, and the coordinator moves on until the request is done. Members can read each other\'s replies. Plan steps should be assigned to members by id (M1, M2…); the coordinator follows your plan.';

/** 预设流程的说明：模式介绍 + 各个角色 */
export function modeFlow(mode: ModeDef): string {
  const roles = mode.roles.map((r) => `${r.key} (${r.label}): ${r.description}`).join('; ');
  return `Fixed collaboration flow "${mode.name}": ${mode.description.replace(/\s+/g, ' ').trim()} Roles: ${roles}. The flow itself cannot change, so map your plan steps onto these roles; the main value of your work here is a precise spec and verifiable acceptance criteria.`;
}

export function modeOwnerHint(mode: ModeDef): string {
  return `one of the roles in the flow (${mode.roles.map((r) => r.key).join(', ')})`;
}

/** 计划里写的负责人（角色的英文名、中文名，或者成员称呼）→ 参与者 */
export function resolveRole(ref: string, mode: ModeDef, participants: Participant[]): { id: string; name: string } | undefined {
  const r = ref.replace(/^@/, '').trim().toLowerCase();
  if (!r) return undefined;
  const role = mode.roles.find((x) => x.key.toLowerCase() === r || x.label.toLowerCase() === r);
  if (role) {
    const list = participants.filter((p) => p.role === role.key);
    if (!list.length) return undefined;
    return { id: list[0].id, name: list.length > 1 ? role.label : `${list[0].name}（${role.label}）` };
  }
  const p = participants.find((x) => x.name.trim().toLowerCase() === r);
  return p ? { id: p.id, name: `${p.name}（${p.roleLabel}）` } : undefined;
}

const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** 协同运行里回答用什么语言：任务里有中文就明确要求中文 */
export function taskLanguage(task: string): string {
  return CJK.test(task)
    ? 'Write everything for humans in Simplified Chinese (简体中文) — the language of the task.'
    : 'Write everything for humans in the same natural language as the task description.';
}
