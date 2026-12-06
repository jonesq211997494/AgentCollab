// 端到端检查「CEO」：任命 CEO，对它说要做什么——它招人、用你给的文件夹组建项目组、把任务交下去，项目组做完后向你汇报；
// 招人先问你（批准）、解聘先问你（拒绝）、查看项目组进展；系统通知、未读数、重启后对话还在。
// 驱动构建好的桌面版（先 npm run build），CEO 和员工都用演示 Agent，不调用任何模型。
// 用法：npm run e2e:ceo [-- <截图目录>]
// HOME、数据目录、用量数据库、演示项目都放在新建的临时目录里，跑完删掉；不会碰你自己的数据和 agent。
// 用 --password-store=basic 启动（不碰系统钥匙串）；系统通知、shell.openPath、shell.openExternal 换成只记录，不会真的弹出来或打开。
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const SHOTS = resolve(process.argv[2] ?? join(tmpdir(), 'agent-collab-e2e-ceo'));
mkdirSync(SHOTS, { recursive: true });
const WORK = mkdtempSync(join(tmpdir(), 'ac-e2e-ceo-'));
const HOME = join(WORK, 'home');
const DATA = join(WORK, 'data');
const PROJ = join(WORK, 'proj');
for (const d of [HOME, DATA, PROJ]) mkdirSync(d, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# 演示项目\n');
const NODE = process.execPath;

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: Boolean(ok), extra });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ showMockAgent: true }));

const env = { ...process.env };
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ELECTRON_RUN_AS_NODE']) delete env[k];
Object.assign(env, {
  HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_DATA_HOME: join(HOME, '.local/share'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  AGENT_COLLAB_DATA: DATA,
  AGENT_COLLAB_MONITOR_DB: join(WORK, 'usage.db'),
  AGENT_COLLAB_MONITOR_ROOTS: join(ROOT, 'native/tokenpulse/tests/fixtures/claude-code/projects'),
  // 找不到真的 claude、codex、gemini（Windows 上照用原来的 PATH）
  PATH: process.platform === 'win32' ? process.env.PATH : `${dirname(NODE)}:/usr/bin:/bin`,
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
  await app.evaluate(({ shell, Notification, BrowserWindow }) => {
    globalThis.__opened = [];
    globalThis.__external = [];
    globalThis.__notes = [];
    shell.openPath = async (p) => {
      globalThis.__opened.push(p);
      return '';
    };
    shell.openExternal = async (u) => {
      globalThis.__external.push(u);
    };
    try {
      Notification.isSupported = () => true;
    } catch {
      /* 只读就算了 */
    }
    Notification.prototype.show = function () {
      globalThis.__notes.push(this);
    };
    const w = BrowserWindow.getAllWindows()[0];
    w.setSize(1440, 920);
    // 当作窗口不在前台：这样 CEO 的通知才会发出来
    w.isFocused = () => false;
  });
}

const notes = () => app.evaluate(() => globalThis.__notes.map((n) => ({ title: n.title, body: n.body })));

async function shot(name) {
  await page.waitForTimeout(800);
  const b64 = await app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('index.html')) ?? BrowserWindow.getAllWindows()[0];
    return (await w.webContents.capturePage()).toPNG().toString('base64');
  });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(b64, 'base64'));
}

/** 现在看得到的那一栏 */
const sec = () => page.locator('.app-section:not([hidden]):not(.settings-hub), .app-section.settings-hub:not([hidden]) .hub-panel:not([hidden])');
const rail = (label) => page.locator(`.rail-btn:has-text("${label}")`);
const nb = (s) => s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
const api = (method, ...args) => page.evaluate(([m, a]) => window.collab.call(m, ...a), [method, args]);
const ceo = () => page.locator('.ceo-page');
const composer = () => ceo().locator('.composer-input');
async function say(text) {
  await composer().click();
  await composer().fill(text);
  await composer().press('Enter');
}
async function waitCount(locator, n, what, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const c = await locator.count();
    if (c >= n) return c;
    if (Date.now() > end) throw new Error(`等待超时：${what}（现在 ${c} 个，要 ${n} 个）`);
    await page.waitForTimeout(100);
  }
}
/** 等 CEO 处理完第 n 件事（看后端的记录） */
async function settled(n, what, timeout = 120_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const d = await api('getCeo');
    const ends = d.events.filter((e) => e.type === 'ceo.turn' && e.state !== 'start').length;
    if (ends >= n && d.summary.status !== 'running') return d;
    if (Date.now() > end) throw new Error(`等待超时：${what}（处理完了 ${ends} 件事）`);
    await page.waitForTimeout(150);
  }
}
async function windowStays(what) {
  await page.mouse.move(700, 400);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 800);
  await page.waitForTimeout(300);
  const m = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, vh: innerHeight, y: scrollY }));
  check(`${what}：整个窗口不跟着滚`, m.sh <= m.vh + 1 && m.y === 0, `页面高 ${m.sh}，窗口高 ${m.vh}，窗口滚了 ${m.y}`);
}

