// 命令行参数的拆分与拼接（界面和后端共用）。

/** 把 "a 'b c' \"d\"" 这样的字符串拆成参数数组 */
export function splitArgs(input: string | undefined): string[] {
  if (!input?.trim()) return [];
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]));
  return out;
}

/** 给一个参数加上必要的引号；拼出来的一行既能被 splitArgs 拆回去，也能直接粘到终端里 */
export function quoteArg(a: string): string {
  if (a === '') return "''";
  if (/^[\w@%+=:,./-]+$/.test(a)) return a;
  if (!a.includes("'")) return `'${a}'`;
  return `"${a.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function joinArgs(args: string[]): string {
  return args.map(quoteArg).join(' ');
}

/** 「KEY=VALUE」一行一个，拆成环境变量；空行和 # 开头的行跳过 */
export function parseEnvLines(text: string): { env: Record<string, string>; errors: string[] } {
  const env: Record<string, string> = {};
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    const key = i > 0 ? line.slice(0, i).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      errors.push(`这一行不是 KEY=VALUE 的格式：${line}`);
      continue;
    }
    env[key] = line.slice(i + 1).trim();
  }
  return { env, errors };
}

export function formatEnvLines(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}
