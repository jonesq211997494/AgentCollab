// 规划师和监工的提示词，以及「任务卡」（每次发给主持和成员的提示词末尾都复述一遍目标、验收标准和计划，防止长任务跑偏）。
// 和协作模式一样用英文写，要求 agent 用你的语言写给人看的内容。
import type { CriterionCheck, PlanStep, TaskComplexity, TaskSpec } from '../../shared/types';
import { join, section } from '../engine/prompts';
import { clip, hhmm } from '../group/prompts';
import { reflectRules, reflectSections, reflectShape, type ReflectInput } from '../memory/prompts';

/** 规划师和监工需要知道的团队情况 */
export interface OversightEnv {
  /** 这个团队怎么称呼，比如 the AI agent work group "官网改版" */
  where: string;
  /** 成员名单（带编号或角色） */
  team: string;
  /** 团队怎么协作 */
  style: string;
  /** 计划里怎么写负责人 */
  ownerHint: string;
  cwd: string;
  language: string;
  /** 项目说明 */
  notes?: string;
  /** 你的要求 */
  task: string;
}

export interface PlanState {
  version: number;
  complexity: TaskComplexity;
  summary: string;
  spec?: TaskSpec;
  steps: PlanStep[];
  /** 规划师挑的、要提醒团队的错误记忆 */
  useLessons?: string[];
}

export interface LogLine {
  ts: number;
  text: string;
}

const MARK: Record<CriterionCheck['status'], string> = { met: '[x]', partial: '[~]', unmet: '[ ]', unknown: '[ ]' };

function bullets(items: string[], max = 8, each = 300): string {
  return items
    .slice(0, max)
    .map((x) => `- ${clip(x, each)}`)
    .join('\n');
}

export function logText(lines: LogLine[]): string {
  return lines.map((l) => `[${hhmm(l.ts)}] ${l.text}`).join('\n');
}

/** 最近的若干条动态（总长不超过 maxChars，留最近的） */
export function tailLog(lines: LogLine[], n = 60, maxChars = 14_000): LogLine[] {
  const out: LogLine[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
    used += lines[i].text.length + 8;
    if (out.length && used > maxChars) break;
    out.unshift(lines[i]);
  }
  return out;
}

function stepLine(s: PlanStep, me?: string, done?: boolean): string {
  const owner = s.ownerName ? ` — ${s.ownerName}${me && s.owner === me ? ' (you)' : ''}` : '';
  const after = s.dependsOn.length ? ` — after ${s.dependsOn.join(', ')}` : '';
  const covers = s.criteria.length ? ` — covers ${s.criteria.join(', ')}` : '';
  return `- ${s.id}${done || s.done ? ' [done]' : ''} ${clip(s.title, 200)}${owner}${after}${covers}`;
}

/**
 * 任务卡：目标、范围外、验收标准（带监工最新的判断）、计划、约束、监工的提醒。
 * 每次发给主持和成员的提示词末尾都带一份（复述计划，长任务里也不会忘了目标）。
 */
export function taskCard(plan: PlanState | undefined, status: Map<string, CriterionCheck>, o: { me?: string; guidance?: string } = {}): string {
  const spec = plan?.spec;
  if (!plan || !spec) return o.guidance ? section("Supervisor's latest guidance", o.guidance) : '';
  const crit = spec.criteria
    .map((c) => {
      const s = status.get(c.id);
      const note = s && s.status !== 'unknown' && s.status !== 'met' && s.note ? ` (${s.status}: ${clip(s.note, 160)})` : '';
      return `- ${MARK[s?.status ?? 'unknown']} ${c.id} ${clip(c.text, 260)}${note}`;
    })
    .join('\n');
  const parts = [
    `Goal: ${clip(spec.goal, 400)}`,
    spec.scopeOut.length ? `Out of scope (do NOT do): ${spec.scopeOut.slice(0, 6).map((x) => clip(x, 160)).join('; ')}` : '',
    crit ? `Acceptance criteria ([x] met, [~] partial — the supervisor's latest view):\n${crit}` : '',
    plan.steps.length ? `Plan (v${plan.version}):\n${plan.steps.map((s) => stepLine(s, o.me)).join('\n')}` : '',
    spec.constraints.length ? `Constraints: ${spec.constraints.slice(0, 6).map((x) => clip(x, 160)).join('; ')}` : '',
    o.guidance ? `Supervisor's latest guidance: ${clip(o.guidance, 800)}` : '',
  ].filter(Boolean);
  return section('Task card (from the planner — keep your work aligned with it)', parts.join('\n'));
}

