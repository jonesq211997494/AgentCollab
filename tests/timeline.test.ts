// 界面时间线归约：增量、乱序、重复事件都要得到同样的结果
import { describe, expect, it } from 'vitest';
import { sleep } from '../src/core/util';
import { applyEvents, emptyView, type AnyEvent } from '../src/renderer/src/timeline';
import { COORDINATOR_PID, REPORTER_PID } from '../src/shared/groups';
import { PLANNER_PID, SUPERVISOR_PID } from '../src/shared/oversight';
import { CHOOSER_PID, GROWTH_PID_PREFIX } from '../src/shared/staff';
import type { GroupEvent } from '../src/shared/types';
import { createService, mockP, ofType, runToEnd, tempDir } from './helpers';

describe('时间线归约', () => {
  it('分批、重复、批内乱序应用与一次性应用结果一致', async () => {
    const { events } = await runToEnd(createService(), {
      task: '议题',
      mode: 'pipeline',
      cwd: tempDir(),
      participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
      options: { approvePlan: true },
    });
    const once = applyEvents(emptyView('r'), events);

    let piecewise = emptyView('r');
    const half = Math.floor(events.length / 2);
    piecewise = applyEvents(piecewise, events.slice(0, half).reverse()); // 同一批内乱序
    piecewise = applyEvents(piecewise, events.slice(0, 5)); // 全部重复
    piecewise = applyEvents(piecewise, events.slice(half - 10));
    piecewise = applyEvents(piecewise, events);

    expect(piecewise.items.map((i) => i.key)).toEqual(once.items.map((i) => i.key));
    expect(piecewise.turns).toEqual(once.turns);

    expect(once.status).toBe('done');
    expect(once.items.at(-1)).toMatchObject({ kind: 'status', status: 'done' });
    // 每个回合的流式文本拼起来就是最终回复
    for (const end of ofType(events, 'turn.end')) {
      const t = once.turns[end.turnId];
      expect(t.state).toBe('ok');
      expect(t.parts.filter((p) => p.kind === 'text').map((p) => (p as { text: string }).text).join('')).toBe(end.text);
    }
    // 计划确认已回答
    const ask = Object.values(once.asks)[0];
    expect(ask.answer?.choice).toBe('approve');
    expect(once.stats.p2.turns).toBe(2);
    expect(once.totals.turns).toBe(ofType(events, 'turn.end').length);
  });
});

