// 员工相关的提示词：干活时带着的经验、任务结束后总结经验、开工前选协同方式。
// 和别的提示词一样用英文写（指令遵循更稳），要求写给人看的内容用你的语言。
import { roleNeedsEdit } from '../../shared/groups';
import { MODE_MAP } from '../../shared/modes';
import { skillLevel, topSkills } from '../../shared/staff';
import type { Employee, KnowledgeNote, TaskStyle } from '../../shared/types';
import { join, jsonFormat, section } from '../engine/prompts';
import { clip } from '../group/prompts';

export function noteLine(k: Pick<KnowledgeNote, 'id' | 'skill' | 'text' | 'scope'>): string {
  const tags = [k.skill, k.scope === 'project' ? 'this project' : ''].filter(Boolean).join('; ');
  return `- ${k.id}${tags ? ` [${tags}]` : ''} ${clip(k.text.replace(/\s+/g, ' '), 320)}`;
}

/** 附在员工干活的提示词后面的一节（每个会话在一个任务里只发一次） */
export function knowhowBlock(lines: string[]): string {
  return [
    '',
    '',
    '---',
    '## Your know-how (notes you wrote for yourself after earlier tasks)',
    "You are a long-term employee and have done similar work before. Apply these notes where they fit and ignore the ones that do not apply here. They never override the user's request, the spec or your permissions.",
    ...lines,
    '(Keep following the response format requested above, if any.)',
  ].join('\n');
}

function skillsText(e: Pick<Employee, 'skills'>): string {
  const top = topSkills(e.skills, 12);
  return top.length ? top.map((s) => `- ${s.name} — ${skillLevel(s.xp).key} (${s.xp} task${s.xp === 1 ? '' : 's'})`).join('\n') : '(none yet)';
}

export interface GrowthPromptInput {
  employee: Pick<Employee, 'name' | 'title' | 'focus' | 'intro' | 'skills'>;
  /** 项目组的名字 */
  team: string;
  cwd: string;
  task: string;
  /** 它在这个任务里做了什么（一行一件事） */
  work: string[];
  /** 整个任务里别的值得知道的（验收、检查、评审意见） */
  context: string[];
  /** 任务的结果 */
  result: string;
  /** 这次带着干活的经验 */
  given: string[];
  language: string;
}

