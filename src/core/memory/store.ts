// 错误记忆的存储：数据目录下 memory/lessons.json 一个文件，所有项目共用。
// 写操作排队执行，先写临时文件再改名，程序中途退出也不会留下写了一半的文件。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LESSON_LIMITS, MAX_NEW_PER_TASK } from '../../shared/memory';
import type { AgentId, Lesson, LessonInput, LessonScope, LessonSeverity, LessonSource, LessonStatus } from '../../shared/types';
import { projectKey, sameProject, similarity } from './select';

/** 监工总结出来的一条（还没编号） */
export interface ReflectedLesson {
  title: string;
  mistake: string;
  lesson: string;
  scope: LessonScope;
  tags: string[];
  agents: AgentId[];
  severity: LessonSeverity;
}

interface FileShape {
  version: 1;
  nextId: number;
  lessons: Lesson[];
}

const SCOPES: LessonScope[] = ['global', 'project'];
const SEVERITIES: LessonSeverity[] = ['high', 'medium', 'low'];
const STATUSES: LessonStatus[] = ['active', 'pending', 'off'];
/** 和已经记过的这么像，就算同一个错误（又犯了一次） */
const SAME_LESSON = 0.55;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function cleanList(v: unknown, max: number, each: number): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、]/) : [];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    const t = oneLine(x).slice(0, each);
    if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** 同一个任务（或同一次协作）只记一次来源，新的在前 */
function addSource(sources: LessonSource[], s: LessonSource | undefined): LessonSource[] {
  if (!s) return sources;
  return [s, ...sources.filter((x) => !(x.kind === s.kind && x.id === s.id && x.task === s.task))].slice(0, LESSON_LIMITS.sources);
}

function validSource(s: unknown): LessonSource | undefined {
  if (!s || typeof s !== 'object') return undefined;
  const o = s as Partial<LessonSource>;
  if ((o.kind !== 'group' && o.kind !== 'run') || typeof o.id !== 'string') return undefined;
  return { kind: o.kind, id: o.id.slice(0, 100), name: String(o.name ?? '').slice(0, 120), task: String(o.task ?? '').slice(0, 200), ts: Number(o.ts) || Date.now() };
}

/** 读文件时把每一条整理一遍（手改过的、旧版本的文件也能用） */
function sanitize(raw: unknown): Lesson | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Partial<Lesson>;
  if (typeof o.id !== 'string' || !/^L\d+$/.test(o.id) || typeof o.title !== 'string' || typeof o.lesson !== 'string') return undefined;
  const now = Date.now();
  const scope: LessonScope = o.scope === 'project' && typeof o.project === 'string' && o.project ? 'project' : 'global';
  return {
    id: o.id,
    title: oneLine(o.title).slice(0, LESSON_LIMITS.title),
    mistake: String(o.mistake ?? '').trim().slice(0, LESSON_LIMITS.mistake),
    lesson: o.lesson.trim().slice(0, LESSON_LIMITS.lesson),
    scope,
    ...(scope === 'project' ? { project: o.project } : {}),
    agents: cleanList(o.agents, 6, 80),
    tags: cleanList(o.tags, LESSON_LIMITS.tags, LESSON_LIMITS.tag),
    severity: SEVERITIES.includes(o.severity as LessonSeverity) ? (o.severity as LessonSeverity) : 'medium',
    status: STATUSES.includes(o.status as LessonStatus) ? (o.status as LessonStatus) : 'active',
    pinned: o.pinned === true,
    by: o.by === 'user' || o.by === 'recorder' ? o.by : 'supervisor',
    count: Math.max(1, Math.round(Number(o.count) || 1)),
    uses: Math.max(0, Math.round(Number(o.uses) || 0)),
    createdAt: Number(o.createdAt) || now,
    updatedAt: Number(o.updatedAt) || now,
    lastSeenAt: Number(o.lastSeenAt) || Number(o.createdAt) || now,
    ...(o.lastUsedAt ? { lastUsedAt: Number(o.lastUsedAt) } : {}),
    sources: Array.isArray(o.sources) ? o.sources.map(validSource).filter((s): s is LessonSource => Boolean(s)).slice(0, LESSON_LIMITS.sources) : [],
  };
}

export class LessonStore {
  private lessons: Lesson[] = [];
  private nextId = 1;
  private loading?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private usedTimer?: NodeJS.Timeout;

  /** onChange：有变化时（added 是新记下的条数），推送给界面 */
  constructor(
    readonly file: string,
    private readonly onChange: (lessons: Lesson[], added: number) => void = () => undefined,
  ) {}

