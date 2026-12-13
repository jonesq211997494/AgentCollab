import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { pathToFileURL } from 'node:url';
import { MAX_GROUP_MEMBERS } from '../shared/groups';
import type { CollabBridge, RecoveryCommand } from '../shared/types';

/** 加载窗口和校验来源共用同一个入口，不能从导航后的页面反推可信地址。 */
export function mainRendererUrl(file: string, packaged: boolean, devUrl?: string): string {
  const dev = !packaged && devUrl ? URL.parse(devUrl) : null;
  if (
    dev && (dev.protocol === 'http:' || dev.protocol === 'https:') &&
    ['localhost', '127.0.0.1', '[::1]'].includes(dev.hostname) &&
    !dev.username && !dev.password && !dev.search && !dev.hash
  ) return dev.origin + dev.pathname;
  return pathToFileURL(file).href;
}

// 与 BatchJournal 的目录名、randomUUID() 版本号和项目组成员编号保持一致。
const GROUP_ID = /^[A-Za-z0-9_-]{1,100}$/;
const REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MEMBER_ID = /^[A-Za-z0-9_-]{1,40}$/;

function validSkipList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_GROUP_MEMBERS || Object.keys(value).length !== value.length) return false;
  const seen = new Set<string>();
  for (const pid of value) {
    if (typeof pid !== 'string' || !MEMBER_ID.test(pid) || seen.has(pid)) return false;
    seen.add(pid);
  }
  return true;
}

function parseCommand(raw: unknown): RecoveryCommand {
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new Error('断点操作格式不正确');
  }
  const keys = Reflect.ownKeys(raw);
  const exactly = (...fields: string[]) => keys.length === fields.length && fields.every((field) => keys.includes(field));
  const { action, revision, confirmed, skipUncertain } = raw as Record<string, unknown>;
  if (action === 'inspect' && exactly('action')) return { action };
  if (confirmed === true && typeof revision === 'string' && REVISION.test(revision)) {
    if (action === 'discard' && exactly('action', 'revision', 'confirmed')) return { action, revision, confirmed };
    if (action === 'resume' && exactly('action', 'revision', 'confirmed', 'skipUncertain') && validSkipList(skipUncertain)) {
      return { action, revision, confirmed, skipUncertain };
    }
  }
  throw new Error('断点操作无效，请重新查看并确认');
}

/** 只在桌面主窗口的当前主框架放行；版本是否仍有效、跳过的是否恰为不确定成员由服务核对。 */
export function recoveryHandler(
  getWindow: () => BrowserWindow | null,
  rendererUrl: string,
  recover: NonNullable<CollabBridge['recovery']>,
) {
  return async ({ sender, senderFrame }: IpcMainInvokeEvent, ...args: unknown[]) => {
    const win = getWindow();
    if (
      !win || win.isDestroyed() || sender !== win.webContents || sender.isDestroyed() ||
      !senderFrame || senderFrame !== sender.mainFrame || senderFrame.detached ||
      senderFrame.url.split('#', 1)[0] !== rendererUrl || sender.getURL().split('#', 1)[0] !== rendererUrl
    ) throw new Error('仅允许桌面主窗口操作断点');

    const [id, command] = args;
    if (args.length !== 2 || typeof id !== 'string' || !GROUP_ID.test(id)) throw new Error('断点请求或项目组编号无效');
    return recover(id, parseCommand(command));
  };
}
