import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_BUDGET_POLICY, DEFAULT_GUARDRAIL_POLICY } from '../../shared/workbench';
import type { BudgetPolicy, BudgetStatus, GuardrailPolicy, GuardrailCheckInput, GuardrailCheckResult, WorkbenchGroupMeta } from '../../shared/workbench';
import { matchGlob } from '../rules';
import type { GroupEvent } from '../../shared/types';

const nonnegative = (n: unknown, fallback = 0) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : fallback;
const bool = (value: unknown, fallback: boolean) => typeof value === 'boolean' ? value : fallback;
const strings = (value: unknown, fallback: string[]) => Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && !!s.trim()) : [...fallback];

export function normalizeBudgetPolicy(input?: Partial<BudgetPolicy> | null): BudgetPolicy {
  const d = DEFAULT_BUDGET_POLICY;
  return { enabled: bool(input?.enabled, d.enabled), pauseOnExceed: bool(input?.pauseOnExceed, d.pauseOnExceed),
    maxCostUsd: nonnegative(input?.maxCostUsd, d.maxCostUsd), maxTokens: Math.floor(nonnegative(input?.maxTokens, d.maxTokens)),
    warnRatio: Math.min(1, nonnegative(input?.warnRatio, d.warnRatio)) };
}
export function evaluateBudget(policy: BudgetPolicy, usage: { costUsd: number; tokens: number }): BudgetStatus {
  const { costUsd, tokens } = usage;
  const costRatio = policy.maxCostUsd && policy.maxCostUsd > 0 ? costUsd / policy.maxCostUsd : 0;
  const tokenRatio = policy.maxTokens && policy.maxTokens > 0 ? tokens / policy.maxTokens : 0;
  const ratio = Math.max(costRatio, tokenRatio);
  const by: 'cost' | 'tokens' = costRatio >= tokenRatio ? 'cost' : 'tokens';
  const dollars = (n: number) => '$' + n.toFixed(2);
  const count = (n: number) => `${Math.round(n).toLocaleString('en-US')} tokens`;
  const used = by === 'cost' ? dollars(costUsd) : count(tokens);
  const cap = by === 'cost' ? dollars(policy.maxCostUsd ?? 0) : count(policy.maxTokens ?? 0);
  const dimension = by === 'cost' ? '费用' : 'Token 用量';
  const base = { costUsd, tokens, costRatio, tokenRatio, by };
  if (policy.enabled && ratio >= 1) return { ...base, state: 'exceeded', message: `${dimension}到了预算上限（已用 ${used}，上限 ${cap}）。` };
  if (policy.enabled && ratio >= policy.warnRatio) return { ...base, state: 'warn', message: `${dimension}已用到预算的 ${Math.round(ratio * 100)}%（${used} / ${cap}）。` };
  return { ...base, state: 'ok' };
}
/** 项目组一共用了多少（做完的步骤按结束时的用量，没做完的按已经报上来的） */
export function groupUsage(events: readonly { type: string }[]): { costUsd: number; tokens: number } {
  const ended = new Set<string>();
  let costUsd = 0;
  let tokens = 0;
  for (const ev of events as GroupEvent[]) {
    if (ev.type === 'turn.end' && ev.usage) {
      ended.add(ev.turnId);
      costUsd += ev.usage.costUsd ?? 0;
      tokens += (ev.usage.inputTokens ?? 0) + (ev.usage.outputTokens ?? 0);
    }
  }
  for (const ev of events as GroupEvent[]) {
    if (ev.type === 'turn.event' && ev.event.type === 'usage' && !ended.has(ev.turnId)) {
      costUsd += ev.event.usage.costUsd ?? 0;
      tokens += (ev.event.usage.inputTokens ?? 0) + (ev.event.usage.outputTokens ?? 0);
    }
  }
  return { costUsd, tokens };
}

export function normalizeGuardrailPolicy(input?: Partial<GuardrailPolicy> | null): GuardrailPolicy {
  const d = DEFAULT_GUARDRAIL_POLICY;
  return { enabled: bool(input?.enabled, true), mode: input?.mode && ['standard', 'docs_only', 'code_and_test', 'strict_confirm'].includes(input.mode) ? input.mode : d.mode,
    allowGlobs: strings(input?.allowGlobs, d.allowGlobs), denyGlobs: strings(input?.denyGlobs, d.denyGlobs),
    allowedCommands: strings(input?.allowedCommands, d.allowedCommands), requireConfirmCommands: strings(input?.requireConfirmCommands, d.requireConfirmCommands),
    blockDelete: bool(input?.blockDelete, d.blockDelete), blockGitPush: bool(input?.blockGitPush, d.blockGitPush), blockOutsideCwd: bool(input?.blockOutsideCwd, d.blockOutsideCwd) };
}
const docs = new Set(['.md', '.markdown', '.tex', '.bib', '.txt', '.rst', '.org', '.csv', '.json']);
const allow = (): GuardrailCheckResult => ({ allowed: true, requireConfirm: false });
const deny = (rule: string, reason: string, requireConfirm = false): GuardrailCheckResult => ({ allowed: false, requireConfirm, rule, reason });

