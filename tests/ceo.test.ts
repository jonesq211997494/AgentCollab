// CEO：解析它的决定、认出你提到的文件夹；任命和设置；招人（直接招、先问你）、人数上限、名字不能和 CEO 撞上；
// 组建项目组（文件夹只能是你给过的或者已有项目组的）、调人、调整资料、解聘要你批准；
// 交给项目组的任务做完后向你汇报；查看项目组；被停止、被关掉时记下结果，重启后不重复汇报。
import { afterEach, describe, expect, it } from 'vitest';
import { mockDriver } from '../src/core/agents/mock';
import type { AgentDriver } from '../src/core/agents/types';
import { mentionedFolders, parseCeoDecision } from '../src/core/ceo';
import type { AppService } from '../src/core/service';
import { sleep } from '../src/core/util';
import type { CeoEvent, GroupEvent, PushMessage } from '../src/shared/types';
import { createService, stubDriver, tempDir } from './helpers';

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown(2000);
});

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await sleep(20);
  }
}

const ceoOf = <T extends CeoEvent['type']>(events: CeoEvent[], type: T) => events.filter((e): e is Extract<CeoEvent, { type: T }> => e.type === type);
const groupOf = <T extends GroupEvent['type']>(events: GroupEvent[], type: T) =>
  events.filter((e): e is Extract<GroupEvent, { type: T }> => e.type === type);

/** 等 CEO 处理完第 n 件事 */
function settled(svc: AppService, n: number, timeoutMs = 60_000) {
  return until(
    async () => {
      const d = await svc.getCeo();
      const ends = ceoOf(d.events, 'ceo.turn').filter((e) => e.state !== 'start');
      return ends.length >= n && d.summary.status !== 'running' ? d : undefined;
    },
    `CEO 处理完第 ${n} 件事`,
    timeoutMs,
  );
}

type Step = Record<string, unknown> | ((prompt: string) => Record<string, unknown>);

/** 照着写好的决定回复的 CEO（别的提示词交给演示 agent） */
function scripted(steps: Step[], prompts: string[] = []): AgentDriver {
  let i = 0;
  return stubDriver('codex', {
    run: async (o) => {
      if (!o.prompt.includes('## Your job as CEO')) return mockDriver.run(o);
      prompts.push(o.prompt);
      const s = steps[Math.min(i++, steps.length - 1)];
      const text = `好的。\n\n\`\`\`json\n${JSON.stringify(typeof s === 'function' ? s(o.prompt) : s)}\n\`\`\``;
      return { ok: true, text, fullText: text, sessionId: o.resumeSessionId ?? 'ceo-session' };
    },
  });
}

/** 一直不回、直到被停止的 agent */
const hanging = (id: string): AgentDriver =>
  stubDriver(id, {
    run: (o) =>
      new Promise((resolve) => {
        const stop = () => resolve({ ok: false, text: '', cancelled: true, error: '已取消' });
        if (o.signal.aborted) stop();
        else o.signal.addEventListener('abort', stop, { once: true });
      }),
  });

describe('CEO：解析决定、认出你提到的文件夹', () => {
  it('字段名宽容地认；写得不全的跳过并说明原因；一步最多 8 件事；不是对象返回空', () => {
    const d = parseCeoDecision({
      message: '好的',
      actions: [
        { action: 'Recruit', name: '小王', skills: '前端，测试', agent: 'claude' },
        { type: 'create-group', name: '官网', cwd: '/x', staff: ['E1', 'E1'] },
        { type: 'assign', team: 'T1' },
        { type: 'dance' },
        'x',
        { type: 'look' },
        { type: 'update_employee', employee: 'E1' },
      ],
    });
    expect(d?.reply).toBe('好的');
    expect(d?.actions).toEqual([
      { type: 'hire', name: '小王', skills: ['前端', '测试'], agent: 'claude' },
      { type: 'create_team', name: '官网', folder: '/x', members: ['E1'] },
    ]);
    expect(d?.skipped).toEqual([
      'assign: missing "task"',
      'unknown action type "dance"',
      'an action that is not a JSON object',
      'look: give a "team" or an "employee"',
      'update_employee: nothing to change',
    ]);
    expect(parseCeoDecision('x')).toBeNull();
    expect(parseCeoDecision({ foo: 1 })).toBeNull();
    expect(parseCeoDecision({ reply: '', actions: [] })).toEqual({ reply: '', actions: [], skipped: [] });
    const many = parseCeoDecision({ actions: Array.from({ length: 10 }, (_, i) => ({ type: 'look', team: `T${i + 1}` })) });
    expect(many?.actions).toHaveLength(8);
    expect(many?.skipped[0]).toContain('more than 8');
  });

  it('认出你话里的文件夹路径（/、~/、C:\\ 开头的），网址里的不算', () => {
    expect(mentionedFolders(['在 /home/me/app 里建组，另一个是 ~/work/site。', '看看 https://example.com/a/b 和 C:\\proj\\web，'])).toEqual([
      '/home/me/app',
      '~/work/site',
      'C:\\proj\\web',
    ]);
  });
});

