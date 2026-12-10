import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { DocIndexStats, DocSearchHit, DocSearchResult } from '../../shared/workbench';

const formats = new Set('.md .markdown .txt .tex .bib .rst .csv .json .docx .pdf'.split(' '));
const ignored = new Set(['.git', 'node_modules', 'dist', 'out', 'build', 'release']);
const xmlLimit = 4 * 1024 * 1024;

/** Use central sizes/offsets: Office ZIPs can put sizes in a trailing data descriptor. */
export function extractDocxText(buf: Buffer): string {
  try {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (end < 0 || end + 22 > buf.length) return '';
    let pos = buf.readUInt32LE(end + 16);
    for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
      if (buf.readUInt32LE(pos) !== 0x02014b50) return '';
      const nameLen = buf.readUInt16LE(pos + 28);
      const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
      if (name === 'word/document.xml') {
        const method = buf.readUInt16LE(pos + 10), size = buf.readUInt32LE(pos + 20);
        if (buf.readUInt16LE(pos + 8) & 1 || buf.readUInt32LE(pos + 24) > xmlLimit) return '';
        const local = buf.readUInt32LE(pos + 42);
        if (buf.readUInt32LE(local) !== 0x04034b50) return '';
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        if (start + size > pos || (method !== 0 && method !== 8) || (method === 0 && size > xmlLimit)) return '';
        const data = buf.subarray(start, start + size);
        const xml = (method === 8 ? inflateRawSync(data, { maxOutputLength: xmlLimit }) : data).toString('utf8');
        return xml.replace(/<\/w:p\s*>|<w:br\b[^>]*>/g, '\n').replace(/<w:tab\b[^>]*>/g, '\t')
          .replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, entity: string) => {
            const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
            if (entity in named) return named[entity];
            const code = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
            return code <= 0x10ffff ? String.fromCodePoint(code) : '';
          }).trim();
      }
      pos += 46 + nameLen + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    }
  } catch { /* Unsupported, damaged or over-limit archive. */ }
  return '';
}

/** Best effort only: no OCR, font decoding, or execution of embedded PDF content. */
export function extractPdfText(buf: Buffer): string {
  const text = buf.toString('utf8');
  const readable = (s: string) => !/[\u0000-\u0008\u000e-\u001f�]/.test(s) && /[\p{L}\p{N}]/u.test(s);
  const parts: string[] = [];
  let depth = 0, value = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!depth) { if (ch === '(') { depth = 1; value = ''; } continue; }
    if (ch === '\\') {
      const escaped = text[++i];
      if (escaped === '\r' || escaped === '\n') { if (escaped === '\r' && text[i + 1] === '\n') i++; continue; }
      if (escaped && /[0-7]/.test(escaped)) {
        let octal = escaped;
        while (octal.length < 3 && i + 1 < text.length && /[0-7]/.test(text[i + 1])) octal += text[++i];
        value += String.fromCharCode(parseInt(octal, 8));
      } else value += ({ n: '\n', r: '\r', t: '\t' } as Record<string, string>)[escaped] ?? escaped ?? '';
    } else if (ch === ')' && --depth === 0) { if (readable(value)) parts.push(value.trim()); }
    else { if (ch === '(') depth++; value += ch; }
  }
  if (parts.length) return parts.join('\n');
  if (!readable(text) || /\/Filter\b/.test(text)) return '';
  return text.split(/\r?\n/).filter(line => readable(line) && !/^(?:%|\d+ \d+ (?:obj|[nf])|(?:end)?(?:obj|stream)|xref|trailer|startxref|[<>/\[\]])/.test(line.trim()) && /\p{L}{2}/u.test(line)).join('\n').trim();
}

const cjk = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
const tokens = new RegExp(`${cjk}+|(?:(?!${cjk})[\\p{L}\\p{N}])+`, 'gu');
const isCjk = new RegExp(`^${cjk}`, 'u');
export function tokenizeText(text: string): string[] {
  const result: string[] = [];
  for (const [word] of text.normalize('NFKC').toLowerCase().matchAll(tokens)) {
    if (!isCjk.test(word)) result.push(word);
    else {
      let prev = '';
      for (const ch of word) { result.push(ch); if (prev) result.push(prev + ch); prev = ch; }
    }
  }
  return result;
}

type Doc = { path: string; ext: string; mtime: number; size: number; text: string; tf: Map<string, number>; length: number };
type Index = { docs: Map<string, Doc>; stats: DocIndexStats };

