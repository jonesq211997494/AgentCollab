// 构建用量监控组件（native/tokenpulse，Rust），并复制到 resources/bin/<平台>-<架构>/。
// 用法: npm run build:monitor [-- cargo 的额外参数，例如 --offline、--no-default-features]
// 需要 Rust 工具链（https://rustup.rs）；Linux 上悬浮窗还要 GTK3 和 OpenSSL 的开发包。
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crate = join(root, 'native', 'tokenpulse');
const exe = process.platform === 'win32' ? 'tokenpulse.exe' : 'tokenpulse';

/** cargo 不在 PATH 里时（例如没有重新登录、没有执行 ~/.cargo/env）退回到 rustup 的默认位置 */
function findCargo() {
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' });
  if (probe.status === 0) return 'cargo';
  const fallback = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  if (existsSync(fallback)) return fallback;
  console.error('找不到 cargo。请先安装 Rust 工具链：https://rustup.rs');
  process.exit(1);
}

const cargo = findCargo();
const extra = process.argv.slice(2);
console.log(`[build:monitor] cargo build --release ${extra.join(' ')}`.trim());
const r = spawnSync(cargo, ['build', '--release', '--manifest-path', join(crate, 'Cargo.toml'), ...extra], {
  cwd: crate,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (r.status !== 0) {
  console.error('\n[build:monitor] 构建失败。Linux 上缺 GTK3 / OpenSSL 开发包时，可以先装：');
  console.error('  sudo apt install libgtk-3-dev libssl-dev pkg-config');
  console.error('或者不要悬浮窗：npm run build:monitor -- --no-default-features');
  process.exit(r.status ?? 1);
}

const targetDir = process.env.CARGO_TARGET_DIR ? resolve(crate, process.env.CARGO_TARGET_DIR) : join(crate, 'target');
const built = join(targetDir, 'release', exe);
if (!existsSync(built)) {
  console.error(`[build:monitor] 构建完成，但找不到 ${built}`);
  process.exit(1);
}
const outDir = join(root, 'resources', 'bin', `${process.platform}-${process.arch}`);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, exe);
copyFileSync(built, out);
if (process.platform !== 'win32') chmodSync(out, 0o755);
const mb = (statSync(out).size / 1024 / 1024).toFixed(1);
console.log(`[build:monitor] 已复制到 ${out}（${mb} MB）。重启 AgentCollab 后生效。`);
