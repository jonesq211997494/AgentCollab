/// <reference types="vite/client" />
import type { CollabBridge } from '../../shared/types';

declare global {
  interface Window {
    /** Electron 预加载脚本注入 */
    collab?: CollabBridge;
    /** 网页调试模式、远程访问（remote）由服务端注入 */
    __COLLAB_WS__?: { url: string; token: string; remote?: boolean };
  }
}

export {};
