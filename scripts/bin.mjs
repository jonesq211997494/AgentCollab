#!/usr/bin/env node
// 不依赖 node_modules/.bin 符号链接来运行依赖包里的命令行工具。
// 用法: node scripts/bin.mjs <包名>[:<bin名>] [参数...]
//   例: node scripts/bin.mjs electron-vite dev
//       node scripts/bin.mjs typescript:tsc --noEmit
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [spec, ...args] = process.argv.slice(2);
if (!spec) {
  console.error('用法: node scripts/bin.mjs <包名>[:<bin名>] [参数...]');
  process.exit(2);
}
const [pkgName, binName] = spec.split(':');
const pkgDir = join(root, 'node_modules', pkgName);
const pkgJsonPath = join(pkgDir, 'package.json');
if (!existsSync(pkgJsonPath)) {
  console.error(`找不到依赖 ${pkgName}，请先运行 npm install`);
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
let rel;
if (typeof pkg.bin === 'string') {
  rel = pkg.bin;
} else if (pkg.bin && typeof pkg.bin === 'object') {
  const unscoped = pkgName.split('/').pop();
  rel = pkg.bin[binName ?? unscoped] ?? Object.values(pkg.bin)[0];
}
if (!rel) {
  console.error(`${pkgName} 没有声明可执行文件`);
  process.exit(1);
}
const binPath = join(pkgDir, rel);
const child = spawn(process.execPath, [binPath, ...args], { stdio: 'inherit', cwd: process.cwd() });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
