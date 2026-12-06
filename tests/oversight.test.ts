// 规划师和监工：解析、项目组里的整个流程（规划 → 按计划安排 → 检查 → 验收 → 返工）、先问你、计划先给你过目、
// 跑偏后重新规划、问答不规划、预设流程和协同运行里的 spec 与验收、项目蓝图、写进项目文件夹、某一步做太久时看一眼
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mockDriver } from '../src/core/agents/mock';
import { RunContext } from '../src/core/engine/context';
import { git } from '../src/core/git';
import { Oversight } from '../src/core/oversight';
import { extractBlueprint, parseAcceptance, parseCheck, parsePlan, parseReview } from '../src/core/oversight/parse';
import { taskCard } from '../src/core/oversight/prompts';
import type { AppService } from '../src/core/service';
import { DEFAULT_SETTINGS } from '../src/core/store';
import { sleep } from '../src/core/util';
import { COORDINATOR_PID, REPORTER_PID } from '../src/shared/groups';
import { PLANNER_PID, SUPERVISOR_PID } from '../src/shared/oversight';
import type { GroupConfig, GroupEvent, PushMessage, RunEvent, RunEventBody } from '../src/shared/types';
import { createService, runToEnd, stubDriver, tempDir, tempRepo } from './helpers';

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown(2000);
});

function base(over: Partial<GroupConfig> = {}): GroupConfig {
  return {
    name: '测试群',
    cwd: tempDir('ac-ov-'),
    style: 'auto',
    members: [
      { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
      { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责实现' },
    ],
    options: {},
    reporter: null,
    planner: { agent: 'mock', approve: false, writeDocs: false },
    supervisor: { agent: 'mock', fixRounds: 2, peekMin: 0 },
    ...over,
  };
}

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await sleep(20);
  }
}

const ofType = <T extends GroupEvent['type']>(events: GroupEvent[], type: T) =>
  events.filter((e): e is Extract<GroupEvent, { type: T }> => e.type === type);

function taskEnded(svc: AppService, id: string, n = 1) {
  return until(async () => {
    const d = await svc.getGroup(id);
    const ends = ofType(d.events, 'group.task').filter((e) => e.state !== 'start');
    return ends.length >= n && d.summary.status === 'idle' ? d : undefined;
  }, `第 ${n} 个任务结束`);
}

/** 干活的回合（不含汇报员；员工任务后总结经验另有测试） */
const work = (ev: GroupEvent[]) => ofType(ev, 'turn.start').filter((t) => t.pid !== REPORTER_PID && !t.pid.startsWith('grow-'));

