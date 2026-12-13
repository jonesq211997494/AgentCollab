// 用内置演示 agent 跑通全部 8 种协作模式（真实的 git、worktree、验证命令）
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectRepo } from '../src/core/git';
import { createService, mockP, ofType, runToEnd, tempDir, tempRepo } from './helpers';

const countFiles = (dir: string) => {
  try {
    return readdirSync(join(dir, 'mock-output')).length;
  } catch {
    return 0;
  }
};

describe('协作模式（演示 agent 端到端）', () => {
  it('流水线：确认计划 → 实现 → 评审打回 → 修复后通过', async () => {
    const cwd = tempDir();
    const { summary, events } = await runToEnd(createService(), {
      task: '给项目加一个说明文件',
      mode: 'pipeline',
      cwd,
      participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
      options: { maxRounds: 3, approvePlan: true },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'answer').map((a) => a.choice)).toEqual(['approve']);
    expect(ofType(events, 'result')[0].data).toMatchObject({ approved: true, rounds: 2 });
    expect(countFiles(cwd)).toBe(2); // 实现者两轮各写一次；只读角色不写文件
    expect(ofType(events, 'turn.start').every((t) => t.pid !== 'p1' || t.permission === 'read')).toBe(true);
  });

  it('流水线：git 仓库中评审能看到本轮的改动', async () => {
    const repo = await tempRepo();
    const { summary, events } = await runToEnd(createService(), {
      task: '加一个文件',
      mode: 'pipeline',
      cwd: repo,
      participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
      options: { approvePlan: false },
    });
    expect(summary.status).toBe('done');
    const reviewPrompt = ofType(events, 'turn.start').find((t) => t.pid === 'p3')!.prompt;
    expect(reviewPrompt).toContain('mock-output/');
  });

  it('主控分派：拆解 → worktree 并行 → 合并 → 验收 → 合并回当前分支', async () => {
    const repo = await tempRepo();
    const { summary, events } = await runToEnd(createService(), {
      task: '实现一个小功能',
      mode: 'lead',
      cwd: repo,
      participants: [mockP('l', 'lead', 'edit'), mockP('w1', 'worker', 'edit'), mockP('w2', 'worker', 'edit')],
      options: { approvePlan: true, maxSubtasks: 4 },
    });
    expect(summary.status).toBe('done');
    const data = ofType(events, 'result')[0].data as { subtasks: { id: string; status: string; worker: string }[] };
    expect(data.subtasks).toEqual([
      { id: 'T1', status: 'done', worker: 'w1' },
      { id: 'T2', status: 'done', worker: 'w2' },
      { id: 'T3', status: 'done', worker: 'w1' },
    ]);
    expect(ofType(events, 'answer').map((a) => a.choice)).toEqual(['approve', 'merge']);
    expect(countFiles(repo)).toBe(4); // 3 个子任务 + 主控验收
    expect((await inspectRepo(repo)).dirty).toBe(false);
    // T3 依赖 T1、T2：它的 worktree 基于已合并的集成分支，提示词里能看到前置子任务
    const t3 = ofType(events, 'turn.start').find((t) => t.title.startsWith('子任务 T3'))!;
    expect(t3.prompt).toContain('Already completed subtasks');
  });

  it('主控分派：非 git 目录选择「不使用 git」后按顺序执行', async () => {
    const cwd = tempDir();
    const { summary, events } = await runToEnd(
      createService(),
      {
        task: '实现一个小功能',
        mode: 'lead',
        cwd,
        participants: [mockP('l', 'lead', 'edit'), mockP('w1', 'worker', 'edit')],
        options: { approvePlan: false },
      },
      (ask) => ({ choice: ask.options.some((o) => o.id === 'shared') ? 'shared' : ask.options[0].id }),
    );
    expect(summary.status).toBe('done');
    expect(ofType(events, 'answer')[0].choice).toBe('shared');
    expect(countFiles(cwd)).toBe(4);
  });

  it('并行竞赛：初始化仓库 → 各自实现 → 匿名互评 → 合并第一名', async () => {
    const cwd = tempDir();
    const { summary, events } = await runToEnd(createService(), {
      task: '实现同一个功能',
      mode: 'arena',
      cwd,
      participants: [mockP('c1', 'contestant', 'edit'), mockP('c2', 'contestant', 'edit'), mockP('c3', 'contestant', 'edit')],
      options: { checkCommand: `node -e "process.exit(require('fs').statSync('mock-output').isDirectory() ? 0 : 1)"` },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'answer')[0].choice).toBe('init'); // 先询问初始化 git
    const ranking = (ofType(events, 'result')[0].data as { ranking: { participant: string; avg: number }[] }).ranking;
    expect(ranking).toHaveLength(3);
    expect(ofType(events, 'check')).toHaveLength(3);
    expect(ofType(events, 'check').every((c) => c.ok)).toBe(true);
    // 互评是匿名的：评审提示词里不出现参赛者名字
    const reviews = ofType(events, 'turn.start').filter((t) => t.title.includes('评审'));
    expect(reviews.length).toBe(3);
    for (const r of reviews) {
      expect(r.prompt).toContain('Solution A');
      for (const other of ['c1', 'c2', 'c3'].filter((id) => id !== r.pid)) expect(r.prompt).not.toContain(`${other}-mock`);
    }
    expect(countFiles(cwd)).toBe(1); // 只合并了第一名的方案
  });

  it('委员会：独立作答 → 匿名排名（Borda）→ 主席综合', async () => {
    const { summary, events } = await runToEnd(createService(), {
      task: '这个仓库最可能的性能瓶颈在哪？',
      mode: 'council',
      cwd: tempDir(),
      participants: [mockP('m1', 'member'), mockP('m2', 'member'), mockP('m3', 'member'), mockP('ch', 'chair')],
      options: { peerReview: true },
    });
    expect(summary.status).toBe('done');
    const points = (ofType(events, 'result')[0].data as { points: Record<string, number> }).points;
    expect(Object.keys(points).sort()).toEqual(['m1', 'm2', 'm3']);
    expect(Object.values(points).reduce((a, b) => a + b, 0)).toBe(3); // 3 位评审 × 每人排 2 个答案（1+0）
  });

  it('圆桌讨论：第 2 轮后达成共识提前结束', async () => {
    const { summary, events } = await runToEnd(createService(), {
      task: '用 Redux 还是 Zustand？',
      mode: 'roundtable',
      cwd: tempDir(),
      participants: [mockP('a', 'member'), mockP('b', 'member'), mockP('mod', 'moderator')],
      options: { rounds: 4, stopOnConsensus: true },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'result')[0].data).toEqual({ rounds: 2, consensus: true });
    // 第二轮发言续接会话，只发送增量
    const second = ofType(events, 'turn.start').filter((t) => t.pid === 'a')[1];
    expect(second.prompt).toContain('New messages since your last turn');
    expect(second.prompt).not.toContain('Discussion topic');
  });

  it('辩论 + 裁判', async () => {
    const { summary, events } = await runToEnd(createService(), {
      task: '我们应该把单体拆成微服务',
      mode: 'debate',
      cwd: tempDir(),
      participants: [mockP('pro', 'pro'), mockP('con', 'con'), mockP('j', 'judge')],
      options: { rounds: 1 },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'result')[0].data).toMatchObject({ winner: 'pro' });
    expect(ofType(events, 'turn.start').map((t) => t.title)).toEqual(['正方立论', '反方立论', '正方反驳 1', '反方反驳 1', '裁决']);
  });

  it('测试驱动结对：测试先失败 → 实现直到通过 → 复核通过', async () => {
    const cwd = tempDir();
    const testCommand = `node -e "process.exit(require('fs').readdirSync('mock-output').length >= 2 ? 0 : 1)"`;
    const { summary, events } = await runToEnd(createService(), {
      task: '实现 parseDuration',
      mode: 'tdd',
      cwd,
      participants: [mockP('t', 'tester', 'edit'), mockP('i', 'implementer', 'edit')],
      options: { testCommand, maxRounds: 4 },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'check').map((c) => c.ok)).toEqual([false, true, true]);
    expect(ofType(events, 'result')[0].data).toEqual({ approved: true, passed: true, rounds: 2 });
  });

  it('多视角评审：分视角并行 → 汇总', async () => {
    const { summary, events } = await runToEnd(createService(), {
      task: '审查 src 目录',
      mode: 'review',
      cwd: tempDir(),
      participants: [mockP('r1', 'reviewer'), mockP('r2', 'reviewer'), mockP('agg', 'aggregator')],
      options: { lenses: '正确性, 安全, 性能' },
    });
    expect(summary.status).toBe('done');
    expect(ofType(events, 'result')[0].data).toEqual({ findings: 4 });
    const titles = ofType(events, 'turn.start').map((t) => t.title);
    expect(titles).toContain('评审：正确性、性能');
    expect(titles).toContain('评审：安全');
  });
});
