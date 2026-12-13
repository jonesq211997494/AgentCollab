import { randomBytes } from 'node:crypto';
import type { GroupEvent } from '../../shared/types';

export function isPlanDecision(e: Pick<Extract<GroupEvent, {type:'ask'}>, 'question' | 'options' | 'planApproval'>): boolean {
  return e.planApproval === true && e.question === '是否按这个计划开始实现？' &&
    e.options.length === 3 && e.options[0]?.id === 'approve' && e.options[1]?.id === 'revise' && e.options[2]?.id === 'cancel';
}

interface Ticket {
  group: string;
  task: string;
  ask: string;
  chat: string;
  issued: number;
}

/** Memory only. No task text, plan, account data or chat identifiers in notifications. */
export class PlanApprovals {
  private readonly pending = new Map<string, Ticket>();
  private readonly tasks = new Map<string, string>();

  clear(group?: string) {
    if (group === undefined) { this.tasks.clear(); this.pending.clear(); return; }
    this.tasks.delete(group);
    this.revoke(group);
  }

  private revoke(group: string, ask?: string) {
    for (const [key, item] of this.pending) {
      if (item.group === group && (!ask || item.ask === ask)) this.pending.delete(key);
    }
  }

  observe(group: string, e: GroupEvent) {
    if (e.type === 'group.task') {
      this.clear(group);
      if (e.state === 'start' && e.kind === 'task') this.tasks.set(group, e.taskId);
    } else if (e.type === 'answer') this.revoke(group, e.askId);
    else if (e.type === 'ask') this.revoke(group);
  }

  notice(group: string, chat: string, e: GroupEvent): {text:string; token?:string} | undefined {
    if (e.type === 'group.task') {
      const label = { start:'开始', done:'结束', interrupted:'中断', failed:'失败', cancelled:'已取消' }[e.state];
      return { text: `协作任务${label}${e.accepted === false ? '（未通过验收）' : ''}。请到本机核对详情。` };
    }
    if (e.type === 'turn.end') return { text: e.ok ? '一个协作步骤已完成。' : '协作步骤异常，请在本机核对。' };
    if (e.type !== 'ask') return;
    const task = this.tasks.get(group);
    if (!task || !isPlanDecision(e)) return {text:'任务等待本机决定，不能通过聊天批准。'};
    const token = randomBytes(12).toString('hex');
    this.pending.set(token, { group, task, ask:e.askId, chat, issued:Date.now() });
    return { token, text:`流水线计划等待确认。请先核对本机计划。批准后将开始实现，5 分钟内有效。\n批准：/approve ${token}\n取消：/cancel ${token}` };
  }

  valid(token: string) {
    const item = this.pending.get(token);
    if (!item) return false;
    const age = Date.now() - item.issued;
    if (age < 0 || age >= 300000 || this.tasks.get(item.group) !== item.task) {
      this.pending.delete(token);
      return false;
    }
    return true;
  }

  take(token: string, chat: string, group: string) {
    const item = this.pending.get(token);
    if (!item || item.chat !== chat || item.group !== group || !this.valid(token)) return;
    // All sibling tickets are consumed before the first asynchronous operation.
    this.revoke(group, item.ask);
    return item;
  }
}
