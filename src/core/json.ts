// 从 agent 的自然语言回复里提取结构化 JSON。
// 约定 agent 在回复末尾输出 ```json 代码块；这里尽量宽容地解析。

function tryParse(text: string): unknown | undefined {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    // 容忍尾随逗号
    try {
      return JSON.parse(t.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return undefined;
    }
  }
}

/** 从 start 位置的 { 或 [ 开始找到配对的结束符，返回子串 */
function balancedFrom(text: string, start: number): string | undefined {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

export function extractJson(text: string | undefined | null): unknown | undefined {
  if (!text) return undefined;

  // 1) ```json ... ``` 代码块，从后往前
  const fenced = [...text.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (let i = fenced.length - 1; i >= 0; i--) {
    const v = tryParse(fenced[i]);
    if (v !== undefined && typeof v === 'object' && v !== null) return v;
  }

  // 2) 整段就是 JSON
  const whole = tryParse(text);
  if (whole !== undefined && typeof whole === 'object' && whole !== null) return whole;

  // 3) 从后往前找配对的 {...}
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== '{') continue;
    const candidate = balancedFrom(text, i);
    if (!candidate) continue;
    const v = tryParse(candidate);
    if (v !== undefined && typeof v === 'object' && v !== null) {
      // 尽量取最外层：继续向前看是否有包含它的更大对象
      let best = v;
      for (let j = i - 1; j >= 0; j--) {
        if (text[j] !== '{') continue;
        const outer = balancedFrom(text, j);
        if (outer && outer.length > candidate.length && outer.includes(candidate)) {
          const ov = tryParse(outer);
          if (ov !== undefined && typeof ov === 'object' && ov !== null) best = ov;
        }
      }
      return best;
    }
  }
  return undefined;
}

// ---- 宽松的字段读取工具 ----

export function asString(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return fallback;
  }
}

export function asNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseFloat(v) : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function asBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return /^(true|yes|y|1|approved?|pass(ed)?|通过|是)$/i.test(v.trim());
  if (typeof v === 'number') return v !== 0;
  return false;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
