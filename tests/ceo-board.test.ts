import { expect, it } from 'vitest';
import { CeoBoard, progress } from '../src/shared/ceoBoard';
import type { CeoEventBody } from '../src/shared/types';

it('相同标题的事项按派单消息分别回放，未验收通过的子任务不计入进度', () => {
  const events: CeoEventBody[] = [{ type: 'ceo.board', items: ['one', 'two'].map(id => ({ id, title: '检查', tasks: [], updated: 0 })) }];
  const group = { groupId: 'group', group: '开发', title: '分析' };
  for (const [id, msgId] of [['one', 'first'], ['two', 'second'], ['one', 'third']]) {
    events.push({ type: 'ceo.link', id, task: { ...group, msgId, state: '执行中' } });
  }
  events.push({ type: 'ceo.team', ...group, msgId: 'second', state: 'done', accepted: false },
    { type: 'ceo.team', ...group, msgId: 'third', state: 'done' });
  const replay = () => {
    const board = new CeoBoard();
    events.forEach((event, seq) => board.observe({ ...event, ts: seq, seq }));
    return [...board.items.values()].map(progress);
  };
  expect(replay()).toMatchObject([{ done: 1, status: '执行中' }, { done: 0, status: '需处理' }]);
  events.push({ type: 'ceo.team', ...group, msgId: 'first', state: 'done' });
  expect(replay()[0]).toMatchObject({ done: 2, status: '待验收' });
});
