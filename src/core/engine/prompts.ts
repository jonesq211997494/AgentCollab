// 提示词公共部分。提示词用英文书写（指令遵循与 JSON 输出更稳定），
// 但要求 agent 用任务所用的语言回答。
import { MODE_MAP } from '../../shared/modes';
import type { ModeId, PermissionLevel } from '../../shared/types';
import type { Participant, RunContext } from './context';

export const ACCESS: Record<PermissionLevel, string> = {
  read: 'READ-ONLY. You may read files and run read-only commands, but you must NOT create, modify or delete any file.',
  edit: 'You may create and modify files inside the working directory. Keep changes focused on your assignment.',
  full: 'Full access: you may modify files and run commands as needed. Be careful and keep changes focused on your assignment.',
};

export function preamble(ctx: RunContext, p: Participant, opts: { cwd?: string; permission?: PermissionLevel } = {}): string {
  const mode = MODE_MAP[ctx.config.mode as ModeId];
  return [
    `You are **${p.name}**, acting as the **${p.roleLabel}** in a team of AI agents coordinated by AgentCollab (${mode ? `"${mode.name}" collaboration mode` : 'work group'}).`,
    '',
    'Team:',
    ctx.teamList(),
    '',
    `Working directory: ${opts.cwd ?? ctx.cwd}`,
    `Access: ${ACCESS[opts.permission ?? p.permission]}`,
    'Language: write all human-readable text (including JSON string values) in the same natural language as the task description — e.g. if the task is written in Chinese, answer in Chinese.',
    'Other agents only see what you write in your final reply, so make it self-contained.',
  ].join('\n');
}

export function section(title: string, body: string | undefined | null): string {
  const b = (body ?? '').trim();
  return b ? `## ${title}\n${b}` : '';
}

export function jsonFormat(example: unknown, notes = ''): string {
  return [
    '## Response format',
    'First write your reasoning in prose. Then END your reply with exactly ONE fenced JSON block in this shape:',
    '',
    '```json',
    JSON.stringify(example, null, 2),
    '```',
    notes,
    'The JSON must be valid: double-quoted keys and strings, no comments, no trailing commas.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function join(...parts: (string | undefined | null | false)[]): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join('\n\n');
}

/** 把一组问题渲染成 Markdown 列表（不能直接粘贴 JSON，以免干扰下游提示词） */
export function issuesList(issues: { severity?: string; description: string; file?: string }[]): string {
  if (!issues.length) return '(none)';
  return issues
    .map((i, n) => `${n + 1}. [${(i.severity || 'medium').toUpperCase()}] ${i.description}${i.file ? ` (${i.file})` : ''}`)
    .join('\n');
}
