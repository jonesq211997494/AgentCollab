// 用量监控子进程的管理（MonitorService）：用一个说同样协议的假进程测启动、调用、白名单、崩溃重启和停止；
// 构建过真正的 TokenPulse 核心（npm run build:monitor）时，再用它跑一遍完整的链路。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MonitorService, resolveMonitorBin, type MonitorOptions } from '../src/core/monitor';
import type { MonitorState } from '../src/shared/types';
import { tempDir } from './helpers';

const ROOT = resolve(__dirname, '..');
const FAKE = join(__dirname, 'fixtures', 'fake-tokenpulse.mjs');

/** 包一层可执行的 shell 脚本（项目目录所在的共享文件夹不一定能设执行权限） */
function fakeBin(): string {
  const dir = tempDir('ac-fake-tp-');
  const bin = join(dir, 'tokenpulse');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const services: MonitorService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop()));
});

function create(opts: Partial<MonitorOptions> = {}): MonitorService {
  const s = new MonitorService({ bin: fakeBin(), restartDelays: [20], ...opts });
  services.push(s);
  return s;
}

function waitPhase(s: MonitorService, phase: MonitorState['phase'], timeoutMs = 10_000): Promise<MonitorState> {
  if (s.state.phase === phase) return Promise.resolve(s.state);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off('state', on);
      reject(new Error(`等不到状态 ${phase}，现在是 ${s.state.phase}`));
    }, timeoutMs);
    const on = (st: MonitorState): void => {
      if (st.phase !== phase) return;
      clearTimeout(timer);
      s.off('state', on);
      resolve(st);
    };
    s.on('state', on);
  });
}

function waitEvent(s: MonitorService, name: string, match: (p: unknown) => boolean = () => true, timeoutMs = 20_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off('event', on);
      reject(new Error(`等不到事件 ${name}`));
    }, timeoutMs);
    const on = (n: string, p: unknown): void => {
      if (n !== name || !match(p)) return;
      clearTimeout(timer);
      s.off('event', on);
      resolve(p);
    };
    s.on('event', on);
  });
}

describe.skipIf(process.platform === 'win32')('MonitorService', () => {
  it('找不到可执行文件时状态为 missing，调用直接报错', async () => {
    const s = create({ bin: join(tempDir(), 'nope') });
    s.start();
    expect(s.state.phase).toBe('missing');
    expect(s.state.error).toContain('npm run build:monitor');
    await expect(s.callFromUi('overview')).rejects.toThrow('npm run build:monitor');
  });

  it('启动后收到第一条事件就算运行中，参数里带上数据库和日志目录', async () => {
    const s = create({ db: '/tmp/x.db', roots: ['/a', '/b'] });
    const first = waitEvent(s, 'tp://status');
    s.start();
    expect(s.state.phase).toBe('starting');
    const payload = (await first) as { argv: string[] };
    expect(s.state.phase).toBe('running');
    expect(payload.argv).toEqual(['bridge', '--db', '/tmp/x.db', '--root', '/a', '--root', '/b']);
  });

  it('调用：成功的拿到结果，失败的拿到错误信息', async () => {
    const s = create();
    s.start();
    await waitPhase(s, 'running');
    await expect(s.call('echo', { a: 1 })).resolves.toEqual({ cmd: 'echo', args: { a: 1 } });
    await expect(s.call('fail')).rejects.toThrow('boom');
    // 并发的调用各自对上自己的应答
    const all = await Promise.all([1, 2, 3].map((n) => s.call('echo', { n })));
    expect(all.map((r) => (r as { args: { n: number } }).args.n)).toEqual([1, 2, 3]);
  });

  it('界面只能调用白名单里的命令和宿主命令，宿主命令不发给子进程', async () => {
    const s = create();
    s.handle('export_usage', (a) => ({ host: true, a }));
    s.start();
    await waitPhase(s, 'running');
    await expect(s.callFromUi('overview')).resolves.toEqual({ cmd: 'overview', args: {} });
    await expect(s.callFromUi('export_to', { path: '/etc/passwd' })).rejects.toThrow('未知的命令');
    await expect(s.callFromUi('float_toggle')).rejects.toThrow('未知的命令');
    await expect(s.callFromUi('export_usage', { kind: 'daily' })).resolves.toEqual({ host: true, a: { kind: 'daily' } });
  });

  it('子进程推来的事件原样转出', async () => {
    const s = create();
    s.start();
    await waitPhase(s, 'running');
    const got = waitEvent(s, 'tp://alert');
    await s.call('emit', { name: 'tp://alert', payload: { id: 7, title: '额度快用完了' } });
    await expect(got).resolves.toEqual({ id: 7, title: '额度快用完了' });
  });

  it('意外退出：进行中的调用报错，稍后自动重启', async () => {
    const s = create();
    s.start();
    await waitPhase(s, 'running');
    const restarting = waitPhase(s, 'restarting');
    await expect(s.call('crash')).rejects.toThrow('退出');
    const st = await restarting;
    expect(st.error).toContain('崩溃了（假的）');
    await waitPhase(s, 'running');
    await expect(s.call('echo')).resolves.toMatchObject({ cmd: 'echo' });
  });

  it('短时间内反复退出就不再重启；手动重新启动会再试', async () => {
    const env = { ...process.env, FAKE_CRASH_ON_START: '1' };
    const s = create({ env });
    s.start();
    const failed = await waitPhase(s, 'failed');
    expect(failed.error).toContain('已停止重启');
    expect(failed.error).toContain('启动失败（假的）');
    // 恢复正常以后，界面上点「重新启动」
    env.FAKE_CRASH_ON_START = '0';
    const st = (await s.callFromUi('restart_monitor')) as MonitorState;
    expect(st.phase).toBe('starting');
    await waitPhase(s, 'running');
  });

  it('超时的调用会报错', async () => {
    const s = create({ timeoutMs: 200 });
    s.start();
    await waitPhase(s, 'running');
    await expect(s.call('slow')).rejects.toThrow('没有及时响应');
  });

  it('停止：关掉标准输入让子进程自己退出，之后的调用报错、也不再重启', async () => {
    const s = create();
    s.start();
    await waitPhase(s, 'running');
    const pending = s.call('slow');
    await s.stop();
    await expect(pending).rejects.toThrow();
    expect(s.state.phase).toBe('stopped');
    await expect(s.call('echo')).rejects.toThrow('已停止');
    await new Promise((r) => setTimeout(r, 100));
    expect(s.state.phase).toBe('stopped');
  });
});

