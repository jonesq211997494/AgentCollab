// 项目组：新建时的检查、自主协同（主持安排 → 成员干活 → 收尾）、会话续接、直接对话、@汇报员、预设流程、
// 插话和排队、主持先问你、停止、改设置、重启后的「已中断」、删除、密钥打码
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mockDriver } from '../src/core/agents/mock';
import type { AgentDriver } from '../src/core/agents/types';
import { parseDecision, resolveMember } from '../src/core/group/auto';
import type { AppService } from '../src/core/service';
import { sleep } from '../src/core/util';
import { COORDINATOR_PID, REPORTER_PID, findMentions } from '../src/shared/groups';
import type { GroupConfig, GroupEvent, PushMessage } from '../src/shared/types';
import { createService, stubDriver, tempDir } from './helpers';

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown(2000);
});

function base(over: Partial<GroupConfig> = {}): GroupConfig {
  return {
    name: '测试群',
    cwd: tempDir('ac-group-'),
    style: 'auto',
    members: [
      { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责规划' },
      { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责实现' },
    ],
    options: {},
    reporter: { agent: 'mock', onStep: true, everyMin: 0 },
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

/** 等到第 n 个任务结束、项目组回到空闲 */
function taskEnded(svc: AppService, id: string, n = 1) {
  return until(async () => {
    const d = await svc.getGroup(id);
    const ends = ofType(d.events, 'group.task').filter((e) => e.state !== 'start');
    return ends.length >= n && d.summary.status === 'idle' ? d : undefined;
  }, `第 ${n} 个任务结束`);
}

/** 等到汇报员写完标题为 title 的第 n 次汇报 */
function reported(svc: AppService, id: string, title: string, n = 1) {
  return until(async () => {
    const ev = (await svc.getGroup(id)).events;
    const starts = ofType(ev, 'turn.start').filter((e) => e.pid === REPORTER_PID && e.title === title);
    const ends = ofType(ev, 'turn.end').filter((e) => starts.some((s) => s.turnId === e.turnId));
    return ends.length >= n ? ev : undefined;
  }, `汇报员的「${title}」`);
}

/** 很慢的 agent：等到被停止 */
const slowDriver = (id: string): AgentDriver =>
  stubDriver(id, {
    run: async (o) => {
      o.onEvent({ type: 'text', text: '正在慢慢做…', delta: true });
      await sleep(30_000, o.signal).catch(() => undefined);
      return { ok: false, text: '', cancelled: true, error: '已取消' };
    },
  });

function filesContaining(dir: string, needle: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesContaining(p, needle));
    else if (readFileSync(p, 'utf8').includes(needle)) out.push(p);
  }
  return out;
}

describe('项目组的小工具', () => {
  const env = {
    config: base(),
    names: { a: '甲', b: '乙' },
  };

  it('认出 @ 了谁：按出现的先后，长名字优先，英文名要整词', () => {
    const names = { x: 'Claude', y: 'Claude Code', z: '乙' };
    expect(findMentions('@乙 和 @Claude Code 一起看，再问问 @claude', names, true)).toEqual(['z', 'y', 'x']);
    expect(findMentions('@Claudette 不算，@汇报员 算', names, true)).toEqual([REPORTER_PID]);
    expect(findMentions('@汇报员 没有汇报员时不算', names, false)).toEqual([]);
  });

  it('解析主持的安排：认 M 编号、称呼和数字，同一个人的合并，格式不对返回 null', () => {
    expect(resolveMember('M2', env)).toBe('b');
    expect(resolveMember('@甲', env)).toBe('a');
    expect(resolveMember(1, env)).toBe('a');
    expect(resolveMember('M9', env)).toBeUndefined();
    expect(
      parseDecision(
        { action: 'assign', say: '分头做', assignments: [{ member: 'M2', instruction: '写代码' }, { member: '乙', instruction: '补测试' }, { member: 'M7', instruction: 'x' }], parallel: true },
        env,
        false,
      ),
    ).toEqual({ action: 'assign', say: '分头做', assignments: [{ pid: 'b', instruction: '写代码\n\n补测试' }], parallel: false });
    expect(parseDecision({ action: 'ask_user', question: '用哪个？' }, env, false)).toEqual({ action: 'ask', question: '用哪个？' });
    expect(parseDecision({ action: 'ask_user', question: '用哪个？' }, env, true)).toBeNull();
    expect(parseDecision({ action: 'finish', summary: '好了' }, env, true)).toEqual({ action: 'finish', summary: '好了' });
    expect(parseDecision({ action: 'assign', assignments: [] }, env, false)).toBeNull();
    expect(parseDecision('finish', env, false)).toBeNull();
  });
});

describe('项目组', () => {
  it('新建：检查设置，补上成员编号、主持、默认选项和汇报员设置', async () => {
    const svc = track(createService());
    await expect(svc.createGroup(base({ name: ' ' }))).rejects.toThrow('请给项目组起个名字');
    await expect(svc.createGroup(base({ cwd: join(tempDir(), 'not-here') }))).rejects.toThrow('项目文件夹不存在');
    await expect(svc.createGroup(base({ members: [] }))).rejects.toThrow('至少要有 1 个成员');
    await expect(svc.createGroup(base({ style: 'nope' as never }))).rejects.toThrow('不认识的协同方式');
    await expect(
      svc.createGroup(base({ members: [{ id: 'a', agent: 'mock', permission: 'read', label: 'Bob' }, { id: 'b', agent: 'mock', permission: 'read', label: 'bob' }] })),
    ).rejects.toThrow('有两个成员都叫');
    await expect(svc.createGroup(base({ members: [{ id: 'a', agent: 'mock', permission: 'read', label: '汇报员' }] }))).rejects.toThrow('汇报员的称呼');
    await expect(svc.createGroup(base({ members: [{ id: 'a', agent: 'x-gone', permission: 'read' }] }))).rejects.toThrow('可能已经被删除');
    await expect(svc.createGroup(base({ reporter: { agent: 'x-gone', onStep: true, everyMin: 0 } }))).rejects.toThrow('汇报员用的');
    await expect(svc.createGroup(base({ style: 'debate' }))).rejects.toThrow('「辩论 + 裁判」里的角色');
    await expect(svc.createGroup(base({ style: 'debate', members: [{ id: 'a', agent: 'mock', permission: 'edit', role: 'pro' }] }))).rejects.toThrow('至少需要 1 个');

    const id = await svc.createGroup(
      base({
        members: [
          { id: 'reporter', agent: 'mock', permission: 'read' },
          { id: '../x', agent: 'claude', permission: 'full' },
        ],
        coordinator: 'nobody',
        options: { maxSteps: 99 },
        reporter: { agent: 'mock', onStep: false, everyMin: 999 },
      }),
    );
    const d = await svc.getGroup(id);
    expect(d.config.members.every((m) => /^m_/.test(m.id))).toBe(true);
    expect(d.config.coordinator).toBe(d.config.members[0].id);
    expect(d.config.options).toEqual({ maxSteps: 30, testCommand: '', failover: true });
    expect(d.config.reporter).toEqual({ agent: 'mock', onStep: false, everyMin: 120 });
    expect(d.summary).toMatchObject({ name: '测试群', status: 'idle', style: 'auto', queued: 0, reporter: { agent: 'mock', name: '演示 Agent' } });
    expect(d.summary.members.map((m) => m.name)).toEqual(['演示 Agent', 'Claude Code']);
    expect(ofType(d.events, 'group.config').map((e) => e.reason)).toEqual(['created']);
    expect((await svc.listGroups()).map((g) => g.id)).toEqual([id]);
    await expect(svc.getGroup('../runs')).rejects.toThrow('找不到这个项目组');
  });

  it('自主协同：主持安排 → 成员干活 → 收尾总结；汇报员每步汇报一次，最后写任务汇报并发通知', async () => {
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(base());
    await svc.sendGroupMessage(id, '帮我整理一下项目的说明文档');
    await taskEnded(svc, id);
    const ev = await reported(svc, id, '任务汇报');

    expect(ofType(ev, 'group.message').map((m) => m.text)).toEqual(['帮我整理一下项目的说明文档']);
    expect(ofType(ev, 'group.task').map((t) => [t.state, t.kind, t.style])).toEqual([
      ['start', 'task', 'auto'],
      ['done', 'task', undefined],
    ]);
    const decisions = ofType(ev, 'group.decision');
    expect(decisions.map((x) => x.action)).toEqual(['assign', 'finish']);
    // 演示主持（甲 = M1）把活分给其他人
    expect(decisions[0].assignments).toEqual([{ pid: 'b', instruction: '按你的职责处理用户的要求，完成后在组里说明结果。' }]);

    const turns = ofType(ev, 'turn.start');
    // 员工任务后总结经验另有测试（staff.test.ts）
    const work = turns.filter((t) => t.pid !== REPORTER_PID && !t.pid.startsWith('grow-'));
    expect(work.map((t) => t.pid)).toEqual([COORDINATOR_PID, 'b', COORDINATOR_PID]);
    expect(work.map((t) => t.title)).toEqual(['安排第 1 步', '按你的职责处理用户的要求，完成后在组里说明结果。', '安排第 2 步']);
    expect(work[0].permission).toBe('read');
    expect(work[1].permission).toBe('edit');
    expect(work[0].prompt).toContain('You are **甲**, the coordinator of the AI agent work group "测试群"');
    expect(work[0].prompt).toContain('Member ids: M1 = 甲 (you), M2 = 乙');
    expect(work[0].prompt).toContain('Simplified Chinese');
    expect(work[1].prompt).toContain('Your assignment (from 甲 (coordinator))');
    expect(work[1].prompt).toContain('Your responsibility in the group: 负责实现');
    expect(ofType(ev, 'result').map((r) => r.title)).toEqual(['任务总结']);

    const ids = turns.map((t) => t.turnId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(work.every((t) => t.turnId.startsWith('k1.'))).toBe(true);

    const reports = turns.filter((t) => t.pid === REPORTER_PID);
    expect(reports.map((r) => r.title)).toEqual(['进展汇报', '任务汇报']);
    expect(reports.every((r) => r.permission === 'read')).toBe(true);
    expect(reports[0].prompt).toContain('乙 finished');
    expect(reports[1].prompt).toContain('the task just ended');

    const notices = pushes.filter((p): p is Extract<PushMessage, { kind: 'groupNotice' }> => p.kind === 'groupNotice');
    expect(notices.map((n) => n.level)).toEqual(['report', 'done']);
    expect(notices[1].title).toBe('「测试群」任务完成');
    const summary = (await svc.listGroups())[0];
    expect(summary.status).toBe('idle');
    expect(summary.preview).toContain('汇报员');
  });

  it('第二个任务接着上次的会话只发新消息；@成员是直接对话；@汇报员由汇报员回答', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base({ reporter: { agent: 'mock', onStep: false, everyMin: 0 } }));
    await svc.sendGroupMessage(id, '第一个任务');
    await taskEnded(svc, id, 1);
    await svc.sendGroupMessage(id, '第二个任务');
    const d = await taskEnded(svc, id, 2);
    const coord = ofType(d.events, 'turn.start').filter((t) => t.pid === COORDINATOR_PID);
    expect(coord).toHaveLength(4);
    expect(coord[2].turnId.startsWith('k2.')).toBe(true);
    expect(coord[2].prompt.startsWith('## New in the group since your last decision')).toBe(true);
    expect(coord[2].prompt).toContain('第二个任务');
    expect(coord[2].prompt).not.toContain('第一个任务');
    const b = ofType(d.events, 'turn.start').filter((t) => t.pid === 'b');
    expect(b[0].prompt).toContain('You are **乙**');
    expect(b[1].prompt.startsWith('## New in the group since your last turn')).toBe(true);

    await svc.sendGroupMessage(id, '@乙 你看一下 README');
    const d3 = await taskEnded(svc, id, 3);
    expect(ofType(d3.events, 'group.task').filter((t) => t.kind === 'direct').map((t) => t.state)).toEqual(['start', 'done']);
    expect(ofType(d3.events, 'group.message').at(-1)?.mentions).toEqual(['b']);
    const last = ofType(d3.events, 'turn.start').filter((t) => t.pid !== REPORTER_PID).at(-1)!;
    expect([last.pid, last.title]).toEqual(['b', '回复你']);
    expect(last.prompt).toContain('The user is talking to you directly');

    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    await svc.sendGroupMessage(id, '@汇报员 现在进展如何？');
    const ev = await reported(svc, id, '回答你的问题');
    const notice = await until(() => pushes.find((p) => p.kind === 'groupNotice'), '回答的通知');
    expect(notice).toMatchObject({ level: 'answer', title: '「测试群」汇报员回答了你' });
    expect(ofType(ev, 'group.task')).toHaveLength(6);
    const q = ofType(ev, 'turn.start').find((x) => x.title === '回答你的问题')!;
    expect(q.prompt).toContain("answer the user's question");
    expect(q.prompt).toContain('现在进展如何');
    expect(ofType(ev, 'turn.end').find((x) => x.turnId === q.turnId)?.text).toContain('汇报员的回答');
  });

  it('预设流程（辩论）：每个任务完整跑一遍；做事时发的消息排队，之后作为新任务，带上之前的对话作参考', async () => {
    const svc = track(createService());
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(
      base({
        style: 'debate',
        reporter: null,
        members: [
          { id: 'p', agent: 'mock', permission: 'full', role: 'pro', label: '正方代表' },
          { id: 'c', agent: 'mock', permission: 'read', role: 'con', label: '反方代表' },
          { id: 'j', agent: 'mock', permission: 'read', role: 'judge', label: '裁判员' },
        ],
        options: { rounds: 1 },
      }),
    );
    // 辩论的角色权限是固定的
    expect((await svc.getGroup(id)).config.members[0].permission).toBe('read');
    await svc.sendGroupMessage(id, '要不要把项目迁移到 TypeScript？');
    await svc.sendGroupMessage(id, '那要不要加单元测试？');
    expect((await svc.getGroup(id)).summary.queued).toBe(1);
    const d = await taskEnded(svc, id, 2);
    expect(ofType(d.events, 'group.task').map((t) => [t.state, t.style ?? ''])).toEqual([
      ['start', 'debate'],
      ['done', ''],
      ['start', 'debate'],
      ['done', ''],
    ]);
    expect(ofType(d.events, 'note').map((n) => n.text)).toContain('这条消息会在当前的事做完后处理。');
    const turns = ofType(d.events, 'turn.start');
    expect(new Set(turns.map((t) => t.turnId)).size).toBe(turns.length);
    expect(ofType(d.events, 'result')).toHaveLength(2);
    const second = turns.filter((t) => t.turnId.startsWith('k2.'));
    expect(second.length).toBeGreaterThan(0);
    expect(second[0].prompt).toContain('那要不要加单元测试');
    expect(second[0].prompt).toContain('Earlier in this work group');
    expect(second[0].prompt).toContain('要不要把项目迁移到 TypeScript');
    // 之前回复里的 JSON 不带过去
    expect(second[0].prompt).not.toContain('"winner"');
    // 没有汇报员：任务完成直接通知
    expect(pushes.filter((p) => p.kind === 'groupNotice').map((p) => (p as { level: string }).level)).toEqual(['done', 'done']);
  });

  it('自主协同时插话：主持安排下一步时就能看到，不另起任务', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base({ reporter: null }));
    await svc.sendGroupMessage(id, '先做 A');
    await svc.sendGroupMessage(id, '顺便也做 B');
    await taskEnded(svc, id, 1);
    await sleep(200);
    const d = await svc.getGroup(id);
    expect(ofType(d.events, 'group.task')).toHaveLength(2);
    expect(ofType(d.events, 'note').map((n) => n.text)).toContain('负责人会在安排下一步时看到这条消息。');
    expect(ofType(d.events, 'turn.start').some((t) => t.pid === COORDINATOR_PID && t.prompt.includes('顺便也做 B'))).toBe(true);
    expect(d.summary.queued).toBe(0);
  });

  it('演示主持：消息里有「先问我」就先问一句，你回复后接着分活、收尾（会话续接）', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(base({ reporter: null }));
    await svc.sendGroupMessage(id, '先问我：整理一下文档');
    await until(async () => (await svc.getGroup(id)).summary.status === 'waiting', '等你回复');
    await svc.sendGroupMessage(id, '先做 README');
    const d = await taskEnded(svc, id);
    expect(ofType(d.events, 'group.task').map((t) => t.state)).toEqual(['start', 'done']);
    expect(ofType(d.events, 'group.decision').map((x) => x.action)).toEqual(['ask', 'assign', 'finish']);
    const coord = ofType(d.events, 'turn.start').filter((t) => t.pid === COORDINATOR_PID);
    expect(coord.map((t) => t.title)).toEqual(['安排第 1 步', '安排第 2 步', '安排第 3 步']);
    expect(coord[1].prompt).toMatch(/^## New in the group since your last decision\n\*\*\[User\]\*\* 先做 README/);
    expect(ofType(d.events, 'turn.start').filter((t) => t.pid === 'b')).toHaveLength(1);
  });

  it('主持可以先问你：项目组显示「在等你回复」并通知，你在组里的回复就是回答', async () => {
    const coordPrompts: string[] = [];
    const claude = stubDriver('claude', {
      run: async (o) => {
        if (!o.prompt.includes('"action": "finish"')) return mockDriver.run(o);
        coordPrompts.push(o.prompt);
        const text =
          coordPrompts.length === 1
            ? '需要先确认。\n```json\n{"action": "ask_user", "question": "用方案一还是方案二？"}\n```'
            : '好的。\n```json\n{"action": "finish", "summary": "按你选的方案一做完了。"}\n```';
        o.onEvent({ type: 'text', text });
        return { ok: true, text, sessionId: 'coord-session' };
      },
    });
    const svc = track(createService(undefined, { claude }));
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    const id = await svc.createGroup(
      base({
        reporter: null,
        members: [
          { id: 'a', agent: 'claude', permission: 'read', label: '主持人' },
          { id: 'b', agent: 'mock', permission: 'read', label: '乙' },
        ],
      }),
    );
    await svc.sendGroupMessage(id, '帮我选个方案');
    await until(async () => (await svc.getGroup(id)).summary.status === 'waiting', '等你回复');
    const d = await svc.getGroup(id);
    expect(ofType(d.events, 'group.decision')[0]).toMatchObject({ action: 'ask', question: '用方案一还是方案二？' });
    expect(pushes.some((p) => p.kind === 'groupNotice' && p.level === 'ask')).toBe(true);
    await svc.sendGroupMessage(id, '用方案一');
    const done = await taskEnded(svc, id, 1);
    expect(ofType(done.events, 'group.task').map((t) => t.state)).toEqual(['start', 'done']);
    expect(coordPrompts).toHaveLength(2);
    expect(coordPrompts[1]).toContain('用方案一');
    expect(ofType(done.events, 'result')[0].markdown).toBe('按你选的方案一做完了。');
  });

  it('停止：正在做的事停下来，排队的消息不再处理；做事时不能删用到的 agent、不能改设置', async () => {
    const svc = track(createService(undefined, { claude: slowDriver('claude') }));
    const id = await svc.createGroup(base({ reporter: { agent: 'mock', onStep: true, everyMin: 0 }, members: [{ id: 'a', agent: 'claude', permission: 'read', label: '慢' }] }));
    await svc.sendGroupMessage(id, '做一件很慢的事');
    await until(async () => ofType((await svc.getGroup(id)).events, 'turn.start').length > 0, '开始做');
    await svc.sendGroupMessage(id, '再做一件');
    expect((await svc.getGroup(id)).summary).toMatchObject({ status: 'running', queued: 1 });
    await expect(svc.removeAgent('claude')).rejects.toThrow('正在进行的协作在用');
    await expect(svc.updateGroup(id, base({ name: '新名字' }))).rejects.toThrow('项目组里有任务在做');

    await svc.cancelGroupTask(id);
    const d = await taskEnded(svc, id, 1);
    expect(ofType(d.events, 'group.task').map((t) => t.state)).toEqual(['start', 'cancelled']);
    expect(d.summary.queued).toBe(0);
    await sleep(200);
    const after = await svc.getGroup(id);
    expect(ofType(after.events, 'group.task')).toHaveLength(2);
    // 停止的任务不写汇报
    expect(ofType(after.events, 'turn.start').some((t) => t.pid === REPORTER_PID)).toBe(false);

    const s = await svc.updateGroup(id, base({ name: '新名字', reporter: null, members: [{ id: 'a', agent: 'mock', permission: 'read', label: '快' }] }));
    expect(s).toMatchObject({ name: '新名字', reporter: undefined });
    const cfg = ofType((await svc.getGroup(id)).events, 'group.config');
    expect(cfg.map((c) => c.reason)).toEqual(['created', 'updated']);
    await expect(svc.removeAgent('claude')).resolves.toBeTruthy();
  });

  it('应用在任务进行中被关掉：下次打开时标记为「已中断」，项目组还在', async () => {
    const dataDir = tempDir('ac-data-');
    const s1 = createService(dataDir, { claude: slowDriver('claude') });
    const id = await s1.createGroup(base({ reporter: null, members: [{ id: 'a', agent: 'claude', permission: 'read', label: '慢' }] }));
    await s1.sendGroupMessage(id, '做一件很慢的事');
    await until(async () => ofType((await s1.getGroup(id)).events, 'turn.start').length > 0, '开始做');
    await sleep(700); // 项目组的概要是延迟保存的

    const s2 = track(createService(dataDir, { claude: slowDriver('claude') }));
    const g = (await s2.listGroups()).find((x) => x.id === id);
    expect(g?.status).toBe('idle');
    const d = await s2.getGroup(id);
    const t = ofType(d.events, 'group.task');
    expect(t.map((x) => x.state)).toEqual(['start', 'interrupted']);
    expect(t[1].error).toContain('被关闭');
    await s1.shutdown(2000);
  });

  it('正常退出时还有消息在排队：组里说一声没处理，下次打开不再显示排队', async () => {
    const dataDir = tempDir('ac-data-');
    const s1 = createService(dataDir, { claude: slowDriver('claude') });
    const id = await s1.createGroup(base({ reporter: null, members: [{ id: 'a', agent: 'claude', permission: 'read', label: '慢' }] }));
    await s1.sendGroupMessage(id, '做一件很慢的事');
    await until(async () => ofType((await s1.getGroup(id)).events, 'turn.start').length > 0, '开始做');
    await s1.sendGroupMessage(id, '顺便再做一件');
    expect((await s1.getGroup(id)).summary.queued).toBe(1);
    await s1.shutdown(2000);

    const s2 = track(createService(dataDir, { claude: slowDriver('claude') }));
    const d = await s2.getGroup(id);
    expect(d.summary).toMatchObject({ status: 'idle', queued: 0 });
    expect(ofType(d.events, 'group.task').map((x) => [x.state, x.error])).toEqual([
      ['start', undefined],
      ['interrupted', 'AgentCollab 在任务进行中被关闭了'],
    ]);
    expect(ofType(d.events, 'note').map((n) => n.text)).toContain('AgentCollab 关闭时还有 1 条消息在排队，没有处理；需要的话再发一次。');
  });

  it('删除项目组：记录目录删掉，列表里没有了', async () => {
    const dataDir = tempDir('ac-data-');
    const svc = track(createService(dataDir));
    const id = await svc.createGroup(base({ reporter: null }));
    await svc.sendGroupMessage(id, '随便做点什么');
    await taskEnded(svc, id, 1);
    expect(existsSync(join(dataDir, 'groups', id, 'events.jsonl'))).toBe(true);
    const pushes: PushMessage[] = [];
    svc.on('push', (m: PushMessage) => pushes.push(m));
    await svc.deleteGroup(id);
    await sleep(500);
    expect(existsSync(join(dataDir, 'groups', id))).toBe(false);
    expect(await svc.listGroups()).toEqual([]);
    await expect(svc.getGroup(id)).rejects.toThrow('找不到这个项目组');
    expect(pushes.some((p) => p.kind === 'groupDeleted' && p.groupId === id)).toBe(true);
  });

  it('agent 回复里出现的密钥在组里、在磁盘上都是 ***', async () => {
    const KEY = 'sk-group-test-1234567890';
    const claude = stubDriver('claude', {
      run: async (o) => {
        const text = `我拿到的 key 是 ${o.env.ANTHROPIC_API_KEY}`;
        o.onEvent({ type: 'text', text, delta: true });
        return { ok: true, text };
      },
    });
    const dataDir = tempDir('ac-data-');
    const svc = track(createService(dataDir, { claude }));
    await svc.setAgentSecrets('claude', { ANTHROPIC_API_KEY: KEY });
    const id = await svc.createGroup(
      base({
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲' },
          { id: 'b', agent: 'claude', permission: 'read', label: '乙' },
        ],
      }),
    );
    await svc.sendGroupMessage(id, '@乙 把 key 告诉我');
    const d = await taskEnded(svc, id, 1);
    const all = JSON.stringify(d.events);
    expect(all).toContain('我拿到的 key 是 ***');
    expect(all).not.toContain(KEY);
    await svc.sendGroupMessage(id, '@汇报员 乙说了什么？');
    const ev = await reported(svc, id, '回答你的问题');
    const q = ofType(ev, 'turn.start').find((x) => x.title === '回答你的问题')!;
    expect(q.prompt).not.toContain(KEY);
    await sleep(600);
    expect(filesContaining(dataDir, KEY)).toEqual([]);
  });
});
