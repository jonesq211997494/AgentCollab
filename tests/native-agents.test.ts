// 所有 agent 都要自己添加：原生适配的三家的添加、移除、一键安装，以及本机已经装好的 ACP agent 的检测。
// 一键安装用假的 npm（不会真的去装东西）；本机检测用临时目录里的假程序。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findLocalAcp, npmBinName, packageName, programName } from '../src/core/agents/local';
import type { RegistryEntry } from '../src/core/agents/registry';
import { resetAgentEnvCache } from '../src/core/env';
import type { PushMessage, RunConfig } from '../src/shared/types';
import { createService, mockP, ofType, runToEnd, stubDriver, tempDir } from './helpers';

const FIXTURE = resolve(__dirname, 'fixtures/fake-acp-agent.mjs');

/** 写一个可执行的脚本（POSIX） */
function script(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

/**
 * 假的 npm：install -g <包> 时打几行输出，并在 markerDir 里留一个记号文件当作「装好了」；
 * 装 @openai/codex 时模拟没有写权限（EACCES）。
 */
function fakeNpm(markerDir: string): string {
  return script(
    tempDir('ac-fakenpm-'),
    'npm',
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] !== 'install' || args[1] !== '-g') { console.error('unexpected args ' + args.join(' ')); process.exit(2); }
const pkg = args[2];
if (pkg === '@openai/codex') {
  console.error('npm error code EACCES');
  console.error('npm error syscall mkdir');
  console.error("npm error Error: EACCES: permission denied, mkdir '/usr/lib/node_modules/@openai'");
  process.exit(243);
}
console.log('');
console.log('added 3 packages in 2s');
fs.writeFileSync(path.join(${JSON.stringify(markerDir)}, pkg.replace(/[^a-z]/gi, '_')), args.join(' '));
`,
  );
}

const pipeline = (cwd: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  task: '做点什么',
  mode: 'pipeline',
  cwd,
  participants: [mockP('p1', 'planner'), mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')],
  options: { approvePlan: false },
  ...extra,
});

describe('原生适配的三家也要自己添加', () => {
  it('一个都没添加时只有演示 agent；添加、重复添加、移除', async () => {
    const dataDir = tempDir('ac-data-');
    const svc = createService(dataDir, {}, []);
    expect((await svc.getAgents()).map((a) => a.id)).toEqual(['mock']);
    expect((await svc.getSettings()).nativeAgents).toEqual([]);
    await expect(
      svc.startRun(pipeline(tempDir(), { participants: [{ id: 'p1', role: 'planner', agent: 'claude', permission: 'read' }, mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')] })),
    ).rejects.toThrow('Claude Code 还没有添加');

    // 本机检测：没添加的也检测，标出没添加
    const scan = await svc.scanNativeAgents();
    expect(scan.map((c) => [c.id, c.added, c.status.installed])).toEqual([
      ['claude', false, true],
      ['codex', false, true],
      ['gemini', false, true],
    ]);
    expect(scan[0].install).toBe('npm install -g @anthropic-ai/claude-code');

    let s = await svc.addAgent({ source: 'native', id: 'codex' });
    s = await svc.addAgent({ source: 'native', id: 'claude' });
    expect(s.nativeAgents).toEqual(['codex', 'claude']);
    await expect(svc.addAgent({ source: 'native', id: 'claude' })).rejects.toThrow('已经添加过了');
    await expect(svc.addAgent({ source: 'native', id: 'nope' as 'claude' })).rejects.toThrow('不认识');
    expect((await svc.getAgents()).map((a) => a.id)).toEqual(['codex', 'claude', 'mock']);
    expect((await svc.scanNativeAgents()).filter((c) => c.added).map((c) => c.id)).toEqual(['claude', 'codex']);

    // 移除只是从列表里拿掉，路径等设置留着；设置也存到了磁盘上
    await svc.saveSettings({ agents: { claude: { path: '/opt/claude' } } });
    s = await svc.removeAgent('claude');
    expect(s.nativeAgents).toEqual(['codex']);
    expect(s.agents.claude).toEqual({ path: '/opt/claude' });
    expect((await createService(dataDir).getSettings()).nativeAgents).toEqual(['codex']);
    await expect(svc.removeAgent('claude')).rejects.toThrow('找不到');
  });

  it('失败转移只在添加了的 agent 里挑', async () => {
    const failing = stubDriver('claude', { run: async () => ({ ok: false, text: '', error: 'Not logged in' }) });
    // 只添加了 Claude 和 Gemini：Codex 能用也不会被选上
    const svc = createService(undefined, { claude: failing }, ['claude', 'gemini']);
    const { summary, events } = await runToEnd(
      svc,
      pipeline(tempDir(), { participants: [{ id: 'p1', role: 'planner', agent: 'claude', permission: 'read' }, mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')] }),
    );
    expect(summary.status).toBe('done');
    const planner = ofType(events, 'turn.start').filter((t) => t.pid === 'p1');
    expect(planner[1]).toMatchObject({ agent: 'gemini', replacing: 'claude' });
    expect(ofType(events, 'turn.start').some((t) => t.agent === 'codex')).toBe(false);

    // 一个替补都没添加时，这一步直接失败
    const lonely = createService(undefined, { claude: failing }, ['claude']);
    const r2 = await runToEnd(
      lonely,
      pipeline(tempDir(), { participants: [{ id: 'p1', role: 'planner', agent: 'claude', permission: 'read' }, mockP('p2', 'implementer', 'edit'), mockP('p3', 'reviewer')] }),
    );
    expect(r2.summary.status).toBe('failed');
    expect(ofType(r2.events, 'turn.start').filter((t) => t.pid === 'p1').map((t) => t.agent)).toEqual(['claude']);
  });
});

describe.runIf(process.platform !== 'win32')('一键安装', () => {
  it('运行 npm install -g，推送输出，装好后检测并添加；没有权限时给出提示', async () => {
    const markers = tempDir('ac-markers-');
    const marker = join(markers, '_google_gemini_cli');
    const gemini = stubDriver('gemini', {
      detect: async () => (existsSync(marker) ? { id: 'gemini', installed: true, version: '9.9.9', loggedIn: false } : { id: 'gemini', installed: false, detail: '找不到 gemini' }),
    });
    const codex = stubDriver('codex', { detect: async () => ({ id: 'codex', installed: false }) });
    const svc = createService(undefined, { gemini, codex }, []);
    (svc as unknown as { npmPath: string }).npmPath = fakeNpm(markers);
    const lines: string[] = [];
    svc.on('push', (m: PushMessage) => {
      if (m.kind === 'agentInstall') lines.push(`${m.id}: ${m.line}`);
    });

    expect((await svc.scanNativeAgents()).find((c) => c.id === 'gemini')?.status.installed).toBe(false);
    const s = await svc.installAgent('gemini');
    expect(s.nativeAgents).toEqual(['gemini']);
    expect(existsSync(marker)).toBe(true);
    expect(lines[0]).toBe('gemini: $ npm install -g @google/gemini-cli --no-fund --no-audit');
    expect(lines).toContain('gemini: added 3 packages in 2s');
    expect(lines.at(-1)).toBe('gemini: 安装完成：9.9.9');
    // 装好后重新检测过了
    expect((await svc.getAgents()).find((a) => a.id === 'gemini')).toMatchObject({ installed: true, version: '9.9.9' });
    // 已经添加的再装一次也没关系（比如想升级），不会重复添加
    expect((await svc.installAgent('gemini')).nativeAgents).toEqual(['gemini']);

    const err = await svc.installAgent('codex').catch((e: Error) => e.message);
    expect(err).toContain('安装 Codex CLI 失败');
    expect(err).toContain('EACCES');
    expect(err).toContain('sudo npm install -g @openai/codex');
    expect((await svc.getSettings()).nativeAgents).toEqual(['gemini']);

    await expect(svc.installAgent('x-foo' as 'claude')).rejects.toThrow('只有 Claude Code');
    (svc as unknown as { npmPath: string }).npmPath = join(markers, 'no-such-npm');
    expect(await svc.installAgent('claude').catch((e: Error) => e.message)).toContain('运行 npm 失败');
  });
});

describe('本机已经装好的 ACP agent', () => {
  it('包名、命令名、程序名', () => {
    expect(packageName('@scope/name@1.2.3')).toBe('@scope/name');
    expect(packageName('cline@3.0.76')).toBe('cline');
    expect(packageName('fast-agent-acp==0.10.66')).toBe('fast-agent-acp');
    expect(packageName('minion-code>=0.1')).toBe('minion-code');
    expect(npmBinName('@augmentcode/auggie', 'bin/auggie.js')).toBe('auggie');
    expect(npmBinName('@qwen-code/qwen-code', { qwen: 'cli.js' })).toBe('qwen');
    expect(npmBinName('droid', { droid: 'a.js', 'droid-helper': 'b.js' })).toBe('droid');
    expect(npmBinName('@x/y', { a: '1', b: '2' })).toBeUndefined();
    expect(npmBinName('@x/y', undefined)).toBeUndefined();
    expect(programName('./bin/pool-linux-amd64')).toBe('pool');
    expect(programName('./goose.exe')).toBe('goose');
    expect(programName('./dist-package/cursor-agent')).toBe('cursor-agent');
    expect(programName('./sigit-linux-x86_64-musl')).toBe('sigit');
  });

  it.runIf(process.platform !== 'win32')('按 npm 全局包和同名程序找', () => {
    const bin = tempDir('ac-localbin-');
    const npmPrefix = tempDir('ac-npmprefix-');
    const npm = { prefix: npmPrefix, bin: join(npmPrefix, 'bin'), root: join(npmPrefix, 'lib', 'node_modules') };
    mkdirSync(npm.bin, { recursive: true });
    const pkgDir = (name: string) => {
      const d = join(npm.root, ...name.split('/'));
      mkdirSync(d, { recursive: true });
      return d;
    };
    writeFileSync(join(pkgDir('@qwen-code/qwen-code'), 'package.json'), JSON.stringify({ version: '0.9.0', bin: { qwen: 'cli.js' } }));
    script(bin, 'qwen', '#!/bin/sh\n');
    // 装了包、但命令不在 PATH 里：用 npm 全局目录里的完整路径
    writeFileSync(join(pkgDir('hidden-agent'), 'package.json'), JSON.stringify({ version: '1.0.0', bin: 'index.js' }));
    const hidden = script(npm.bin, 'hidden-agent', '#!/bin/sh\n');
    script(bin, 'fakegoose', '#!/bin/sh\n');
    script(bin, 'minion-code', '#!/bin/sh\n');
    const env = { PATH: bin };
    const entry = (id: string, extra: Partial<RegistryEntry>): RegistryEntry => ({ id, name: id, version: '1', description: '', authors: [], ...extra });

    expect(findLocalAcp(entry('qwen-code', { npx: { package: '@qwen-code/qwen-code@0.29.1', args: ['--acp'], env: {} } }), env, npm)).toMatchObject({
      foundBy: 'npm',
      command: 'qwen',
      commandLine: 'qwen --acp',
      version: '0.9.0',
      path: join(bin, 'qwen'),
    });
    expect(findLocalAcp(entry('hidden', { npx: { package: 'hidden-agent@2.0.0', args: ['acp'], env: {} } }), env, npm)).toMatchObject({
      foundBy: 'npm',
      command: hidden,
      commandLine: `${hidden} acp`,
    });
    // npm 没装这个包：不按包名去 PATH 里猜
    expect(findLocalAcp(entry('cline', { npx: { package: 'cline@3', args: ['--acp'], env: {} } }), env, npm)).toBeUndefined();
    expect(
      findLocalAcp(entry('goose', { binary: { 'linux-x86_64': { archive: 'https://x/goose.tgz', cmd: './fakegoose-linux-amd64', args: ['acp'], env: { A: '1' } } } }), env, npm, [
        'linux-x86_64',
      ]),
    ).toMatchObject({ foundBy: 'path', command: 'fakegoose', commandLine: 'fakegoose acp', env: { A: '1' } });
    expect(findLocalAcp(entry('minion', { uvx: { package: 'minion-code@0.1.44', args: ['acp'], env: {} } }), env, npm)).toMatchObject({
      foundBy: 'path',
      commandLine: 'minion-code acp',
    });
    // 和原生适配的三家是同一个工具的，不在这里列
    script(bin, 'gemini', '#!/bin/sh\n');
    writeFileSync(join(pkgDir('@google/gemini-cli'), 'package.json'), JSON.stringify({ version: '0.71.1', bin: { gemini: 'x.js' } }));
    expect(findLocalAcp(entry('gemini', { npx: { package: '@google/gemini-cli@0.71.1', args: ['--acp'], env: {} } }), env, npm)).toBeUndefined();
  });
});

describe.runIf(process.platform !== 'win32')('从目录添加本机装好的 agent', () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
    resetAgentEnvCache();
  });

  it('目录里标出本机已安装；用本机程序添加后能检测、能删除', async () => {
    const bin = tempDir('ac-localbin-');
    script(bin, 'ac-test-local-acp', `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`);
    process.env.PATH = `${bin}:${savedPath}`;
    resetAgentEnvCache();
    const regFile = join(tempDir('ac-regsrc-'), 'registry.json');
    writeFileSync(
      regFile,
      JSON.stringify({
        agents: [
          {
            id: 'local-one',
            name: 'Local One',
            version: '2.0.0',
            description: '本机装好的',
            distribution: { binary: { 'linux-x86_64': { archive: 'https://example.invalid/a.tgz', cmd: './ac-test-local-acp', args: [] }, 'darwin-aarch64': { archive: 'https://example.invalid/b.tgz', cmd: './ac-test-local-acp', args: [] } } },
          },
          { id: 'not-here', name: 'Not Here', version: '1.0.0', distribution: { npx: { package: 'definitely-not-installed-pkg@1.0.0', args: ['--acp'] } } },
        ],
      }),
    );
    const dataDir = tempDir('ac-data-');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ nativeAgents: [] }));
    const { AppService } = await import('../src/core/service');
    const svc = new AppService({ dataDir, flushMs: 5, registrySource: () => regFile });

    const view = await svc.getAcpRegistry();
    expect(view.agents.find((a) => a.id === 'local-one')?.local).toMatchObject({ foundBy: 'path', commandLine: 'ac-test-local-acp' });
    expect(view.agents.find((a) => a.id === 'not-here')?.local).toBeUndefined();

    const s = await svc.addAgent({ source: 'registry', registryId: 'local-one', useLocal: true });
    const def = s.customAgents[0];
    expect(def).toMatchObject({ name: 'Local One', kind: 'acp', command: 'ac-test-local-acp', args: [], registry: { id: 'local-one', via: 'local', version: '' } });
    expect((await svc.getAgents()).find((a) => a.id === def.id)).toMatchObject({ installed: true, loggedIn: true, title: 'Fake Agent' });
    expect((await svc.getAcpRegistry()).agents.find((a) => a.id === 'local-one')?.addedAs).toBe(def.id);
    await expect(svc.addAgent({ source: 'registry', registryId: 'not-here', useLocal: true })).rejects.toThrow('本机没有找到');
    await svc.removeAgent(def.id);
    expect((await svc.getSettings()).customAgents).toEqual([]);
  });
});
