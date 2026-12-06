// 错误记忆：切词和相似度、按相关程度挑、解析监工的总结和规划师挑的编号、存储（记、改、删、去重、又犯了、上限、坏文件）、
// 项目组和协同运行里的整个流程（出错 → 监工或记录员自动总结记下 → 之后的任务提醒 → 再犯记次数）、设置、只在某个项目 / 某个 agent、
// 哪些算出错（预期失败的检查不算、你中途插话算、回答提问不算）、接口里不能自己新加、提示词、时间线
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mockDriver } from '../src/core/agents/mock';
import { RunContext } from '../src/core/engine/context';
import { LessonStore, TaskMemory, parseReflection, projectKey, rankLessons, sameProject, similarity, terms, type ReflectedLesson } from '../src/core/memory';
import { Oversight } from '../src/core/oversight';
import { parsePlan } from '../src/core/oversight/parse';
import { plannerPrompts, supervisorReflectPrompts } from '../src/core/oversight/prompts';
import type { AppService } from '../src/core/service';
import { DEFAULT_SETTINGS } from '../src/core/store';
import { sleep } from '../src/core/util';
import { applyEvents, emptyView, type AnyEvent } from '../src/renderer/src/timeline';
import { REPORTER_PID } from '../src/shared/groups';
import { RECORDER_PID, defaultMemorySettings } from '../src/shared/memory';
import { PLANNER_PID, SUPERVISOR_PID } from '../src/shared/oversight';
import { API_METHODS, type GroupConfig, type GroupEvent, type Lesson, type LessonInput, type LessonSource, type PushMessage, type RunEvent, type RunEventBody } from '../src/shared/types';
import { createService, runToEnd, tempDir } from './helpers';

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown(2000);
});

const SRC: LessonSource = { kind: 'run', id: 'run-1', name: '流水线', task: '第一次', ts: 1 };

/** 先在数据目录里放几条错误记忆再启动（界面和接口都不能自己新加，测试里直接写存储） */
async function seeded(inputs: LessonInput[], dataDir = tempDir('ac-mem-data-')): Promise<AppService> {
  const s = LessonStore.at(dataDir);
  for (const i of inputs) await s.add(i);
  await s.flush();
  return track(createService(dataDir));
}
const BLOCK = '## Lessons from past mistakes (avoid repeating them)';

function lesson(over: Partial<Lesson> & { id: string }): Lesson {
  const now = Date.now();
  return {
    title: '标题',
    mistake: '',
    lesson: '以后怎么做',
    scope: 'global',
    agents: [],
    tags: [],
    severity: 'medium',
    status: 'active',
    pinned: false,
    by: 'user',
    count: 1,
    uses: 0,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    sources: [],
    ...over,
  };
}

