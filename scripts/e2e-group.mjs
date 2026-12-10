// 端到端检查「项目组」和「员工」：驱动构建好的桌面版（先 npm run build），员工、汇报员、规划师和监工都用演示 Agent，不调用任何模型。
// 用法：npm run e2e:group [-- <截图目录>]
// HOME、数据目录、用量数据库、演示项目都放在新建的临时目录里，跑完删掉；不会碰你自己的数据和 agent。
// 用 --password-store=basic 启动（不碰系统钥匙串）；系统通知和 shell.openPath 换成只记录，不会真的弹出来或打开。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

const SHOTS = resolve(process.argv[2] ?? join(tmpdir(), 'agent-collab-e2e-group'));
mkdirSync(SHOTS, { recursive: true });
const WORK = mkdtempSync(join(tmpdir(), 'ac-e2e-group-'));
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
    globalThis.__notes = [];
    shell.openPath = async (p) => {
      globalThis.__opened.push(p);
      return '';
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
    // 当作窗口不在前台：这样项目组的通知才会发出来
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

/** 现在看得到的那一栏；「设置」里是现在打开的那个分页 */
const sec = () => page.locator('.app-section:not([hidden]):not(.settings-hub), .app-section.settings-hub:not([hidden]) .hub-panel:not([hidden])');
/** 最左侧切换栏上的按钮 */
const rail = (label) => page.locator(`.rail-btn:has-text("${label}")`);
/** 把不换行空格、连续空白都换成一个空格 */
const nb = (s) => s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
const composer = () => sec().locator('.composer-input');
async function say(text) {
  await composer().click();
  await composer().fill(text);
  await composer().press('Enter');
}
const doneRows = () => sec().locator('.timeline .status-row.done');
async function waitCount(locator, n, what, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const c = await locator.count();
    if (c >= n) return c;
    if (Date.now() > end) throw new Error(`等待超时：${what}（现在 ${c} 个，要 ${n} 个）`);
    await page.waitForTimeout(100);
  }
}
async function idle() {
  await sec().locator('.group-page .status-badge.idle').waitFor({ timeout: 60_000 });
}
const getGroup = (id) => page.evaluate((x) => window.collab.call('getGroup', x), id);
const employees = () => page.evaluate(() => window.collab.call('listEmployees'));

/**
 * 整个窗口不该滚动（每一栏有自己的滚动区）。把当前栏的滚动区滚到底，再对着窗口滚几下滚轮，
 * 看窗口本身动没动、页面有没有比窗口高（以前开关里藏起来的 checkbox 跳出了滚动区，把窗口撑高，滚下去是一片空白）。
 */
async function windowStays(what) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('.app-section:not([hidden]) .page')) el.scrollTop = el.scrollHeight;
  });
  await page.mouse.move(700, 400);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 800);
  await page.waitForTimeout(300);
  const m = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, vh: innerHeight, y: scrollY }));
  check(`${what}：滚到底后整个窗口不跟着滚`, m.sh <= m.vh + 1 && m.y === 0, `页面高 ${m.sh}，窗口高 ${m.vh}，窗口滚了 ${m.y}`);
}

/** 模拟「有规划师和监工之前建的组」：把存下来的设置里的 planner、supervisor 去掉（应用关着的时候改） */
function stripOversight(id) {
  const dir = join(DATA, 'groups', id);
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  delete meta.config.planner;
  delete meta.config.supervisor;
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
  const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const e = JSON.parse(l);
      if (e.type === 'group.config') {
        delete e.config.planner;
        delete e.config.supervisor;
      }
      return JSON.stringify(e);
    });
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
}

