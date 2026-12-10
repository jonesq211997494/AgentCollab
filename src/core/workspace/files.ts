import { createHash, randomUUID } from 'node:crypto';
import { mkdir, opendir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILTIN_SLASH_PROMPTS } from '../../shared/workbench';
import type { AttachmentUpload, SavedAttachment, SlashPromptTemplate, WorkspaceFileItem } from '../../shared/workbench';

const skip = new Set(['.git', 'node_modules', 'dist', 'out', 'build', 'release', '.next', 'target', '__pycache__', '.venv']);
const docs = /\.(?:md|markdown|tex|bib|txt|rst|docx|pdf|csv|org)$/i;

function score(value: string, q: string) {
  if (!q) return 1;
  value = value.toLowerCase();
  const index = value.indexOf(q);
  if (index >= 0) return (value === q ? 100 : index === 0 ? 80 : 60) + 1 / (1 + index);
  let pos = -1, first = 0;
  for (let i = 0; i < q.length; i++) {
    pos = value.indexOf(q[i], pos + 1);
    if (pos < 0) return 0;
    if (!i) first = pos;
  }
  return 10 + q.length / (pos - first + 1);
}
export async function listWorkspaceFiles(cwd: string, query = '', limit = 50): Promise<WorkspaceFileItem[]> {
  const q = query.trim().toLowerCase();
  const result: { item: WorkspaceFileItem; rank: number }[] = [];
  const dirs = [''];
  let visited = 0;
  for (let n = 0; n < dirs.length && visited < 4000; n++) {
    const dir = dirs[n];
    try {
      for await (const entry of await opendir(join(cwd, dir))) {
        if (++visited > 4000) break;
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (skip.has(entry.name.toLowerCase())) continue;
        if (entry.isDirectory()) { dirs.push(path); continue; }
        if (!entry.isFile()) continue;
        const rank = Math.max(score(entry.name, q) * 2, score(path, q));
        if (!rank) continue;
        try {
          const { size } = await stat(join(cwd, path));
          result.push({ rank, item: { path, name: entry.name, ext: extname(entry.name).toLowerCase(), size, isDoc: docs.test(entry.name) } });
        } catch { /* File disappeared during scan. */ }
      }
    } catch (err) { if (!dir) throw err; /* Skip unreadable subdirectories. */ }
  }
  return result.sort((a, b) => b.rank - a.rank || a.item.path.localeCompare(b.item.path)).slice(0, Math.max(0, limit)).map(x => x.item);
}

function prompt(text: string, name: string, source: 'claude' | 'project'): SlashPromptTemplate {
  text = text.replace(/^﻿/, '');
  const front = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const fields: Record<string, string> = {};
  for (const line of (front?.[1] ?? '').split(/\r?\n/)) {
    const m = /^(title|description|category):\s*(.*?)\s*$/.exec(line);
    if (m) fields[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const category = fields.category === 'coding' || fields.category === 'research' ? fields.category : 'custom';
  return { id: `${source}-${name}`, name, title: fields.title || name, description: fields.description ?? '', category, source, body: text.slice(front?.[0].length ?? 0).trim() };
}
export async function loadSlashPrompts(cwd?: string): Promise<SlashPromptTemplate[]> {
  const result = BUILTIN_SLASH_PROMPTS.map(x => ({ ...x }));
  if (!cwd) return result;
  const root = await realpath(cwd);
  for (const [source, folder] of [['project', '.agentcollab/prompts'], ['claude', '.claude/commands']] as const) {
    const dir = join(root, folder);
    const custom: SlashPromptTemplate[] = [];
    try {
      if (resolve(await realpath(dir)) !== dir) continue; // No symlink traversal outside the project.
      for await (const file of await opendir(dir)) {
        if (!file.isFile() || !/\.md$/i.test(file.name)) continue;
        const path = join(dir, file.name);
        if ((await stat(path)).size > 256 * 1024) continue;
        custom.push(prompt(await readFile(path, 'utf8'), basename(file.name, extname(file.name)), source));
        if (custom.length >= 200) break;
      }
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    result.push(...custom.sort((a, b) => a.name.localeCompare(b.name)));
  }
  return result;
}

const maxSize = 15 * 1024 * 1024;
export async function saveAttachment(dataDir: string, groupId: string, upload: AttachmentUpload): Promise<SavedAttachment> {
  const payload = upload.dataBase64.replace(/^data:[^,\r\n]{0,256};base64,/i, '');
  if (payload.length > Math.ceil(maxSize / 3) * 4) throw new Error('附件太大了：最多 15 MB');
  if (payload.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(payload) || /=.*[^=]|={3}/.test(payload)) throw new Error('附件内容读不出来（不是有效的 base64 数据）');
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length > maxSize) throw new Error('附件太大了：最多 15 MB');
  const name = win32.basename(upload.name).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').slice(0, 140).replace(/^[. ]+|[. ]+$/g, '') || 'attachment';
  const safeGroup = /^[a-z0-9_-]{1,100}$/i.test(groupId) && !/^(con|aux|prn|nul|com\d|lpt\d)$/i.test(groupId) ? groupId : `~${createHash('sha256').update(groupId).digest('hex').slice(0, 16)}`;
  const dir = resolve(dataDir, 'attachments', safeGroup);
  await mkdir(dir, { recursive: true });
  const id = randomUUID(), path = join(dir, `${id}-${name}`);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  return { id, name, path, mime: upload.mime, size: bytes.length, isImage: /^image\//i.test(upload.mime) };
}
export function formatAttachmentHint(attachments: SavedAttachment[]): string {
  if (!attachments.length) return '';
  return ['Attachments:', ...attachments.map(a => `- [${a.name.replace(/[\\\[\]]/g, '\\$&')}](<${pathToFileURL(a.path).href}>) (${a.size} bytes)`)].join('\n');
}
