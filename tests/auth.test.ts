// 「登录与 API」：密钥的加密保存、只传给对应的 agent、从运行记录和转给别的 agent 的内容里抹掉；
// 在 AgentCollab 里登录、取消、退出登录。用的都是假程序（假的 claude、gemini 和 ACP agent）和假密钥，不会碰真实账号。
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mockDriver } from '../src/core/agents/mock';
import { resetAgentEnvCache } from '../src/core/env';
import { OutputLines } from '../src/core/login';
import { SecretStore, checkSecretName, maskValue, plainBox, redactDeep, redactText, type SecretBox } from '../src/core/secrets';
import { desktopTuning } from '../src/core/desktop';
import { AppService, type ServiceOptions } from '../src/core/service';
import { quoteArg } from '../src/shared/args';
import type { CustomAgentInput, LoginEvent, NativeAgentId, PushMessage } from '../src/shared/types';
import { createService, mockP, runToEnd, stubDriver, tempDir } from './helpers';

const FIXTURE = resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const NODE = process.execPath;
/** 假的 API Key（不是真的） */
const KEY = 'sk-ant-test-0123456789abcdef';

// 用临时的主目录（Gemini CLI 的登录状态看 ~/.gemini），并去掉可能存在的真实密钥变量
const HOME = tempDir('ac-home-');
const saved: Record<string, string | undefined> = {};
const CLEARED = [
  'HOME',
  'GEMINI_CLI_HOME',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CODEX_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA',
  'BROWSER',
];
beforeAll(() => {
  for (const k of CLEARED) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = HOME;
  process.env.GEMINI_CLI_HOME = HOME;
  resetAgentEnvCache();
});
afterAll(() => {
  for (const k of CLEARED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetAgentEnvCache();
});

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.shutdown(1000)));
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 写一个可执行的脚本（POSIX） */
function script(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

/**
 * 假的 claude：--version、auth status / login / logout。登录时打印链接，等你粘贴授权码（good-code 算对）。
 * urls：登录时打印的链接（默认一个假地址）；登录时的 BROWSER 变量记在 <stateDir>/browser 里
 */
function fakeClaude(stateDir: string, urls = ['https://claude.example/oauth/authorize?code=true&state=abc']): string {
  return script(
    tempDir('ac-bin-'),
    'claude',
    `#!${NODE}
const fs = require('node:fs');
const path = require('node:path');
const marker = path.join(${JSON.stringify(stateDir)}, 'claude-logged-in');
const args = process.argv.slice(2);
const cmd = args.slice(0, 2).join(' ');
if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
} else if (cmd === 'auth status') {
  console.log(JSON.stringify({ loggedIn: fs.existsSync(marker) }));
} else if (cmd === 'auth logout') {
  fs.rmSync(marker, { force: true });
  console.log('Successfully logged out from your Anthropic account.');
} else if (cmd === 'auth login') {
  if (process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_KEY) {
    console.error('configured API settings leaked into the login command');
    process.exit(5);
  }
  fs.writeFileSync(path.join(${JSON.stringify(stateDir)}, 'browser'), process.env.BROWSER ?? '(unset)');
  process.stdout.write('\\u001b[1mOpening browser to sign in…\\u001b[0m\\n');
  for (const u of ${JSON.stringify(urls)}) process.stdout.write("Browser didn't open? Use the url below to sign in:\\n\\n" + u + "\\n\\n");
  process.stdout.write('Paste code here if prompted > ');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\\n');
    if (i < 0) return;
    if (buf.slice(0, i).trim() === 'good-code') {
      fs.writeFileSync(marker, args.join(' '));
      console.log('\\nLogin successful.');
      process.exit(0);
    }
    console.error('\\nOAuth error: Invalid code');
    process.exit(1);
  });
} else {
  console.error('unexpected ' + args.join(' '));
  process.exit(2);
}
`,
  );
}

/** 假的 gemini：--version；--acp 时变成假的 ACP agent（authenticate 成功后写 ~/.gemini/oauth_creds.json） */
function fakeGemini(stateDir: string, log: string, creds: string): string {
  return script(
    tempDir('ac-bin-'),
    'gemini',
    `#!${NODE}
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('0.99.0');
} else if (args[0] === '--acp') {
  process.env.FAKE_ACP_STATE = ${JSON.stringify(stateDir)};
  process.env.FAKE_ACP_LOG = ${JSON.stringify(log)};
  process.env.FAKE_ACP_CREDS_FILE = ${JSON.stringify(creds)};
  process.argv = [process.argv[0], ${JSON.stringify(FIXTURE)}];
  import(require('node:url').pathToFileURL(${JSON.stringify(FIXTURE)}).href);
} else {
  console.error('unexpected ' + args.join(' '));
  process.exit(2);
}
`,
  );
}

/** 用真正的命令行驱动（不是替身）的服务：原生适配的几家指向假程序 */
async function nativeService(
  natives: NativeAgentId[],
  paths: Partial<Record<NativeAgentId, string>>,
  extra: Partial<ServiceOptions> = {},
): Promise<AppService> {
  const dataDir = tempDir('ac-data-');
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: natives }));
  const svc = track(new AppService({ dataDir, flushMs: 5, ...extra }));
  await svc.saveSettings({ agents: Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, { path: p }])) });
  return svc;
}

