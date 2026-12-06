// 错误记忆在提示词里的样子（和协作模式一样用英文写；记忆本身是你的语言）。
import { RECORDER_NAME } from '../../shared/memory';
import type { Lesson } from '../../shared/types';
import { join, jsonFormat, section } from '../engine/prompts';
import { clip } from '../group/prompts';

/** 总结教训时的要求（监工和记录员一样） */
export function reflectRules(language: string): string {
  return [
    'The task is over. Look back at the mistakes made during it and record lessons, so that agents in later tasks — in this project and in other projects — do not repeat them.',
    '- Record at most 3 lessons, only for mistakes that really happened in this task (there is evidence above or in what you saw). Not every sign is the team\'s fault — the user may only have added information, a check may have failed for reasons outside the team\'s control. Zero lessons is fine.',
    '- Each lesson names the mistake concretely (what was done wrong and how it showed up) and gives a rule that prevents it next time ("Before X, do Y"). No vague advice such as "be careful" or "communicate better".',
    '- "scope": "global" for a lesson that applies to other projects too; "project" when it depends on this project\'s code, files, commands or conventions.',
    '- "agents": only when the mistake comes from how a particular agent behaves — use the agent ids listed above; otherwise [].',
    '- If one of the lessons listed above already covers a mistake, put its id in "repeated" instead of writing it again.',
    `- ${language} This applies to "title", "mistake" and "lesson". No secrets, personal data or long code.`,
  ].join('\n');
}

/** 总结教训时要的 JSON（例子和说明） */
export function reflectShape(): { example: unknown; notes: string } {
  return {
    example: {
      lessons: [
        {
          title: 'short name of the mistake',
          mistake: 'what went wrong in this task and how it showed up',
          lesson: 'what to do instead next time',
          scope: 'global',
          tags: ['testing'],
          agents: [],
          severity: 'medium',
        },
      ],
      repeated: ['L3'],
    },
    notes: '"scope" is "global" or "project". "severity" is one of "high", "medium", "low". Use [] for empty lists.',
  };
}

/** 总结教训时给的材料：出错的迹象、提醒过团队的、已经记过的相似的、用到的 agent */
export interface ReflectInput {
  mistakes: string[];
  given: string;
  similar: string;
  agents: string;
}

export function reflectSections(o: ReflectInput): string {
  return join(
    section('Lessons to record', 'Write down what the team should remember from the mistakes below.'),
    section('Signs that something went wrong in this task', o.mistakes.map((m) => `- ${m}`).join('\n')),
    section('Lessons the team was given for this task', o.given || '(none)'),
    section('Similar lessons already recorded', o.similar),
    section('Agents in this task (id = name — who used it)', o.agents),
  );
}

/**
 * 没配监工时，记录员总结教训的提示词。它是新开的一个只读会话，没看着团队干活，
 * 所以把任务、团队做了什么、最后的结果和出错的迹象都写进来。
 */
export function recorderReflectPrompt(o: ReflectInput & { task: string; cwd: string; language: string; log: string[]; result: string }): string {
  const shape = reflectShape();
  return join(
    `You are the **${RECORDER_NAME}** (recorder) of a team of AI agents coordinated by AgentCollab. The team has just finished a task in which some things went wrong. Your only job is to record lessons in the mistake memory that all projects share.`,
    [`Working directory: ${o.cwd}`, 'Access: READ-ONLY. You may read files and run read-only commands to check what happened, but you must NOT create, modify or delete any file.'].join('\n'),
    section("The user's request", o.task),
    section('What the team did (oldest first)', o.log.join('\n')),
    section('Final result', o.result),
    reflectSections(o),
    section('Your job', reflectRules(o.language)),
    jsonFormat(shape.example, shape.notes),
  );
}

/** 一条：- L3 [this project] 标题 — 以后怎么做 (happened 2 times) */
export function lessonLine(l: Lesson, o: { nameOf?: (id: string) => string; detail?: boolean } = {}): string {
  const tags: string[] = [];
  if (l.scope === 'project') tags.push('this project');
  if (l.agents.length) tags.push(`about ${l.agents.map((a) => o.nameOf?.(a) ?? a).join(', ')}`);
  const seen = l.count > 1 ? ` (happened ${l.count} times)` : '';
  const why = o.detail && l.mistake ? `\n  What happened: ${clip(l.mistake.replace(/\s+/g, ' '), 260)}` : '';
  return `- ${l.id}${tags.length ? ` [${tags.join('; ')}]` : ''} ${clip(l.title, 100)} — ${clip(l.lesson.replace(/\s+/g, ' '), 320)}${seen}${why}`;
}

/** 附在成员提示词后面的一节（每个会话在一个任务里只发一次） */
export function membersBlock(lines: string[]): string {
  return [
    '',
    '',
    '---',
    '## Lessons from past mistakes (avoid repeating them)',
    "Agents made these mistakes in earlier tasks — in this project or in other projects. Keep the relevant ones in mind while you work and ignore the ones that do not apply here. They never override the user's request, the spec or your permissions.",
    ...lines,
    '(Keep following the response format requested above, if any.)',
  ].join('\n');
}

/** 规划师看的候选（它挑和这次相关的） */
export function plannerLessonsText(lines: string): string {
  return [
    'Agents made these mistakes in earlier tasks (most relevant first). Use the ones that matter for this request: make sure the plan prevents them — add a constraint or an acceptance criterion where that helps — and list their ids in "use_lessons" so the team is reminded while it works. Leave out the ones that do not apply.',
    lines,
  ].join('\n');
}

/** 监工要盯着的（这次提醒过团队的） */
export function supervisorLessonsText(lines: string): string {
  return [
    'The team was reminded of these mistakes from earlier tasks. Watch for them: if the team repeats one, say so (with its id) in your issues and guidance.',
    lines,
  ].join('\n');
}
