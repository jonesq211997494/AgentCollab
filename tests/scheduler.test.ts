import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { costs, schedule, type Candidate } from '../src/core/group/scheduler';
import { roleCandidate } from '../src/shared/groups';
import type { GroupEvent } from '../src/shared/types';
import { createService, stubDriver, tempDir } from './helpers';

const ready = { id: 'mock', installed: true, loggedIn: true };
function member(id: string, overrides: Partial<Candidate> = {}): Candidate {
  return { id, permission: 'edit', profile: '', xp: 0, pinned: false, limited: false, status: ready, ...overrides };
}

const assignment = { pid: 'a', instruction: '检查页面样式' };
const pick = (...members: Candidate[]) => schedule([assignment], members, '')[0];

describe('智能调度', () => {
  it('优先匹配本步指令和员工技能，同专长看经验；指令不明确时按任务匹配模型', () => {
    const skilled = roleCandidate(member('b'), { skills: [{ name: 'React', xp: 8, lastAt: 1 }] });
    const team = [member('a', { profile: '前端', cost: 0 }), member('b', skilled), member('c', { model: 'sql-pro' })];
    expect(schedule([assignment], team, '检查数据库')[0]).toMatchObject({ pid: 'b', reason: expect.stringContaining('前端') });
    expect(schedule([{ pid: 'a', instruction: '检查一下' }], team, '检查数据库')[0]).toMatchObject({
      pid: 'c', reason: expect.stringContaining('后端'),
    });
  });

  it('只能同权限替换，不能把写任务交给只读成员或为其提权', () => {
    const read = member('r', { permission: 'read', profile: '前端' });
    const full = member('f', { permission: 'full', profile: '前端' });
    expect(pick(member('a'), read, full).pid).toBe('a');
    expect(() => schedule([{ pid: 'r', instruction: '修改页面' }], [read, member('a'), full], '')).toThrow('没有可用的同权限成员');
  });

  it('固定成员不替换别人，也不能被别人替换，即使已限额', () => {
    const fixed = member('a', { pinned: true });
    const expert = member('b', { profile: '前端' });
    expect(pick(fixed, expert)).toMatchObject({ pid: 'a', reason: expect.stringContaining('固定成员') });
    expect(pick(member('a'), { ...expert, pinned: true }).pid).toBe('a');
    expect(() => pick({ ...fixed, limited: true }, expert)).toThrow('没有可用的同权限成员');
  });

  it('排除限额、未检测、未安装、损坏和未登录的成员；登录未知可兜底但不当成已登录', () => {
    const unknown = member('a', { status: { ...ready, loggedIn: null } });
    const unavailable = [
      member('b', { limited: true }),
      member('c', { status: undefined }),
      member('d', { status: { ...ready, installed: false } }),
      member('e', { status: { ...ready, broken: true } }),
      member('f', { status: { ...ready, loggedIn: false } }),
    ].map(c => ({ ...c, profile: '前端' }));
    expect(pick(unknown, ...unavailable)).toMatchObject({ pid: 'a', reason: expect.stringContaining('登录未知') });
    expect(pick(unknown, member('b')).pid).toBe('b');
    expect(() => pick(member('b'))).toThrow('无法识别');
  });

  it('只统计同一 agent 和模型至少两次成功且有有效费用的回合；同分优先低价，未知不算免费', () => {
    const history: GroupEvent[] = [];
    function turn(agent: string, model: string, costUsd?: number, ok = true) {
      const seq = history.length + 1;
      const ids = { turnId: String(seq), pid: 'a', ts: seq };
      history.push(
        { ...ids, seq, type: 'turn.start', agent, model, title: '', prompt: '', cwd: '', permission: 'edit' },
        { ...ids, seq: seq + 1, type: 'turn.end', ok, text: '', durationMs: 1, usage: { costUsd } },
      );
    }
    turn('mock', 'x', 0.5);
    turn('mock', 'y', 2);
    turn('other', 'x', 3);
    turn('mock', 'x', 4, false);
    turn('mock', 'x');
    turn('mock', 'x', -1);
    turn('mock', 'x', NaN);
    const model = { agent: 'mock', model: 'x' };
    expect(costs(history)(model)).toBeUndefined();
    turn('mock', 'x', 0);
    const cost = costs(history)(model);
    expect(cost).toBe(0.25);
    expect(pick(member('a'), member('b', { cost: 1 }), member('c', { cost }))).toMatchObject({
      pid: 'c', reason: expect.stringContaining('历史均价 $0.2500/回合'),
    });
  });

  it('同分同价保留原指派；替补顺序不随候选列表变化', () => {
    const b = member('b'), c = member('c'), original = member('a', { limited: true });
    expect(schedule([{ ...assignment, pid: 'c' }], [b, c], '')[0].pid).toBe('c');
    expect(pick(original, c, b).pid).toBe('b');
    expect(pick(b, c, original).pid).toBe('b');
  });

  it('同批只安排每人一次，即使最佳替补是下一项的原负责人', () => {
    const batch = [assignment, { pid: 'b', instruction: '检查接口' }];
    const expert = member('b', { profile: '前端 后端' });
    expect(schedule(batch, [member('a'), expert], '').map(a => a.pid)).toEqual(['b', 'a']);
    expect(() => schedule(batch, [member('a', { limited: true }), expert], '')).toThrow('没有可用的同权限成员');
  });
});