let groupId;
try {
  await launch();

  // ---------- 切换栏：CEO、待办、项目组、员工、用量、速搜；协同、CLI、错误记忆、定时巡检、远程与微信收进了设置 ----------
  const railLabels = await page.locator('nav.rail .rail-btn').evaluateAll((els) => els.map((b) => b.querySelector('span')?.textContent ?? ''));
  check('切换栏：CEO、待办、项目组、员工、用量、速搜，设置在最下面', railLabels.join('、') === 'CEO、待办、项目组、员工、用量、速搜、设置', railLabels.join('、'));
  check('一打开是「项目组」栏', (await page.locator('.rail-btn.active').innerText()).includes('项目组'));
  await rail('设置').click();
  const tabs = (await page.locator('.hub-tab').allInnerTexts()).map((t) => t.replace(/\d+\+?$/, '').trim());
  check('协同运行、CLI 窗口、错误记忆、定时巡检、远程与微信都在设置的分页里', tabs.join('、') === '常规、Agent 管理、协同运行、CLI 窗口、错误记忆、定时巡检、远程与微信', tabs.join('、'));
  await page.locator('.hub-tab:has-text("协同运行")').click();
  check('窗口标题跟着设置的分页', (await page.title()) === 'AgentCollab · 设置 · 协同运行', await page.title());
  // 长表单不会把整个窗口撑高
  await sec().locator('.mode-card:has-text("流水线")').first().click();
  await windowStays('设置 → 协同运行（新建协作，流水线）');
  await shot('00-settings-collab');

  // ---------- 新建项目组：先招员工 ----------
  await rail('项目组').click();
  await sec().locator('.empty-state:has-text("还没有项目组")').waitFor({ timeout: 30_000 });
  check('没有项目组时先是空状态：一句话加一个「新建项目组」按钮', (await sec().locator('.empty-state .btn.primary').innerText()).includes('新建项目组'));
  check('窗口标题是项目组', (await page.title()) === 'AgentCollab · 项目组', await page.title());
  check('侧边栏提示还没有项目组', await sec().locator('.side-empty:has-text("还没有项目组")').count());
  check('侧栏顶上是这一栏的标题，没有品牌区', (await sec().locator('.sidebar .side-head h2').innerText()).includes('项目组') && !(await sec().locator('.sidebar .brand').count()));
  check('标志在最左侧的切换栏上', (await page.locator('.rail .rail-logo .logo').count()) === 1);
  await sec().locator('.empty-state button:has-text("新建项目组")').click();
  await sec().locator('h1:has-text("新建项目组")').waitFor({ timeout: 10_000 });
  check('默认让负责人「智能选择」协同方式', (await sec().locator('.mode-card.selected').innerText()).includes('智能选择'));
  check('公司里还没有员工时提示招聘', await sec().locator('.banner.info:has-text("公司里还没有员工")').count());
  await sec().locator('button:has-text("一键招聘三位")').click();
  const rows = sec().locator('.members .member-row');
  await waitCount(rows, 3, '一键招聘的三位进组', 15_000);
  await page.locator('.toast:has-text("招好了三位员工")').waitFor({ timeout: 10_000 });
  const memberNames = await sec().locator('.members .member-name > button.link').allInnerTexts();
  check('一键招了统筹、开发、审查，直接拉进这个组', memberNames.join('、') === '统筹、开发、审查', memberNames.join('、'));
  check('第一个是负责人', (await sec().locator('.member-row.is-coord').count()) === 1 && (await rows.first().getAttribute('class')).includes('is-coord'));
  const perms = await sec().locator('.members .member-row select.perm').evaluateAll((els) => els.map((e) => e.value));
  check('权限：统筹只读、开发可编辑、审查只读', perms.join(',') === 'read,edit,read', perms.join(','));
  const duties = await sec().locator('.members .member-sub input.input').evaluateAll((els) => els.map((e) => e.value));
  check('在这个项目里的职责已经填好', duties.length === 3 && duties.every(Boolean), duties.join(' | ').slice(0, 120));
  check('成员行写着岗位和技能', (await rows.nth(1).innerText()).includes('开发工程师') && (await rows.nth(1).locator('.skill-badge').count()) >= 1);
  await sec().locator('input[placeholder^="项目组的名字"]').fill('官网改版');
  await sec().locator('input[placeholder^="项目文件夹"]').fill(PROJ);
  await sec().locator('textarea[placeholder^="项目说明"]').fill('演示项目。改文件前先在组里说一声。');
  const detail = nb(await sec().locator('.mode-detail').innerText());
  check('智能选择：写着按现在的成员负责人能选哪些', detail.includes('负责人能选：自主协同、流水线') && detail.includes('多视角评审'), detail.slice(0, 160));
  await shot('01-new-group');
  // 换成预设流程：按岗位和技能分好角色；换回来又是负责人主持
  await sec().locator('.mode-card:has(.mode-card-name:text-is("流水线"))').click();
  const roleVals = await sec().locator('.members select.member-role').evaluateAll((els) => els.map((e) => e.value));
  check('换成「流水线」：按专长分好角色（统筹规划、开发实现、审查评审）', roleVals.join(',') === 'planner,implementer,reviewer', roleVals.join(','));
  check('预设流程里没有负责人', !(await sec().locator('.coord-pick').count()));
  const roleErrs = await sec().locator('.warnings .banner.error').allInnerTexts();
  check('分好的角色没有报错', roleErrs.length === 0, roleErrs.join(' | '));
  await shot('01b-new-group-roles');
  await sec().locator('.mode-card:has(.mode-card-name:text-is("智能选择"))').click();
  check('换回「智能选择」：不分角色，负责人还是统筹', !(await sec().locator('select.member-role').count()) && (await sec().locator('.member-row.is-coord').innerText()).includes('统筹'));
  const ovCard = sec().locator('.card:has(.step:text-is("4"))');
  await ovCard.scrollIntoViewIfNeeded();
  check('第 4 步是「规划师和监工」', (await ovCard.locator('.card-title').innerText()).includes('规划师和监工'));
  const ovOn = await ovCard.locator('.oversight-block > .toggle input').evaluateAll((els) => els.map((e) => e.checked));
  check('规划师和监工默认都打开', ovOn.join(',') === 'true,true', ovOn.join(','));
  check('规划师和监工都是只读', (await ovCard.locator('.oversight-block .perm-fixed').allInnerTexts()).join('') === '只读只读');
  const ovNums = await ovCard.locator('input.num').evaluateAll((els) => els.map((e) => e.value));
  check('默认最多返工 2 轮、做了 10 分钟去看一眼', ovNums.join(',') === '2,10', ovNums.join(','));
  const ovSubs = await ovCard.locator('.oversight-block .options .toggle input').evaluateAll((els) => els.map((e) => e.checked));
  check('「计划先给我过目」「写进项目文件夹」默认关着', ovSubs.join(',') === 'false,false', ovSubs.join(','));
  await ovCard.locator('.oversight-levels summary').click();
  check('能看到监督力度怎么按复杂度调整', (await ovCard.locator('.oversight-levels li').count()) === 4);
  await shot('02-new-group-oversight');
  const repCard = sec().locator('.card:has(.step:text-is("5"))');
  await repCard.scrollIntoViewIfNeeded();
  check('汇报员默认开着、只读', (await repCard.locator('.perm-fixed').innerText()).includes('只读'));
  await shot('02b-new-group-reporter');
  await windowStays('新建项目组');
  await sec().locator('button:has-text("建立项目组")').click();
  await sec().locator('.group-page .run-header h1:has-text("官网改版")').waitFor({ timeout: 30_000 });
  groupId = (await page.evaluate(() => window.collab.call('listGroups')))[0].id;
  check('建好后打开这个项目组', Boolean(groupId), groupId);
  check('显示「项目组已建立 · 智能选择」', await sec().locator('.config-row:has-text("项目组已建立 · 智能选择")').count());
  check('显示项目说明', await sec().locator('.task-card:has-text("改文件前先在组里说一声")').count());
  const welcome = await sec().locator('.group-welcome').innerText();
  check('欢迎提示：负责人先选协同方式、员工会总结经验、规划师和监工', welcome.includes('选一种协同方式') && welcome.includes('总结经验') && welcome.includes('逐条验收'), nb(welcome).slice(0, 160));
  const cards = sec().locator('.group-side .pcard.member-card');
  check('右栏显示 3 个成员和负责人标记', (await cards.count()) === 3 && (await sec().locator('.group-side .decision-tag').count()) === 1);
  check('成员卡片写着岗位', (await cards.nth(1).innerText()).includes('开发工程师'), nb(await cards.nth(1).innerText()).slice(0, 100));
  check('右栏也列出规划师和监工', (await sec().locator('.group-side .pcard.oversight .pcard-name').allInnerTexts()).join('、') === '规划师、监工');
  const meta1 = await sec().locator('.run-meta').innerText();
  check('标题下面写着协同方式和人员', meta1.includes('智能选择') && meta1.includes('3 个成员 + 规划师 + 监工 + 汇报员'), nb(meta1));
  check('右栏蓝图：还没有', (await sec().locator('.group-side .side-section:has(.side-title:has-text("项目蓝图"))').innerText()).includes('还没有'));
  const chips = (await sec().locator('.mention-chip').allInnerTexts()).map((t) => t.slice(t.indexOf('@')));
  check('输入框上方的 @ 按钮', chips.join(' ') === '@统筹 @开发 @审查 @汇报员', chips.join(' '));
  check('侧边栏出现这个项目组', await sec().locator('.group-item:has-text("官网改版")').count());
  await shot('03-group-ready');

  // ---------- 交给全组：负责人先选协同方式（要求比较开放，选了自主协同） ----------
  await say('帮我把 README 整理一下');
  await waitCount(doneRows(), 1, '第一个任务完成');
  await sec().locator('.report-card.ok .report-kind:has-text("任务汇报")').waitFor({ timeout: 60_000 });
  await idle();
  check('消息气泡', await sec().locator('.msg-bubble:has-text("帮我把 README 整理一下")').count());
  check('任务分隔线写着「新任务 · 智能选择」', await sec().locator('.task-divider:has-text("新任务 · 智能选择")').count());
  const style1 = sec().locator('.style-row');
  const s1 = (await style1.count()) ? nb(await style1.first().innerText()) : '';
  check('负责人先选了协同方式：「自主协同」，写了理由', (await style1.count()) === 1 && s1.includes('统筹（负责人）选了「自主协同」') && s1.includes('要求比较开放'), s1.slice(0, 120));
  check('选协同方式是负责人单独的一个回合', (await sec().locator('.turn-card .turn-role:text-is("负责人 · 选协同方式")').count()) === 1);
  const assign = sec().locator('.decision-card.assign');
  check('负责人的安排卡片', (await assign.count()) === 1);
  const assignText = await assign.first().innerText();
  check('安排里点名开发和审查、同时进行', assignText.includes('开发') && assignText.includes('审查') && assignText.includes('同时进行'), nb(assignText).slice(0, 120));
  check('收尾一行', await sec().locator('.config-row:has-text("收尾总结")').count());
  check('任务总结卡片', await sec().locator('.result-card:has-text("任务总结")').count());
  const kinds = await sec().locator('.report-card .report-kind').allInnerTexts();
  check('汇报员：每步汇报 + 任务汇报', kinds.join('、') === '进展汇报、任务汇报', kinds.join('、'));
  const n1 = await notes();
  check(
    '系统通知：进展汇报、任务完成',
    n1.map((n) => n.title).join(' | ') === '「官网改版」进展汇报 | 「官网改版」任务完成',
    n1.map((n) => `${n.title}: ${n.body.slice(0, 30)}`).join(' | '),
  );
  check('右栏显示最新汇报', (await sec().locator('.group-side .side-report').first().innerText()).includes('任务汇报'));
  check('写了文件（开发是可编辑权限）', existsSync(join(PROJ, 'mock-output')), readdirSync(PROJ).join(', '));
  // 规划师和监工
  const plan = sec().locator('.plan-card');
  check('规划师的计划卡片', (await plan.count()) === 1);
  const planText = await plan.first().innerText();
  check('计划写了目标、验收标准、分工和步骤', planText.includes('验收标准') && planText.includes('分工和步骤'), nb(planText).slice(0, 160));
  check('计划标着复杂度「中等任务」', planText.includes('中等任务'));
  const order = await sec()
    .locator('.timeline > *')
    .evaluateAll((els) => els.map((e) => (e.classList.contains('plan-card') ? 'plan' : e.classList.contains('decision-card') ? 'decision' : e.classList.contains('acceptance-card') ? 'acceptance' : e.classList.contains('result-card') ? 'result' : '')).filter(Boolean));
  check('先计划、再安排、验收后出总结', order.join(',') === 'plan,decision,acceptance,result', order.join(','));
  check('验收通过的卡片', (await sec().locator('.acceptance-card.passed').count()) === 1);
  check('验收卡片逐条列出标准', (await sec().locator('.acceptance-card .crit.met').count()) >= 2);
  check('任务完成一行写着验收通过', await sec().locator('.status-row.done:has-text("监工验收通过")').count());
  check('时间线里有蓝图第 1 版', await sec().locator('.blueprint-row:has-text("第 1 版")').count());
  const planSide = sec().locator('.group-side .side-section:has(.side-title:has-text("任务计划"))');
  check('右栏任务计划：进度 100%', (await planSide.locator('.progress-num').innerText()) === '100%', await planSide.locator('.progress-num').innerText());
  check('右栏任务计划：验收通过、标准全满足', (await planSide.locator('.side-accept.passed').count()) === 1 && (await planSide.locator('.crit:not(.met)').count()) === 0);
  check('右栏蓝图：第 1 版 · 规划师写的', (await sec().locator('.group-side .side-section:has(.side-title:has-text("项目蓝图"))').innerText()).includes('第 1 版 · 规划师写的'));
  const ovTurns = await sec().locator('.turn-card .turn-name').allInnerTexts();
  check('规划师和监工的回合有自己的称呼', ovTurns.some((t) => t.startsWith('规划师')) && ovTurns.some((t) => t.startsWith('监工')), ovTurns.map((t) => t.split('\n')[0]).join('、'));
  // 员工总结经验
  const gNames = await sec().locator('.growth-row .growth-text b').allInnerTexts();
  check('做完后干了活的员工各自总结经验（统筹只做了安排）', gNames.includes('开发') && gNames.includes('审查') && !gNames.includes('统筹'), gNames.join('、'));
  const gDev = sec().locator('.growth-row:has(.growth-text b:text-is("开发"))');
  check('开发练了「编码实现」、记下 1 条经验', nb(await gDev.innerText()).includes('练了「编码实现」，记下 1 条经验'), nb(await gDev.innerText()));
  await gDev.locator('.growth-head').click();
  check('点开看得到新记的经验和经验值变化', (await gDev.locator('.growth-notes li').count()) === 1 && (await gDev.innerText()).includes('编码实现 0 → 1'));
  const order1 = await sec()
    .locator('.timeline > *')
    .evaluateAll((els) => els.map((e) => (e.classList.contains('style-row') ? 'style' : e.classList.contains('decision-card') ? 'decision' : e.classList.contains('growth-row') ? 'growth' : e.matches('.status-row.done') ? 'done' : '')).filter(Boolean));
  check('先选方式、再安排，任务结束前总结经验', order1[0] === 'style' && order1.indexOf('growth') > order1.indexOf('decision') && order1.at(-1) === 'done', order1.join(','));
  await shot('04-task-done');
  await plan.first().scrollIntoViewIfNeeded();
  await shot('04b-plan-card');

  // ---------- 「员工」栏：干了活的员工练了技能、记下经验 ----------
  await rail('员工').click();
  await sec().locator('.staff-page h1').waitFor({ timeout: 10_000 });
  check('窗口标题是员工', (await page.title()) === 'AgentCollab · 员工', await page.title());
  check('员工栏列出三位员工', (await sec().locator('.staff-item').count()) === 3);
  await sec().locator('.staff-item:has-text("开发")').click();
  await sec().locator('.staff-page h1:text-is("开发")').waitFor();
  const prof = await sec().locator('.staff-page').innerText();
  check('开发的档案：参与过 1 个任务、在「官网改版」里', prof.includes('参与过 1 个任务') && prof.includes('官网改版'), nb(prof).slice(0, 160));
  const devSkill = nb(await sec().locator('.skill-row:has-text("编码实现")').innerText());
  check('技能：编码实现做过 1 个任务，再 2 个升熟练', devSkill.includes('1 个任务 · 再 2 个升熟练'), devSkill);
  const note1 = sec().locator('.note-card').first();
  check('经验：记下了这次学到的，写着学自哪个项目组', (await sec().locator('.note-card').count()) === 1 && (await note1.innerText()).includes('学自「官网改版」'), nb(await note1.innerText()).slice(0, 160));
  await shot('04c-staff-profile');
  // 经验是员工自己总结的，你只能改和删
  check('经验没有手动添加的按钮（都是员工自己总结的）', !(await sec().locator('.staff-page button:has-text("记一条")').count()) && !(await sec().locator('.staff-page button:has-text("添加经验")').count()));
  await note1.locator('button[aria-label="修改"]').click();
  const noteEdit = sec().locator('.note-card.editing');
  await noteEdit.locator('textarea').fill('先读 README 和相关代码再动手，改完自己验证一遍');
  await noteEdit.locator('button:has-text("保存")').click();
  await sec().locator('.note-card:not(.editing):has-text("先读 README 和相关代码再动手")').waitFor({ timeout: 10_000 });
  check('经验可以修改', (await employees()).find((e) => e.name === '开发')?.notes[0]?.text.startsWith('先读 README'));
  await rail('项目组').click();
  await sec().locator('.group-page .run-header h1').waitFor();

  // ---------- 项目蓝图：查看和修改 ----------
  await sec().locator('.group-side button:has-text("查看和修改")').click();
  const bpModal = page.locator('.modal:has(.modal-title:has-text("项目蓝图"))');
  await bpModal.waitFor({ timeout: 10_000 });
  check('蓝图对话框先显示预览', (await bpModal.locator('.seg-btn.active').innerText()) === '预览');
  await bpModal.locator('.seg-btn:has-text("修改")').click();
  const bpText = bpModal.locator('textarea.blueprint-edit');
  const bpOld = await bpText.inputValue();
  check('能看到规划师写的蓝图', bpOld.length > 20, nb(bpOld.slice(0, 60)));
  await bpText.fill(`${bpOld}\n\n## 约定（我加的）\n- 文档都用中文写`);
  await shot('05-blueprint-edit');
  await bpModal.locator('.modal-foot button:has-text("保存")').click();
  await page.locator('.toast:has-text("蓝图已保存")').waitFor({ timeout: 10_000 });
  await sec().locator('.blueprint-row:has-text("第 2 版")').waitFor({ timeout: 10_000 });
  check('保存后时间线显示蓝图第 2 版（你改的）', await sec().locator('.blueprint-row:has-text("第 2 版"):has-text("你改的")').count());
  check('右栏蓝图变成第 2 版 · 你改的', (await sec().locator('.group-side .side-section:has(.side-title:has-text("项目蓝图"))').innerText()).includes('第 2 版 · 你改的'));
  const saved = await getGroup(groupId);
  check('蓝图存下来了', saved.blueprint?.markdown.includes('文档都用中文写') && saved.blueprint?.by === 'user', `${saved.blueprint?.version} ${saved.blueprint?.by}`);

  // ---------- 验收没通过 → 返工 → 再验收 ----------
  const assignsBefore = await sec().locator('.decision-card.assign').count();
  await say('写个说明，要返工的那种');
  await waitCount(doneRows(), 2, '返工的任务完成');
  await idle();
  const fixing = sec().locator('.acceptance-card.fixing');
  check('第一轮验收没通过、要返工', (await fixing.count()) === 1);
  const fixText = await fixing.first().innerText();
  check('没通过的卡片写了差在哪', fixText.includes('没有找到说明文件') && fixText.includes('交给大家返工'), nb(fixText).slice(0, 160));
  check('第二轮验收通过', (await sec().locator('.acceptance-card.passed').count()) === 2);
  check('负责人安排了返工（这个任务安排了两次）', (await sec().locator('.decision-card.assign').count()) - assignsBefore === 2);
  check('规划师读到了你改的蓝图', (await getGroup(groupId)).events.some((e) => e.type === 'turn.start' && e.pid === 'planner' && e.prompt.includes('文档都用中文写')));
  await fixing.first().scrollIntoViewIfNeeded();
  await shot('05b-rework');

  // ---------- 错误记忆：监工把返工的教训记下来 ----------
  const recordedRow = sec().locator('.lessons-row.recorded');
  await recordedRow.first().waitFor({ timeout: 30_000 });
  const recText = await recordedRow.first().innerText();
  check('返工的任务结束前监工自动总结了教训（时间线上一行）', recText.includes('监工把这次的教训记进了错误记忆') && recText.includes('新记 1 条'), nb(recText).slice(0, 120));
  check('这一行默认展开，列出新记的那条', (await recordedRow.first().locator('.lesson-ref').innerText()).includes('交付前先补齐测试和说明'));
  check('不在「错误记忆」时右下角提示一下', await page.locator('.toast:has-text("记进了错误记忆")').count());
  check('「设置」图标上显示错误记忆新记的条数', (await rail('设置').locator('.rail-count').innerText()) === '1');
  const g2 = await getGroup(groupId);
  check('总结教训是监工的一个只读回合', g2.events.some((e) => e.type === 'turn.start' && e.pid === 'supervisor' && e.title === '总结教训' && e.permission === 'read'));
  // 不用你自己记：验收、检查卡片上都没有手动记的按钮
  check('验收卡片上没有手动「记进错误记忆」的按钮（都是 agent 自动记的）', !(await sec().locator('button:has-text("记进错误记忆")').count()));
  await recordedRow.first().scrollIntoViewIfNeeded();
  await shot('05d-lesson-recorded');

  // ---------- 负责人先问你 ----------
  await say('先问我：再把 CHANGELOG 补一下');
  await sec().locator('.group-page .status-badge.waiting').waitFor({ timeout: 60_000 });
  const ask = sec().locator('.decision-card.ask.pending');
  await ask.waitFor();
  check('负责人的问题卡片', (await ask.innerText()).includes('这次先做哪一部分'));
  check('输入框提示回复负责人', (await composer().getAttribute('placeholder'))?.startsWith('回复负责人：'));
  check('等你回复时不显示「这次用」的协同方式', !(await sec().locator('select.composer-style').count()));
  check('「项目组设置」在忙时不能点', await sec().locator('button:has-text("项目组设置")').isDisabled());
  const n2 = await notes();
  check('系统通知：在等你回复', n2.at(-1)?.title === '「官网改版」在等你回复', n2.at(-1)?.title);
  await shot('05-waiting');
  await rail('用量').click();
  await page.locator('.rail-btn:has-text("项目组") .warn').waitFor({ timeout: 10_000 });
  check('切到别的栏目时，「项目组」图标上有「等你回复」的标记', true);
  await rail('项目组').click();
  await sec().locator('.decision-card.ask.pending').waitFor();
  const assignsBefore2 = await sec().locator('.decision-card.assign').count();
  await say('先补 CHANGELOG，README 不用动');
  await waitCount(doneRows(), 3, '第三个任务完成');
  await idle();
  check('回复后问题卡片不再等待', !(await sec().locator('.decision-card.ask.pending').count()));
  check('回复后负责人接着安排', (await sec().locator('.decision-card.assign').count()) > assignsBefore2);
  await shot('06-answered');
  // 开发做满 3 个任务：「编码实现」升到熟练
  const ups = await rail('员工').locator('.rail-count').innerText().catch(() => '');
  check('员工升级了：「员工」图标上显示升级的次数', Number(ups) >= 1, ups || '(没有)');
  const dev3 = (await employees()).find((e) => e.name === '开发');
  check('开发的「编码实现」升到熟练（做过 3 个任务）', dev3?.tasks === 3 && dev3.skills.find((s) => s.name === '编码实现')?.xp === 3, JSON.stringify(dev3?.skills));

  // ---------- 下一个任务提醒了团队 ----------
  const usedText = await sec().locator('.lessons-row.used').last().innerText();
  check('下一个任务提醒了团队（规划师挑的）', usedText.includes('提醒了团队 1 条错误记忆') && usedText.includes('规划师挑的'), nb(usedText));
  const g3 = await getGroup(groupId);
  const memberTurns = g3.events.filter((e) => e.type === 'turn.start' && !['planner', 'supervisor'].includes(e.pid) && e.prompt.includes('## Lessons from past mistakes (avoid repeating them)'));
  check('成员的提示词里带着这条教训', memberTurns.some((e) => e.prompt.includes('交付前先补齐测试和说明')), String(memberTurns.length));
  check('规划师的提示词里有候选', g3.events.some((e) => e.type === 'turn.start' && e.pid === 'planner' && e.prompt.includes('## Lessons from past mistakes (candidates)')));
  // 第二个任务起成员接着同一个会话，提示词里只有新消息和这次带着的经验
  const devId = g3.config.members.find((m) => m.label === '开发')?.id;
  const devTurn = g3.events.filter((e) => e.type === 'turn.start' && e.pid === devId).at(-1);
  check('员工带着自己的经验干活（提示词里有他记下、你改过的经验）', devTurn?.prompt.includes('先读 README 和相关代码再动手'), devTurn ? devTurn.title : '(没找到开发的回合)');

  // ---------- 设置 → 错误记忆 ----------
  await sec().locator('.lessons-row.recorded .lesson-ref').first().click();
  await page.locator('.rail-btn.active:has-text("设置")').waitFor({ timeout: 10_000 });
  await page.locator('.hub-tab.active:has-text("错误记忆")').waitFor({ timeout: 10_000 });
  await sec().locator('.memory-page h1:has-text("错误记忆")').waitFor();
  await sec().locator('#lesson-L1').waitFor();
  check('点时间线上的那条：打开「设置 → 错误记忆」并突出显示它', await sec().locator('#lesson-L1.flash').count());
  const c1 = await sec().locator('#lesson-L1').innerText();
  check(
    '卡片：标题、严重、所有项目、犯过 1 次、提醒过 1 次、监工记的',
    ['交付前先补齐测试和说明', '严重', '所有项目', '犯过 1 次', '提醒过 1 次', '监工记的', '以后怎么做', '犯过的错'].every((w) => c1.includes(w)),
    nb(c1).slice(0, 200),
  );
  check('卡片写着是在哪个项目组的哪个任务犯的', c1.includes('项目组「官网改版」的任务「写个说明，要返工的那种」'));
  check('窗口标题是错误记忆', (await page.title()) === 'AgentCollab · 设置 · 错误记忆', await page.title());
  check('错误记忆里没有「记一条」，说明是 agent 自动记的', !(await sec().locator('.memory-page button:has-text("记一条")').count()) && (await sec().locator('.memory-page .page-header').innerText()).includes('由 agent 自动记'));
  await shot('06b-memory');

  // 设置：平时收成一行
  check('设置收成一行摘要', (await sec().locator('.memory-settings-summary').innerText()).includes('每个任务最多提醒 5 条'));
  await sec().locator('.memory-settings-head').click();
  const memToggles = await sec().locator('.memory-settings-body .toggle input').evaluateAll((els) => els.map((e) => e.checked));
  check('默认：出错时自动总结、提醒团队、新记的直接生效', memToggles.join(',') === 'true,true,false', memToggles.join(','));
  check('设置里说明没配监工时由记录员记', (await sec().locator('.memory-settings-body').innerText()).includes('记录员'));
  check('默认每个任务最多 5 条', (await sec().locator('.memory-settings-body input.num').inputValue()) === '5');
  await shot('06c-memory-settings');
  await sec().locator('.memory-settings-head').click();

  // 没配监工的协同运行出了错（流水线第一轮评审打回）：结束时记录员自动记下，不用你动手
  const runId = await page.evaluate(
    (cwd) =>
      window.collab.call('startRun', {
        task: '给官网加个导出按钮',
        mode: 'pipeline',
        cwd,
        participants: [
          { id: 'p1', role: 'planner', agent: 'mock', permission: 'read' },
          { id: 'p2', role: 'implementer', agent: 'mock', permission: 'edit' },
          { id: 'p3', role: 'reviewer', agent: 'mock', permission: 'read' },
        ],
        options: { approvePlan: false },
      }),
    PROJ,
  );
  await sec().locator('#lesson-L2').waitFor({ timeout: 60_000 });
  const c2a = await sec().locator('#lesson-L2').innerText();
  check(
    '没配监工的运行出了错：记录员自动记下一条（记录员记的、来源是这次运行）',
    ['提交评审前先自查错误处理和测试', '记录员记的', '协同运行「给官网加个导出按钮」'].every((w) => c2a.includes(w)),
    nb(c2a).slice(0, 200),
  );
  const runEvents = await page.evaluate((id) => window.collab.call('getRunEvents', id), runId);
  check('总结教训是记录员的一个只读回合', runEvents.some((e) => e.type === 'turn.start' && e.pid === 'recorder' && e.title === '总结教训' && e.permission === 'read'));
  check('正在看错误记忆时不弹「记进了错误记忆」的提示', !(await page.locator('.toast:has-text("记进了错误记忆")').count()));

  // 编辑 agent 记下的：改标题、范围、agent、严重程度、标签
  await sec().locator('#lesson-L2 button[aria-label="修改"]').click();
  const dlg = page.locator('.modal:has-text("修改错误记忆 L2")');
  await dlg.waitFor();
  check('修改时填好了 agent 记的内容', (await dlg.locator('input').first().inputValue()) === '提交评审前先自查错误处理和测试');
  check('修改框里写着是记录员记的', (await dlg.innerText()).includes('记录员在'));
  await dlg.locator('input[placeholder^="比如：交付前没有跑测试"]').fill('');
  check('标题清空时不能保存', await dlg.locator('button:has-text("保存")').isDisabled());
  await dlg.locator('input[placeholder^="比如：交付前没有跑测试"]').fill('交评审前没自查');
  await dlg.locator('.seg-btn:has-text("只在一个项目里")').click();
  await dlg.locator('input[placeholder^="项目文件夹"]').fill(PROJ);
  await dlg.locator('.chip-pick:has-text("演示 Agent")').click();
  await dlg.locator('.seg-btn:text-is("小问题")').click();
  await dlg.locator('input[placeholder^="比如：测试"]').fill('评审，git');
  await shot('06d-lesson-dialog');
  await dlg.locator('button:has-text("保存")').click();
  await dlg.waitFor({ state: 'detached' });
  const c2 = await sec().locator('#lesson-L2').innerText();
  check(
    '改好了：标题、只在这个项目、和演示 Agent 有关、标签、小问题，仍是记录员记的',
    ['交评审前没自查', '记录员记的', '只在项目「proj」', '演示 Agent', '#评审', '#git', '小问题'].every((w) => c2.includes(w)),
    nb(c2).slice(0, 200),
  );

  // 置顶、停用、筛选、搜索
  await sec().locator('#lesson-L2 button[aria-label="置顶"]').click();
  await sec().locator('#lesson-L2 .chip.accent:has-text("置顶")').waitFor({ timeout: 10_000 });
  check('置顶后排在最前', (await sec().locator('.lesson-card').first().getAttribute('id')) === 'lesson-L2');
  await sec().locator('#lesson-L1 button[aria-label="停用"]').click();
  await sec().locator('#lesson-L1.off').waitFor({ timeout: 10_000 });
  check('停用后标着「已停用」', (await sec().locator('#lesson-L1').innerText()).includes('已停用'));
  await sec().locator('.memory-toolbar .seg-btn:has-text("已停用")').click();
  check('按状态筛选', (await sec().locator('.lesson-card').count()) === 1 && (await sec().locator('.lesson-card').first().getAttribute('id')) === 'lesson-L1');
  await sec().locator('.memory-toolbar .seg-btn:has-text("全部")').click();
  await sec().locator('.memory-toolbar .search input').fill('没自查');
  check('搜索', (await sec().locator('.lesson-card').count()) === 1 && (await sec().locator('.lesson-card').first().getAttribute('id')) === 'lesson-L2');
  await sec().locator('.memory-toolbar .search input').fill('');
  await shot('06e-memory-list');
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await shot('06f-memory-dark');
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });

  // 再改一次「以后怎么做」、删除
  await sec().locator('#lesson-L2 button[aria-label="修改"]').click();
  const dlg2 = page.locator('.modal:has-text("修改错误记忆 L2")');
  await dlg2.waitFor();
  check('再打开修改框是改过的内容', (await dlg2.locator('input').first().inputValue()) === '交评审前没自查');
  await dlg2.locator('textarea[placeholder^="写成能照着做的规则"]').fill('交评审前先自查错误处理，补上单元测试，等负责人确认');
  await dlg2.locator('button:has-text("保存")').click();
  await dlg2.waitFor({ state: 'detached' });
  check('改好了', (await sec().locator('#lesson-L2').innerText()).includes('等负责人确认'));
  await sec().locator('#lesson-L1 button[aria-label="删除"]').click();
  await sec().locator('#lesson-L1 button:text-is("删除")').click();
  await sec().locator('#lesson-L1').waitFor({ state: 'detached', timeout: 10_000 });
  check('删除要再点一次确认，删掉后列表里没有了', (await sec().locator('.lesson-card').count()) === 1);
  const saved2 = await page.evaluate(() => window.collab.call('listLessons'));
  check('改动都存下来了', saved2.length === 1 && saved2[0].pinned && saved2[0].lesson.includes('等负责人确认'), JSON.stringify(saved2.map((l) => [l.id, l.pinned])));
  await rail('项目组').click();
  await sec().locator('.group-page .run-header h1').waitFor();
  check('看过错误记忆后「设置」图标上没有未读数（看着的时候新记的也不算）', !(await rail('设置').locator('.rail-count').count()));

  // ---------- @成员：直接对话 ----------
  await sec().locator('.mention-chip:has-text("@开发")').click();
  check('点 @ 按钮插入称呼', (await composer().inputValue()) === '@开发 ', JSON.stringify(await composer().inputValue()));
  await composer().press('End');
  await composer().pressSequentially('你刚才改了哪些文件？');
  // 选了这次的协同方式又 @ 了人：提示用不上（只让他回复）
  await sec().locator('select.composer-style').selectOption('debate');
  check('@ 了成员时指定的协同方式用不上：提示一句', (await sec().locator('.composer-hint .warn-text').innerText().catch(() => '')).includes('用不上指定的协同方式'));
  await composer().press('Enter');
  await sec().locator('.turn-card.ok:has(.turn-title:text-is("回复你"))').waitFor({ timeout: 60_000 });
  await idle();
  check('气泡里写着对谁说', await sec().locator('.msg-meta:has-text("对 @开发 说")').count());
  check('直接对话的分隔线', await sec().locator('.task-divider:has-text("直接对话")').count());
  check('@ 了成员的消息没有带上协同方式，发出去后下拉框恢复', !(await sec().locator('.msg-meta:has-text("指定用")').count()) && (await sec().locator('select.composer-style').inputValue()) === '');
  await shot('07-direct');

  // ---------- @汇报员 ----------
  await sec().locator('.mention-chip.reporter').click();
  await composer().press('End');
  await composer().pressSequentially('现在进展如何？');
  await composer().press('Enter');
  await sec().locator('.report-card.ok .report-kind:has-text("回答你的问题")').waitFor({ timeout: 60_000 });
  check('汇报员回答问题', (await sec().locator('.report-card:has(.report-kind:has-text("回答你的问题"))').innerText()).includes('汇报员的回答'));
  await shot('08-ask-reporter');

  // ---------- 立即汇报 ----------
  const before = await sec().locator('.report-card').count();
  await sec().locator('.run-actions button:has-text("立即汇报")').click();
  await page.locator('.toast:has-text("已经请汇报员汇报")').waitFor({ timeout: 10_000 });
  await waitCount(sec().locator('.report-card.ok'), before + 1, '立即汇报');
  check('「立即汇报」多了一次汇报', true);

  // ---------- 未读数 ----------
  await sec().locator('button:has-text("新建项目组")').click();
  await sec().locator('h1:has-text("新建项目组")').waitFor();
  check('再建项目组时默认带上公司里干得多的三位员工', (await sec().locator('.members .member-row').count()) === 3);
  await page.evaluate((id) => window.collab.call('sendGroupMessage', id, '@汇报员 现在怎么样？'), groupId);
  const badge = sec().locator('.group-item .unread-badge');
  await badge.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  check('不在这个组里时显示未读数', Number(await badge.innerText()) >= 1, await badge.innerText());
  const n3 = await notes();
  check('@汇报员 的回答单独发通知（不被汇报限流吞掉）', n3.at(-1)?.title === '「官网改版」汇报员回答了你', n3.at(-1)?.title);
  check('不在看这个组时右下角也提示一下', await page.locator('.toast:has-text("汇报员回答了你")').count());
  check('侧边栏显示最新一句', (await sec().locator('.group-item .run-item-meta').innerText()).length > 0, await sec().locator('.group-item .run-item-meta').innerText());
  await shot('09-unread');
  await sec().locator('.group-item:has-text("官网改版")').click();
  await sec().locator('.group-page .run-header h1').waitFor();
  check('打开这个组后未读数清掉', !(await sec().locator('.group-item .unread-badge').count()));

  // ---------- 点系统通知回到组里 ----------
  await rail('用量').click();
  await page.locator('.group-page').waitFor({ state: 'hidden' });
  await app.evaluate(() => globalThis.__notes.at(-1).emit('click'));
  await sec().locator('.group-page .run-header h1:has-text("官网改版")').waitFor({ timeout: 10_000 });
  check('点通知打开对应的项目组', (await page.locator('.rail-btn.active').innerText()).includes('项目组'));

  // ---------- 智能选择：这次的活适合预设流程，负责人选了「多视角评审」并按专长分好角色 ----------
  await say('请评审一下首页的代码');
  await waitCount(doneRows(), 4, '评审任务完成');
  await idle();
  const style4 = sec().locator('.style-row.agent').last();
  const s4 = nb(await style4.innerText());
  check('负责人这次选了「多视角评审」，写了理由', s4.includes('统筹（负责人）选了「多视角评审」') && s4.includes('按专长分好了角色'), s4.slice(0, 160));
  const chips4 = (await style4.locator('.style-roles .chip').allInnerTexts()).map(nb);
  check('列出这次谁担任什么角色', chips4.join('、') === '统筹 · 评审者、开发 · 评审者、审查 · 汇总者', chips4.join('、'));
  check('四个任务都是「新任务 · 智能选择」', (await sec().locator('.task-divider:has-text("新任务 · 智能选择")').count()) === 4);
  const roles4 = await sec().locator('.turn-card .turn-role').allInnerTexts();
  check('干活的回合标着这次的角色', roles4.filter((r) => r === '评审者').length >= 2 && roles4.includes('汇总者'), [...new Set(roles4)].join('、').slice(0, 200));
  const g4 = await getGroup(groupId);
  const t4 = g4.events.filter((e) => e.type === 'group.task' && e.state === 'start').at(-1).taskId;
  const grow4 = g4.events.filter((e) => e.type === 'staff.growth' && e.ts >= g4.events.find((x) => x.type === 'group.task' && x.taskId === t4).ts).map((e) => e.name);
  check('这次三个人都干了活，都总结了经验（统筹第一次）', ['统筹', '开发', '审查'].every((n) => grow4.includes(n)), grow4.join('、'));
  await shot('10-smart-review');

  // ---------- 你给这一个任务指定协同方式：辩论 + 裁判 ----------
  const picker = sec().locator('select.composer-style');
  check('输入框下面可以给这一个任务指定协同方式，默认按项目组设置', (await picker.inputValue()) === '' && (await picker.locator('option').first().innerText()).includes('按项目组设置（智能选择）'));
  const disabledOpts = await picker.locator('option[disabled]').allInnerTexts();
  check('人手不够的方式不能选，写着原因', disabledOpts.some((t) => t.includes('主控分派') && t.includes('人手不够')), disabledOpts.join(' | '));
  await picker.selectOption('debate');
  check('选了以后高亮', (await picker.getAttribute('class')).includes(' on'));
  await say('官网要不要从 Vue 换成 React？');
  await waitCount(doneRows(), 5, '辩论任务完成');
  await idle();
  check('气泡里写着指定用「辩论 + 裁判」', await sec().locator('.msg-meta:has-text("指定用「辩论 + 裁判」")').count());
  check('辩论任务的分隔线', await sec().locator('.task-divider:has-text("新任务 · 辩论 + 裁判")').count());
  const style5 = sec().locator('.style-row.user');
  check('按你指定的方式开工，不用负责人再选', (await style5.count()) === 1 && nb(await style5.innerText()).includes('按你指定的用「辩论 + 裁判」'), (await style5.count()) ? nb(await style5.innerText()).slice(0, 120) : '');
  const chips5 = (await style5.locator('.style-roles .chip').allInnerTexts()).map(nb);
  check('按专长分好正方、反方、裁判', chips5.length === 3 && ['正方', '反方', '裁判'].every((r) => chips5.some((c) => c.endsWith(r))), chips5.join('、'));
  check('发出去后恢复成按项目组设置', (await picker.inputValue()) === '');
  check('辩论的结果卡片', (await sec().locator('.result-card').count()) >= 5);
  check('预设流程里也先规划、最后验收', (await sec().locator('.plan-card').count()) >= 5 && (await sec().locator('.acceptance-card.passed').count()) >= 5);
  await shot('11-debate-picked');

  // ---------- 员工复用：招一位新员工，从档案里拉进项目组；移出；再在项目组里拉进来 ----------
  await rail('员工').click();
  await sec().locator('.sidebar button:has-text("招聘员工")').click();
  const hireDlg = page.locator('.modal:has(.modal-title:text-is("招聘员工"))');
  await hireDlg.waitFor();
  await hireDlg.locator('input[placeholder^="例如「小林」"]').fill('小周');
  await hireDlg.locator('input[placeholder^="例如「前端工程师」"]').fill('测试工程师');
  const skillInput = hireDlg.locator('input.chip-input');
  await skillInput.fill('单元测试');
  await skillInput.press('Enter');
  check('招聘时可以先写上擅长的技能', (await hireDlg.locator('.chip-pick.on').allInnerTexts()).some((t) => t.includes('单元测试')));
  await shot('12-hire');
  await hireDlg.locator('.modal-foot button.primary').click();
  await hireDlg.waitFor({ state: 'detached' });
  await sec().locator('.staff-page h1:text-is("小周")').waitFor({ timeout: 10_000 });
  check('招好后打开他的档案', true);
  check('新员工的技能从「入门」开始', (await sec().locator('.skill-row:has-text("单元测试")').innerText()).includes('入门'));
  await sec().locator('select.staff-invite').selectOption({ label: '官网改版' });
  await page.locator('.toast:has-text("已把小周拉进「官网改版」")').waitFor({ timeout: 10_000 });
  await sec().locator('.staff-groups .chip-pick:has-text("官网改版")').waitFor({ timeout: 10_000 });
  check('在档案里把他拉进项目组：「所在项目组」里有了', true);
  await sec().locator('.staff-groups .chip-pick:has-text("官网改版")').click();
  await sec().locator('.group-page .run-header h1:has-text("官网改版")').waitFor({ timeout: 10_000 });
  check('看过「员工」栏后，切换栏上的升级次数清掉', !(await rail('员工').locator('.rail-count').count()));
  await sec().locator('.config-row:has-text("小周 加入了项目组")').waitFor({ timeout: 10_000 });
  check('组里写着「小周 加入了项目组」', true);
  await waitCount(cards, 4, '拉进来后右栏 4 个成员', 10_000);
  check('右栏成员变成 4 个，@ 按钮里有了小周', (await sec().locator('.mention-chip:has-text("@小周")').count()) === 1);
  await sec().locator('.group-side .pcard.member-card:has-text("小周") .pcard-remove').click();
  await page.locator('.confirm-dialog:has-text("把小周移出")').waitFor({ timeout: 5_000 });
  await page.locator('.confirm-dialog .btn.primary:has-text("移出")').click();
  await sec().locator('.config-row:has-text("小周 离开了项目组")').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  check('移出后组里写着「小周 离开了项目组」，右栏回到 3 个', (await cards.count()) === 3);
  check('移出项目组不影响员工本人', (await employees()).some((e) => e.name === '小周'));
  await sec().locator('.group-side button:has-text("拉人进组")').click();
  const invite = page.locator('.modal:has(.modal-title:has-text("拉员工进「官网改版」"))');
  await invite.waitFor();
  check('「拉人进组」里列出组外的员工', (await invite.locator('.invite-item').count()) === 1 && (await invite.locator('.invite-item').innerText()).includes('小周'));
  await invite.locator('.invite-item:has-text("小周") input[type="checkbox"]').check();
  await shot('13-invite');
  await invite.locator('.modal-foot button.primary').click();
  await invite.waitFor({ state: 'detached' });
  await waitCount(cards, 4, '拉进来后 4 个成员', 10_000);
  const staffNow = await employees();
  const zhou = (await getGroup(groupId)).config.members.find((m) => m.label === '小周');
  check('在项目组里拉进来的是同一个员工（没有另建一个）', zhou?.employeeId === staffNow.find((e) => e.name === '小周')?.id && staffNow.filter((e) => e.name === '小周').length === 1);
  await shot('13b-invited');

  // ---------- 项目组设置：固定用辩论；人比角色多时要移出一个 ----------
  await sec().locator('button:has-text("项目组设置")').click();
  await sec().locator('h1:has-text("项目组设置")').waitFor();
  await sec().locator('input[placeholder^="项目组的名字"]').fill('官网改版（辩论）');
  await sec().locator('.mode-card:has(.mode-card-name:has-text("辩论"))').click();
  check('换成辩论后每人一个角色的下拉框', (await sec().locator('.members select.member-role').count()) === 4);
  const errs1 = await sec().locator('.warnings .banner.error').allInnerTexts();
  check('4 个人但辩论只有 3 个角色：提示有人没有角色', errs1.some((t) => t.includes('没有角色')), errs1.join(' | '));
  await sec().locator('.members .member-row:has-text("小周") button[title="移出项目组"]').click();
  const debateRoles = await sec().locator('.members select.member-role').evaluateAll((els) => els.map((e) => e.value).sort());
  check('移出小周后正方、反方、裁判各一人', debateRoles.join(',') === 'con,judge,pro', debateRoles.join(','));
  const errs = await sec().locator('.banner.error').allInnerTexts();
  check('角色分好了没有报错', errs.length === 0, errs.join(' | '));
  await shot('14-settings-debate');
  await sec().locator('button:has-text("保存设置")').click();
  await sec().locator('.group-page .run-header h1:has-text("官网改版（辩论）")').waitFor({ timeout: 30_000 });
  check('保存后回到组里，写着谁离开了、协同方式改了', await sec().locator('.config-row:has-text("小周 离开了项目组；协同方式从「智能选择」改成「辩论 + 裁判」")').count());
  check('标题下面的协同方式跟着变', (await sec().locator('.run-meta').innerText()).includes('辩论 + 裁判'));
  // 预设流程的角色都满了：拉不进来，打开就告诉你怎么办
  await sec().locator('.group-side button:has-text("拉人进组")').click();
  const invite2 = page.locator('.modal:has(.modal-title:has-text("拉员工进「官网改版（辩论）」"))');
  await invite2.waitFor();
  const fullText = nb(await invite2.locator('.invite-full').innerText().catch(() => ''));
  check('预设流程的角色都满了：一打开就说明拉不进来、怎么办', fullText.includes('角色都有人了') && fullText.includes('智能选择'), fullText);
  check('这时不能勾选员工', await invite2.locator('.invite-item:has-text("小周") input[type="checkbox"]').isDisabled());
  await shot('15-invite-full');
  await invite2.locator('.modal-foot button:text-is("取消")').click();
  await invite2.waitFor({ state: 'detached' });
  // 从员工档案里拉：同样拉不进来，提示原因
  await rail('员工').click();
  await sec().locator('.staff-item:has-text("小周")').click();
  await sec().locator('.staff-page h1:text-is("小周")').waitFor();
  await sec().locator('select.staff-invite').selectOption({ label: '官网改版（辩论）' });
  await page.locator('.toast:has-text("角色都满了")').waitFor({ timeout: 10_000 });
  check('从员工档案里拉也拉不进来，提示原因', true);
  await rail('项目组').click();
  await sec().locator('.group-page .run-header h1:has-text("官网改版（辩论）")').waitFor();

  // ---------- 关掉再打开：记录还在 ----------
  const itemsBefore = await sec().locator('.timeline > *').count();
  await app.close();
  // 顺便模拟「有规划师和监工之前建的组」
  stripOversight(groupId);
  await launch();
  await sec().locator('.group-page .run-header h1:has-text("官网改版（辩论）")').waitFor({ timeout: 30_000 });
  check('重新打开直接回到项目组栏和上次的组', (await page.locator('.rail-btn.active').innerText()).includes('项目组'));
  await page.waitForTimeout(500);
  const itemsAfter = await sec().locator('.timeline > *').count();
  check('聊天记录还在', itemsAfter === itemsBefore, `${itemsBefore} → ${itemsAfter}`);
  check('重新打开后组是空闲的', await sec().locator('.group-page .status-badge.idle').count());
  check('以前建的组：右栏提示可以打开规划师和监工', (await sec().locator('.group-side .side-section:has(.side-title:text-is("规划师和监工"))').innerText()).includes('还没有'));
  check('以前建的组：蓝图还在', (await sec().locator('.group-side .side-section:has(.side-title:has-text("项目蓝图"))').innerText()).includes('第 2 版'));
  const lessonsAfter = await page.evaluate(() => window.collab.call('listLessons'));
  check('错误记忆重启后还在', lessonsAfter.some((l) => l.id === 'L2' && l.pinned), lessonsAfter.map((l) => l.id).join(','));
  const staffAfter = await employees();
  check('员工、技能和经验重启后还在', staffAfter.length === 4 && staffAfter.find((e) => e.name === '开发')?.notes.length >= 1, staffAfter.map((e) => `${e.name}:${e.tasks}`).join(', '));
  await sec().locator('button:has-text("项目组设置")').click();
  await sec().locator('h1:has-text("项目组设置")').waitFor();
  check('以前建的组：项目组设置里帮你打开了，并说明一声', await sec().locator('.banner.info:has-text("之前建的")').count());
  const ovOn2 = await sec().locator('.card:has(.step:text-is("4")) .oversight-block > .toggle input').evaluateAll((els) => els.map((e) => e.checked));
  check('以前建的组：表单里规划师和监工是开着的', ovOn2.join(',') === 'true,true', ovOn2.join(','));
  await shot('16-upgrade-settings');
  await sec().locator('.start-bar button:has-text("取消")').click();
  await sec().locator('.group-page .run-header h1:has-text("官网改版（辩论）")').waitFor({ timeout: 10_000 });

  // ---------- 窄窗口：右侧栏藏起来，页头的按钮打开 ----------
  const setWin = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
  await setWin(1000, 760);
  await page.waitForTimeout(400);
  check('窄窗口里右侧栏先藏起来', !(await sec().locator('.group-side').isVisible()));
  await sec().locator('.side-toggle').click();
  await sec().locator('.group-side').waitFor({ state: 'visible', timeout: 5_000 });
  check('点页头的侧栏按钮，右侧栏盖在时间线上打开', (await sec().locator('.group-side').evaluate((el) => getComputedStyle(el).position)) === 'absolute');
  await shot('17-narrow-side-open');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('按 Esc 收起右侧栏', !(await sec().locator('.group-side').isVisible()));
  await setWin(1440, 920);
  await page.waitForTimeout(400);
  check('宽窗口里右侧栏一直在，侧栏按钮藏起来', (await sec().locator('.group-side').isVisible()) && !(await sec().locator('.side-toggle').isVisible()));

  // ---------- 删除 ----------
  await sec().locator('.icon-btn[title="删除项目组"]').click();
  const delDlg = page.locator('.confirm-dialog');
  await delDlg.waitFor({ timeout: 5_000 });
  check('删除项目组用软件自己的确认框：红色按钮、写明不能恢复', (await delDlg.locator('.btn.danger').innerText()).includes('删除') && (await delDlg.innerText()).includes('不能恢复'));
  check('删除类的确认框，焦点先落在「取消」上', await delDlg.locator('.btn:not(.danger)').evaluate((el) => el === document.activeElement));
  await shot('18-confirm-delete');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('按 Esc 取消：确认框关掉，项目组还在', !(await delDlg.count()) && (await sec().locator('.group-item').count()) === 1);
  await sec().locator('.icon-btn[title="删除项目组"]').click();
  await delDlg.locator('.btn.danger').click();
  await sec().locator('.empty-state:has-text("还没有项目组")').waitFor({ timeout: 10_000 });
  check('删除后侧边栏没有这个组', !(await sec().locator('.group-item').count()));
  check('删除了数据目录里的记录', !existsSync(join(DATA, 'groups', groupId)), readdirSync(join(DATA, 'groups')).join(', ') || '(空)');
  check('项目文件夹里的文件还在', existsSync(join(PROJ, 'README.md')));
  const staffLeft = await employees();
  check('删掉项目组后员工和他们的经验都还在', staffLeft.length === 4 && staffLeft.find((e) => e.name === '开发')?.notes.length >= 1, staffLeft.map((e) => e.name).join('、'));
  await shot('17-deleted');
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