describe('CEO：任命、招人、组建项目组、调人、解聘', () => {
  it('任命 CEO：要选 agent，称呼不能和员工撞上；之后员工也不能叫 CEO 的称呼', async () => {
    const svc = track(createService());
    expect((await svc.getCeo()).summary.config).toBeUndefined();
    await expect(svc.sendCeoMessage('你好')).rejects.toThrow('还没有任命 CEO');
    await expect(svc.setupCeo({ name: '老板', agent: '' } as never)).rejects.toThrow('请选择 CEO 用哪个 agent');
    await expect(svc.setupCeo({ name: '老板', agent: 'x-nope' } as never)).rejects.toThrow();
    await svc.createEmployee({ name: '小王', agent: 'claude' });
    await expect(svc.setupCeo({ name: '小王', agent: 'mock' } as never)).rejects.toThrow('已经有一个叫「小王」的员工了');
    const s = await svc.setupCeo({ name: ' 老 板 ', agent: 'mock', maxStaff: 999, hire: 'whatever' } as never);
    expect(s.config).toEqual({ name: '老 板', agent: 'mock', hire: 'auto', maxStaff: 50, report: true });
    await expect(svc.createEmployee({ name: '老 板', agent: 'claude' })).rejects.toThrow('是 CEO 的称呼');
    await expect(svc.createEmployee({ name: 'CEO', agent: 'claude' })).rejects.toThrow();
    await expect(svc.updateEmployee((await svc.listEmployees())[0].id, { name: '老 板' })).rejects.toThrow('是 CEO 的称呼');
    // 设置没变不记事件；改了记一条
    await svc.setupCeo({ name: '老 板', agent: 'mock', maxStaff: 50 } as never);
    await svc.setupCeo({ name: '老 板', agent: 'mock', maxStaff: 10, guidance: '少招人' } as never);
    const d = await svc.getCeo();
    expect(ceoOf(d.events, 'ceo.config').map((e) => e.reason)).toEqual(['created', 'updated']);
    expect(d.summary.config).toMatchObject({ maxStaff: 10, guidance: '少招人' });
  });

  it('照 CEO 的决定办事：招人（agent 写名称也认）、只能用你给过的文件夹组建项目组、调人、调整资料（技能只加不删）；没办成的告诉它，它接着想，最后回复你', async () => {
    const dir = tempDir('ac-ceo-proj-');
    const other = tempDir('ac-ceo-other-');
    const prompts: string[] = [];
    const svc = track(
      createService(tempDir('ac-data-'), {
        codex: scripted(
          [
            {
              reply: '第一步',
              actions: [
                { type: 'hire', name: '小李', title: '前端工程师', skills: ['React'], agent: 'Claude Code', reason: '缺前端' },
                { type: 'hire', name: '老板', agent: 'claude' },
                { type: 'create_team', name: '外包组', folder: other, members: ['E1'] },
                { type: 'create_team', name: '官网组', folder: dir, members: ['小李', 'E1'], lead: '小李', goal: '做官网' },
                { type: 'update_employee', employee: 'E1', title: '后端工程师', skills: ['Go', '数据库'] },
              ],
            },
            { reply: '', actions: [{ type: 'hire', name: '小张', agent: 'claude' }, { type: 'hire', name: '小赵', agent: 'claude' }] },
            { reply: '人手到上限了，官网组已经组好', actions: [{ type: 'add_to_team', team: 'T1', members: ['小张'] }, { type: 'remove_from_team', team: '官网组', member: 'E1' }] },
            { reply: '提议解聘小张', actions: [{ type: 'fire', employee: '小张', reason: '不需要了' }] },
            { reply: '好的，小张已经离开', actions: [] },
          ],
          prompts,
        ),
      }),
    );
    await svc.createEmployee({ name: '小王', agent: 'claude', skills: ['数据库'] });
    await svc.setupCeo({ name: '老板', agent: 'codex', maxStaff: 3 } as never);
    await svc.sendCeoMessage(`在 ${dir} 建一个官网组，招个前端`);
    let d = await settled(svc, 1);

    // 三步：第 1 步两件没办成（用了 CEO 的称呼、文件夹不是你给的），第 2 步人数超了，第 3 步都办成了
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('## Your job as CEO');
    expect(prompts[0]).toContain(dir);
    expect(prompts[0]).not.toContain(other);
    expect(prompts[1]).toContain('## New since your last step');
    expect(prompts[1]).toContain('FAILED');
    const acts = ceoOf(d.events, 'ceo.action');
    expect(acts.map((e) => [e.action, e.ok])).toEqual([
      ['hire', true],
      ['hire', false],
      ['create_team', false],
      ['create_team', true],
      ['update_employee', true],
      ['hire', true],
      ['hire', false],
      ['add_to_team', true],
      ['remove_from_team', true],
    ]);
    expect(acts[1].error).toContain('CEO 自己的称呼');
    expect(acts[2].error).toContain('不是你给过的文件夹');
    expect(acts[6].error).toContain('人数上限 3');
    expect(ceoOf(d.events, 'ceo.reply').map((e) => e.text)).toEqual(['人手到上限了，官网组已经组好']);

    const staff = await svc.listEmployees();
    expect(staff.map((e) => [e.name, e.agent, e.title ?? ''])).toEqual([
      ['小王', 'claude', '后端工程师'],
      ['小李', 'claude', '前端工程师'],
      ['小张', 'claude', ''],
    ]);
    expect(staff[0].skills.map((s) => s.name)).toEqual(['数据库', 'Go']);
    const groupId = acts[3].groupId!;
    const g = await svc.getGroup(groupId);
    expect(g.config).toMatchObject({ name: '官网组', cwd: dir, goal: '做官网', style: 'smart', reporter: null, planner: { agent: 'codex' }, supervisor: { agent: 'codex' } });
    expect(g.config.members.map((m) => [m.label, m.permission])).toEqual([
      ['小李', 'edit'],
      ['小张', 'edit'],
    ]);
    expect(g.config.members.find((m) => m.id === g.config.coordinator)?.label).toBe('小李');

    // 解聘一定先问你（哪怕招人可以直接招）；批准后先移出项目组再解聘
    await svc.sendCeoMessage('小张不需要了');
    d = await settled(svc, 2);
    const [p] = ceoOf(d.events, 'ceo.proposal');
    expect(p).toMatchObject({ action: 'fire', reason: '不需要了' });
    expect(p.text).toContain('官网组');
    expect(d.summary).toMatchObject({ status: 'waiting', pending: 1 });
    expect((await svc.listEmployees()).map((e) => e.name)).toContain('小张');
    await svc.decideCeoProposal(p.proposalId, true);
    d = await settled(svc, 3);
    expect(ceoOf(d.events, 'ceo.decision')[0]).toMatchObject({ approved: true, ok: true });
    expect((await svc.listEmployees()).map((e) => e.name)).toEqual(['小王', '小李']);
    expect((await svc.getGroup(groupId)).config.members.map((m) => m.label)).toEqual(['小李']);
    expect(d.summary).toMatchObject({ status: 'idle', pending: 0 });
    expect(ceoOf(d.events, 'ceo.reply').at(-1)?.text).toBe('好的，小张已经离开');
  });

  it('招人前先问你：招聘变成提议，你批准了才招，拒绝了就不招；CEO 接着回应', async () => {
    const svc = track(createService());
    await svc.setupCeo({ name: 'CEO', agent: 'mock', hire: 'ask', maxStaff: 5 } as never);
    await svc.sendCeoMessage('帮我招一个测试');
    let d = await settled(svc, 1);
    const [p] = ceoOf(d.events, 'ceo.proposal');
    expect(p).toMatchObject({ action: 'hire', hire: { name: '小测', title: '测试工程师', agent: 'claude' } });
    expect(d.summary).toMatchObject({ status: 'waiting', pending: 1 });
    expect(await svc.listEmployees()).toHaveLength(0);

    await svc.decideCeoProposal(p.proposalId, true, '可以');
    d = await settled(svc, 2);
    expect((await svc.listEmployees()).map((e) => e.name)).toEqual(['小测']);
    expect(ceoOf(d.events, 'ceo.decision')[0]).toMatchObject({ approved: true, ok: true, note: '可以' });
    expect(ceoOf(d.events, 'ceo.reply').at(-1)?.text).toContain('已经按你批准的办了');
    await expect(svc.decideCeoProposal(p.proposalId, true)).rejects.toThrow('已经处理过了');

    await svc.sendCeoMessage('再招一个');
    d = await settled(svc, 3);
    const p2 = ceoOf(d.events, 'ceo.proposal')[1];
    expect(p2.hire?.name).toBe('小测2');
    await svc.decideCeoProposal(p2.proposalId, false);
    d = await settled(svc, 4);
    expect(await svc.listEmployees()).toHaveLength(1);
    expect(ceoOf(d.events, 'ceo.decision')[1]).toMatchObject({ approved: false });
    expect(ceoOf(d.events, 'ceo.reply').at(-1)?.text).toContain('先不这么做');
    expect(d.summary).toMatchObject({ status: 'idle', pending: 0 });
  });
});