function excerpt(doc: Doc, phrase: string, terms: string[]) {
  const lines = doc.text.split('\n');
  let best = -1, line = 0, heading: string | undefined, bestHeading: string | undefined, anchor = 0;
  for (let i = 0; i < lines.length; i++) {
    const title = /^\s*#{1,6}\s+(.+)|^\s*\\(?:sub)*section\*?\{([^}]+)\}/.exec(lines[i]);
    if (title) heading = (title[1] || title[2]).trim();
    const lower = lines[i].toLowerCase(), exact = lower.indexOf(phrase);
    let score = exact >= 0 ? 8 + terms.length : 0, first = Infinity;
    for (const term of terms) {
      const p = lower.indexOf(term);
      if (p >= 0) { score += term.length > 1 ? 2 : 1; first = Math.min(first, p); }
    }
    if (score > best) { best = score; line = i; bestHeading = heading; anchor = exact >= 0 ? exact : Number.isFinite(first) ? first : 0; }
  }
  const start = Math.max(0, anchor - 65);
  const snippet = (lines[line].slice(start, start + 220) + ' ' + (lines[line + 1] ?? '').slice(0, 220)).slice(0, 220).trim();
  return { line: line + 1, heading: bestHeading, snippet };
}

export class LocalDocIndex {
  private indexes = new Map<string, Index>();

  async indexFolder(cwd: string, opts: { maxFiles?: number; maxFileBytes?: number } = {}): Promise<DocIndexStats> {
    const root = resolve(cwd), cached = this.indexes.get(root)?.docs;
    const docs = new Map<string, Doc>();
    const stats: DocIndexStats = { cwd: root, indexedFiles: 0, skippedFiles: 0, totalChars: 0, byExt: {}, builtAt: Date.now() };
    const dirs = [''];
    while (dirs.length) {
      const dir = dirs.pop()!;
      const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(err => { if (!dir) throw err; return []; });
      for (const file of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = dir ? `${dir}/${file.name}` : file.name, abs = join(root, path);
        if (file.isDirectory()) { if (!ignored.has(file.name)) dirs.push(path); continue; }
        const ext = extname(path).toLowerCase();
        if (!file.isFile() || !formats.has(ext) || docs.size >= (opts.maxFiles ?? 1000)) { stats.skippedFiles++; continue; }
        try {
          const { size, mtimeMs } = await stat(abs);
          if (size > (opts.maxFileBytes ?? 2 * 1024 * 1024)) { stats.skippedFiles++; continue; }
          let doc = cached?.get(path);
          if (!doc || doc.size !== size || doc.mtime !== mtimeMs) {
            const data = await readFile(abs);
            const text = (ext === '.docx' ? extractDocxText(data) : ext === '.pdf' ? extractPdfText(data) : data.toString('utf8')).replace(/\r\n?/g, '\n');
            if (!text.trim() || text.includes('\0')) { stats.skippedFiles++; continue; }
            const tf = new Map<string, number>(), words = tokenizeText(text);
            for (const word of words) tf.set(word, (tf.get(word) ?? 0) + 1);
            doc = { path, ext, mtime: mtimeMs, size, text, tf, length: words.length };
          }
          docs.set(path, doc); stats.totalChars += doc.text.length; stats.byExt[ext] = (stats.byExt[ext] ?? 0) + 1;
        } catch { stats.skippedFiles++; }
      }
    }
    stats.indexedFiles = docs.size;
    this.indexes.set(root, { docs, stats });
    return stats;
  }

  async search(cwd: string, query: string, opts: { limit?: number; extFilter?: string[] } = {}): Promise<DocSearchResult> {
    const root = resolve(cwd);
    if (!this.indexes.has(root)) await this.indexFolder(root);
    const { docs, stats } = this.indexes.get(root)!;
    const exts = opts.extFilter?.map(e => '.' + e.toLowerCase().replace(/^\./, ''));
    const corpus = [...docs.values()].filter(d => !exts?.length || exts.includes(d.ext));
    const terms = [...new Set(tokenizeText(query))], phrase = query.trim().toLowerCase();
    const avg = corpus.reduce((sum, d) => sum + d.length, 0) / corpus.length || 1;
    const idf = terms.map(t => {
      const df = corpus.reduce((count, d) => count + Number(d.tf.has(t)), 0);
      return Math.log1p((corpus.length - df + 0.5) / (df + 0.5));
    });
    const scored: { doc: Doc; score: number; matched: string[] }[] = [];
    for (const doc of corpus) {
      let score = 0;
      const matched: string[] = [];
      terms.forEach((t, i) => {
        const freq = doc.tf.get(t);
        if (freq) { matched.push(t); score += idf[i] * freq * 2.2 / (freq + 1.2 * (0.25 + 0.75 * doc.length / avg)); }
      });
      if (!matched.length) continue;
      if (doc.text.toLowerCase().includes(phrase)) score += 3 + matched.length;
      scored.push({ doc, score, matched });
    }
    const hits: DocSearchHit[] = scored.sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path)).slice(0, Math.max(0, opts.limit ?? 12))
      .map(({ doc, score, matched }) => ({ path: doc.path, ext: doc.ext, score, terms: matched, ...excerpt(doc, phrase, matched) }));
    return { query, hits, stats };
  }
}