function base(over: Partial<GroupConfig> = {}): GroupConfig {
  return {
    name: '测试群',
    cwd: tempDir('ac-mem-group-'),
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
/** 第 n 个任务的回合（编号前缀 kn.） */
const turnsOf = (ev: GroupEvent[], n: number) => work(ev).filter((t) => t.turnId.startsWith(`k${n}.`));
const ofTask = <T extends GroupEvent['type']>(ev: GroupEvent[], n: number, type: T) => {
  const starts = ev.map((e, i) => (e.type === 'group.task' && e.state === 'start' ? i : -1)).filter((i) => i >= 0);
  return ofType(ev.slice(starts[n - 1], starts[n] ?? ev.length), type);
};
/** 提示词里某一节 */
const sectionIn = (prompt: string, title: string) => (prompt.split(`## ${title}\n`)[1]?.split('\n## ')[0] ?? '').trimEnd();

describe('切词、相似度、项目', () => {
  it('中文按两个字切、英文按单词切，去掉虚词；相似度看字的重合；子文件夹算同一个项目', () => {
    const t = terms('Run the npm test before 交付前先跑测试');
    expect([...t]).toEqual(expect.arrayContaining(['run', 'npm', 'test', '交付', '先跑', '测试']));
    expect(t.has('the')).toBe(false);
    expect(t.has('before')).toBe(false);
    expect(similarity('交付前先补齐测试和说明', '交付前要先补齐测试和说明文档')).toBeGreaterThanOrEqual(0.55);
    expect(similarity('交付前先补齐测试和说明', '提交前先检查 git 状态')).toBeLessThan(0.2);
    const root = tempDir('ac-mem-proj-');
    expect(sameProject(root, join(root, 'packages', 'a'))).toBe(true);
    expect(sameProject(`${root}/`, root)).toBe(true);
    expect(sameProject(root, `${root}-other`)).toBe(false);
    expect(sameProject(undefined, root)).toBe(false);
  });

  it('按相关程度挑：不用停用的、等你确认的、别的项目的、只和没用到的 agent 有关的；置顶的最前，同一个项目的、字眼对得上的靠前', () => {
    const cwd = tempDir('ac-mem-rank-');
    const list = [
      lesson({ id: 'L1', title: '提交前先检查 git 状态', lesson: '看一眼 git status' }),
      lesson({ id: 'L2', title: '交付前先跑测试', lesson: '先跑 npm test 再交', tags: ['测试'] }),
      lesson({ id: 'L3', title: '别改无关文件', lesson: '只改要求里的文件', pinned: true }),
      lesson({ id: 'L4', title: '停用的', status: 'off' }),
      lesson({ id: 'L5', title: '等确认的', status: 'pending' }),
      lesson({ id: 'L6', title: '别的项目', scope: 'project', project: tempDir('ac-mem-other-') }),
      lesson({ id: 'L7', title: '这个项目的约定', lesson: '用 pnpm 装依赖', scope: 'project', project: cwd }),
      lesson({ id: 'L8', title: '只和 codex 有关', agents: ['codex'] }),
      lesson({ id: 'L9', title: '和 claude 有关', agents: ['claude'] }),
    ];
    const ranked = rankLessons(list, { cwd: join(cwd, 'src'), text: '修个 bug，交付前跑一遍测试', agents: ['claude', 'mock'] });
    const ids = ranked.map((l) => l.id);
    expect([...ids].sort()).toEqual(['L1', 'L2', 'L3', 'L7', 'L9']);
    expect(ids[0]).toBe('L3');
    expect(ids.indexOf('L2')).toBeLessThan(ids.indexOf('L1'));
    expect(ids.indexOf('L7')).toBeLessThan(ids.indexOf('L1'));
  });
});

describe('解析', () => {
  it('监工的总结：字段名的几种写法都认，范围、严重程度、编号整理好；格式不对返回 null', () => {
    const r = parseReflection({
      new_lessons: [
        { name: '没跑测试', what_happened: '交付时测试没过', rule: '先跑测试', scope: 'Project', keywords: '测试, CI', agent: 'Codex', importance: 'critical' },
        { title: '缺以后怎么做' },
        { mistake: '只有经过和做法', do_instead: '用经过当标题' },
      ],
      seen_again: ['l3', 'L3', 'see L12', 'nothing'],
    });
    expect(r?.lessons).toEqual([
      { title: '没跑测试', mistake: '交付时测试没过', lesson: '先跑测试', scope: 'project', tags: ['测试', 'CI'], agents: ['codex'], severity: 'high' },
      { title: '只有经过和做法', mistake: '只有经过和做法', lesson: '用经过当标题', scope: 'global', tags: [], agents: [], severity: 'medium' },
    ]);
    expect(r?.repeated).toEqual(['L3', 'L12']);
    expect(parseReflection({ lessons: [], repeated: [] })).toEqual({ lessons: [], repeated: [] });
    expect(parseReflection({ verdict: 'on_track' })).toBeNull();
    expect(parseReflection('text')).toBeNull();
  });

  it('规划师挑的 use_lessons：整理成大写、去重；没写是 undefined，写了空列表就是一条都不用；问答类也认', () => {
    const spec = { goal: 'g', acceptance: ['a'] };
    expect(parsePlan({ complexity: 'simple', summary: 's', spec, steps: [], use_lessons: ['l2', 'L2', { id: 'L5' }, 'x'] })?.useLessons).toEqual(['L2', 'L5']);
    expect(parsePlan({ complexity: 'simple', summary: 's', spec, steps: [] })?.useLessons).toBeUndefined();
    expect(parsePlan({ complexity: 'trivial', summary: 's', use_lessons: [] })).toMatchObject({ complexity: 'trivial', useLessons: [] });
    expect(parsePlan({ complexity: 'trivial', summary: 's', relevant_lessons: 'L1, L4' })?.useLessons).toEqual(['L1', 'L4']);
  });
});

describe('存储', () => {
  it('存储的加（导入和测试用）、改、删：检查必填，项目文件夹整理好；改成所有项目时去掉文件夹；重新打开还在，编号接着往下', async () => {
    const dir = tempDir('ac-mem-store-');
    const s = LessonStore.at(dir);
    await expect(s.add({ title: '  ', lesson: 'x', scope: 'global' })).rejects.toThrow('请写上这是什么错');
    await expect(s.add({ title: 't', lesson: ' ', scope: 'global' })).rejects.toThrow('请写上以后怎么做');
    await expect(s.add({ title: 't', lesson: 'x', scope: 'project' })).rejects.toThrow('项目文件夹');
    await expect(s.add({ title: 'x'.repeat(81), lesson: 'x', scope: 'global' })).rejects.toThrow('标题太长了');
    const proj = tempDir('ac-mem-p-');
    const a = await s.add({
      title: ' 别改  无关文件 ',
      lesson: '只改要求里的',
      scope: 'project',
      project: `${proj}/`,
      tags: ['git', 'Git', '范围'],
      agents: ['codex'],
      severity: 'high',
    }, SRC);
    expect(a).toMatchObject({ id: 'L1', title: '别改 无关文件', scope: 'project', project: projectKey(proj), tags: ['git', '范围'], agents: ['codex'], by: 'user', count: 1, status: 'active', sources: [SRC] });
    const b = await s.update('L1', { scope: 'global' });
    expect(b.scope).toBe('global');
    expect(b.project).toBeUndefined();
    await expect(s.update('L9', { pinned: true })).rejects.toThrow('这条错误记忆已经不在了');
    await s.add({ title: '第二条', lesson: '做法', scope: 'global' });
    await s.remove('L2');
    await s.flush();
    const again = LessonStore.at(dir);
    await again.load();
    expect(again.list().map((l) => [l.id, l.scope])).toEqual([['L1', 'global']]);
    expect((await again.add({ title: '第三条', lesson: '做法', scope: 'global' })).id).toBe('L3');
  });

  it('监工记的：一次最多 3 条；和已经记过的很像就算又犯了一次（记次数和来源）；别的项目的不算一样；只认这个任务用到的 agent；要确认的先放着', async () => {
    const s = LessonStore.at(tempDir('ac-mem-rec-'));
    const cwd = tempDir('ac-mem-reccwd-');
    const item = (title: string, o: Partial<ReflectedLesson> = {}): ReflectedLesson => ({
      title,
      mistake: '经过',
      lesson: `${title}的做法`,
      scope: 'global',
      tags: [],
      agents: [],
      severity: 'medium',
      ...o,
    });
    const r1 = await s.record(
      [item('交付前先补齐测试和说明'), item('另外一条完全不同的教训', { agents: ['codex', 'nope'] }), item('只在这里的约定', { scope: 'project' }), item('第四条超出上限')],
      [],
      { cwd, source: SRC, confirmNew: false, agents: ['codex', 'mock'] },
    );
    expect(r1.added.map((l) => [l.id, l.by, l.status])).toEqual([
      ['L1', 'supervisor', 'active'],
      ['L2', 'supervisor', 'active'],
      ['L3', 'supervisor', 'active'],
    ]);
    expect(r1.added[1].agents).toEqual(['codex']);
    expect(r1.added[2]).toMatchObject({ scope: 'project', project: projectKey(cwd) });

    const src2: LessonSource = { ...SRC, id: 'run-2', task: '第二次' };
    const r2 = await s.record([item('交付前先补齐测试和说明文档')], ['l2', 'L99'], { cwd, source: src2, confirmNew: true, agents: [] });
    expect(r2.added).toEqual([]);
    expect(r2.repeated.map((l) => [l.id, l.count])).toEqual([
      ['L2', 2],
      ['L1', 2],
    ]);
    expect(s.get('L1')?.sources.map((x) => x.id)).toEqual(['run-2', 'run-1']);

    // 只在别的项目里的不算一样：另一个项目里同样的约定是新的一条（要确认时先放着）
    const other = tempDir('ac-mem-other-');
    const r3 = await s.record([item('只在这里的约定', { scope: 'project' })], [], { cwd: other, source: SRC, confirmNew: true, agents: [] });
    expect(r3.added).toEqual([expect.objectContaining({ id: 'L4', status: 'pending', project: projectKey(other) })]);
    // 什么都没有：不写盘也不推送
    expect(await s.record([], [], { cwd, source: SRC, confirmNew: false, agents: [] })).toEqual({ added: [], repeated: [] });
  });

  it('上限：超过 300 条时先删停用的，再删犯得少、很久没犯的；置顶的不删', async () => {
    const dir = tempDir('ac-mem-cap-');
    mkdirSync(join(dir, 'memory'), { recursive: true });
    const old = Date.now() - 90 * 86_400_000;
    const lessons = Array.from({ length: 300 }, (_, i) =>
      lesson({ id: `L${i + 1}`, title: `教训 ${i + 1}`, lastSeenAt: old + i, status: i === 5 ? 'off' : 'active', pinned: i === 0 }),
    );
    writeFileSync(join(dir, 'memory', 'lessons.json'), JSON.stringify({ version: 1, nextId: 301, lessons }));
    const s = LessonStore.at(dir);
    await s.add({ title: '新的一条', lesson: '做法', scope: 'global' });
    let ids = s.list().map((l) => l.id);
    expect(ids).toHaveLength(300);
    expect(ids).not.toContain('L6');
    await s.add({ title: '又一条', lesson: '做法', scope: 'global' });
    ids = s.list().map((l) => l.id);
    expect(ids).toHaveLength(300);
    expect(ids).toContain('L1');
    expect(ids).not.toContain('L2');
    expect(ids).toEqual(expect.arrayContaining(['L301', 'L302']));
  });

  it('文件坏了：另存一份，不覆盖它；从空的开始', async () => {
    const dir = tempDir('ac-mem-bad-');
    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'lessons.json'), '{ not json');
    const s = LessonStore.at(dir);
    await s.load();
    expect(s.list()).toEqual([]);
    await s.add({ title: '新的', lesson: '做法', scope: 'global' });
    await s.flush();
    const broken = readdirSync(join(dir, 'memory')).find((f) => f.startsWith('lessons.json.broken-'));
    expect(broken).toBeTruthy();
    expect(readFileSync(join(dir, 'memory', broken!), 'utf8')).toBe('{ not json');
    expect(JSON.parse(readFileSync(join(dir, 'memory', 'lessons.json'), 'utf8')).lessons).toHaveLength(1);
  });

  it('提醒过几次：先记在内存里，攒一会儿一起写盘', async () => {
    const dir = tempDir('ac-mem-used-');
    const s = LessonStore.at(dir);
    await s.add({ title: 't', lesson: 'x', scope: 'global' });
    s.markUsed(['L1', 'L9']);
    s.markUsed(['L1']);
    expect(s.get('L1')).toMatchObject({ uses: 2 });
    await s.flush();
    const again = LessonStore.at(dir);
    await again.load();
    expect(again.get('L1')).toMatchObject({ uses: 2, lastUsedAt: expect.any(Number) });
  });
});