describe('解析规划师和监工的回复', () => {
  it('计划：字段名的几种写法都认，编号重排成 A1/S1 并跟着改引用，问答类只要复杂度', () => {
    const p = parsePlan({
      complexity: 'medium',
      summary: '先后端再前端',
      spec: {
        goal: '加登录',
        inScope: '登录页',
        non_goals: ['注册'],
        acceptance_criteria: ['能登录', { id: 'X9', criterion: '错误密码有提示', how: '输错一次' }],
        questions: [{ question: '要不要记住我？', blocking: true }, '用什么颜色？'],
      },
      plan: [
        { id: 'T1', task: '写接口', assignee: 'M2', covers: ['1'] },
        { id: 'T2', title: '写页面', member: '乙', after: 'T1', criteria: ['X9'], status: 'done' },
        { title: '' },
      ],
    });
    expect(p).toMatchObject({ complexity: 'standard', summary: '先后端再前端' });
    expect(p!.spec).toMatchObject({
      goal: '加登录',
      scopeIn: ['登录页'],
      scopeOut: ['注册'],
      criteria: [
        { id: 'A1', text: '能登录' },
        { id: 'A2', text: '错误密码有提示', verify: '输错一次' },
      ],
      questions: [
        { text: '要不要记住我？', blocking: true },
        { text: '用什么颜色？', blocking: false },
      ],
    });
    expect(p!.steps).toEqual([
      { id: 'S1', title: '写接口', ownerRef: 'M2', dependsOn: [], criteria: ['A1'] },
      { id: 'S2', title: '写页面', ownerRef: '乙', dependsOn: ['S1'], criteria: ['A2'], done: true },
    ]);
    expect(parsePlan({ complexity: 'trivial', summary: '直接回答' })).toEqual({ complexity: 'trivial', summary: '直接回答', steps: [] });
    expect(parsePlan({ complexity: 'huge' })).toBeNull();
    expect(parsePlan({ complexity: 'simple' })).toBeNull();
    expect(parsePlan('x')).toBeNull();
  });

  it('审查、检查、验收：认几种写法；有没满足的验收标准就不算通过；spec 里没提到的记成还看不出', () => {
    expect(parseReview({ plan_ok: false, issues: ['少了测试'], suggestions: '加一步' })).toEqual({ approved: false, issues: ['少了测试'], suggestions: '加一步' });
    expect(parseReview({ issues: [] })).toBeNull();
    expect(parseCheck({ verdict: 'off track', progress: 130, criteria: { A1: 'yes', A2: { status: 'partial', note: '一半' } }, guidance: '回到正题' })).toEqual({
      verdict: 'drifting',
      progress: 100,
      summary: '',
      issues: [],
      guidance: '回到正题',
      criteria: [
        { id: 'A1', status: 'met' },
        { id: 'A2', status: 'partial', note: '一半' },
      ],
      askUser: '',
    });
    expect(parseCheck({ satisfied: true })?.verdict).toBe('done');
    expect(parseCheck({ verdict: '?' })).toBeNull();
    const spec = [
      { id: 'A1', text: '能登录' },
      { id: 'A2', text: '有提示' },
      { id: 'A3', text: '有测试' },
    ];
    const a = parseAcceptance({ passed: true, criteria: [{ id: 'A1', status: 'pass' }, { id: 2, status: 'not met', note: '没提示' }], issues: ['小问题', { severity: 'HIGH', text: '大问题', file: 'a.ts' }] }, spec);
    expect(a).toMatchObject({
      passed: false,
      criteria: [
        { id: 'A1', text: '能登录', status: 'met' },
        { id: 'A2', text: '有提示', status: 'unmet', note: '没提示' },
        { id: 'A3', text: '有测试', status: 'unknown' },
      ],
      issues: [
        { severity: 'medium', description: '小问题' },
        { severity: 'high', description: '大问题', file: 'a.ts' },
      ],
    });
    expect(parseAcceptance({ summary: 'x' }, spec)).toBeNull();
    expect(extractBlueprint('前面\n<blueprint>\n# 旧\n</blueprint>\n<BLUEPRINT>\n# 新的\n```js\nx\n```\n</BLUEPRINT>\n```json\n{}\n```')).toBe('# 新的\n```js\nx\n```');
    expect(extractBlueprint('没有蓝图')).toBeUndefined();
  });

  it('任务卡：目标、不做的、验收标准带上监工的判断、计划里自己负责的步骤标出来、监工的提醒', () => {
    const card = taskCard(
      {
        version: 2,
        complexity: 'standard',
        summary: '',
        spec: {
          goal: '加登录',
          scopeIn: [],
          scopeOut: ['注册'],
          requirements: [],
          criteria: [
            { id: 'A1', text: '能登录' },
            { id: 'A2', text: '有提示' },
          ],
          constraints: ['别动数据库'],
          assumptions: [],
          risks: [],
          questions: [],
        },
        steps: [{ id: 'S1', title: '写页面', owner: 'b', ownerName: '乙', dependsOn: [], criteria: ['A1'] }],
      },
      new Map([['A2', { id: 'A2', status: 'partial', note: '只有一半' }]]),
      { me: 'b', guidance: '先把 A2 补完' },
    );
    expect(card).toContain('## Task card');
    expect(card).toContain('Goal: 加登录');
    expect(card).toContain('Out of scope (do NOT do): 注册');
    expect(card).toContain('- [ ] A1 能登录');
    expect(card).toContain('- [~] A2 有提示 (partial: 只有一半)');
    expect(card).toContain('- S1 写页面 — 乙 (you) — covers A1');
    expect(card).toContain('Constraints: 别动数据库');
    expect(card).toContain("Supervisor's latest guidance: 先把 A2 补完");
    expect(taskCard(undefined, new Map())).toBe('');
  });
});