// 真正的 TokenPulse 核心：读 native/tokenpulse 里的示例日志，数据库放临时目录，HOME 也指到临时目录
const realBin = resolveMonitorBin(ROOT);
describe.skipIf(!existsSync(realBin))('MonitorService + 真正的 TokenPulse 核心', () => {
  it('导入示例日志、查询总览和会话、改设置后推来托盘内容', async () => {
    const home = tempDir('ac-tp-home-');
    mkdirSync(join(home, 'data'), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config') };
    for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_DIR', 'TOKENPULSE_DB']) delete env[k];
    const s = new MonitorService({
      bin: realBin,
      db: join(home, 'usage.db'),
      roots: [join(ROOT, 'native/tokenpulse/tests/fixtures/claude-code/projects')],
      env,
    });
    services.push(s);
    const ready = waitEvent(s, 'tp://status', (p) => (p as { phase?: string }).phase === 'ready');
    s.start();
    await ready;
    expect(s.state.phase).toBe('running');

    const status = (await s.callFromUi('status')) as { dbPath: string; phase: string };
    expect(status.dbPath).toBe(join(home, 'usage.db'));
    const ov = (await s.callFromUi('overview')) as { firstTs: number | null };
    expect(ov.firstTs).not.toBeNull();
    const sessions = (await s.callFromUi('sessions', { since: null })) as { sessionId: string }[];
    expect(sessions.length).toBeGreaterThan(0);
    const detail = (await s.callFromUi('session_detail', { sessionId: sessions[0].sessionId })) as { sessionId: string };
    expect(detail.sessionId).toBe(sessions[0].sessionId);
    await expect(s.callFromUi('session_detail', {})).rejects.toThrow('sessionId');

    // 换成人民币：宿主收到新的托盘内容
    const settings = (await s.callFromUi('get_settings')) as Record<string, unknown>;
    const tray = waitEvent(s, 'host://tray', (p) => String((p as { today?: string }).today).includes('¥'));
    await s.callFromUi('save_settings', { settings: { ...settings, currency: 'CNY' } });
    await tray;

    // 只给宿主用的命令：界面调不到，宿主自己可以
    await expect(s.callFromUi('export_name', { kind: 'daily', format: 'csv' })).rejects.toThrow('未知的命令');
    await expect(s.call('export_name', { kind: 'daily', format: 'csv' })).resolves.toMatch(/\.csv$/);

    await s.stop();
    expect(s.state.phase).toBe('stopped');
  });
});
