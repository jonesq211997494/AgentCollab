// 编译 node-pty（「CLI」一栏的终端要用它来运行 claude、codex、gemini 的交互界面）。
// 用法：npm run build:pty
//
// 为什么单独写一个脚本：
// - node-pty 只给 macOS 和 Windows 带了预编译文件，Linux 上要用本机的编译器（g++、make、python3）编译；
// - 新版 npm 默认不运行依赖的安装脚本，npm install 之后它不会自己编译；
// - 项目放在不支持符号链接的共享文件夹（例如 VMware 的 vmhgfs）上时，node-gyp 会失败：它要在 build/ 里建一个指向 python3 的符号链接。
// 所以把 node-pty 复制到临时目录里编译，再把编译好的 pty.node 拷回来。
// node-pty 用的是 Node-API，用 Node 编译出来的文件 Electron 也能直接加载，不用针对 Electron 重新编译。
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PTY = join(ROOT, 'node_modules', 'node-pty');
const ADDON = join(ROOT, 'node_modules', 'node-addon-api');
const TARGET = join(PTY, 'build', 'Release', 'pty.node');

if (!existsSync(join(PTY, 'package.json'))) {
  console.error('没找到 node_modules/node-pty：先运行 npm install');
  process.exit(2);
}

/** 试着在项目里加载 node-pty，跑一条 echo 看看终端能不能用 */
function verify(exe = process.execPath, extraEnv = {}) {
  const code = `
    const pty = require(${JSON.stringify(PTY)});
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/c', 'echo pty-ok'] : ['-c', 'echo pty-ok'];
    const p = pty.spawn(shell, args, { cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
    let out = '';
    p.onData((d) => (out += d));
    p.onExit(({ exitCode }) => { console.log(out.includes('pty-ok') && exitCode === 0 ? 'PTY-OK' : 'PTY-BAD ' + JSON.stringify(out)); process.exit(0); });
    setTimeout(() => { console.log('PTY-TIMEOUT'); process.exit(1); }, 10000);
  `;
  const r = spawnSync(exe, ['-e', code], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...extraEnv }, timeout: 20_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
}

const prebuilt = join(PTY, 'prebuilds', `${process.platform}-${process.arch}`);
if (existsSync(prebuilt)) {
  console.log(`node-pty 带了这个平台（${process.platform}-${process.arch}）的预编译文件，不用编译。`);
} else {
  /** npm 自带的 node-gyp */
  function nodeGyp() {
    const env = process.env.npm_config_node_gyp;
    if (env && existsSync(env)) return env;
    const bin = dirname(process.execPath);
    const candidates = [
      join(bin, '..', 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
      join(bin, 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
    ];
    const npmRoot = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' });
    if (npmRoot.status === 0) candidates.push(join(npmRoot.stdout.trim(), 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'));
    return candidates.find((c) => existsSync(c));
  }
  const gyp = nodeGyp();
  if (!gyp) {
    console.error('没找到 node-gyp（npm 自带的）。可以先 npm install -g node-gyp，再运行一次。');
    process.exit(2);
  }
  const work = mkdtempSync(join(tmpdir(), 'ac-pty-'));
  try {
    const dest = join(work, 'node_modules', 'node-pty');
    cpSync(PTY, dest, { recursive: true, filter: (src) => !src.startsWith(join(PTY, 'build')) });
    if (existsSync(ADDON)) cpSync(ADDON, join(work, 'node_modules', 'node-addon-api'), { recursive: true });
    console.log(`在临时目录里编译 node-pty（${work}）…`);
    const r = spawnSync(process.execPath, [gyp, 'rebuild'], { cwd: dest, stdio: 'inherit', env: process.env });
    if (r.status !== 0) {
      console.error('\n编译失败。Linux 上需要 g++、make 和 python3（Ubuntu：sudo apt install build-essential python3）。');
      process.exit(1);
    }
    mkdirSync(dirname(TARGET), { recursive: true });
    copyFileSync(join(dest, 'build', 'Release', 'pty.node'), TARGET);
    console.log(`编译好了：${TARGET}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const res = verify();
if (res.includes('PTY-OK')) {
  console.log('检查通过：终端可以用了。');
} else {
  console.error(`检查没通过：${res}`);
  process.exit(1);
}