try {
  await launch();

  // ---------- 切换栏最上面是 CEO；还没任命时是任命表单 ----------
  const railLabels = await page.locator('nav.rail .rail-btn').evaluateAll((els) => els.map((b) => b.querySelector('span')?.textContent ?? ''));
  check('切换栏最上面是「CEO」', railLabels[0] === 'CEO', railLabels.join('、'));
  await rail('CEO').click();
  await sec().locator('.ceo-appoint').waitFor({ timeout: 30_000 });
  check('窗口标题是「AgentCollab · CEO」', (await page.title()) === 'AgentCollab · CEO', await page.title());
  const intro = nb(await sec().locator('.ceo-appoint').innerText());
  check('任命页说明 CEO 做什么、只用你给的文件夹、解聘先问你', intro.includes('给公司任命一位 CEO') && intro.includes('对话里给过的文件夹') && intro.includes('解聘一定先问你'), intro.slice(0, 120));
  await shot('ceo-01-appoint');

  // ---------- 任命：称呼、演示 agent、人数上限 5 ----------
  const form = sec().locator('.ceo-form');
  await form.locator('input[placeholder^="例如「CEO」"]').fill('王总');
  await form.locator('select').first().selectOption('mock');
  await form.locator('input[type="number"]').fill('5');
  await sec().locator('.ceo-appoint-foot button:has-text("任命")').click();
  await ceo().locator('.run-header h1:has-text("王总")').waitFor({ timeout: 20_000 });
  check('任命后打开和王总的对话', true);
  check('对话里记着「任命了 CEO「王总」」', (await ceo().locator('.config-row:has-text("任命了 CEO「王总」")').count()) === 1);
  check('第一次打开有上手说明', (await ceo().locator('.group-welcome:has-text("王总 上任了")').count()) === 1);
  check('头部写着用的 agent、招人方式、人数', nb(await ceo().locator('.run-meta').innerText()).includes('员工 0 / 5'), nb(await ceo().locator('.run-meta').innerText()));
  await windowStays('CEO 页');

  // ---------- 招人、组建项目组、派任务 ----------
  await say(`招一个测试工程师，建一个测试组在 ${PROJ}，把写测试的任务交给他们`);
  await ceo().locator('.msg-row .msg-text').first().waitFor({ timeout: 10_000 });
  let d = await settled(1, 'CEO 安排好');
  await waitCount(ceo().locator('.ceo-reply'), 1, 'CEO 的第一条回复');
  const acts = await ceo().locator('.ceo-action').evaluateAll((els) => els.map((e) => ({ cls: e.className, text: e.innerText.replace(/\s+/g, ' ') })));
  check(
    'CEO 做了三件事：招聘、组建项目组、安排任务，都做成了',
    acts.length === 3 && acts.every((a) => a.cls.includes(' ok ')) && acts[0].text.includes('招聘了「小测」') && acts[1].text.includes('组建了项目组「测试组」') && acts[2].text.includes('把任务交给了「测试组」'),
    acts.map((a) => a.text).join(' | '),
  );
  check('CEO 的回复单独一条，带着皇冠头像', (await ceo().locator('.ceo-reply .ceo-avatar').count()) >= 1 && nb(await ceo().locator('.ceo-reply').first().innerText()).includes('我来安排'));
  check('CEO 想的过程收在回合卡片里（默认收起）', (await ceo().locator('.turn-card').count()) >= 1 && (await ceo().locator('.turn-card .turn-body').count()) === 0);
  const emps = await api('listEmployees');
  check('公司里多了员工「小测」（测试工程师）', emps.length === 1 && emps[0].name === '小测' && emps[0].title === '测试工程师', emps.map((e) => e.name).join('、'));
  const groups = await api('listGroups');
  const team = groups.find((g) => g.name === '测试组');
  check('建了项目组「测试组」，文件夹是你给的那个', team && team.cwd === PROJ && team.members.some((m) => m.name === '小测'), team?.cwd);
  const side = nb(await ceo().locator('.ceo-side').innerText());
  check('右栏：员工 1 / 5、小测、测试组', side.includes('员工 1 / 5') && side.includes('小测') && side.includes('测试组'), side.slice(0, 200));
  await shot('ceo-02-assigned');

  // ---------- 项目组做完后 CEO 汇报 ----------
  d = await settled(2, '项目组做完、CEO 汇报完', 180_000);
  await ceo().locator('.ceo-team.done:has-text("「测试组」做完了")').waitFor({ timeout: 20_000 });
  check('对话里记着「「测试组」做完了」', true);
  await waitCount(ceo().locator('.ceo-reply'), 2, 'CEO 汇报');
  check('CEO 主动汇报了结果', nb(await ceo().locator('.ceo-reply').last().innerText()).includes('「测试组」做完了'));
  check('交下去的任务做完后，右栏不再列出', d.summary.tasks.length === 0 && (await ceo().locator('.ceo-side .ceo-task').count()) === 0);
  let n = await notes();
  check('窗口不在前台时，CEO 回复你弹系统通知', n.filter((x) => x.title === '王总 回复了你').length >= 2, n.map((x) => x.title).join(' | '));
  check('组里不再单独通知「任务完成」（由 CEO 汇报）', !n.some((x) => x.title.includes('测试组') && x.title.includes('完成')), n.map((x) => x.title).join(' | '));
  await shot('ceo-03-reported');

  // ---------- 项目组里看得到 CEO 代你交代的任务 ----------
  await ceo().locator('.ceo-action:has-text("组建了项目组") button:has-text("打开项目组")').click();
  await sec().locator('.group-page .run-header h1:has-text("测试组")').waitFor({ timeout: 20_000 });
  const bubble = sec().locator('.msg-bubble.from-ceo').first();
  check('组里的任务标着「王总（CEO）代你交代」', nb(await bubble.locator('.msg-meta').innerText()).includes('王总（CEO）代你交代'));
  await shot('ceo-04-group');
  await bubble.locator('button:has-text("回到 CEO")').click();
  await ceo().waitFor({ state: 'visible', timeout: 10_000 });
  check('点「回到 CEO」回到 CEO 那一栏', (await page.locator('.rail-btn.active').innerText()).includes('CEO'));

  // ---------- 改设置：招人先问我 ----------
  await ceo().locator('.run-actions button:has-text("CEO 设置")').click();
  const dlg = page.locator('.modal');
  await dlg.locator('.seg-btn:has-text("招人前先问我")').click();
  await dlg.locator('button:has-text("保存")').click();
  await dlg.waitFor({ state: 'hidden', timeout: 10_000 });
  await ceo().locator('.config-row:has-text("CEO 的设置已修改")').waitFor({ timeout: 10_000 });
  check('改了设置：头部写着「招人前先问我」', nb(await ceo().locator('.run-meta').innerText()).includes('招人前先问我'));

  // ---------- 招人先问你：切到别的栏，CEO 栏上有未读和等你批准的标记；批准 ----------
  // 先切走再说（演示 agent 很快，免得它在你还看着的时候就处理完了）
  await rail('员工').click();
  await api('sendCeoMessage', '再招一个人');
  d = await settled(3, 'CEO 提议招人');
  const ceoBtn = rail('CEO');
  await ceoBtn.locator('.rail-count.warn').waitFor({ timeout: 10_000 });
  check('不在 CEO 栏时：CEO 图标上有未读数（有提议等你批准时标成提醒色）', true, await ceoBtn.locator('.rail-count').innerText());
  check('有提议等你批准，CEO 的状态是「等你批准」', d.summary.status === 'waiting' && d.summary.pending === 1, d.summary.status);
  n = await notes();
  check('等你批准时弹系统通知「王总 在等你决定」', n.some((x) => x.title === '王总 在等你决定' && x.body.includes('招聘「小测2」')), n.map((x) => `${x.title}：${x.body}`).join(' | '));
  // 点系统通知回到 CEO
  await app.evaluate(() => globalThis.__notes.filter((x) => x.title.endsWith('在等你决定')).at(-1).emit('click'));
  await ceo().waitFor({ state: 'visible', timeout: 10_000 });
  check('点通知打开 CEO 那一栏', (await page.locator('.rail-btn.active').innerText()).includes('CEO'));
  check('打开后 CEO 图标上的未读数清掉', (await ceoBtn.locator('.rail-count').count()) === 0);
  await page.waitForTimeout(300);
  const gap = await ceo().locator('.timeline').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  check('切回来时对话滚到了最新（不在这一栏时来的消息也看得到）', gap < 4, `离底部 ${gap}px`);
  const wide = await ceo().locator('.timeline').evaluate((el) => el.scrollWidth - el.clientWidth);
  check('对话没有横向滚动条', wide <= 1, `多出 ${wide}px`);
  const prop = ceo().locator('.ceo-proposal.pending');
  check('提议卡片：招聘「小测2」，写着用的 agent 和技能', nb(await prop.innerText()).includes('招聘「小测2」') && (await prop.locator('.ceo-hire-brief .chip:has-text("测试")').count()) === 1, nb(await prop.innerText()).slice(0, 120));
  check('右栏也列出等你批准的提议', (await ceo().locator('.ceo-side .ceo-side-proposal').count()) === 1);
  await shot('ceo-05-proposal');
  await prop.locator('button:has-text("批准")').click();
  d = await settled(4, 'CEO 处理你的批准');
  await ceo().locator('.ceo-proposal.answered:has-text("你批准了，已经招进来")').waitFor({ timeout: 10_000 });
  check('批准后招进来了「小测2」', (await api('listEmployees')).some((e) => e.name === '小测2'));
  check('CEO 接着说「已经按你批准的办了」', nb(await ceo().locator('.ceo-reply').last().innerText()).includes('已经按你批准的办了'));
  check('右栏没有等你批准的了', (await ceo().locator('.ceo-side .ceo-side-proposal').count()) === 0);

  // ---------- 解聘一定先问你：拒绝 ----------
  await say('解聘小测2');
  d = await settled(5, 'CEO 提议解聘');
  const fire = ceo().locator('.ceo-proposal.pending:has-text("解聘「小测2」")');
  await fire.waitFor({ timeout: 10_000 });
  await fire.locator('textarea').fill('他刚来，再看看');
  await fire.locator('button:has-text("拒绝")').click();
  d = await settled(6, 'CEO 处理你的拒绝');
  await ceo().locator('.ceo-proposal.answered:has-text("你拒绝了")').waitFor({ timeout: 10_000 });
  check('拒绝了解聘：小测2 还在', (await api('listEmployees')).some((e) => e.name === '小测2'));
  check('你的补充说明记在卡片上', nb(await ceo().locator('.ceo-proposal.answered:has-text("你拒绝了")').innerText()).includes('他刚来，再看看'));
  check('CEO 接着说「先不这么做」', nb(await ceo().locator('.ceo-reply').last().innerText()).includes('先不这么做'));

  // ---------- 查看项目组的进展 ----------
  await say('测试组进展怎么样？');
  d = await settled(7, 'CEO 查看进展');
  const look = ceo().locator('.ceo-action.look').last();
  await look.waitFor({ timeout: 10_000 });
  check('CEO 查看了「测试组」的情况', nb(await look.innerText()).includes('查看了「测试组」的情况'));
  await look.locator('button:has-text("看了什么")').click();
  check('点开能看到它看了什么', nb(await look.locator('.ceo-action-detail').innerText()).includes('Team "测试组"'));
  check('看完再回复你', nb(await ceo().locator('.ceo-reply').last().innerText()).includes('我看过了'));
  await shot('ceo-06-look');
  await windowStays('CEO 对话很长时');

  // ---------- 重启：对话、状态都还在，直接打开 CEO 栏 ----------
  const replies = await ceo().locator('.ceo-reply').count();
  await app.close();
  await launch();
  await ceo().locator('.run-header h1:has-text("王总")').waitFor({ timeout: 30_000 });
  check('重启后直接回到 CEO 栏', (await page.locator('.rail-btn.active').innerText()).includes('CEO'));
  await waitCount(ceo().locator('.ceo-reply'), replies, '重启后的对话');
  check('重启后对话都在', (await ceo().locator('.ceo-reply').count()) === replies, `${replies} 条回复`);
  check('重启后 CEO 是空闲的', (await ceo().locator('.run-title-row .status-badge.idle').count()) === 1);
  await shot('ceo-07-restart');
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
  const ext = results.length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${ext - failed.length}/${ext} 通过 · 截图在 ${SHOTS}`);
  rmSync(WORK, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
