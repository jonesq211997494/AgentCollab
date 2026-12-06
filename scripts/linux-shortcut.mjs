// 在 Linux 桌面上安装 AgentCollab 的快捷方式（遵循 freedesktop 规范，GNOME、KDE 等桌面通用）：
//   - 应用菜单里的启动器：~/.local/share/applications/<desktopName>
//   - 图标：~/.local/share/icons/hicolor/{scalable,512x512}/apps/
//   - 桌面图标：桌面目录下同名的启动器（加 --no-desktop 可以跳过）
// 用法：npm run shortcut          安装或更新（会先构建一次）
//      npm run shortcut:remove   卸载
// 快捷方式直接启动 out/ 里的构建结果，启动很快；改了代码之后运行 npm run build 即可更新。
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsNoSandbox } from './linux-sandbox.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// 启动器的文件名必须和 package.json 里的 desktopName 一致：Electron 用它作为 Wayland 的 app_id
// 和 X11 的 WM_CLASS，桌面环境据此把窗口和启动器对应起来（显示正确的图标、在 Dock 里归为一组）。
const appId = String(pkg.desktopName ?? '').replace(/\.desktop$/, '');
const electron = join(root, 'node_modules/electron/dist/electron');
const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
const iconTheme = join(dataHome, 'icons/hicolor');
const entryFile = join(dataHome, 'applications', `${appId}.desktop`);
const iconFiles = [
  { from: join(root, 'resources/icon.svg'), to: join(iconTheme, 'scalable/apps', `${appId}.svg`) },
  { from: join(root, 'resources/icon.png'), to: join(iconTheme, '512x512/apps', `${appId}.png`) },
];

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

function hasCommand(cmd) {
  return spawnSync('sh', ['-c', 'command -v "$1"', 'sh', cmd], { stdio: 'ignore' }).status === 0;
}

function desktopDir() {
  let dir = '';
  if (hasCommand('xdg-user-dir')) dir = spawnSync('xdg-user-dir', ['DESKTOP'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (!dir) dir = join(homedir(), 'Desktop');
  // 没有配置桌面目录时 xdg-user-dir 会返回主目录，这种情况下不放桌面图标
  return dir !== homedir() && existsSync(dir) ? dir : null;
}

// Exec 里的参数：加双引号；按 Desktop Entry 规范先转义 \ " ` $，再做字符串转义（\ 写成 \\），% 写成 %%
function execArg(s) {
  return `"${s.replace(/[\\"`$]/g, (c) => `\\${c}`).replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
}

// 普通字符串值的转义
function value(s) {
  return s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}

function entryText() {
  const args = [execArg(electron), ...(needsNoSandbox(root) ? ['--no-sandbox'] : []), execArg(root)];
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.5',
    `Name=${value(pkg.productName)}`,
    'GenericName=多 Agent 协同工作台',
    `Comment=${value(pkg.description)}`,
    `Exec=${args.join(' ')}`,
    `Path=${value(root)}`,
    `Icon=${appId}`,
    'Terminal=false',
    'StartupNotify=true',
    `StartupWMClass=${appId}`,
    'Categories=Development;',
    'Keywords=AI;Agent;Claude;Codex;Gemini;协作;多智能体;',
    '',
  ].join('\n');
}

// 用户图标目录里已经有缓存时必须刷新，否则新装的图标可能显示不出来
function refreshIconCache() {
  if (existsSync(join(iconTheme, 'icon-theme.cache')) && hasCommand('gtk-update-icon-cache')) {
    spawnSync('gtk-update-icon-cache', ['-q', '-t', '-f', iconTheme], { stdio: 'ignore' });
  }
}

function install() {
  if (!existsSync(electron)) {
    fail('找不到 Electron。请先运行 npm install；如果 Electron 没有自动下载，再运行 node node_modules/electron/install.js');
  }
  console.log('正在构建应用…');
  const build = spawnSync(process.execPath, [join(root, 'scripts/bin.mjs'), 'electron-vite', 'build'], { cwd: root, stdio: 'inherit' });
  if (build.status !== 0) fail('构建失败，快捷方式没有安装。');

  for (const f of iconFiles) {
    mkdirSync(dirname(f.to), { recursive: true });
    copyFileSync(f.from, f.to);
  }
  refreshIconCache();

  const text = entryText();
  mkdirSync(dirname(entryFile), { recursive: true });
  writeFileSync(entryFile, text);
  if (hasCommand('desktop-file-validate')) {
    const v = spawnSync('desktop-file-validate', [entryFile], { encoding: 'utf8' });
    const out = `${v.stdout ?? ''}${v.stderr ?? ''}`.trim();
    if (out) console.log(out);
    if (v.status !== 0) {
      rmSync(entryFile, { force: true });
      fail('启动器文件没有通过校验，已撤销安装。');
    }
  }
  console.log(`\n✓ 应用菜单：${entryFile}`);

  if (!process.argv.includes('--no-desktop')) {
    const dir = desktopDir();
    if (dir) {
      const file = join(dir, `${appId}.desktop`);
      writeFileSync(file, text);
      chmodSync(file, 0o755);
      // GNOME 桌面（Desktop Icons NG）只会启动被标记为可信、且有执行权限的启动器
      const trusted = hasCommand('gio') && spawnSync('gio', ['set', file, 'metadata::trusted', 'true'], { stdio: 'ignore' }).status === 0;
      console.log(`✓ 桌面图标：${file}${trusted ? '' : '（如果双击没有反应，右键选择「允许启动」）'}`);
    }
  }
  console.log('\n按 Super（Win）键搜索 AgentCollab 即可启动，也可以在 Dock 上右键把它固定下来。');
  console.log('快捷方式启动的是 out/ 里的构建结果；改了代码之后运行 npm run build 即可更新。');
}

function remove() {
  const dir = desktopDir();
  const files = [entryFile, ...iconFiles.map((f) => f.to), ...(dir ? [join(dir, `${appId}.desktop`)] : [])];
  let removed = 0;
  for (const f of files) {
    if (!existsSync(f)) continue;
    rmSync(f);
    removed++;
    console.log(`✓ 已删除 ${f}`);
  }
  refreshIconCache();
  console.log(removed ? '快捷方式已卸载。' : '没有找到已安装的快捷方式。');
}

if (process.platform !== 'linux') fail('这个脚本只用于 Linux 桌面。');
if (!appId) fail('package.json 中缺少 desktopName。');
if (process.argv.includes('--remove')) remove();
else install();