describe('项目组', () => {
  it('出错 → 监工总结记下 → 下个任务规划师挑进计划、成员带着、监工盯着 → 又犯了记次数；重启后还在', async () => {
    const dataDir = tempDir('ac-mem-data-');
    const svc = track(createService(dataDir));
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(base());

    // 1. 第一轮验收没通过（返工）：任务结束前监工总结教训
    await svc.sendGroupMessage(id, '写个说明，要返工的那种');
    const d1 = await taskEnded(svc, id);
    const t1 = turnsOf(d1.events, 1);
    expect(t1.at(-1)).toMatchObject({ pid: SUPERVISOR_PID, title: '总结教训', permission: 'read' });
    expect(sectionIn(t1.at(-1)!.prompt, 'Signs that something went wrong in this task')).toContain('Acceptance round 1 did not pass');
    expect(t1.at(-1)!.prompt).toContain('- mock = 演示 Agent — used by');
    expect(ofType(d1.events, 'lessons.recorded')).toEqual([
      expect.objectContaining({ added: [expect.objectContaining({ id: 'L1', title: '交付前先补齐测试和说明', scope: 'global', count: 1 })], repeated: [], pending: false }),
    ]);
    const recIdx = d1.events.findIndex((e) => e.type === 'lessons.recorded');
    const endIdx = d1.events.findIndex((e) => e.type === 'group.task' && e.state !== 'start');
    expect(recIdx).toBeLessThan(endIdx);
    // 第一次没有可提醒的
    expect(ofType(d1.events, 'lessons.used')).toEqual([]);
    expect(t1.find((t) => t.pid === PLANNER_PID)?.prompt).not.toContain('Lessons from past mistakes');
    expect(await svc.listLessons()).toEqual([
      expect.objectContaining({
        id: 'L1',
        by: 'supervisor',
        status: 'active',
        severity: 'high',
        tags: ['测试', '文档'],
        sources: [expect.objectContaining({ kind: 'group', id, name: '测试群', task: '写个说明，要返工的那种' })],
      }),
    ]);
    expect(pushes.some((p) => p.kind === 'lessons' && p.added === 1 && p.lessons[0]?.id === 'L1')).toBe(true);

    // 2. 下一个任务：规划师看到候选并挑进计划；成员的提示词里带着；监工也知道要盯着；没出错就不总结
    await svc.sendGroupMessage(id, '再写个更新日志');
    const d2 = await taskEnded(svc, id, 2);
    const t2 = turnsOf(d2.events, 2);
    const planner = t2.find((t) => t.pid === PLANNER_PID)!;
    expect(planner.prompt).toContain('## Lessons from past mistakes (candidates)');
    expect(planner.prompt).toContain('- L1 交付前先补齐测试和说明 — 交付前对照验收标准逐条自查');
    expect(planner.prompt).toContain('What happened: 第一轮验收时缺少测试和说明');
    expect(planner.prompt).toContain('"use_lessons"');
    expect(ofTask(d2.events, 2, 'lessons.used')).toEqual([expect.objectContaining({ by: 'planner', lessons: [expect.objectContaining({ id: 'L1' })] })]);
    const member = t2.find((t) => t.pid === 'b')!;
    expect(member.prompt).toContain(`${BLOCK}\n`);
    expect(member.prompt).toContain('- L1 交付前先补齐测试和说明 — 交付前对照验收标准逐条自查');
    const memberEnd = ofType(d2.events, 'turn.end').find((e) => e.turnId === member.turnId);
    expect(memberEnd?.text).toContain('（记着之前的教训：L1）');
    // 规划师、监工不收这一节（他们有自己的）
    for (const t of t2.filter((x) => x.pid === PLANNER_PID || x.pid === SUPERVISOR_PID)) expect(t.prompt).not.toContain(BLOCK);
    const acc2 = t2.find((t) => t.pid === SUPERVISOR_PID && t.title.startsWith('验收'))!;
    expect(acc2.prompt).toContain('## Known mistakes to watch for (from earlier tasks)');
    expect(t2.some((t) => t.title === '总结教训')).toBe(false);
    expect(ofTask(d2.events, 2, 'lessons.recorded')).toEqual([]);
    expect((await svc.listLessons())[0]).toMatchObject({ id: 'L1', count: 1, uses: 1 });

    // 3. 又犯了同样的错：不重复记，记次数；同一个会话在一个任务里只带一次
    await svc.sendGroupMessage(id, '再写个说明，要返工的那种');
    const d3 = await taskEnded(svc, id, 3);
    const t3 = turnsOf(d3.events, 3);
    expect(sectionIn(t3.at(-1)!.prompt, 'Lessons the team was given for this task')).toContain('- L1 交付前先补齐测试和说明');
    expect(ofTask(d3.events, 3, 'lessons.recorded')).toEqual([
      expect.objectContaining({ added: [], repeated: [expect.objectContaining({ id: 'L1', count: 2 })], pending: false }),
    ]);
    const b3 = t3.filter((t) => t.pid === 'b');
    expect(b3).toHaveLength(2);
    expect(b3[0].prompt).toContain(BLOCK);
    expect(b3[1].prompt).not.toContain(BLOCK);
    const after3 = await svc.listLessons();
    expect(after3).toHaveLength(1);
    expect(after3[0]).toMatchObject({ count: 2, uses: 2 });
    expect(after3[0].sources.map((s) => s.task)).toEqual(['再写个说明，要返工的那种', '写个说明，要返工的那种']);

    // 4. 重启后还在
    await svc.shutdown(2000);
    const svc2 = track(createService(dataDir));
    expect(await svc2.listLessons()).toEqual([expect.objectContaining({ id: 'L1', count: 2, uses: 2 })]);
  }, 60_000);

  it('任务进行中你在组里插话：任务结束时请监工判断要不要记；回答主持的提问不算', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '帮我整理项目的说明文档');
    await until(async () => work((await svc.getGroup(id)).events).some((t) => t.pid === 'b'), '成员开始干活');
    await svc.sendGroupMessage(id, '注意：说明要用中文写');
    const d1 = await taskEnded(svc, id);
    const t1 = turnsOf(d1.events, 1);
    const reflect = t1.find((t) => t.title === '总结教训');
    expect(reflect).toBeTruthy();
    expect(sectionIn(reflect!.prompt, 'Signs that something went wrong in this task')).toContain('The user stepped in while the team was working');
    expect(sectionIn(reflect!.prompt, 'Signs that something went wrong in this task')).toContain('注意：说明要用中文写');
    expect(ofType(d1.events, 'lessons.recorded')[0]?.added.map((l) => l.title)).toEqual(['动手前先看组里的最新消息']);

    // 主持先问你、你回答：不是插话，没出错就不总结
    const before = ofType(d1.events, 'group.task').length;
    await svc.sendGroupMessage(id, '加个导出功能，先问我');
    await until(async () => (await svc.getGroup(id)).summary.status === 'waiting', '主持问你');
    await svc.sendGroupMessage(id, '先做导出 CSV');
    const d2 = await taskEnded(svc, id, 2);
    expect(ofType(d2.events, 'group.task').length).toBe(before + 2);
    expect(turnsOf(d2.events, 2).some((t) => t.title === '总结教训')).toBe(false);
  }, 60_000);

  it('没配监工也自动记：你中途插话，任务结束时记录员（用规划师的 agent）总结记下；规划师也没有时用第一个成员的 agent', async () => {
    const svc = track(createService());
    const interject = async (gid: string, n: number) => {
      await svc.sendGroupMessage(gid, '帮我整理项目的说明文档');
      await until(async () => turnsOf((await svc.getGroup(gid)).events, n).some((t) => t.pid === 'b'), '成员开始干活');
      await svc.sendGroupMessage(gid, '注意：说明要用中文写');
      return taskEnded(svc, gid, n);
    };

    const id = await svc.createGroup(base({ supervisor: null, planner: { agent: 'codex', approve: false, writeDocs: false } }));
    const d1 = await interject(id, 1);
    const t1 = turnsOf(d1.events, 1);
    expect(t1.some((t) => t.pid === SUPERVISOR_PID)).toBe(false);
    const rec = t1.at(-1)!;
    expect(rec).toMatchObject({ pid: RECORDER_PID, title: '总结教训', agent: 'codex', permission: 'read' });
    expect(sectionIn(rec.prompt, "The user's request")).toContain('帮我整理项目的说明文档');
    expect(sectionIn(rec.prompt, 'Signs that something went wrong in this task')).toContain('注意：说明要用中文写');
    expect(sectionIn(rec.prompt, 'What the team did (oldest first)')).toMatch(/乙/);
    expect(ofType(d1.events, 'lessons.recorded')).toEqual([
      expect.objectContaining({ by: 'recorder', pending: false, added: [expect.objectContaining({ id: 'L1', title: '动手前先看组里的最新消息' })] }),
    ]);
    // 记录员的回复原文不进聊天记录，只有「记下了哪几条」
    const recEnd = ofType(d1.events, 'turn.end').find((e) => e.turnId === rec.turnId);
    expect(recEnd?.ok).toBe(true);
    expect((await svc.listLessons())[0]).toMatchObject({ id: 'L1', by: 'recorder', sources: [expect.objectContaining({ kind: 'group', id, task: '帮我整理项目的说明文档' })] });

    const id2 = await svc.createGroup(
      base({
        supervisor: null,
        planner: null,
        members: [
          { id: 'a', agent: 'gemini', permission: 'read', label: '甲', duty: '负责安排' },
          { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责实现' },
        ],
      }),
    );
    const d2 = await interject(id2, 1);
    const t2 = turnsOf(d2.events, 1);
    expect(t2.at(-1)).toMatchObject({ pid: RECORDER_PID, title: '总结教训', agent: 'gemini', permission: 'read' });
    // 同样的错又犯了：记次数，不重复记
    expect(ofType(d2.events, 'lessons.recorded')).toEqual([expect.objectContaining({ by: 'recorder', added: [], repeated: [expect.objectContaining({ id: 'L1', count: 2 })] })]);
    expect(await svc.listLessons()).toEqual([expect.objectContaining({ id: 'L1', count: 2 })]);
  }, 60_000);

  it('设置：不自动记就不总结；新记的先等你确认，确认之后才提醒；关掉「提醒团队」就不提醒', async () => {
    const svc = track(createService());
    const m0 = (await svc.getSettings()).memory;
    expect(m0).toEqual(defaultMemorySettings());
    await svc.saveSettings({ memory: { ...m0, record: false } });
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '写个说明，要返工的那种');
    const d1 = await taskEnded(svc, id);
    expect(turnsOf(d1.events, 1).some((t) => t.title === '总结教训')).toBe(false);
    expect(await svc.listLessons()).toEqual([]);

    await svc.saveSettings({ memory: { ...m0, confirmNew: true, perTask: 99 } });
    expect((await svc.getSettings()).memory).toEqual({ record: true, use: true, confirmNew: true, perTask: 10 });
    await svc.sendGroupMessage(id, '再写个说明，要返工的那种');
    const d2 = await taskEnded(svc, id, 2);
    expect(ofTask(d2.events, 2, 'lessons.recorded')).toEqual([expect.objectContaining({ pending: true, added: [expect.objectContaining({ id: 'L1' })] })]);
    expect((await svc.listLessons())[0]).toMatchObject({ id: 'L1', status: 'pending' });

    // 等你确认的不提醒
    await svc.sendGroupMessage(id, '补个更新日志');
    const d3 = await taskEnded(svc, id, 3);
    expect(ofTask(d3.events, 3, 'lessons.used')).toEqual([]);
    for (const t of turnsOf(d3.events, 3)) expect(t.prompt).not.toContain('Lessons from past mistakes');

    // 确认之后提醒
    await svc.updateLesson('L1', { status: 'active' });
    await svc.sendGroupMessage(id, '再补个更新日志');
    const d4 = await taskEnded(svc, id, 4);
    expect(ofTask(d4.events, 4, 'lessons.used')).toHaveLength(1);
    expect(turnsOf(d4.events, 4).find((t) => t.pid === 'b')?.prompt).toContain(BLOCK);

    // 关掉「提醒团队」
    await svc.saveSettings({ memory: { ...(await svc.getSettings()).memory, use: false } });
    await svc.sendGroupMessage(id, '最后补个说明');
    const d5 = await taskEnded(svc, id, 5);
    expect(ofTask(d5.events, 5, 'lessons.used')).toEqual([]);
    for (const t of turnsOf(d5.events, 5)) expect(t.prompt).not.toContain('Lessons from past mistakes');
  }, 90_000);

  it('@ 成员直接对话：按相关程度最多带 3 条', async () => {
    const svc = await seeded([1, 2, 3, 4, 5].map((i) => ({ title: `第 ${i} 条教训`, lesson: `做法 ${i}`, scope: 'global' as const })));
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '@乙 看看这个', ['b']);
    const d = await taskEnded(svc, id);
    const used = ofType(d.events, 'lessons.used');
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ by: 'auto' });
    expect(used[0].lessons).toHaveLength(3);
    expect(work(d.events).find((t) => t.pid === 'b')?.prompt).toContain(BLOCK);
  });
});