/** 附在协作模式任务后面的 spec（预设流程的提示词都会带上） */
export function specBrief(plan: PlanState): string {
  const spec = plan.spec;
  if (!spec) return '';
  const crit = spec.criteria.map((c) => `- ${c.id} ${c.text}${c.verify ? ` (verify: ${c.verify})` : ''}`).join('\n');
  return [
    '---',
    '**Spec (written by the planner for this task — follow it):**',
    `Goal: ${spec.goal}`,
    spec.scopeIn.length ? `In scope:\n${bullets(spec.scopeIn)}` : '',
    spec.scopeOut.length ? `Out of scope (do NOT do):\n${bullets(spec.scopeOut)}` : '',
    spec.requirements.length ? `Requirements:\n${bullets(spec.requirements, 12)}` : '',
    crit ? `Acceptance criteria (a supervisor will verify these at the end):\n${crit}` : '',
    spec.constraints.length ? `Constraints:\n${bullets(spec.constraints)}` : '',
    spec.assumptions.length ? `Assumptions:\n${bullets(spec.assumptions)}` : '',
    plan.steps.length ? `Suggested plan:\n${plan.steps.map((s) => stepLine(s)).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 给你看的计划（确认计划时、写进 .agentcollab/spec.md） */
export function planMarkdown(plan: PlanState, status?: Map<string, CriterionCheck>): string {
  const spec = plan.spec;
  const lines: string[] = [];
  if (plan.summary) lines.push(plan.summary, '');
  if (!spec) return lines.join('\n').trim();
  lines.push(`**目标**：${spec.goal}`, '');
  if (spec.scopeIn.length) lines.push('**范围**', bullets(spec.scopeIn, 12, 600), '');
  if (spec.scopeOut.length) lines.push('**不做**', bullets(spec.scopeOut, 12, 600), '');
  if (spec.requirements.length) lines.push('**需求**', bullets(spec.requirements, 20, 600), '');
  if (spec.criteria.length) {
    lines.push('**验收标准**');
    for (const c of spec.criteria) {
      const s = status?.get(c.id);
      const mark = s ? { met: '✅', partial: '🟡', unmet: '❌', unknown: '⬜' }[s.status] + ' ' : '';
      lines.push(`- ${mark}${c.id} ${c.text}${c.verify ? `（验证：${c.verify}）` : ''}`);
    }
    lines.push('');
  }
  if (plan.steps.length) {
    lines.push('**计划**');
    for (const s of plan.steps) {
      const meta = [s.ownerName, s.dependsOn.length ? `等 ${s.dependsOn.join('、')}` : '', s.criteria.length ? `负责 ${s.criteria.join('、')}` : '']
        .filter(Boolean)
        .join('，');
      lines.push(`- ${s.id}${s.done ? '（已完成）' : ''} ${s.title}${meta ? `（${meta}）` : ''}${s.deliverable ? `：${s.deliverable}` : ''}`);
    }
    lines.push('');
  }
  if (spec.constraints.length) lines.push('**约束**', bullets(spec.constraints, 12, 600), '');
  if (spec.assumptions.length) lines.push('**假设**', bullets(spec.assumptions, 12, 600), '');
  if (spec.risks.length) lines.push('**风险**', bullets(spec.risks, 12, 600), '');
  if (spec.questions.length) lines.push('**问题**', bullets(spec.questions.map((q) => `${q.blocking ? '（要先回答）' : ''}${q.text}`), 8, 600), '');
  return lines.join('\n').trim();
}

// ---------------- 规划师 ----------------

const PLAN_FORMAT = {
  complexity: 'standard',
  summary: 'one or two sentences: the approach',
  spec: {
    goal: 'the goal in one sentence',
    in_scope: ['...'],
    out_of_scope: ['...'],
    requirements: ['...'],
    acceptance: [{ id: 'A1', text: 'what must be true when done', verify: 'how to check it' }],
    constraints: ['...'],
    assumptions: ['...'],
    risks: ['...'],
  },
  questions: [{ question: '...', blocking: false }],
  steps: [{ id: 'S1', title: 'what to do', owner: 'M2', depends_on: [], deliverable: '...', covers: ['A1'] }],
};

function planFormat(ownerHint: string, withLessons: boolean): string {
  const shape = withLessons ? { ...PLAN_FORMAT, use_lessons: ['L1'] } : PLAN_FORMAT;
  return [
    '## Response format',
    'First write a few sentences of reasoning. Then END your reply with exactly ONE fenced JSON block in this shape:',
    '',
    '```json',
    JSON.stringify(shape, null, 2),
    '```',
    `"complexity" is one of "trivial", "simple", "standard", "complex". "owner" is ${ownerHint}. Use [] for empty lists.`,
    withLessons ? '"use_lessons" lists the ids of the past-mistake lessons that matter for this request ([] if none).' : '',
    `For a trivial request reply with only: {"complexity": "trivial", "summary": "..."${withLessons ? ', "use_lessons": []' : ''}}`,
    'The JSON must be valid: double-quoted keys and strings, no comments, no trailing commas.',
  ]
    .filter(Boolean)
    .join('\n');
}