/** 像真的一样的 Claude 订阅账号授权链接：授权后显示授权码（manual），或者跳回本机（local） */
const authQuery = (redirect: string) =>
  `code=true&client_id=fake-client&response_type=code&redirect_uri=${encodeURIComponent(redirect)}&scope=user%3Ainference+user%3Aprofile&code_challenge=fake-challenge&code_challenge_method=S256&state=fake-state`;
const MANUAL_Q = authQuery('https://platform.claude.com/oauth/code/callback');
const LOCAL_Q = authQuery('http://localhost:54545/callback');
const MANUAL_URL = `https://claude.com/cai/oauth/authorize?${MANUAL_Q}`;
const LOCAL_URL = `https://claude.com/cai/oauth/authorize?${LOCAL_Q}`;

const fakeInput = (env: Record<string, string> = {}): CustomAgentInput => ({ name: 'Fake Agent', kind: 'acp', command: NODE, args: [FIXTURE], env });

/** 记下登录推送，按登录编号取 */
function recorder(svc: AppService) {
  const list: { loginId: string; event: LoginEvent }[] = [];
  svc.on('push', (m: PushMessage) => {
    if (m.kind === 'login') list.push({ loginId: m.loginId, event: m.event });
  });
  const of = (id: string) => list.filter((x) => x.loginId === id).map((x) => x.event);
  const wait = async (id: string, type: LoginEvent['type'], timeoutMs = 30_000): Promise<LoginEvent> => {
    const t0 = Date.now();
    for (;;) {
      const hit = of(id).find((e) => e.type === type);
      if (hit) return hit;
      if (Date.now() - t0 > timeoutMs) throw new Error(`等不到 ${type}：${JSON.stringify(of(id))}`);
      await sleep(20);
    }
  };
  return {
    of,
    wait,
    end: async (id: string) => (await wait(id, 'end')) as Extract<LoginEvent, { type: 'end' }>,
    lines: (id: string) => of(id).flatMap((e) => (e.type === 'line' ? [e.text] : [])),
    urls: (id: string) => of(id).flatMap((e) => (e.type === 'url' ? [e.url] : [])),
    prompts: (id: string) => of(id).flatMap((e) => (e.type === 'prompt' ? [e.text] : [])),
  };
}

/** 目录里（递归）内容包含 needle 的文件 */
function filesContaining(dir: string, needle: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesContaining(p, needle));
    else if (readFileSync(p, 'utf8').includes(needle)) out.push(p);
  }
  return out;
}

/** 测试用的「钥匙串」：简单异或，能看出存的不是明文 */
const xorBox = (storage: SecretBox['storage'] = 'keychain'): SecretBox => ({
  storage,
  encrypt: (s) => Buffer.from([...Buffer.from(s, 'utf8')].map((b) => b ^ 0x5a)).toString('base64'),
  decrypt: (s) => Buffer.from([...Buffer.from(s, 'base64')].map((b) => b ^ 0x5a)).toString('utf8'),
});

