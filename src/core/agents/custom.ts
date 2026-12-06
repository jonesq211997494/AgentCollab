// 自定义 agent：校验你填写的定义，按类型创建对应的驱动。
import { isBuiltinAgent } from '../../shared/agents';
import type { CustomAgentDef, CustomAgentInput, PermissionLevel } from '../../shared/types';
import { createAcpDriver } from './acp';
import { createTemplateDriver } from './custom-cli';
import type { AgentDriver } from './types';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
};

function argList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((a) => typeof a !== 'string')) throw new Error(`${what}格式不对`);
  if (v.length > 100) throw new Error(`${what}太多了`);
  return v as string[];
}

function envMap(v: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(obj(v))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`环境变量名不合法：${k}`);
    if (typeof val !== 'string') throw new Error(`环境变量 ${k} 的值必须是文字`);
    out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 检查并整理界面提交的定义；有问题直接抛出中文说明 */
export function normalizeCustomAgent(input: unknown): CustomAgentInput {
  const i = obj(input);
  const name = text(i.name, 40);
  if (!name) throw new Error('请填写名称');
  const kind = i.kind === 'cli' ? 'cli' : i.kind === 'acp' ? 'acp' : undefined;
  if (!kind) throw new Error('请选择接入方式（ACP 或普通命令行）');
  const command = text(i.command, 1000);
  if (!command) throw new Error('请填写启动命令');
  const def: CustomAgentInput = { name, kind, command, args: argList(i.args, '参数') };
  const env = envMap(i.env);
  if (env) def.env = env;
  const description = text(i.description, 600);
  if (description) def.description = description;
  const website = text(i.website, 500);
  if (website) {
    if (!/^https?:\/\//i.test(website)) throw new Error('主页地址要以 http:// 或 https:// 开头');
    def.website = website;
  }
  const login = text(i.login, 500);
  if (login) def.login = login;
  const icon = typeof i.icon === 'string' ? i.icon : undefined;
  if (icon && /^data:image\/(svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(icon) && icon.length < 200_000) def.icon = icon;

  if (kind === 'cli') {
    def.promptVia = i.promptVia === 'arg' ? 'arg' : 'stdin';
    def.output = i.output === 'json' ? 'json' : 'text';
    const resultPath = text(i.resultPath, 200);
    if (def.output === 'json' && resultPath) def.resultPath = resultPath;
    const permArgs: Partial<Record<PermissionLevel, string[]>> = {};
    const rawPerm = obj(i.permArgs);
    for (const level of ['read', 'edit', 'full'] as PermissionLevel[]) {
      const list = argList(rawPerm[level], '权限参数');
      if (list.length) permArgs[level] = list;
    }
    if (Object.keys(permArgs).length) def.permArgs = permArgs;
    const modelArgs = argList(i.modelArgs, '模型参数');
    if (modelArgs.length) def.modelArgs = modelArgs;
  }
  return def;
}

/** 由名称生成编号：x-qwen-code；重名时加 -2、-3 */
export function newCustomId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug =
    base
      .toLowerCase()
      .replace(/^x-/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'agent';
  const first = `x-${slug}`;
  if (!used.has(first) && !isBuiltinAgent(first)) return first;
  for (let n = 2; ; n++) {
    const id = `x-${slug}-${n}`;
    if (!used.has(id)) return id;
  }
}

export function customDriver(def: CustomAgentDef): AgentDriver {
  return def.kind === 'acp' ? createAcpDriver(def) : createTemplateDriver(def);
}
