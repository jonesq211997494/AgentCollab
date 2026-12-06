// 在终端里打开三家 CLI 的交互界面时用的参数：开新会话、接着某个会话。
// - Claude Code：--session-id <uuid> 开新会话并指定编号；--resume <编号> 接着（编号不变）
// - Gemini CLI：--session-id <uuid> 开新会话；--resume <编号> 接着
// - Codex CLI：开新会话时不能指定编号（之后从它的会话文件或者退出时打印的提示里找）；codex resume <编号> 接着，
//   编号不知道时 codex resume --last 接着这个文件夹里最近的一次
import type { NativeAgentId } from '../../shared/types';

export interface TerminalPlan {
  args: string[];
  /** 说明（显示在终端上方的提示条里） */
  note?: string;
}

export interface TerminalOptions {
  /** 接着这个会话 */
  resume?: string;
  /** 编号不知道，接着这个文件夹里最近的一次（只有 Codex） */
  resumeLast?: boolean;
  /** 开新会话并指定编号（Claude Code、Gemini CLI） */
  newId?: string;
  model?: string;
  /** 开新会话时先发这一句（换了账号接不上原来的会话时：之前对话的精简记录） */
  prompt?: string;
}

export function terminalArgs(agent: NativeAgentId, o: TerminalOptions): TerminalPlan {
  const model = o.model?.trim();
  if (agent === 'codex') {
    const m = model ? ['-m', model] : [];
    if (o.resume) return { args: ['resume', ...m, o.resume] };
    if (o.resumeLast) return { args: ['resume', '--last', ...m], note: '不知道上次是 Codex 的哪个会话，接着的是这个文件夹里最近的一次' };
    return { args: [...m, ...(o.prompt ? [o.prompt] : [])] };
  }
  const m = model ? ['--model', model] : [];
  if (o.resume) return { args: ['--resume', o.resume, ...m] };
  // 第一句：Claude Code 直接跟在后面；Gemini CLI 用 --prompt-interactive（发完这句接着交互）
  const first = o.prompt ? (agent === 'gemini' ? ['--prompt-interactive', o.prompt] : [o.prompt]) : [];
  return { args: [...(o.newId ? ['--session-id', o.newId] : []), ...m, ...first] };
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** 去掉颜色、光标移动这些控制字符，只留文字 */
export function plainText(s: string): string {
  return s.replace(ANSI, '').replace(/\r/g, '');
}

/** CLI 退出时打印的「接着这个会话」的提示里带着会话编号（Codex：codex resume <编号>；Claude Code：claude --resume <编号>） */
export function sessionFromOutput(agent: NativeAgentId, text: string): string | undefined {
  const t = plainText(text);
  const re =
    agent === 'codex'
      ? /codex\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
      : agent === 'claude'
        ? /claude\s+(?:--resume|-r)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
        : /gemini\s+(?:--resume|-r)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  let last: string | undefined;
  for (const m of t.matchAll(re)) last = m[1];
  return last;
}