describe('密钥保存', () => {
  it('加密保存、权限 600、界面上只看得到末尾几位；换了加密方式读不出来时标出来', async () => {
    const dir = tempDir('ac-secrets-');
    const store = new SecretStore(dir, () => xorBox());
    await store.load();
    await store.update('claude', { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://proxy.example.com/anthropic' });
    expect(store.values('claude')).toEqual({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://proxy.example.com/anthropic' });
    expect(store.list('claude')).toEqual([
      { name: 'ANTHROPIC_API_KEY', hint: `已设置 · 末尾 ${KEY.slice(-4)}`, secret: true },
      { name: 'ANTHROPIC_BASE_URL', hint: 'https://proxy.example.com/anthropic', secret: false },
    ]);
    expect(store.hasSecrets('claude')).toBe(true);
    expect(store.storage).toBe('keychain');

    const file = join(dir, 'secrets.json');
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain('proxy.example.com');
    // Windows 的 stat.mode 不包含用户 ACL；明文不可见和密文解密断言两端都跑。
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    else expect(statSync(file).isFile()).toBe(true);

    // 重新打开；Linux 上没有钥匙串时（basic）用的是同一套加密，也读得出来
    const again = new SecretStore(dir, () => xorBox('basic'));
    await again.load();
    expect(again.values('claude')).toEqual(store.values('claude'));
    // 网页调试模式（不加密）读不了桌面版存的：值不给，列表里标出来
    const plain = new SecretStore(dir, () => plainBox);
    await plain.load();
    expect(plain.values('claude')).toEqual({});
    expect(plain.list('claude').map((v) => v.unreadable)).toEqual([true, true]);

    // null 和空字符串都是删除
    await store.update('claude', { ANTHROPIC_API_KEY: null, ANTHROPIC_BASE_URL: '' });
    expect(store.values('claude')).toEqual({});
    expect(store.hasSecrets('claude')).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).agents).toEqual({});
  });

  it('不让设置会改变程序从哪里加载的变量；有一项不合法就一项都不改', async () => {
    const store = new SecretStore(tempDir('ac-secrets-'), () => plainBox);
    await store.load();
    for (const bad of ['PATH', 'path', 'LD_PRELOAD', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE', 'HOME', '1ABC', 'A-B', '']) {
      expect(() => checkSecretName(bad), bad).toThrow();
    }
    await expect(store.update('x-a', { GOOD_KEY: 'abcdefgh', PATH: '/evil' })).rejects.toThrow('不能在这里设置');
    await expect(store.update('x-a', { GOOD_KEY: 'line1\nline2' })).rejects.toThrow('换行');
    expect(store.values('x-a')).toEqual({});
    const many = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`VAR_${i}`, 'v']));
    await expect(store.update('x-a', many)).rejects.toThrow('最多');
    expect(store.values('x-a')).toEqual({});

    expect(maskValue('SHORT_TOKEN', 'abc')).toEqual({ hint: '已设置', secret: true });
    expect(maskValue('OPENAI_BASE_URL', 'https://x')).toEqual({ hint: 'https://x', secret: false });
    await store.update('x-a', { A_KEY: 'short', B_TOKEN: 'longer-token-value', SOME_URL: 'https://not-secret.example', C_SECRET: 'mid-secret' });
    // 只抹密钥类的、6 个字符以上的，长的先抹
    expect(store.secretValues(['x-a'])).toEqual(['longer-token-value', 'mid-secret']);
  });

  it('抹掉密钥', () => {
    expect(redactText('key=sk-abcdef123 and again sk-abcdef123', ['sk-abcdef123'])).toBe('key=*** and again ***');
    expect(redactDeep({ a: ['x sk-abcdef123'], b: { c: 'sk-abcdef123' }, n: 1, z: null }, ['sk-abcdef123'])).toEqual({ a: ['x ***'], b: { c: '***' }, n: 1, z: null });
    const same = { a: 'x' };
    expect(redactDeep(same, [])).toBe(same);
  });
});

