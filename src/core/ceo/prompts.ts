// CEO 的提示词：你说的话、项目组交回来的结果、你对提议的决定 → CEO 决定回复你什么、做哪些事（招人、组建项目组、派任务…）。
// 和项目组一样用英文写（指令遵循更稳），要求它用你说话的语言回复。
import { CEO_MAX_STEPS } from '../../shared/ceo';
import { staffLine } from '../../shared/staff';
import type { AgentId, CeoConfig, CeoTrigger, Employee, GroupStatus, GroupStyle, PermissionLevel } from '../../shared/types';
import { join, section } from '../engine/prompts';
import { clip, recentConv, type ConvEntry, type PromptPair } from '../group/prompts';
import type { CeoDelegation, CeoProposalRecord } from '../store';

/** CEO 眼里的一个项目组 */
export interface CeoTeamView {
  id: string;
  name: string;
  cwd: string;
  style: GroupStyle;
  status: GroupStatus;
  createdAt: number;
  goal?: string;
  members: { employeeId?: string; name: string; lead: boolean; permission: PermissionLevel }[];
  queued: number;
  preview?: string;
}

/** 公司现在的样子（每一步现取） */
export interface CeoSnapshot {
  /** 按入职先后：E1、E2… */
  employees: Employee[];
  /** 按建立先后：T1、T2… */
  teams: CeoTeamView[];
  /** 员工能用的 agent（你添加了的） */
  agents: { id: AgentId; name: string; ready: boolean; note?: string }[];
}

export interface CeoPromptEnv {
  config: CeoConfig;
  snap: CeoSnapshot;
  conv: ConvEntry[];
  delegations: CeoDelegation[];
  proposals: CeoProposalRecord[];
  /** 可以拿来组建项目组的文件夹：已有项目组的、你在对话里提到过的 */
  folders: string[];
}

const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** 回答用什么语言：CEO 的称呼、经营方针或者你说的话里有中文就明确要求中文 */
export function ceoLanguage(env: Pick<CeoPromptEnv, 'config' | 'conv'>): string {
  const texts = [env.config.name, env.config.guidance ?? '', ...env.conv.filter((e) => e.who === 'user').map((e) => e.text)];
  if (texts.some((t) => CJK.test(t))) return 'Write everything for humans (your reply, names, titles, task instructions) in Simplified Chinese (简体中文) — the language the user uses.';
  return 'Write everything for humans in the same natural language the user uses.';
}

const PERM: Record<PermissionLevel, string> = { read: 'read-only', edit: 'edit', full: 'full access' };

/** E1、E2…：按入职先后 */
export function employeeCode(snap: CeoSnapshot, id: string): string {
  const i = snap.employees.findIndex((e) => e.id === id);
  return i < 0 ? '' : `E${i + 1}`;
}

/** T1、T2…：按建立先后 */
export function teamCode(snap: CeoSnapshot, id: string): string {
  const i = snap.teams.findIndex((t) => t.id === id);
  return i < 0 ? '' : `T${i + 1}`;
}

