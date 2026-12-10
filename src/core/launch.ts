// 用外部程序打开项目文件夹：文件管理器、VS Code、Cursor、系统终端。
// 每种程序按系统列出几种启动方式，没装的跳过试下一个；启动失败不会变成主进程里没人接的错误
import crossSpawn from 'cross-spawn';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { errorMessage } from './util';

export type ExternalApp = 'explorer' | 'vscode' | 'cursor' | 'terminal';
export const EXTERNAL_APPS: ExternalApp[] = ['explorer', 'vscode', 'cursor', 'terminal'];

export interface LaunchCandidate {
  cmd: string;
  args: string[];
  /** 要显示窗口（终端）；别的程序启动时藏起中间的命令行窗口（Windows） */
  visible?: boolean;
  /** 退出码不说明问题（Windows 的 explorer.exe 成功了也返回 1） */
  ignoreExit?: boolean;
}

/** 每种程序在各个系统上依次试的命令 */
export function launchCandidates(app: ExternalApp, dir: string, platform: NodeJS.Platform = process.platform): LaunchCandidate[] {
  if (platform === 'win32') {
    switch (app) {
      case 'explorer':
        return [{ cmd: 'explorer.exe', args: [dir], ignoreExit: true }];
      // code / cursor 在 Windows 上是 .cmd：交给 cross-spawn 处理（直接 spawn .cmd 会报 EINVAL）
      case 'vscode':
        return [{ cmd: 'code', args: [dir] }];
      case 'cursor':
        return [{ cmd: 'cursor', args: [dir] }];
      case 'terminal':
        return [
          { cmd: 'wt.exe', args: ['-d', dir], visible: true },
          { cmd: 'powershell.exe', args: ['-NoExit', '-Command', `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'`], visible: true },
        ];
    }
  }
  if (platform === 'darwin') {
    switch (app) {
      case 'explorer':
        return [{ cmd: 'open', args: [dir] }];
      case 'vscode':
        return [
          { cmd: 'code', args: [dir] },
          { cmd: 'open', args: ['-a', 'Visual Studio Code', dir] },
        ];
      case 'cursor':
        return [
          { cmd: 'cursor', args: [dir] },
          { cmd: 'open', args: ['-a', 'Cursor', dir] },
        ];
      case 'terminal':
        return [{ cmd: 'open', args: ['-a', 'Terminal', dir] }];
    }
  }
  switch (app) {
    case 'explorer':
      return [
        { cmd: 'xdg-open', args: [dir] },
        { cmd: 'gio', args: ['open', dir] },
      ];
    case 'vscode':
      return [
        { cmd: 'code', args: [dir] },
        { cmd: 'codium', args: [dir] },
      ];
    case 'cursor':
      return [{ cmd: 'cursor', args: [dir] }];
    case 'terminal':
      // 进程的工作目录就是项目文件夹：认不认得「工作目录」参数的终端都从那里开始
      return [
        { cmd: 'x-terminal-emulator', args: [] },
        { cmd: 'gnome-terminal', args: [`--working-directory=${dir}`] },
        { cmd: 'kgx', args: [] },
        { cmd: 'konsole', args: ['--workdir', dir] },
        { cmd: 'xfce4-terminal', args: [`--working-directory=${dir}`] },
        { cmd: 'mate-terminal', args: [`--working-directory=${dir}`] },
        { cmd: 'tilix', args: [`--working-directory=${dir}`] },
        { cmd: 'alacritty', args: ['--working-directory', dir] },
        { cmd: 'kitty', args: ['--directory', dir] },
        { cmd: 'wezterm', args: ['start', '--cwd', dir] },
        { cmd: 'xterm', args: [] },
      ];
  }
}

const NOT_FOUND: Record<ExternalApp, string> = {
  explorer: '没能打开文件管理器',
  vscode:
    "没找到 VS Code 的命令行 code。装好 VS Code 后，在 VS Code 里按 Ctrl+Shift+P 运行「Shell Command: Install 'code' command in PATH」（Windows 安装时勾选「添加到 PATH」），重启 AgentCollab 再试",
  cursor: "没找到 Cursor 的命令行 cursor。在 Cursor 里按 Ctrl+Shift+P 运行「Shell Command: Install 'cursor' command」，重启 AgentCollab 再试",
  terminal: '没找到能打开的终端程序',
};

/** 启动器找不到程序时常常马上以非零退出（open -a、xdg-open）：等这么久没出错就算打开了 */
const GRACE_MS = 800;

type Spawn = (cmd: string, args: string[], o: SpawnOptions) => ChildProcess;
type Attempt = { ok: true } | { ok: false; missing: boolean; message: string };

function attempt(spawn: Spawn, c: LaunchCandidate, cwd: string): Promise<Attempt> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(c.cmd, c.args, { cwd, detached: true, stdio: 'ignore', windowsHide: !c.visible });
    } catch (e) {
      resolve({ ok: false, missing: (e as NodeJS.ErrnoException).code === 'ENOENT', message: errorMessage(e) });
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (r: Attempt) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (r.ok) child.unref();
      resolve(r);
    };
    child.on('error', (e: NodeJS.ErrnoException) => done({ ok: false, missing: e.code === 'ENOENT', message: e.message }));
    child.once('spawn', () => {
      timer = setTimeout(() => done({ ok: true }), GRACE_MS);
    });
    child.once('exit', (code) => {
      if (code === 0 || code === null || c.ignoreExit) done({ ok: true });
      else done({ ok: false, missing: false, message: `${c.cmd} 退出码 ${code}` });
    });
  });
}

/** 用外部程序打开文件夹；失败时 message 说明原因和怎么办 */
export async function openInApp(
  app: ExternalApp,
  dir: string,
  o: { spawn?: Spawn; platform?: NodeJS.Platform } = {},
): Promise<{ ok: boolean; message?: string }> {
  if (!EXTERNAL_APPS.includes(app)) return { ok: false, message: `不认识的程序：${String(app)}` };
  try {
    if (!statSync(dir).isDirectory()) return { ok: false, message: `不是文件夹：${dir}` };
  } catch {
    return { ok: false, message: `文件夹不存在：${dir}` };
  }
  const spawn = o.spawn ?? (crossSpawn as unknown as Spawn);
  let last: Attempt | undefined;
  for (const c of launchCandidates(app, dir, o.platform)) {
    last = await attempt(spawn, c, dir);
    if (last.ok) return { ok: true };
  }
  const detail = last && !last.ok && !last.missing ? `（${last.message}）` : '';
  return { ok: false, message: `${NOT_FOUND[app]}${detail}` };
}
