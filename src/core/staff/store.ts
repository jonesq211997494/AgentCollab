// 员工名册：数据目录下 staff/employees.json 一个文件，所有项目组共用。
// 和错误记忆一样：写操作排队，先写临时文件再改名；文件坏了先另存一份，再从空的开始。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RESERVED_STAFF_NAMES, STAFF_LIMITS, skillLevel } from '../../shared/staff';
import type { AgentId, Employee, EmployeeInput, EmployeePatch, EmployeeSkill, KnowledgeInput, KnowledgeNote, StaffSource } from '../../shared/types';
import { projectKey, sameProject, similarity } from '../memory/select';
import { newId } from '../util';

/** 升了级的技能（推送给界面，弹个提示） */
export interface LevelUp {
  employeeId: string;
  name: string;
  skill: string;
  level: string;
}

/** 员工这次总结出来的（还没编号） */
export interface LearnedNote {
  text: string;
  skill?: string;
  scope: 'global' | 'project';
}

export interface Learned {
  /** 这次练到的技能 */
  skills: string[];
  /** 新学到的经验 */
  notes: LearnedNote[];
  /** 它说帮上了忙的旧经验（K 编号） */
  used: string[];
}

/** 记下来的结果：新的经验、技能的变化、确认帮上了忙的、升了级的 */
export interface GrowthRecord {
  notes: KnowledgeNote[];
  skills: { name: string; xp: number; before: number }[];
  helped: string[];
  levelUps: LevelUp[];
}

interface FileShape {
  version: 1;
  employees: Employee[];
}

/** 和已经记下的这么像，就算同一条经验（不重复记） */
const SAME_NOTE = 0.6;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function cleanSkillName(v: unknown): string {
  return typeof v === 'string' ? oneLine(v).replace(/^[#\-*\s]+/, '').slice(0, STAFF_LIMITS.skill) : '';
}

function validSource(s: unknown): StaffSource | undefined {
  if (!s || typeof s !== 'object') return undefined;
  const o = s as Partial<StaffSource>;
  if (typeof o.groupId !== 'string') return undefined;
  return { groupId: o.groupId.slice(0, 100), group: String(o.group ?? '').slice(0, 120), task: String(o.task ?? '').slice(0, 200), ts: Number(o.ts) || Date.now() };
}

function sanitizeSkill(raw: unknown): EmployeeSkill | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Partial<EmployeeSkill>;
  const name = cleanSkillName(o.name);
  if (!name) return undefined;
  return { name, xp: Math.max(0, Math.round(Number(o.xp) || 0)), lastAt: Number(o.lastAt) || 0 };
}

function sanitizeNote(raw: unknown): KnowledgeNote | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Partial<KnowledgeNote>;
  if (typeof o.id !== 'string' || !/^K\d+$/.test(o.id) || typeof o.text !== 'string' || !o.text.trim()) return undefined;
  const now = Date.now();
  const scope = o.scope === 'project' && typeof o.project === 'string' && o.project ? 'project' : 'global';
  const skill = cleanSkillName(o.skill);
  const source = validSource(o.source);
  return {
    id: o.id,
    text: o.text.trim().slice(0, STAFF_LIMITS.note),
    ...(skill ? { skill } : {}),
    scope,
    ...(scope === 'project' ? { project: o.project } : {}),
    uses: Math.max(0, Math.round(Number(o.uses) || 0)),
    helped: Math.max(0, Math.round(Number(o.helped) || 0)),
    ...(o.lastUsedAt ? { lastUsedAt: Number(o.lastUsedAt) } : {}),
    createdAt: Number(o.createdAt) || now,
    updatedAt: Number(o.updatedAt) || Number(o.createdAt) || now,
    ...(source ? { source } : {}),
  };
}