/** 公司现在的样子：人数、能用的 agent、员工、项目组、还没做完的任务、等你批准的提议 */
export function companyText(env: CeoPromptEnv): string {
  const { config: c, snap } = env;
  const n = snap.employees.length;
  const room = Math.max(0, c.maxStaff - n);
  const lines: string[] = [];
  lines.push(
    `Headcount: ${n} / ${c.maxStaff} (${room ? `you may hire ${room} more` : 'full — you cannot hire unless someone leaves or the user raises the limit'}).`,
    c.hire === 'ask'
      ? 'Hiring policy: every "hire" becomes a proposal that the user approves first.'
      : 'Hiring policy: you may hire directly when the work needs someone the company does not have.',
  );
  lines.push('', 'Agents (AI tools) an employee can run on — put the id in "agent":');
  if (snap.agents.length) for (const a of snap.agents) lines.push(`- ${a.id} (${a.name}) — ${a.ready ? 'ready' : (a.note ?? 'may not work right now')}`);
  else lines.push('(none — the user has not added any agent yet)');

  lines.push('', 'Employees (ids E1, E2… by hiring order):');
  if (!n) lines.push('(nobody yet — hire people when work comes in)');
  snap.employees.forEach((e, i) => {
    const teams = snap.teams.filter((t) => t.members.some((m) => m.employeeId === e.id)).map((t) => teamCode(snap, t.id));
    const agent = snap.agents.find((a) => a.id === e.agent)?.id ?? `${e.agent} (removed — reassign before using)`;
    const profile = staffLine(e);
    lines.push(
      `- E${i + 1} · ${e.name}${profile ? ` — ${profile}` : ''} — agent: ${agent}${e.model ? ` (${e.model})` : ''} — ${e.tasks} task${e.tasks === 1 ? '' : 's'} done — ${teams.length ? `teams: ${teams.join(', ')}` : 'not in any team'}`,
    );
  });

  lines.push('', 'Teams (ids T1, T2… by creation order):');
  if (!snap.teams.length) lines.push('(no team yet)');
  snap.teams.forEach((t, i) => {
    const members = t.members.map((m) => `${m.name} (${m.lead ? 'lead, ' : ''}${PERM[m.permission]})`).join(', ');
    lines.push(
      `- T${i + 1} · "${t.name}" — folder: ${t.cwd} — style: ${t.style} — ${t.status}${t.queued ? ` (${t.queued} queued)` : ''} — members: ${members || '(none)'}${
        t.goal?.trim() ? ` — notes: ${clip(t.goal.replace(/\s+/g, ' '), 200)}` : ''
      }${t.preview ? ` — latest: ${clip(t.preview, 140)}` : ''}`,
    );
  });

  if (env.delegations.length) {
    lines.push('', 'Tasks you handed to teams that are not finished yet:');
    for (const d of env.delegations) {
      const code = teamCode(snap, d.groupId);
      lines.push(`- ${code ? `${code} ` : ''}"${d.group}": ${d.title} — ${d.taskId ? 'in progress' : 'queued'}`);
    }
  }
  if (env.proposals.length) {
    lines.push('', "Your proposals waiting for the user's approval (do not propose them again):");
    for (const p of env.proposals) lines.push(`- ${p.text}`);
  }
  if (env.folders.length) {
    lines.push('', 'Folders you may use for a new team (existing teams\' folders and folders the user gave you):');
    for (const f of env.folders.slice(0, 20)) lines.push(`- ${f}`);
  }
  return lines.join('\n');
}

const TRIGGER_JOB: Record<CeoTrigger, string> = {
  message: "Trigger: user message\nHandle the user's latest message(s) shown above.",
  team: 'Trigger: team result\nA team finished, failed or stopped a task you handed to it (see above). Tell the user the outcome in a few lines: what was done, problems, what they should check. If it failed or is clearly incomplete, decide whether to retry (assign again with clearer instructions, or other people) and say so.',
  decision: 'Trigger: decision\nThe user approved or rejected your proposal (see above). Continue accordingly — e.g. put an approved hire to work if there is work waiting for them.',
};

const RULES = [
  'How you work:',
  "- You are the user's single point of contact. You do not do project work yourself and you never change files: teams do the work in their project folders.",
  '- Hand real work (coding, writing, research on a project) to the team whose folder and people fit, with "assign". The task must be complete and self-contained — the team only sees what you write (plus its own history). Teams do one task at a time; new tasks queue.',
  '- If no team fits, create one with "create_team" from existing employees (or people you hire in the same step). Its folder MUST be exactly one of the folders listed above (existing teams\' folders and folders the user gave you) — never invent a folder; if you need a new one, ask the user for it.',
  '- If nobody has the right skills (or everyone is busy and the work cannot wait), hire a specialist with "hire": a unique name, a job title, a focus, a one-sentence intro, 1-4 skills and an agent id from the list. Prefer people you already have, keep the company lean, and never exceed the headcount.',
  '- Keep the right people in each team ("add_to_team", "remove_from_team"; only while the team is idle) and keep profiles accurate ("update_employee": title, focus, intro; skills you list are added to theirs).',
  '- "fire" only proposes it — the user decides. Only propose it when someone is clearly not needed or not working out.',
  '- Use "look" to read a team\'s recent activity or an employee\'s full profile when you need details. The result arrives in your next step; reply after that.',
  '- Answer questions about the company, people and progress directly from what you know. Ask the user (in your reply) when the request is unclear or the decision is theirs (scope, budget, which folder).',
  '- Reply briefly and concretely: what you decided and did, who is on it, what the user should expect next. Do not paste whole task texts back to the user.',
].join('\n');

