// 端到端检查「多账号」：一个 CLI 登录几个账号，一个账号的额度用完了，一键换另一个接着做。
// 驱动构建好的桌面版（先 npm run build），用假的 Claude Code（tests/fixtures/fake-claude.mjs，FAKE_CLAUDE_STRICT_LOGIN=1：
// 每个配置目录是一个账号，登录时粘贴的授权码就是「账号」，回答里带着它；目录里有 .fake-limit 时报额度用完了），不调用任何模型。
// 用法：npm run e2e:accounts [-- <截图目录>]
// HOME、数据目录、用量数据库、演示项目都放在新建的临时目录里，跑完删掉；不碰你的账号和数据。
// 用 --password-store=basic 启动（不碰系统钥匙串）；打开网页的调用被换成只记下来（不会打开浏览器，也不会打开 Claude 桌面端）。
// AGENT_COLLAB_CLAUDE_DESKTOP=1：当作装了 Claude 桌面端，检查「用 Claude 桌面端授权」（交给桌面端的 claude:// 链接也只记下来）。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(join(ROOT, 'package.json'));
const { _electron: electron } = require('playwright-core');
/** electron 包导出的就是可执行文件的路径 */
const ELECTRON = require('electron');

if (!existsSync(join(ROOT, 'out/main/index.js'))) {
  console.error('还没有构建：先运行 npm run build');
  process.exit(2);
}
if (process.platform === 'win32') {
  console.error('这个检查用 sh 写的假 CLI，只能在 Linux / macOS 上跑');
  process.exit(2);
}

const SHOTS = resolve(process.argv[2] ?? join(tmpdir(), 'agent-collab-e2e-accounts'));
mkdirSync(SHOTS, { recursive: true });
const WORK = mkdtempSync(join(tmpdir(), 'ac-e2e-acc-'));
const HOME = join(WORK, 'home');
const DATA = join(WORK, 'data');
const PROJ = join(WORK, 'proj');
const BIN = join(WORK, 'bin');
for (const d of [HOME, DATA, PROJ, BIN]) mkdirSync(d, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# 演示项目\n');
const NODE = process.execPath;
const MAIN = join(HOME, '.claude');
mkdirSync(MAIN, { recursive: true });
// 默认账号（~/.claude）已经登录了
writeFileSync(join(MAIN, '.fake-login'), 'code-main');

// 假的 claude 命令（分账号）
const CLAUDE = join(BIN, 'claude');
writeFileSync(CLAUDE, `#!/bin/sh\nFAKE_CLAUDE_STRICT_LOGIN=1 exec "${NODE}" "${join(ROOT, 'tests/fixtures/fake-claude.mjs')}" "$@"\n`);
chmodSync(CLAUDE, 0o755);

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: Boolean(ok), extra });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ nativeAgents: ['claude'], showMockAgent: true, agents: { claude: { path: CLAUDE } } }));

const env = { ...process.env };
for (const k of [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CONFIG_DIR',
  'CODEX_API_KEY',
  'CODEX_HOME',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GEMINI_CLI_HOME',
  'GOOGLE_API_KEY',
  'ELECTRON_RUN_AS_NODE',
])
  delete env[k];
Object.assign(env, {
  HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_DATA_HOME: join(HOME, '.local/share'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  AGENT_COLLAB_DATA: DATA,
  AGENT_COLLAB_MONITOR_DB: join(WORK, 'usage.db'),
  AGENT_COLLAB_MONITOR_ROOTS: join(ROOT, 'native/tokenpulse/tests/fixtures/claude-code/projects'),
  // 只找得到假的 claude（找不到真的 claude、codex、gemini）
  PATH: `${BIN}:${dirname(NODE)}:/usr/bin:/bin`,
  // 当作装了 Claude 桌面端（不去查本机）
  AGENT_COLLAB_CLAUDE_DESKTOP: '1',
  SHELL: '/bin/sh',
});

let app;
let page;

async function launch() {
  app = await electron.launch({
    executablePath: ELECTRON,
    args: ['--no-sandbox', '--password-store=basic', ROOT],
    env,
    timeout: 90_000,
  });
  page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.__opened = [];
    globalThis.__external = [];
    shell.openPath = async (p) => {
      globalThis.__opened.push(p);
      return '';
    };
    // 登录链接、交给 Claude 桌面端的链接都不真的打开
    shell.openExternal = async (u) => {
      globalThis.__external.push(u);
    };
    BrowserWindow.getAllWindows()[0].setSize(1440, 920);
  });
}

