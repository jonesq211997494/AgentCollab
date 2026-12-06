import { describe, expect, it } from 'vitest';
import { RunStore } from '../src/core/store';
import { AppService } from '../src/core/service';
import type { PushMessage, RunConfig, RunStatus } from '../src/shared/types';
import { createService, mockP, ofType, runToEnd, stubDriver, tempDir } from './helpers';

const pipeline = (cwd: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  task: '做点什么',
  mode: 'pipeline',
  cwd,
  participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
  options: { approvePlan: false },
  ...extra,
});

function waitStatus(svc: AppService, runId: () => string | undefined, statuses: RunStatus[]): Promise<RunStatus> {
  return new Promise((resolve) => {
    const on = (m: PushMessage) => {
      if (m.kind === 'run' && m.summary.id === runId() && statuses.includes(m.summary.status)) {
        svc.off('push', on);
        resolve(m.summary.status);
      }
    };
    svc.on('push', on);
  });
}

describe('AppService', () => {
  it('启动前校验配置', async () => {
    const svc = createService();
    const cwd = tempDir();
    await expect(svc.startRun(pipeline(cwd, { task: '  ' }))).rejects.toThrow('请填写');
    await expect(svc.startRun(pipeline('/definitely/not/here'))).rejects.toThrow('工作目录不存在');
    await expect(svc.startRun(pipeline(cwd, { participants: [mockP('p1', 'planner'), mockP('p3', 'reviewer')] }))).rejects.toThrow('「实现者」至少需要 1 个');
    await expect(
      svc.startRun({ task: 'x', mode: 'tdd', cwd, participants: [mockP('t', 'tester', 'edit'), mockP('i', 'implementer', 'edit')], options: {} }),
    ).rejects.toThrow('请填写「测试命令」');
    const notInstalled = createService(undefined, { codex: stubDriver('codex', { detect: async () => ({ id: 'codex', installed: false }) }) });
    await expect(
      notInstalled.startRun(pipeline(cwd, { participants: [mockP('p1', 'planner'), { id: 'p2', role: 'implementer', agent: 'codex', permission: 'edit' }, mockP('p3', 'reviewer')] })),
    ).rejects.toThrow('未安装');
  });

  it('只读角色的权限会被固定为只读', async () => {
    const { events } = await runToEnd(createService(), pipeline(tempDir(), { participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer', 'full')] }));
    const cfg = ofType(events, 'run.start')[0].config;
    expect(cfg.participants.find((p) => p.id === 'p3')!.permission).toBe('read');
  });

  it('等待用户决定时可以停止', async () => {
    const svc = createService();
    let id: string | undefined;
    const waiting = waitStatus(svc, () => id, ['waiting']);
    const ended = waitStatus(svc, () => id, ['cancelled', 'done', 'failed']);
    id = await svc.startRun(pipeline(tempDir(), { options: { approvePlan: true } }));
    expect(await waiting).toBe('waiting');
    await svc.cancelRun(id);
    expect(await ended).toBe('cancelled');
    const events = await svc.getRunEvents(id);
    expect(ofType(events, 'run.status').at(-1)?.status).toBe('cancelled');
    await expect(svc.answer(id, 'a1', 'approve')).rejects.toThrow('已经结束');
  });

  it('运行中停止会终止正在执行的 agent', async () => {
    const svc = createService();
    let id: string | undefined;
    const started = new Promise<void>((resolve) => {
      const on = (m: PushMessage) => {
        if (m.kind === 'events' && m.runId === id && m.events.some((e) => e.type === 'turn.start')) {
          svc.off('push', on);
          resolve();
        }
      };
      svc.on('push', on);
    });
    const ended = waitStatus(svc, () => id, ['cancelled', 'done', 'failed']);
    id = await svc.startRun(pipeline(tempDir()));
    await started;
    await svc.cancelRun(id);
    expect(await ended).toBe('cancelled');
  });

  it('agent 失败时自动换另一个 agent 接手', async () => {
    const failing = stubDriver('claude', { run: async () => ({ ok: false, text: '', error: 'Not logged in · Please run /login' }) });
    const svc = createService(undefined, { claude: failing });
    const { summary, events } = await runToEnd(
      svc,
      pipeline(tempDir(), {
        participants: [
          { id: 'p1', role: 'planner', agent: 'claude', permission: 'read' },
          { id: 'p2', role: 'implementer', agent: 'codex', permission: 'edit' },
          { id: 'p3', role: 'reviewer', agent: 'gemini', permission: 'read' },
        ],
      }),
    );
    expect(summary.status).toBe('done');
    const plannerTurns = ofType(events, 'turn.start').filter((t) => t.pid === 'p1');
    expect(plannerTurns[0].agent).toBe('claude');
    expect(plannerTurns[1]).toMatchObject({ agent: 'codex', replacing: 'claude' });
    expect(ofType(events, 'note').some((n) => n.text.includes('改由 Codex CLI 接手'))).toBe(true);
  });

  it('关闭失败转移后，失败直接导致运行失败', async () => {
    const failing = stubDriver('claude', { run: async () => ({ ok: false, text: '', error: 'boom' }) });
    const { summary } = await runToEnd(
      createService(undefined, { claude: failing }),
      pipeline(tempDir(), {
        participants: [{ id: 'p1', role: 'planner', agent: 'claude', permission: 'read' }, mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
        options: { approvePlan: false, failover: false },
      }),
    );
    expect(summary.status).toBe('failed');
    expect(summary.error).toContain('boom');
  });

  it('文本增量合并发送，拼起来与最终回复一致', async () => {
    const svc = createService(undefined, {});
    // 用较长的合并间隔
    (svc as unknown as { flushMs: number }).flushMs = 120;
    const { events } = await runToEnd(svc, {
      task: '问题',
      mode: 'debate',
      cwd: tempDir(),
      participants: [mockP('pro', 'pro'), mockP('con', 'con'), mockP('j', 'judge')],
      options: { rounds: 1 },
    });
    const first = ofType(events, 'turn.start')[0];
    const deltas = ofType(events, 'turn.event').filter((e) => e.turnId === first.turnId && e.event.type === 'text');
    const end = ofType(events, 'turn.end').find((e) => e.turnId === first.turnId)!;
    expect(deltas.map((d) => (d.event as { text: string }).text).join('')).toBe(end.text);
    expect(deltas.length).toBeLessThan(Math.ceil(end.text.length / 24));
    // seq 连续递增
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it('运行记录持久化；重启后把未结束的运行标记为已中断', async () => {
    const dataDir = tempDir('ac-data-');
    const svc = createService(dataDir);
    const { runId, events } = await runToEnd(svc, pipeline(tempDir()));
    const store = new RunStore(dataDir);
    await store.saveSummary({ id: 'run_old', title: '旧运行', mode: 'council', status: 'running', cwd: '/', createdAt: 1, updatedAt: 1, participants: [] });

    const again = createService(dataDir);
    const runs = await again.listRuns();
    expect(runs.find((r) => r.id === runId)?.status).toBe('done');
    expect(runs.find((r) => r.id === 'run_old')).toMatchObject({ status: 'interrupted' });
    expect(await again.getRunEvents(runId)).toEqual(events);

    await again.deleteRun(runId);
    expect((await again.listRuns()).some((r) => r.id === runId)).toBe(false);
  });

  it('设置保存与合并', async () => {
    const dataDir = tempDir('ac-data-');
    const svc = createService(dataDir);
    await svc.saveSettings({ maxParallel: 99, agents: { codex: { model: 'o5' } } });
    const s = await createService(dataDir).getSettings();
    expect(s.maxParallel).toBe(8);
    expect(s.agents.codex.model).toBe('o5');
    expect(s.agents.claude).toBeUndefined();
    expect(s.nativeAgents).toEqual(['claude', 'codex', 'gemini']);
    // 添加、删除 agent 不能走 saveSettings
    await svc.saveSettings({ nativeAgents: [], customAgents: [] } as unknown as Parameters<AppService['saveSettings']>[0]);
    expect((await svc.getSettings()).nativeAgents).toEqual(['claude', 'codex', 'gemini']);
  });
});