describe('协同运行', () => {
  it('没有规划师和监工：按相关程度提醒；别的项目的不提醒、子文件夹算同一个项目；只和某个 agent 有关的只发给用它的成员；出了错由记录员自动记', async () => {
    const proj = tempDir('ac-mem-run-');
    const sub = join(proj, 'pkg');
    mkdirSync(sub);
    const svc = await seeded([
      { title: '交付前先跑测试', lesson: '先跑 npm test，全部通过再说做完了', scope: 'global', tags: ['测试'] },
      { title: '这个项目用 pnpm', lesson: '装依赖用 pnpm install', scope: 'project', project: proj },
      { title: '别的项目的约定', lesson: '不该出现', scope: 'project', project: tempDir('ac-mem-other-') },
      { title: 'Codex 爱改无关文件', lesson: '只改要求里提到的文件', scope: 'global', agents: ['codex'] },
    ]);
    const { summary, events, runId } = await runToEnd(svc, {
      task: '实现导出功能，交付前跑测试',
      mode: 'pipeline',
      cwd: sub,
      participants: [
        { id: 'p1', role: 'planner', agent: 'claude', permission: 'read' },
        { id: 'p2', role: 'implementer', agent: 'claude', permission: 'edit' },
        { id: 'p3', role: 'reviewer', agent: 'codex', permission: 'read' },
      ],
      options: { approvePlan: false },
    });
    expect(summary.status).toBe('done');
    const used = events.filter((e): e is Extract<RunEvent, { type: 'lessons.used' }> => e.type === 'lessons.used');
    expect(used).toHaveLength(1);
    expect(used[0].by).toBe('auto');
    expect(used[0].lessons.map((l) => l.id).sort()).toEqual(['L1', 'L2', 'L4']);
    const starts = events.filter((e): e is Extract<RunEvent, { type: 'turn.start' }> => e.type === 'turn.start');
    const claude = starts.find((t) => t.pid === 'p2')!;
    const codex = starts.find((t) => t.pid === 'p3')!;
    expect(claude.prompt).toContain(BLOCK);
    expect(claude.prompt).toContain('交付前先跑测试');
    expect(claude.prompt).toContain('- L2 [this project] 这个项目用 pnpm');
    expect(claude.prompt).not.toContain('Codex 爱改无关文件');
    expect(codex.prompt).toMatch(/- L4 \[about [^\]]+\] Codex 爱改无关文件/);
    for (const t of starts) expect(t.prompt).not.toContain('别的项目的约定');
    // 流水线第一轮评审没通过，没有监工：结束时记录员（第一个参与者的 agent，只读、新会话）总结教训
    const rec = starts.find((t) => t.title === '总结教训')!;
    expect(rec).toMatchObject({ pid: RECORDER_PID, agent: 'claude', permission: 'read' });
    expect(rec).toBe(starts.at(-1));
    expect(rec.prompt).toContain('**记录员** (recorder)');
    expect(rec.prompt).toContain('Access: READ-ONLY');
    expect(sectionIn(rec.prompt, "The user's request")).toBe('实现导出功能，交付前跑测试');
    expect(sectionIn(rec.prompt, 'What the team did (oldest first)')).toMatch(/\S/);
    expect(sectionIn(rec.prompt, 'Signs that something went wrong in this task')).toContain('第 1 轮未通过');
    expect(sectionIn(rec.prompt, 'Lessons the team was given for this task')).toContain('- L1 交付前先跑测试');
    expect(rec.prompt).not.toContain(BLOCK);
    const recorded = events.filter((e): e is Extract<RunEvent, { type: 'lessons.recorded' }> => e.type === 'lessons.recorded');
    expect(recorded).toEqual([expect.objectContaining({ by: 'recorder', pending: false, added: [expect.objectContaining({ id: 'L5', title: '提交评审前先自查错误处理和测试' })] })]);
    const after = await svc.listLessons();
    expect(after.find((l) => l.id === 'L5')).toMatchObject({ by: 'recorder', status: 'active', sources: [expect.objectContaining({ kind: 'run', id: runId, task: '实现导出功能，交付前跑测试' })] });
    expect(after.find((l) => l.id === 'L1')?.uses).toBe(1);
    expect(after.find((l) => l.id === 'L3')?.uses).toBe(0);
  });

  it('有规划师、没有监工：记录员用规划师的 agent；没出错就不总结', async () => {
    const svc = track(createService());
    const cwd = tempDir('ac-mem-run-');
    const run = (task: string) =>
      runToEnd(svc, {
        task,
        mode: 'pipeline',
        cwd,
        participants: [
          { id: 'p1', role: 'planner', agent: 'mock', permission: 'read' },
          { id: 'p2', role: 'implementer', agent: 'mock', permission: 'edit' },
          { id: 'p3', role: 'reviewer', agent: 'mock', permission: 'read' },
        ],
        options: { approvePlan: false },
        planner: { agent: 'codex', approve: false, writeDocs: false },
      });
    const { events } = await run('加个导出功能');
    const starts = events.filter((e): e is Extract<RunEvent, { type: 'turn.start' }> => e.type === 'turn.start');
    expect(starts.find((t) => t.title === '总结教训')).toMatchObject({ pid: RECORDER_PID, agent: 'codex', permission: 'read' });
    expect(events.find((e) => e.type === 'lessons.recorded')).toMatchObject({ by: 'recorder', added: [expect.objectContaining({ title: '提交评审前先自查错误处理和测试' })] });
    expect((await svc.listLessons())[0]).toMatchObject({ id: 'L1', by: 'recorder' });
  });

  it('有监工的流水线：评审打回算出错，监工总结时记下来，来源是这次运行', async () => {
    const svc = track(createService());
    const { events, runId } = await runToEnd(svc, {
      task: '加个导出功能',
      mode: 'pipeline',
      cwd: tempDir('ac-mem-run-'),
      participants: [
        { id: 'p1', role: 'planner', agent: 'mock', permission: 'read' },
        { id: 'p2', role: 'implementer', agent: 'mock', permission: 'edit' },
        { id: 'p3', role: 'reviewer', agent: 'mock', permission: 'read' },
      ],
      options: { approvePlan: false },
      supervisor: { agent: 'mock', fixRounds: 0, peekMin: 0 },
    });
    const starts = events.filter((e): e is Extract<RunEvent, { type: 'turn.start' }> => e.type === 'turn.start');
    const reflect = starts.find((t) => t.title === '总结教训');
    expect(reflect?.pid).toBe(SUPERVISOR_PID);
    expect(sectionIn(reflect!.prompt, 'Signs that something went wrong in this task')).toContain('第 1 轮未通过');
    const rec = events.find((e): e is Extract<RunEvent, { type: 'lessons.recorded' }> => e.type === 'lessons.recorded');
    expect(rec?.added.map((l) => l.title)).toEqual(['提交评审前先自查错误处理和测试']);
    expect((await svc.listLessons())[0].sources).toEqual([expect.objectContaining({ kind: 'run', id: runId, name: '流水线', task: '加个导出功能' })]);
  });
});