describe('CEO：把活交给项目组', () => {
  it('CEO 招人、用你给的文件夹组建项目组、派任务；项目组做完后 CEO 向你汇报（组里不再单独通知你）', async () => {
    const dir = tempDir('ac-ceo-proj-');
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    await svc.setupCeo({ name: 'CEO', agent: 'mock', maxStaff: 5 } as never);
    await svc.sendCeoMessage(`招一个测试工程师，建一个测试组在 ${dir}，把写测试的任务交给他们 @小测`);
    let d = await settled(svc, 1);
    const acts = ceoOf(d.events, 'ceo.action');
    expect(acts.map((e) => [e.action, e.ok])).toEqual([
      ['hire', true],
      ['create_team', true],
      ['assign', true],
    ]);
    const groupId = acts[2].groupId!;
    expect(acts[1].groupId).toBe(groupId);

    // 项目组做完、CEO 汇报完
    d = await settled(svc, 2, 90_000);
    const team = ceoOf(d.events, 'ceo.team');
    expect(team).toHaveLength(1);
    expect(team[0]).toMatchObject({ groupId, group: '测试组', state: 'done' });
    expect(team[0].text).toBeTruthy();
    expect(ceoOf(d.events, 'ceo.turn').filter((e) => e.state === 'start').map((e) => e.trigger)).toEqual(['message', 'team']);
    expect(ceoOf(d.events, 'ceo.reply').at(-1)?.text).toContain('「测试组」做完了');
    expect(d.summary).toMatchObject({ delegated: 0, status: 'idle', queued: 0 });

    const g = await svc.getGroup(groupId);
    const [msg] = groupOf(g.events, 'group.message');
    expect(msg.from).toEqual({ kind: 'ceo', name: 'CEO' });
    // CEO 交下来的任务不认 @：整个组来做
    expect(msg.mentions).toEqual([]);
    const [start] = groupOf(g.events, 'group.task').filter((e) => e.state === 'start');
    expect(start).toMatchObject({ kind: 'task', msgIds: [msg.msgId] });
    // 组里不单独通知「任务完成」，由 CEO 的回复通知你
    expect(pushes.some((m) => m.kind === 'groupNotice' && m.groupId === groupId && (m.level === 'done' || m.level === 'failed'))).toBe(false);
    expect(pushes.filter((m) => m.kind === 'ceoNotice' && m.level === 'reply')).toHaveLength(2);
  }, 120_000);

  it('查看项目组：CEO 先看再回复你（看到的内容记在对话里）', async () => {
    const dir = tempDir('ac-ceo-proj-');
    const svc = track(createService());
    await svc.createEmployee({ name: '小王', agent: 'claude', title: '前端工程师' });
    await svc.setupCeo({ name: 'CEO', agent: 'mock' } as never);
    await svc.sendCeoMessage(`建一个前端组在 ${dir}`);
    let d = await settled(svc, 1);
    expect(ceoOf(d.events, 'ceo.action').map((e) => [e.action, e.ok])).toEqual([['create_team', true]]);
    await svc.sendCeoMessage('前端组进展怎么样？');
    d = await settled(svc, 2);
    const look = ceoOf(d.events, 'ceo.action').find((e) => e.action === 'look');
    expect(look?.ok).toBe(true);
    expect(look?.detail).toContain('Team "前端组"');
    expect(look?.detail).toContain('小王');
    expect(d.events.filter((e) => e.type === 'turn.start' && e.pid === 'ceo')).toHaveLength(3);
    expect(ceoOf(d.events, 'ceo.reply').at(-1)?.text).toContain('我看过了');
  });

  it('项目组里点了停止：正在做的和还在排队的 CEO 任务都记为「被停止」，CEO 不接着处理', async () => {
    const dir = tempDir('ac-ceo-proj-');
    const svc = track(
      createService(tempDir('ac-data-'), {
        codex: scripted([
          {
            reply: '安排了两个任务',
            actions: [
              { type: 'create_team', name: '前端组', folder: dir, members: ['E1'] },
              { type: 'assign', team: '前端组', task: '任务一' },
              { type: 'assign', team: '前端组', task: '任务二' },
            ],
          },
        ]),
        gemini: hanging('gemini'),
      }),
    );
    await svc.createEmployee({ name: '小王', agent: 'gemini' });
    await svc.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc.sendCeoMessage(`在 ${dir} 做两件事`);
    let d = await settled(svc, 1);
    const acts = ceoOf(d.events, 'ceo.action');
    expect(acts.map((e) => e.ok)).toEqual([true, true, true]);
    expect(acts[2].text).toContain('排在后面');
    expect(d.summary.delegated).toBe(2);
    const groupId = acts[0].groupId!;
    await until(async () => (await svc.getGroup(groupId)).summary.status === 'running', '项目组开工');
    // 概况里列出交下去的任务：第一个在做，第二个排队
    d = await until(async () => {
      const x = await svc.getCeo();
      return x.summary.tasks[0]?.started ? x : undefined;
    }, '第一个任务开工');
    expect(d.summary.tasks.map((t) => [t.group, t.title, t.started])).toEqual([
      ['前端组', '任务一', true],
      ['前端组', '任务二', false],
    ]);
    await svc.cancelGroupTask(groupId);
    d = await until(async () => {
      const x = await svc.getCeo();
      return ceoOf(x.events, 'ceo.team').length >= 2 ? x : undefined;
    }, '两个任务都有结果');
    expect(ceoOf(d.events, 'ceo.team').map((e) => [e.title, e.state])).toEqual([
      ['任务一', 'cancelled'],
      ['任务二', 'cancelled'],
    ]);
    await sleep(200);
    d = await svc.getCeo();
    expect(ceoOf(d.events, 'ceo.turn').filter((e) => e.state === 'start')).toHaveLength(1);
    expect(d.summary).toMatchObject({ delegated: 0, status: 'idle' });
  });
});