describe('项目组时间线', () => {
  it('组里的消息、任务、主持安排、汇报员回合都能归约出来，分批应用结果一样', async () => {
    const svc = createService();
    try {
      const id = await svc.createGroup({
        name: '时间线群',
        cwd: tempDir('ac-group-'),
        style: 'auto',
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲' },
          { id: 'b', agent: 'mock', permission: 'edit', label: '乙' },
        ],
        options: {},
        reporter: { agent: 'mock', onStep: true, everyMin: 0 },
      });
      await svc.sendGroupMessage(id, '整理文档');
      let events: GroupEvent[] = [];
      for (let i = 0; i < 1000; i++) {
        const d = await svc.getGroup(id);
        events = d.events;
        const reported = events.some((e) => e.type === 'turn.start' && e.pid === REPORTER_PID && e.title === '任务汇报');
        const ends = events.filter((e) => e.type === 'turn.end').length;
        const starts = events.filter((e) => e.type === 'turn.start').length;
        if (d.summary.status === 'idle' && reported && ends === starts) break;
        await sleep(20);
      }

      const once = applyEvents(emptyView(id), events);
      let piecewise = emptyView(id);
      const half = Math.floor(events.length / 2);
      piecewise = applyEvents(piecewise, events.slice(0, half).reverse());
      piecewise = applyEvents(piecewise, events.slice(0, 3));
      piecewise = applyEvents(piecewise, events);
      expect(piecewise.items.map((i) => i.key)).toEqual(once.items.map((i) => i.key));
      expect(piecewise.turns).toEqual(once.turns);
      expect(piecewise.reports).toEqual(once.reports);

      const kinds = once.items.map((i) => i.kind);
      expect(kinds[0]).toBe('config');
      expect(kinds[1]).toBe('message');
      expect(once.items.filter((i) => i.kind === 'task').map((i) => (i as { state: string }).state)).toEqual(['start', 'done']);
      expect(once.items.filter((i) => i.kind === 'decision').map((i) => (i as { action: string }).action)).toEqual(['assign', 'finish']);
      expect(once.items.some((i) => i.kind === 'result')).toBe(true);
      expect(once.groupConfig?.name).toBe('时间线群');
      expect(once.openTask).toBeUndefined();
      // 汇报员的回合单独记在 reports 里，主持的回合也在
      expect(once.reports.map((t) => once.turns[t].title)).toEqual(['进展汇报', '任务汇报']);
      expect(Object.values(once.turns).filter((t) => t.pid === COORDINATOR_PID).length).toBe(2);
      expect(Object.values(once.turns).every((t) => t.state === 'ok')).toBe(true);
      expect(once.status).toBeUndefined();
    } finally {
      await svc.shutdown(2000);
    }
  });

  it('智能选择：负责人选的方式单独一行，按这个方式干活的回合带上角色；员工总结经验也归约出来，分批应用结果一样', async () => {
    const svc = createService();
    try {
      const id = await svc.createGroup({
        name: '智能选择',
        cwd: tempDir('ac-group-'),
        style: 'smart',
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
          { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责实现' },
          { id: 'c', agent: 'mock', permission: 'read', label: '丙' },
        ],
        options: {},
        reporter: null,
      });
      await svc.sendGroupMessage(id, '请评审一下登录模块的代码');
      let events: GroupEvent[] = [];
      for (let i = 0; i < 1000; i++) {
        const d = await svc.getGroup(id);
        events = d.events;
        if (d.summary.status === 'idle' && events.some((e) => e.type === 'group.task' && e.state !== 'start')) break;
        await sleep(20);
      }

      const once = applyEvents(emptyView(id), events);
      let piecewise = applyEvents(emptyView(id), events.slice(0, Math.floor(events.length / 2)).reverse());
      piecewise = applyEvents(piecewise, events.slice(0, 4));
      piecewise = applyEvents(piecewise, events);
      expect(piecewise.items.map((i) => i.key)).toEqual(once.items.map((i) => i.key));
      expect(piecewise.turns).toEqual(once.turns);

      expect(once.items.find((i) => i.kind === 'task')).toMatchObject({ state: 'start', style: 'smart' });
      expect(once.items.filter((i) => i.kind === 'style')).toEqual([
        expect.objectContaining({ style: 'review', by: 'agent', roles: { a: 'reviewer', b: 'reviewer', c: 'aggregator' } }),
      ]);
      const turns = Object.values(once.turns);
      // 负责人选方式的回合不带角色；按评审流程干活的回合带上这次的角色
      expect(turns.find((t) => t.pid === CHOOSER_PID)?.presetRole).toBeUndefined();
      const work = turns.filter((t) => ['a', 'b', 'c'].includes(t.pid));
      expect(new Set(work.map((t) => t.pid))).toEqual(new Set(['a', 'b', 'c']));
      for (const t of work) expect(t.presetRole).toEqual({ mode: 'review', role: t.pid === 'c' ? 'aggregator' : 'reviewer' });
      // 员工总结经验：回合不带角色，每人一行结果，在任务结束之前
      const grow = turns.filter((t) => t.pid.startsWith(GROWTH_PID_PREFIX));
      expect(grow.length).toBeGreaterThan(0);
      expect(grow.every((t) => !t.presetRole && t.state === 'ok')).toBe(true);
      const growth = once.items.filter((i) => i.kind === 'growth');
      expect(growth.map((g) => (g as { pid: string }).pid).sort()).toEqual(grow.map((t) => t.pid.slice(GROWTH_PID_PREFIX.length)).sort());
      expect(growth[0]).toMatchObject({ skills: [expect.objectContaining({ xp: 1, before: 0 })] });
      const kinds = once.items.map((i) => i.kind);
      expect(kinds.indexOf('style')).toBeLessThan(kinds.indexOf('growth'));
      expect(kinds.lastIndexOf('growth')).toBeLessThan(kinds.lastIndexOf('task'));
      expect(once.openTask).toBeUndefined();
    } finally {
      await svc.shutdown(2000);
    }
  });

  it('任务结束时收掉还在进行的成员回合；汇报员的回合只在「已中断」时一起收掉', () => {
    const ev = (seq: number, body: Record<string, unknown>) => ({ seq, ts: seq * 1000, ...body }) as AnyEvent;
    const turn = (seq: number, turnId: string, pid: string) =>
      ev(seq, { type: 'turn.start', turnId, pid, agent: 'mock', title: turnId, prompt: '', cwd: '/', permission: 'read' });
    const task = (seq: number, state: string) => ev(seq, { type: 'group.task', taskId: 't1', state, kind: 'task', title: '任务' });

    let v = applyEvents(emptyView('g'), [task(1, 'start'), turn(2, 'w1', 'b'), turn(3, 'r1', REPORTER_PID)]);
    expect(v.openTask).toMatchObject({ taskId: 't1', title: '任务', kind: 'task', startTs: 1000 });
    expect(v.stats.b.running).toBe(1);
    expect(v.reports).toEqual(['r1']);

    const done = applyEvents(v, [task(4, 'done')]);
    expect(done.openTask).toBeUndefined();
    expect(done.turns.w1.state).toBe('cancelled');
    expect(done.stats.b.running).toBe(0);
    expect(done.turns.r1.state).toBe('running');

    v = applyEvents(v, [task(4, 'interrupted')]);
    expect(v.turns.w1.state).toBe('cancelled');
    expect(v.turns.r1.state).toBe('cancelled');
    expect(v.stats[REPORTER_PID].running).toBe(0);
    expect(v.items.at(-1)).toMatchObject({ kind: 'task', state: 'interrupted' });
  });
});

