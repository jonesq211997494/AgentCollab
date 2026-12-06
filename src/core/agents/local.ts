// 找 ACP 目录里哪些 agent 在本机已经装好了（不运行它们，只看文件）：
// - npx 方式的：npm 全局装了同一个包，就用这个包的命令；
// - uvx 方式的：PATH 里有和包同名的命令；
// - 下载程序方式的：PATH 里有和压缩包里的程序同名的命令（去掉平台后缀）。
// 后两种只是名字对上了，不一定是同一个工具；添加后检测时会握手，连不上会在卡片上说明。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinArgs } from '../../shared/args';
import type { LocalAcpInfo } from '../../shared/types';
import type { NpmGlobalDirs } from '../env';
import { which } from '../process';
import { BUILTIN_TWINS, platformKeys, type RegistryEntry } from './registry';

/** 去掉包名里的版本：@scope/name@1.2.3 → @scope/name；name==1.0、name>=2 → name */
export function packageName(spec: string): string {
  const s = spec.trim();
  const at = s.indexOf('@', s.startsWith('@') ? 1 : 0);
  const base = at > 0 ? s.slice(0, at) : s;
  return base.split(/[=<>!~\[;\s]/)[0];
}

/** npm 包的命令名：bin 是字符串时就是包名（去掉 scope）；是对象时取和包名同名的那个，只有一个时就是它 */
export function npmBinName(pkg: string, bin: unknown): string | undefined {
  const plain = pkg.split('/').pop() ?? pkg;
  if (typeof bin === 'string') return plain;
  if (!bin || typeof bin !== 'object') return undefined;
  const keys = Object.keys(bin).filter((k) => /^[\w.@-]+$/.test(k));
  if (keys.includes(plain)) return plain;
  return keys.length === 1 ? keys[0] : undefined;
}

/** 压缩包里的程序路径变成命令名：./bin/pool-linux-amd64 → pool，./goose.exe → goose */
export function programName(cmd: string): string {
  const file = cmd.replace(/\\/g, '/').split('/').pop() ?? '';
  return file
    .replace(/\.(exe|cmd|bat)$/i, '')
    .replace(/[-_](linux|darwin|macos|windows|win)([-_](amd64|x86_64|x64|arm64|aarch64))?(-musl)?$/i, '');
}

export interface LocalAcp extends LocalAcpInfo {
  /** 添加时用的命令：PATH 里能找到就写命令名，找不到就写完整路径 */
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** 这个目录条目在本机装好了没有；原生适配的那几个（BUILTIN_TWINS）不算，它们在「本机」页单独列出 */
export function findLocalAcp(e: RegistryEntry, env: NodeJS.ProcessEnv, npm?: NpmGlobalDirs, platforms = platformKeys()): LocalAcp | undefined {
  if (BUILTIN_TWINS[e.id]) return undefined;
  const resolve = (name: string, extraDir?: string): { path: string; command: string } | undefined => {
    if (!name || !/^[\w.@+-]+$/.test(name)) return undefined;
    const p = which(name, env);
    if (p) return { path: p, command: name };
    const q = extraDir ? which(join(extraDir, name), env) : undefined;
    return q ? { path: q, command: q } : undefined;
  };
  const done = (hit: { path: string; command: string }, args: string[], dEnv: Record<string, string>, foundBy: 'npm' | 'path', version?: string): LocalAcp => ({
    ...hit,
    args,
    env: dEnv,
    foundBy,
    ...(version ? { version } : {}),
    commandLine: [hit.command, joinArgs(args)].filter(Boolean).join(' '),
  });

  if (e.npx && npm) {
    const name = packageName(e.npx.package);
    try {
      const meta = JSON.parse(readFileSync(join(npm.root, ...name.split('/'), 'package.json'), 'utf8')) as { bin?: unknown; version?: unknown };
      const bin = npmBinName(name, meta.bin);
      const hit = bin ? resolve(bin, npm.bin) : undefined;
      if (hit) return done(hit, e.npx.args, e.npx.env, 'npm', typeof meta.version === 'string' ? meta.version.slice(0, 40) : undefined);
    } catch {
      /* 没装这个包 */
    }
  }
  if (e.uvx) {
    const hit = resolve(packageName(e.uvx.package));
    if (hit) return done(hit, e.uvx.args, e.uvx.env, 'path');
  }
  if (e.binary) {
    const dist = platforms.map((p) => e.binary![p]).find(Boolean) ?? Object.values(e.binary)[0];
    const hit = dist ? resolve(programName(dist.cmd)) : undefined;
    if (hit && dist) return done(hit, dist.args, dist.env, 'path');
  }
  return undefined;
}