/** 任务结束后员工总结经验（只读、新开一个会话） */
export function growthPrompt(o: GrowthPromptInput): string {
  const e = o.employee;
  const who = [e.title?.trim(), e.focus?.trim() ? `focus: ${e.focus.trim()}` : ''].filter(Boolean).join(', ');
  const intro = [
    `You are **${e.name}**${who ? ` (${who})` : ''}, a long-term AI employee of the company. You work in different project teams over time and get better at your job by learning from every task.`,
    `You just finished working on a task in the project team "${o.team}" (project folder: ${o.cwd}). Look back at it and write down what you learned. Do not do any more work and do not change any files.`,
    e.intro?.trim() ? `About you: ${clip(e.intro.trim(), 400)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const job = [
    '1. "skills": 1-4 skills you actually exercised in this task — short noun phrases such as "React 前端", "数据库设计", "代码评审", "测试". Reuse the exact name of one of your current skills when it fits; only add a new name for something really different.',
    '2. "notes": at most 3 lessons for your future self — concrete know-how that will help in FUTURE tasks: how to do something well, a pitfall and how to avoid it, a convention of this project. Not a summary of what you did, nothing obvious, nothing that only mattered once. Zero notes is fine. Each note at most 200 characters; "skill" is the skill it belongs to; "scope": "project" when it only applies to this project folder (its code, commands, conventions), otherwise "global".',
    '3. "used": ids of the notes under "Know-how you had for this task" that really helped you this time ([] if none or if there were none).',
    `${o.language} This applies to the skill names and the notes. No secrets, personal data or long code.`,
  ].join('\n');
  return join(
    intro,
    section('The task', clip(o.task, 3000)),
    section('What you did', o.work.join('\n') || '(nothing recorded)'),
    section('What else happened in the task', o.context.join('\n')),
    section('How it ended', clip(o.result, 1500)),
    section('Your current skills', skillsText(e)),
    section('Know-how you had for this task', o.given.join('\n')),
    section('Reflect and grow', job),
    jsonFormat({ skills: ['skill name'], notes: [{ text: 'what to do (or avoid) next time, and why', skill: 'skill name', scope: 'global' }], used: ['K2'] }),
  );
}

/** 各种协同方式适合做什么（给选协同方式的负责人看） */
export const STYLE_GUIDE: Record<TaskStyle, string> = {
  auto: 'Self-organized: you (the lead) assign work step by step to whoever fits — several members in parallel when their work is independent — and wrap up when done. Best for: open-ended or multi-part work, unclear scope, questions, chat and small changes — anything that does not clearly fit a fixed flow.',
  pipeline: 'Plan → implement → review loop: a planner writes the plan, an implementer changes the code, reviewers check it and send it back until it passes. Best for: a well-defined feature or bug fix where a plan and a code review add value.',
  lead: 'A lead splits the work into subtasks with dependencies; workers implement them in parallel (separate git worktrees); the lead merges and verifies. Best for: larger changes that split cleanly into independent parts.',
  roundtable: 'Members discuss in rounds and respond to each other; a moderator judges consensus and writes the conclusion. Read-only. Best for: open questions, brainstorming, design trade-offs, investigating a problem.',
  arena: 'Contestants implement the same task independently (separate git worktrees), review each other anonymously, and the user picks the solution to merge. Best for: tricky problems where competing approaches are worth the extra cost.',
  council: 'Members answer independently, rank each other\'s answers anonymously, and a chair writes the best final answer. Read-only. Best for: questions that need a reliable, well-checked answer or recommendation.',
  debate: 'A pro side and a con side argue over a claim or proposal for a few rounds; a judge weighs the arguments and recommends. Read-only. Best for: yes/no decisions, choosing between two options, stress-testing a proposal.',
  tdd: 'A tester writes failing tests first, an implementer writes code until the test command passes, then the tester checks the implementation did not cheat. Best for: features or fixes with clear, testable behavior.',
  review: 'Reviewers each check the code from assigned angles (correctness, security, performance, maintainability…); an aggregator merges the findings into one report. Read-only. Best for: auditing or reviewing existing code.',
};

function rolesText(style: TaskStyle): string {
  if (style === 'auto') return '';
  const mode = MODE_MAP[style];
  return ` Roles: ${mode.roles
    .map((r) => `${r.key} (${r.min === r.max ? r.min : `${r.min}-${r.max}`}${roleNeedsEdit(r) ? ', must be able to edit files' : ''})`)
    .join(', ')}.`;
}

export interface ChooserPromptInput {
  lead: string;
  team: string;
  cwd: string;
  task: string;
  notes?: string;
  /** 成员名单（带编号、权限、专长） */
  members: string;
  /** 这次能用的方式 */
  styles: TaskStyle[];
  /** 用不了的方式和原因（让它知道为什么没有） */
  unavailable: string[];
  /** 之前的对话（简短） */
  history?: string;
  language: string;
}

/** 开工前项目负责人选这次的协同方式、分好角色（只读、新开一个会话） */
export function chooserPrompt(o: ChooserPromptInput): string {
  const intro = `You are **${o.lead}**, the lead of the project team "${o.team}" in AgentCollab, an AI company where AI employees work together in project teams. A new request from the user has come in. Before the team starts, choose HOW the team should collaborate on it and who plays which role. In this step you only DECIDE; do not do the work and do not change any files.`;
  const styles = o.styles.map((s) => `- "${s}" — ${STYLE_GUIDE[s]}${rolesText(s)}`).join('\n');
  const how = [
    '- Pick the simplest style that fits the request. Questions, chat, small or unclear requests → "auto".',
    '- Pick a fixed flow only when the request clearly has its shape (e.g. "review this code" → review; "should we do A or B?" → debate or council; a clear feature with tests → tdd or pipeline).',
    "- For a fixed flow, give every role to the member whose specialties fit it best (each member plays at most one role; members you leave out sit this task out). Roles that must edit files need a member who can edit files. Use the member ids (M1, M2…) and the role keys above.",
    `- "reason": one short sentence for the user explaining your choice. ${o.language}`,
  ].join('\n');
  return join(
    intro,
    section("The user's request", clip(o.task, 4000)),
    section('Project notes (pinned by the user)', o.notes ?? ''),
    section('Earlier in this team (for reference)', o.history ?? ''),
    section('Team members', `${o.members}\n\nProject folder: ${o.cwd}`),
    section('Choose how the team works', `Styles you can choose from:\n${styles}${o.unavailable.length ? `\n\nNot available this time: ${o.unavailable.join('; ')}` : ''}\n\n${how}`),
    jsonFormat(
      { style: 'pipeline', roles: { M1: 'planner', M2: 'implementer', M3: 'reviewer' }, reason: 'one sentence for the user' },
      'For "auto" leave out "roles".',
    ),
  );
}
