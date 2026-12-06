// electron-builder 的 afterPack：打好未压缩的目录后、做成 AppImage / deb 之前运行。
// 项目放在虚拟机共享文件夹（vmhgfs）上时，复制出来的文件都是 0700：装成 deb 后归 root 所有，
// 别的用户读不了 node-pty 的 pty.node（CLI 窗口打不开）。这里把权限改成正常的：所有人可读，目录和可执行文件所有人可进入/执行。
const { chmodSync, lstatSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

function fix(p) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  const exec = st.isDirectory() || st.mode & 0o100;
  chmodSync(p, (st.mode & 0o7000) | (exec ? 0o755 : 0o644) | (st.mode & 0o200));
  if (st.isDirectory()) for (const n of readdirSync(p)) fix(join(p, n));
}

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'linux') return;
  fix(ctx.appOutDir);
};
