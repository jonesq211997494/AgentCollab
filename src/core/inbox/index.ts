import type { CeoEvent, CeoSummary, GroupSummary, Lesson } from '../../shared/types';
import type { AutomationRunRecord, InboxItem } from '../../shared/workbench';

type Sources = {
  groups: GroupSummary[];
  ceo?: CeoSummary;
  ceoEvents?: CeoEvent[];
  automationRuns?: AutomationRunRecord[];
  lessons?: Lesson[];
  budgetPaused?: { groupId: string; groupName: string; message: string; ts: number }[];
};

export function collectInboxItems({ groups, ceo, ceoEvents = [], automationRuns = [], lessons = [], budgetPaused = [] }: Sources): InboxItem[] {
  const items: InboxItem[] = [];
  for (const g of groups) if (g.status === 'waiting') items.push({
    id: `group_waiting:${g.id}`, kind: 'group_waiting', priority: 'high', title: g.name, subtitle: g.preview || '项目组等待回复',
    targetSection: 'group', groupId: g.id, ts: g.updatedAt,
  });
  const decided = new Set(ceoEvents.flatMap(e => e.type === 'ceo.decision' ? [e.proposalId] : []));
  const pending = new Set<string>();
  for (const e of ceoEvents) if (e.type === 'ceo.proposal' && !decided.has(e.proposalId) && !pending.has(e.proposalId)) {
    pending.add(e.proposalId);
    items.push({ id: `ceo_proposal:${e.proposalId}`, kind: 'ceo_proposal', priority: 'high', title: e.text, subtitle: e.reason || 'CEO 提议待批准', targetSection: 'ceo', refId: e.proposalId, ts: e.ts });
  }
  if (!pending.size && ceo && ceo.pending > 0) items.push({
    id: 'ceo_proposal:summary', kind: 'ceo_proposal', priority: 'high', title: `${ceo.pending} 条 CEO 提议待批准`, subtitle: ceo.preview || '', targetSection: 'ceo', ts: ceo.updatedAt,
  });
  for (const b of budgetPaused) items.push({ id: `budget_paused:${b.groupId}`, kind: 'budget_paused', priority: 'high', title: b.groupName, subtitle: b.message, targetSection: 'group', groupId: b.groupId, ts: b.ts });
  for (const r of automationRuns) if (r.status === 'pending_review') items.push({
    id: `automation_review:${r.id}`, kind: 'automation_review', priority: 'normal', title: r.jobName, subtitle: r.summary, targetSection: 'settings', refId: r.id, ts: r.finishedAt ?? r.startedAt,
  });
  for (const l of lessons) if (l.status === 'pending') items.push({
    id: `lesson_pending:${l.id}`, kind: 'lesson_pending', priority: 'normal', title: l.title, subtitle: l.lesson, targetSection: 'settings', refId: l.id, ts: l.updatedAt,
  });
  return items.sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high') || b.ts - a.ts || a.id.localeCompare(b.id));
}
