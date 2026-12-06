import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';

// 只在生产构建时注入 CSP：开发模式下 React Refresh 需要内联脚本。
// frame-src 落到 default-src 'self'：主界面只嵌同目录下的用量监控页（monitor.html）。
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:";

function injectCsp(): Plugin {
  return {
    name: 'agent-collab:inject-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
    },
  };
}

// electron-updater 打进主进程的代码里（它在 devDependencies，electron-vite 会把它打包进去，安装版不用再带 node_modules）。
// 正常 npm ci 后它在项目的 node_modules；开发机上如果打包工具单独装在 .build-tools（见 scripts/dist.mjs），就从那里找。
function updaterAlias(): Record<string, string> {
  if (existsSync(resolve(__dirname, 'node_modules/electron-updater/package.json'))) return {};
  const alt = resolve(__dirname, '.build-tools/node_modules/electron-updater');
  return existsSync(resolve(alt, 'package.json')) ? { 'electron-updater': alt } : {};
}

export default defineConfig({
  main: { resolve: { alias: updaterAlias() } },
  preload: {},
  renderer: {
    // Tailwind 只用在用量监控页（src/renderer/monitor，来自 TokenPulse），主界面的样式不受影响
    plugins: [react(), tailwindcss(), injectCsp()],
    build: {
      rolldownOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          monitor: resolve(__dirname, 'src/renderer/monitor.html'),
        },
      },
    },
  },
});
