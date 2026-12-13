import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import spawn from 'cross-spawn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cageAuthHint, detectAcp, runAcp } from '../src/core/agents/acp';
import { detectCageStatus } from '../src/core/cage/status';
import type { AgentSettings, CustomAgentDef } from '../src/shared/types';

vi.mock('cross-spawn', () => ({ default: vi.fn(() => { throw new Error('测试禁止启动 ACP 进程'); }) }));

type Endpoint = Pick<CustomAgentDef, 'command' | 'args'>;

function file(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return path;
}

function install(dir: string): Endpoint {
  return { command: file(join(dir, 'runtime', 'node.exe')), args: [file(join(dir, 'collab', 'cage-acp.mjs'))] };
}

describe('Cage ACP 本地端点', () => {
  let root: string, cageDir: string, descriptor: string, env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ac-cage-endpoint-')));
    cageDir = join(root, 'data');
    mkdirSync(cageDir);
    descriptor = join(cageDir, 'acp-endpoint.json');
    vi.stubEnv('CAGE_APP_DATA_DIR', join(root, 'unused'));
    env = { PATH: join(root, 'bin') };
    file(join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    expect(spawn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    vi.mocked(spawn).mockClear();
  });

  function member(ep: Endpoint): CustomAgentDef {
    return { id: 'x-cage', name: '测试成员', kind: 'acp', ...ep, env: { CAGE_APP_DATA_DIR: cageDir } };
  }

  function publish(ep: unknown) {
    writeFileSync(descriptor, JSON.stringify(ep));
  }

  async function blocked(def: CustomAgentDef, settings: AgentSettings = {}) {
    const check = await detectAcp(def, env, settings);
    expect(check).toMatchObject({ installed: false, broken: true, loggedIn: null, detail: expect.stringContaining('路径') });
    const result = await runAcp(def, {
      cwd: root, prompt: '测试', permission: 'read', signal: new AbortController().signal,
      timeoutMs: 1000, onEvent: vi.fn(), env, settings,
    });
    expect(result).toMatchObject({ ok: false, text: '', error: expect.stringContaining('路径') });
  }

  async function unavailable(def: CustomAgentDef, state: 'missing' | 'invalid') {
    const status = await detectCageStatus({ customAgents: [def] });
    expect(status.acpEndpoint).toBe(state);
    expect(status.acpCommand).toBeUndefined();
    expect(status.acpScriptPath).toBeUndefined();
    await blocked(def);
  }

  it('升级和回滚都只展示新路径，不自动切换已配置成员', async () => {
    const v1 = install(join(root, '版本 1'));
    const v2 = install(join(root, '版本 2'));
    const old = member(v1), updated = member(v2);
    publish({ kind: 'acp', ...v1 });
    expect(await detectCageStatus({ cageDir })).toMatchObject({
      acpEndpoint: 'current', acpCommand: v1.command, acpScriptPath: v1.args[0],
    });
    for (const [next, saved, accepted] of [[v2, old, updated], [v1, updated, old]] as const) {
      publish(next);
      expect(await detectCageStatus({ customAgents: [saved] })).toMatchObject({
        addedAgentId: saved.id, acpEndpoint: 'changed', acpCommand: next.command, acpScriptPath: next.args[0],
      });
      await blocked(saved);
      expect((await detectCageStatus({ customAgents: [accepted] })).acpEndpoint).toBe('current');
      expect(await detectAcp(accepted, env, {})).toMatchObject({ installed: true, broken: false, loggedIn: null });
    }
  });

  it('只改成员命令、脚本或参数也必须重新核对，设置不能覆盖已核对的启动方式', async () => {
    const a = install(join(root, 'a')), b = install(join(root, 'b'));
    publish(a);
    for (const def of [member({ ...a, command: b.command }), member({ ...a, args: b.args }), member({ ...a, args: [...a.args, '--extra'] })]) {
      expect((await detectCageStatus({ customAgents: [def] })).acpEndpoint).toBe('changed');
      await blocked(def);
    }
    await blocked(member(a), { path: b.command });
    await blocked(member(a), { extraArgs: ' --extra ' });
  });

  it('受管成员的文件仍在也不能绕过缺失、损坏或跨版本拼接的描述符', async () => {
    const a = install(join(root, 'a')), b = install(join(root, 'b'));
    const def = member(a);
    await unavailable(def, 'missing');
    writeFileSync(descriptor, '{');
    await unavailable(def, 'invalid');
    publish({ command: a.command, args: b.args });
    await unavailable(def, 'invalid');
  });

  it.each(['command', 'script'])('描述符指向的版本缺少 %s 时不回退到仍完整的旧版', async (part) => {
    const old = member(install(join(root, 'old')));
    const next = install(join(root, 'new'));
    publish(next);
    rmSync(part === 'command' ? next.command : next.args[0]);
    await unavailable(old, 'invalid');
  });

  it.each<[string, (ep: Endpoint) => unknown]>([
    ['其他绝对 Node 路径', ep => ({ ...ep, command: file(join(root, 'bin', 'node.exe')) })],
    ['受管命令没有 .exe 后缀', ep => ({ ...ep, command: file(join(root, 'runtime', 'node')) })],
    ['非 collab 目录的脚本', ep => ({ ...ep, args: [file(join(root, 'other', 'cage-acp.mjs'))] })],
    ['脚本名不符', ep => ({ ...ep, args: [file(join(root, 'collab', 'other.mjs'))] })],
    ['相对命令', ep => ({ ...ep, command: 'runtime/node.exe' })],
    ['相对脚本', ep => ({ ...ep, args: ['collab/cage-acp.mjs'] })],
    ['含 .. 的等价路径', ep => ({ ...ep, args: [[root, 'collab', '..', 'collab', 'cage-acp.mjs'].join(sep)] })],
    ['多余参数', ep => ({ ...ep, args: [...ep.args, '--extra'] })],
    ['非 ACP 描述符', ep => ({ ...ep, kind: 'cli' })],
  ])('拒绝无效描述符：%s', async (_, invalid) => {
    const ep = install(root);
    publish(invalid(ep));
    await unavailable(member(ep), 'invalid');
  });

  it.each(['runtime', 'collab'])('拒绝通过符号链接或联接点重定向 %s 目录', async (part) => {
    const target = join(root, 'target');
    const ep = install(join(root, 'version'));
    install(target);
    const link = join(root, 'version', part);
    rmSync(link, { recursive: true });
    symlinkSync(join(target, part), link, process.platform === 'win32' ? 'junction' : 'dir');
    publish(ep);
    await unavailable(member(ep), 'invalid');
  });

  it('旧版裸 node 可被动核对本地脚本，但不能绕过无效描述符或缺失脚本', async () => {
    const script = file(join(root, 'legacy', 'cage-acp.mjs'));
    const ep = { command: 'node', args: [script] };
    const def = member(ep);
    expect(await detectCageStatus({ customAgents: [def] })).toMatchObject({ acpCommand: 'node', acpScriptPath: script });
    expect(await detectAcp(def, env, {})).toMatchObject({ installed: true, loggedIn: null });
    publish(ep);
    expect((await detectCageStatus({ customAgents: [def] })).acpEndpoint).toBe('current');
    expect(await detectAcp(def, { PATH: '' }, {})).toMatchObject({ installed: false, broken: true, loggedIn: null });
    publish({ ...ep, args: [] });
    await unavailable(def, 'invalid');
    rmSync(descriptor);
    rmSync(script);
    await blocked(def);
  });
});

it('Cage 登录提示仅采信成功、有效且未满 10 秒的观察，过期不等于退出登录', () => {
  const now = 1_750_000_000_000;
  const hint = { ok: true, loggedIn: true, checkedAt: now };
  expect(cageAuthHint(hint, now)).toBe(true);
  expect(cageAuthHint({ ...hint, loggedIn: false }, now + 9_999)).toBe(false);
  expect(cageAuthHint(hint, now + 10_000)).toBeNull();
  expect(cageAuthHint(hint, now - 1)).toBeNull();
  for (const invalid of [null, {}, { ...hint, ok: false }, { ...hint, loggedIn: 1 },
    { ...hint, checkedAt: String(now) }, { ...hint, checkedAt: now - 0.5 }]) {
    expect(cageAuthHint(invalid, now)).toBeNull();
  }
});