/** 读文件时把每个员工整理一遍（手改过的、旧版本的文件也能用） */
function sanitize(raw: unknown): Employee | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Partial<Employee>;
  if (typeof o.id !== 'string' || !SAFE_ID.test(o.id) || typeof o.name !== 'string' || !o.name.trim() || typeof o.agent !== 'string' || !o.agent) return undefined;
  const now = Date.now();
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const skills: EmployeeSkill[] = [];
  for (const s of Array.isArray(o.skills) ? o.skills : []) {
    const k = sanitizeSkill(s);
    if (k && !skills.some((x) => same(x.name, k.name))) skills.push(k);
  }
  const notes = (Array.isArray(o.notes) ? o.notes : []).map(sanitizeNote).filter((n): n is KnowledgeNote => Boolean(n));
  const maxNote = Math.max(0, ...notes.map((n) => Number(n.id.slice(1))));
  return {
    id: o.id,
    name: oneLine(o.name).slice(0, STAFF_LIMITS.name),
    agent: o.agent,
    ...(text(o.model, 120) ? { model: text(o.model, 120) } : {}),
    ...(text(o.title, STAFF_LIMITS.title) ? { title: oneLine(text(o.title, STAFF_LIMITS.title)!) } : {}),
    ...(text(o.focus, STAFF_LIMITS.focus) ? { focus: oneLine(text(o.focus, STAFF_LIMITS.focus)!) } : {}),
    ...(text(o.intro, STAFF_LIMITS.intro) ? { intro: text(o.intro, STAFF_LIMITS.intro) } : {}),
    skills: skills.slice(0, STAFF_LIMITS.skills),
    notes: notes.slice(0, STAFF_LIMITS.notes),
    nextNote: Math.max(Number(o.nextNote) || 1, maxNote + 1),
    tasks: Math.max(0, Math.round(Number(o.tasks) || 0)),
    createdAt: Number(o.createdAt) || now,
    updatedAt: Number(o.updatedAt) || now,
    ...(o.lastWorkAt ? { lastWorkAt: Number(o.lastWorkAt) } : {}),
  };
}

export class EmployeeStore {
  private employees: Employee[] = [];
  private loading?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private usedTimer?: NodeJS.Timeout;

  /** onChange：有变化时推送给界面（levelUps：这次升了级的技能） */
  constructor(
    readonly file: string,
    private readonly onChange: (employees: Employee[], levelUps?: LevelUp[]) => void = () => undefined,
  ) {}

