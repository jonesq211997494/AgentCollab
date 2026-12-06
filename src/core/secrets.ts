// 「登录与 API」里设置的环境变量（API Key、Token、接口地址等）。
// 值加密后存在 <数据目录>/secrets.json（权限 600），只在检测、运行、登录对应的 agent 时解密，作为环境变量传给它的进程，
// 不写进 settings.json，也不回传给界面（界面上只显示末尾几位）。
// 桌面版用 Electron 的 safeStorage 加密（系统钥匙串）；网页调试模式和自动化测试没有钥匙串，存的是明文（界面上会写明）。
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSecretName } from '../shared/agents';
import type { AgentId, SecretVar } from '../shared/types';

export interface SecretBox {
  /** keychain：系统钥匙串加密；basic：只做了简单混淆（Linux 上没有可用的钥匙串）；plain：不加密 */
  readonly storage: 'keychain' | 'basic' | 'plain';
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

export const plainBox: SecretBox = {
  storage: 'plain',
  encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
  decrypt: (s) => Buffer.from(s, 'base64').toString('utf8'),
};

interface Stored {
  /** 加密后的值（base64） */
  v: string;
  /** 用哪种方式加密的；和现在的方式对不上就解不开 */
  s: SecretBox['storage'];
}

interface SecretFile {
  version: 1;
  agents: Record<string, Record<string, Stored>>;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 这些变量决定程序从哪里加载、怎么启动，改了会让 agent 跑到别的程序上去，不让在这里设置 */
const BLOCKED = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'NODE_OPTIONS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PYTHONPATH',
  'PYTHONSTARTUP',
]);
const MAX_VALUE = 16_384;
const MAX_VARS = 40;

export function checkSecretName(name: string): void {
  if (!NAME.test(name) || name.length > 100) throw new Error(`环境变量名不合法：${name.slice(0, 100)}（只能用字母、数字和下划线，不能以数字开头）`);
  if (BLOCKED.has(name.toUpperCase())) throw new Error(`${name} 会改变程序从哪里加载，不能在这里设置`);
}

function checkSecretValue(name: string, value: string): void {
  if (value.length > MAX_VALUE) throw new Error(`${name} 太长了`);
  if (/[\0\r\n]/.test(value)) throw new Error(`${name} 的值里不能有换行`);
}

/** 界面上显示的样子：密钥类的只露出末尾 4 位（太短的一位也不露），其他的显示全文 */
export function maskValue(name: string, value: string): { hint: string; secret: boolean } {
  const secret = isSecretName(name);
  if (!secret) return { hint: value.length > 160 ? `${value.slice(0, 157)}…` : value, secret };
  return { hint: value.length >= 16 ? `已设置 · 末尾 ${value.slice(-4)}` : '已设置', secret };
}

export class SecretStore {
  private data: SecretFile = { version: 1, agents: {} };
  private loaded?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    /** 用的时候才拿（Electron 的 safeStorage 要等应用就绪） */
    private readonly box: () => SecretBox,
  ) {}

  private get file(): string {
    return join(this.dataDir, 'secrets.json');
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<SecretFile>;
        const agents: SecretFile['agents'] = {};
        for (const [id, vars] of Object.entries(raw.agents ?? {})) {
          const out: Record<string, Stored> = {};
          for (const [k, v] of Object.entries(vars ?? {})) {
            if (NAME.test(k) && v && typeof v.v === 'string' && (v.s === 'keychain' || v.s === 'basic' || v.s === 'plain')) out[k] = { v: v.v, s: v.s };
          }
          if (Object.keys(out).length) agents[id] = out;
        }
        this.data = { version: 1, agents };
      } catch {
        /* 还没有设置过 */
      }
    })();
    return this.loaded;
  }

  get storage(): SecretBox['storage'] {
    try {
      return this.box().storage;
    } catch {
      return 'plain';
    }
  }

  private open(item: Stored): string | undefined {
    try {
      const box = this.box();
      if (item.s !== box.storage && !(item.s !== 'plain' && box.storage !== 'plain')) return undefined;
      return box.decrypt(item.v);
    } catch {
      return undefined;
    }
  }

  /** 解密后的值；解不开的跳过（比如在桌面版里保存、在网页调试模式里读） */
  values(id: AgentId): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, item] of Object.entries(this.data.agents[id] ?? {})) {
      const v = this.open(item);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  list(id: AgentId): SecretVar[] {
    return Object.entries(this.data.agents[id] ?? {})
      .map(([name, item]): SecretVar => {
        const v = this.open(item);
        if (v === undefined) return { name, hint: '解不开：可能是在桌面版和网页调试模式之间换过，请重新填写', secret: isSecretName(name), unreadable: true };
        return { name, ...maskValue(name, v) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 有没有设置过密钥类的变量（API Key、Token 等） */
  hasSecrets(id: AgentId): boolean {
    return Object.keys(this.data.agents[id] ?? {}).some(isSecretName);
  }

  /** 设置或删除（null 或空字符串）；先全部检查一遍，有问题就一个都不改 */
  async update(id: AgentId, patch: Record<string, string | null>): Promise<void> {
    const entries = Object.entries(patch ?? {});
    for (const [k, v] of entries) {
      checkSecretName(k);
      if (v !== null && typeof v !== 'string') throw new Error(`${k} 的值必须是文字`);
      if (v) checkSecretValue(k, v);
    }
    const box = this.box();
    const cur = { ...(this.data.agents[id] ?? {}) };
    for (const [k, v] of entries) {
      if (v === null || v === '') delete cur[k];
      else cur[k] = { v: box.encrypt(v), s: box.storage };
    }
    if (Object.keys(cur).length > MAX_VARS) throw new Error(`一个 agent 最多设置 ${MAX_VARS} 个环境变量`);
    const agents = { ...this.data.agents };
    if (Object.keys(cur).length) agents[id] = cur;
    else delete agents[id];
    this.data = { version: 1, agents };
    await this.save();
  }

  async remove(id: AgentId): Promise<void> {
    if (!this.data.agents[id]) return;
    const agents = { ...this.data.agents };
    delete agents[id];
    this.data = { version: 1, agents };
    await this.save();
  }

  /** 这些 agent 的密钥类的值（运行时从时间线上抹掉，防止 agent 把它打印出来） */
  secretValues(ids: AgentId[]): string[] {
    const out = new Set<string>();
    for (const id of ids) {
      for (const [k, v] of Object.entries(this.values(id))) if (isSecretName(k) && v.length >= 6) out.add(v);
    }
    return [...out].sort((a, b) => b.length - a.length);
  }

  /** 写入排队进行；先写临时文件再改名，权限 600 */
  private save(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, snapshot, { mode: 0o600 });
        await rename(tmp, this.file);
        await chmod(this.file, 0o600).catch(() => undefined);
      });
    return this.writing;
  }
}

/** 把字符串里出现的密钥换成 *** */
export function redactText(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join('***');
  return out;
}

/** 递归处理对象里的所有字符串（事件、错误信息） */
export function redactDeep<T>(value: T, secrets: string[]): T {
  if (!secrets.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactText(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