function plannerIntro(env: OversightEnv, withBlueprint: boolean): string {
  return [
    `You are the **planner (规划师)** of ${env.where} in AgentCollab. Before the team starts on a request, you turn it into a clear spec and a coordination plan${withBlueprint ? ', and you maintain the project blueprint' : ''}. You do NOT do the work yourself and you must NOT create, modify or delete any file (read-only). You may read files and run read-only commands to understand the project — keep it quick and focused.`,
    '',
    `Project folder: ${env.cwd}`,
    `Language: ${env.language}`,
  ].join('\n');
}

function plannerJob(env: OversightEnv, withBlueprint: boolean, withLessons: boolean): string {
  return [
    'Plan the user\'s request above. Scale the effort to the request: do not invent work the user did not ask for, and keep simple things simple.',
    '1. Complexity: "trivial" (just a question or chat that needs no plan), "simple" (one member, one or two steps), "standard" (a few steps or members), "complex" (many steps, several members, risky or wide changes).',
    '2. Spec: the goal in one sentence; what is in scope and explicitly out of scope; requirements; acceptance criteria — each concrete and verifiable, with how to verify it (a command to run, a file to inspect, a behaviour to try); constraints (what must not break, conventions to follow); the assumptions you made instead of asking; risks.',
    '3. Questions: ask only when the request is ambiguous in a way that changes the result. Mark "blocking": true only if work cannot sensibly start without the answer; otherwise make an assumption and list it.',
    `4. Plan: ordered steps, each with an owner (${env.ownerHint}), its dependencies (step ids), the deliverable, and which acceptance criteria it covers. Steps that do not depend on each other can run in parallel — but two parallel steps must never edit the same files. Use as few steps as the task allows (simple: 1-2).`,
    withBlueprint
      ? '5. Blueprint: the project-level picture that persists across requests — vision and goals, architecture and main modules, tech stack and conventions, milestones with status (done / in progress / planned), key decisions. If there is no blueprint yet, or this request changes it, write the complete updated blueprint in Markdown between <blueprint> and </blueprint> tags BEFORE the JSON block (at most ~80 lines; describe the project and where it is going, not this request\'s step list). If nothing changes, leave it out.'
      : '',
    withLessons
      ? `${withBlueprint ? '6' : '5'}. Past mistakes: read the lessons above. For each one that is relevant here, make the plan prevent it (a constraint, an acceptance criterion, or a step that checks it) and put its id in "use_lessons" — the team will be reminded of exactly those.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 规划师第一次做计划 */
export function plannerPrompts(
  env: OversightEnv,
  o: { blueprint?: string; history?: string; withBlueprint: boolean; lessons?: string },
): { full: string; delta: string } {
  const withLessons = Boolean(o.lessons);
  const body = join(
    section('Team (who will do the work)', `${env.team}\n\nHow the team works: ${env.style}`),
    o.withBlueprint ? section('Project blueprint (current)', o.blueprint?.trim() || '(none yet — write the first version)') : '',
    section('Notes pinned by the user', env.notes ?? ''),
    section('Recent conversation (for context)', o.history ?? ''),
    section('Lessons from past mistakes (candidates)', o.lessons ?? ''),
    section("The user's request", env.task),
    section('Your job', plannerJob(env, o.withBlueprint, withLessons)),
    planFormat(env.ownerHint, withLessons),
  );
  return { full: join(plannerIntro(env, o.withBlueprint), body), delta: body };
}

export type ReviseReason = 'review' | 'user' | 'answers' | 'replan';

const REVISE_WHY: Record<ReviseReason, string> = {
  review: 'The supervisor reviewed your plan and asks for changes:',
  user: 'The user reviewed your plan and asks for changes:',
  answers: 'You asked the user some questions. Their answer:',
  replan:
    'The supervisor reports that the work is stalled or drifting away from the goal. Make a new plan for the REMAINING work that gets the team unstuck — a different approach if the current one is not working. Findings:',
};

/** 规划师修改计划（接着它自己的会话） */
export function plannerRevisePrompt(reason: ReviseReason, feedback: string, progress?: string): string {
  return join(
    section('Revise the plan', `${REVISE_WHY[reason]}\n\n${feedback.trim() || '(no details)'}`),
    progress ? section('Progress so far', progress) : '',
    section(
      'Your job',
      [
        'Reply with the complete revised plan in the same JSON format as before (complexity, summary, spec, questions, steps — and use_lessons if you were given past-mistake lessons).',
        'Keep the ids of acceptance criteria and steps that stay the same; mark finished steps with "done": true.',
        reason === 'answers' || reason === 'replan' ? 'Do not ask further blocking questions — make assumptions instead.' : '',
        'If the project blueprint changes, include the updated blueprint between <blueprint> and </blueprint> tags before the JSON; otherwise leave it out.',
      ]
        .filter(Boolean)
        .join('\n'),
    ),
  );
}

// ---------------- 监工 ----------------

function supervisorIntro(env: OversightEnv): string {
  return [
    `You are the **supervisor (监工)** of ${env.where} in AgentCollab. You keep the team on the user's goal: you watch the work against the planner's spec and plan, catch drift, loops and stalls early, and verify the result against the acceptance criteria before the task is closed. You do NOT do the work yourself and you must NOT create, modify or delete any file (read-only). You may read files and run read-only commands (for example git diff, or tests that do not write files) to check claims. Be strict but fair, and concise.`,
    '',
    'Team:',
    env.team,
    '',
    `How the team works: ${env.style}`,
    `Project folder: ${env.cwd}`,
    `Language: ${env.language}`,
  ].join('\n');
}

export interface SupervisorInput {
  /** 规划师的计划（任务卡），或者「没有 spec」的说明 */
  card: string;
  /** 自上次以来的动态 */
  since: LogLine[];
  /** 这个任务从头到现在的动态（没有会话时发） */
  all: LogLine[];
  /** 现在谁在做什么 */
  now?: string;
  /** 计划变了（监工没看过这一版） */
  planChanged: boolean;
  /** 这次提醒过团队的错误记忆（监工要盯着别再犯） */
  lessons?: string;
  /** 监工在这个任务里还没看过这些错误记忆（续接的会话也要发一次） */
  lessonsNew?: boolean;
}

function supervisorPair(env: OversightEnv, inp: SupervisorInput, job: string, format: string, extra = ''): { full: string; delta: string } {
  const noSpec = !inp.card;
  const card = inp.card || '(The planner wrote no spec for this task — judge against the user\'s request itself.)';
  const tail = [extra, section('Right now', inp.now ?? ''), section('Your job', job), format];
  const lessons = section('Known mistakes to watch for (from earlier tasks)', inp.lessons ?? '');
  return {
    full: join(
      supervisorIntro(env),
      section('Notes pinned by the user', env.notes ?? ''),
      section("The user's request", env.task),
      section('Spec and plan', card),
      lessons,
      section('What the team has done so far (oldest first)', logText(inp.all) || '(nothing yet)'),
      ...tail,
    ),
    delta: join(
      inp.planChanged ? section('Team', `${env.team}\n\nHow the team works: ${env.style}`) : '',
      inp.planChanged || noSpec ? section("The user's request", env.task) : '',
      section(inp.planChanged ? 'Spec and plan (updated)' : 'Spec and plan (unchanged — for reference)', card),
      inp.lessonsNew ? lessons : '',
      section('New since your last look', logText(inp.since) || '(nothing new)'),
      ...tail,
    ),
  };
}

function jsonShape(example: unknown, notes: string): string {
  return [
    '## Response format',
    'First write a few sentences of reasoning. Then END your reply with exactly ONE fenced JSON block in this shape:',
    '',
    '```json',
    JSON.stringify(example, null, 2),
    '```',
    notes,
    'The JSON must be valid: double-quoted keys and strings, no comments, no trailing commas.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 开工前审查计划 */
export function supervisorReviewPrompts(env: OversightEnv, inp: SupervisorInput): { full: string; delta: string } {
  const job = [
    'Review the plan before work starts. Check: does the spec cover everything the user asked for — nothing missing, nothing extra? Are the acceptance criteria concrete and verifiable? Does each step have a suitable owner (read-only members cannot change files)? Are the dependencies right, and do parallel steps avoid editing the same files? Is the plan as small as the request allows?',
    'Approve unless there is a real problem; do not nitpick.',
  ].join('\n');
  return supervisorPair(env, inp, job, jsonShape({ plan_ok: true, issues: ['...'], suggestions: 'what to change, if anything' }, ''));
}

/** 检查进展（两步之间，或者某一步做得太久时看一眼） */
export function supervisorCheckPrompts(env: OversightEnv, inp: SupervisorInput, o: { n: number; trigger: string }): { full: string; delta: string } {
  const job = [
    `Checkpoint ${o.n} — ${o.trigger}`,
    'Compare what the team has done with the spec and the plan, and answer:',
    '- Are all acceptance criteria already met? Then the verdict is "done" (the team should wrap up — no extra work).',
    '- Is real progress being made toward the criteria? Estimate overall progress 0-100.',
    '- Is the team looping — repeating the same actions or messages without progress? Verdict "stalled".',
    '- Is anyone drifting — working outside the scope, on a different goal, ignoring the constraints or the plan? Verdict "drifting".',
    '- Is the team blocked by something only the user or the outside world can resolve? Verdict "blocked", and put the question for the user in "ask_user".',
    'Give ONE concrete piece of guidance for the next step. When things are fine use "on_track" and keep it short.',
  ].join('\n');
  return supervisorPair(
    env,
    inp,
    job,
    jsonShape(
      {
        verdict: 'on_track',
        progress: 40,
        criteria: [{ id: 'A1', status: 'met', note: 'evidence' }],
        issues: ['...'],
        guidance: 'the most useful next step',
        ask_user: '',
      },
      '"verdict" is one of "on_track", "drifting", "stalled", "blocked", "done". Criterion "status" is one of "met", "partial", "unmet", "unknown".',
    ),
  );
}

/** 验收 */
export function supervisorAcceptPrompts(
  env: OversightEnv,
  inp: SupervisorInput,
  o: { round: number; claim: string; check?: { command: string; ok: boolean; exitCode: number | null; output: string }; worktreeHint?: boolean },
): { full: string; delta: string } {
  const check = o.check
    ? `The orchestrator ran \`${o.check.command}\`: ${o.check.ok ? 'PASSED' : `FAILED (exit code ${o.check.exitCode ?? '?'})`}\n\`\`\`\n${o.check.output.slice(-5000)}\n\`\`\``
    : '';
  const job = [
    `Acceptance check, round ${o.round}. The team says the work is done. Verify every acceptance criterion yourself: read the relevant files, look at the diff, run read-only checks if you can. Do not accept claims without evidence.`,
    'A criterion is "met" only with evidence, "partial" if part of it is missing, "unmet" if it is not done or broken. Ignore style issues the spec does not ask for.',
    '"passed" is true only if every criterion is met (or the remaining gaps are trivial and you say why). For every gap, say exactly what is missing or wrong so a member can fix it without guessing.',
    o.worktreeHint ? 'Note: in this collaboration mode the changes may live on separate git branches or worktrees (see the results above) — check there if the working directory does not show them.' : '',
  ]
    .filter(Boolean)
    .join('\n');
  return supervisorPair(
    env,
    inp,
    job,
    jsonShape(
      {
        passed: false,
        summary: 'one or two sentences',
        criteria: [{ id: 'A1', status: 'met', note: 'evidence, or what is missing' }],
        issues: [{ severity: 'high', description: 'what is wrong or missing', file: 'path (optional)' }],
      },
      'Criterion "status" is one of "met", "partial", "unmet", "unknown". "severity" is one of "high", "medium", "low".',
    ),
    join(section("The team's closing summary", o.claim), check ? section('Verification command', check) : ''),
  );
}

/** 任务结束、出过错：监工总结教训，记进错误记忆（所有项目共用）。没配监工时由记录员总结（memory/prompts.ts） */
export function supervisorReflectPrompts(env: OversightEnv, inp: SupervisorInput, o: ReflectInput): { full: string; delta: string } {
  const shape = reflectShape();
  return supervisorPair({ ...env }, { ...inp, lessons: '', lessonsNew: false }, reflectRules(env.language), jsonShape(shape.example, shape.notes), reflectSections(o));
}
