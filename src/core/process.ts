// 子进程管理：跨平台启动、按行读取 stdout、超时、取消（杀掉整棵进程树）。
import spawn from 'cross-spawn';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { desktopCodex } from './windows-agents';

export interface ProcOptions {
  command: string;
  args: string[];
  /** 仅用于调用 cmd.exe /s /c 的整条验证命令；其他进程保留逐参数转义。 */
  windowsVerbatimArguments?: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onLine?: (line: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ProcResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  spawnError?: string;
}

const MAX_CAPTURE = 256_000;

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      child.kill();
    }
    return;
  }
  const pid = child.pid;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* 已退出 */
    }
  }, 3000).unref();
}

export function runProcess(o: ProcOptions): Promise<ProcResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let spawnError: string | undefined;

    const finish = (exitCode: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, signal: sig, stdout, stderr, timedOut, cancelled, spawnError });
    };

    try {
      child = spawn(o.command, o.args, {
        cwd: o.cwd,
        windowsVerbatimArguments: o.windowsVerbatimArguments,
        env: o.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX 下放进独立进程组，取消时可以整组杀掉
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      spawnError = e instanceof Error ? e.message : String(e);
      resolve({ exitCode: null, signal: null, stdout, stderr, timedOut, cancelled, spawnError });
      return;
    }

    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, o.timeoutMs)
      : undefined;

    child.on('error', (err) => {
      spawnError = err.message;
      // 启动失败时 close 不一定触发
      setTimeout(() => finish(null, null), 50);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (stdout.length < MAX_CAPTURE) stdout += line + '\n';
      try {
        o.onLine?.(line);
      } catch {
        /* 解析错误不影响进程 */
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderr += d;
      if (stderr.length > MAX_CAPTURE) stderr = stderr.slice(-MAX_CAPTURE);
      o.onStderr?.(d);
    });
    child.stdin!.on('error', () => {
      /* 进程提前退出时写 stdin 会 EPIPE，忽略 */
    });
    if (o.stdin !== undefined) child.stdin!.end(o.stdin);
    else child.stdin!.end();

    child.on('close', (code, sig) => {
      // 等 readline 把最后一行吐完
      setImmediate(() => finish(code, sig));
    });
  });
}

/** 运行一条命令并捕获输出（用于 git、--version、验证命令等） */
export async function execCapture(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; input?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string; timedOut: boolean }> {
  const r = await runProcess({
    command,
    args,
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? process.env,
    stdin: opts.input,
    timeoutMs: opts.timeoutMs ?? 60_000,
    signal: opts.signal,
  });
  return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr, error: r.spawnError, timedOut: r.timedOut };
}

/** 通过 shell 运行一条用户输入的命令（验证命令） */
export async function execShell(
  commandLine: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
): Promise<{ code: number | null; output: string; timedOut: boolean; cancelled: boolean; error?: string }> {
  const isWin = process.platform === 'win32';
  const command = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', '"' + commandLine + '"'] : ['-c', commandLine];
  const r = await runProcess({
    command,
    args,
    windowsVerbatimArguments: isWin,
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs ?? 10 * 60_000,
    signal: opts.signal,
  });
  const output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim();
  return { code: r.exitCode, output, timedOut: r.timedOut, cancelled: r.cancelled, error: r.spawnError };
}

/** 在 PATH 中查找可执行文件 */
export function which(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!command) return undefined;
  const isWin = process.platform === 'win32';
  const exts = isWin ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.toLowerCase()) : [''];
  // npm 会同时放置无扩展名的 sh 脚本和同名 .cmd。优先选择 Windows 命令，显式扩展名不再追加。
  const candidates = (base: string) => isWin && !exts.some(ext => base.toLowerCase().endsWith(ext))
    ? [...exts.map(ext => base + ext), base] : [base];
  const isFile = (p: string) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return candidates(command).find(isFile) ?? (isWin ? desktopCodex(env, command)[0] : undefined);
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const hit = candidates(join(isWin ? dir.trim().replace(/^"(.*)"$/, '$1') : dir, command)).find(isFile);
    if (hit) return hit;
  }
  return isWin ? desktopCodex(env, command)[0] : undefined;
}
