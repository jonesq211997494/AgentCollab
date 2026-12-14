// 通用 CLI 驱动：启动子进程、把 stdout 的 JSONL 交给各家解析器、处理超时/取消。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ACCOUNT_DIR_VAR, NATIVE_API_FIELDS } from '../../shared/agents';
import type { AgentStatus } from '../../shared/types';
import { execCapture, runProcess, which } from '../process';
import { missingRuntime } from '../windows-agents';
import { splitArgs, tailLines } from '../util';
import { detectUsageLimit } from './limits';
import type { AgentDriver, AgentRunOptions, AgentRunResult, CliSpec } from './types';

// 评审只继承运行 CLI 所需的系统环境和本账号的登录配置，不继承插件、模型、钩子等任意环境开关。
function reviewEnv(id: 'claude' | 'codex', env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
    ACCOUNT_DIR_VAR[id], ...NATIVE_API_FIELDS[id].map((f) => f.name),
    ...(id === 'claude' ? ['CLAUDE_CODE_OAUTH_TOKEN'] : ['OPENAI_API_KEY']),
  ]);
  return Object.fromEntries(Object.entries(env).filter(([k]) => keys.has(k.toUpperCase())));
}

export function createCliDriver(spec: CliSpec): AgentDriver {
  // 即使工具被禁用，CLI 启动时仍可能扫描工作区配置和指令。评审只在临时空目录接收材料。
  async function runReview(o: AgentRunOptions): Promise<AgentRunResult> {
    if (spec.id !== 'claude' && spec.id !== 'codex') return { ok: false, text: '', error: '此 CLI 不支持独立评审。' };
    if (o.model && !/^[a-zA-Z0-9][a-zA-Z0-9_.:/\[\]-]*$/.test(o.model)) {
      return { ok: false, text: '', error: '独立评审模型名称无效。' };
    }
    const env = reviewEnv(spec.id, o.env);
    const cwd = await mkdtemp(join(tmpdir(), 'agentcollab-review-'));
    const stop = new AbortController();
    try {
      const result = await run({
        ...o, cwd, env, permission: 'read', settings: {}, resumeSessionId: undefined, allowCommands: undefined, guard: undefined,
        signal: AbortSignal.any([o.signal, stop.signal]),
        onEvent(event) {
          // CLI 版本或本机策略未遵守限制时，不采信结果，也不把内部中止当作用户取消。
          if (event.type === 'tool') stop.abort();
          if (!stop.signal.aborted && event.type !== 'session') o.onEvent(event);
        },
      });
      if (stop.signal.aborted && !o.signal.aborted) return { ok: false, text: '', error: '独立评审不允许调用工具。' };
      return { ...result, sessionId: undefined };
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async function run(o: AgentRunOptions): Promise<AgentRunResult> {
    const command = o.settings.path?.trim() || spec.defaultCommand;
    const resolved = which(command, o.env) ?? command;
    if (o.independentReview && !isAbsolute(resolved)) {
      return { ok: false, text: '', error: `独立评审无法在 PATH 中定位 ${command}。` };
    }
    const args = spec.buildArgs(o, splitArgs(o.settings.extraArgs));
    const parser = spec.createParser(o.onEvent);
    const proc = await runProcess({
      command: resolved,
      args,
      cwd: o.cwd,
      env: o.env,
      stdin: o.prompt,
      signal: o.signal,
      timeoutMs: o.timeoutMs,
      onLine: (line) => {
        const t = line.trim();
        if (!t) return;
        if (t[0] === '{') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(t);
          } catch {
            parsed = undefined;
          }
          if (parsed && typeof parsed === 'object') {
            parser.line(parsed as Record<string, unknown>);
            return;
          }
        }
        parser.text(t);
      },
    });
    if (proc.spawnError) {
      return { ok: false, text: '', error: `无法启动 ${command}：${proc.spawnError}。请在「设置 → Agent 管理」检查安装与路径。` };
    }
    const r = parser.finish(proc);
    if (proc.cancelled) return { ...r, ok: false, cancelled: true, error: '已取消' };
    if (proc.timedOut) return { ...r, ok: false, error: `执行超时（超过 ${Math.round(o.timeoutMs / 60_000)} 分钟）` };
    if (!r.ok && !r.limit) {
      // 额度用完了：换个账号（或者等额度恢复）就能接着做
      const limit = detectUsageLimit(spec.id, [r.error, r.text, tailLines(proc.stderr, 12)]);
      if (limit) return { ...r, limit };
    }
    return r;
  }

  return {
    id: spec.id,
    run: (o) => o.independentReview ? runReview(o) : run(o),

    async detect(env, settings): Promise<AgentStatus> {
      const command = settings.path?.trim() || spec.defaultCommand;
      const resolved = which(command, env);
      if (!resolved) return { id: spec.id, installed: false, detail: settings.path ? `找不到指定的程序 ${command}` : `在 PATH 中找不到命令 ${command}` };
      const v = await execCapture(resolved, ['--version'], { env, timeoutMs: 20_000 });
      const lines = `${v.stdout}\n${v.stderr}`
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !/^warning/i.test(s));
      if (v.code !== 0) {
        const issue = process.platform === 'win32' && missingRuntime(resolved, env);
        return {
          id: spec.id,
          installed: false,
          broken: true,
          missingRuntime: Boolean(issue),
          path: resolved,
          detail: issue || `${command} --version 运行失败：${tailLines(v.stderr || v.stdout || v.error || '', 3)}`,
        };
      }
      const version = lines.find((l) => /\d+\.\d+/.test(l)) ?? lines[0];
      let loggedIn: boolean | null = null;
      try {
        loggedIn = spec.loginCheck ? await spec.loginCheck(resolved, env) : null;
      } catch {
        loggedIn = null;
      }
      return { id: spec.id, installed: true, path: resolved, version, loggedIn };
    },
  };
}

/** 从 stderr 中挑出最有用的错误信息 */
export function stderrSummary(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !/^warning: proceeding/i.test(s));
  return lines.slice(-6).join('\n');
}