describe('项目组里的规划师和监工', () => {
  it('规划 → 主持按计划安排 → 监工验收通过；蓝图记下来；任务卡发给主持和成员；任务结束标明验收通过', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '帮我整理项目的说明文档');
    const d = await taskEnded(svc, id);
    const ev = d.events;

    const turns = work(ev);
    expect(turns.map((t) => [t.pid, t.title])).toEqual([
      [PLANNER_PID, '制定 spec 和计划'],
      [COORDINATOR_PID, '安排第 1 步'],
      ['b', '按你的职责处理用户的要求，完成后在组里说明结果。'],
      [COORDINATOR_PID, '安排第 2 步'],
      [SUPERVISOR_PID, '验收（第 1 轮）'],
    ]);
    expect(turns[0].permission).toBe('read');
    expect(turns[4].permission).toBe('read');
    expect(turns[0].prompt).toContain('You are the **planner (规划师)** of the AI agent work group "测试群"');
    expect(turns[0].prompt).toContain('- M2 · 乙');
    expect(turns[0].prompt).toContain('帮我整理项目的说明文档');

    const plans = ofType(ev, 'plan');
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ version: 1, reason: 'initial', complexity: 'standard' });
    // 计划里写的 M2 认成了成员 b
    expect(plans[0].steps.map((s) => [s.id, s.owner, s.ownerName])).toEqual([
      ['S1', 'b', '乙'],
      ['S2', 'b', '乙'],
    ]);
    expect(plans[0].spec?.criteria.map((c) => c.id)).toEqual(['A1', 'A2']);

    // 主持和成员的提示词里都有任务卡；成员负责的步骤标了 (you)
    expect(turns[1].prompt).toContain('## Task card');
    expect(turns[1].prompt).toContain('The planner has made a spec and a plan');
    expect(turns[1].prompt).toContain('A supervisor (监工) watches the work');
    expect(turns[2].prompt).toContain('- S1 实现主要部分 — 乙 (you)');
    // 计划也发到了组里，主持看得到
    expect(turns[1].prompt).toContain('**[规划师 (planner)]** Plan v1 (standard)');

    const acc = ofType(ev, 'acceptance');
    expect(acc).toHaveLength(1);
    expect(acc[0]).toMatchObject({ round: 1, passed: true, final: true });
    expect(acc[0].criteria.map((c) => [c.id, c.status])).toEqual([
      ['A1', 'met'],
      ['A2', 'met'],
    ]);
    expect(turns[4].prompt).toContain('Acceptance check, round 1');
    expect(turns[4].prompt).toContain("The team's closing summary");
    expect(ofType(ev, 'group.decision').map((x) => [x.action, x.say])).toEqual([
      ['assign', '我先把工作分给大家。'],
      ['finish', '做完了，交给监工验收。'],
    ]);
    expect(ofType(ev, 'result').map((r) => r.title)).toEqual(['任务总结']);
    expect(ofType(ev, 'group.task').map((t) => [t.state, t.accepted])).toEqual([
      ['start', undefined],
      ['done', true],
    ]);

    // 第一次规划时写了蓝图
    expect(ofType(ev, 'group.blueprint')).toEqual([expect.objectContaining({ version: 1, by: 'planner', markdown: expect.stringContaining('# 项目蓝图') })]);
    expect(d.blueprint).toMatchObject({ version: 1, by: 'planner' });
    expect(d.summary.planner).toEqual({ agent: 'mock', name: '演示 Agent' });
    expect(d.summary.supervisor).toEqual({ agent: 'mock', name: '演示 Agent' });

    // 第二个任务：规划师接着自己的会话，提示词里带着现在的蓝图（不再是「还没有」）
    await svc.sendGroupMessage(id, '再补一个简单的更新日志');
    const d2 = await taskEnded(svc, id, 2);
    const second = work(d2.events).filter((t) => t.turnId.startsWith('k2.'));
    expect(second[0].pid).toBe(PLANNER_PID);
    expect(second[0].prompt).not.toContain('You are the **planner');
    expect(second[0].prompt).toContain('## Project blueprint (current)\n# 项目蓝图');
    // 简单的任务：不检查，直接验收
    expect(ofType(d2.events, 'plan')[1]).toMatchObject({ complexity: 'simple' });
    expect(second.map((t) => t.pid)).toEqual([PLANNER_PID, COORDINATOR_PID, 'b', COORDINATOR_PID, SUPERVISOR_PID]);
  });

  it('验收没通过：差的地方发到组里，主持安排返工，第二轮验收通过', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '写个说明，要返工的那种');
    const d = await taskEnded(svc, id);
    const ev = d.events;
    const acc = ofType(ev, 'acceptance');
    expect(acc.map((a) => [a.round, a.passed, a.final])).toEqual([
      [1, false, false],
      [2, true, true],
    ]);
    expect(acc[0].criteria.find((c) => c.id === 'A2')).toMatchObject({ status: 'unmet', note: '没有找到说明文件' });
    const decisions = ofType(ev, 'group.decision').map((x) => x.action);
    expect(decisions).toEqual(['assign', 'finish', 'assign', 'finish']);
    const coord = work(ev).filter((t) => t.pid === COORDINATOR_PID);
    // 返工那一步主持看到了监工列出的差距
    expect(coord[2].prompt).toContain('Acceptance round 1: NOT passed');
    expect(coord[2].prompt).toContain('A2 (unmet) 有测试和说明');
    // 中等复杂度：第二步做完检查一次进展
    expect(ofType(ev, 'supervise').map((s) => [s.kind, s.verdict])).toEqual([['checkpoint', 'on_track']]);
    expect(ofType(ev, 'group.task').at(-1)).toMatchObject({ state: 'done', accepted: true });
    expect(ofType(ev, 'result')).toHaveLength(1);
  });

  it('返工轮数用完还没通过：任务结束但标明验收没通过，监工提醒你，不发「任务完成」', async () => {
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(base({ supervisor: { agent: 'mock', fixRounds: 0, peekMin: 0 } }));
    await svc.sendGroupMessage(id, '写个说明，要返工的那种');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'acceptance').map((a) => [a.round, a.passed, a.final])).toEqual([[1, false, true]]);
    expect(ofType(d.events, 'group.task').at(-1)).toMatchObject({ state: 'done', accepted: false });
    const notices = pushes.filter((p): p is Extract<PushMessage, { kind: 'groupNotice' }> => p.kind === 'groupNotice');
    expect(notices.map((n) => n.level)).toEqual(['alert']);
    expect(notices[0].title).toBe('「测试群」监工提醒');
    expect(notices[0].body).toContain('验收没有通过');
    expect(d.summary.preview).toContain('验收没通过');
  });

  it('复杂的任务：监工先审计划，每步检查；连续跑偏就请规划师重新规划，之后回到正轨', async () => {
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '这是个复杂的任务，演示跑偏');
    const d = await taskEnded(svc, id);
    const ev = d.events;
    const sup = ofType(ev, 'supervise');
    expect(sup.map((s) => [s.kind, s.verdict, s.stall])).toEqual([
      ['review', 'approved', undefined],
      ['checkpoint', 'drifting', 1],
      ['checkpoint', 'drifting', 2],
      ['checkpoint', 'on_track', 0],
    ]);
    expect(ofType(ev, 'plan').map((p) => [p.version, p.reason, p.complexity])).toEqual([
      [1, 'initial', 'complex'],
      [2, 'replan', 'complex'],
    ]);
    const replan = work(ev).find((t) => t.title === '重新规划');
    expect(replan?.prompt).toContain('stalled or drifting');
    expect(ofType(ev, 'plan')[1].spec?.goal).toContain('纠偏');
    // 跑偏时提醒了你（两分钟内只弹一次由主进程管，这里两次都推送）
    expect(pushes.filter((p) => p.kind === 'groupNotice' && p.level === 'alert')).toHaveLength(2);
    expect(ofType(ev, 'group.task').at(-1)).toMatchObject({ state: 'done', accepted: true });
  });

  it('规划师有必须先弄清楚的问题：在组里问你，你的回复就是回答，然后按回答完善计划', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '加个导出功能，先确认需求');
    await until(async () => (await svc.getGroup(id)).summary.status === 'waiting', '等你回答规划师');
    const mid = await svc.getGroup(id);
    expect(ofType(mid.events, 'plan')[0].spec?.questions).toEqual([{ text: '这次的改动要兼容旧版本吗？', blocking: true }]);
    expect(ofType(mid.events, 'note').at(-1)?.text).toContain('规划师有问题要先问你');
    await svc.sendGroupMessage(id, '要兼容旧版本');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'plan').map((p) => p.reason)).toEqual(['initial', 'answers']);
    const revise = work(d.events).find((t) => t.title === '按你的回答完善计划');
    expect(revise?.prompt).toContain('要兼容旧版本');
    expect(ofType(d.events, 'group.task').at(-1)).toMatchObject({ state: 'done', accepted: true });
    // 回答规划师的话没有另起一个任务
    expect(ofType(d.events, 'group.task')).toHaveLength(2);
  });

  it('计划先给你过目：按你的意见改了再确认；取消就不做了', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base({ planner: { agent: 'mock', approve: true, writeDocs: false } }));
    await svc.sendGroupMessage(id, '加个导出功能');
    const ask1 = await until(async () => ofType((await svc.getGroup(id)).events, 'ask')[0], '确认计划');
    expect(ask1.question).toContain('规划师定好了计划');
    expect(ask1.detail).toContain('**验收标准**');
    await svc.answerGroup(id, ask1.askId, 'revise', '再加一条：要有进度条');
    const ask2 = await until(async () => ofType((await svc.getGroup(id)).events, 'ask')[1], '再次确认');
    await svc.answerGroup(id, ask2.askId, 'go', '记得写注释');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'plan').map((p) => p.reason)).toEqual(['initial', 'user']);
    expect(work(d.events).find((t) => t.title === '按你的意见修改计划')?.prompt).toContain('要有进度条');
    // 开工时补充的要求进了任务卡
    expect(work(d.events).find((t) => t.pid === COORDINATOR_PID)?.prompt).toContain("User's extra instruction: 记得写注释");

    await svc.sendGroupMessage(id, '再加个导入功能');
    const ask3 = await until(async () => ofType((await svc.getGroup(id)).events, 'ask')[2], '第二个任务确认计划');
    await svc.answerGroup(id, ask3.askId, 'cancel');
    const d2 = await taskEnded(svc, id, 2);
    expect(ofType(d2.events, 'group.task').at(-1)).toMatchObject({ state: 'cancelled' });
  });

  it('只是问个问题：规划师判断不用计划，主持直接回答，不检查也不验收', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '请问这个项目用的什么框架？');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'plan')).toEqual([expect.objectContaining({ complexity: 'trivial', steps: [] })]);
    expect(work(d.events).some((t) => t.pid === SUPERVISOR_PID)).toBe(false);
    expect(ofType(d.events, 'acceptance')).toEqual([]);
    expect(ofType(d.events, 'group.task').at(-1)).toEqual(expect.not.objectContaining({ accepted: expect.anything() }));
    expect(ofType(d.events, 'group.decision').at(-1)).toMatchObject({ action: 'finish' });
    expect(ofType(d.events, 'group.decision').at(-1)?.say).toBeUndefined();
  });

  it('预设流程（流水线）：spec 附在任务后面；没通过验收由实现者返工', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(
      base({
        style: 'pipeline',
        options: { approvePlan: false, maxRounds: 3 },
        members: [
          { id: 'p', agent: 'mock', permission: 'read', role: 'planner' },
          { id: 'i', agent: 'claude', permission: 'edit', role: 'implementer' },
          { id: 'r', agent: 'codex', permission: 'read', role: 'reviewer' },
        ],
      }),
    );
    await svc.sendGroupMessage(id, '加个导出功能，要返工的那种');
    const d = await taskEnded(svc, id);
    const turns = work(d.events);
    expect(turns[0].pid).toBe(PLANNER_PID);
    // 流水线自己的规划者看到了规划师的 spec，负责人写的角色认成了成员
    const own = turns.find((t) => t.pid === 'p');
    expect(own?.prompt).toContain('**Spec (written by the planner for this task — follow it):**');
    expect(own?.prompt).toContain('Acceptance criteria (a supervisor will verify these at the end):');
    expect(ofType(d.events, 'plan')[0].steps[0]).toMatchObject({ owner: 'p' });
    expect(ofType(d.events, 'acceptance').map((a) => [a.round, a.passed, a.final])).toEqual([
      [1, false, false],
      [2, true, true],
    ]);
    const fix = turns.find((t) => t.title === '按验收意见返工（第 1 轮）');
    expect(fix?.pid).toBe('i');
    expect(fix?.prompt).toContain('A2 (unmet)');
    expect(ofType(d.events, 'phase').map((p) => p.title)).toContain('验收');
    expect(ofType(d.events, 'group.task').at(-1)).toMatchObject({ state: 'done', accepted: true });
  });

  it('项目蓝图：你改的记下来（重启后还在），规划师下次规划时以你改的为准', async () => {
    const dataDir = tempDir('ac-data-');
    const svc = track(createService(dataDir));
    const id = await svc.createGroup(base());
    const bp = await svc.saveGroupBlueprint(id, '# 我的蓝图\n\n- 只做命令行工具');
    expect(bp).toMatchObject({ version: 1, by: 'user', markdown: '# 我的蓝图\n\n- 只做命令行工具' });
    // 内容没变不算一个新版本
    expect((await svc.saveGroupBlueprint(id, '# 我的蓝图\n\n- 只做命令行工具')).version).toBe(1);
    await expect(svc.saveGroupBlueprint(id, 'x'.repeat(20_001))).rejects.toThrow('蓝图太长了');
    await svc.shutdown(2000);
    services.splice(services.indexOf(svc), 1);

    const svc2 = track(createService(dataDir));
    const d = await svc2.getGroup(id);
    expect(d.blueprint).toMatchObject({ version: 1, by: 'user' });
    expect(ofType(d.events, 'group.blueprint').map((e) => e.by)).toEqual(['user']);
    await svc2.sendGroupMessage(id, '加个参数');
    const d2 = await taskEnded(svc2, id);
    const planner = work(d2.events).find((t) => t.pid === PLANNER_PID);
    expect(planner?.prompt).toContain('# 我的蓝图');
    // 已经有蓝图了，演示规划师不再写新的
    expect(d2.blueprint?.version).toBe(1);
  });

  it('写进项目文件夹：.agentcollab/ 里有 spec 和蓝图，git 里忽略它（只在本机）', async () => {
    const cwd = await tempRepo();
    const svc = track(createService());
    const id = await svc.createGroup(base({ cwd, planner: { agent: 'mock', approve: false, writeDocs: true } }));
    await svc.sendGroupMessage(id, '整理文档');
    await taskEnded(svc, id);
    const spec = readFileSync(join(cwd, '.agentcollab', 'spec.md'), 'utf8');
    expect(spec).toContain('# 当前任务的 spec 和计划');
    expect(spec).toContain('整理文档');
    expect(spec).toContain('✅ A1');
    expect(spec).toContain('## 验收\n\n通过');
    await until(() => existsSync(join(cwd, '.agentcollab', 'blueprint.md')), '蓝图文件');
    expect(readFileSync(join(cwd, '.agentcollab', 'blueprint.md'), 'utf8')).toContain('# 项目蓝图');
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toContain('.agentcollab/');
    const status = await git(cwd, ['status', '--porcelain', '--untracked-files=all']);
    expect(status.stdout).not.toContain('.agentcollab');
  });

  it('设置检查：返工轮数限制在范围内，agent 要存在，成员不能叫「监工」', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base({ supervisor: { agent: 'mock', fixRounds: 9, peekMin: -3, checkCommand: '  npm test  ' } }));
    const d = await svc.getGroup(id);
    expect(d.config.supervisor).toEqual({ agent: 'mock', fixRounds: 5, peekMin: 0, checkCommand: 'npm test' });
    expect(d.config.planner).toEqual({ agent: 'mock', approve: false, writeDocs: false });
    await expect(svc.createGroup(base({ planner: { agent: 'nope', approve: false, writeDocs: false } }))).rejects.toThrow('规划师');
    await expect(
      svc.createGroup(base({ members: [{ id: 'a', agent: 'mock', permission: 'read', label: '监工' }] })),
    ).rejects.toThrow('这是规划师、监工或记录员的称呼');
    await expect(
      svc.createGroup(base({ members: [{ id: 'a', agent: 'mock', permission: 'read', label: '记录员' }] })),
    ).rejects.toThrow('这是规划师、监工或记录员的称呼');
    const none = await svc.createGroup(base({ planner: null, supervisor: null }));
    expect((await svc.getGroup(none)).config).toMatchObject({ planner: null, supervisor: null });
  });
});

