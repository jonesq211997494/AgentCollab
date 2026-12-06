// 员工和项目组：技能等级、推荐人选、能用哪些协同方式、按专长分角色、员工名册的存储、
// 智能选择协同方式、你指定这次的方式、任务后员工总结经验、带着经验干活、以前的成员自动建档。
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppService } from '../src/core/service';
import { EmployeeStore, parseChoice, parseGrowth, rankNotes, resolveStyle } from '../src/core/staff';
import { sleep } from '../src/core/util';
import { assignRoles, bestRole, checkRoles, feasibleStyles, roleCandidate, styleBlocker } from '../src/shared/groups';
import { MODE_MAP } from '../src/shared/modes';
import { defaultGrowthSettings, focusOf, nextLevel, normalizeGrowthSettings, rankStaff, skillLevel, staffLine } from '../src/shared/staff';
import type { Employee, GroupConfig, GroupEvent, PushMessage } from '../src/shared/types';
import { createService, tempDir } from './helpers';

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

const ofType = <T extends GroupEvent['type']>(events: GroupEvent[], type: T) =>
  events.filter((e): e is Extract<GroupEvent, { type: T }> => e.type === type);

function taskEnded(svc: AppService, id: string, n = 1) {
  return until(async () => {
    const d = await svc.getGroup(id);
    const ends = ofType(d.events, 'group.task').filter((e) => e.state !== 'start');
    return ends.length >= n && d.summary.status === 'idle' ? d : undefined;
  }, `第 ${n} 个任务结束`);
}

const emp = (id: string, name: string, o: Partial<Employee> = {}): Employee => ({
  id,
  name,
  agent: 'mock',
  skills: [],
  notes: [],
  nextNote: 1,
  tasks: 0,
  createdAt: 1,
  updatedAt: 1,
  ...o,
});

describe('员工：技能等级、主攻方向、推荐人选', () => {
  it('技能按做过的任务数升级：入门 0、熟练 3、精通 8、专家 16；主攻方向没填就看练得最多的', () => {
    expect([0, 2, 3, 7, 8, 16, 99].map((x) => skillLevel(x).label)).toEqual(['入门', '入门', '熟练', '熟练', '精通', '专家', '专家']);
    expect(nextLevel(1)).toEqual({ label: '熟练', need: 2 });
    expect(nextLevel(16)).toBeUndefined();
    expect(focusOf({ focus: ' 前端 ', skills: [] })).toEqual({ text: '前端', auto: false });
    expect(focusOf({ skills: [{ name: '测试', xp: 2, lastAt: 1 }] })).toBeUndefined();
    expect(focusOf({ skills: [{ name: '测试', xp: 2, lastAt: 1 }, { name: '后端', xp: 3, lastAt: 1 }] })).toEqual({ text: '后端', auto: true });
    expect(staffLine({ title: '后端工程师', skills: [{ name: '数据库', xp: 9, lastAt: 1 }] })).toBe('后端工程师 · focus: 数据库 · skills: 数据库 (proficient, 9 tasks)');
    expect(staffLine({ skills: [] })).toBe('');
    expect(normalizeGrowthSettings({ learn: false, perTask: 99 })).toEqual({ learn: false, use: true, perTask: 10 });
    expect(normalizeGrowthSettings('x')).toEqual(defaultGrowthSettings());
  });

  it('按项目的需要推荐人选：技能、主攻、岗位对得上的在前，可以排除已经在组里的', () => {
    const staff = [
      emp('e1', '小王', { title: '前端工程师', skills: [{ name: 'React 前端', xp: 9, lastAt: 1 }] }),
      emp('e2', '小李', { focus: '测试', skills: [{ name: '测试', xp: 4, lastAt: 1 }] }),
      emp('e3', '新人'),
    ];
    const r = rankStaff(staff, '给登录页补上单元测试');
    expect(r[0].employee.id).toBe('e2');
    expect(r[0].reasons.some((x) => x.includes('测试'))).toBe(true);
    expect(rankStaff(staff, '改一下 React 前端的样式')[0].employee.id).toBe('e1');
    expect(rankStaff(staff, 'x', { exclude: new Set(['e1', 'e2']) }).map((x) => x.employee.id)).toEqual(['e3']);
  });
});

