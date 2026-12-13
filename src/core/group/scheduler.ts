import type { AgentStatus, GroupEvent, GroupMember } from '../../shared/types';
import type { RoleCandidate } from '../../shared/groups';

export interface Candidate extends RoleCandidate {
  status?: AgentStatus;
  pinned: boolean;
  limited: boolean;
  cost?: number;
  model?: string;
}
export type Assignment = { pid: string; instruction: string };
const fields: [string, RegExp][] = [
  ['前端', /前端|页面|界面|样式|组件|react|css|frontend|\bui\b|vue/i],
  ['后端', /后端|接口|数据库|服务端|backend|\bapi\b|sql|server/i],
  ['测试', /验收|测试|回归|test|\bqa\b/i], ['审查', /评审|审查|review|audit/i],
  ['文档', /文档|说明书|写作|翻译|docs?|readme|markdown/i], ['运维', /运维|部署|devops|docker|\bci\b/i],
  ['编程', /实现|重构|修复|代码|开发|code|coding|implement|fix|refactor/i],
];

/** Historical per-turn mean for this exact agent/model, never inferred from missing usage. */
export function costs(events: GroupEvent[]) {
  const starts = new Map<string, string>();
  const totals = new Map<string, { n: number; usd: number }>();
  for (const e of events.slice(-4000)) {
    if (e.type === 'turn.start') starts.set(e.turnId, JSON.stringify([e.agent, e.model]));
    if (e.type !== 'turn.end' || !e.ok) continue;
    const key = starts.get(e.turnId), usd = e.usage?.costUsd;
    if (!key || typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) continue;
    const t = totals.get(key) ?? { n: 0, usd: 0 };
    t.n++; t.usd += usd; totals.set(key, t);
  }
  return (m: Pick<GroupMember, 'agent' | 'model'>) => {
    const t = totals.get(JSON.stringify([m.agent, m.model]));
    return t && t.n >= 2 ? t.usd / t.n : undefined;
  };
}

export function usable(c: Candidate): boolean {
  return !!c.status?.installed && !c.status.broken && c.status.loggedIn !== false && !c.limited;
}

/** Fixed members are neither sources nor destinations for substitutions. Never widen a role's permission. */
export function schedule(assignments: Assignment[], candidates: Candidate[], task: string) {
  const used = new Set<string>();
  return assignments.map(a => {
    const original = candidates.find(c => c.id === a.pid);
    if (!original) throw new Error('无法识别负责人指定的成员');
    const specific = fields.filter(([, re]) => re.test(a.instruction));
    const kinds = specific.length ? specific : fields.filter(([, re]) => re.test(task));
    const write = /修改|实现|重构|修复|写入|删除|更新|新增|implement|modify|refactor|fix|write|delete/i.test(a.instruction);
    const list = candidates.filter(c => usable(c) && !used.has(c.id) && c.permission === original.permission &&
      (!write || c.permission !== 'read') && (!(original.pinned || c.pinned) || c.id === original.id));
    const matches = (c: Candidate) => kinds.filter(([, re]) => re.test(`${c.profile} ${c.model ?? ''}`));
    const score = (c: Candidate) => matches(c).length * 100 + (c.status?.loggedIn === true ? 25 : 0) +
      (matches(c).length ? Math.min(10, Math.log2(1 + c.xp)) : 0);
    // 同分同价优先保留原指派；替补之间按成员编号排序，不依赖候选列表顺序或系统语言。
    list.sort((l, r) => score(r) - score(l) || (l.cost ?? Infinity) - (r.cost ?? Infinity) ||
      Number(r.id === a.pid) - Number(l.id === a.pid) || (l.id < r.id ? -1 : l.id > r.id ? 1 : 0));
    const best = list[0];
    if (!best) throw new Error('智能调度：没有可用的同权限成员，请核对安装、登录、额度和固定成员配置');
    used.add(best.id);
    const reason = [best.pinned ? '固定成员' : matches(best).map(([label]) => label).join('、') || '同权限可用成员',
      best.status?.loggedIn === true ? '已登录' : '登录未知',
      best.cost === undefined ? '成本未知' : `历史均价 $${best.cost.toFixed(4)}/回合`].join(' · ');
    return { ...a, pid: best.id, reason };
  });
}
