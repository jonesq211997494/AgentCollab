#!/usr/bin/env node
// 测试用的 ACP agent：按 ACP v1 说话，行为由环境变量和提示词里的关键字控制。
//   FAKE_ACP_AUTH=required   新建会话时返回 -32000（未登录）
//   FAKE_ACP_PROTOCOL=2      报告别的协议版本
//   FAKE_ACP_NO_LOAD=1       不支持续接会话
//   FAKE_ACP_LOAD_ONLY=1     只支持 session/load（会重放历史），不支持 session/resume
//   FAKE_ACP_JUNK=1          先往标准输出打一行非 JSON 的日志
//   FAKE_ACP_LOG=<文件>      把收到的请求和许可结果追加到这个文件（JSON 行），测试用来断言
//   FAKE_ACP_STATE=<目录>    会话历史存放的位置（续接会话用）；登录成功后在这里留一个记号文件
//   FAKE_KEY=<值>            有这个变量就算已登录（模拟用 API Key 的 agent）
//   FAKE_ACP_AUTH_SLOW=1     authenticate 一直不返回（测试取消登录）
//   FAKE_ACP_CREDS_FILE=<文件> authenticate 成功后写这个文件（模拟 Gemini CLI 的 ~/.gemini/oauth_creds.json）
// 登录：authenticate 支持 browser / oauth-personal（往标准错误打一个登录链接，然后算登录成功）和 api-key（要有 FAKE_KEY）；
//   带 --login 参数启动时是「终端登录」：打印链接，等你输入授权码（good-code 算对），要求环境变量 FAKE_LOGIN=1。
// 提示词关键字：EDIT（请求改文件）、RUN:<命令>（请求执行命令，到行尾）、SLOW（等很久，直到被取消）、
//   CRASH（直接退出）、REFUSE（拒绝回答）、READFILE（请求读取文件）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const env = process.env;
const stateDir = env.FAKE_ACP_STATE || tmpdir();
const log = (entry) => {
  if (env.FAKE_ACP_LOG) appendFileSync(env.FAKE_ACP_LOG, JSON.stringify(entry) + '\n');
};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const notify = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });

let seq = 1000;
const waiting = new Map();
const request = (method, params) =>
  new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

const sessions = new Map();
const cancelled = new Set();
const sessionFile = (id) => join(stateDir, `fake-acp-${id}.json`);
const authedFile = join(stateDir, 'fake-acp-authed');
const authed = () => existsSync(authedFile) || Boolean(env.FAKE_KEY);
const markAuthed = (how) => {
  writeFileSync(authedFile, how);
  if (env.FAKE_ACP_CREDS_FILE) {
    mkdirSync(dirname(env.FAKE_ACP_CREDS_FILE), { recursive: true });
    writeFileSync(env.FAKE_ACP_CREDS_FILE, '{}');
  }
};
const save = (id) => writeFileSync(sessionFile(id), JSON.stringify(sessions.get(id)));
const load = (id) => (existsSync(sessionFile(id)) ? JSON.parse(readFileSync(sessionFile(id), 'utf8')) : undefined);

const MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'read-only', name: 'Read Only' },
    { id: 'acceptEdits', name: 'Accept Edits' },
    { id: 'bypassPermissions', name: 'Bypass Permissions' },
  ],
};
const CONFIG = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'fast-1',
    options: [
      { value: 'fast-1', name: 'Fast' },
      { value: 'smart-2', name: 'Smart' },
    ],
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askPermission(sessionId, toolCallId, kind, title, rawInput) {
  notify(sessionId, { sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'pending', rawInput });
  const r = await request('session/request_permission', {
    sessionId,
    toolCall: { toolCallId, title, kind, rawInput },
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const outcome = r?.outcome?.outcome === 'selected' ? r.outcome.optionId : 'cancelled';
  const allowed = outcome === 'yes' || outcome === 'always';
  log({ permission: kind, title, outcome });
  notify(sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: allowed ? 'completed' : 'failed',
    content: allowed
      ? kind === 'edit'
        ? [{ type: 'diff', path: '/tmp/x.txt', oldText: null, newText: 'hello\n' }]
        : [{ type: 'content', content: { type: 'text', text: 'ok output' } }]
      : [{ type: 'content', content: { type: 'text', text: 'denied' } }],
  });
  return allowed;
}

async function prompt(params) {
  const { sessionId } = params;
  const s = sessions.get(sessionId);
  if (!s) throw { code: -32602, message: `unknown session ${sessionId}` };
  const text = (params.prompt ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');
  s.history.push({ role: 'user', text });
  log({ method: 'session/prompt', text, mode: s.mode, model: s.model });

  if (text.includes('CRASH')) {
    process.stderr.write('fake agent crashed on purpose\n');
    process.exit(3);
  }
  if (text.includes('REFUSE')) return { stopReason: 'refusal' };

  notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想…' } });
  notify(sessionId, { sessionUpdate: 'plan', entries: [{ content: '读代码', priority: 'high', status: 'completed' }, { content: '回答', priority: 'high', status: 'in_progress' }] });
  notify(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `pre${s.history.length}`, content: { type: 'text', text: '先说点前置的话。' } });

  const results = [];
  if (text.includes('READFILE')) results.push(`read:${(await askPermission(sessionId, 't-read', 'read', 'Read README.md', { path: 'README.md' })) ? 'allowed' : 'rejected'}`);
  if (text.includes('EDIT')) results.push(`edit:${(await askPermission(sessionId, 't-edit', 'edit', 'Edit x.txt', { path: 'x.txt' })) ? 'allowed' : 'rejected'}`);
  const run = /RUN:(.+)$/m.exec(text);
  if (run) {
    const command = run[1].trim().replace(/\\n/g, '\n');
    results.push(`run:${(await askPermission(sessionId, 't-run', 'execute', `Run ${command}`, { command: ['bash', '-lc', command] })) ? 'allowed' : 'rejected'}`);
  }
  if (text.includes('SLOW')) {
    for (let i = 0; i < 300 && !cancelled.has(sessionId); i++) await sleep(100);
    if (cancelled.has(sessionId)) {
      cancelled.delete(sessionId);
      return { stopReason: 'cancelled' };
    }
  }

  const turn = s.history.filter((h) => h.role === 'user').length;
  const reply = `收到第 ${turn} 条：${text.slice(0, 40)}${results.length ? ` [${results.join(' ')}]` : ''}`;
  const mid = `m${turn}`;
  notify(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: mid, content: { type: 'text', text: reply.slice(0, 6) } });
  notify(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: mid, content: { type: 'text', text: reply.slice(6) } });
  s.history.push({ role: 'agent', text: reply });
  s.cost = Math.round((s.cost + 0.01) * 100) / 100;
  notify(sessionId, { sessionUpdate: 'usage_update', used: 1000 * turn, size: 200000, cost: { amount: s.cost, currency: 'USD' } });
  save(sessionId);
  return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } };
}