describe('哪些算出错', () => {
  it('预期失败的检查不算；验证没通过算，监工总结时记成这个项目的教训', async () => {
    const store = LessonStore.at(tempDir('ac-mem-ov-'));
    const emitted: RunEventBody[] = [];
    const cwd = tempDir('ac-mem-ovcwd-');
    const ctx = new RunContext({
      runId: 'r1',
      config: { task: '修个 bug', mode: 'tdd', cwd, participants: [{ id: 'w', role: 'implementer', agent: 'mock', permission: 'edit', label: '实现者' }], options: {} },
      settings: structuredClone(DEFAULT_SETTINGS),
      env: process.env,
      drivers: { mock: mockDriver },
      agentStatus: () => undefined,
      emit: (e) => emitted.push(e),
      signal: new AbortController().signal,
      worktreeBase: tempDir('ac-mem-wt-'),
      waitAnswer: () => new Promise(() => undefined),
    });
    await TaskMemory.attach(ctx, { store, settings: defaultMemorySettings(), cwd, task: ctx.task, source: SRC });
    const ov = new Oversight(ctx, { supervisor: { agent: 'mock', fixRounds: 0, peekMin: 0 } }, {
      env: () => ({ where: 'a test', team: '- 实现者', style: 'test', ownerHint: 'a member', cwd, language: 'Reply in Chinese.', task: ctx.task }),
      askUser: async () => '',
      resolveOwner: () => undefined,
      steer: 'prompt',
    });
    await ov.prepare();
    await ctx.check('node -e "process.exit(1)"', cwd, '新测试（预期失败）');
    await ov.reflect();
    expect(emitted.some((e) => e.type === 'turn.start')).toBe(false);

    await ctx.check('node -e "process.exit(2)"', cwd, '第 1 轮测试');
    await ov.reflect();
    ov.dispose();
    const turn = emitted.find((e): e is Extract<RunEventBody, { type: 'turn.start' }> => e.type === 'turn.start');
    expect(turn).toMatchObject({ pid: SUPERVISOR_PID, title: '总结教训' });
    const signs = sectionIn(turn!.prompt, 'Signs that something went wrong in this task');
    expect(signs).toContain('Verification `node -e "process.exit(2)"` [第 1 轮测试] failed (exit 2)');
    expect(signs).not.toContain('预期失败');
    expect(emitted.find((e) => e.type === 'lessons.recorded')).toMatchObject({ added: [expect.objectContaining({ id: 'L1', title: '说做完之前先跑一遍验证', scope: 'project' })] });
    expect(store.list()[0]).toMatchObject({ project: projectKey(cwd), sources: [SRC] });
  });
});

