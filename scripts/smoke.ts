// 冒烟测试：用极小的提示词真实调用每个已安装、已登录的 CLI，检查流式解析与会话续接。
// 用法：npm run smoke            （测试全部）
//      npm run smoke -- codex   （只测指定的）
// 注意：会消耗少量额度。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DRIVERS } from '../src/core/agents';
import { getAgentEnv } from '../src/core/env';
import { NATIVE_AGENT_IDS, type AgentEvent, type AgentId } from '../src/shared/types';

async function main(): Promise<void> {
  const wanted = process.argv.slice(2).filter((a): a is AgentId => (NATIVE_AGENT_IDS as string[]).includes(a));
  const ids = wanted.length ? wanted : NATIVE_AGENT_IDS;
  const env = await getAgentEnv();
  const cwd = mkdtempSync(join(tmpdir(), 'ac-smoke-'));
  const problems: string[] = [];

  for (const id of ids) {
    const d = DRIVERS[id];
    console.log(`\n=== ${id} ===`);
    const st = await d.detect(env, {});
    console.log(`安装：${st.installed ? `是（${st.version ?? '?'}，${st.path ?? ''}）` : '否'}　登录：${st.loggedIn === true ? '是' : st.loggedIn === false ? '否' : '未知'}`);
    if (!st.installed) {
      problems.push(`${id} 未安装`);
      continue;
    }
    if (st.loggedIn === false) {
      problems.push(`${id} 未登录`);
      console.log('跳过：未登录');
      continue;
    }

    const events: AgentEvent[] = [];
    const t0 = Date.now();
    const r1 = await d.run({
      prompt: 'Reply with exactly one word: PONG',
      cwd,
      permission: 'read',
      signal: new AbortController().signal,
      timeoutMs: 180_000,
      onEvent: (e) => events.push(e),
      settings: {},
      env,
    });
    const kinds = [...new Set(events.map((e) => e.type))].join(',');
    console.log(`第一次调用：ok=${r1.ok}　用时 ${((Date.now() - t0) / 1000).toFixed(1)}s　回复=${JSON.stringify(r1.text.slice(0, 120))}　会话=${r1.sessionId ?? '-'}　事件=${events.length}（${kinds}）`);
    if (!r1.ok) {
      console.log(`错误：${r1.error}`);
      problems.push(`${id} 调用失败`);
      continue;
    }
    if (!r1.sessionId) {
      problems.push(`${id} 没有返回会话 id`);
      continue;
    }
    const r2 = await d.run({
      prompt: 'What exact word did you reply with in your previous message? Answer with just that word.',
      cwd,
      permission: 'read',
      resumeSessionId: r1.sessionId,
      signal: new AbortController().signal,
      timeoutMs: 180_000,
      onEvent: () => undefined,
      settings: {},
      env,
    });
    console.log(`续接会话：ok=${r2.ok}　回复=${JSON.stringify(r2.text.slice(0, 120))}${r2.ok ? '' : `　错误=${r2.error}`}`);
    if (!r2.ok) problems.push(`${id} 续接会话失败`);
  }

  console.log(problems.length ? `\n未通过：${problems.join('；')}` : '\n全部通过 ✅');
  process.exit(problems.length ? 1 : 0);
}

void main();