describe('协同方式：能用哪些、按专长分角色', () => {
  const read = { permission: 'read' as const };
  const edit = { permission: 'edit' as const };

  it('人手不够、要改文件的角色没人能改、没填测试命令、不是 git 仓库的方式用不了；自主协同总能用', () => {
    expect(feasibleStyles([edit])).toEqual(['auto']);
    expect(feasibleStyles([read, read])).toEqual(['auto']);
    const three = feasibleStyles([read, read, read]);
    expect(three).toEqual(['auto', 'roundtable', 'council', 'debate', 'review']);
    expect(feasibleStyles([edit, edit, read])).toContain('pipeline');
    expect(feasibleStyles([edit, edit, read])).not.toContain('tdd');
    expect(feasibleStyles([edit, edit, read], { commands: { testCommand: 'npm test' } })).toContain('tdd');
    expect(feasibleStyles([edit, edit, read], { git: false })).not.toContain('arena');
    expect(feasibleStyles([edit, edit, read], { git: true })).toContain('arena');
    expect(styleBlocker(MODE_MAP.pipeline, [read, read, read])).toMatchObject({ code: 'people' });
    expect(styleBlocker(MODE_MAP.tdd, [edit, edit])).toMatchObject({ code: 'command', text: '「测试驱动结对」要先在项目组设置里填测试命令' });
  });

  it('分角色：要改文件的角色先挑能改文件的，按岗位和技能挑最对得上的；多出来的人进人数可多可少的角色', () => {
    const cands = [
      { id: 'a', permission: 'read' as const, profile: '架构师 方案规划', xp: 5 },
      { id: 'b', permission: 'edit' as const, profile: '后端开发', xp: 3 },
      { id: 'c', permission: 'read' as const, profile: '代码评审 安全', xp: 4 },
      { id: 'd', permission: 'read' as const, profile: '', xp: 0 },
    ];
    const roles = assignRoles(MODE_MAP.pipeline, cands)!;
    expect(roles).toEqual({ b: 'implementer', a: 'planner', c: 'reviewer', d: 'reviewer' });
    expect(checkRoles(MODE_MAP.pipeline, roles, cands)).toBeUndefined();
    expect(checkRoles(MODE_MAP.pipeline, { a: 'implementer', b: 'planner', c: 'reviewer' }, cands)).toContain('read-only');
    expect(checkRoles(MODE_MAP.pipeline, { a: 'planner', b: 'implementer' }, cands)).toContain('reviewer needs');
    expect(assignRoles(MODE_MAP.pipeline, cands.filter((c) => c.permission === 'read'))).toBeNull();
    // 辩论三个角色各一人：第 4 个人这次旁听
    expect(Object.keys(assignRoles(MODE_MAP.debate, cands)!)).toHaveLength(3);
  });

  it('拉人进组时挑最对口的角色：岗位、主攻、介绍、职责、技能都算；要改文件的角色只给能改文件的人', () => {
    const skill = (name: string, xp: number) => ({ name, xp, lastAt: 1 });
    const reviewerish = roleCandidate(
      { id: 'x', permission: 'read', duty: '把好质量关' },
      { title: '代码评审', focus: 'Security', intro: '', skills: [skill('后端开发', 4), skill('文档', 2)] },
    );
    expect(reviewerish).toEqual({ id: 'x', permission: 'read', profile: '代码评审 security 把好质量关 后端开发 文档', xp: 6 });
    // 没有员工档案（以前的成员）：只看职责，经验算 0
    expect(roleCandidate({ id: 'y', permission: 'edit' })).toEqual({ id: 'y', permission: 'edit', profile: '', xp: 0 });

    const pipeline = MODE_MAP.pipeline.roles;
    expect(bestRole(reviewerish, pipeline)?.key).toBe('reviewer');
    // 只读的人哪怕技能对口也不当实现者
    const readDev = roleCandidate({ id: 'z', permission: 'read' }, { title: '后端开发', skills: [] });
    expect(bestRole(readDev, pipeline.filter((r) => r.key === 'implementer'))).toBeUndefined();
    expect(bestRole(readDev, pipeline)?.key).not.toBe('implementer');
    // 能改文件的开发：实现者；岗位是架构的：规划者
    expect(bestRole(roleCandidate({ id: 'd', permission: 'edit' }, { title: '全栈工程师', skills: [] }), pipeline)?.key).toBe('implementer');
    expect(bestRole(roleCandidate({ id: 'p', permission: 'read' }, { title: '架构师', skills: [] }), pipeline)?.key).toBe('planner');
    expect(bestRole(reviewerish, [])).toBeUndefined();
  });

  it('解析负责人的选择：方式要在这次能用的里面；角色认编号和称呼、英文和中文名；分错了交给程序重新分', () => {
    const members = [
      { id: 'a', permission: 'read' as const },
      { id: 'b', permission: 'edit' as const },
      { id: 'c', permission: 'read' as const },
    ];
    const names: Record<string, string> = { a: '甲', b: '乙', c: '丙' };
    const resolveMember = (ref: string) => {
      const m = /^M(\d)$/.exec(ref);
      return m ? members[Number(m[1]) - 1]?.id : Object.keys(names).find((k) => names[k] === ref);
    };
    const feasible = ['auto', 'pipeline', 'review'] as const;
    const o = { feasible: [...feasible], members, resolveMember };
    expect(resolveStyle('流水线')).toBe('pipeline');
    expect(resolveStyle('Self-organized')).toBe('auto');
    expect(parseChoice({ style: 'auto', reason: '开放的要求' }, o)).toEqual({ style: 'auto', reason: '开放的要求' });
    expect(parseChoice({ style: 'debate' }, o)).toBeNull();
    expect(parseChoice({ style: 'nope' }, o)).toBeNull();
    expect(parseChoice({ style: 'pipeline', roles: { M1: '规划者', 乙: 'implementer', M3: 'reviewer' }, reason: 'r' }, o)).toEqual({
      style: 'pipeline',
      reason: 'r',
      roles: { a: 'planner', b: 'implementer', c: 'reviewer' },
    });
    expect(parseChoice({ style: 'pipeline', roles: { M1: 'implementer', M2: 'planner', M3: 'reviewer' } }, o)?.rolesProblem).toContain('read-only');
    expect(parseChoice({ style: 'pipeline' }, o)?.rolesProblem).toBe('no roles given');
    expect(parseChoice({ style: 'review', roles: [{ member: 'M1', role: 'reviewer' }, { member: 'M2', role: 'reviewer' }, { member: 'M3', role: 'aggregator' }] }, o)?.roles).toEqual({
      a: 'reviewer',
      b: 'reviewer',
      c: 'aggregator',
    });
  });

  it('解析员工总结的经验：字段名宽容地认，条数有上限，三项都空也算对', () => {
    expect(parseGrowth({ skills: ['测试', '测试', 'React'], notes: [{ text: ' 先跑测试 ', skill: '测试', scope: 'project' }, '直接写的一条'], used: ['k2', 3, 'x'] })).toEqual({
      skills: ['测试', 'React'],
      notes: [
        { text: '先跑测试', skill: '测试', scope: 'project' },
        { text: '直接写的一条', scope: 'global' },
      ],
      used: ['K2', 'K3'],
    });
    expect(parseGrowth({ skills: [], notes: [] })).toEqual({ skills: [], notes: [], used: [] });
    expect(parseGrowth({ foo: 1 })).toBeNull();
    expect(parseGrowth('x')).toBeNull();
    expect(parseGrowth({ notes: ['1', '2', '3', '4'] })!.notes).toHaveLength(3);
  });
});

