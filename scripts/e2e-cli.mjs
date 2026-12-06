// 端到端检查「CLI」一栏：驱动构建好的桌面版（先 npm run build），用假的 Claude Code（tests/fixtures/fake-claude.mjs），不调用任何模型。
// 用法：npm run e2e:cli [-- <截图目录>]
// HOME（也就是 ~/.claude、~/.codex、~/.gemini）、数据目录、用量数据库、演示项目都放在新建的临时目录里，跑完删掉：
// 读不到你自己的 CLI 会话，也不会碰你的数据和 agent。用 --password-store=basic 启动（不碰系统钥匙串）。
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

const SHOTS = resolve(process.argv[2] ?? join(tmpdir(), 'agent-collab-e2e-cli'));
mkdirSync(SHOTS, { recursive: true });
const WORK = mkdtempSync(join(tmpdir(), 'ac-e2e-cli-'));
const HOME = join(WORK, 'home');
const DATA = join(WORK, 'data');
const PROJ = join(WORK, 'proj');
const OTHER = join(WORK, 'other');
const BIN = join(WORK, 'bin');
for (const d of [HOME, DATA, PROJ, OTHER, BIN]) mkdirSync(d, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# 演示项目\n');
const NODE = process.execPath;

// 假的 claude 命令
const CLAUDE = join(BIN, 'claude');
writeFileSync(CLAUDE, `#!/bin/sh\nexec "${NODE}" "${join(ROOT, 'tests/fixtures/fake-claude.mjs')}" "$@"\n`);
chmodSync(CLAUDE, 0o755);

// 一个在 AgentCollab 之外开的 Claude Code 会话（「历史会话」里应该列出来）
const SEED = '0a1b2c3d-1111-4222-8333-444455556666';
{
  const dir = join(HOME, '.claude', 'projects', OTHER.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const base = { sessionId: SEED, cwd: OTHER, entrypoint: 'cli', isSidechain: false, userType: 'external', version: '2.0.0' };
  const t = (s) => new Date(Date.now() - 3_600_000 + s * 1000).toISOString();
  const lines = [
    { type: 'user', ...base, uuid: 'u1', parentUuid: null, timestamp: t(0), message: { role: 'user', content: '看看 README 写了什么' } },
    {
      type: 'assistant',
      ...base,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: t(5),
      message: { id: 'msg_seed', role: 'assistant', model: 'fake-model', content: [{ type: 'text', text: 'README 里只有一个标题。' }] },
    },
  ];
  writeFileSync(join(dir, `${SEED}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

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
  'CODEX_API_KEY',
  'CODEX_HOME',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ELECTRON_RUN_AS_NODE',
])
  delete env[k];
Object.assign(env, {
  HOME,
  CLAUDE_CONFIG_DIR: join(HOME, '.claude'),
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_DATA_HOME: join(HOME, '.local/share'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  AGENT_COLLAB_DATA: DATA,
  AGENT_COLLAB_MONITOR_DB: join(WORK, 'usage.db'),
  AGENT_COLLAB_MONITOR_ROOTS: join(ROOT, 'native/tokenpulse/tests/fixtures/claude-code/projects'),
  // 只找得到假的 claude（找不到真的 claude、codex、gemini）
  PATH: `${BIN}:${dirname(NODE)}:/usr/bin:/bin`,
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
    shell.openPath = async (p) => {
      globalThis.__opened.push(p);
      return '';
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

// 现在看得到的那一栏；「设置」里是现在打开的那个分页（CLI 窗口在「设置」里）
const sec = () => page.locator('.app-section:not([hidden]):not(.settings-hub), .app-section.settings-hub:not([hidden]) .hub-panel:not([hidden])');
/** 打开「设置 → CLI 窗口」 */
async function openCli() {
  await page.locator('.rail-btn:has-text("设置")').click();
  await page.locator('.hub-tab:has-text("CLI 窗口")').click();
}
const clean = (s) => s.replace(/ /g, ' ');
/** 终端里现在显示的文字（xterm 的 DOM 渲染：一行一个 div） */
const termText = async () => clean(await sec().locator('.cli-term .xterm-rows').innerText().catch(() => ''));
async function waitFor(fn, what, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await page.waitForTimeout(120);
  }
}
async function waitTerm(text, what, timeout) {
  try {
    await waitFor(async () => (await termText()).includes(text), what, timeout);
  } catch {
    throw new Error(`等待超时：${what}（终端里没出现「${text}」，现在显示的是：${(await termText()).slice(-400)}）`);
  }
}
const chatUserTexts = () => sec().locator('.cli-chat .msg-text').allInnerTexts();
const chatBodies = () => sec().locator('.cli-chat .cli-msg-body').allInnerTexts();
const windows = () => page.evaluate(() => window.collab.call('listCliWindows'));

/** 整个窗口不该滚动（每一栏有自己的滚动区） */
async function windowStays(what) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('.app-section:not([hidden]) .page, .app-section:not([hidden]) .timeline')) el.scrollTop = el.scrollHeight;
  });
  await page.mouse.move(700, 400);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 800);
  await page.waitForTimeout(300);
  const m = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, vh: innerHeight, y: scrollY }));
  check(`${what}：整个窗口不跟着滚`, m.sh <= m.vh + 1 && m.y === 0, `页面高 ${m.sh}，窗口高 ${m.vh}，窗口滚了 ${m.y}`);
}

try {
  await launch();

  // ---------- 新开窗口：终端 ----------
  check('切换栏上没有 CLI（收进了设置）', !(await page.locator('.rail-btn:has-text("CLI")').count()));
  await openCli();
  await sec().locator('h1:has-text("新开 CLI 窗口")').waitFor({ timeout: 30_000 });
  check('打开「设置 → CLI 窗口」：还没有窗口时是新开窗口页', true);
  check('窗口标题跟着栏目和分页', (await page.title()) === 'AgentCollab · 设置 · CLI 窗口', await page.title());
  const agentSel = sec().locator('.card:has(.step:text-is("1")) select');
  check('默认选能开终端的 Claude Code', (await agentSel.inputValue()) === 'claude', await agentSel.inputValue());
  await sec().locator('input[placeholder^="项目所在的文件夹"]').fill(PROJ);
  check('默认方式是终端', await sec().locator('.cli-view-card.active:has-text("终端")').count());
  await windowStays('新开窗口页');
  await shot('cli-01-new');
  await sec().locator('.start-bar button:has-text("打开")').click();
  await sec().locator('.cli-page .cli-term').waitFor({ timeout: 15_000 });
  await waitTerm('Fake Claude Code', '新开的窗口直接启动了 CLI');
  check('新开的窗口直接在终端里启动了 Claude Code', true);
  check('侧栏里有这个窗口，标着终端在运行', await sec().locator('.cli-item.active .cli-live-dot').count());
  check('标题栏显示终端运行中', await sec().locator('.cli-page .status-badge:has-text("终端运行中")').count());

  await sec().locator('.cli-term').click();
  await page.keyboard.type('hello');
  await page.keyboard.press('Enter');
  await waitTerm('收到：hello', '在终端里打字，CLI 回答了');
  check('在终端里打字，CLI 回答了', true);
  await page.keyboard.type('/size');
  await page.keyboard.press('Enter');
  await waitTerm('size ', '终端大小');
  const size = /size (\d+)x(\d+)/.exec(await termText());
  check('CLI 拿到的终端大小跟着窗口（不是默认的 100x30）', size && (Number(size[1]) !== 100 || Number(size[2]) !== 30) && Number(size[1]) > 60, size?.[0]);
  await shot('cli-02-terminal');

  // 切到设置里别的分页、别的栏目再回来：终端一直在
  await page.locator('.hub-tab:has-text("协同运行")').click();
  await page.waitForTimeout(300);
  const tabCount = await page.locator('.hub-tab:has-text("CLI 窗口") .hub-count').innerText().catch(() => '');
  check('在设置的别的分页时，「CLI 窗口」分页上显示正在运行的窗口数', tabCount === '1', tabCount || '(没有)');
  await page.locator('.rail-btn:has-text("项目组")').click();
  await page.waitForTimeout(300);
  const railCount = await page.locator('.rail-btn:has-text("设置") .rail-count').innerText().catch(() => '');
  check('在别的栏目时，切换栏的「设置」上显示正在运行的 CLI 窗口数', railCount === '1', railCount || '(没有)');
  await openCli();
  await page.waitForTimeout(300);
  check('切回来终端内容还在', (await termText()).includes('收到：hello'));

  // ---------- 会话窗口：终端还在运行时不能发 ----------
  await sec().locator('.cli-page .seg-btn:has-text("会话窗口")').click();
  await sec().locator('.cli-chat').waitFor({ timeout: 10_000 });
  await sec().locator('.cli-chat-banner').waitFor({ timeout: 10_000 });
  check('终端还在运行时，会话窗口提示先结束终端', true);
  check('这时发送按钮不能点', await sec().locator('.cli-composer button:has-text("发送")').isDisabled());
  await waitFor(async () => (await chatUserTexts()).includes('hello'), '会话窗口里看得到终端里聊的（读 CLI 自己的会话文件）');
  check('会话窗口里看得到终端里聊的', (await chatBodies()).some((t) => t.includes('收到：hello')));
  await shot('cli-03-chat-blocked');

  await sec().locator('.cli-chat-banner button:has-text("结束终端")').click();
  await sec().locator('.cli-chat-banner').waitFor({ state: 'detached', timeout: 15_000 });
  const input = sec().locator('.cli-composer .composer-input');
  await input.click();
  await input.fill('读文件 看看');
  await input.press('Enter');
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('收到：读文件 看看')), '会话窗口里回答了');
  check('会话窗口里回答了（接着同一个会话）', true);
  await waitFor(async () => !(await windows()).some((w) => w.busy), '处理完');
  await page.waitForTimeout(1200);
  check('工具调用显示成卡片', (await sec().locator('.cli-chat .cli-msg .tool-row').count()) > 0);
  const users = await chatUserTexts();
  check('处理完重新读记录后消息没有重复', users.filter((t) => t === '读文件 看看').length === 1 && users.filter((t) => t === 'hello').length === 1, users.join(' | '));
  check('输入框清空了', (await input.inputValue()) === '');
  await windowStays('会话窗口');
  await shot('cli-04-chat');

  // ---------- 切回终端：退出时的屏幕、接着会话 ----------
  await sec().locator('.cli-page .seg-btn:has-text("终端")').click();
  await waitTerm('收到：hello', '切回终端看得到退出时的屏幕');
  check('切回终端看得到退出时的屏幕', true);
  const resume = sec().locator('.cli-term-foot button:has-text("接着这个会话")');
  check('终端下面有「接着这个会话」', await resume.count());
  await resume.click();
  await waitTerm('收到：读文件 看看', '接着会话后终端里看得到会话窗口里聊的');
  check('接着会话：终端里看得到会话窗口里聊的（同一个会话）', true);
  await sec().locator('.cli-term').click();
  await page.keyboard.type('third');
  await page.keyboard.press('Enter');
  await waitTerm('收到：third', '接着会话后接着聊');
  await shot('cli-05-resumed');
  const [w1] = await windows();
  check('一直是同一个会话编号', w1?.sessionId && w1.sessionFrom === 'preset', `${w1?.sessionId} (${w1?.sessionFrom})`);

  // ---------- 改标题 ----------
  await sec().locator('.cli-page .icon-btn[title="改标题"]').click();
  const titleInput = sec().locator('.cli-title-input');
  await titleInput.fill('试试 CLI 窗口');
  await titleInput.press('Enter');
  await sec().locator('.cli-item.active .run-item-title:text-is("试试 CLI 窗口")').waitFor({ timeout: 5000 });
  check('改了标题，侧栏跟着变', true);

  // ---------- 关掉程序再打开 ----------
  await app.close();
  check('关程序时存下了屏幕', existsSync(join(DATA, 'cli', w1.id, 'screen.txt')) && readFileSync(join(DATA, 'cli', w1.id, 'screen.txt'), 'utf8').includes('third'));
  await launch();
  await page.locator('.rail-btn.active:has-text("设置")').waitFor({ timeout: 30_000 });
  await page.locator('.hub-tab.active:has-text("CLI 窗口")').waitFor({ timeout: 30_000 });
  await sec().locator('.cli-page h1:has-text("试试 CLI 窗口")').waitFor({ timeout: 30_000 });
  check('重新打开直接回到「设置 → CLI 窗口」和上次的窗口', true);
  await waitTerm('收到：third', '重新打开后看得到上次的屏幕');
  check('重新打开后终端里是上次的屏幕', true);
  check('标着已退出，可以接着聊', await sec().locator('.cli-term-foot button:has-text("接着这个会话")').count());
  check('重新打开后没有自动启动 CLI', !(await sec().locator('.cli-item.active .cli-live-dot').count()));
  await shot('cli-06-restored');
  await sec().locator('.cli-page .seg-btn:has-text("会话窗口")').click();
  await waitFor(async () => (await chatUserTexts()).includes('third'), '重新打开后会话窗口里有全部记录');
  const all = await chatUserTexts();
  check('重新打开后会话窗口里有全部记录（终端和会话窗口里聊的）', ['hello', '读文件 看看', 'third'].every((x) => all.includes(x)), all.join(' | '));

  // ---------- 历史会话 ----------
  await sec().locator('.cli-tabs button:has-text("历史会话")').click();
  await sec().locator('.cli-item:has-text("看看 README 写了什么")').waitFor({ timeout: 15_000 });
  check('历史会话里列出了在 AgentCollab 之外开的会话', true);
  check('窗口在用的会话也列出来了，标着已有窗口', await sec().locator('.cli-item:has([title="已经有窗口在用这个会话"])').count());
  const hist = await page.evaluate(() => window.collab.call('listCliHistory', { all: true }));
  const dirs = hist.sources.flatMap((s) => s.dirs);
  check('只读了临时 HOME 里的会话（读不到你自己的）', dirs.length > 0 && dirs.every((d) => d.startsWith(WORK)), dirs.join(', '));
  await sec().locator('.cli-item:has-text("看看 README 写了什么")').click();
  await sec().locator('.cli-page h1:has-text("看看 README 写了什么")').waitFor({ timeout: 10_000 });
  await waitFor(async () => (await sec().locator('.cli-page .cli-msg-body').allInnerTexts()).some((t) => t.includes('README 里只有一个标题')), '历史会话的预览');
  check('点开历史会话能看到内容', true);
  await shot('cli-07-history');
  await sec().locator('button:has-text("在会话窗口里接着聊")').click();
  await sec().locator('.cli-chat').waitFor({ timeout: 10_000 });
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('README 里只有一个标题')), '从历史会话开的窗口里有原来的内容');
  check('从历史会话开窗口，接着原来的会话', true);
  check('窗口用的是会话原来的文件夹', (await sec().locator('.cli-page .run-meta').innerText()).includes(OTHER));
  const input2 = sec().locator('.cli-composer .composer-input');
  await input2.fill('接着说');
  await input2.press('Enter');
  await waitFor(async () => (await chatBodies()).some((t) => t.includes('收到：接着说')), '接着历史会话聊');
  await waitFor(async () => !(await windows()).some((w) => w.busy), '处理完');
  const seedFile = readFileSync(join(HOME, '.claude', 'projects', OTHER.replace(/[^a-zA-Z0-9]/g, '-'), `${SEED}.jsonl`), 'utf8');
  check('接着聊的内容写进了原来的会话文件', seedFile.includes('接着说'));
  const titleNow = () => sec().locator('.cli-item.active .run-item-title').innerText();
  await waitFor(async () => (await titleNow()) === '看看 README 写了什么', '标题换成会话的标题', 8000).catch(() => undefined);
  check('窗口标题是会话的标题（接着聊之后也不变）', (await titleNow()) === '看看 README 写了什么', await titleNow());

  // ---------- 只能用会话窗口的 agent ----------
  await sec().locator('.sidebar button:has-text("新开窗口")').click();
  await sec().locator('h1:has-text("新开 CLI 窗口")').waitFor();
  await sec().locator('.card:has(.step:text-is("1")) select').selectOption('mock');
  check('演示 agent 不能选终端', await sec().locator('.cli-view-card:has-text("终端")').isDisabled());
  check('演示 agent 自动用会话窗口', await sec().locator('.cli-view-card.active:has-text("会话窗口")').count());
  await sec().locator('input[placeholder^="项目所在的文件夹"]').fill(PROJ);
  await sec().locator('.start-bar button:has-text("打开")').click();
  await sec().locator('.cli-chat').waitFor({ timeout: 10_000 });
  check('窗口页里「终端」不能点', await sec().locator('.cli-page .seg-btn:has-text("终端")').isDisabled());
  const input3 = sec().locator('.cli-composer .composer-input');
  await input3.fill('你好');
  await input3.press('Enter');
  await waitFor(async () => (await sec().locator('.cli-chat .cli-msg').count()) > 0, '演示 agent 开始回答');
  await waitFor(async () => !(await windows()).some((w) => w.busy), '演示 agent 回答完', 60_000);
  await page.waitForTimeout(800);
  check('演示 agent 在会话窗口里回答了', (await chatBodies()).some((t) => t.trim().length > 0));
  await shot('cli-08-mock');

  // ---------- 删除窗口 ----------
  const before = (await windows()).length;
  const mockId = (await windows()).find((w) => w.agent === 'mock')?.id;
  await sec().locator('.cli-page .icon-btn[title="删除窗口"]').click();
  const delDlg = page.locator('.confirm-dialog');
  await delDlg.waitFor({ timeout: 5_000 });
  check('删除窗口用软件自己的确认框，红色按钮、写明不能恢复', (await delDlg.locator('.btn.danger').innerText()).includes('删除') && (await delDlg.innerText()).includes('不能恢复'));
  await delDlg.locator('.btn.danger').click();
  await waitFor(async () => (await windows()).length === before - 1, '删除窗口');
  check('删除窗口后侧栏少了一个', (await sec().locator('.cli-tabs button:has-text("窗口")').innerText()).includes(String(before - 1)));
  check('删除了数据目录里的记录', mockId && !existsSync(join(DATA, 'cli', mockId)));
  check('删除后打开了另一个窗口', await sec().locator('.cli-page').count());
  await shot('cli-09-deleted');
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