  static at(dataDir: string, onChange?: (lessons: Lesson[], added: number) => void): LessonStore {
    return new LessonStore(join(dataDir, 'memory', 'lessons.json'), onChange);
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      try {
        const data = JSON.parse(await readFile(this.file, 'utf8')) as Partial<FileShape>;
        this.lessons = (Array.isArray(data.lessons) ? data.lessons : []).map(sanitize).filter((l): l is Lesson => Boolean(l));
        const maxId = Math.max(0, ...this.lessons.map((l) => Number(l.id.slice(1))));
        this.nextId = Math.max(Number(data.nextId) || 1, maxId + 1);
      } catch (e) {
        this.lessons = [];
        this.nextId = 1;
        // 文件坏了（不是没有）：先另存一份，免得下次保存时把它覆盖掉
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => undefined);
          console.error('[memory] 错误记忆文件读不了，已另存一份', e);
        }
      }
    })();
    return this.loading;
  }

  /** 最近犯的在前（复制一份，外面改了不影响这里） */
  list(): Lesson[] {
    return structuredClone([...this.lessons].sort((a, b) => b.lastSeenAt - a.lastSeenAt || Number(b.id.slice(1)) - Number(a.id.slice(1))));
  }

  get(id: string): Lesson | undefined {
    const l = this.lessons.find((x) => x.id === id);
    return l ? structuredClone(l) : undefined;
  }

  private save(added = 0): Promise<void> {
    const data: FileShape = { version: 1, nextId: this.nextId, lessons: this.lessons };
    const text = JSON.stringify(data, null, 2);
    const tmp = `${this.file}.tmp`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(tmp, text);
        await rename(tmp, this.file);
      })
      .catch((e) => console.error('[memory] 保存错误记忆失败', e));
    this.onChange(this.list(), added);
    return this.writing;
  }

  /** 你填的内容：检查并整理（不对就报错，界面上显示） */
  private fromInput(input: Partial<LessonInput>, base?: Lesson): Omit<Lesson, 'id' | 'by' | 'count' | 'uses' | 'createdAt' | 'updatedAt' | 'lastSeenAt' | 'sources'> {
    const title = oneLine(String(input.title ?? base?.title ?? ''));
    const lesson = String(input.lesson ?? base?.lesson ?? '').trim();
    const mistake = String(input.mistake ?? base?.mistake ?? '').trim();
    if (!title) throw new Error('请写上这是什么错');
    if (!lesson) throw new Error('请写上以后怎么做');
    if (title.length > LESSON_LIMITS.title) throw new Error(`标题太长了（最多 ${LESSON_LIMITS.title} 个字）`);
    if (lesson.length > LESSON_LIMITS.lesson) throw new Error(`「以后怎么做」太长了（最多 ${LESSON_LIMITS.lesson} 个字）`);
    if (mistake.length > LESSON_LIMITS.mistake) throw new Error(`「犯错的经过」太长了（最多 ${LESSON_LIMITS.mistake} 个字）`);
    const scope = input.scope ?? base?.scope ?? 'global';
    if (!SCOPES.includes(scope)) throw new Error(`不认识的适用范围：${String(scope)}`);
    const rawProject = input.project ?? base?.project;
    const project = scope === 'project' ? String(rawProject ?? '').trim() : '';
    if (scope === 'project' && !project) throw new Error('只在某个项目里适用时，要选是哪个项目文件夹');
    const severity = input.severity ?? base?.severity ?? 'medium';
    if (!SEVERITIES.includes(severity)) throw new Error(`不认识的严重程度：${String(severity)}`);
    const status = input.status ?? base?.status ?? 'active';
    if (!STATUSES.includes(status)) throw new Error(`不认识的状态：${String(status)}`);
    return {
      title,
      mistake,
      lesson,
      scope,
      ...(scope === 'project' ? { project: projectKey(project) } : {}),
      agents: cleanList(input.agents ?? base?.agents ?? [], 6, 80),
      tags: cleanList(input.tags ?? base?.tags ?? [], LESSON_LIMITS.tags, LESSON_LIMITS.tag),
      severity,
      status,
      pinned: input.pinned ?? base?.pinned ?? false,
    };
  }

  /**
   * 直接加一条（测试和以后导入用）。界面上不能手动记：错误记忆都由 agent 在任务出错后自动总结（record）。
   */
  async add(input: LessonInput, source?: LessonSource): Promise<Lesson> {
    await this.load();
    const now = Date.now();
    const fields = this.fromInput(input);
    const l: Lesson = {
      id: `L${this.nextId++}`,
      ...fields,
      by: 'user',
      count: 1,
      uses: 0,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      sources: addSource([], validSource(source)),
    };
    this.lessons.push(l);
    this.prune();
    await this.save();
    return structuredClone(l);
  }

  async update(id: string, patch: Partial<LessonInput>): Promise<Lesson> {
    await this.load();
    const i = this.lessons.findIndex((l) => l.id === id);
    if (i < 0) throw new Error('这条错误记忆已经不在了');
    const cur = this.lessons[i];
    const fields = this.fromInput(patch, cur);
    // 改成「所有项目」时去掉项目文件夹
    const next: Lesson = { ...cur, ...fields, updatedAt: Date.now() };
    if (next.scope === 'global') delete next.project;
    this.lessons[i] = next;
    await this.save();
    return structuredClone(next);
  }

  async remove(id: string): Promise<void> {
    await this.load();
    const n = this.lessons.length;
    this.lessons = this.lessons.filter((l) => l.id !== id);
    if (this.lessons.length !== n) await this.save();
  }

  /**
   * 记下监工（或者没配监工时的记录员）总结的教训。repeated 是它说「以前记过、这次又犯了」的编号；
   * 新写的如果和已经记过的（同一个项目或所有项目的）很像，也算又犯了一次，不重复记。
   */
  async record(
    items: ReflectedLesson[],
    repeatedIds: string[],
    o: { cwd: string; source: LessonSource; confirmNew: boolean; agents: AgentId[]; by?: 'supervisor' | 'recorder' },
  ): Promise<{ added: Lesson[]; repeated: Lesson[] }> {
    await this.load();
    const now = Date.now();
    const repeated: Lesson[] = [];
    const bump = (l: Lesson) => {
      if (repeated.includes(l)) return;
      l.count++;
      l.lastSeenAt = now;
      l.updatedAt = now;
      l.sources = addSource(l.sources, o.source);
      repeated.push(l);
    };
    for (const id of repeatedIds) {
      const l = this.lessons.find((x) => x.id === id.toUpperCase());
      if (l) bump(l);
    }
    const added: Lesson[] = [];
    for (const it of items.slice(0, MAX_NEW_PER_TASK)) {
      const title = oneLine(it.title).slice(0, LESSON_LIMITS.title);
      const lessonText = it.lesson.trim().slice(0, LESSON_LIMITS.lesson);
      if (!title || !lessonText) continue;
      const scope: LessonScope = it.scope === 'project' ? 'project' : 'global';
      const text = `${title} ${lessonText}`;
      const same = [...this.lessons, ...added].find(
        (l) => (l.scope === 'global' || sameProject(l.project, o.cwd)) && similarity(`${l.title} ${l.lesson}`, text) >= SAME_LESSON,
      );
      if (same) {
        if (!added.includes(same)) bump(same);
        continue;
      }
      const l: Lesson = {
        id: `L${this.nextId++}`,
        title,
        mistake: it.mistake.trim().slice(0, LESSON_LIMITS.mistake),
        lesson: lessonText,
        scope,
        ...(scope === 'project' ? { project: projectKey(o.cwd) } : {}),
        agents: it.agents.filter((a) => o.agents.includes(a)).slice(0, 6),
        tags: cleanList(it.tags, LESSON_LIMITS.tags, LESSON_LIMITS.tag),
        severity: it.severity,
        status: o.confirmNew ? 'pending' : 'active',
        pinned: false,
        by: o.by ?? 'supervisor',
        count: 1,
        uses: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        sources: [o.source],
      };
      added.push(l);
    }
    if (!added.length && !repeated.length) return { added: [], repeated: [] };
    this.lessons.push(...added);
    this.prune();
    await this.save(added.length);
    return { added: structuredClone(added), repeated: structuredClone(repeated) };
  }

  /** 给 agent 参考过：记次数（不急着写盘，攒一会儿一起写） */
  markUsed(ids: string[]): void {
    const now = Date.now();
    let changed = false;
    for (const id of ids) {
      const l = this.lessons.find((x) => x.id === id);
      if (!l) continue;
      l.uses++;
      l.lastUsedAt = now;
      changed = true;
    }
    if (!changed || this.usedTimer) return;
    this.usedTimer = setTimeout(() => {
      this.usedTimer = undefined;
      void this.save();
    }, 1000);
    this.usedTimer.unref?.();
  }

  /** 等写盘完成（测试、退出前用） */
  async flush(): Promise<void> {
    if (this.usedTimer) {
      clearTimeout(this.usedTimer);
      this.usedTimer = undefined;
      await this.save();
    }
    await this.writing;
  }

  /** 超过上限时：先删停用的，再删不常犯、很久没犯的（置顶的不删） */
  private prune(): void {
    const over = this.lessons.length - LESSON_LIMITS.total;
    if (over <= 0) return;
    const victims = [...this.lessons]
      .filter((l) => !l.pinned)
      .sort((a, b) => (a.status === 'off' ? 0 : 1) - (b.status === 'off' ? 0 : 1) || a.count - b.count || a.lastSeenAt - b.lastSeenAt)
      .slice(0, over);
    const gone = new Set(victims.map((l) => l.id));
    this.lessons = this.lessons.filter((l) => !gone.has(l.id));
  }
}
