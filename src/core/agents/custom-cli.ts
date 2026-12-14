// 通用命令行模板：不支持 ACP 的工具也能接进来。
// 每次调用跑一条命令：提示词从标准输入或参数交给它，标准输出就是回复（或者从输出的 JSON 里按路径取回复）。
// 这类工具做什么完全由它自己决定，AgentCollab 只能按你填的参数切换权限和模型；也不能续接会话，每次都发完整上下文。
import type { AgentStatus, CustomAgentDef, PermissionLevel } from '../../shared/types';
import { PERMISSION_LABELS } from '../../shared/agents';
import { runProcess, which } from '../process';
import { missingRuntime } from '../windows-agents';
import { splitArgs, tailLines, truncate } from '../util';
import type { AgentDriver, AgentRunOptions, AgentRunResult } from './types';

/** 单个命令行参数的长度上限（Linux 是 128KB，Windows 整条命令行 32K 字符），留点余量 */
const MAX_ARG = process.platform === 'win32' ? 30_000 : 120_000;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

const fill = (a: string, vars: Record<string, string>) => a.replace(/\{(prompt|model)\}/g, (m, k: string) => vars[k] ?? m);

/** 拼出这次调用的参数：模板参数 → 权限参数 → 模型参数 → 额外参数 →（作为参数传时）提示词 */
export function buildTemplateArgs(
  def: CustomAgentDef,
  o: { prompt: string; permission: PermissionLevel; model?: string },
  extra: string[] = [],
): { args: string[]; stdin?: string } {
  const viaArg = def.promptVia === 'arg';
  const vars = { prompt: viaArg ? o.prompt : '', model: o.model ?? '' };
  const hasPlaceholder = def.args.some((a) => a.includes('{prompt}'));
  const args = def.args.map((a) => fill(a, vars));
  args.push(...(def.permArgs?.[o.permission] ?? []).map((a) => fill(a, vars)));
  if (o.model && def.modelArgs?.length) args.push(...def.modelArgs.map((a) => fill(a, vars)));
  args.push(...extra);
  if (viaArg && !hasPlaceholder) args.push(o.prompt);
  return { args, stdin: viaArg ? undefined : o.prompt };
}

/** 按「a.b.0.c」这样的路径从 JSON 里取值 */
export function pickPath(v: unknown, path: string): unknown {
  let cur = v;
  for (const key of path.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(key);
      cur = Number.isInteger(i) ? cur.at(i) : undefined;
    } else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}

/** 从 JSON 输出里取回复：整体是一个 JSON，或者 JSONL（取最后一个能取到值的对象） */
export function extractReply(stdout: string, resultPath?: string): { text: string; parsed: boolean } {
  const path = resultPath?.trim();
  const take = (v: unknown): string | undefined => {
    const r = path ? pickPath(v, path) : v;
    if (r === undefined || r === null) return undefined;
    return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
  };
  const whole = stdout.trim();
  try {
    const t = take(JSON.parse(whole));
    if (t !== undefined) return { text: t, parsed: true };
  } catch {
    /* 不是单个 JSON，按 JSONL 试 */
  }
  const lines = whole.split(/\r?\n/).reverse();
  for (const line of lines) {
    const l = line.trim();
    if (!l.startsWith('{') && !l.startsWith('[')) continue;
    try {
      const t = take(JSON.parse(l));
      if (t !== undefined) return { text: t, parsed: true };
    } catch {
      /* 跳过 */
    }
  }
  return { text: whole, parsed: false };
}