describe('规划师和监工的时间线', () => {
  const ev = (seq: number, body: Record<string, unknown>) => ({ seq, ts: seq * 1000, ...body }) as AnyEvent;
  const spec = (ids: string[]) => ({
    goal: '把说明写清楚',
    scopeIn: [],
    scopeOut: ['不改代码'],
    requirements: [],
    criteria: ids.map((id) => ({ id, text: `标准 ${id}` })),
    constraints: [],
    assumptions: [],
    risks: [],
    questions: [],
  });
  const task = (seq: number, taskId: string, state: string, extra: Record<string, unknown> = {}) =>
    ev(seq, { type: 'group.task', taskId, state, kind: 'task', title: taskId, ...extra });

  it('计划、检查、验收、蓝图都能归约出来：标准的状态跟着最新的判断走，重新规划时留下还在的标准；分批应用结果一样', () => {
    const events = [
      task(1, 't1', 'start'),
      ev(2, { type: 'plan', version: 1, reason: 'initial', complexity: 'standard', summary: '先写再查', spec: spec(['A1', 'A2']), steps: [{ id: 'S1', title: '写', dependsOn: [], criteria: ['A1'] }] }),
      ev(3, { type: 'group.blueprint', markdown: '# 蓝图', version: 1, by: 'planner' }),
      ev(4, { type: 'supervise', kind: 'checkpoint', verdict: 'drifting', progress: 30, summary: '跑偏了', issues: ['在做别的'], guidance: '回到 A1', criteria: [{ id: 'A1', status: 'partial' }, { id: 'A2', status: 'unmet' }], stall: 1 }),
      ev(5, { type: 'plan', version: 2, reason: 'replan', complexity: 'standard', summary: '重新规划', spec: spec(['A1', 'A3']), steps: [] }),
      ev(6, {
        type: 'acceptance',
        round: 1,
        passed: false,
        final: false,
        summary: '还差一点',
        criteria: [
          { id: 'A1', text: '标准 A1', status: 'met', note: '写好了' },
          { id: 'A3', text: '标准 A3', status: 'unknown' },
        ],
        issues: [{ severity: 'high', description: '缺例子' }],
        check: { command: 'npm test', ok: true },
      }),
      task(7, 't1', 'done', { accepted: false }),
    ];
    const v = applyEvents(emptyView('g'), events);
    expect(v.items.map((i) => i.kind)).toEqual(['task', 'plan', 'blueprint', 'supervise', 'plan', 'acceptance', 'task']);
    expect(v.plan).toMatchObject({ version: 2, reason: 'replan', complexity: 'standard' });
    // A2 不在新计划里了；A1 先是部分满足，验收时满足；A3 还看不出（不记）
    expect(v.criteria).toEqual({ A1: { id: 'A1', status: 'met', note: '写好了' } });
    expect(v.lastCheck).toMatchObject({ checkKind: 'checkpoint', verdict: 'drifting', progress: 30, guidance: '回到 A1', stall: 1 });
    expect(v.acceptance).toMatchObject({ round: 1, passed: false, final: false, check: { command: 'npm test', ok: true } });
    expect(v.blueprint).toMatchObject({ markdown: '# 蓝图', version: 1, by: 'planner' });
    expect(v.items.at(-1)).toMatchObject({ kind: 'task', state: 'done', accepted: false });

    let piecewise = applyEvents(emptyView('g'), events.slice(0, 4).reverse());
    piecewise = applyEvents(piecewise, events.slice(2));
    piecewise = applyEvents(piecewise, events);
    expect(piecewise.items.map((i) => i.key)).toEqual(v.items.map((i) => i.key));
    expect(piecewise.criteria).toEqual(v.criteria);
    expect(piecewise.plan).toEqual(v.plan);

    // 直接对话不动计划；交给全组的新任务从头来（蓝图留着）
    const direct = applyEvents(v, [ev(8, { type: 'group.task', taskId: 'd1', state: 'start', kind: 'direct', title: '问一句' })]);
    expect(direct.plan?.version).toBe(2);
    expect(direct.criteria.A1?.status).toBe('met');
    const next = applyEvents(direct, [ev(9, { type: 'group.task', taskId: 'd1', state: 'done', kind: 'direct', title: '问一句' }), task(10, 't2', 'start')]);
    expect(next.plan).toBeUndefined();
    expect(next.lastCheck).toBeUndefined();
    expect(next.acceptance).toBeUndefined();
    expect(next.criteria).toEqual({});
    expect(next.blueprint?.version).toBe(1);
  });

  it('项目组里真跑一遍（演示 agent）：计划、验收没通过、返工、再验收通过，规划师和监工的回合单独记账', async () => {
    const svc = createService();
    try {
      const id = await svc.createGroup({
        name: '监工群',
        cwd: tempDir('ac-group-'),
        style: 'auto',
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲' },
          { id: 'b', agent: 'mock', permission: 'edit', label: '乙' },
        ],
        options: {},
        reporter: null,
        planner: { agent: 'mock', approve: false, writeDocs: false },
        supervisor: { agent: 'mock', fixRounds: 2, peekMin: 0 },
      });
      await svc.sendGroupMessage(id, '写个说明，要返工的那种');
      let events: GroupEvent[] = [];
      for (let i = 0; i < 1000; i++) {
        const d = await svc.getGroup(id);
        events = d.events;
        const ended = events.some((e) => e.type === 'group.task' && e.state !== 'start');
        const ends = events.filter((e) => e.type === 'turn.end').length;
        const starts = events.filter((e) => e.type === 'turn.start').length;
        if (d.summary.status === 'idle' && ended && ends === starts) break;
        await sleep(20);
      }
      const once = applyEvents(emptyView(id), events);
      let piecewise = applyEvents(emptyView(id), events.slice(0, Math.floor(events.length / 2)).reverse());
      piecewise = applyEvents(piecewise, events);
      expect(piecewise.items.map((i) => i.key)).toEqual(once.items.map((i) => i.key));
      expect(piecewise.criteria).toEqual(once.criteria);

      const kinds = once.items.map((i) => i.kind);
      expect(kinds.indexOf('plan')).toBeLessThan(kinds.indexOf('decision'));
      expect(kinds).toContain('blueprint');
      const acc = once.items.filter((i) => i.kind === 'acceptance') as { round: number; passed: boolean }[];
      expect(acc.map((a) => [a.round, a.passed])).toEqual([
        [1, false],
        [2, true],
      ]);
      expect(once.acceptance).toMatchObject({ round: 2, passed: true, final: true });
      // 验收通过以后所有标准都满足了
      const crit = once.plan?.spec?.criteria ?? [];
      expect(crit.length).toBeGreaterThan(0);
      for (const c of crit) expect(once.criteria[c.id]?.status).toBe('met');
      expect(once.items.filter((i) => i.kind === 'task').at(-1)).toMatchObject({ state: 'done', accepted: true });
      expect(once.stats[PLANNER_PID].turns).toBeGreaterThanOrEqual(1);
      expect(once.stats[SUPERVISOR_PID].turns).toBeGreaterThanOrEqual(2);
      expect(Object.values(once.turns).every((t) => t.state === 'ok')).toBe(true);
    } finally {
      await svc.shutdown(2000);
    }
  });
});

