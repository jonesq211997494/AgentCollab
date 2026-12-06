// Gemini CLI 适配器：gemini -o stream-json（事件：init/message/tool_use/tool_result/error/result）
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, Usage } from '../../shared/types';
import { asObject } from '../json';
import { truncate } from '../util';
import { stderrSummary } from './cli';
import { describeGeminiTool, type ToolInfo } from './describe';
import type { CliSpec, StreamParser } from './types';

export function createGeminiParser(emit: (e: AgentEvent) => void): StreamParser {
  let sessionId: string | undefined;
  const segments: string[] = [''];
  let usage: Usage | undefined;
  let gotResult = false;
  let resultStatus: string | undefined;
  let errorMsg: string | undefined;
  const tools = new Map<string, ToolInfo>();

  return {
    line(o) {
      switch (o.type) {
        case 'init':
          if (typeof o.session_id === 'string') {
            sessionId = o.session_id;
            emit({ type: 'session', sessionId, model: typeof o.model === 'string' ? o.model : undefined });
          }
          break;
        case 'message':
          if (o.role === 'assistant' && typeof o.content === 'string' && o.content) {
            segments[segments.length - 1] += o.content;
            emit({ type: 'text', text: o.content, delta: o.delta !== false });
          }
          break;
        case 'tool_use': {
          if (segments[segments.length - 1] !== '') segments.push('');
          const id = String(o.tool_id ?? `tool_${tools.size}`);
          const info = describeGeminiTool(String(o.tool_name ?? 'tool'), o.parameters);
          tools.set(id, info);
          emit({ type: 'tool', id, ...info, status: 'running' });
          break;
        }
        case 'tool_result': {
          const id = String(o.tool_id ?? '');
          const info = tools.get(id) ?? { name: 'tool', kind: 'other' as const, title: '工具调用' };
          const err = asObject(o.error);
          emit({
            type: 'tool',
            id,
            ...info,
            status: o.status === 'error' ? 'failed' : 'done',
            output: truncate(typeof o.output === 'string' ? o.output : String(err.message ?? ''), 4000),
          });
          break;
        }
        case 'error': {
          const msg = String(o.message ?? '');
          const level = o.severity === 'warning' ? 'warn' : 'error';
          if (level === 'error') errorMsg = msg;
          if (msg) emit({ type: 'log', level, text: msg });
          break;
        }
        case 'result': {
          gotResult = true;
          resultStatus = typeof o.status === 'string' ? o.status : undefined;
          const err = asObject(o.error);
          if (err.message) errorMsg = String(err.message);
          const s = asObject(o.stats);
          if (Object.keys(s).length) {
            usage = {
              inputTokens: Number(s.input_tokens) || undefined,
              outputTokens: Number(s.output_tokens) || undefined,
              cachedTokens: Number(s.cached) || undefined,
            };
            emit({ type: 'usage', usage });
          }
          break;
        }
        default:
          break;
      }
    },
    text(line) {
      emit({ type: 'log', level: 'info', text: line });
    },
    finish(proc) {
      const nonEmpty = segments.map((s) => s.trim()).filter(Boolean);
      const fullText = nonEmpty.join('\n\n');
      const text = nonEmpty[nonEmpty.length - 1] ?? '';
      const ok = gotResult ? resultStatus === 'success' && proc.exitCode === 0 : false;
      let error: string | undefined;
      if (!ok) {
        error = errorMsg || stderrSummary(proc.stderr) || `gemini 退出码 ${proc.exitCode}`;
        if (proc.exitCode === 41 || /auth|login|credential/i.test(error)) error += '（可能未登录：请在终端运行 gemini 完成登录）';
      }
      return { ok, text, fullText, sessionId, usage, error };
    },
  };
}

export const geminiSpec: CliSpec = {
  id: 'gemini',
  defaultCommand: 'gemini',
  buildArgs(o, extra) {
    // 非交互模式下 Gemini 的策略引擎会直接拒绝所有「需要确认」的操作：
    // default=只读工具；auto_edit=允许改文件；yolo=全部允许
    const mode = o.permission === 'read' ? 'default' : o.permission === 'edit' ? 'auto_edit' : 'yolo';
    const a = ['--output-format', 'stream-json', '--skip-trust', '--approval-mode', mode];
    if (o.model) a.push('--model', o.model);
    if (o.resumeSessionId) a.push('--resume', o.resumeSessionId);
    a.push(...extra);
    // 提示词通过 stdin 传入（避免命令行长度限制），-p 的内容会追加在 stdin 之后
    a.push('--prompt', ' ');
    return a;
  },
  createParser: createGeminiParser,
  async loginCheck(_command, env) {
    if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENAI_USE_VERTEXAI || env.GOOGLE_GENAI_USE_GCA) return true;
    // GEMINI_CLI_HOME：Gemini CLI 认的「家目录」（分账号时每个账号一个），它的文件在下面的 .gemini 里
    const dir = join(env.GEMINI_CLI_HOME || homedir(), '.gemini');
    if (existsSync(join(dir, 'oauth_creds.json'))) return true;
    // 既没有凭据文件也没有选过登录方式，基本可以确定未登录；否则凭据可能在系统钥匙串里，无法判断
    if (!existsSync(join(dir, 'settings.json'))) return false;
    return null;
  },
};
