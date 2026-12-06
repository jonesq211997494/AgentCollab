// 判断 Linux 上的 Electron 是否需要加 --no-sandbox。
// Ubuntu 23.10+ 等发行版限制了非特权用户命名空间，如果 chrome-sandbox 也没有配置成 SUID，
// Chromium 沙箱就无法启动。界面只加载本地代码，不加载任何远程网页，此时关闭沙箱是可以接受的。
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function read(p) {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
}

export function needsNoSandbox(root) {
  if (process.platform !== 'linux') return false;
  if (process.env.AGENT_COLLAB_NO_SANDBOX === '1') return true;
  try {
    const st = statSync(join(root, 'node_modules/electron/dist/chrome-sandbox'));
    if (st.uid === 0 && st.mode & 0o4000) return false; // 已配置 SUID 沙箱
  } catch {
    /* 忽略 */
  }
  return read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' || read('/proc/sys/kernel/unprivileged_userns_clone') === '0';
}
