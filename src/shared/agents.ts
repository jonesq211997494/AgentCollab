import { joinArgs } from './args';
import type { AgentId, ApiField, BuiltinAgentId, CustomAgentDef, NativeAgentId } from './types';

export interface AgentMeta {
  id: AgentId;
  name: string;
  vendor: string;
  /** 头像上显示的缩写 */
  short: string;
  color: string;
  command: string;
  install: string;
  login: string;
  docs: string;
  modelHint: string;
  /** 头像图标（data: URL） */
  icon?: string;
  /** 你添加的 ACP / 命令行 agent 的类型；原生适配的和 mock 为空 */
  custom?: 'acp' | 'cli';
}

/** 原生适配的三家用 npm 一键安装时装的包 */
export const NATIVE_PACKAGES: Record<NativeAgentId, string> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
};

/**
 * 原生适配的三家在 AgentCollab 里登录的方式。
 * args：运行它自己的登录命令（不需要终端：输出和链接显示在对话框里，授权码也在对话框里粘贴）；
 * acp：Gemini CLI 没有单独的登录命令，用 gemini --acp 的 authenticate 请求发起，它会自己打开浏览器。
 * desktop：照常运行登录命令，但授权页交给 Claude 桌面端打开（装了桌面端才有这一项，见 core/desktop.ts）。
 */
export interface NativeLogin {
  id: string;
  name: string;
  description: string;
  args?: string[];
  acp?: { args: string[]; methodId: string };
  desktop?: boolean;
}

export const NATIVE_LOGINS: Record<NativeAgentId, NativeLogin[]> = {
  claude: [
    {
      id: 'desktop',
      name: '用 Claude 桌面端授权',
      description: '把授权页交给已经登录的 Claude 桌面端，点「授权」、把授权码粘贴回来就好。桌面端没出授权页的话，可以改在浏览器里授权',
      args: ['auth', 'login', '--claudeai'],
      desktop: true,
    },
    { id: 'claudeai', name: 'Claude 订阅账号', description: 'Pro、Max、Team 等订阅（claude.ai 账号）', args: ['auth', 'login', '--claudeai'] },
    { id: 'console', name: 'Anthropic Console 账号', description: '按 API 用量计费的 Console 账号', args: ['auth', 'login', '--console'] },
  ],
  codex: [
    { id: 'chatgpt', name: 'ChatGPT 账号', description: '在浏览器里登录 ChatGPT（Plus、Pro、Team 等）', args: ['login'] },
    { id: 'device', name: 'ChatGPT 账号（设备码）', description: '浏览器打不开本机的回调地址时用：在网页上输入显示的设备码', args: ['login', '--device-auth'] },
  ],
  gemini: [{ id: 'oauth-personal', name: 'Google 账号', description: '在浏览器里用 Google 账号登录', acp: { args: ['--acp'], methodId: 'oauth-personal' } }],
};

/** 在终端里自己登录时运行的命令（Gemini CLI 是直接运行它，在首次启动的界面里选登录方式） */
export const NATIVE_TERMINAL_LOGIN: Record<NativeAgentId, string[]> = {
  claude: ['auth', 'login'],
  codex: ['login'],
  gemini: [],
};

/** 退出登录的命令（Gemini CLI 没有） */
export const NATIVE_LOGOUT: Partial<Record<NativeAgentId, string[]>> = {
  claude: ['auth', 'logout'],
  codex: ['logout'],
};

/**
 * 分账号用的环境变量：每个账号一个配置目录，登录信息、会话记录都存在里面（各家 CLI 自己认的变量）。
 * Gemini CLI 的是「家目录」，它的文件在这个目录下的 .gemini 里。
 */
export const ACCOUNT_DIR_VAR: Record<NativeAgentId, string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  gemini: 'GEMINI_CLI_HOME',
};

/** 新建账号时可以从默认账号带过去的个人设置（不带登录信息和会话记录）；gemini 的在 .gemini 下面 */
export const ACCOUNT_SHARED_FILES: Record<NativeAgentId, string[]> = {
  claude: ['settings.json', 'CLAUDE.md', 'agents', 'commands', 'skills', 'output-styles'],
  codex: ['config.toml', 'AGENTS.md', 'prompts'],
  gemini: ['settings.json', 'GEMINI.md', 'commands'],
};

/** 「登录与 API」里预置的环境变量。都是各家 CLI 自己认的变量，AgentCollab 只负责在运行时传给它 */
export const NATIVE_API_FIELDS: Record<NativeAgentId, ApiField[]> = {
  claude: [
    {
      name: 'ANTHROPIC_BASE_URL',
      label: '接口地址',
      placeholder: '留空用官方接口',
      secret: false,
      help: '用第三方的 Anthropic 兼容接口时填，例如 https://example.com/anthropic',
    },
    { name: 'ANTHROPIC_API_KEY', label: 'API Key', placeholder: 'sk-ant-…', secret: true, help: 'Anthropic Console 里创建的 API Key' },
    {
      name: 'ANTHROPIC_AUTH_TOKEN',
      label: 'Auth Token',
      placeholder: '第三方接口给的令牌',
      secret: true,
      help: '以 Authorization: Bearer 的方式发送，第三方兼容接口一般用这个',
    },
  ],
  codex: [
    {
      name: 'OPENAI_BASE_URL',
      label: '接口地址',
      placeholder: '留空用官方接口',
      secret: false,
      help: '用 OpenAI 兼容的第三方接口时填（要支持 Responses API）',
    },
    { name: 'CODEX_API_KEY', label: 'API Key', placeholder: 'sk-…', secret: true, help: 'OpenAI 的 API Key' },
  ],
  gemini: [
    {
      name: 'GEMINI_API_KEY',
      label: 'API Key',
      placeholder: 'AIza…',
      secret: true,
      help: 'Google AI Studio 的 API Key。已经用 Google 账号登录过的，Gemini CLI 会优先用账号',
    },
  ],
};