describe('CEO 的时间线', () => {
  const ev = (seq: number, body: Record<string, unknown>) => ({ seq, ts: seq * 1000, ...body }) as AnyEvent;
  const config = { name: '王总', agent: 'mock', hire: 'ask', maxStaff: 5, report: true };
  const events: AnyEvent[] = [
    ev(1, { type: 'ceo.config', config, reason: 'created' }),
    ev(2, { type: 'ceo.message', msgId: 'm1', text: '招个前端，建个组' }),
    ev(3, { type: 'ceo.turn', turnKey: 'p1', state: 'start', trigger: 'message', title: '招个前端，建个组' }),
    ev(4, { type: 'turn.start', turnId: 'p1.t1', pid: 'ceo', agent: 'mock', title: '招个前端，建个组', prompt: '', cwd: '/', permission: 'read' }),
    ev(5, { type: 'turn.event', turnId: 'p1.t1', pid: 'ceo', event: { type: 'text', text: '想一想', delta: true } }),
    ev(6, { type: 'turn.end', turnId: 'p1.t1', pid: 'ceo', ok: true, text: '想一想', durationMs: 5, usage: { inputTokens: 100, outputTokens: 20 } }),
    ev(7, { type: 'ceo.proposal', proposalId: 'prop1', action: 'hire', text: '招聘「小林」（前端），用 Mock', hire: { name: '小林', agent: 'mock', skills: ['React'] } }),
    ev(8, { type: 'ceo.action', action: 'create_team', ok: false, text: '组建项目组「前端组」（/x）', error: '不是你给过的文件夹' }),
    ev(9, { type: 'ceo.action', action: 'look', ok: true, text: '查看了「官网组」的情况', groupId: 'g1', detail: 'Team "官网组"' }),
    ev(10, { type: 'ceo.reply', text: '招人要你批准；组建项目组需要你给个文件夹' }),
    ev(11, { type: 'ceo.turn', turnKey: 'p1', state: 'done', trigger: 'message', title: '招个前端，建个组' }),
    ev(12, { type: 'ceo.decision', proposalId: 'prop1', approved: true, ok: true, employeeId: 'e1' }),
    ev(13, { type: 'ceo.team', groupId: 'g1', group: '官网组', msgId: 'gm1', taskId: 't1', title: '改首页', state: 'done', text: '改好了', accepted: true }),
    ev(14, { type: 'ceo.turn', turnKey: 'p2', state: 'start', trigger: 'decision', title: '你对提议的决定' }),
    ev(15, { type: 'turn.start', turnId: 'p2.t1', pid: 'ceo', agent: 'mock', title: '你对提议的决定', prompt: '', cwd: '/', permission: 'read' }),
  ];

  it('你的话、CEO 的回复、做了的事、提议和决定、项目组的结果都能归约出来，分批应用结果一样', () => {
    const v = applyEvents(emptyView('ceo'), events);
    expect(v.ceoConfig).toMatchObject({ name: '王总', hire: 'ask' });
    expect(v.items.map((it) => it.kind)).toEqual([
      'ceoConfig',
      'ceoMessage',
      'ceoTurn',
      'turn',
      'ceoProposal',
      'ceoAction',
      'ceoAction',
      'ceoReply',
      'ceoTurn',
      'ceoTeam',
      'ceoTurn',
      'turn',
    ]);
    expect(v.items[5]).toMatchObject({ kind: 'ceoAction', action: 'create_team', ok: false, error: '不是你给过的文件夹' });
    expect(v.items[6]).toMatchObject({ kind: 'ceoAction', action: 'look', ok: true, groupId: 'g1', detail: 'Team "官网组"' });
    expect(v.items[9]).toMatchObject({ kind: 'ceoTeam', group: '官网组', state: 'done', accepted: true, text: '改好了' });
    // 提议的内容和你的决定
    expect(v.proposals.prop1).toMatchObject({ action: 'hire', hire: { name: '小林' }, decision: { approved: true, ok: true, employeeId: 'e1' } });
    // 正在处理第二件事；CEO 的调用记账
    expect(v.ceoTurn).toMatchObject({ turnKey: 'p2', trigger: 'decision', startTs: 14_000 });
    expect(v.stats.ceo).toMatchObject({ turns: 1, input: 100, output: 20, running: 1 });
    expect(v.turns['p1.t1']).toMatchObject({ state: 'ok', text: '想一想' });

    // 分批（含重复）应用结果一样
    let b = emptyView('ceo');
    for (let i = 0; i < events.length; i += 4) b = applyEvents(b, events.slice(Math.max(0, i - 1), i + 4));
    expect(b.items).toEqual(v.items);
    expect(b.proposals).toEqual(v.proposals);
    expect(b.ceoTurn).toEqual(v.ceoTurn);
  });

  it('这件事结束（失败、被停止、被中断）时，还标着进行中的回合收掉', () => {
    const v = applyEvents(emptyView('ceo'), [
      ...events,
      ev(16, { type: 'ceo.turn', turnKey: 'p2', state: 'interrupted', trigger: 'decision', title: '你对提议的决定', error: 'AgentCollab 被关闭了' }),
    ]);
    expect(v.ceoTurn).toBeUndefined();
    expect(v.turns['p2.t1'].state).toBe('cancelled');
    expect(v.stats.ceo.running).toBe(0);
    expect(v.items.at(-1)).toMatchObject({ kind: 'ceoTurn', state: 'interrupted', error: 'AgentCollab 被关闭了' });
  });

  it('项目组里 CEO 代你交代的消息带着 from', () => {
    const v = applyEvents(emptyView('g'), [ev(1, { type: 'group.message', msgId: 'm1', text: '改首页', mentions: [], from: { kind: 'ceo', name: '王总' } })]);
    expect(v.items[0]).toMatchObject({ kind: 'message', text: '改首页', from: { kind: 'ceo', name: '王总' } });
  });
});
