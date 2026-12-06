// 检查打好的安装包（Linux）：能启动、带着用量监控核心程序和终端组件、设置里的「软件更新」，
// 再用本机的 HTTP 服务器模拟一次真正的更新（旧版 AppImage 检查 → 下载 → 重启并安装 → 文件换成新版）。
//
// 用法：
//   node scripts/e2e-dist.mjs --app <旧版 AppImage> [--feed <放新版 AppImage 和 latest-linux.yml 的目录>] [截图目录]
// 例如先 npm run dist:linux 得到 0.1.0，再打一个 0.1.1 的 AppImage 放到另一个目录当作「服务器」：
//   node .build-tools/node_modules/electron-builder/cli.js --linux AppImage -c.directories.output=/tmp/feed \
//     -c.extraMetadata.version=0.1.1 -c.electronDist=node_modules/electron/dist
//   node scripts/e2e-dist.mjs --app release/AgentCollab-0.1.0-x86_64.AppImage --feed /tmp/feed
//
// HOME、数据目录、用量数据库都在新建的临时目录里，AppImage 也先复制过去再运行（更新时被替换的是那份副本），跑完删掉。
import { execFileSync } from 'node:child_process';
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright-core');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const appArg = opt('--app');
const feedArg = opt('--feed');
if (!appArg || !existsSync(appArg)) {
  console.error('用法：node scripts/e2e-dist.mjs --app <AppImage> [--feed <目录>] [截图目录]');
  process.exit(2);
}
const SHOTS = resolve(argv[0] ?? join(tmpdir(), 'agent-collab-e2e-dist'));
mkdirSync(SHOTS, { recursive: true });

const WORK = mkdtempSync(join(tmpdir(), 'ac-e2e-dist-'));
const HOME = join(WORK, 'home');
const DATA = join(WORK, 'data');
for (const d of [HOME, DATA]) mkdirSync(d, { recursive: true });
const APP = join(WORK, 'AgentCollab.AppImage');
copyFileSync(appArg, APP);
execFileSync('chmod', ['+x', APP]);

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: Boolean(ok), extra });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const sha512 = (p) => createHash('sha512').update(readFileSync(p)).digest('base64');

// 「服务器」：把 feed 目录原样发出去
let server;
let feedUrl = '';
let newFile = '';
if (feedArg) {
  const yml = readFileSync(join(feedArg, 'latest-linux.yml'), 'utf8');
  newFile = join(feedArg, /^path:\s*(.+)$/m.exec(yml)[1].trim());
  const hits = [];
  server = createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1));
    const p = join(feedArg, basename(name));
    hits.push(name);
    if (!name || !existsSync(p)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-length': statSync(p).size });
    createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  feedUrl = `http://127.0.0.1:${server.address().port}/`;
  server.hits = hits;
}

const env = { ...process.env };
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'ELECTRON_RUN_AS_NODE', 'APPIMAGE', 'APPDIR'])
  delete env[k];
Object.assign(env, {
  HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_DATA_HOME: join(HOME, '.local/share'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  AGENT_COLLAB_DATA: DATA,
  AGENT_COLLAB_MONITOR_DB: join(WORK, 'usage.db'),
  AGENT_COLLAB_MONITOR_ROOTS: join(ROOT, 'native/tokenpulse/tests/fixtures/claude-code/projects'),
  PATH: '/usr/bin:/bin',
  SHELL: '/bin/sh',
  ...(feedUrl ? { AGENTCOLLAB_UPDATE_URL: feedUrl } : {}),
});

let app;
let page;
async function shot(name) {
  await page.waitForTimeout(700);
  const b64 = await app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('index.html')) ?? BrowserWindow.getAllWindows()[0];
    return (await w.webContents.capturePage()).toPNG().toString('base64');
  });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(b64, 'base64'));
}
async function waitFor(fn, what, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** 关掉从这份 AppImage 副本启动的进程（连同它们的子进程：Electron、用量监控） */
function killTree(appPath) {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
  const kill = new Set(rows.filter((r) => r.args.startsWith(appPath)).map((r) => r.pid));
  // 更新后重新打开的新版跟 AppImage 的挂载进程脱了钩：按这次临时目录认出它的挂载点，挂载点下的进程都关掉
  const mounts = new Set(rows.filter((r) => r.args.includes(WORK)).map((r) => /^(\/tmp\/\.mount_[^/]+)\//.exec(r.args)?.[1]).filter(Boolean));
  for (const r of rows) if ([...mounts].some((m) => r.args.startsWith(`${m}/`))) kill.add(r.pid);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (kill.has(r.ppid) && !kill.has(r.pid)) (kill.add(r.pid), (grew = true));
  }
  for (const pid of [...kill].reverse()) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // 已经退了
    }
  }
  return kill.size;
}

