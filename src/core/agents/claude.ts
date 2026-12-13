// Claude Code 适配器：claude -p --output-format stream-json --verbose
import type { AgentEvent, Usage } from '../../shared/types';
import { claudeQuotaReadings, reportAgentQuota } from '../agent-quota';
import { asObject, extractJson } from '../json';
import { execCapture } from '../process';
import { truncate } from '../util';
import { stderrSummary } from './cli';
import { describeClaudeTool, type ToolInfo } from './describe';
import { detectUsageLimit, isLimitText, toMs } from './limits';
import type { CliSpec, StreamParser } from './types';

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        const o = asObject(c);
        return typeof o.text === 'string' ? o.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function createClaudeParser(emit: (e: AgentEvent) => void): StreamParser {
  let sessionId: string | undefined;
  let finalText = '';
  let lastAssistantText = '';
  const allText: string[] = [];
  let usage: Usage | undefined;
  let gotResult = false;
  let isError = false;
  let errorMsg: string | undefined;
  let currentMsgId: string | undefined;
  const streamed = new Set<string>();
  const tools = new Map<string, ToolInfo>();
  /** 订阅账号的额度被拒了（rate_limit_event 的 status 是 rejected）：什么时候恢复、哪种额度 */
  let rejected: { resetsAt?: number; kind?: string } | undefined;

  return {
    line(o) {
      switch (o.type) {
        case 'system': {
          if (o.subtype === 'init' && typeof o.session_id === 'string') {
            sessionId = o.session_id;
            emit({ type: 'session', sessionId, model: typeof o.model === 'string' ? o.model : undefined });
          }
          break;
        }
        case 'stream_event': {
          const ev = asObject(o.event);
          if (ev.type === 'message_start') {
            currentMsgId = asObject(ev.message).id as string | undefined;
          } else if (ev.type === 'content_block_delta') {
            const d = asObject(ev.delta);
            if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
              if (currentMsgId) streamed.add(currentMsgId);
              emit({ type: 'text', text: d.text, delta: true });
            } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
              if (currentMsgId) streamed.add(currentMsgId);
              emit({ type: 'reasoning', text: d.thinking, delta: true });
            }
          }
          break;
        }
        case 'assistant': {
          if (o.parent_tool_use_id) break; // 子代理内部消息不展示
          const msg = asObject(o.message);
          const id = typeof msg.id === 'string' ? msg.id : undefined;
          const wasStreamed = id ? streamed.has(id) : false;
          const texts: string[] = [];
          for (const raw of Array.isArray(msg.content) ? msg.content : []) {
            const b = asObject(raw);
            if (b.type === 'text' && typeof b.text === 'string') {
              texts.push(b.text);
              if (!wasStreamed) emit({ type: 'text', text: b.text });
            } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
              if (!wasStreamed && b.thinking) emit({ type: 'reasoning', text: b.thinking });
            } else if (b.type === 'tool_use' && typeof b.id === 'string') {
              const info = describeClaudeTool(String(b.name ?? 'tool'), b.input);
              tools.set(b.id, info);
              emit({ type: 'tool', id: b.id, ...info, status: 'running' });
            }
          }
          if (texts.length) {
            lastAssistantText = texts.join('');
            allText.push(lastAssistantText);
          }
          break;
        }
        case 'user': {
          if (o.parent_tool_use_id) break;
          const msg = asObject(o.message);
          for (const raw of Array.isArray(msg.content) ? msg.content : []) {
            const b = asObject(raw);
            if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
            const info = tools.get(b.tool_use_id) ?? { name: 'tool', kind: 'other' as const, title: '工具调用' };
            emit({
              type: 'tool',
              id: b.tool_use_id,
              ...info,
              status: b.is_error ? 'failed' : 'done',
              output: truncate(toolResultText(b.content), 4000),
            });
          }
          break;
        }
        case 'rate_limit_event': {
          const info = asObject(o.rate_limit_info);
          // 5 小时、每周额度的已用比例：交给「用量」显示（见 agent-quota.ts）
          reportAgentQuota(claudeQuotaReadings(info));
          if (info.status === 'rejected') {
            const resetsAt = typeof info.resetsAt === 'number' ? toMs(info.resetsAt) : undefined;
            rejected = {
              ...(resetsAt ? { resetsAt } : {}),
              ...(typeof info.rateLimitType === 'string' ? { kind: info.rateLimitType } : {}),
            };
          }
          break;
        }
        case 'result': {
          gotResult = true;
          if (typeof o.session_id === 'string') sessionId = o.session_id;
          isError = Boolean(o.is_error) || (typeof o.subtype === 'string' && o.subtype !== 'success');
          finalText = typeof o.result === 'string' ? o.result : '';
          const u = asObject(o.usage);
          usage = {
            inputTokens:
              (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) ||
              undefined,
            outputTokens: Number(u.output_tokens) || undefined,
            cachedTokens: Number(u.cache_read_input_tokens) || undefined,
            costUsd: typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined,
          };
          emit({ type: 'usage', usage });
          if (isError) {
            const errs = Array.isArray(o.errors) ? o.errors.map(String).join('；') : '';
            errorMsg = finalText || errs || String(o.subtype ?? '执行出错');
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
      const text = finalText || lastAssistantText;
      const fullText = allText.join('\n\n');
      if (!gotResult) {
        return {
          ok: false,
          text,
          fullText,
          sessionId,
          usage,
          error: stderrSummary(proc.stderr) || `claude 进程异常退出（退出码 ${proc.exitCode}）`,
        };
      }
      // 额度被拒、回复就是那句额度提示：即使没标成出错，也当失败（不然那句话会被当成回答交给下一步）
      const limitReply = Boolean(rejected) && !isError && text.length < 400 && isLimitText('claude', text);
      const ok = !isError && !limitReply && (proc.exitCode === 0 || proc.exitCode === null);
      if (ok) return { ok, text, fullText, sessionId, usage };
      const error = errorMsg || (limitReply ? text : '') || `退出码 ${proc.exitCode}`;
      const found = detectUsageLimit('claude', [error, text]);
      const limit = found || rejected ? { text: found?.text ?? error, ...(rejected?.kind ? { kind: rejected.kind } : {}), ...((rejected?.resetsAt ?? found?.resetsAt) ? { resetsAt: rejected?.resetsAt ?? found?.resetsAt } : {}) } : undefined;
      return { ok, text, fullText, sessionId, usage, error, ...(limit ? { limit } : {}) };
    },
  };
}

