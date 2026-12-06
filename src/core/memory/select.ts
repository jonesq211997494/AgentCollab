// 错误记忆的检索：不用向量库，按「同一个项目、和这次要求的字眼重合、技术栈对得上、犯得多、犯得近、严重」打分挑相关的。
// 中文按相邻两个字切词，英文按单词切（去掉常见的虚词）。
import { access, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { AgentId, Lesson } from '../../shared/types';

// 切词和相似度是纯函数，界面也要用（推荐人选），放在 shared/text.ts
export { similarity, terms } from '../../shared/text';
import { terms } from '../../shared/text';

/** 项目文件夹的比较用的形式：绝对路径、去掉末尾的分隔符；Windows 不分大小写 */
export function projectKey(p: string): string {
  let r = resolve(p);
  while (r.length > 1 && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** 这条记忆是不是这个项目的（在项目文件夹里面的子文件夹也算） */
export function sameProject(lessonProject: string | undefined, cwd: string): boolean {
  if (!lessonProject) return false;
  const a = projectKey(lessonProject);
  const b = projectKey(cwd);
  return a === b || b.startsWith(a + sep) || b.startsWith(`${a}/`);
}

const STACK_CACHE = new Map<string, { at: number; tags: Set<string> }>();

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 看项目文件夹里有哪些标志文件，猜技术栈（node、typescript、react、python、rust…），给打标签的记忆加分 */
export async function detectStack(cwd: string): Promise<Set<string>> {
  const key = projectKey(cwd);
  const hit = STACK_CACHE.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.tags;
  const tags = new Set<string>();
  const markers: [string, string[]][] = [
    ['package.json', ['node', 'npm', 'javascript']],
    ['tsconfig.json', ['typescript']],
    ['pnpm-lock.yaml', ['pnpm']],
    ['yarn.lock', ['yarn']],
    ['Cargo.toml', ['rust', 'cargo']],
    ['pyproject.toml', ['python']],
    ['requirements.txt', ['python', 'pip']],
    ['setup.py', ['python']],
    ['go.mod', ['go', 'golang']],
    ['pom.xml', ['java', 'maven']],
    ['build.gradle', ['java', 'gradle']],
    ['build.gradle.kts', ['kotlin', 'gradle']],
    ['Gemfile', ['ruby']],
    ['composer.json', ['php']],
    ['Dockerfile', ['docker']],
    ['.git', ['git']],
  ];
  await Promise.all(
    markers.map(async ([file, t]) => {
      if (await exists(join(cwd, file))) for (const x of t) tags.add(x);
    }),
  );
  if (tags.has('node')) {
    try {
      const pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as { dependencies?: object; devDependencies?: object };
      const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) });
      for (const d of ['react', 'vue', 'svelte', 'next', 'electron', 'vite', 'vitest', 'jest', 'express', 'typescript', 'tailwindcss', 'angular']) {
        if (deps.some((x) => x === d || x.startsWith(`@${d}/`) || x === `@angular/core`)) tags.add(d === 'angular' ? 'angular' : d);
      }
    } catch {
      /* package.json 读不了就算了 */
    }
  }
  STACK_CACHE.set(key, { at: Date.now(), tags });
  return tags;
}

export interface LessonQuery {
  cwd: string;
  /** 这次的要求（还可以加上项目说明） */
  text: string;
  /** 这次任务用到的 agent */
  agents: AgentId[];
  /** 项目的技术栈标签 */
  stack?: Set<string>;
  now?: number;
}

const SEVERITY_WEIGHT = { high: 0.6, medium: 0.3, low: 0 };

/** 这条记忆和这次任务有多相关；不适用（停用、等你确认、别的项目、只和没用到的 agent 有关）返回 -1 */
export function scoreLesson(l: Lesson, q: LessonQuery, qTerms: Set<string>): number {
  if (l.status !== 'active') return -1;
  if (l.scope === 'project' && !sameProject(l.project, q.cwd)) return -1;
  if (l.agents.length && !l.agents.some((a) => q.agents.includes(a))) return -1;
  const lt = terms(`${l.title} ${l.lesson} ${l.mistake} ${l.tags.join(' ')}`);
  let overlap = 0;
  for (const t of lt) if (qTerms.has(t)) overlap++;
  const relevance = lt.size ? overlap / Math.sqrt(lt.size) : 0;
  const stack = q.stack ?? new Set<string>();
  const tagHits = l.tags.filter((t) => stack.has(t.toLowerCase()) || qTerms.has(t.toLowerCase())).length;
  const age = (q.now ?? Date.now()) - l.lastSeenAt;
  const recency = age < 7 * 86_400_000 ? 0.4 : age < 30 * 86_400_000 ? 0.2 : 0;
  return (
    (l.pinned ? 100 : 0) +
    (l.scope === 'project' ? 3 : 0) +
    relevance * 4 +
    tagHits * 1.5 +
    Math.log2(1 + Math.max(1, l.count)) * 0.8 +
    SEVERITY_WEIGHT[l.severity] +
    recency
  );
}

/** 按相关程度排好的、适用于这次任务的记忆 */
export function rankLessons(lessons: Lesson[], q: LessonQuery): Lesson[] {
  const qTerms = terms(q.text);
  return lessons
    .map((l) => ({ l, s: scoreLesson(l, q, qTerms) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || b.l.lastSeenAt - a.l.lastSeenAt)
    .map((x) => x.l);
}