describe('登录命令的输出', () => {
  it('去掉颜色、处理回车刷新、挑出链接；半行停住时当作在等输入', async () => {
    const got: string[] = [];
    const out = new OutputLines({ line: (t) => got.push(`line:${t}`), url: (u) => got.push(`url:${u}`), prompt: (t) => got.push(`prompt:${t}`) }, 30);
    out.push('\u001b[1mHello\u001b[0m\n');
    out.push('Loading 10%\rLoading 100%\n');
    out.push('Visit https://example.com/a?b=1. Or https://example.com/a?b=1\n');
    out.push('Paste code > ');
    await sleep(100);
    out.push('\n');
    out.end();
    expect(got).toEqual([
      'line:Hello',
      'line:Loading 100%',
      'line:Visit https://example.com/a?b=1. Or https://example.com/a?b=1',
      'url:https://example.com/a?b=1',
      'line:Paste code >',
      'prompt:Paste code >',
    ]);
  });
});

describe('密钥只传给对应的 agent', () => {
  it('检测和运行时传给它自己；别的 agent、运行记录、设置文件里都没有', async () => {
    const seen: Record<string, string | undefined> = {};
    const codexPrompts: string[] = [];
    const claude = stubDriver('claude', {
      detect: async (env) => {
        seen.detect = env.ANTHROPIC_API_KEY;
        return { id: 'claude', installed: true, loggedIn: true, version: 'stub' };
      },
      run: async (o) => {
        seen.claudeRun = o.env.ANTHROPIC_API_KEY;
        // 模拟 agent 把拿到的密钥打印出来
        o.onEvent({ type: 'text', text: `我拿到的 key 是 ${o.env.ANTHROPIC_API_KEY}` });
        o.onEvent({ type: 'log', level: 'info', text: `env: ANTHROPIC_API_KEY=${o.env.ANTHROPIC_API_KEY}` });
        return { ok: true, text: `计划：第一步改 README。顺便一提 key=${o.env.ANTHROPIC_API_KEY}` };
      },
    });
    const codex = stubDriver('codex', {
      run: async (o) => {
        seen.codexRun = o.env.ANTHROPIC_API_KEY;
        codexPrompts.push(o.prompt);
        return mockDriver.run(o);
      },
    });
    const dataDir = tempDir('ac-data-');
    const svc = track(createService(dataDir, { claude, codex }));

    const info = await svc.setAgentSecrets('claude', { ANTHROPIC_API_KEY: KEY });
    expect(info.vars).toEqual([{ name: 'ANTHROPIC_API_KEY', hint: `已设置 · 末尾 ${KEY.slice(-4)}`, secret: true }]);
    expect(info.storage).toBe('plain');
    expect(info.fields.map((f) => f.name)).toEqual(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
    expect(info.methods.map((m) => [m.id, m.kind, m.commandLine])).toEqual([
      ['claudeai', 'cli', 'claude auth login --claudeai'],
      ['console', 'cli', 'claude auth login --console'],
    ]);
    expect(info.logoutCommand).toBe('claude auth logout');
    await expect(svc.setAgentSecrets('claude', { PATH: '/evil' })).rejects.toThrow('不能在这里设置');

    expect((await svc.getAgents()).find((a) => a.id === 'claude')?.apiConfigured).toBe(true);
    expect((await svc.getAgents()).find((a) => a.id === 'codex')?.apiConfigured).toBeUndefined();
    expect(seen.detect).toBe(KEY);

    const r = await runToEnd(svc, {
      task: '做点什么',
      mode: 'pipeline',
      cwd: tempDir(),
      participants: [
        { id: 'p1', role: 'planner', agent: 'claude', permission: 'read' },
        { id: 'p2', role: 'implementer', agent: 'codex', permission: 'edit' },
        mockP('p3', 'reviewer'),
      ],
      options: { approvePlan: false },
    });
    expect(r.summary.status).toBe('done');
    expect(seen.claudeRun).toBe(KEY);
    expect(seen.codexRun).toBeUndefined();
    // 计划转给了实现者，但里面的密钥换成了 ***
    expect(codexPrompts[0]).toContain('第一步改 README');
    expect(codexPrompts[0]).toContain('key=***');
    expect(codexPrompts.join('\n')).not.toContain(KEY);
    const all = JSON.stringify(r.events);
    expect(all).not.toContain(KEY);
    expect(all).toContain('我拿到的 key 是 ***');
    // 数据目录里哪儿都找不到明文（secrets.json 在测试里不加密，但也不是明文）
    expect(filesContaining(dataDir, KEY)).toEqual([]);
  });

  it('你添加的 ACP agent：填了 Key 就从「未登录」变成「已就绪」，删除 agent 时密钥一起删掉', async () => {
    const state = tempDir('ac-acp-state-');
    const svc = track(createService());
    const id = (await svc.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_AUTH: 'required', FAKE_ACP_STATE: state }) })).customAgents[0].id;
    expect((await svc.getAgents()).find((a) => a.id === id)).toMatchObject({ installed: true, loggedIn: false });
    const info = await svc.setAgentSecrets(id, { FAKE_KEY: 'fake-key-123456', FAKE_ENDPOINT: 'https://agent.example' });
    expect(info.vars.map((v) => [v.name, v.secret, v.hint])).toEqual([
      ['FAKE_ENDPOINT', false, 'https://agent.example'],
      ['FAKE_KEY', true, '已设置'],
    ]);
    expect(info.fields).toEqual([]);
    expect((await svc.getAgents()).find((a) => a.id === id)).toMatchObject({ loggedIn: true, apiConfigured: true });
    // 设置文件里的定义没有被改（密钥不进 settings.json）
    expect((await svc.getSettings()).customAgents[0].env).toEqual({ FAKE_ACP_AUTH: 'required', FAKE_ACP_STATE: state });
    expect(readFileSync(join(svc.dataDir, 'settings.json'), 'utf8')).not.toContain('fake-key-123456');

    await svc.removeAgent(id);
    expect(JSON.parse(readFileSync(join(svc.dataDir, 'secrets.json'), 'utf8')).agents).toEqual({});
    await expect(svc.getAgentAuth(id)).rejects.toThrow('找不到这个 agent');
    await expect(svc.getAgentAuth('mock')).rejects.toThrow('不需要登录');
  });
});