  static at(dataDir: string, onChange?: (employees: Employee[], levelUps?: LevelUp[]) => void): EmployeeStore {
    return new EmployeeStore(join(dataDir, 'staff', 'employees.json'), onChange);
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      try {
        const data = JSON.parse(await readFile(this.file, 'utf8')) as Partial<FileShape>;
        const out: Employee[] = [];
        for (const raw of Array.isArray(data.employees) ? data.employees : []) {
          const e = sanitize(raw);
          // 编号或名字重复的（手改坏了）只留第一个
          if (e && !out.some((x) => x.id === e.id || same(x.name, e.name))) out.push(e);
        }
        this.employees = out;
      } catch (e) {
        this.employees = [];
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => undefined);
          console.error('[staff] 员工名册读不了，已另存一份', e);
        }
      }
    })();
    return this.loading;
  }

  /** 按入职先后（复制一份，外面改了不影响这里） */
  list(): Employee[] {
    return structuredClone([...this.employees].sort((a, b) => a.createdAt - b.createdAt));
  }

  get(id: string): Employee | undefined {
    const e = this.employees.find((x) => x.id === id);
    return e ? structuredClone(e) : undefined;
  }

  findByName(name: string): Employee | undefined {
    const e = this.employees.find((x) => same(x.name, name));
    return e ? structuredClone(e) : undefined;
  }

  private save(levelUps?: LevelUp[]): Promise<void> {
    const data: FileShape = { version: 1, employees: this.employees };
    const text = JSON.stringify(data, null, 2);
    const tmp = `${this.file}.tmp`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(tmp, text);
        await rename(tmp, this.file);
      })
      .catch((e) => console.error('[staff] 保存员工名册失败', e));
    this.onChange(this.list(), levelUps?.length ? levelUps : undefined);
    return this.writing;
  }

  /** 名字：不能空、不能太长、不能和别人重名、不能用项目组里另有其人的称呼 */
  private checkName(name: string, selfId?: string): string {
    const n = oneLine(name);
    if (!n) throw new Error('请给员工起个名字');
    if (n.length > STAFF_LIMITS.name) throw new Error(`名字太长了（最多 ${STAFF_LIMITS.name} 个字）`);
    if (/[@\n]/.test(n)) throw new Error('名字里不能有 @');
    if (same(n, 'CEO')) throw new Error('「CEO」是公司 CEO 的职位，员工不能叫这个，换个名字吧');
    if (RESERVED_STAFF_NAMES.some((r) => same(r, n))) throw new Error(`「${n}」在项目组里另有其人（汇报员、规划师、监工、记录员，或者你自己），换个名字吧`);
    if (this.employees.some((e) => e.id !== selfId && same(e.name, n))) throw new Error(`已经有一个叫「${n}」的员工了，换个名字吧`);
    return n;
  }

  /** 技能列表：原来有的保留经验值，新加的从 0 开始；没列出来的删掉 */
  private skillsFrom(names: unknown[], base: EmployeeSkill[]): EmployeeSkill[] {
    const out: EmployeeSkill[] = [];
    for (const raw of names) {
      const name = cleanSkillName(raw);
      if (!name || out.some((s) => same(s.name, name))) continue;
      const old = base.find((s) => same(s.name, name));
      out.push(old ? { ...old, name } : { name, xp: 0, lastAt: 0 });
      if (out.length >= STAFF_LIMITS.skills) break;
    }
    return out;
  }

  private profileFrom(input: Partial<EmployeeInput>, base?: Employee): Pick<Employee, 'title' | 'focus' | 'intro' | 'model'> {
    const field = (key: 'title' | 'focus' | 'intro' | 'model', max: number, label: string): string | undefined => {
      const v = input[key] !== undefined ? input[key] : base?.[key];
      const t = typeof v === 'string' ? (key === 'intro' ? v.trim() : oneLine(v)) : '';
      if (t.length > max) throw new Error(`${label}太长了（最多 ${max} 个字）`);
      return t || undefined;
    };
    const out: Pick<Employee, 'title' | 'focus' | 'intro' | 'model'> = {};
    const model = field('model', 120, '模型名');
    const title = field('title', STAFF_LIMITS.title, '岗位');
    const focus = field('focus', STAFF_LIMITS.focus, '主攻方向');
    const intro = field('intro', STAFF_LIMITS.intro, '介绍');
    if (model) out.model = model;
    if (title) out.title = title;
    if (focus) out.focus = focus;
    if (intro) out.intro = intro;
    return out;
  }

  /** 招一个员工（agent 能不能用由调用方检查） */
  async create(input: EmployeeInput): Promise<Employee> {
    await this.load();
    const name = this.checkName(String(input?.name ?? ''));
    const agent = String(input?.agent ?? '').trim();
    if (!agent) throw new Error('请选择这个员工用哪个 agent 干活');
    const now = Date.now();
    const e: Employee = {
      id: newId('emp'),
      name,
      agent,
      ...this.profileFrom(input),
      skills: this.skillsFrom(Array.isArray(input.skills) ? input.skills : [], []),
      notes: [],
      nextNote: 1,
      tasks: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.employees.push(e);
    await this.save();
    return structuredClone(e);
  }

  async update(id: string, patch: EmployeePatch): Promise<Employee> {
    await this.load();
    const i = this.employees.findIndex((e) => e.id === id);
    if (i < 0) throw new Error('这个员工已经不在了');
    const cur = this.employees[i];
    const p = patch ?? {};
    const next: Employee = {
      ...cur,
      name: p.name !== undefined ? this.checkName(String(p.name), id) : cur.name,
      agent: p.agent !== undefined ? String(p.agent).trim() || cur.agent : cur.agent,
      skills: Array.isArray(p.skills) ? this.skillsFrom(p.skills, cur.skills) : cur.skills,
      updatedAt: Date.now(),
    };
    delete next.model;
    delete next.title;
    delete next.focus;
    delete next.intro;
    Object.assign(next, this.profileFrom(p, cur));
    this.employees[i] = next;
    await this.save();
    return structuredClone(next);
  }

  async remove(id: string): Promise<void> {
    await this.load();
    const n = this.employees.length;
    this.employees = this.employees.filter((e) => e.id !== id);
    if (this.employees.length !== n) await this.save();
  }

  /** 改一条经验（内容、属于哪项技能、适用范围） */
  async updateNote(id: string, noteId: string, patch: KnowledgeInput): Promise<Employee> {
    await this.load();
    const e = this.employees.find((x) => x.id === id);
    if (!e) throw new Error('这个员工已经不在了');
    const k = e.notes.find((x) => x.id === noteId);
    if (!k) throw new Error('这条经验已经不在了');
    const p = patch ?? {};
    const text = p.text !== undefined ? String(p.text).trim() : k.text;
    if (!text) throw new Error('经验的内容不能是空的');
    if (text.length > STAFF_LIMITS.note) throw new Error(`经验太长了（最多 ${STAFF_LIMITS.note} 个字）`);
    const scope = p.scope ?? k.scope;
    if (scope !== 'global' && scope !== 'project') throw new Error(`不认识的适用范围：${String(scope)}`);
    const project = scope === 'project' ? String(p.project ?? k.project ?? '').trim() : '';
    if (scope === 'project' && !project) throw new Error('只在某个项目里适用时，要选是哪个项目文件夹');
    const skill = p.skill !== undefined ? cleanSkillName(p.skill) : (k.skill ?? '');
    k.text = text;
    k.scope = scope;
    if (scope === 'project') k.project = projectKey(project);
    else delete k.project;
    if (skill) k.skill = skill;
    else delete k.skill;
    k.updatedAt = Date.now();
    e.updatedAt = k.updatedAt;
    await this.save();
    return structuredClone(e);
  }

  async removeNote(id: string, noteId: string): Promise<Employee> {
    await this.load();
    const e = this.employees.find((x) => x.id === id);
    if (!e) throw new Error('这个员工已经不在了');
    const n = e.notes.length;
    e.notes = e.notes.filter((k) => k.id !== noteId);
    if (e.notes.length !== n) {
      e.updatedAt = Date.now();
      await this.save();
    }
    return structuredClone(e);
  }

  /**
   * 找一个叫这个名字、用这个 agent 的员工；没有就招一个（以前的项目组成员不是员工，打开时自动给他们建档）。
   * 名字被别的 agent 的员工占了，就加上编号（「Claude Code 2」）。
   */
  async ensure(o: { name: string; agent: AgentId; model?: string }): Promise<Employee> {
    await this.load();
    const base = oneLine(o.name).slice(0, STAFF_LIMITS.name - 3) || o.agent;
    const found = this.employees.find((e) => same(e.name, base) && e.agent === o.agent);
    if (found) return structuredClone(found);
    let name = base;
    for (let n = 2; this.employees.some((e) => same(e.name, name)) || RESERVED_STAFF_NAMES.some((r) => same(r, name)); n++) name = `${base} ${n}`;
    return this.create({ name, agent: o.agent, ...(o.model?.trim() ? { model: o.model.trim() } : {}) });
  }

  /** 这些员工参与完一个任务：任务数加一 */
  async recordWork(ids: string[]): Promise<void> {
    await this.load();
    const now = Date.now();
    let changed = false;
    for (const id of new Set(ids)) {
      const e = this.employees.find((x) => x.id === id);
      if (!e) continue;
      e.tasks++;
      e.lastWorkAt = now;
      changed = true;
    }
    if (changed) await this.save();
  }

  /**
   * 记下员工这次总结的：练到的技能经验值加一（新技能从 1 开始），新的经验编上号记下（和已经记下的很像就不重复记，只更新时间），
   * 它说帮上了忙的旧经验记一次。经验超过上限时删掉最没用的。
   */
  async recordGrowth(id: string, learned: Learned, o: { cwd: string; source: StaffSource }): Promise<GrowthRecord | undefined> {
    await this.load();
    const e = this.employees.find((x) => x.id === id);
    if (!e) return undefined;
    const now = Date.now();
    const skills: GrowthRecord['skills'] = [];
    const levelUps: LevelUp[] = [];
    for (const raw of learned.skills.slice(0, STAFF_LIMITS.learnSkills)) {
      const name = cleanSkillName(raw);
      if (!name || skills.some((s) => same(s.name, name))) continue;
      let s = e.skills.find((x) => same(x.name, name));
      if (!s) {
        s = { name, xp: 0, lastAt: now };
        e.skills.push(s);
      }
      const before = s.xp;
      s.xp++;
      s.lastAt = now;
      skills.push({ name: s.name, xp: s.xp, before });
      const lv = skillLevel(s.xp);
      if (lv.key !== skillLevel(before).key) levelUps.push({ employeeId: e.id, name: e.name, skill: s.name, level: lv.label });
    }
    // 技能太多：留练得多、最近用过的
    if (e.skills.length > STAFF_LIMITS.skills) {
      e.skills = [...e.skills].sort((a, b) => b.xp - a.xp || b.lastAt - a.lastAt).slice(0, STAFF_LIMITS.skills);
    }
    const helped: string[] = [];
    for (const ref of learned.used) {
      const k = e.notes.find((x) => x.id === ref.trim().toUpperCase());
      if (!k || helped.includes(k.id)) continue;
      k.helped++;
      helped.push(k.id);
    }
    const added: KnowledgeNote[] = [];
    for (const it of learned.notes.slice(0, STAFF_LIMITS.learnNotes)) {
      const text = it.text.trim().slice(0, STAFF_LIMITS.note);
      if (!text) continue;
      const scope = it.scope === 'project' ? 'project' : 'global';
      const dup = [...e.notes, ...added].find((k) => (k.scope === 'global' || sameProject(k.project, o.cwd)) && similarity(k.text, text) >= SAME_NOTE);
      if (dup) {
        dup.updatedAt = now;
        dup.source = o.source;
        continue;
      }
      const skill = cleanSkillName(it.skill);
      added.push({
        id: `K${e.nextNote++}`,
        text,
        ...(skill ? { skill } : {}),
        scope,
        ...(scope === 'project' ? { project: projectKey(o.cwd) } : {}),
        uses: 0,
        helped: 0,
        createdAt: now,
        updatedAt: now,
        source: o.source,
      });
    }
    e.notes.push(...added);
    this.pruneNotes(e);
    if (!skills.length && !added.length && !helped.length) return { notes: [], skills: [], helped: [], levelUps: [] };
    e.updatedAt = now;
    await this.save(levelUps);
    return { notes: structuredClone(added.filter((k) => e.notes.includes(k))), skills, helped, levelUps };
  }

  /** 经验太多：先删从来没帮上忙、很少用、很久没更新的 */
  private pruneNotes(e: Employee): void {
    const over = e.notes.length - STAFF_LIMITS.notes;
    if (over <= 0) return;
    const gone = new Set(
      [...e.notes]
        .sort((a, b) => a.helped - b.helped || a.uses - b.uses || a.updatedAt - b.updatedAt)
        .slice(0, over)
        .map((k) => k.id),
    );
    e.notes = e.notes.filter((k) => !gone.has(k.id));
  }

  /** 带着这些经验干活了：记次数（不急着写盘，攒一会儿一起写） */
  markUsed(id: string, noteIds: string[]): void {
    const e = this.employees.find((x) => x.id === id);
    if (!e) return;
    const now = Date.now();
    let changed = false;
    for (const nid of noteIds) {
      const k = e.notes.find((x) => x.id === nid);
      if (!k) continue;
      k.uses++;
      k.lastUsedAt = now;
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
}
