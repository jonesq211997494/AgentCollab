// 错误记忆：后端和界面共用的常量、默认设置和各种状态的中文说法。
import type { Lesson, LessonScope, LessonSeverity, LessonStatus, MemorySettings } from './types';

export const MEMORY_NAME = '错误记忆';

/**
 * 记录员：任务出过错、又没配监工时，在任务结束时总结教训的那一次调用（只读、新开一个会话）。
 * 用规划师的 agent；没有规划师就用这个任务里第一个成员的。
 */
export const RECORDER_PID = 'recorder';
export const RECORDER_NAME = '记录员';

/** 每条记忆是谁记的（以前能手动加，那些显示「你记的」） */
export const LESSON_BY_LABEL: Record<Lesson['by'], string> = { supervisor: '监工记的', recorder: '记录员记的', user: '你记的' };
/** 时间线上「谁把这次的教训记进了错误记忆」 */
export const RECORDED_BY_NAME: Record<'supervisor' | 'recorder', string> = { supervisor: '监工', recorder: RECORDER_NAME };

/** 每个任务最多给成员参考几条 */
export const PER_TASK = { default: 5, min: 1, max: 10 };
/** 规划师看到的候选条数（它从里面挑和这次相关的） */
export const PLANNER_CANDIDATES = 12;
/** 直接对话（@ 成员）时参考几条 */
export const DIRECT_LESSONS = 3;
/** 一个任务最多记几条新的 */
export const MAX_NEW_PER_TASK = 3;

/** 各字段的长度上限；总条数超过 total 时，先删停用的，再删很久没犯、只犯过一次的 */
export const LESSON_LIMITS = { title: 80, mistake: 600, lesson: 600, tags: 8, tag: 24, sources: 5, total: 300 };

export function defaultMemorySettings(): MemorySettings {
  return { record: true, use: true, confirmNew: false, perTask: PER_TASK.default };
}

/** 设置里的错误记忆部分：缺的用默认值，数字限制在范围内 */
export function normalizeMemorySettings(v: unknown): MemorySettings {
  const d = defaultMemorySettings();
  if (!v || typeof v !== 'object') return d;
  const o = v as Partial<Record<keyof MemorySettings, unknown>>;
  const n = Math.round(Number(o.perTask));
  return {
    record: typeof o.record === 'boolean' ? o.record : d.record,
    use: typeof o.use === 'boolean' ? o.use : d.use,
    confirmNew: typeof o.confirmNew === 'boolean' ? o.confirmNew : d.confirmNew,
    perTask: Number.isFinite(n) ? Math.min(PER_TASK.max, Math.max(PER_TASK.min, n)) : d.perTask,
  };
}

export const SCOPE_LABEL: Record<LessonScope, string> = { global: '所有项目', project: '只在这个项目' };
export const SEVERITY_LABEL: Record<LessonSeverity, string> = { high: '严重', medium: '一般', low: '小问题' };
export const STATUS_LABEL: Record<LessonStatus, string> = { active: '生效中', pending: '等你确认', off: '已停用' };

/** 文件夹路径的最后一段（显示项目名用） */
export function folderName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}