describe('员工名册', () => {
  it('招人：名字不能空、不能重名、不能叫汇报员监工这些；技能保留经验值；坏文件另存一份', async () => {
    const dir = tempDir('ac-staff-');
    const pushed: Employee[][] = [];
    const s = EmployeeStore.at(dir, (list) => pushed.push(list));
    await expect(s.create({ name: ' ', agent: 'mock' })).rejects.toThrow('请给员工起个名字');
    await expect(s.create({ name: '监工', agent: 'mock' })).rejects.toThrow('另有其人');
    await expect(s.create({ name: ' ceo ', agent: 'mock' })).rejects.toThrow('CEO 的职位');
    await expect(s.create({ name: 'a@b', agent: 'mock' })).rejects.toThrow('不能有 @');
    const a = await s.create({ name: '小王', agent: 'mock', title: ' 后端工程师 ', skills: ['数据库', '数据库', 'Go'] });
    expect(a).toMatchObject({ name: '小王', title: '后端工程师', tasks: 0, notes: [] });
    expect(a.skills.map((x) => [x.name, x.xp])).toEqual([
      ['数据库', 0],
      ['Go', 0],
    ]);
    await expect(s.create({ name: '小王', agent: 'claude' })).rejects.toThrow('已经有一个叫「小王」的员工了');
    await s.recordGrowth(a.id, { skills: ['数据库'], notes: [], used: [] }, { cwd: dir, source: { groupId: 'g', group: 'G', task: 't', ts: 1 } });
    const b = await s.update(a.id, { skills: ['数据库', '缓存'], title: '' });
    expect(b.skills.map((x) => [x.name, x.xp])).toEqual([
      ['数据库', 1],
      ['缓存', 0],
    ]);
    expect(b.title).toBeUndefined();
    await expect(s.update(a.id, { intro: 'x'.repeat(501) })).rejects.toThrow('介绍太长了');
    expect(pushed.length).toBeGreaterThan(0);
    await s.flush();

    // 找员工：同名同 agent 就是他；名字被别的 agent 的员工占了就加编号；不会叫保留的名字
    expect((await s.ensure({ name: '小王', agent: 'mock' })).id).toBe(a.id);
    expect((await s.ensure({ name: '小王', agent: 'claude' })).name).toBe('小王 2');
    expect((await s.ensure({ name: '汇报员', agent: 'mock' })).name).toBe('汇报员 2');
    await s.flush();

    const file = join(dir, 'staff', 'employees.json');
    writeFileSync(file, '{坏了');
    const s2 = EmployeeStore.at(dir);
    await s2.load();
    expect(s2.list()).toEqual([]);
    expect(readdirSync(join(dir, 'staff')).some((f) => f.startsWith('employees.json.broken-'))).toBe(true);
  });

  it('总结经验：技能经验值加一（攒够了升级），新经验编号记下，很像的不重复记，说帮上了忙的记一次；经验有上限', async () => {
    const dir = tempDir('ac-staff-');
    const s = EmployeeStore.at(dir);
    const e = await s.create({ name: '小李', agent: 'mock' });
    const o = { cwd: dir, source: { groupId: 'g', group: 'G', task: 't', ts: 1 } };
    const r1 = await s.recordGrowth(e.id, { skills: ['测试', 'React'], notes: [{ text: '改完先跑 npm test 再交', skill: '测试', scope: 'project' }], used: [] }, o);
    expect(r1!.skills).toEqual([
      { name: '测试', xp: 1, before: 0 },
      { name: 'React', xp: 1, before: 0 },
    ]);
    expect(r1!.notes.map((k) => [k.id, k.scope])).toEqual([['K1', 'project']]);
    await s.recordGrowth(e.id, { skills: ['测试'], notes: [{ text: '改完先跑 npm test 再交！', scope: 'global' }], used: ['K1', 'K9'] }, o);
    const r3 = await s.recordGrowth(e.id, { skills: ['测试'], notes: [], used: [] }, o);
    expect(r3!.levelUps).toEqual([{ employeeId: e.id, name: '小李', skill: '测试', level: '熟练' }]);
    const now = s.get(e.id)!;
    expect(now.notes.map((k) => [k.id, k.helped])).toEqual([['K1', 1]]);
    expect(now.skills.find((x) => x.name === '测试')!.xp).toBe(3);
    // 只适用于这个项目的经验，别的项目不带
    expect(rankNotes(now, { cwd: dir, text: '跑测试' }).map((k) => k.id)).toEqual(['K1']);
    expect(rankNotes(now, { cwd: tempDir('ac-other-'), text: '跑测试' })).toEqual([]);
    // 每条用不同的字，互相不像
    const distinct = (i: number) => Array.from({ length: 12 }, (_, j) => String.fromCharCode(0x4e00 + ((i * 263 + j * 37) % 5000))).join('');
    for (let i = 0; i < 70; i++) await s.recordGrowth(e.id, { skills: [], notes: [{ text: distinct(i), scope: 'global' }], used: [] }, o);
    expect(s.get(e.id)!.notes.length).toBe(60);
    // 改、删一条经验
    const k = s.get(e.id)!.notes[0];
    await expect(s.updateNote(e.id, k.id, { text: ' ' })).rejects.toThrow('不能是空的');
    expect((await s.updateNote(e.id, k.id, { text: '新的说法', scope: 'global' })).notes[0]).toMatchObject({ text: '新的说法', scope: 'global' });
    expect((await s.removeNote(e.id, k.id)).notes.some((x) => x.id === k.id)).toBe(false);
    await s.recordWork([e.id, e.id, 'nobody']);
    expect(s.get(e.id)!.tasks).toBe(1);
    await s.flush();
  });
});