describe('在 AgentCollab 里登录', () => {
  it('Claude Code：运行它自己的登录命令，粘贴授权码；不带第三方接口设置；退出登录', async () => {
    const state = tempDir('ac-claude-state-');
    const claudePath = fakeClaude(state);
    const cmd = quoteArg(claudePath);
    const svc = await nativeService(['claude'], { claude: claudePath });
    expect((await svc.getAgents()).find((a) => a.id === 'claude')).toMatchObject({ installed: true, loggedIn: false, version: '9.9.9 (Claude Code)' });
    const info = await svc.getAgentAuth('claude');
    expect(info.methods[0]).toMatchObject({ id: 'claudeai', kind: 'cli', commandLine: `${cmd} auth login --claudeai` });
    expect(info.logoutCommand).toBe(`${cmd} auth logout`);
    expect(info.terminalHint).toBe(`${cmd} auth login`);

    // 配了第三方接口地址：只在运行时用，登录命令拿不到（账号令牌不能发到别处）
    await svc.setAgentSecrets('claude', { ANTHROPIC_BASE_URL: 'https://proxy.example.com' });
    const rec = recorder(svc);
    await expect(svc.startLogin('claude', 'nope')).rejects.toThrow('不认识的登录方式');
    await expect(svc.startLogin('mock', 'x')).rejects.toThrow('不需要登录');

    // 授权码不对
    let loginId = await svc.startLogin('claude', 'claudeai');
    await rec.wait(loginId, 'prompt');
    await svc.loginInput(loginId, 'wrong');
    let end = await rec.end(loginId);
    expect(end.ok).toBe(false);
    expect(end.error).toContain('退出码 1');
    expect(rec.lines(loginId)).toContain('OAuth error: Invalid code');

    // 授权码对了
    loginId = await svc.startLogin('claude', 'claudeai');
    await expect(svc.startLogin('claude', 'console')).rejects.toThrow('正在登录');
    await rec.wait(loginId, 'prompt');
    expect(rec.urls(loginId)).toEqual(['https://claude.example/oauth/authorize?code=true&state=abc']);
    expect(rec.prompts(loginId)).toEqual(['Paste code here if prompted >']);
    await expect(svc.loginInput(loginId, 'two\nlines')).rejects.toThrow('一行');
    await svc.loginInput(loginId, '  good-code  ');
    end = await rec.end(loginId);
    expect(end).toMatchObject({ ok: true, status: { id: 'claude', loggedIn: true } });
    const lines = rec.lines(loginId);
    expect(lines[0]).toBe(`$ ${cmd} auth login --claudeai`);
    expect(lines).toContain('Opening browser to sign in…');
    expect(lines).toContain('› 已发送你输入的内容（9 个字符）');
    expect(lines).toContain('Login successful.');
    expect(readFileSync(join(state, 'claude-logged-in'), 'utf8')).toBe('auth login --claudeai');
    await expect(svc.loginInput(loginId, 'again')).rejects.toThrow('已经结束');

    // 中途取消
    loginId = await svc.startLogin('claude', 'console');
    await rec.wait(loginId, 'prompt');
    await svc.cancelLogin(loginId);
    expect(await rec.end(loginId)).toEqual({ type: 'end', ok: false, error: '已取消' });

    // 退出登录
    const after = await svc.logoutAgent('claude');
    expect(after.loggedIn).toBe(false);
    expect(existsSync(join(state, 'claude-logged-in'))).toBe(false);
    // 填了 API Key 就算已就绪
    await svc.setAgentSecrets('claude', { ANTHROPIC_API_KEY: KEY });
    expect((await svc.getAgents()).find((a) => a.id === 'claude')).toMatchObject({ loggedIn: true, apiConfigured: true });
  });

  it('用 Claude 桌面端授权：装了桌面端才列出来；授权链接换成 claude:// 交给桌面端，CLI 不再自己开浏览器', async () => {
    const state = tempDir('ac-claude-state-');
    const claudePath = fakeClaude(state, [LOCAL_URL, MANUAL_URL]);
    const cmd = quoteArg(claudePath);

    // 没装桌面端：没有这一项，硬要用也说清楚
    const none = await nativeService(['claude'], { claude: claudePath }, { claudeDesktop: { detect: async () => false, open: async () => undefined } });
    expect((await none.getAgentAuth('claude')).methods.map((m) => m.id)).toEqual(['claudeai', 'console']);
    await expect(none.startLogin('claude', 'desktop')).rejects.toThrow('没有找到 Claude 桌面端');

    const opened: string[] = [];
    let failOpen = false;
    const svc = await nativeService(
      ['claude'],
      { claude: claudePath },
      {
        claudeDesktop: {
          detect: async () => true,
          open: async (link) => {
            if (failOpen) throw new Error('没有程序处理 claude:// 链接');
            opened.push(link);
          },
        },
      },
    );
    const info = await svc.getAgentAuth('claude');
    expect(info.methods.map((m) => m.id)).toEqual(['desktop', 'claudeai', 'console']);
    expect(info.methods[0]).toMatchObject({ desktop: true, kind: 'cli', commandLine: `${cmd} auth login --claudeai` });
    expect(info.methods[1].desktop).toBeUndefined();

    const rec = recorder(svc);
    let loginId = await svc.startLogin('claude', 'desktop');
    expect(await rec.wait(loginId, 'desktop')).toEqual({ type: 'desktop', ok: true });
    // 优先用显示授权码的那个；两个链接照样显示（桌面端没反应时可以在浏览器里打开）
    expect(opened).toEqual([`claude://claude.ai/oauth/authorize?${MANUAL_Q}`]);
    expect(rec.urls(loginId)).toEqual([LOCAL_URL, MANUAL_URL]);
    expect(readFileSync(join(state, 'browser'), 'utf8')).toBe(process.platform === 'win32' ? '(unset)' : 'true');
    await rec.wait(loginId, 'prompt');
    await svc.loginInput(loginId, 'good-code');
    expect(await rec.end(loginId)).toMatchObject({ ok: true, status: { loggedIn: true } });
    expect(readFileSync(join(state, 'claude-logged-in'), 'utf8')).toBe('auth login --claudeai');

    // 普通登录：不带 BROWSER，不交给桌面端
    await svc.logoutAgent('claude');
    loginId = await svc.startLogin('claude', 'claudeai');
    await rec.wait(loginId, 'prompt');
    await svc.cancelLogin(loginId);
    await rec.end(loginId);
    expect(readFileSync(join(state, 'browser'), 'utf8')).toBe('(unset)');
    expect(opened).toHaveLength(1);
    expect(rec.of(loginId).some((e) => e.type === 'desktop')).toBe(false);

    // 交不过去：说清楚，登录接着等（可以在浏览器里打开链接、粘贴授权码）
    failOpen = true;
    loginId = await svc.startLogin('claude', 'desktop');
    expect(await rec.wait(loginId, 'desktop')).toEqual({ type: 'desktop', ok: false, error: '没有程序处理 claude:// 链接' });
    await rec.wait(loginId, 'prompt');
    await svc.cancelLogin(loginId);
    expect(await rec.end(loginId)).toMatchObject({ ok: false, error: '已取消' });
  });

  it('用 Claude 桌面端授权：只有跳回本机的链接时等一会儿再用它；一直没有授权链接就说一声', async () => {
    const saved = { ...desktopTuning };
    desktopTuning.fallbackMs = 50;
    desktopTuning.missingMs = 400;
    try {
      const opened: string[] = [];
      const claudeDesktop = { detect: async () => true, open: async (l: string) => void opened.push(l) };
      const onlyLocal = await nativeService(['claude'], { claude: fakeClaude(tempDir('ac-claude-state-'), [LOCAL_URL]) }, { claudeDesktop });
      const rec = recorder(onlyLocal);
      let loginId = await onlyLocal.startLogin('claude', 'desktop');
      expect(await rec.wait(loginId, 'desktop')).toEqual({ type: 'desktop', ok: true });
      expect(opened).toEqual([`claude://claude.ai/oauth/authorize?${LOCAL_Q}`]);
      await onlyLocal.cancelLogin(loginId);
      await rec.end(loginId);

      const noLink = await nativeService(['claude'], { claude: fakeClaude(tempDir('ac-claude-state-')) }, { claudeDesktop });
      const rec2 = recorder(noLink);
      loginId = await noLink.startLogin('claude', 'desktop');
      expect(await rec2.wait(loginId, 'desktop')).toEqual({ type: 'desktop', ok: false, error: '登录命令的输出里没有找到 Claude 订阅账号的授权链接' });
      expect(opened).toHaveLength(1);
      await noLink.cancelLogin(loginId);
      await rec2.end(loginId);
    } finally {
      Object.assign(desktopTuning, saved);
    }
  });

  it('没装、没有退出命令时说清楚', async () => {
    const svc = await nativeService(['codex', 'gemini'], { codex: join(tempDir(), 'no-such-codex') });
    await expect(svc.startLogin('codex', 'chatgpt')).rejects.toThrow('找不到');
    await expect(svc.logoutAgent('gemini')).rejects.toThrow('没有退出登录的命令');
  });

  it('Gemini CLI：通过 ACP 请它登录 Google 账号', async () => {
    const state = tempDir('ac-gemini-state-');
    const log = join(state, 'log.jsonl');
    const creds = join(HOME, '.gemini', 'oauth_creds.json');
    const geminiPath = fakeGemini(state, log, creds);
    const svc = await nativeService(['gemini'], { gemini: geminiPath });
    expect((await svc.getAgents()).find((a) => a.id === 'gemini')).toMatchObject({ installed: true, loggedIn: false });
    const info = await svc.getAgentAuth('gemini');
    expect(info.methods).toEqual([
      { id: 'oauth-personal', name: 'Google 账号', description: '在浏览器里用 Google 账号登录', kind: 'acp', commandLine: `${quoteArg(geminiPath)} --acp` },
    ]);
    expect(info.logoutCommand).toBeUndefined();
    expect(info.terminalHint).toBe(quoteArg(geminiPath));
    expect(info.fields.map((f) => f.name)).toEqual(['GEMINI_API_KEY']);

    const rec = recorder(svc);
    const loginId = await svc.startLogin('gemini', 'oauth-personal');
    const end = await rec.end(loginId);
    expect(end).toMatchObject({ ok: true, status: { id: 'gemini', loggedIn: true } });
    expect(rec.urls(loginId)).toEqual(['https://accounts.example/o/oauth2/auth?client_id=fake&state=xyz']);
    expect(rec.lines(loginId)[0]).toBe(`$ ${quoteArg(geminiPath)} --acp`);
    expect(rec.lines(loginId).some((l) => l.startsWith('Opening your browser.'))).toBe(true);
    expect(existsSync(creds)).toBe(true);
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; methodId?: string })
      .filter((e) => e.method === 'authenticate');
    expect(calls).toEqual([{ method: 'authenticate', methodId: 'oauth-personal' }]);
  });

  it('你添加的 ACP agent：它报告的终端登录、浏览器登录和 API Key 方式', async () => {
    const state = tempDir('ac-acp-state-');
    const log = join(state, 'log.jsonl');
    const svc = track(createService());
    const id = (await svc.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_AUTH: 'required', FAKE_ACP_STATE: state, FAKE_ACP_LOG: log }) })).customAgents[0].id;
    expect((await svc.getAgents()).find((a) => a.id === id)?.loggedIn).toBe(false);
    const info = await svc.getAgentAuth(id);
    expect(info.methods.map((m) => [m.id, m.kind])).toEqual([
      ['login', 'cli'],
      ['api-key', 'acp'],
      ['browser', 'acp'],
    ]);
    expect(info.methods[0].commandLine.startsWith('FAKE_LOGIN=1 ')).toBe(true);
    expect(info.terminalHint).toBe(info.methods[0].commandLine);
    expect(info.fields).toEqual([]);
    expect(info.logoutCommand).toBeUndefined();

    const rec = recorder(svc);
    const authed = join(state, 'fake-acp-authed');
    // 终端登录（带上它要求的环境变量 FAKE_LOGIN=1），授权码在对话框里粘贴
    let loginId = await svc.startLogin(id, 'login');
    await rec.wait(loginId, 'prompt');
    expect(rec.urls(loginId)).toEqual(['https://login.example/device?user_code=FAKE-1234']);
    await svc.loginInput(loginId, 'good-code');
    let end = await rec.end(loginId);
    expect(end).toMatchObject({ ok: true, status: { loggedIn: true } });
    expect(readFileSync(authed, 'utf8')).toBe('terminal');

    // 浏览器登录：ACP 的 authenticate；它打到标准错误的链接转给界面
    rmSync(authed);
    loginId = await svc.startLogin(id, 'browser');
    end = await rec.end(loginId);
    expect(end).toMatchObject({ ok: true, status: { loggedIn: true } });
    expect(rec.urls(loginId)).toEqual(['https://accounts.example/o/oauth2/auth?client_id=fake&state=xyz']);
    expect(readFileSync(authed, 'utf8')).toBe('browser');

    // API Key 方式：没填 Key 时它自己报错；填了以后成功
    rmSync(authed);
    loginId = await svc.startLogin(id, 'api-key');
    end = await rec.end(loginId);
    expect(end.ok).toBe(false);
    expect(end.error).toContain('FAKE_KEY is not set');
    expect(end.status?.loggedIn).toBe(false);
    await svc.setAgentSecrets(id, { FAKE_KEY: 'fake-key-123456' });
    loginId = await svc.startLogin(id, 'api-key');
    expect(await rec.end(loginId)).toMatchObject({ ok: true, status: { loggedIn: true, apiConfigured: true } });

    const methods = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; methodId?: string })
      .filter((e) => e.method === 'authenticate')
      .map((e) => e.methodId);
    expect(methods).toEqual(['browser', 'api-key', 'api-key']);
  });

  it('取消等浏览器的登录；退出应用时结束所有登录', async () => {
    const state = tempDir('ac-acp-state-');
    const svc = track(createService());
    const id = (await svc.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_AUTH: 'required', FAKE_ACP_STATE: state, FAKE_ACP_AUTH_SLOW: '1' }) })).customAgents[0].id;
    await svc.getAgents();
    const rec = recorder(svc);
    let loginId = await svc.startLogin(id, 'browser');
    await rec.wait(loginId, 'url');
    await expect(svc.startLogin(id, 'browser')).rejects.toThrow('正在登录');
    await svc.cancelLogin(loginId);
    expect(await rec.end(loginId)).toEqual({ type: 'end', ok: false, error: '已取消' });
    expect(existsSync(join(state, 'fake-acp-authed'))).toBe(false);

    loginId = await svc.startLogin(id, 'browser');
    await rec.wait(loginId, 'url');
    svc.cancelLogins();
    expect(await rec.end(loginId)).toEqual({ type: 'end', ok: false, error: '已取消' });
  });
});