describe('CEO 事项清单', () => {
  it('待办不派单，仅规划忽略执行动作，并保留回复', async () => {
    const svc = track(createService(tempDir('ac-data-'), { codex: scripted([
      { reply: '先检查再修改', actions: [{ type: 'assign', team: 'T1', task: '不应执行' }] },
    ]) }));
    await svc.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc.updateCeoBoard({ op: 'add', mode: 'draft', text: '检查\n\n修改' });
    const saved = await svc.getCeo();
    expect(saved.summary.board).toHaveLength(2);
    expect(ceoOf(saved.events, 'ceo.message')).toHaveLength(0);
    const id = saved.summary.board![0].id;
    await svc.updateCeoBoard({ op: 'plan', id });
    const result = await settled(svc, 1);
    expect(ceoOf(result.events, 'ceo.action')).toHaveLength(0);
    expect(result.summary.board![0]).toMatchObject({ note: '先检查再修改', tasks: [] });
    await svc.updateCeoBoard({ op: 'archive', id });
    await expect(svc.updateCeoBoard({ op: 'run', id })).rejects.toThrow();
  });

  it('同一事项多次分派，跟踪排队和取消，禁止重复执行和错误验收', async () => {
    const dir = tempDir('ac-ceo-proj-');
    const svc = track(createService(tempDir('ac-data-'), {
      codex: scripted([{ reply: '已分工', actions: [
        { type: 'create_team', name: '前端组', folder: dir, members: ['E1'] },
        { type: 'assign', team: '前端组', task: '分析' },
        { type: 'assign', team: '前端组', task: '修改' },
      ] }]), gemini: hanging('gemini'),
    }));
    await svc.createEmployee({ name: '小王', agent: 'gemini' });
    await svc.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc.updateCeoBoard({ op: 'add', mode: 'run', text: `在 ${dir} 修改界面` });
    await settled(svc, 1);
    const item = await until(async () => {
      const entry = (await svc.getCeo()).summary.board![0];
      return entry.tasks[0]?.state === '执行中' ? entry : undefined;
    }, '清单开始执行');
    expect(item.tasks[1].state).toBe('排队中');
    await expect(svc.updateCeoBoard({ op: 'run', id: item.id })).rejects.toThrow();
    await svc.cancelGroupTask(item.tasks[0].groupId);
    await until(async () => (await svc.getCeo()).summary.board![0].tasks.every(task => task.state === '已取消'), '清单取消');
    await expect(svc.updateCeoBoard({ op: 'accept', id: item.id })).rejects.toThrow();
  });
});