describe('接口和提示词', () => {
  it('接口里只能看、改、删（不能自己新加）；改、删都推送给界面；内容不对时报中文错误；设置里的条数限制在 1–10', async () => {
    expect(API_METHODS.filter((m) => /lesson/i.test(m)).sort()).toEqual(['deleteLesson', 'listLessons', 'updateLesson']);
    const svc = await seeded([{ title: '别把密钥写进日志', lesson: '打印配置前先去掉密钥', scope: 'global', severity: 'high' }]);
    expect('addLesson' in svc).toBe(false);
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    expect(await svc.listLessons()).toEqual([expect.objectContaining({ id: 'L1', severity: 'high', pinned: false })]);
    await expect(svc.updateLesson('L1', { title: '  ' })).rejects.toThrow('请写上这是什么错');
    await expect(svc.updateLesson('L1', { lesson: '' })).rejects.toThrow('请写上以后怎么做');
    const l = await svc.updateLesson('L1', { title: '日志里别出现密钥', pinned: true, tags: ['安全'] });
    expect(l).toMatchObject({ id: 'L1', title: '日志里别出现密钥', lesson: '打印配置前先去掉密钥', pinned: true, tags: ['安全'] });
    expect((await svc.updateLesson('L1', { status: 'off' })).status).toBe('off');
    await expect(svc.updateLesson('L9', { status: 'off' })).rejects.toThrow('这条错误记忆已经不在了');
    await svc.deleteLesson('L1');
    expect(await svc.listLessons()).toEqual([]);
    const lessonPushes = pushes.filter((p): p is Extract<PushMessage, { kind: 'lessons' }> => p.kind === 'lessons');
    expect(lessonPushes.map((p) => [p.lessons.length, p.added])).toEqual([
      [1, 0],
      [1, 0],
      [0, 0],
    ]);
    await svc.saveSettings({ memory: { record: true, use: true, confirmNew: false, perTask: 0 } });
    expect((await svc.getSettings()).memory.perTask).toBe(1);
  });

  it('规划师：有候选时才要 use_lessons；监工总结的提示词里有出错的迹象、提醒过的、用到的 agent', () => {
    const env = { where: 'a test', team: '- M1 · 甲', style: 'test', ownerHint: 'a member', cwd: '/tmp/x', language: 'Reply in Chinese.', task: '修 bug' };
    const without = plannerPrompts(env, { withBlueprint: false });
    expect(without.full).not.toContain('use_lessons');
    const withL = plannerPrompts(env, { withBlueprint: false, lessons: '- L1 交付前先跑测试 — 先跑 npm test' });
    expect(withL.full).toContain('## Lessons from past mistakes (candidates)\n- L1 交付前先跑测试');
    expect(withL.full).toContain('"use_lessons": [');
    expect(withL.full).toContain('5. Past mistakes:');
    expect(withL.full).toContain('{"complexity": "trivial", "summary": "...", "use_lessons": []}');
    expect(plannerPrompts(env, { withBlueprint: true, lessons: '- L1 x — y' }).full).toContain('6. Past mistakes:');
    const r = supervisorReflectPrompts(
      env,
      { card: '', since: [], all: [], now: '', planChanged: false },
      { mistakes: ['Acceptance round 1 did not pass: 缺测试'], given: '- L1 交付前先跑测试 — 先跑', similar: '', agents: '- mock = 演示 Agent — used by 乙' },
    );
    for (const p of [r.full, r.delta]) {
      expect(p).toContain('## Lessons to record');
      expect(sectionIn(p, 'Signs that something went wrong in this task')).toBe('- Acceptance round 1 did not pass: 缺测试');
      expect(sectionIn(p, 'Lessons the team was given for this task')).toBe('- L1 交付前先跑测试 — 先跑');
      expect(p).not.toContain('## Similar lessons already recorded');
      expect(p).toContain('"repeated"');
    }
  });

  it('时间线：提醒了哪几条、监工或记录员新记的和又犯了的，各是一行（以前的记录没写谁记的，算监工）', () => {
    const ref = { id: 'L1', title: 't', lesson: 'x', scope: 'global' as const, count: 2 };
    const v = applyEvents(emptyView('r'), [
      { seq: 1, ts: 1, type: 'lessons.used', by: 'planner', lessons: [ref] },
      { seq: 2, ts: 2, type: 'lessons.recorded', added: [], repeated: [ref], pending: false },
      { seq: 3, ts: 3, type: 'lessons.recorded', added: [ref], repeated: [], pending: true, by: 'recorder' },
    ] as AnyEvent[]);
    expect(v.items).toEqual([
      { kind: 'lessons', key: 'e1', mode: 'used', by: 'planner', lessons: [ref], repeated: [], ts: 1 },
      { kind: 'lessons', key: 'e2', mode: 'recorded', recordedBy: 'supervisor', lessons: [], repeated: [ref], pending: false, ts: 2 },
      { kind: 'lessons', key: 'e3', mode: 'recorded', recordedBy: 'recorder', lessons: [ref], repeated: [], pending: true, ts: 3 },
    ]);
  });
});