async function shot(name) {
  await page.waitForTimeout(800);
  const b64 = await app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('index.html')) ?? BrowserWindow.getAllWindows()[0];
    return (await w.webContents.capturePage()).toPNG().toString('base64');
  });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(b64, 'base64'));
}

// 现在看得到的那一栏；「设置」里是现在打开的那个分页
const sec = () => page.locator('.app-section:not([hidden]):not(.settings-hub), .app-section.settings-hub:not([hidden]) .hub-panel:not([hidden])');
const nb = (s) => s.replace(/\s+/g, ' ').trim();
async function waitFor(fn, what, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await page.waitForTimeout(120);
  }
}
const api = (method, ...args) => page.evaluate(([m, a]) => window.collab.call(m, ...a), [method, args]);
const accounts = () => api('getAccounts', 'claude');
async function openTab(name) {
  await page.locator('.rail-btn:has-text("设置")').click();
  await page.locator(`.hub-tab:has-text("${name}")`).click();
}
const card = () => sec().locator('.agent-card[data-agent="claude"]');
const dialog = () => page.locator('.modal:has-text("登录与 API · Claude Code")');
async function openDialog() {
  await openTab('Agent 管理');
  await card().locator('button:has-text("登录与 API")').click();
  await dialog().locator('.accounts-section').waitFor({ timeout: 20_000 });
}
async function closeDialog() {
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'detached', timeout: 10_000 });
}
const row = (name) => dialog().locator(`.account-row[data-account="${name}"]`);
const chatBodies = () => sec().locator('.cli-chat .cli-msg-body').allInnerTexts();
const cliWindows = () => api('listCliWindows');

