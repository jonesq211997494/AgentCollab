// 启动桌面版（electron-vite dev / preview）。
// 系统限制了 Chromium 沙箱时自动加上 --noSandbox，判断逻辑见 linux-sandbox.mjs。
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsNoSandbox } from './linux-sandbox.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'dev', ...rest] = process.argv.slice(2);

const args = [join(root, 'scripts/bin.mjs'), 'electron-vite', ...(cmd === 'dev' ? [] : [cmd]), ...rest];
if (needsNoSandbox(root) && !rest.includes('--noSandbox')) {
  args.push('--noSandbox');
  console.log('[AgentCollab] 系统限制了 Chromium 沙箱，已自动添加 --noSandbox');
}

const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