describe('协同运行里的规划师和监工', () => {
  it('流水线：先规划，spec 发给各个角色；监工按 spec 验收，没通过由实现者返工', async () => {
    const svc = track(createService());
    const cwd = tempDir('ac-ov-run-');
    const { summary, events } = await runToEnd(svc, {
      task: '加个导出功能，要返工的那种',
      mode: 'pipeline',
      cwd,
      participants: [
        { id: 'p1', role: 'planner', agent: 'mock', permission: 'read' },
        { id: 'p2', role: 'implementer', agent: 'mock', permission: 'edit' },
        { id: 'p3', role: 'reviewer', agent: 'mock', permission: 'read' },
      ],
      options: { approvePlan: false },
      planner: { agent: 'mock', approve: false, writeDocs: false },
      supervisor: { agent: 'mock', fixRounds: 1, peekMin: 0, checkCommand: 'node -e "process.exit(0)"' },
    });
    expect(summary.status).toBe('done');
    const starts = events.filter((e): e is Extract<RunEvent, { type: 'turn.start' }> => e.type === 'turn.start');
    expect(starts[0]).toMatchObject({ pid: PLANNER_PID, title: '制定 spec 和计划' });
    expect(starts[0].prompt).toContain('a team of AI agents working in the "流水线" collaboration mode');
    expect(starts[0].prompt).toContain('one of the roles in the flow (planner, implementer, reviewer)');
    expect(starts.find((t) => t.pid === 'p1')?.prompt).toContain('**Spec (written by the planner for this task — follow it):**');
    const acc = events.filter((e) => e.type === 'acceptance');
    expect(acc.map((a) => a.type === 'acceptance' && [a.round, a.passed, a.final, a.check?.ok])).toEqual([
      [1, false, false, true],
      [2, true, true, true],
    ]);
    expect(starts.find((t) => t.title === '按验收意见返工（第 1 轮）')?.pid).toBe('p2');
    expect(events.filter((e) => e.type === 'check').map((c) => c.type === 'check' && c.label)).toEqual(['验收前检查（第 1 轮）', '验收前检查（第 2 轮）']);
  });

  it('跑偏时：监工的提醒附在之后发给成员的提示词后面；讨论类模式没有返工的人，只报告', async () => {
    const svc = track(createService());
    const { events } = await runToEnd(svc, {
      task: '讨论一下方案，演示跑偏，要返工的那种',
      mode: 'council',
      cwd: tempDir('ac-ov-run-'),
      participants: [
        { id: 'm1', role: 'member', agent: 'mock', permission: 'read' },
        { id: 'm2', role: 'member', agent: 'mock', permission: 'read' },
        { id: 'c', role: 'chair', agent: 'mock', permission: 'read' },
      ],
      options: {},
      planner: { agent: 'mock', approve: false, writeDocs: false },
      supervisor: { agent: 'mock', fixRounds: 2, peekMin: 0 },
    });
    const drift = events.find((e) => e.type === 'supervise' && e.verdict === 'drifting');
    expect(drift).toBeTruthy();
    const after = events.filter((e) => e.type === 'turn.start' && e.seq > drift!.seq && e.pid !== SUPERVISOR_PID && e.pid !== PLANNER_PID);
    for (const t of after) expect(t.type === 'turn.start' && t.prompt).toContain('## Note from the supervisor');
    const acc = events.filter((e) => e.type === 'acceptance');
    expect(acc.map((a) => a.type === 'acceptance' && [a.round, a.passed, a.final])).toEqual([[1, false, true]]);
    expect(events.some((e) => e.type === 'note' && e.text.includes('没有能改文件的角色'))).toBe(true);
  });

  it('没有设置规划师和监工：和以前一样直接跑', async () => {
    const svc = track(createService());
    const { events } = await runToEnd(svc, {
      task: '讨论一下方案',
      mode: 'council',
      cwd: tempDir('ac-ov-run-'),
      participants: [
        { id: 'm1', role: 'member', agent: 'mock', permission: 'read' },
        { id: 'm2', role: 'member', agent: 'mock', permission: 'read' },
        { id: 'c', role: 'chair', agent: 'mock', permission: 'read' },
      ],
      options: {},
    });
    expect(events.some((e) => e.type === 'plan' || e.type === 'supervise' || e.type === 'acceptance')).toBe(false);
  });
});

