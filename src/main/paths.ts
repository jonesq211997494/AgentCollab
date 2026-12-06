// 随程序带的文件（用量核心、图标）在哪：
// - 从源码运行：项目目录下的 resources/；
// - 安装版：安装目录的 resources/resources/（electron-builder 的 extraResources 复制过去，不打进 app.asar，
//   因为用量核心是要直接运行的程序）。
import { app } from 'electron';

export function resourceRoot(): string {
  return app.isPackaged ? process.resourcesPath : app.getAppPath();
}
