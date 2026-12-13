import type { CeoEvent } from './types';

export type BoardCommand =
  | { op: 'add'; text: string; mode: 'draft' | 'plan' | 'run' }
  | { op: 'edit'; id: string; text: string }
  | { op: 'run' | 'plan' | 'archive' | 'restore' | 'pin' | 'accept'; id: string };

export interface BoardTask {
  msgId: string;
  groupId: string;
  group: string;
  title: string;
  state: '排队中' | '执行中' | '待回复' | '已完成' | '未通过' | '失败' | '已取消' | '已中断';
  result?: string;
}

export interface BoardItem {
  id: string;
  title: string;
  tasks: BoardTask[];
  pinned?: boolean;
  archived?: boolean;
  accepted?: boolean;
  request?: string;
  planning?: boolean;
  note?: string;
  updated: number;
}

export function progress(item: BoardItem) {
  const tasks = item.tasks;
  const done = tasks.filter(task => task.state === '已完成').length;
  const active = tasks.some(task => ['排队中', '执行中', '待回复'].includes(task.state));
  const status = item.accepted ? '已完成' : item.request ? '规划中' : tasks.some(task => task.state === '待回复') ? '待回复'
    : active ? (tasks.some(task => task.state === '执行中') ? '执行中' : '排队中')
    : tasks.length ? (done === tasks.length ? '待验收' : '需处理') : item.note ? '待确认' : '待安排';
  return { status, done, active: active || !!item.request };
}

export class CeoBoard {
  items = new Map<string, BoardItem>();
  private owners = new Map<string, string>();

  observe(event: CeoEvent) {
    if (event.type === 'ceo.board') {
      for (const item of event.items) this.items.set(item.id, { ...item, tasks: [...item.tasks], updated: event.ts });
    } else if (event.type === 'ceo.message' && event.boardIds) {
      for (const id of event.boardIds) {
        const item = this.items.get(id);
        if (item) Object.assign(item, { request: event.msgId, planning: !!event.planOnly, updated: event.ts });
      }
    } else if (event.type === 'ceo.link') {
      const item = this.items.get(event.id);
      if (!item || this.owners.has(event.task.msgId)) return;
      this.owners.set(event.task.msgId, item.id);
      item.tasks.push({ ...event.task });
      item.updated = event.ts;
    } else if ((event.type === 'ceo.team' || event.type === 'ceo.started') && event.msgId) {
      const item = this.items.get(this.owners.get(event.msgId) ?? '');
      const task = item?.tasks.find(entry => entry.msgId === event.msgId);
      if (!item || !task) return;
      item.updated = event.ts;
      if (event.type === 'ceo.started') task.state = '执行中';
      else {
        task.state = event.state === 'done' ? (event.accepted === false ? '未通过' : '已完成')
          : ({ waiting: '待回复', failed: '失败', cancelled: '已取消', interrupted: '已中断' } as const)[event.state];
        task.result = event.text;
      }
    }
  }
}
