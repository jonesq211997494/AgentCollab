import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunOptions } from '../src/core/agents/types';
import type { AppService } from '../src/core/service';
import type { GroupConfig } from '../src/shared/types';
import { createService, stubDriver } from './helpers';

// 即使临时目录位于仓库内，流水线也不访问宿主仓库；评审仍对比真实文件。
vi.mock('../src/core/git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/git')>()),
  inspectRepo: async () => ({ isGit: false }),
  snapshot: async () => null,
}));

const command = 'node verify.cjs';
const task = '把 result.txt 的值改为 42';
const approved = { verdict: 'approved', summary: '文件内容和验证结果一致。' };
const pid = 'independent-review';

let root: string;
let svc: AppService;
let config: GroupConfig;
let implementation: string;
let reply: typeof approved;
let reviews: AgentRunOptions[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(process.cwd(), '.reviewer-runtime-')));
  const cwd = join(root, 'project');
  const data = join(root, 'data');
  await mkdir(cwd);
  await mkdir(data);
  await writeFile(join(cwd, 'result.txt'), '0');
  await writeFile(join(cwd, 'verify.cjs'), [
    "const value = require('node:fs').readFileSync('result.txt', 'utf8');",
    "console.log('checked value:', value);",
    "if (value !== '42') process.exitCode = 1;",
  ].join('\n'));

  implementation = '42';
  reply = approved;
  reviews = [];
  const mock = stubDriver('mock', {
    async run(o) {
      if (o.independentReview) {
        reviews.push(o);
        return { ok: true, text: JSON.stringify(reply) };
      }
      if (o.permission === 'edit') {
        await writeFile(join(o.cwd, 'result.txt'), implementation);
        return { ok: true, text: '已完成修改，验证通过。' };
      }
      // 流水线内的评审总是通过，不能代替组外员工的独立验收。
      if (o.model === 'pipeline-review') {
        return { ok: true, text: JSON.stringify({ approved: true, issues: [], summary: '组内通过。' }) };
      }
      return { ok: true, text: '修改 result.txt，再运行验证。' };
    },
  });
  svc = createService(data, { mock }, []);
  await svc.saveSettings({ growth: { learn: false, use: false, perTask: 5 } });
  const worker = await svc.createEmployee({ name: '实现员工', agent: 'mock', model: 'worker' });
  const reviewer = await svc.createEmployee({ name: '验收员工', agent: 'mock', model: 'chosen-review' });
  config = {
    name: '流水线验收', cwd, style: 'pipeline', reviewerId: reviewer.id,
    members: [
      { id: 'plan', role: 'planner', agent: 'mock', label: '规划员工', permission: 'read' },
      { id: 'impl', role: 'implementer', employeeId: worker.id, agent: 'mock', permission: 'edit' },
      { id: 'peer', role: 'reviewer', agent: 'mock', label: '组内评审', model: 'pipeline-review', permission: 'read' },
    ],
    options: { approvePlan: false, maxRounds: 1, checkCommand: command },
  };
});

afterEach(async () => {
  await svc.shutdown(2000);
  await rm(root, { recursive: true, force: true });
});

async function run() {
  const id = await svc.createGroup(config);
  await svc.sendGroupMessage(id, task);
  const { events, config: saved } = await vi.waitFor(async () => {
    const group = await svc.getGroup(id);
    expect(group.events.some(e => e.type === 'group.task' && e.state !== 'start')).toBe(true);
    expect(group.summary.status).toBe('idle');
    return group;
  }, { timeout: 10_000, interval: 20 });
  const end = events.filter(e => e.type === 'group.task').at(-1);
  expect(end).toMatchObject({ state: 'done', kind: 'task' });
  const turns = events.filter(e => e.type === 'turn.start');
  const checks = events.filter(e => e.type === 'check');
  return { saved, end, turns, checks };
}

describe('AppService 项目组独立验收', () => {
  it('实际改动通过验证后，由指定的组外员工只读评审，批准才验收', async () => {
    const { saved, end, turns, checks } = await run();
    expect(saved.reviewerId).toBe(config.reviewerId);
    expect(saved.members.some(m => m.employeeId === saved.reviewerId)).toBe(false);
    expect(checks).toMatchObject([{ command, ok: true, exitCode: 0, output: expect.stringContaining('checked value: 42') }]);
    const independent = turns.filter(t => t.pid === pid);
    expect(independent).toMatchObject([{ agent: 'mock', model: 'chosen-review', permission: 'read' }]);
    expect(checks[0].seq).toBeLessThan(independent[0].seq);
    expect(independent[0].seq).toBeLessThan(end!.seq);
    expect(reviews).toMatchObject([{ model: 'chosen-review', permission: 'read' }]);
    expect(reviews[0].resumeSessionId).toBeUndefined();
    const evidence = JSON.parse(reviews[0].prompt.split('\n').at(-1)!);
    expect(evidence.task).toContain(task);
    expect(evidence.changes).toMatchObject([{ path: 'result.txt', before: { text: '0' }, after: { text: '42' } }]);
    expect(evidence.checks).toEqual([{ command, exitCode: 0, output: checks[0].output }]);
    expect(end).toMatchObject({ accepted: true, review: approved });
  });

  it('验证和组内评审均通过，独立员工打回时不验收', async () => {
    reply = { verdict: 'needs_changes', summary: '还需要覆盖空值。' };
    const { checks, end } = await run();
    expect(checks).toMatchObject([{ ok: true, exitCode: 0 }]);
    expect(reviews).toHaveLength(1);
    expect(end).toMatchObject({ accepted: false, review: reply });
  });

  it('实际验证失败，不能凭成员自述或组内批准验收', async () => {
    implementation = '41';
    const { checks, end } = await run();
    expect(checks).toMatchObject([{ ok: false, exitCode: 1, output: expect.stringContaining('checked value: 41') }]);
    expect(reviews).toHaveLength(0);
    expect(end).toMatchObject({ accepted: false, review: { verdict: 'needs_changes' } });
  });

  it('有改动但没有验证记录，不派发独立评审也不验收', async () => {
    config.options.checkCommand = '';
    const { checks, end } = await run();
    expect(checks).toHaveLength(0);
    expect(reviews).toHaveLength(0);
    expect(end).toMatchObject({ accepted: false, review: { verdict: 'unknown' } });
  });

  it('验证通过但文件内容与开工时相同，不派发独立评审也不验收', async () => {
    await writeFile(join(config.cwd, 'result.txt'), '42');
    const { checks, end } = await run();
    expect(checks).toMatchObject([{ ok: true, exitCode: 0 }]);
    expect(reviews).toHaveLength(0);
    expect(end).toMatchObject({ accepted: false, review: { verdict: 'unknown' } });
  });

  it('不允许用实现者的员工编号兼任独立评审', async () => {
    const worker = config.members.find(m => m.role === 'implementer')!;
    await expect(svc.createGroup({ ...config, reviewerId: worker.employeeId })).rejects.toThrow('不参与实现');
  });
});
