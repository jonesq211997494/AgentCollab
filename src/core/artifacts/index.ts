import { createHash } from 'node:crypto';
import type { GroupEvent } from '../../shared/types';
import type { ArtifactKind, ExtractedArtifact, PreviewUrlHint } from '../../shared/workbench';
import { validateLeaf, workspaceSubdir, writeWorkspaceFile } from '../rules';

type Meta = Pick<ExtractedArtifact, 'turnId' | 'author'> & { createdAt?: number };
const formats = new Map<string, ArtifactKind>([['mermaid', 'mermaid'], ['html', 'html'], ['htm', 'html'], ['svg', 'svg'], ['latex', 'latex'], ['tex', 'latex'], ['math', 'latex']]);
const titles: Record<ArtifactKind, string> = { mermaid: 'Mermaid 流程图', html: 'HTML 预览', svg: 'SVG 图像', latex: 'LaTeX 公式', table: '对比表格', code: '代码', markdown: '文档' };
const extensions: Record<ArtifactKind, string> = { mermaid: '.mmd', html: '.html', svg: '.svg', latex: '.tex', table: '.md', markdown: '.md', code: '.txt' };
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/);
const row = (line: string | undefined) => !!line && /(?<!\\)\|/.test(line);

export function extractArtifactsFromText(text: string, meta: Meta = {}): ExtractedArtifact[] {
  const artifacts: ExtractedArtifact[] = [], lines = text.split(/\r?\n/);
  const createdAt = meta.createdAt ?? Date.now();
  let heading = '';
  const add = (kind: ArtifactKind, content: string, index: number, language?: string) => {
    if (!content.trim()) return;
    const id = createHash('sha256').update(JSON.stringify([meta.turnId, index, kind, content])).digest('hex').slice(0, 24);
    artifacts.push({ ...meta, id, kind, title: heading || titles[kind], language, content, createdAt });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[^\n]*$/.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
      let end = i + 1;
      while (end < lines.length && !close.test(lines[end])) end++;
      const lang = fence[2].toLowerCase(), kind = formats.get(lang);
      if (kind && end < lines.length) add(kind, lines.slice(i + 1, end).join('\n'), i, lang);
      i = end;
      continue;
    }
    const title = /^ {0,3}#{1,6}\s+(.+?)\s*$/.exec(line);
    if (title) { heading = title[1].replace(/\s+#+$/, '').trim(); continue; }
    if (line.trimStart().startsWith('$$')) {
      let end = i;
      if (!/^\$\$.*\$\$$/.test(line.trim())) {
        end++;
        while (end < lines.length && !lines[end].trimEnd().endsWith('$$') && !/^\s*(?:`{3,}|~{3,}|#{1,6}\s)/.test(lines[end])) end++;
      }
      if (lines[end]?.trimEnd().endsWith('$$')) {
        const equation = lines.slice(i, end + 1).join('\n').trim().slice(2, -2).trim();
        if (equation.length >= 20) add('latex', equation, i, 'latex');
        i = end;
      }
      continue;
    }
    if (row(line) && row(lines[i + 1])) {
      const divider = cells(lines[i + 1]);
      if (divider.length !== cells(line).length || !divider.every(s => /^:?-{3,}:?$/.test(s.trim()))) continue;
      let end = i + 2;
      while (row(lines[end])) end++;
      if (end >= i + 4) add('table', lines.slice(i, end).join('\n'), i, 'markdown');
      i = end - 1;
    }
  }
  return artifacts;
}

// Some imported transcripts use a flattened turn.text instead of GroupEvent's nested turn.event/text.
interface FlatText { type: 'turn.text'; turnId: string; pid?: string; author?: string; ts: number; text: string; delta?: boolean }
export function extractArtifactsFromEvents(events: GroupEvent[]): { artifacts: ExtractedArtifact[]; previewUrls: PreviewUrlHint[] } {
  const turns = new Map<string, { text: string; author?: string; createdAt: number }>();
  for (const e of events as (GroupEvent | FlatText)[]) {
    if (e.type !== 'turn.start' && e.type !== 'turn.end' && e.type !== 'turn.event' && e.type !== 'turn.text') continue;
    if (e.type === 'turn.event' && e.event.type !== 'text') continue;
    const turn = turns.get(e.turnId) ?? { text: '', author: e.pid, createdAt: e.ts };
    if (e.type === 'turn.start') turn.author = e.agentName || e.pid;
    else if (e.type === 'turn.end') { if (e.text) turn.text = e.text; }
    else {
      const chunk = e.type === 'turn.text' ? e : e.event;
      if (chunk.type !== 'text' && chunk.type !== 'turn.text') continue;
      if (chunk.type === 'turn.text' && chunk.author) turn.author = chunk.author;
      turn.text += (chunk.delta || !turn.text ? '' : '\n') + chunk.text;
    }
    turns.set(e.turnId, turn);
  }
  const artifacts: ExtractedArtifact[] = [], hints = new Map<string, PreviewUrlHint>();
  for (const [turnId, { text, author, createdAt }] of turns) {
    artifacts.push(...extractArtifactsFromText(text, { turnId, author, createdAt }));
    for (const m of text.matchAll(/\bhttp:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s<>"'`\])}]*/gi)) {
      const raw = m[0].replace(/[.,;!?，。；！]+$/u, '');
      let url: URL;
      try { url = new URL(raw); } catch { continue; }
      if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password) continue;
      if (!hints.has(url.href)) hints.set(url.href, { url: raw, turnId, detectedAt: createdAt });
    }
  }
  return { artifacts, previewUrls: [...hints.values()] };
}

export async function saveArtifactToFile(cwd: string, artifact: ExtractedArtifact, filename?: string): Promise<string> {
  const ext = extensions[artifact.kind];
  if (!ext) throw new Error('不支持的产物类型');
  const stem = filename ?? artifact.id;
  validateLeaf(stem);
  const name = stem.toLowerCase().endsWith(ext) ? stem : stem + ext;
  const dir = await workspaceSubdir(cwd, ['.agentcollab', 'artifacts'], true);
  return writeWorkspaceFile(dir, name, artifact.content);
}