export const claudeSpec: CliSpec = {
  id: 'claude',
  defaultCommand: 'claude',
  buildArgs(o, extra) {
    const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    if (o.model) a.push('--model', o.model);
    if (o.independentReview) {
      // 只读权限仍可能开放 Read、Bash 和 MCP。评审只接收 stdin，不能加载本机/项目的工具、命令和钩子。
      return [
        ...a, '--permission-mode', 'dontAsk', '--tools', '', '--disable-slash-commands',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--no-session-persistence',
      ];
    }
    if (o.resumeSessionId) a.push('--resume', o.resumeSessionId);
    const g = o.guard;
    const bash = (c: string) => [`Bash(${c})`, `Bash(${c} *)`];
    const allow: string[] = [];
    const deny: string[] = [];
    if (o.permission === 'read') {
      // dontAsk：需要审批的操作一律拒绝；同时直接移除写文件工具
      a.push('--permission-mode', 'dontAsk');
      deny.push('Edit', 'Write', 'NotebookEdit');
    } else if (o.permission === 'edit' || g?.noBypass) {
      // 有安全护栏时「完全自主」也不用 --dangerously-skip-permissions：改文件自动同意（只限项目目录里，
      // 目录外的要审批，-p 模式下没人审批就是拒绝），命令照护栏放行
      a.push('--permission-mode', 'acceptEdits');
      const cmds = (o.allowCommands ?? []).filter(Boolean);
      if (o.permission === 'full') {
        if (g?.onlyCommands) cmds.push(...g.onlyCommands);
        else allow.push('Bash');
        allow.push('WebFetch', 'WebSearch');
      }
      allow.push(...cmds.flatMap(bash));
    } else {
      a.push('--dangerously-skip-permissions');
    }
    if (g) {
      // 禁止的规则优先于允许的：git push、要你确认的命令、不许碰的文件
      deny.push(...g.denyCommands.flatMap(bash));
      deny.push(...g.policy.denyGlobs.flatMap((p) => [`Read(${p})`, `Edit(${p})`]));
    }
    if (allow.length) a.push('--allowedTools', allow.join(','));
    if (deny.length) a.push('--disallowedTools', deny.join(','));
    return [...a, ...extra];
  },
  createParser: createClaudeParser,
  async loginCheck(command, env) {
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return true;
    const r = await execCapture(command, ['auth', 'status'], { env, timeoutMs: 20_000 });
    const j = asObject(extractJson(r.stdout));
    if (typeof j.loggedIn === 'boolean') return j.loggedIn;
    return null;
  },
};