/** 变量名看起来是密钥（界面上只显示末尾几位） */
export function isSecretName(name: string): boolean {
  return /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i.test(name) && !/_URL$|_HOST$|_MODEL$/i.test(name);
}

export const BUILTIN_AGENTS: Record<BuiltinAgentId, AgentMeta> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    short: 'Cl',
    color: '#d97757',
    command: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code',
    login: 'claude auth login',
    docs: 'https://docs.claude.com/en/docs/claude-code/overview',
    modelHint: '如 opus、sonnet，留空用默认',
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    vendor: 'OpenAI',
    short: 'Cx',
    color: '#10a37f',
    command: 'codex',
    install: 'npm install -g @openai/codex',
    login: 'codex login',
    docs: 'https://developers.openai.com/codex',
    modelHint: '留空用 Codex 默认模型',
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    vendor: 'Google',
    short: 'Ge',
    color: '#4f7cf7',
    command: 'gemini',
    install: 'npm install -g @google/gemini-cli',
    login: 'gemini（首次运行时选择登录方式）',
    docs: 'https://geminicli.com/docs',
    modelHint: '如 pro、flash，留空为 auto',
  },
  mock: {
    id: 'mock',
    name: '演示 Agent',
    vendor: '内置',
    short: 'Mo',
    color: '#8a8f98',
    command: '',
    install: '内置，无需安装',
    login: '无需登录',
    docs: '',
    modelHint: '',
  },
};

export function isBuiltinAgent(id: AgentId): id is BuiltinAgentId {
  return Object.prototype.hasOwnProperty.call(BUILTIN_AGENTS, id);
}

export function isNativeAgent(id: unknown): id is NativeAgentId {
  return id === 'claude' || id === 'codex' || id === 'gemini';
}

const PALETTE = ['#7c5cd6', '#c2558f', '#2f9e8f', '#c9832a', '#3b82c4', '#8f6b3e', '#5a9e3a', '#c2453f', '#6b7bd6', '#b0632f'];

/** 按编号挑一个固定的头像颜色 */
export function agentColor(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** 头像上的缩写：两个词取首字母（Qwen Code → QC），一个词取前两个字母（OpenCode → Op），中文取第一个字 */
export function agentInitials(name: string): string {
  const s = name.trim();
  if (!s) return '?';
  const first = [...s][0];
  if (/[^\x00-\x7f]/.test(first)) return first;
  const words = s.split(/[\s\-_.:/]+/).filter((w) => /^[A-Za-z0-9]/.test(w));
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const w = words[0] ?? s;
  return w[0].toUpperCase() + (w[1] ?? '').toLowerCase();
}

export function customAgentMeta(def: CustomAgentDef): AgentMeta {
  const via = def.registry ? { npx: 'npx', uvx: 'uvx', binary: '下载的程序', local: '本机程序' }[def.registry.via] : '';
  return {
    id: def.id,
    name: def.name,
    vendor: def.kind === 'acp' ? (def.registry ? `ACP · ${via}` : 'ACP') : '命令行',
    short: agentInitials(def.name),
    color: agentColor(def.id),
    command: [def.command, joinArgs(def.args)].filter(Boolean).join(' '),
    install: def.registry ? `从 ACP 目录添加（${def.registry.id}${def.registry.version ? ` ${def.registry.version}` : ''}）` : '',
    login: def.login ?? '',
    docs: def.website ?? '',
    modelHint: def.kind === 'cli' && !def.modelArgs?.length ? '没有配置模型参数' : '留空用 agent 默认模型',
    icon: def.icon,
    custom: def.kind,
  };
}

/**
 * 任何 agent 的显示信息：原生适配的和 mock 直接给（没添加也给，旧记录里要显示名字）；你添加的从定义里算；
 * 找不到（比如记录里的 agent 后来被删了）时，用 fallbackName（记录里存的名称）或编号本身。
 */
export function agentMeta(id: AgentId, custom?: CustomAgentDef[] | null, fallbackName?: string): AgentMeta {
  if (isBuiltinAgent(id)) return BUILTIN_AGENTS[id];
  const def = custom?.find((d) => d.id === id);
  if (def) return customAgentMeta(def);
  const name = fallbackName || id;
  return {
    id,
    name,
    vendor: '已删除的 agent',
    short: agentInitials(name),
    color: '#8a8f98',
    command: '',
    install: '',
    login: '',
    docs: '',
    modelHint: '',
  };
}

export const PERMISSION_LABELS: Record<string, string> = {
  read: '只读',
  edit: '可改文件',
  full: '完全自主',
};

export const PERMISSION_HELP: Record<string, string> = {
  read: '只能阅读代码和运行只读命令，不会修改任何文件',
  edit: '可以修改工作目录中的文件；执行命令受 CLI 自身沙箱/审批策略限制（ACP 方式接入的 agent 只能运行只读命令和验证命令）',
  full: '跳过所有确认与沙箱，可执行任意命令。仅在可信、可回滚的环境中使用',
};