describe('CEO：处理事情时改设置', () => {
  it('CEO 正在想：不能换 agent 或模型，别的设置可以改', async () => {
    const svc = track(createService(tempDir('ac-data-'), { codex: hanging('codex') }));
    await svc.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc.sendCeoMessage('先想想');
    await until(async () => (await svc.getCeo()).summary.status === 'running', 'CEO 开始想');
    await expect(svc.setupCeo({ name: 'CEO', agent: 'mock' } as never)).rejects.toThrow(/正在处理事情/);
    await expect(svc.setupCeo({ name: 'CEO', agent: 'codex', model: 'o3' } as never)).rejects.toThrow(/正在处理事情/);
    const s = await svc.setupCeo({ name: '王总', agent: 'codex', hire: 'ask' } as never);
    expect(s.config).toMatchObject({ name: '王总', agent: 'codex', hire: 'ask' });
    await svc.cancelCeo();
    const d = await settled(svc, 1);
    expect(ceoOf(d.events, 'ceo.turn').at(-1)?.state).toBe('cancelled');
    // 停下来之后可以换
    expect((await svc.setupCeo({ name: '王总', agent: 'mock' } as never)).config?.agent).toBe('mock');
  });
});

describe('CEO：应用被关掉', () => {
  it('CEO 想到一半：重启后这件事记为「已中断」，你的话留着，下次一起看', async () => {
    const data = tempDir('ac-data-');
    const svc1 = createService(data, { codex: hanging('codex') });
    await svc1.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc1.sendCeoMessage('第一件事');
    await until(async () => (await svc1.getCeo()).events.some((e) => e.type === 'turn.start'), 'CEO 开始想');
    await svc1.shutdown(3000);
    await sleep(300);

    const prompts: string[] = [];
    const svc = track(createService(data, { codex: scripted([{ reply: '两件事都收到了', actions: [] }], prompts) }));
    let d = await svc.getCeo();
    expect(ceoOf(d.events, 'ceo.turn').map((e) => e.state)).toEqual(['start', 'interrupted']);
    expect(d.events.some((e) => e.type === 'turn.end' && e.cancelled)).toBe(true);
    expect(d.summary).toMatchObject({ status: 'idle', queued: 1 });
    await svc.sendCeoMessage('第二件事');
    d = await settled(svc, 2);
    expect(prompts[0]).toContain('第一件事');
    expect(prompts[0]).toContain('第二件事');
    expect(ceoOf(d.events, 'ceo.reply').map((e) => e.text)).toEqual(['两件事都收到了']);
    expect(d.summary.queued).toBe(0);
  });

  it('项目组在做 CEO 交下去的任务：重启后记为「已中断」，只记一次', async () => {
    const data = tempDir('ac-data-');
    const dir = tempDir('ac-ceo-proj-');
    const step = { reply: '交给前端组了', actions: [{ type: 'create_team', name: '前端组', folder: dir, members: ['E1'] }, { type: 'assign', team: '前端组', task: '做登录页' }] };
    const svc1 = createService(data, { codex: scripted([step]), gemini: hanging('gemini') });
    await svc1.createEmployee({ name: '小王', agent: 'gemini' });
    await svc1.setupCeo({ name: 'CEO', agent: 'codex' } as never);
    await svc1.sendCeoMessage(`在 ${dir} 做个登录页`);
    const d1 = await settled(svc1, 1);
    const groupId = ceoOf(d1.events, 'ceo.action')[0].groupId!;
    expect(d1.summary.delegated).toBe(1);
    await until(async () => (await svc1.getGroup(groupId)).summary.status === 'running', '项目组开工');
    await svc1.shutdown(3000);
    await sleep(300);

    const svc = track(createService(data, { codex: scripted([{ reply: '收到', actions: [] }]), gemini: hanging('gemini') }));
    const d = await svc.getCeo();
    const team = ceoOf(d.events, 'ceo.team');
    expect(team).toHaveLength(1);
    expect(team[0]).toMatchObject({ groupId, state: 'interrupted', title: '做登录页' });
    expect(d.summary.delegated).toBe(0);
    expect(ceoOf(d.events, 'ceo.turn').filter((e) => e.state === 'start')).toHaveLength(1);
  });
});
