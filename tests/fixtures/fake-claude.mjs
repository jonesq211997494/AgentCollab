#!/usr/bin/env node
// 假的 Claude Code：测试「CLI」一栏用（不联网、不需要登录）。
// - 交互模式（在终端里）：显示提示符，回你一句「收到：…」，按 Claude Code 的格式写会话文件；/exit 退出时打印接着会话的命令；
//   --session-id 指定新会话的编号，--resume 接着会话（先把之前的对话打印出来）；/size 打印终端大小
// - -p 模式（会话窗口）：从标准输入读提示词，按 stream-json 输出回答，也写进同一个会话文件
// - 消息里有「读文件」时，回答前先「读」一下 README.md（会话里有一次工具调用）
// 会话文件写在 $CLAUDE_CONFIG_DIR/projects/<路径>/<编号>.jsonl（没设就是 ~/.claude/projects/…），和真的一样。
// 多账号（FAKE_CLAUDE_STRICT_LOGIN=1 时）：每个配置目录（CLAUDE_CONFIG_DIR）是一个账号，
// - auth login 打印登录链接、等你粘贴授权码，把授权码写进 <配置目录>/.fake-login（之后回答时带上它，看得出是哪个账号答的）；
//   auth status 看这个文件；auth logout 删掉它；没登录时 -p 报「Not logged in」
// - <配置目录>/.fake-limit 存在时（内容是恢复时间，秒），-p 像真的一样报额度用完了：rate_limit_event（rejected）加上出错的结果
// - auth login 时 BROWSER=true（「用 Claude 桌面端授权」）：像真的一样不开浏览器，只给授权后显示授权码的那种链接
//   （地址和参数的样子和真的一样，参数是假的）；BROWSER 的值记在 <配置目录>/.fake-browser 里
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const strict = process.env.FAKE_CLAUDE_STRICT_LOGIN === '1';
const loginFile = join(root, '.fake-login');
/** 登录的是哪个账号（授权码）；不分账号时都算登录了 */
const who = () => (existsSync(loginFile) ? readFileSync(loginFile, 'utf8').trim() : '');
if (args.includes('--version')) {
  console.log('2.0.0 (Fake Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: !strict || existsSync(loginFile), authMethod: 'fake' }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'logout') {
  rmSync(loginFile, { force: true });
  console.log('Successfully logged out from your Anthropic account.');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, '.fake-browser'), process.env.BROWSER ?? '');
  if (process.env.BROWSER === 'true') {
    const q = new URLSearchParams({
      code: 'true',
      client_id: 'fake-client',
      response_type: 'code',
      redirect_uri: 'https://platform.claude.com/oauth/code/callback',
      scope: 'user:inference user:profile',
      code_challenge: 'fake-challenge',
      code_challenge_method: 'S256',
      state: 'fake-state',
    });
    process.stdout.write(`Use the url below to sign in:\n\nhttps://claude.com/cai/oauth/authorize?${q}\n\n`);
  } else {
    process.stdout.write('Opening browser to sign in…\n');
    process.stdout.write("Browser didn't open? Use the url below to sign in:\n\nhttps://claude.example/oauth/authorize?code=true&fake=1\n\n");
  }
  process.stdout.write('Paste code here if prompted > ');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    const code = buf.slice(0, i).trim();
    if (!code) {
      console.error('\nOAuth error: Invalid code');
      process.exit(1);
    }
    mkdirSync(root, { recursive: true });
    writeFileSync(loginFile, code);
    console.log('\nLogin successful.');
    process.exit(0);
  });
  process.stdin.on('end', () => process.exit(1));
} else {

const opt = (...names) => {
  for (const n of names) {
    const i = args.indexOf(n);
    if (i >= 0) return args[i + 1];
  }
  return undefined;
};
const print = args.includes('-p') || args.includes('--print');
const resume = opt('--resume', '-r');
const preset = opt('--session-id');
const model = opt('--model') ?? 'fake-model';
const sessionId = resume ?? preset ?? randomUUID();
const dir = join(root, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
const file = join(dir, `${sessionId}.jsonl`);

if (resume && !existsSync(file)) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}

let parent = null;
function record(o) {
  mkdirSync(dir, { recursive: true });
  const uuid = randomUUID();
  const line = {
    parentUuid: parent,
    isSidechain: false,
    userType: 'external',
    cwd: process.cwd(),
    sessionId,
    version: '2.0.0',
    entrypoint: print ? 'sdk-cli' : 'cli',
    uuid,
    timestamp: new Date().toISOString(),
    ...o,
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`);
  parent = uuid;
}

/** 回答一句话：返回要输出的 assistant / user(tool_result) 消息 */
function answer(prompt) {
  const out = [];
  // 「读 N 个大文件」：N 次读文件，每次的结果有三千多字（测试换账号时精简较早的工具输出）
  const many = /读\s*(\d+)\s*个大文件/.exec(prompt);
  for (let k = 1; k <= Number(many?.[1] ?? 0); k++) {
    const toolId = `toolu_${Date.now()}_${k}`;
    const content = `大文件 ${k} 的内容\n${'x'.repeat(3000)}`;
    out.push({ type: 'assistant', message: { id: `msg_${Date.now()}r${k}`, role: 'assistant', model, content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: `big-${k}.txt` } }] } });
    out.push({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content }] },
      toolUseResult: { type: 'text', file: { filePath: `big-${k}.txt`, content } },
    });
  }
  if (prompt.includes('读文件')) {
    const toolId = `toolu_${Date.now()}`;
    out.push({ type: 'assistant', message: { id: `msg_${Date.now()}a`, role: 'assistant', model, content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: 'README.md' } }] } });
    out.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '# demo' }] } });
  }
  const label = strict ? `（${who()}）` : '';
  out.push({ type: 'assistant', message: { id: `msg_${Date.now()}b`, role: 'assistant', model, content: [{ type: 'text', text: `收到${label}：${prompt}` }] } });
  return out;
}

/** 额度用完了（.fake-limit 里是恢复时间，秒）：返回恢复时间；没用完返回 0 */
function limitedUntil() {
  const f = join(root, '.fake-limit');
  if (!existsSync(f)) return 0;
  return Number(readFileSync(f, 'utf8').trim()) || Math.floor(Date.now() / 1000) + 3600;
}

if (print) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    const prompt = input.trim();
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model }));
    if (strict && !existsSync(loginFile)) {
      const text = 'Not logged in · Please run /login';
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: sessionId, usage: {} }));
      process.exit(1);
    }
    record({ type: 'user', message: { role: 'user', content: prompt } });
    const until = limitedUntil();
    if (until) {
      const text = "You've hit your 5-hour limit · resets 3pm";
      console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: until, rateLimitType: 'five_hour' }, session_id: sessionId }));
      const msg = { type: 'assistant', message: { id: `msg_${Date.now()}x`, role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } };
      console.log(JSON.stringify({ ...msg, session_id: sessionId, parent_tool_use_id: null }));
      record(msg);
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: sessionId, usage: { input_tokens: 0, output_tokens: 0 } }));
      process.exit(1);
    }
    // FAKE_CLAUDE_QUOTA=0.42,0.34：像真的一样报告 5 小时、每周额度的已用比例（rate_limit_event 的 unifiedWindows）
    const quota = process.env.FAKE_CLAUDE_QUOTA?.split(',').map(Number);
    if (quota?.length === 2) {
      const now = Math.floor(Date.now() / 1000);
      const unifiedWindows = { five_hour: { utilization: quota[0], resetsAt: now + 7200 }, seven_day: { utilization: quota[1], resetsAt: now + 3 * 86400 } };
      console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows }, session_id: sessionId }));
    }
    let text = '';
    for (const m of answer(prompt)) {
      console.log(JSON.stringify({ ...m, session_id: sessionId, parent_tool_use_id: null }));
      record(m);
      for (const b of Array.isArray(m.message.content) ? m.message.content : []) if (b.type === 'text') text = b.text;
    }
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, usage: { input_tokens: 12, output_tokens: 6 }, total_cost_usd: 0 }));
  });
} else {
  const out = (s) => process.stdout.write(s);
  out(`\x1b[38;5;208m✻ Fake Claude Code\x1b[0m  \x1b[2mmodel ${model}\x1b[0m\r\n`);
  out(`\x1b[2msession ${sessionId}\x1b[0m\r\n`);
  if (resume) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      const c = o.message?.content;
      if (o.type === 'user' && typeof c === 'string') out(`\x1b[2m> ${c}\x1b[0m\r\n`);
      if (o.type === 'assistant') for (const b of c ?? []) if (b.type === 'text') out(`\x1b[2m● ${b.text}\x1b[0m\r\n`);
      parent = o.uuid ?? parent;
    }
  }
  out('> ');
  let line = '';
  process.stdin.setRawMode?.(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    for (const ch of d) {
      if (ch === '\x03') {
        out('\r\n');
        process.exit(130);
      } else if (ch === '\r' || ch === '\n') {
        const t = line.trim();
        line = '';
        out('\r\n');
        if (t === '/exit') {
          out(`Resume this session with:\r\nclaude --resume ${sessionId}\r\n`);
          process.exit(0);
        }
        if (t === '/size') out(`size ${process.stdout.columns}x${process.stdout.rows}\r\n`);
        else if (t) {
          record({ type: 'user', message: { role: 'user', content: t } });
          for (const m of answer(t)) {
            record(m);
            for (const b of m.message.content ?? []) {
              if (b.type === 'text') out(`\x1b[38;5;208m●\x1b[0m ${b.text}\r\n`);
              if (b.type === 'tool_use') out(`\x1b[2m● Read(${b.input.file_path})\x1b[0m\r\n`);
            }
          }
        }
        out('> ');
      } else if (ch === '\x7f') {
        if (line) {
          line = line.slice(0, -1);
          out('\b \b');
        }
      } else if (ch >= ' ') {
        line += ch;
        out(ch);
      }
    }
  });
}
}
