// 运行记录、项目组与设置的持久化：每次运行（每个项目组）一个目录，meta.json + events.jsonl。
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNativeAgent } from '../shared/agents';
import { defaultMemorySettings, normalizeMemorySettings } from '../shared/memory';
import { defaultGrowthSettings, normalizeGrowthSettings } from '../shared/staff';
import type { CliWindow } from '../shared/cli';
import type {
  CeoConfig,
  CeoEvent,
  CeoHireInput,
  CeoTrigger,
  GroupBlueprint,
  GroupConfig,
  GroupEvent,
  GroupSummary,
  RunEvent,
  RunSummary,
  Settings,
} from '../shared/types';

/** 记录编号只能是字母、数字、下划线和短横线（编号会拼进路径，不能带 .. 或 /） */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** 一个目录一条记录：meta.json 存概要，events.jsonl 逐行追加事件 */
export class EventLogStore<M extends { id: string; createdAt: number }, E> {
  readonly dir: string;
  private queues = new Map<string, Promise<void>>();

  constructor(dataDir: string, sub: string) {
    this.dir = join(dataDir, sub);
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** 同一条记录的写操作串行执行，保证顺序 */
  protected enqueue(id: string, job: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev.then(job).catch((e) => console.error('[store]', e));
    this.queues.set(id, next);
    return next;
  }

  async list(): Promise<M[]> {
    // 等正在写的写完（不然可能读到写了一半的 meta.json，这条记录就被当成坏的跳过了）
    await Promise.all([...this.queues.values()]);
    let dirs: string[] = [];
    try {
      dirs = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: M[] = [];
    await Promise.all(
      dirs.map(async (d) => {
        try {
          out.push(JSON.parse(await readFile(join(this.dir, d, 'meta.json'), 'utf8')) as M);
        } catch {
          /* 损坏的记录跳过 */
        }
      }),
    );
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  async readMeta(id: string): Promise<M | undefined> {
    if (!SAFE_ID.test(id)) return undefined;
    await (this.queues.get(id) ?? Promise.resolve());
    try {
      return JSON.parse(await readFile(join(this.dir, id, 'meta.json'), 'utf8')) as M;
    } catch {
      return undefined;
    }
  }

  saveMeta(m: M): Promise<void> {
    if (!SAFE_ID.test(m.id)) return Promise.reject(new Error(`不合法的记录编号：${m.id}`));
    const text = JSON.stringify(m, null, 2);
    return this.enqueue(m.id, async () => {
      await mkdir(join(this.dir, m.id), { recursive: true });
      // 先写临时文件再改名：别处同时读的时候不会读到写了一半的
      const file = join(this.dir, m.id, 'meta.json');
      await writeFile(`${file}.tmp`, text);
      await rename(`${file}.tmp`, file);
    });
  }

  appendEvents(id: string, events: E[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    if (!SAFE_ID.test(id)) return Promise.reject(new Error(`不合法的记录编号：${id}`));
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    return this.enqueue(id, async () => {
      await mkdir(join(this.dir, id), { recursive: true });
      await appendFile(join(this.dir, id, 'events.jsonl'), text);
    });
  }

  async readEvents(id: string): Promise<E[]> {
    if (!SAFE_ID.test(id)) return [];
    await (this.queues.get(id) ?? Promise.resolve());
    let text = '';
    try {
      text = await readFile(join(this.dir, id, 'events.jsonl'), 'utf8');
    } catch {
      return [];
    }
    const out: E[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as E);
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out;
  }

  async remove(id: string): Promise<void> {
    if (!SAFE_ID.test(id)) return;
    await (this.queues.get(id) ?? Promise.resolve());
    this.queues.delete(id);
    await rm(join(this.dir, id), { recursive: true, force: true });
  }
}

export class RunStore extends EventLogStore<RunSummary, RunEvent> {
  constructor(dataDir: string) {
    super(dataDir, 'runs');
  }

  get runsDir(): string {
    return this.dir;
  }

  saveSummary(s: RunSummary): Promise<void> {
    return this.saveMeta(s);
  }
}

/** 项目组在运行中要记住的东西（重启后接着用） */
export interface GroupState {
  /** 各参与者的 CLI 会话（接着上次的对话继续，不用每次重发全部记录） */
  sessions: Record<string, string>;
  /** 各参与者看过的聊天记录条数（续接会话时只发新的） */
  seen: Record<string, number>;
  /** 汇报员汇报到了第几条动态 */
  reported: number;
  /** 任务编号的计数（事件编号的前缀） */
  taskSeq: number;
  /** 汇报的计数 */
  reportSeq: number;
  /** 正在做的任务（应用被关掉时用来标记「已中断」） */
  openTask?: { taskId: string; title: string; kind: 'task' | 'direct' };
  /** 项目蓝图（规划师维护，你也可以改） */
  blueprint?: GroupBlueprint;
}

export interface GroupRecord extends GroupSummary {
  config: GroupConfig;
  state: GroupState;
}

export function emptyGroupState(): GroupState {
  return { sessions: {}, seen: {}, reported: 0, taskSeq: 0, reportSeq: 0 };
}

export class GroupStore extends EventLogStore<GroupRecord, GroupEvent> {
  constructor(dataDir: string) {
    super(dataDir, 'groups');
  }
}

/** CEO 交给项目组、还没做完的任务（任务开始后才知道 taskId） */
export interface CeoDelegation {
  groupId: string;
  group: string;
  /** CEO 发到组里的那条消息 */
  msgId: string;
  taskId?: string;
  title: string;
  ts: number;
  /** 任务里最近一次的结果（负责人的总结、流程的结论），结束时交给 CEO */
  result?: string;
  /** 已经告诉过你「组里在等你回复」的问题（同一个问题不重复说） */
  asked?: string;
}

/** 等你批准的提议 */
export interface CeoProposalRecord {
  proposalId: string;
  action: 'hire' | 'fire';
  text: string;
  reason?: string;
  hire?: CeoHireInput;
  employeeId?: string;
  ts: number;
}

/** CEO 要记住的东西（重启后接着用） */
export interface CeoState {
  /** CEO 的 CLI 会话（接着上次的对话，不用每次重发全部记录） */
  sessions: Record<string, string>;
  /** CEO 看过的对话条数（续接会话时只发新的） */
  seen: number;
  /** 处理过几件事（事件编号的前缀） */
  turnSeq: number;
  /** 正在处理的事（应用被关掉时用来标记「已中断」） */
  openTurn?: { turnKey: string; title: string; trigger: CeoTrigger };
  delegations: CeoDelegation[];
  proposals: CeoProposalRecord[];
}

/** CEO 只有一个，记录的编号固定是 office（数据目录下 ceo/office/） */
export interface CeoRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  config?: CeoConfig;
  preview?: string;
  state: CeoState;
}

export function emptyCeoState(): CeoState {
  return { sessions: {}, seen: 0, turnSeq: 0, delegations: [], proposals: [] };
}

export class CeoStore extends EventLogStore<CeoRecord, CeoEvent> {
  constructor(dataDir: string) {
    super(dataDir, 'ceo');
  }
}

/** 「CLI」一栏的窗口：meta.json 存窗口信息，events.jsonl 存会话窗口里的消息事件，screen.txt 存终端上次的屏幕 */
export class CliStore extends EventLogStore<CliWindow, RunEvent> {
  constructor(dataDir: string) {
    super(dataDir, 'cli');
  }

  writeScreen(id: string, screen: string): Promise<void> {
    if (!SAFE_ID.test(id)) return Promise.reject(new Error(`不合法的记录编号：${id}`));
    return this.enqueue(id, async () => {
      await mkdir(join(this.dir, id), { recursive: true });
      await writeFile(join(this.dir, id, 'screen.txt'), screen);
    });
  }

  async readScreen(id: string): Promise<string> {
    if (!SAFE_ID.test(id)) return '';
    try {
      return await readFile(join(this.dir, id, 'screen.txt'), 'utf8');
    } catch {
      return '';
    }
  }
}

export const DEFAULT_SETTINGS: Settings = {
  agents: {},
  // 一个 agent 都不预置：原生适配的三家也要你自己添加（「设置 → Agent 管理」能检测本机装了哪些、一键安装）
  nativeAgents: [],
  customAgents: [],
  maxParallel: 3,
  turnTimeoutMin: 30,
  showMockAgent: false,
  closeToTray: false,
  memory: defaultMemorySettings(),
  growth: defaultGrowthSettings(),
};

export async function loadSettings(dataDir: string): Promise<Settings> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')) as Partial<Settings>;
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      agents: { ...DEFAULT_SETTINGS.agents, ...(raw.agents ?? {}) },
      nativeAgents: Array.isArray(raw.nativeAgents) ? [...new Set(raw.nativeAgents.filter(isNativeAgent))] : [],
      customAgents: Array.isArray(raw.customAgents) ? raw.customAgents.filter((d) => d && typeof d.id === 'string' && d.id.startsWith('x-')) : [],
      memory: normalizeMemorySettings(raw.memory),
      growth: normalizeGrowthSettings(raw.growth),
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export async function saveSettings(dataDir: string, s: Settings): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify(s, null, 2));
}
