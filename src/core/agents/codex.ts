// Codex CLI 适配器：codex exec --json（事件格式见 @openai/codex-sdk 的 ThreadEvent）
import type { AgentEvent, ToolStatus, Usage } from '../../shared/types';
import { asObject } from '../json';
import { execCapture } from '../process';
import { truncate } from '../util';
import { stderrSummary } from './cli';
import { cleanShellCommand, oneLine } from './describe';
import type { CliSpec, StreamParser } from './types';

export function createCodexParser(emit: (e: AgentEvent) => void): StreamParser {
  let sessionId: string | undefined;
  let lastMessage = '';
  const messages: string[] = [];
  let usage: Usage | undefined;
  let turnFailed = false;
  let turnCompleted = false;
  let errorMsg: string | undefined;

  const handleItem = (raw: unknown, completed: boolean) => {
    const item = asObject(raw);
    const id = String(item.id ?? '');
    switch (item.type) {
      case 'agent_message': {
        if (completed && typeof item.text === 'string' && item.text) {
          lastMessage = item.text;
          messages.push(item.text);
          emit({ type: 'text', text: item.text });
        }
        break;
      }
      case 'reasoning': {
        if (completed && typeof item.text === 'string' && item.text) emit({ type: 'reasoning', text: item.text });
        break;
      }
      case 'command_execution': {
        const exit = typeof item.exit_code === 'number' ? item.exit_code : undefined;
        const status: ToolStatus =
          item.status === 'in_progress' ? 'running' : item.status === 'failed' || (exit !== undefined && exit !== 0) ? 'failed' : 'done';
        emit({
          type: 'tool',
          id,
          name: 'shell',
          kind: 'shell',
          title: `$ ${cleanShellCommand(item.command)}`,
          status,
          output: status === 'running' ? undefined : truncate(String(item.aggregated_output ?? ''), 4000),
        });
        break;
      }
      case 'file_change': {
        const changes = Array.isArray(item.changes) ? item.changes.map(asObject) : [];
        const kindLabel: Record<string, string> = { add: '新增', delete: '删除', update: '修改' };
        const title =
          changes.length === 1
            ? `${kindLabel[String(changes[0].kind)] ?? '修改'} ${String(changes[0].path ?? '')}`
            : `修改 ${changes.length} 个文件`;
        emit({
          type: 'tool',
          id,
          name: 'apply_patch',
          kind: 'edit',
          title: oneLine(title, 140),
          status: item.status === 'failed' ? 'failed' : 'done',
          output: changes.map((c) => `${kindLabel[String(c.kind)] ?? c.kind} ${c.path}`).join('\n'),
        });
        break;
      }
      case 'mcp_tool_call': {
        const status: ToolStatus = item.status === 'in_progress' ? 'running' : item.status === 'failed' ? 'failed' : 'done';
        emit({
          type: 'tool',
          id,
          name: `${item.server}.${item.tool}`,
          kind: 'mcp',
          title: `MCP ${item.server}.${item.tool}`,
          status,
          output: item.error ? String(asObject(item.error).message ?? '') : undefined,
        });
        break;
      }
      case 'web_search': {
        emit({ type: 'tool', id, name: 'web_search', kind: 'web', title: `网页搜索 “${oneLine(item.query, 60)}”`, status: completed ? 'done' : 'running' });
        break;
      }
      case 'todo_list': {
        const items = Array.isArray(item.items) ? item.items.map(asObject) : [];
        const done = items.filter((i) => i.completed).length;
        emit({
          type: 'tool',
          id,
          name: 'todo_list',
          kind: 'plan',
          title: `计划进度 ${done}/${items.length}`,
          status: 'done',
          output: items.map((i) => `${i.completed ? '☑' : '☐'} ${i.text}`).join('\n'),
        });
        break;
      }
      case 'error': {
        const msg = String(item.message ?? '');
        if (msg) {
          errorMsg = msg;
          emit({ type: 'log', level: 'error', text: msg });
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    line(o) {
      switch (o.type) {
        case 'thread.started':
          if (typeof o.thread_id === 'string') {
            sessionId = o.thread_id;
            emit({ type: 'session', sessionId });
          }
          break;
        case 'item.started':
        case 'item.updated':
          handleItem(o.item, false);
          break;
        case 'item.completed':
          handleItem(o.item, true);
          break;
        case 'turn.completed': {
          turnCompleted = true;
          const u = asObject(o.usage);
          usage = {
            inputTokens: Number(u.input_tokens) || undefined,
            outputTokens: (Number(u.output_tokens) || 0) + (Number(u.reasoning_output_tokens) || 0) || undefined,
            cachedTokens: Number(u.cached_input_tokens) || undefined,
          };
          emit({ type: 'usage', usage });
          break;
        }
        case 'turn.failed':
          turnFailed = true;
          errorMsg = String(asObject(o.error).message ?? 'Codex 执行失败');
          emit({ type: 'log', level: 'error', text: errorMsg });
          break;
        case 'error':
          if (typeof o.message === 'string') {
            errorMsg = o.message;
            emit({ type: 'log', level: 'warn', text: o.message });
          }
          break;
        default:
          break;
      }
    },
    text(line) {
      emit({ type: 'log', level: 'info', text: line });
    },
    finish(proc) {
      const ok = proc.exitCode === 0 && !turnFailed && (turnCompleted || Boolean(lastMessage));
      return {
        ok,
        text: lastMessage,
        fullText: messages.join('\n\n'),
        sessionId,
        usage,
        error: ok ? undefined : errorMsg || stderrSummary(proc.stderr) || `codex 退出码 ${proc.exitCode}`,
      };
    },
  };
}

export const codexSpec: CliSpec = {
  id: 'codex',
  defaultCommand: 'codex',
  buildArgs(o, extra) {
    // 有安全护栏时「完全自主」也用 workspace-write 沙箱：只能写项目目录，不能联网（git push 推不出去）
    const sandbox = o.independentReview || o.permission === 'read' ? 'read-only' : o.permission === 'edit' || o.guard?.noBypass ? 'workspace-write' : 'danger-full-access';
    const a = ['exec', '--json', '--skip-git-repo-check', '--cd', o.cwd, '--sandbox', sandbox, '--config', 'approval_policy="never"'];
    if (o.model) a.push('--model', o.model);
    if (o.independentReview) {
      // 只读沙箱本身不限制 MCP、网页搜索等外部工具；不要加载用户配置或接续旧会话。
      a.push('--ephemeral', '--ignore-user-config');
      for (const value of [
        'mcp_servers={}', 'web_search="disabled"', 'notify=[]', 'project_doc_max_bytes=0',
        'features.shell_tool=false', 'features.unified_exec=false', 'features.js_repl=false',
        'features.multi_agent=false', 'features.apps=false', 'features.plugins=false', 'features.hooks=false',
        'features.image_generation=false',
      ]) a.push('--config', value);
      return [...a, '-'];
    }
    a.push(...extra);
    // 选项必须放在 resume 子命令之前；"-" 表示从 stdin 读取提示词
    if (o.resumeSessionId) a.push('resume', o.resumeSessionId, '-');
    else a.push('-');
    return a;
  },
  createParser: createCodexParser,
  async loginCheck(command, env) {
    if (env.CODEX_API_KEY) return true;
    const r = await execCapture(command, ['login', 'status'], { env, timeoutMs: 20_000 });
    if (r.code === 0) return true;
    if (/not logged in/i.test(r.stdout + r.stderr)) return false;
    return null;
  },
};