const handlers = {
  initialize(p) {
    log({ method: 'initialize', params: p });
    return {
      protocolVersion: Number(env.FAKE_ACP_PROTOCOL || 1),
      agentCapabilities: {
        loadSession: !env.FAKE_ACP_NO_LOAD,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        sessionCapabilities: env.FAKE_ACP_NO_LOAD || env.FAKE_ACP_LOAD_ONLY ? {} : { resume: {} },
      },
      agentInfo: { name: 'fake-agent', title: 'Fake Agent', version: '9.9.9' },
      authMethods: [
        { id: 'login', name: 'Log in', description: 'Use your account', type: 'terminal', args: ['--login'], env: { FAKE_LOGIN: '1' } },
        { id: 'api-key', name: 'API key', description: 'Set FAKE_KEY' },
        { id: 'browser', name: 'Browser login', description: 'Opens your browser' },
      ],
    };
  },
  'session/new'(p) {
    log({ method: 'session/new', cwd: p.cwd });
    if (env.FAKE_ACP_AUTH === 'required' && !authed()) throw { code: -32000, message: 'Authentication required' };
    const sessionId = `s${process.pid}${Date.now().toString(36)}`;
    sessions.set(sessionId, { history: [], mode: 'default', model: 'fast-1', cost: 0 });
    save(sessionId);
    return { sessionId, modes: MODES, configOptions: CONFIG };
  },
  'session/load'(p) {
    log({ method: 'session/load', sessionId: p.sessionId });
    const s = load(p.sessionId);
    if (!s) throw { code: -32002, message: 'Resource not found' };
    sessions.set(p.sessionId, s);
    // 按协议重放历史；客户端应该忽略这些
    for (const h of s.history) {
      notify(p.sessionId, { sessionUpdate: h.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: `REPLAY ${h.text}` } });
    }
    notify(p.sessionId, { sessionUpdate: 'usage_update', used: 10, size: 200000, cost: { amount: s.cost, currency: 'USD' } });
    return { modes: { ...MODES, currentModeId: s.mode }, configOptions: CONFIG };
  },
  'session/resume'(p) {
    log({ method: 'session/resume', sessionId: p.sessionId });
    const s = load(p.sessionId);
    if (!s) throw { code: -32002, message: 'Resource not found' };
    sessions.set(p.sessionId, s);
    notify(p.sessionId, { sessionUpdate: 'usage_update', used: 10, size: 200000, cost: { amount: s.cost, currency: 'USD' } });
    return { modes: { ...MODES, currentModeId: s.mode }, configOptions: CONFIG };
  },
  'session/set_mode'(p) {
    log({ method: 'session/set_mode', modeId: p.modeId });
    const s = sessions.get(p.sessionId);
    if (s) s.mode = p.modeId;
    return {};
  },
  'session/set_config_option'(p) {
    log({ method: 'session/set_config_option', configId: p.configId, value: p.value });
    const s = sessions.get(p.sessionId);
    if (s && p.configId === 'model') s.model = p.value;
    return { configOptions: CONFIG };
  },
  'session/prompt': prompt,
  async authenticate(p) {
    log({ method: 'authenticate', methodId: p.methodId });
    if (p.methodId === 'api-key') {
      if (!env.FAKE_KEY) throw { code: -32000, message: 'FAKE_KEY is not set' };
    } else if (p.methodId === 'browser' || p.methodId === 'oauth-personal') {
      process.stderr.write('\u001b[33mOpening your browser.\u001b[0m If it does not open, visit https://accounts.example/o/oauth2/auth?client_id=fake&state=xyz\n');
      if (env.FAKE_ACP_AUTH_SLOW) await new Promise(() => {});
      await sleep(30);
    } else throw { code: -32602, message: `unknown auth method ${p.methodId}` };
    markAuthed(p.methodId);
    return {};
  },
};

// 「终端登录」：agent 报告的 terminal 类型登录方式会带着 --login 启动它
const terminalLogin = () => {
  if (env.FAKE_LOGIN !== '1') {
    process.stderr.write('FAKE_LOGIN is not set\n');
    process.exit(2);
  }
  process.stdout.write('Visit https://login.example/device?user_code=FAKE-1234 to continue\n');
  process.stdout.write('Paste the code here > ');
  createInterface({ input: process.stdin }).once('line', (line) => {
    if (line.trim() === 'good-code') {
      markAuthed('terminal');
      process.stdout.write('Logged in!\n');
      process.exit(0);
    }
    process.stderr.write('Invalid code\n');
    process.exit(1);
  });
};

if (process.argv.includes('--login')) terminalLogin();
else serve();

function serve() {
  if (env.FAKE_ACP_JUNK) process.stdout.write('starting fake agent (this line is not JSON)\n');

  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === undefined && msg.id !== undefined) {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      w?.(msg.result);
      return;
    }
    if (msg.method === 'session/cancel') {
      log({ method: 'session/cancel' });
      cancelled.add(msg.params?.sessionId);
      return;
    }
    const h = handlers[msg.method];
    if (msg.id === undefined) return;
    if (!h) return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    try {
      send({ id: msg.id, result: await h(msg.params ?? {}) });
    } catch (e) {
      send({ id: msg.id, error: { code: e.code ?? -32603, message: e.message ?? String(e) } });
    }
  });
}
