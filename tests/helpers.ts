// 测试辅助：临时目录、替身 driver、驱动一次完整运行并自动回答提问
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockDriver } from '../src/core/agents/mock';
import type { AgentDriver } from '../src/core/agents/types';
import { initRepo } from '../src/core/git';
import { AppService } from '../src/core/service';
import type { AgentId, NativeAgentId, PushMessage, RunConfig, RunEvent, RunSummary } from '../src/shared/types';

export function tempDir(prefix = 'ac-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export async function tempRepo(): Promise<string> {
  const dir = tempDir('ac-repo-');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  await initRepo(dir);
  return dir;
}

/** 替身 driver：检测时不调用真实 CLI，执行时默认委托给演示 agent */
export function stubDriver(id: AgentId, overrides: Partial<AgentDriver> = {}): AgentDriver {
  return {
    id,
    detect: async () => ({ id, installed: true, loggedIn: true, version: 'stub' }),
    run: (o) => mockDriver.run(o),
    ...overrides,
  };
}

/**
 * 测试用的服务。agent 都要先添加才能用：数据目录里还没有设置时，先写一份「已添加原生适配的三家」的设置
 * （natives 传空数组就是一个都没添加）。
 */
export function createService(
  dataDir = tempDir('ac-data-'),
  drivers: Partial<Record<AgentId, AgentDriver>> = {},
  natives: NativeAgentId[] = ['claude', 'codex', 'gemini'],
): AppService {
  const file = join(dataDir, 'settings.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ nativeAgents: natives }));
  return new AppService({
    dataDir,
    flushMs: 5,
    drivers: { claude: stubDriver('claude'), codex: stubDriver('codex'), gemini: stubDriver('gemini'), mock: mockDriver, ...drivers },
  });
}

export type AskEvent = Extract<RunEvent, { type: 'ask' }>;
export type Answerer = (ask: AskEvent) => { choice: string; note?: string } | undefined;

/** 默认总是选择推荐（primary）选项 */
export const pickPrimary: Answerer = (ask) => ({ choice: (ask.options.find((o) => o.primary) ?? ask.options[0]).id });

const FINAL = ['done', 'failed', 'cancelled', 'interrupted'];

export async function runToEnd(
  service: AppService,
  config: RunConfig,
  answer: Answerer = pickPrimary,
  timeoutMs = 60_000,
): Promise<{ summary: RunSummary; events: RunEvent[]; runId: string }> {
  let runId: string | undefined;
  const backlog: PushMessage[] = [];
  let resolveDone!: (s: RunSummary) => void;
  const done = new Promise<RunSummary>((r) => (resolveDone = r));

  const handle = (msg: PushMessage) => {
    if (msg.kind === 'events' && msg.runId === runId) {
      for (const e of msg.events) {
        if (e.type !== 'ask') continue;
        const a = answer(e);
        if (a) setTimeout(() => void service.answer(msg.runId, e.askId, a.choice, a.note), 0);
      }
    }
    if (msg.kind === 'run' && msg.summary.id === runId && FINAL.includes(msg.summary.status)) resolveDone(msg.summary);
  };
  const onPush = (msg: PushMessage) => (runId ? handle(msg) : backlog.push(msg));
  service.on('push', onPush);
  try {
    runId = await service.startRun(config);
    for (const m of backlog.splice(0)) handle(m);
    let timer: NodeJS.Timeout | undefined;
    const summary = await Promise.race([
      done,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`运行超时：${runId}`)), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    const events = await service.getRunEvents(runId);
    return { summary, events, runId };
  } finally {
    service.off('push', onPush);
  }
}

export const ofType = <T extends RunEvent['type']>(events: RunEvent[], type: T) =>
  events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);

export const mockP = (id: string, role: string, permission: 'read' | 'edit' | 'full' = 'read') => ({ id, role, agent: 'mock' as const, permission });