describe('某一步做得太久', () => {
  it('监工定时去看一眼（不打断），结论记成 peek', async () => {
    const emitted: RunEventBody[] = [];
    const controller = new AbortController();
    const slow = stubDriver('claude', {
      run: async (o) => {
        o.onEvent({ type: 'tool', id: 'x1', name: 'Edit', kind: 'edit', title: '修改 a.ts', status: 'done' });
        await sleep(900, o.signal);
        return { ok: true, text: '做完了', sessionId: 's1' };
      },
    });
    const ctx = new RunContext({
      runId: 'r1',
      config: { task: '慢慢做', mode: 'group', cwd: tempDir('ac-ov-peek-'), participants: [{ id: 'w', role: '成员', agent: 'claude', permission: 'edit', label: '慢工' }], options: {} },
      settings: { ...structuredClone(DEFAULT_SETTINGS), nativeAgents: ['claude'] },
      env: process.env,
      drivers: { claude: slow, mock: mockDriver },
      agentStatus: () => undefined,
      emit: (e) => emitted.push(e),
      signal: controller.signal,
      worktreeBase: tempDir('ac-ov-wt-'),
      waitAnswer: () => new Promise(() => undefined),
    });
    const ov = new Oversight(ctx, { supervisor: { agent: 'mock', fixRounds: 0, peekMin: 0.005 } }, {
      env: () => ({ where: 'a test team', team: '- 慢工', style: 'test', ownerHint: 'a member', cwd: ctx.cwd, language: 'Chinese', task: ctx.task }),
      askUser: async () => '',
      resolveOwner: () => undefined,
      steer: 'prompt',
    });
    await ov.prepare();
    const t = await ctx.ask(ctx.participants[0], '做', { title: '很慢的一步' });
    await ov.idle();
    ov.dispose();
    expect(t.ok).toBe(true);
    const peeks = emitted.filter((e): e is Extract<RunEventBody, { type: 'supervise' }> => e.type === 'supervise' && e.kind === 'peek');
    expect(peeks.length).toBeGreaterThanOrEqual(1);
    const peekTurn = emitted.find((e) => e.type === 'turn.start' && e.pid === SUPERVISOR_PID);
    expect(peekTurn?.type === 'turn.start' && peekTurn.title).toBe('看一眼进展');
    expect(peekTurn?.type === 'turn.start' && peekTurn.prompt).toContain('慢工 has been working on "很慢的一步"');
    expect(peekTurn?.type === 'turn.start' && peekTurn.prompt).toContain('修改 a.ts');
  });
});