function format(): string {
  return [
    '## Response format',
    'First think in a few sentences. Then END your reply with exactly ONE fenced JSON block:',
    '',
    '```json',
    '{"reply": "what you say to the user (Markdown allowed)", "actions": []}',
    '```',
    '"actions" is a list (may be empty) of these shapes:',
    '{"type": "hire", "name": "unique name", "title": "job title", "focus": "main focus", "intro": "one sentence", "skills": ["skill"], "agent": "agent id", "reason": "why"}',
    '{"type": "create_team", "name": "team name", "folder": "/absolute/folder", "members": ["E1", "name"], "lead": "E1", "goal": "what the team is for"}',
    '{"type": "add_to_team", "team": "T1", "members": ["E2"]}',
    '{"type": "remove_from_team", "team": "T1", "member": "E2"}',
    '{"type": "assign", "team": "T1", "task": "complete, self-contained instruction for the team"}',
    '{"type": "update_employee", "employee": "E2", "title": "…", "focus": "…", "intro": "…", "skills": ["…"]}',
    '{"type": "fire", "employee": "E3", "reason": "why"}',
    '{"type": "look", "team": "T1"} or {"type": "look", "employee": "E2"}',
    'Refer to employees as E1… or by name and to teams as T1… or by name; someone you hire (or a team you create) in this step can be referred to by name in later actions of the same step. Actions run in order.',
    'The JSON must be valid: double-quoted keys and strings, no comments, no trailing commas.',
  ].join('\n');
}

/**
 * CEO 这一步的提示词。full：没有可以续接的会话时发；delta：续接时只发新的对话，加上公司现在的样子和这一步要做的事。
 * step：这件事的第几步；last：最后一步（不能再查看资料，要给你回复）
 */
export function ceoPrompts(env: CeoPromptEnv, o: { trigger: CeoTrigger; step: number; last: boolean }, seen: number): PromptPair {
  const c = env.config;
  const intro = [
    `You are **${c.name}**, the CEO of the user's AI company in AgentCollab. The user (a human, the owner) talks only to you. The employees are AI agents; you manage all of them and all project teams: you hire when needed, form teams, move people, hand tasks to teams, follow up, and report back to the user.`,
    `Language: ${ceoLanguage(env)}`,
  ].join('\n');
  const guidance = section("The owner's guidance for running the company (always follow it)", c.guidance ?? '');
  const company = section('Company now', companyText(env));
  const steps = [
    `Step: ${o.step} (at most ${CEO_MAX_STEPS} steps for this)`,
    o.step > 1 ? 'The results of your previous actions (and anything you looked at) are above. Continue: fix what failed if you can, act on what you learned, then reply to the user. Do not redo actions that already succeeded.' : '',
    o.last ? 'This is the last step: do not use "look". Reply to the user now (say what is still open, if anything).' : '',
  ]
    .filter(Boolean)
    .join('\n');
  const job = join(section('Your job as CEO', `${TRIGGER_JOB[o.trigger]}\n${steps}\n\n${RULES}`), format());
  const fresh = env.conv.slice(seen).filter((e) => e.who !== 'ceo');
  return {
    full: join(intro, guidance, company, section('Conversation so far (oldest first)', recentConv(env.conv, 40, 30_000) || '(nothing yet)'), job),
    delta: join(section('New since your last step', recentConv(fresh, 40, 30_000) || '(nothing new)'), guidance, company, job),
    upTo: env.conv.length,
  };
}