function team(over: Partial<GroupConfig> = {}): GroupConfig {
  return {
    name: '官网项目',
    cwd: tempDir('ac-staff-group-'),
    style: 'smart',
    members: [
      { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
      { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责实现' },
      { id: 'c', agent: 'mock', permission: 'read', label: '丙' },
    ],
    options: {},
    reporter: null,
    ...over,
  };
}

describe('项目组：员工、智能选择协同方式、总结经验', () => {
  it('成员就是员工：没给员工的按称呼和 agent 建档；改名字跟着改到项目组里；还在组里的不能解聘', async () => {
    const svc = track(createService());
    await expect(svc.createEmployee({ name: '小王', agent: 'x-gone' })).rejects.toThrow('可能已经被删除');
    await expect(svc.createEmployee({ name: '', agent: 'mock' })).rejects.toThrow('请给员工起个名字');
    const wang = await svc.createEmployee({ name: '小王', agent: 'mock', model: 'm-1', title: '前端工程师' });
    const id = await svc.createGroup(
      team({
        style: 'auto',
        members: [
          { id: 'a', employeeId: wang.id, agent: 'claude', permission: 'edit', label: '别的称呼' },
          { id: 'b', agent: 'mock', permission: 'read', label: '乙' },
        ],
      }),
    );
    const d = await svc.getGroup(id);
    const staff = await svc.listEmployees();
    const yi = staff.find((e) => e.name === '乙')!;
    expect(d.config.members).toEqual([
      { id: 'a', employeeId: wang.id, agent: 'mock', model: 'm-1', label: '小王', permission: 'edit' },
      { id: 'b', employeeId: yi.id, agent: 'mock', label: '乙', permission: 'read' },
    ]);
    expect(d.summary.members.map((m) => [m.name, m.employeeId])).toEqual([
      ['小王', wang.id],
      ['乙', yi.id],
    ]);
    // 同一个员工不能在组里两次；员工不在了要重新选
    await expect(svc.createGroup(team({ members: [{ id: 'a', employeeId: wang.id, agent: 'mock', permission: 'read' }, { id: 'b', employeeId: wang.id, agent: 'mock', permission: 'read' }] }))).rejects.toThrow('出现了两次');
    await expect(svc.createGroup(team({ members: [{ id: 'a', employeeId: 'emp_gone', agent: 'mock', permission: 'read' }] }))).rejects.toThrow('员工已经不在了');

    await svc.updateEmployee(wang.id, { name: '王工', model: '' });
    const after = await svc.getGroup(id);
    expect(after.config.members[0]).toEqual({ id: 'a', employeeId: wang.id, agent: 'mock', label: '王工', permission: 'edit' });
    expect(after.summary.members[0].name).toBe('王工');

    await expect(svc.deleteEmployee(wang.id)).rejects.toThrow('还在这些项目组里：「官网项目」');
    await svc.updateGroup(id, { ...after.config, members: after.config.members.slice(1) });
    await svc.deleteEmployee(wang.id);
    expect((await svc.listEmployees()).map((e) => e.name)).toEqual(['乙']);
  });

  it('以前的成员不是员工：打开应用时自动建档，同名同 agent 的在各个项目组里是同一个人', async () => {
    const dataDir = tempDir('ac-staff-data-');
    const svc = createService(dataDir);
    const g1 = await svc.createGroup(team({ style: 'auto', name: '项目一' }));
    const g2 = await svc.createGroup(team({ style: 'auto', name: '项目二', members: [{ id: 'x', agent: 'mock', permission: 'edit', label: '乙' }] }));
    await svc.shutdown(2000);
    // 改成旧版本的样子：成员没有员工编号，也没有员工名册
    for (const g of [g1, g2]) {
      const f = join(dataDir, 'groups', g, 'meta.json');
      const meta = JSON.parse(readFileSync(f, 'utf8'));
      for (const m of meta.config.members) delete m.employeeId;
      writeFileSync(f, JSON.stringify(meta));
    }
    rmSync(join(dataDir, 'staff'), { recursive: true, force: true });

    const svc2 = track(createService(dataDir));
    const staff = await svc2.listEmployees();
    expect(staff.map((e) => e.name).sort()).toEqual(['丙', '乙', '甲']);
    const yi = staff.find((e) => e.name === '乙')!;
    const m1 = (await svc2.getGroup(g1)).config.members;
    expect(m1.map((m) => [m.label, m.employeeId])).toEqual(m1.map((m) => [m.label, staff.find((e) => e.name === m.label)!.id]));
    expect((await svc2.getGroup(g2)).config.members[0].employeeId).toBe(yi.id);
    // 建档不算你改了设置
    expect(ofType((await svc2.getGroup(g1)).events, 'group.config').map((e) => e.reason)).toEqual(['created']);
    expect(existsSync(join(dataDir, 'staff', 'employees.json'))).toBe(true);
  });

  it('智能选择：负责人按这次的要求和组里的人选协同方式、按专长分好角色，再按这个方式开工', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(team());
    await svc.sendGroupMessage(id, '请评审一下登录模块的代码');
    const d = await taskEnded(svc, id);
    const task = ofType(d.events, 'group.task');
    expect(task.map((t) => [t.state, t.style])).toEqual([
      ['start', 'smart'],
      ['done', undefined],
    ]);
    const chooser = ofType(d.events, 'turn.start').find((t) => t.pid === 'chooser')!;
    expect(chooser).toMatchObject({ title: '选择协同方式', permission: 'read', turnId: 'k1.st1' });
    expect(chooser.prompt).toContain('## Choose how the team works');
    expect(chooser.prompt).toContain('- "review" — ');
    expect(chooser.prompt).toContain('- "pipeline" — ');
    expect(chooser.prompt).not.toContain('- "lead" — ');
    expect(chooser.prompt).toContain('lead (not enough members for its roles)');
    expect(chooser.prompt).toContain('- M1 · 甲 (演示 Agent) — 负责安排 — read-only (coordinator, you)');
    expect(ofType(d.events, 'group.style')).toEqual([
      expect.objectContaining({ style: 'review', by: 'agent', roles: { a: 'reviewer', b: 'reviewer', c: 'aggregator' } }),
    ]);
    // 按评审流程跑：三个人都上，评审者只读
    const work = ofType(d.events, 'turn.start').filter((t) => t.turnId.startsWith('k1.t') && !t.pid.startsWith('grow-'));
    expect(new Set(work.map((t) => t.pid))).toEqual(new Set(['a', 'b', 'c']));
    expect(work.filter((t) => t.pid === 'b').every((t) => t.permission === 'read')).toBe(true);
    // 选的方式不进组里的对话，回复原文也不进
    expect(ofType(d.events, 'result').length).toBeGreaterThan(0);

    // 组里只有一个人：只能自主协同，不用问负责人
    const solo = await svc.createGroup(team({ members: [{ id: 'a', agent: 'mock', permission: 'edit', label: '甲' }] }));
    await svc.sendGroupMessage(solo, '请评审一下代码');
    const s = await taskEnded(svc, solo);
    expect(ofType(s.events, 'group.style')).toEqual([expect.objectContaining({ style: 'auto', by: 'only', reason: '组里只有一个人，用自主协同' })]);
    expect(ofType(s.events, 'turn.start').some((t) => t.pid === 'chooser')).toBe(false);
    expect(ofType(s.events, 'group.decision').length).toBeGreaterThan(0);

    // 要求很开放：负责人选自主协同
    await svc.sendGroupMessage(id, '帮我看看项目接下来做什么好');
    const d2 = await taskEnded(svc, id, 2);
    expect(ofType(d2.events, 'group.style').at(-1)).toMatchObject({ style: 'auto', by: 'agent' });
    expect(ofType(d2.events, 'group.decision').length).toBeGreaterThan(0);
  });

  it('你指定这次的协同方式：按专长分角色；人手不够、缺测试命令的发不出去', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(team({ style: 'auto' }));
    await expect(svc.sendGroupMessage(id, 'x', [], 'nope' as never)).rejects.toThrow('不认识的协同方式');
    await expect(svc.sendGroupMessage(id, 'x', [], 'tdd')).rejects.toThrow('人手不够');
    await expect(svc.sendGroupMessage(id, 'x', [], 'arena')).rejects.toThrow('人手不够');
    const pair = await svc.createGroup(team({ style: 'auto', members: [{ id: 'a', agent: 'mock', permission: 'edit', label: '甲' }, { id: 'b', agent: 'mock', permission: 'edit', label: '乙' }] }));
    await expect(svc.sendGroupMessage(pair, 'x', [], 'tdd')).rejects.toThrow('要先在项目组设置里填测试命令');
    await svc.sendGroupMessage(id, '要不要把数据库换成 SQLite？', [], 'debate');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'group.task')[0]).toMatchObject({ state: 'start', style: 'debate' });
    const st = ofType(d.events, 'group.style');
    expect(st).toHaveLength(1);
    expect(st[0]).toMatchObject({ style: 'debate', by: 'user' });
    expect(Object.values(st[0].roles!).sort()).toEqual(['con', 'judge', 'pro']);
    expect(ofType(d.events, 'turn.start').some((t) => t.pid === 'chooser')).toBe(false);
    // 不指定就按项目组的设置（自主协同），不发 group.style
    await svc.sendGroupMessage(id, '再说明一下');
    const d2 = await taskEnded(svc, id, 2);
    expect(ofType(d2.events, 'group.style')).toHaveLength(1);
  });

  it('员工任务后总结经验：练到的技能、学到的经验记进名册；下个任务带着经验干活、说帮上了忙；专长给负责人看', async () => {
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(team({ style: 'auto', members: team().members.slice(0, 2) }));
    await svc.sendGroupMessage(id, '帮我整理一下项目的说明文档');
    const d1 = await taskEnded(svc, id);
    const grow = ofType(d1.events, 'turn.start').filter((t) => t.pid.startsWith('grow-'));
    // 只有干了活的乙总结（甲只做了安排）
    expect(grow.map((t) => [t.pid, t.title, t.permission])).toEqual([['grow-b', '总结经验', 'read']]);
    expect(grow[0].prompt).toContain('You are **乙**');
    expect(grow[0].prompt).toContain('## What you did');
    expect(grow[0].prompt).toContain('Assignment from 甲 (coordinator)');
    const g1 = ofType(d1.events, 'staff.growth');
    expect(g1).toEqual([
      expect.objectContaining({ pid: 'b', name: '乙', skills: [{ name: '通用开发', xp: 1, before: 0 }], notes: [expect.objectContaining({ id: 'K1', skill: '通用开发' })], helped: [] }),
    ]);
    // 总结在任务结束之前
    const endIdx = d1.events.findIndex((e) => e.type === 'group.task' && e.state === 'done');
    expect(d1.events.findIndex((e) => e.type === 'staff.growth')).toBeLessThan(endIdx);
    let yi = (await svc.listEmployees()).find((e) => e.name === '乙')!;
    expect(yi).toMatchObject({ tasks: 1, skills: [expect.objectContaining({ name: '通用开发', xp: 1 })] });
    expect((await svc.listEmployees()).find((e) => e.name === '甲')!.tasks).toBe(0);

    await svc.sendGroupMessage(id, '再把说明文档的目录理一理');
    const d2 = await taskEnded(svc, id, 2);
    const t2 = ofType(d2.events, 'turn.start').filter((t) => t.turnId.startsWith('k2.'));
    const member = t2.find((t) => t.pid === 'b')!;
    expect(member.prompt).toContain('## Your know-how (notes you wrote for yourself after earlier tasks)');
    expect(member.prompt).toContain('- K1 [通用开发] 先读相关代码和说明再动手');
    // 负责人看得到成员的专长
    expect(t2.find((t) => t.pid === 'coordinator')!.prompt).toContain('乙 (演示 Agent) — 负责实现 — can edit files — specialties: skills: 通用开发 (novice, 1 task)');
    const grow2 = t2.find((t) => t.pid === 'grow-b')!;
    expect(grow2.prompt).toContain('## Know-how you had for this task');
    expect(grow2.prompt).toContain('- 通用开发 — novice (1 task)');
    expect(ofType(d2.events, 'staff.growth').at(-1)).toMatchObject({ helped: ['K1'], notes: [], skills: [{ name: '通用开发', xp: 2, before: 1 }] });
    yi = (await svc.listEmployees()).find((e) => e.name === '乙')!;
    expect(yi.notes).toEqual([expect.objectContaining({ id: 'K1', uses: 1, helped: 1 })]);

    // 第三个任务练到「熟练」：推送里带着升级
    await svc.sendGroupMessage(id, '最后检查一遍说明文档');
    await taskEnded(svc, id, 3);
    const ups = pushes.flatMap((p) => (p.kind === 'employees' ? (p.levelUps ?? []) : []));
    expect(ups).toEqual([expect.objectContaining({ name: '乙', skill: '通用开发', level: '熟练' })]);
    yi = (await svc.listEmployees()).find((e) => e.name === '乙')!;
    expect(yi.skills[0].xp).toBe(3);

    // 关掉「总结经验」：不再总结，任务数照样记
    await svc.saveSettings({ growth: { learn: false, use: true, perTask: 5 } });
    await svc.sendGroupMessage(id, '收个尾');
    const d4 = await taskEnded(svc, id, 4);
    expect(ofType(d4.events, 'turn.start').some((t) => t.turnId.startsWith('k4.') && t.pid.startsWith('grow-'))).toBe(false);
    expect((await svc.listEmployees()).find((e) => e.name === '乙')!.tasks).toBe(4);
  });
});
