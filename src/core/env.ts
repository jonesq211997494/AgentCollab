// 为子进程准备环境变量。
// 从桌面图标启动的 Electron 应用拿不到 shell 配置里的 PATH（nvm、~/.local/bin 等），
// 所以启动时用登录 shell 解析一次 PATH，并补上常见的安装目录。
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execCapture, which } from './process';
import { windowsBinDirs } from './windows-agents';

let cached: NodeJS.ProcessEnv | undefined;

function mergePath(...parts: (string | undefined)[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    for (const dir of (p ?? '').split(delimiter)) {
      if (dir && !seen.has(dir)) {
        seen.add(dir);
        out.push(dir);
      }
    }
  }
  return out.join(delimiter);
}

export async function getAgentEnv(): Promise<NodeJS.ProcessEnv> {
  if (cached) return cached;
  const env: NodeJS.ProcessEnv = { ...process.env };
  // 避免子 agent 误以为自己嵌套在另一个会话里
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE']) delete env[k];

  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || '/bin/bash';
    try {
      const r = await execCapture(shell, ['-ilc', 'printf "__AC_PATH__%s__AC_END__" "$PATH"'], { env, timeoutMs: 6000 });
      const m = /__AC_PATH__([\s\S]*?)__AC_END__/.exec(r.stdout);
      if (m) env.PATH = mergePath(m[1], env.PATH);
    } catch {
      /* 忽略，使用当前 PATH */
    }
    const home = homedir();
    env.PATH = mergePath(
      env.PATH,
      [
        join(home, '.local/bin'),
        join(home, '.npm-global/bin'),
        join(home, '.volta/bin'),
        join(home, '.bun/bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
      ].join(delimiter),
    );
  } else {
    const appData = process.env.APPDATA;
    if (appData) env.PATH = mergePath(env.PATH ?? env.Path, join(appData, 'npm'));
  }
  // npm 全局安装的命令放在这里；它不一定在 PATH 里（比如 node 解压在用户目录、只把 node 和 npm 链接到了 ~/.local/bin），
  // 不补上的话，一键安装完的 agent 会找不到
  const npm = npmGlobalDirs(env);
  if (npm) env.PATH = mergePath(env.PATH ?? env.Path, npm.bin);
  if (process.platform === 'win32') {
    env.PATH = mergePath(env.PATH ?? env.Path, ...windowsBinDirs(env));
    delete env.Path;
  }
  cached = env;
  return env;
}

export interface NpmGlobalDirs {
  prefix: string;
  /** 全局安装的命令所在的目录 */
  bin: string;
  /** 全局安装的包所在的目录（node_modules） */
  root: string;
}

/** ~/.npmrc 里配置的 prefix（支持 ~ 和 ${HOME} 这种写法） */
function npmrcPrefix(env: NodeJS.ProcessEnv): string | undefined {
  const file = env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || join(homedir(), '.npmrc');
  try {
    const m = /^\s*prefix\s*=\s*(.+?)\s*$/m.exec(readFileSync(file, 'utf8'));
    if (!m) return undefined;
    const v = m[1].replace(/^["']|["']$/g, '').replace(/\$\{(\w+)\}/g, (_, k: string) => env[k] ?? '');
    return v.startsWith('~') ? join(homedir(), v.slice(1)) : v;
  } catch {
    return undefined;
  }
}

/**
 * npm 的全局目录。不运行 npm（太慢），按配置和 npm 自己的位置推算：
 * 环境变量 npm_config_prefix → ~/.npmrc 里的 prefix → npm 所在的 node 目录（Windows 默认是 %APPDATA%\npm）。
 */
export function npmGlobalDirs(env: NodeJS.ProcessEnv): NpmGlobalDirs | undefined {
  const isWin = process.platform === 'win32';
  let prefix = env.npm_config_prefix || env.NPM_CONFIG_PREFIX || npmrcPrefix(env);
  if (!prefix && isWin && env.APPDATA) prefix = join(env.APPDATA, 'npm');
  if (!prefix) {
    const npm = which('npm', env);
    if (!npm) return undefined;
    try {
      // 一般是 <prefix>/bin/npm → <prefix>/lib/node_modules/npm/bin/npm-cli.js
      const m = /^(.*?)[\\/](?:lib[\\/])?node_modules[\\/]npm[\\/]bin[\\/]npm(?:-cli\.js)?$/.exec(realpathSync(npm));
      prefix = m ? m[1] : undefined;
    } catch {
      return undefined;
    }
  }
  if (!prefix) return undefined;
  return isWin ? { prefix, bin: prefix, root: join(prefix, 'node_modules') } : { prefix, bin: join(prefix, 'bin'), root: join(prefix, 'lib', 'node_modules') };
}

/** 一键安装用的 npm：环境变量 AGENT_COLLAB_NPM 可以指定（测试时换成假的），否则从 PATH 找 */
export function findNpm(env: NodeJS.ProcessEnv): string | undefined {
  return env.AGENT_COLLAB_NPM?.trim() || which('npm', env);
}

/** 测试用：重置缓存 */
export function resetAgentEnvCache(): void {
  cached = undefined;
}
