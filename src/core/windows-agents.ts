import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import type { AgentLocation } from '../shared/types';

export function windowsBinDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.USERPROFILE;
  const local = env.LOCALAPPDATA;
  return [
    ...(home ? ['.local/bin', '.bun/bin', '.volta/bin', 'scoop/shims'].map((p) => join(home, p)) : []),
    ...(local ? ['pnpm', 'Microsoft/WinGet/Links', 'Volta/bin'].map((p) => join(local, p)) : []),
    ...(env.ProgramFiles ? [join(env.ProgramFiles, 'nodejs')] : []),
  ];
}

function codexBin(env: NodeJS.ProcessEnv) {
  return env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
}

// Desktop 更新时会更换散列目录。只在已知位置找 codex.exe，不把整个目录加入 PATH。
export function desktopCodex(env: NodeJS.ProcessEnv, command = 'codex'): string[] {
  const root = codexBin(env);
  if (!root) return [];
  if (!/^codex(?:\.exe)?$/i.test(command)) {
    if (!isAbsolute(command) || !/^[a-f0-9]{16}[\\/]codex\.exe$/i.test(relative(root, command))) return [];
  }
  try {
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[a-f0-9]{16}$/i.test(d.name))
      .map((d) => join(root, d.name));
    return [root, ...dirs].flatMap((dir) => {
      const path = join(dir, 'codex.exe');
      const info = statSync(path, { throwIfNoEntry: false });
      return info?.isFile() ? [{ path, time: info.mtimeMs }] : [];
    }).sort((a, b) => b.time - a.time || a.path.localeCompare(b.path)).map((item) => item.path);
  } catch {
    return [];
  }
}

function pathDirs(env: NodeJS.ProcessEnv) {
  return (env.PATH ?? env.Path ?? '').split(';').map((p) => p.trim().replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
}

/** 只识别 npm 生成的启动脚本、明确调用的解释器，不执行候选程序。 */
export function missingRuntime(file: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!/\.(cmd|bat)$/i.test(file)) return;
  let script: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(8192);
      script = buffer.toString('utf8', 0, readSync(fd, buffer));
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
  const match = script.match(/^\s*@?(?:call\s+|set\s+"?_prog=)?"?(node|python3?|bun)(?:\.exe)?"?(?:\s|$)/im);
  if (!match) return;
  const name = match[1].toLowerCase();
  const dirs = pathDirs(env);
  if (/%(?:dp0%|~dp0)/i.test(script)) dirs.unshift(dirname(file));
  if (dirs.some((dir) => statSync(join(dir, `${name}.exe`), { throwIfNoEntry: false })?.isFile())) return;
  return `启动脚本需要 ${name === 'node' ? 'Node.js' : name}，请安装或将 ${name}.exe 所在目录加入 PATH，然后重启 AgentCollab。`;
}

const known = ['claude', 'codex', 'gemini', 'pi', 'opencode', 'copilot', 'qwen', 'kimi', 'goose', 'cline'];

/** 桌面端按需扫描。选择软件根目录时仅探测直接子目录及常见的 bin 布局。 */
export async function scanWindowsAgents(env: NodeJS.ProcessEnv, root?: string, extra?: string): Promise<AgentLocation[]> {
  const commands = new Set(known);
  if (extra && /^[\w.-]{1,64}$/.test(extra)) commands.add(extra.toLowerCase());
  const dirs = new Map<string, string>();
  const add = (dir: string, source: string) => {
    if (!isAbsolute(dir) || dir.startsWith('\\\\')) return;
    dirs.set(normalize(dir), source);
  };
  for (const dir of pathDirs(env)) add(dir, 'PATH');
  for (const dir of windowsBinDirs(env)) add(dir, '常用目录');
  if (env.APPDATA) add(join(env.APPDATA, 'npm'), 'npm');
  if (root) {
    const children = await readdir(root, { withFileTypes: true });
    for (const dir of [root, ...children.filter((d) => d.isDirectory()).slice(0, 100).map((d) => join(root, d.name))]) {
      for (const sub of ['', 'bin', 'node_modules/.bin']) add(join(dir, sub), '指定目录');
    }
  }
  const found = new Map<string, AgentLocation>();
  function record(path: string, source: string) {
    const command = basename(path).replace(/\.[^.]+$/, '').toLowerCase();
    const issue = missingRuntime(path, env);
    found.set(path.toLowerCase(), { command, path, source, issue });
  }
  for (const [dir, source] of dirs) {
    const files = await readdir(dir).catch(() => []);
    for (const file of files) {
      const match = file.match(/^(.+)\.(exe|cmd|bat)$/i);
      if (!match || !commands.has(match[1].toLowerCase())) continue;
      const path = join(dir, file);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile()) record(path, source);
    }
  }
  for (const path of desktopCodex(env)) record(path, 'Codex 桌面版');
  return [...found.values()].sort((a, b) => a.command.localeCompare(b.command));
}