let relaunched = false;
try {
  app = await electron.launch({ executablePath: APP, args: ['--password-store=basic'], env, timeout: 90_000 });
  page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await app.evaluate(({ shell, BrowserWindow }) => {
    shell.openExternal = async () => undefined;
    BrowserWindow.getAllWindows()[0].setSize(1280, 860);
  });

  // 1. 是安装版：版本、路径、APPIMAGE
  const info = await app.evaluate(({ app: a }) => ({ packaged: a.isPackaged, version: a.getVersion(), appPath: a.getAppPath(), appimage: process.env.APPIMAGE ?? '', resources: process.resourcesPath }));
  check('作为安装版运行（isPackaged）', info.packaged, info.appPath);
  check('从 AppImage 运行（APPIMAGE 指向那份副本）', info.appimage === APP, info.appimage);

  // 2. 界面出来了
  await page.locator('.app').first().waitFor({ timeout: 30_000 });
  await shot('01-启动');
  check('主界面加载', await page.locator('.app').count());

  // 3. 用量监控核心程序在包里、跑起来了
  await waitFor(async () => (await page.evaluate(() => window.collab.monitorState())).phase === 'running', '用量监控 running', 30_000).catch(() => false);
  const mon = await page.evaluate(() => window.collab.monitorState());
  check('用量监控核心程序在运行', mon.phase === 'running', `${mon.phase} ${mon.bin ?? mon.error ?? ''}`);

  // 4. 终端组件（node-pty）能加载、能跑命令
  const pty = await app.evaluate(async ({ app: a }) => {
    // 从包里的位置加载（app.asar 里的 node_modules；原生文件在 app.asar.unpacked）
    const req = process.getBuiltinModule('module').createRequire(`${a.getAppPath()}/package.json`);
    const p = req('node-pty');
    return await new Promise((res) => {
      let out = '';
      const t = p.spawn('/bin/sh', ['-c', 'echo pty-ok'], { cols: 80, rows: 10 });
      t.onData((d) => (out += d));
      t.onExit(() => res(out.trim()));
      setTimeout(() => res(`timeout:${out}`), 5000);
    });
  }).catch((e) => `error:${e.message}`);
  check('终端组件 node-pty 能用', pty.includes('pty-ok'), pty);

  // 5. 设置 → 常规 → 软件更新
  await page.evaluate(() => {
    localStorage.setItem('agent-collab-section', 'settings');
    localStorage.setItem('agent-collab-settings-tab', 'general');
  });
  await page.reload();
  await page.locator('.update-card').waitFor({ timeout: 20_000 });
  await page.locator('.update-card').scrollIntoViewIfNeeded();
  const st0 = await page.evaluate(() => window.collab.update.state());
  check('更新卡片显示当前版本', (await page.locator('.update-card').innerText()).includes(`当前版本 ${info.version}`));
  check('AppImage 支持自动更新', st0.supported, st0.reason ?? '');
  await shot('02-软件更新');

  if (feedUrl) {
    check('更新地址来自打包/环境（build）', st0.urlSource === 'build' && st0.url === feedUrl, `${st0.urlSource} ${st0.url}`);
    // 6. 检查 → 有新版本
    await page.locator('.update-card button', { hasText: '检查更新' }).click();
    await waitFor(async () => ['available', 'latest', 'error'].includes((await page.evaluate(() => window.collab.update.state())).phase), '检查完成');
    const st1 = await page.evaluate(() => window.collab.update.state());
    check('查到新版本', st1.phase === 'available', `${st1.phase} ${st1.available?.version ?? st1.error ?? ''}`);
    check('带着更新说明', (st1.available?.notes ?? '').includes('测试用的新版本'), st1.available?.notes ?? '');
    await shot('03-有新版本');
    // 7. 下载
    await page.locator('.update-card button', { hasText: '下载' }).click();
    await waitFor(async () => ['downloaded', 'error'].includes((await page.evaluate(() => window.collab.update.state())).phase), '下载完成', 120_000);
    const st2 = await page.evaluate(() => window.collab.update.state());
    check('下载完成（sha512 校验通过）', st2.phase === 'downloaded', st2.error ?? '');
    check('「服务器」收到了 yml 和安装包的请求', server.hits.some((h) => h.endsWith('.yml')) && server.hits.some((h) => h.endsWith('.AppImage')), server.hits.join(', '));
    await shot('04-已下载');
    // 8. 重启并安装：AppImage 被替换成新版，新版自己启动
    const oldPid = app.process().pid;
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await page.locator('.update-card button', { hasText: '重启并安装' }).click();
    // 旧版要整个退出（包括 AppImage 的挂载进程）：留着子进程的话会退不干净
    const gone = await waitFor(() => !alive(oldPid), '旧版退出', 30_000).catch(() => false);
    check('旧版本退干净了', gone);
    await waitFor(() => sha512(APP) === sha512(newFile), 'AppImage 换成新版', 30_000).catch(() => false);
    check('AppImage 换成了新版本', sha512(APP) === sha512(newFile));
    // 新版是更新程序另外启动的：看看进程在不在，然后关掉
    await new Promise((r) => setTimeout(r, 4000));
    const ps = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' })
      .split('\n')
      .filter((l) => l.includes(APP) && !l.includes('scripts/e2e-dist.mjs'));
    relaunched = ps.length > 0;
    check('新版本自动重新打开', relaunched, `${ps.length} 个进程`);
  }
} catch (e) {
  check('运行过程没有出错', false, e instanceof Error ? e.message : String(e));
} finally {
  await Promise.race([app?.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
  // 关掉更新后重新打开的新版（只关这次临时目录里的进程）
  killTree(APP);
  server?.closeAllConnections?.();
  server?.close();
  await new Promise((r) => setTimeout(r, 1500));
  rmSync(WORK, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过；截图在 ${SHOTS}`);
process.exit(failed.length ? 1 : 0);