try {
  await launch();

  // ---------- 加账号、给它登录 ----------
  await openTab('Agent 管理');
  await card().waitFor({ timeout: 30_000 });
  await waitFor(async () => (await card().innerText()).includes('已就绪'), 'Claude Code 检测出已经登录（已就绪）');
  check('一开始只有一个账号：卡片上没有换账号的下拉框', !(await card().locator('.agent-account').count()));
  await card().locator('button:has-text("登录与 API")').click();
  await dialog().locator('.accounts-section').waitFor({ timeout: 20_000 });
  await row('默认账号').locator('.state.on').waitFor({ timeout: 20_000 });
  check('对话框里有「账号」：默认账号，已登录', (await dialog().locator('.account-row').count()) === 1);
  check('只有一个账号时提示可以加账号', (await dialog().locator('.accounts-section').innerText()).includes('一键换另一个接着做'));
  check('说明里提醒只用自己的账号、条款自己看', (await dialog().locator('.accounts-section').innerText()).includes('只用你自己的账号'));

  await dialog().locator('.accounts-section button:has-text("加账号")').click();
  await dialog().locator('input[placeholder^="给账号起个名字"]').fill('副号');
  check('默认带上默认账号的个人设置', await dialog().locator('.account-add .check-row input').isChecked());
  await shot('acc-01-add');
  await dialog().locator('.account-add button:has-text("加上")').click();
  await row('副号').waitFor({ timeout: 15_000 });
  await row('副号').locator('.state.warn:has-text("没登录")').waitFor({ timeout: 20_000 });
  check('加好了「副号」，检测出还没登录', true);
  check('加好后选中了它，下面「登录账号」是给它登录', (await row('副号').getAttribute('class')).includes('selected') && (await dialog().locator('.auth-target').innerText()) === '给「副号」登录');
  check('「正在用」的还是默认账号', await row('默认账号').locator('.chip:has-text("正在用")').count());
  let info = await accounts();
  const sub = info.accounts.find((a) => a.name === '副号');
  check('副号的配置目录建在数据目录里', sub?.dir?.startsWith(join(DATA, 'accounts', 'claude')), sub?.dir);

  await dialog().locator('.auth-method-row[data-method="claudeai"] button:has-text("登录")').click();
  await dialog().locator('.login-url code:has-text("claude.example")').waitFor({ timeout: 20_000 });
  check('登录命令给出了登录链接（显示在对话框里）', true);
  await dialog().locator('.login-input input').fill('code-sub');
  await dialog().locator('.login-input button:has-text("发送")').click();
  await row('副号').locator('.state.on').waitFor({ timeout: 20_000 });
  check('粘贴授权码后副号登录好了', true);
  check('登录信息存进了副号自己的目录', readFileSync(join(sub.dir, '.fake-login'), 'utf8') === 'code-sub');
  check('默认账号的登录信息没动', readFileSync(join(MAIN, '.fake-login'), 'utf8') === 'code-main');
  check('没有打开浏览器（链接只显示）', (await app.evaluate(() => globalThis.__external.length)) === 0);
  await shot('acc-02-logged-in');
  await closeDialog();
  await card().locator('.agent-account select').waitFor({ timeout: 10_000 });
  check('有两个账号后，卡片上可以直接换账号', (await card().locator('.agent-account select').inputValue()) === 'default');

  // ---------- 运行中默认账号的额度用完了：卡片上一键换成副号，这一步重做 ----------
  writeFileSync(join(MAIN, '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
  const task = '看看这个仓库是做什么的';
  const runId = await api('startRun', {
    task,
    mode: 'council',
    cwd: PROJ,
    participants: [
      { id: 'm1', role: 'member', agent: 'claude', permission: 'read' },
      { id: 'm2', role: 'member', agent: 'mock', permission: 'read' },
      { id: 'chair', role: 'chair', agent: 'mock', permission: 'read' },
    ],
    options: { peerReview: false },
  });
  await openTab('协同运行');
  await sec().locator(`.run-item:has-text("${task}")`).first().click();
  const ask = sec().locator('.ask-card.pending:has-text("额度用完了")');
  await ask.waitFor({ timeout: 60_000 });
  const q = nb(await ask.locator('.ask-question').innerText());
  check('弹出卡片：默认账号的额度用完了，写着预计几点恢复', q.startsWith('Claude Code 的「默认账号」额度用完了，预计'), q);
  const opts = await ask.locator('.ask-actions button').allInnerTexts();
  check('卡片上可以换成副号、等恢复、重新检查、不换', ['换成「副号」继续', '等到', '重新检查账号', '不换了'].every((w, i) => nb(opts[i] ?? '').startsWith(w)), opts.map(nb).join(' | '));
  await sec().locator('.turn-error.limit').first().waitFor({ timeout: 10_000 });
  check('那一步标着「额度用完了」（不是普通的出错）', (await sec().locator('.turn-error.limit').first().innerText()).includes('「默认账号」的额度用完了'));
  await shot('acc-03-ask');
  await ask.locator('button:has-text("换成「副号」继续")').click();
  await waitFor(async () => (await api('listRuns')).find((r) => r.id === runId)?.status === 'done', '运行做完', 60_000);
  const evs = await api('getRunEvents', runId);
  const m1 = evs.filter((e) => e.type === 'turn.end' && e.pid === 'm1');
  check('换成副号后这一步重做了，答的是副号', m1.length === 2 && !m1[0].ok && m1[0].limit?.accountId === 'default' && m1[1].ok && m1[1].text.includes('收到（code-sub）'), m1.map((e) => e.text).join(' / '));
  await waitFor(async () => (await sec().locator('.account-chip').allInnerTexts()).some((t) => t.includes('副号')), '时间线上标着用的账号');
  check('时间线上每一步标着用的哪个账号', (await sec().locator('.account-chip').allInnerTexts()).map(nb).join(',').includes('默认账号'));
  check('有一条说明：换成了副号接着做', evs.some((e) => e.type === 'note' && e.text.includes('换成 Claude Code 的「副号」')));
  info = await accounts();
  check('现在用的是副号；默认账号记着额度用完了', info.active === sub.id && info.accounts[0].limited, JSON.stringify(info.accounts.map((a) => [a.name, a.active, a.limited])));
  await shot('acc-04-switched');

  // ---------- CLI 会话窗口：副号也用完了，提示条上一键换回默认账号再发一次 ----------
  rmSync(join(MAIN, '.fake-limit'), { force: true });
  writeFileSync(join(sub.dir, '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
  await openDialog();
  await row('默认账号').locator('button:has-text("已恢复")').click();
  await waitFor(async () => !(await row('默认账号').locator('button:has-text("已恢复")').count()), '清掉默认账号的「额度用完」');
  check('默认账号的额度恢复了：点「已恢复」清掉记号', !(await accounts()).accounts[0].limited);
  await closeDialog();

  await openTab('CLI 窗口');
  await sec().locator('h1:has-text("新开 CLI 窗口")').waitFor({ timeout: 30_000 });
  await sec().locator('input[placeholder^="项目所在的文件夹"]').fill(PROJ);
  await sec().locator('.cli-view-card:has-text("会话窗口")').click();
  await sec().locator('.start-bar button:has-text("打开")').click();
  await sec().locator('.cli-chat').waitFor({ timeout: 15_000 });
  await sec().locator('.cli-page [data-window-account]').waitFor({ timeout: 10_000 });
  check('窗口顶上显示现在用的账号', nb(await sec().locator('.cli-page [data-window-account]').innerText()).includes('账号 副号'));
  const input = sec().locator('.cli-composer .composer-input');
  await input.fill('你好');
  await input.press('Enter');
  const banner = sec().locator('.limit-banner');
  await banner.waitFor({ timeout: 30_000 });
  const bt = nb(await banner.innerText());
  check('提示条：副号的额度用完了，可以换成默认账号再发一次', bt.includes('「副号」的额度用完了') && (await banner.locator('button:has-text("换成「默认账号」再发一次")').count()) === 1, bt);
  check('没发成的那条记在窗口上（重新读记录后提示条还在）', (await cliWindows())[0]?.limit?.prompt === '你好');
  await page.waitForTimeout(1500);
  check('处理完重新读了记录，提示条还在', (await banner.count()) === 1);
  await shot('acc-05-chat-limit');
  await banner.locator('button:has-text("换成「默认账号」再发一次")').click();
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('收到（code-main）：你好')), '换回默认账号后重发的回答');
  check('一键换成默认账号，把那条消息再发了一次', true);
  await waitFor(async () => !(await cliWindows()).some((w) => w.busy), '处理完');
  await banner.waitFor({ state: 'detached', timeout: 10_000 });
  check('重发成功后提示条没了', true);
  check('窗口顶上的账号跟着变了', nb(await sec().locator('.cli-page [data-window-account]').innerText()).includes('账号 默认账号'));
  const [w1] = await cliWindows();
  const sessionFile = join(MAIN, 'projects', PROJ.replace(/[^a-zA-Z0-9]/g, '-'), `${w1.sessionId}.jsonl`);
  check('会话跟着到了默认账号的目录，接着同一个会话', existsSync(sessionFile) && readFileSync(sessionFile, 'utf8').includes('收到（code-main）：你好'), w1.sessionId);
  await shot('acc-06-chat-resent');

  // 用默认账号读 12 个大文件（下面自动换号时，较早的 2 次读文件结果不带过去）
  await input.fill('读12个大文件');
  await input.press('Enter');
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('收到（code-main）：读12个大文件')), '读大文件的回答');
  await waitFor(async () => !(await cliWindows()).some((w) => w.busy), '处理完');
  check('默认账号读了 12 个大文件', readFileSync(sessionFile, 'utf8').split('"name":"Read"').length === 13);

  // ---------- 打开「自动换」：会话窗口里额度用完了自动换号重发 ----------
  rmSync(join(sub.dir, '.fake-limit'), { force: true });
  writeFileSync(join(MAIN, '.fake-limit'), String(Math.floor(Date.now() / 1000) + 3600));
  await openDialog();
  await row('副号').locator('button:has-text("已恢复")').click();
  await waitFor(async () => !(await row('副号').locator('button:has-text("已恢复")').count()), '清掉副号的「额度用完」');
  check('「换号时精简上下文」默认打开', await dialog().locator('.accounts-section .check-row:has-text("精简上下文") input').isChecked());
  await dialog().locator('.accounts-section .check-row:has-text("自动换") input').check();
  await waitFor(async () => (await accounts()).autoSwitch, '打开自动换');
  check('打开了「额度用完时自动换」', true);
  await shot('acc-07-auto');
  await closeDialog();
  await openTab('CLI 窗口');
  await input.fill('再来一次');
  await input.press('Enter');
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('收到（code-sub）：再来一次')), '自动换号重发的回答');
  check('自动换成副号把这条消息又发了一次（不用点）', true);
  await waitFor(async () => !(await cliWindows()).some((w) => w.busy), '处理完');
  const auto = sec().locator('.limit-banner[data-limit-banner="auto"]');
  await auto.waitFor({ timeout: 10_000 });
  check('提示条说明了自动换号重发（没有要点的按钮）', nb(await auto.innerText()).includes('自动换成「副号」') && !(await auto.locator('button:has-text("再发一次")').count()), nb(await auto.innerText()));
  await shot('acc-08-auto-resent');
  await auto.locator('button[aria-label="关掉这条提示"]').click();
  await auto.waitFor({ state: 'detached', timeout: 10_000 });
  check('关掉提示后窗口上也清掉了', !(await cliWindows())[0]?.limit);

  // 会话带到副号时精简了：较早的 2 次读文件结果没带过去，提示条说了省多少；会话窗口里还看得到原来的输出
  const carry = sec().locator('.carry-banner[data-carry-banner="resume"]');
  await carry.waitFor({ timeout: 10_000 });
  const ct = nb(await carry.innerText());
  check('提示条：换到副号接着会话，较早的 2 条工具输出没带过去，写着省了多少', ct.includes('换到「副号」接着这个会话') && ct.includes('较早的 2 条工具输出没带过去') && /省了 \d+%/.test(ct), ct);
  const [w2] = await cliWindows();
  check('窗口上记着精简前后的大小', w2.carry?.how === 'resume' && w2.carry.stats.masked === 2 && w2.carry.stats.after < w2.carry.stats.before, JSON.stringify(w2.carry));
  const subFile = join(sub.dir, 'projects', PROJ.replace(/[^a-zA-Z0-9]/g, '-'), `${w2.sessionId}.jsonl`);
  const carried = existsSync(subFile) ? readFileSync(subFile, 'utf8') : '';
  check('副号里的会话：较早的 2 次读文件结果换成了占位说明，默认账号里的没动', carried.split('[换账号时没带过来的较早工具输出').length === 3 && !readFileSync(sessionFile, 'utf8').includes('[换账号时没带过来'));
  const tr = await api('getCliTranscript', w2.id);
  const outs = tr.messages.flatMap((m) => m.parts).filter((p) => p.kind === 'tool').map((p) => p.output ?? '');
  check('会话窗口里 12 次读文件的输出都还看得到（不显示占位说明）', outs.length === 12 && outs.every((o) => o.startsWith('大文件 ')), String(outs.length));
  await shot('acc-09-carry');
  await carry.locator('button[aria-label="关掉这条提示"]').click();
  await carry.waitFor({ state: 'detached', timeout: 10_000 });
  check('关掉「省了多少」的提示后窗口上也清掉了', !(await cliWindows())[0]?.carry);

  // ---------- 卡片上的下拉框换账号 ----------
  rmSync(join(MAIN, '.fake-limit'), { force: true });
  await openTab('Agent 管理');
  await card().locator('.agent-account select').selectOption('default');
  await waitFor(async () => (await accounts()).active === 'default', '卡片上换回默认账号');
  check('在卡片上的下拉框里换回默认账号', true);
  await page.locator('.toasts:has-text("换成了「默认账号」")').waitFor({ timeout: 10_000 });
  check('换账号后有提示', true);
  await shot('acc-10-card');

  // ---------- 用 Claude 桌面端授权：授权页交给桌面端（这里只记下来），把授权码粘贴回来 ----------
  await app.evaluate(() => {
    globalThis.__external = [];
  });
  await openDialog();
  const methods = await dialog()
    .locator('.auth-method-row')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-method')));
  check('装了 Claude 桌面端时，第一种登录方式是「用 Claude 桌面端授权」', methods[0] === 'desktop' && methods.includes('claudeai'), methods.join(','));
  await dialog().locator('.accounts-section button:has-text("加账号")').click();
  await dialog().locator('input[placeholder^="给账号起个名字"]').fill('桌面号');
  await dialog().locator('.account-add button:has-text("加上")').click();
  await row('桌面号').locator('.state.warn:has-text("没登录")').waitFor({ timeout: 20_000 });
  await dialog().locator('.auth-method-row[data-method="desktop"] button:has-text("去授权")').click();
  await dialog().locator('.desktop-auth[data-desktop="opened"]').waitFor({ timeout: 20_000 });
  const ext = await app.evaluate(() => globalThis.__external);
  check(
    '授权页交给了 Claude 桌面端：claude://claude.ai/oauth/authorize，参数原样',
    ext.length === 1 && ext[0].startsWith('claude://claude.ai/oauth/authorize?') && ext[0].includes('client_id=fake-client') && ext[0].includes('state=fake-state'),
    ext.join(' '),
  );
  const desk = (await accounts()).accounts.find((a) => a.name === '桌面号');
  check('登录命令带着 BROWSER=true（CLI 不再自己打开浏览器）', readFileSync(join(desk.dir, '.fake-browser'), 'utf8') === 'true');
  const tip = nb(await dialog().locator('.desktop-auth').innerText());
  check('提示出现授权页就点「授权」，再把授权码粘贴回来', tip.includes('点「授权」') && tip.includes('粘贴'), tip);
  check('不再说「已在桌面端打开授权页」（桌面端可能只跳到前台）', !tip.includes('已在 Claude 桌面端打开授权页'), tip);
  await dialog().locator('.desktop-auth button:has-text("在浏览器里打开")').click();
  const ext2 = await app.evaluate(() => globalThis.__external);
  check(
    '桌面端没出授权页时，「在浏览器里打开」打开的是 CLI 原来的 https 授权链接',
    ext2.length === 2 && ext2[1].startsWith('https://claude.com/cai/oauth/authorize?') && ext2[1].includes('state=fake-state'),
    ext2.join(' '),
  );
  check('授权链接照样显示（桌面端没反应时可以在浏览器里打开）', (await dialog().locator('.login-url code:has-text("claude.com/cai/oauth/authorize")').count()) === 1);
  await shot('acc-11-desktop-auth');
  await dialog().locator('.login-input input').fill('code-desk');
  await dialog().locator('.login-input button:has-text("发送")').click();
  await row('桌面号').locator('.state.on').waitFor({ timeout: 20_000 });
  check('粘贴授权码后「桌面号」登录好了，登录信息存进它自己的目录', readFileSync(join(desk.dir, '.fake-login'), 'utf8') === 'code-desk');
  await closeDialog();
} catch (e) {
  check('脚本出错', false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  if (page) {
    try {
      const b64 = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
      writeFileSync(join(SHOTS, 'error.png'), Buffer.from(b64, 'base64'));
    } catch {
      /* 忽略 */
    }
  }
} finally {
  await app?.close().catch(() => undefined);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过 · 截图在 ${SHOTS}`);
  rmSync(WORK, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