/** 命令里有没有这个词组，按整词算：「rm」命中「rm -rf x」「git rm a」，不命中「npm run format」 */
function hasCommandPhrase(command: string, phrase: string): boolean {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  const body = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  return new RegExp(`(^|[\\s;&|()\`$<>'"])${body}(?=$|[\\s;&|()\`<>'"])`).test(command);
}

export function checkGuardrail(policy: GuardrailPolicy, input: GuardrailCheckInput): GuardrailCheckResult {
  const { action, cwd, targetPath } = input;
  const editing = action === 'write' || action === 'delete';
  if (targetPath) {
    const rel = path.relative(cwd, path.resolve(cwd, targetPath));
    if (policy.blockOutsideCwd && (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) return deny('outside_cwd', '目标不在当前工作区。');
    const normalized = process.platform === 'win32' ? rel.toLowerCase() : rel;
    const matches = (pattern: string) => {
      const glob = process.platform === 'win32' ? pattern.toLowerCase() : pattern;
      return matchGlob(glob, normalized) || (!/[\\/]/.test(glob) && matchGlob(glob, path.basename(normalized)));
    };
    if (policy.denyGlobs.some(matches)) return deny('deny_glob', '目标文件命中禁止访问规则。');
    if (policy.allowGlobs.length && !policy.allowGlobs.some(matches)) return deny('allow_glob', '目标文件不在允许范围内。');
  } else if (action !== 'shell') return deny('missing_target', '未提供目标文件。');
  if (policy.mode === 'docs_only' && editing && !docs.has(path.extname(targetPath ?? '').toLowerCase())) return deny('docs_only', '此模式只允许修改文档。');
  if (action === 'delete' && policy.blockDelete) return deny('block_delete', '删除文件前需要确认。', true);
  const command = (input.command ?? '').trim();
  if (action === 'shell' && policy.blockGitPush && /\bgit\s+push\b/i.test(command)) return deny('block_git_push', '策略禁止推送 Git 提交。');
  if (policy.mode === 'strict_confirm' && (editing || action === 'shell')) return deny('strict_confirm', '严格模式：执行前需要确认。', true);
  if (action !== 'shell') return allow();
  const lower = command.toLowerCase();
  if (policy.requireConfirmCommands.some(s => hasCommandPhrase(lower, s.toLowerCase()))) return deny('confirm_command', '此命令需要确认。', true);
  // A prefix only authorizes one simple command, never a pipeline, redirection or shell substitution.
  const simple = /^[\p{L}\p{N} _./:=@,+-]+$/u.test(command);
  if (simple && policy.allowedCommands.some(s => command === s.trim() || command.startsWith(s.trim() + ' '))) return allow();
  if (policy.mode === 'code_and_test' || policy.mode === 'docs_only') return deny('unknown_command', '此命令不在免确认列表中。', true);
  return allow();
}

type MetaPatch = Omit<WorkbenchGroupMeta, 'budget' | 'guardrail'> & { budget?: Partial<BudgetPolicy>; guardrail?: Partial<GuardrailPolicy> };
export class WorkbenchPolicyStore {
  private readonly file: string;
  constructor(private readonly dataDir: string) { this.file = path.join(dataDir, 'workbench-meta.json'); }
  list(): Record<string, WorkbenchGroupMeta> {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('无效的工作台配置。');
      return Object.assign(Object.create(null), data);
    } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null); throw e; }
  }
  get(groupId: string): WorkbenchGroupMeta { return this.list()[groupId] ?? {}; }
  set(groupId: string, patch: MetaPatch): WorkbenchGroupMeta {
    const all = this.list(), before = all[groupId] ?? {};
    const next: WorkbenchGroupMeta = { ...before, ...patch,
      budget: patch.budget ? normalizeBudgetPolicy({ ...before.budget, ...patch.budget }) : before.budget,
      guardrail: patch.guardrail ? normalizeGuardrailPolicy({ ...before.guardrail, ...patch.guardrail }) : before.guardrail };
    all[groupId] = next;
    this.save(all);
    return next;
  }
  delete(groupId: string): void { const all = this.list(); if (Object.hasOwn(all, groupId)) { delete all[groupId]; this.save(all); } }
  private save(all: Record<string, WorkbenchGroupMeta>): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(all, null, 2), { flag: 'wx', mode: 0o600 });
    try { renameSync(tmp, this.file); } finally { rmSync(tmp, { force: true }); }
  }
}
