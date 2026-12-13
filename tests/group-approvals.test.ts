import { afterEach, expect, it, vi } from 'vitest';
import { createService, stubDriver, tempDir } from './helpers';
import { isPlanDecision, PlanApprovals } from '../src/core/wecom/approvals';
import type { GroupEvent } from '../src/shared/types';
import type { GroupRuntime } from '../src/core/group/runtime';

const services = new Set<ReturnType<typeof createService>>();
afterEach(async () => { for (const s of services) await s.shutdown(); services.clear(); });

async function pipeline() {
  const implement = vi.fn(async () => ({ ok: true, text: '已实现' }));
  const svc = createService(tempDir(), {
    claude: stubDriver('claude', { run: async o => o.permission === 'read'
      ? { ok: true, text: '{"skills":[],"notes":[]}' } : implement() }),
    codex: stubDriver('codex', { run: async () => ({ok:true, text:'计划内容'}) }),
  });
  services.add(svc);
  const id = await svc.createGroup({ name:'审批组', cwd: tempDir(), style:'pipeline', options: { approvePlan:true, maxRounds:1 }, members:[
    { id:'p', role:'planner', permission:'read', agent:'codex' },
    { id:'i', role:'implementer', permission:'edit', agent:'claude' },
    { id:'r', role:'reviewer', permission:'read', agent:'mock' },
  ] });
  const host = svc['wecomBridge']['host'];
  const rt = svc['groups'].get(id) as GroupRuntime;
  await svc.sendGroupMessage(id, '完成一个工作步骤');
  const waiting = (n: number) => vi.waitFor(async () => {
    const d = await svc.getGroup(id);
    const a = d.events.filter(e => e.type === 'ask')[n];
    expect(a?.planApproval).toBe(true);
    expect(d.summary.status).toBe('waiting');
    return a;
  }, {timeout:8000,interval:10});
  const ask = await waiting(0);
  const task = (await svc.getGroup(id)).events.find(e => e.type === 'group.task')!;
  const remote = (choice = 'approve') => host.answerApproval!(id,task.taskId,ask.askId,choice);
  const ended = () => vi.waitFor(async () => {
    const d = await svc.getGroup(id);
    expect(d.summary.status).toBe('idle');
    return d.events;
  },{timeout:8000,interval:20});
  return {svc,id,rt,ask,task,remote,implement,waiting,ended};
}

it.each(['local','mobile','race'])('%s: only one decision wins in the live group host', async mode => {
  const {svc,id,ask,remote,implement,ended} = await pipeline();
  const local = () => svc.answerGroup(id,ask.askId,'approve');
  if (mode === 'race') {
    const res = await Promise.allSettled([local(),remote(),remote()]);
    expect(res.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  } else {
    await (mode === 'local' ? local() : remote());
    await expect(mode === 'local' ? remote() : local()).rejects.toThrow();
  }
  const events = await ended();
  expect(events.filter(e => e.type === 'answer' && e.askId === ask.askId)).toHaveLength(1);
  expect(events.filter(e => e.type === 'turn.start' && e.pid === 'i')).toHaveLength(1);
  expect(implement).toHaveBeenCalledTimes(1);
  await expect(remote()).rejects.toThrow();
});

it('五次修改不是批准，不得进入实现', async () => {
  const {svc,id,waiting,ended,implement} = await pipeline();
  for (let n=0;n<5;n++) await svc.answerGroup(id,(await waiting(n)).askId,'revise','修改计划');
  expect((await ended()).findLast(e => e.type === 'group.task')?.state).toBe('cancelled');
  expect(implement).not.toHaveBeenCalled();
});

it('错任务、相似问题、旧渠道均无权批准，取消立即作废', async () => {
  const {svc,id,rt,ask,remote,ended,implement} = await pipeline();
  expect(isPlanDecision({...ask,planApproval:undefined})).toBe(false);
  expect(() => rt.answerApproval('other',ask.askId,'approve')).toThrow();
  await expect(svc['wecomBridge']['host'].answerGroup(id,ask.askId,'approve')).rejects.toThrow();
  await expect(remote('revise')).rejects.toThrow();
  await remote('cancel');
  await expect(remote()).rejects.toThrow();
  expect((await ended()).findLast(e => e.type === 'group.task')?.state).toBe('cancelled');
  expect(implement).not.toHaveBeenCalled();
});

it('同一问题的两张票据只可消费一次，时钟回拨使票据失效', async () => {
  const {id,task,ask,remote} = await pipeline();
  const tickets = new PlanApprovals();
  tickets.observe(id,task); tickets.observe(id,ask);
  const issue = (room:string) => tickets.notice(id, room, ask as GroupEvent)!.token!;
  const a = issue('a'), b = issue('b');
  expect(tickets.take(a,'a',id)).toBeDefined();
  expect(tickets.take(b,'b',id)).toBeUndefined();
  const c = issue('c');
  const clock = vi.spyOn(Date,'now').mockReturnValue(Date.now()-10000);
  try { expect(tickets.take(c,'c',id)).toBeUndefined(); } finally { clock.mockRestore(); }
  expect(tickets.valid(c)).toBe(false);
  await remote('cancel');
});
