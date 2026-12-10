import { lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkspaceRule } from '../../shared/workbench';

type RuleMeta = Pick<WorkspaceRule, 'path' | 'source'>;
const slash = (s: string) => s.replace(/\\/g, '/').replace(/^\.\//, '');

function scalar(s: string): string {
  s = s.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

export function parseRuleMarkdown(raw: string, meta: RuleMeta): WorkspaceRule {
  const lines = raw.replace(/^﻿/, '').split(/\r?\n/);
  const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((s, i) => i > 0 && s.trimEnd() === '---') : -1;
  let description = '', alwaysApply = false, inGlobs = false;
  const globs: string[] = [];
  for (const line of lines.slice(1, Math.max(1, end))) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (inGlobs && item) { globs.push(scalar(item[1])); continue; }
    const key = /^(\w+):\s*(.*?)\s*$/.exec(line);
    inGlobs = key?.[1] === 'globs';
    if (!key) continue;
    if (key[1] === 'description') description = scalar(key[2]);
    if (key[1] === 'alwaysApply') alwaysApply = scalar(key[2]).toLowerCase() === 'true';
    if (inGlobs && key[2]) {
      const value = scalar(key[2]).replace(/^\[(.*)\]$/, '$1');
      globs.push(...value.split(/,(?![^{}]*\})/).map(scalar).filter(Boolean));
    }
  }
  const file = path.posix.basename(slash(meta.path));
  return { ...meta, id: `${meta.source}:${file}`, name: file.replace(/\.mdc?$/i, ''), description,
    globs, alwaysApply, body: lines.slice(end + 1).join('\n').trim(), matched: alwaysApply };
}

// Match literal spans, segment wildcards, globstars and brace alternatives; escape all other regex syntax.
export function matchGlob(pattern: string, relPath: string): boolean {
  function compile(s: string): string {
    return s.replace(/\{([^{}]*,[^{}]*)\}|\*\*\/|\*\*|\*|\?|[\\^$.[\]{}()+|]/g, (token, choices?: string) => {
      if (choices !== undefined) return '(?:' + choices.split(',').map(compile).join('|') + ')';
      if (token === '**/') return '(?:[^/]+/)*';
      if (token === '**') return '.*';
      if (token === '*') return '[^/]*';
      if (token === '?') return '[^/]';
      return '\\' + token;
    });
  }
  return new RegExp('^' + compile(slash(pattern)) + '$', 'u').test(slash(relPath));
}

// Helpers are shared by both workbench writers. Never traverse a workspace-controlled symlink/junction.
export async function workspaceSubdir(cwd: string, parts: readonly string[], create = false): Promise<string> {
  let dir = await realpath(cwd);
  for (const part of parts) {
    validateLeaf(part);
    dir = path.join(dir, part);
    if (create) await mkdir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    if (!(await lstat(dir)).isDirectory()) throw new Error(`这里不是普通文件夹（可能是链接），为了安全不往里写：${dir}`);
  }
  return dir;
}
export function validateLeaf(name: string): void {
  if (!name || /^[. ]+$/.test(name) || /[. ]$/.test(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error(`文件名不能用：${name || '（空）'}`);
  }
}
export async function writeWorkspaceFile(dir: string, name: string, content: string): Promise<string> {
  validateLeaf(name);
  const dest = path.join(dir, name), temp = path.join(dir, `.tmp-${randomUUID()}`);
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, dest); } finally { await rm(temp, { force: true }); }
  return dest;
}

export async function loadWorkspaceRules(cwd: string, activePaths: string[] = []): Promise<WorkspaceRule[]> {
  const active = activePaths.map(p => path.isAbsolute(p) ? path.relative(cwd, p) : p);
  const rules: WorkspaceRule[] = [];
  for (const source of ['agentcollab', 'cursor'] as const) {
    let dir: string;
    try { dir = await workspaceSubdir(cwd, [`.${source}`, 'rules']); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    const entries = await readdir(dir, { withFileTypes: true });
    const files = entries.filter(e => e.isFile() && (source === 'cursor' ? /\.mdc?$/i : /\.md$/i).test(e.name));
    for (const name of files.map(e => e.name).sort()) {
      const file = path.join(dir, name);
      const rule = parseRuleMarkdown(await readFile(file, 'utf8'), { path: file, source });
      rule.matched = rule.alwaysApply || rule.globs.some(g => active.some(p => matchGlob(g, p)));
      rules.push(rule);
    }
  }
  return rules;
}
function ruleFilename(name: string): string {
  const stem = name.trim().replace(/\.md$/i, '');
  validateLeaf(stem);
  return `${stem}.md`;
}
export async function saveWorkspaceRule(cwd: string, input: Pick<WorkspaceRule, 'name' | 'description' | 'globs' | 'alwaysApply' | 'body'>): Promise<WorkspaceRule> {
  const name = ruleFilename(input.name);
  const dir = await workspaceSubdir(cwd, ['.agentcollab', 'rules'], true);
  const raw = ['---', `description: ${JSON.stringify(input.description)}`, input.globs.length ? 'globs:' : 'globs: []',
    ...input.globs.map(g => `  - ${JSON.stringify(g)}`), `alwaysApply: ${input.alwaysApply}`, '---', '', input.body.trim(), ''].join('\n');
  const file = await writeWorkspaceFile(dir, name, raw);
  return parseRuleMarkdown(raw, { path: file, source: 'agentcollab' });
}
export async function deleteWorkspaceRule(cwd: string, name: string): Promise<void> {
  const file = ruleFilename(name);
  await unlink(path.join(await workspaceSubdir(cwd, ['.agentcollab', 'rules']), file));
}
export function formatRulesForPrompt(rules: WorkspaceRule[], maxChars = 8000): string {
  const blocks = rules.filter(r => r.matched && r.body).map(r => `### ${r.name}\n${r.body}`);
  return blocks.length ? `项目规则\n${blocks.join('\n\n')}`.slice(0, Math.max(0, maxChars)) : '';
}
