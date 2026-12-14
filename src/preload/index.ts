// 预加载脚本：在隔离的上下文中向界面暴露一个最小的桥接对象 window.collab。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { CollabBridge, PushMessage } from '../shared/types';

const bridge: CollabBridge = {
  platform: 'desktop',
  scanLaunchers: process.platform === 'win32' ? (pick, command) => ipcRenderer.invoke('collab:scanLaunchers', pick, command) : undefined,
  call: ((method: string, ...args: unknown[]) => ipcRenderer.invoke('collab:call', method, args)) as CollabBridge['call'],
  subscribe(listener) {
    const handler = (_e: IpcRendererEvent, msg: PushMessage) => listener(msg);
    ipcRenderer.on('collab:push', handler);
    return () => {
      ipcRenderer.removeListener('collab:push', handler);
    };
  },
  pickFolder: (defaultPath) => ipcRenderer.invoke('collab:pickFolder', defaultPath),
  openPath: (path) => ipcRenderer.invoke('collab:openPath', path),
  openExternal: (url) => ipcRenderer.invoke('collab:openExternal', url),
  monitorCall: (cmd, args) => ipcRenderer.invoke('monitor:call', cmd, args),
  monitorState: () => ipcRenderer.invoke('monitor:state'),
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    configure: (c) => ipcRenderer.invoke('update:configure', c),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
  },
};

if (process.isMainFrame) {
  bridge.recovery = (id, command) => ipcRenderer.invoke('collab:recovery', id, command);
}

contextBridge.exposeInMainWorld('collab', bridge);