export async function runTemplate(def: CustomAgentDef, o: AgentRunOptions): Promise<AgentRunResult> {
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', FORCE_COLOR: '0', ...o.env, ...(def.env ?? {}) };
  const command = o.settings.path?.trim() || def.command;
  const resolved = which(command, env);
  if (!resolved) return { ok: false, text: '', error: `找不到命令 ${command}。请在「设置 → Agent 管理」检查 ${def.name} 的启动命令。` };

  const { args, stdin } = buildTemplateArgs(def, o, splitArgs(o.settings.extraArgs));
  if (stdin === undefined && Buffer.byteLength(o.prompt) > MAX_ARG) {
    return {
      ok: false,
      text: '',
      error: `提示词太长（${Math.round(Buffer.byteLength(o.prompt) / 1024)} KB），超过了命令行参数的长度上限。请在「设置 → Agent 管理」把 ${def.name} 改成「通过标准输入传提示词」。`,
    };
  }
  if (o.permission !== 'full' && !def.permArgs?.[o.permission]?.length) {
    o.onEvent({
      type: 'log',
      level: 'warn',
      text: `${def.name} 没有配置「${PERMISSION_LABELS[o.permission]}」对应的参数，AgentCollab 没法限制它的操作，它能做什么取决于它自己的默认设置`,
    });
  }

  const json = def.output === 'json';
  const proc = await runProcess({
    command: resolved,
    args,
    cwd: o.cwd,
    env,
    stdin: stdin ?? '',
    signal: o.signal,
    timeoutMs: o.timeoutMs,
    // 纯文本输出边跑边显示；JSON 输出等结束后再解析
    onLine: json ? undefined : (line) => o.onEvent({ type: 'text', text: `${stripAnsi(line)}\n`, delta: true }),
  });
  if (proc.spawnError) return { ok: false, text: '', error: `无法启动 ${command}：${proc.spawnError}` };

  const stdout = stripAnsi(proc.stdout);
  let text = stdout.trim();
  if (json) {
    const r = extractReply(stdout, def.resultPath);
    if (!r.parsed && text) o.onEvent({ type: 'log', level: 'warn', text: `输出里没找到${def.resultPath ? `「${def.resultPath}」` : ' JSON'}，按原文处理` });
    text = r.text.trim();
    if (text) o.onEvent({ type: 'text', text });
  }
  const fullText = text;
  if (proc.cancelled) return { ok: false, text, fullText, cancelled: true, error: '已取消' };
  if (proc.timedOut) return { ok: false, text, fullText, error: `执行超时（超过 ${Math.round(o.timeoutMs / 60_000)} 分钟）` };
  if (proc.exitCode !== 0) {
    const why = tailLines(stripAnsi(proc.stderr), 6) || truncate(text, 600);
    const how = proc.signal ? `被信号 ${proc.signal} 结束` : `退出码 ${proc.exitCode}`;
    return { ok: false, text, fullText, error: `${def.name} 运行失败（${how}）${why ? `：\n${why}` : ''}` };
  }
  if (!text) return { ok: false, text, fullText, error: `${def.name} 没有输出任何内容${proc.stderr.trim() ? `：\n${tailLines(stripAnsi(proc.stderr), 4)}` : ''}` };
  return { ok: true, text, fullText };
}

/** 只看命令找不找得到，不运行它：任意命令行工具不一定认识 --version，乱跑可能真的去调用模型 */
export async function detectTemplate(def: CustomAgentDef, baseEnv: NodeJS.ProcessEnv, settingsPath?: string): Promise<AgentStatus> {
  const env = { ...baseEnv, ...(def.env ?? {}) };
  const command = settingsPath?.trim() || def.command;
  const resolved = which(command, env);
  if (!resolved) return { id: def.id, installed: false, detail: `找不到命令 ${command}` };
  const issue = process.platform === 'win32' && missingRuntime(resolved, env);
  if (issue) return { id: def.id, installed: false, path: resolved, broken: true, missingRuntime: true, detail: issue };
  return { id: def.id, installed: true, path: resolved, loggedIn: null };
}

export function createTemplateDriver(def: CustomAgentDef): AgentDriver {
  return {
    id: def.id,
    run: (o) => runTemplate(def, o),
    detect: (env, settings) => detectTemplate(def, env, settings.path),
  };
}
