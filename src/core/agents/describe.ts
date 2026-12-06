// 把各 CLI 的工具调用翻译成统一、易读的中文标题。
import type { ToolKind } from '../../shared/types';

export interface ToolInfo {
  name: string;
  kind: ToolKind;
  title: string;
}

export function oneLine(s: unknown, max = 120): string {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function shortPath(p: unknown): string {
  const s = String(p ?? '');
  return s.length > 64 ? `…${s.slice(-61)}` : s;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

export function describeClaudeTool(name: string, input: unknown): ToolInfo {
  const i = obj(input);
  switch (name) {
    case 'Read':
      return { name, kind: 'read', title: `读取 ${shortPath(i.file_path)}` };
    case 'Write':
      return { name, kind: 'edit', title: `写入 ${shortPath(i.file_path)}` };
    case 'Edit':
    case 'MultiEdit':
      return { name, kind: 'edit', title: `编辑 ${shortPath(i.file_path)}` };
    case 'NotebookEdit':
      return { name, kind: 'edit', title: `编辑笔记本 ${shortPath(i.notebook_path)}` };
    case 'Bash':
    case 'PowerShell':
      return { name, kind: 'shell', title: `$ ${oneLine(i.command)}` };
    case 'Grep':
      return { name, kind: 'search', title: `搜索 “${oneLine(i.pattern, 60)}”${i.path ? ` · ${shortPath(i.path)}` : ''}` };
    case 'Glob':
      return { name, kind: 'search', title: `查找文件 ${oneLine(i.pattern, 80)}` };
    case 'LS':
      return { name, kind: 'read', title: `列出目录 ${shortPath(i.path)}` };
    case 'WebFetch':
      return { name, kind: 'web', title: `访问 ${oneLine(i.url, 80)}` };
    case 'WebSearch':
      return { name, kind: 'web', title: `网页搜索 “${oneLine(i.query, 60)}”` };
    case 'TodoWrite':
      return { name, kind: 'plan', title: `更新待办（${Array.isArray(i.todos) ? i.todos.length : 0} 项）` };
    case 'Task':
    case 'Agent':
      return { name, kind: 'agent', title: `子代理：${oneLine(i.description ?? i.prompt, 60)}` };
    default:
      if (name.startsWith('mcp__')) return { name, kind: 'mcp', title: `MCP ${name.slice(5).replace('__', '.')}` };
      return { name, kind: 'other', title: `${name} ${oneLine(JSON.stringify(i), 80)}` };
  }
}

export function describeGeminiTool(name: string, params: unknown): ToolInfo {
  const p = obj(params);
  const n = (name || '').toLowerCase();
  const path = p.file_path ?? p.absolute_path ?? p.path ?? p.dir_path ?? '';
  let kind: ToolKind = 'other';
  let title = `${name} ${oneLine(JSON.stringify(p), 80)}`;
  if (n.includes('shell')) [kind, title] = ['shell', `$ ${oneLine(p.command)}`];
  else if (n === 'write_file') [kind, title] = ['edit', `写入 ${shortPath(path)}`];
  else if (n === 'replace' || n.includes('edit')) [kind, title] = ['edit', `编辑 ${shortPath(path)}`];
  else if (n.includes('read_many')) [kind, title] = ['read', `读取多个文件 ${oneLine(JSON.stringify(p.paths ?? p.include ?? ''), 60)}`];
  else if (n.includes('read')) [kind, title] = ['read', `读取 ${shortPath(path)}`];
  else if (n.includes('list')) [kind, title] = ['read', `列出目录 ${shortPath(path)}`];
  else if (n.includes('glob')) [kind, title] = ['search', `查找文件 ${oneLine(p.pattern, 80)}`];
  else if (n.includes('grep') || n.includes('search_file')) [kind, title] = ['search', `搜索 “${oneLine(p.pattern, 60)}”`];
  else if (n.includes('web_fetch')) [kind, title] = ['web', `访问 ${oneLine(p.url ?? p.prompt, 80)}`];
  else if (n.includes('search')) [kind, title] = ['web', `网页搜索 “${oneLine(p.query, 60)}”`];
  else if (n.includes('todo') || n.includes('tracker')) [kind, title] = ['plan', '更新待办'];
  else if (n.startsWith('mcp_')) kind = 'mcp';
  return { name, kind, title };
}

/** codex 的命令通常形如 /bin/bash -lc 'ls -la'，去掉外层 shell 包装方便阅读 */
export function cleanShellCommand(cmd: unknown): string {
  // Codex 记的是 ["bash", "-lc", "命令"]：只显示命令
  if (Array.isArray(cmd) && cmd.length === 3 && /^(?:\S*\/)?(?:ba|z)?sh$/.test(String(cmd[0])) && /^-l?c$/.test(String(cmd[1]))) {
    const inner = String(cmd[2]).trim();
    const q = /^(['"])([\s\S]*)\1$/.exec(inner);
    return oneLine(q ? q[2] : inner);
  }
  const s = Array.isArray(cmd) ? cmd.join(' ') : String(cmd ?? '');
  const m = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(s.trim());
  return oneLine(m ? m[2] : s);
}
