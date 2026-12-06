// 打安装包：编译界面和主进程、准备原生组件，再用 electron-builder 按 electron-builder.yml 打包，结果在 release/。
//
// 用法：
//   npm run dist:linux   → AgentCollab-<版本>-x86_64.AppImage、agentcollab_<版本>_amd64.deb、latest-linux.yml
//   npm run dist:win     → AgentCollab-Setup-<版本>.exe、latest.yml（建议在 Windows 上打，见 scripts/dist-windows.bat）
//   npm run dist         → 当前系统的
// 额外参数：
//   --no-monitor   没有这个平台的用量监控核心程序（resources/bin/<平台>-x64/）也照样打包（「用量」页会提示缺组件）
//   其余参数原样交给 electron-builder，例如 --dir（只出未打包的目录，调试用）
//
// electron-builder 可以装在项目的 node_modules 里（npm ci 之后就有），也可以单独装在 .build-tools/ 里。
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const allowNoMonitor = argv.includes('--no-monitor');
let platforms = ['linux', 'win'].filter((p) => argv.includes(`--${p}`));
const passthrough = argv.filter((a) => !['--linux', '--win', '--no-monitor'].includes(a));
if (!platforms.length) platforms = [process.platform === 'win32' ? 'win' : 'linux'];

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(cmd, args, opts = {}) {
  console.log(`\n[dist] ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' && cmd.endsWith('.cmd'), ...opts });
  if (r.status !== 0) {
    console.error(`[dist] 失败：${cmd} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
}

function findBuilder() {
  for (const base of [join(root, 'node_modules'), join(root, '.build-tools', 'node_modules')]) {
    const cli = join(base, 'electron-builder', 'cli.js');
    if (existsSync(cli)) return cli;
  }
  console.error('[dist] 找不到 electron-builder。先在项目里 npm ci（会装上），或者：');
  console.error('  cd .build-tools && npm install --no-bin-links --ignore-scripts electron-builder electron-updater');
  process.exit(1);
}

const builder = findBuilder();

// electron-builder 解压它下载的工具要用 7-Zip；它自己去下载有时会断（代理下），可以预先放一份在 .build-tools/7zip-linux-x64/
const local7z = join(root, '.build-tools', '7zip-linux-x64', '7zip', 'bin', '7zz');
if (process.platform === 'linux' && !process.env.ELECTRON_BUILDER_7ZIP_PATH && existsSync(local7z)) process.env.ELECTRON_BUILDER_7ZIP_PATH = local7z;
const native = (p) => (p === 'win' ? 'win32' : 'linux');
const monitorBin = (p) => join(root, 'resources', 'bin', `${native(p)}-x64`, p === 'win' ? 'tokenpulse.exe' : 'tokenpulse');

// 1. 原生组件：用量监控核心程序（Rust）和 Linux 上的 node-pty
for (const p of platforms) {
  const here = native(p) === process.platform;
  if (!existsSync(monitorBin(p))) {
    if (here) run(npm, ['run', 'build:monitor']);
    else if (!allowNoMonitor) {
      console.error(`[dist] 没有 ${monitorBin(p)}：用量监控的核心程序要在 ${p === 'win' ? 'Windows' : 'Linux'} 上编译（npm run build:monitor）后放到这里。`);
      console.error('       或者加 --no-monitor 照样打包（装好后「用量」页会提示缺组件）。');
      process.exit(1);
    } else console.warn(`[dist] 注意：没有 ${p} 的用量监控核心程序，「用量」页会提示缺组件。`);
  }
  if (p === 'linux' && process.platform === 'linux' && !existsSync(join(root, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'))) {
    run(npm, ['run', 'build:pty']);
  }
}

// 2. 编译界面和主进程（out/）
run(npm, ['run', 'build']);

// 3. 打包。项目在不支持符号链接的盘上（例如虚拟机的共享文件夹）时，AppImage 打不了：
//    先打到系统临时目录，再把成品复制回 release/
const release = join(root, 'release');
function symlinksWork(dir) {
  const probe = join(dir, `.dist-symlink-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    symlinkSync('package.json', probe);
    rmSync(probe, { force: true });
    return true;
  } catch {
    rmSync(probe, { force: true });
    return false;
  }
}
const outDir = process.platform === 'win32' || symlinksWork(release) ? release : join(process.env.AGENTCOLLAB_DIST_TMP || tmpdir(), 'agentcollab-dist');
if (outDir !== release) {
  console.log(`\n[dist] ${release} 不支持符号链接，先打到 ${outDir}，再复制回来`);
  rmSync(outDir, { recursive: true, force: true });
}
for (const p of platforms) {
  const args = [builder, `--${p}`, '--projectDir', root, '--config', join(root, 'electron-builder.yml'), '--publish', 'never'];
  if (outDir !== release) args.push(`-c.directories.output=${outDir}`);
  // 图标也会被原样复制进 deb（/usr/share/icons）：先在临时目录放一份权限正常的
  if (p === 'linux' && process.platform === 'linux') {
    const icon = join(outDir, '.icon', 'icon.png');
    mkdirSync(dirname(icon), { recursive: true });
    copyFileSync(join(root, 'resources', 'icon.png'), icon);
    chmodSync(icon, 0o644);
    args.push(`-c.linux.icon=${icon}`);
  }
  // 本机已经有同版本的 Electron：直接用，不再下载
  if (native(p) === process.platform && existsSync(join(root, 'node_modules', 'electron', 'dist'))) {
    args.push(`-c.electronDist=${join(root, 'node_modules', 'electron', 'dist')}`);
  }
  run(process.execPath, [...args, ...passthrough]);
}

if (outDir !== release) {
  mkdirSync(release, { recursive: true });
  for (const f of readdirSync(outDir)) {
    const src = join(outDir, f);
    if (!statSync(src).isFile() || !/\.(AppImage|deb|exe|yml|blockmap|zip)$/.test(f) || f === 'builder-debug.yml') continue;
    copyFileSync(src, join(release, f));
    console.log(`[dist] → release/${f}`);
  }
}

console.log(`\n[dist] 完成：AgentCollab ${pkg.version}，安装包在 ${join(root, 'release')}`);
console.log('[dist] 发布更新：把安装包和 latest*.yml 一起上传到更新地址（见 docs/发布与更新.md）。');