it('服务层 runAuto：实际调用与 group.decision 一致，显式 @ 仍交给指定成员', async () => {
  const root = tempDir('ac-scheduler-');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const calls: string[] = [];
  let step = 0;
  const driver = stubDriver('mock', {
    run: async ({ model, permission, onEvent }) => {
      if (permission === 'edit') calls.push(model!);
      const text = model === 'lead' ? JSON.stringify(++step === 1
        ? { action: 'assign', assignments: [{ member: '甲', instruction: assignment.instruction }] }
        : { action: 'finish', summary: '检查完成' }) : '已检查';
      onEvent({ type: 'text', text });
      return { ok: true, text };
    },
  });
  const svc = createService(root, { mock: driver }, []);
  try {
    const id = await svc.createGroup({
      name: '调度测试', cwd, style: 'auto', coordinator: 'lead', smartScheduling: true, options: {},
      members: [
        { id: 'lead', agent: 'mock', model: 'lead', label: '组长', permission: 'read' },
        { id: 'a', agent: 'mock', model: 'general', label: '甲', permission: 'edit' },
        { id: 'b', agent: 'mock', model: 'frontend-pro', label: '乙', permission: 'edit' },
      ],
    });
    const send = async (text: string, kind: 'task' | 'direct') => {
      const before = (await svc.getGroup(id)).events.length;
      await svc.sendGroupMessage(id, text);
      return vi.waitFor(async () => {
        const { summary, events } = await svc.getGroup(id);
        const added = events.slice(before);
        expect(summary.status).toBe('idle');
        expect(added).toContainEqual(expect.objectContaining({ type: 'group.task', kind, state: 'done' }));
        return added;
      }, { timeout: 5000 });
    };
    const auto = await send(assignment.instruction, 'task');
    const decision = auto.find(e => e.type === 'group.decision' && e.action === 'assign');
    expect(decision).toMatchObject({ assignments: [{ pid: 'b', instruction: assignment.instruction }] });
    const workers = (events: GroupEvent[]) => events.filter(e => e.type === 'turn.start' && e.permission === 'edit');
    expect(workers(auto)).toMatchObject([{ pid: 'b', model: 'frontend-pro' }]);
    expect(calls).toEqual(['frontend-pro']);

    const direct = await send(`@甲 ${assignment.instruction}`, 'direct');
    expect(direct.some(e => e.type === 'group.decision')).toBe(false);
    expect(workers(direct)).toMatchObject([{ pid: 'a', model: 'general' }]);
    expect(calls).toEqual(['frontend-pro', 'general']);
  } finally {
    await svc.shutdown(2000);
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
