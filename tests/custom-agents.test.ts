// 自己添加的 agent：命令行模板、ACP 目录（解析、挑安装方式、下载安装）、以及在 AppService 里的完整流程。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { newCustomId, normalizeCustomAgent } from '../src/core/agents/custom';
import { buildTemplateArgs, createTemplateDriver, extractReply, stripAnsi } from '../src/core/agents/custom-cli';
import { AcpRegistry, installBinary, isInside, parseRegistry, planInstall, platformKeys, registryView, removeInstall } from '../src/core/agents/registry';
import type { AgentRunOptions } from '../src/core/agents/types';
import { AppService } from '../src/core/service';
import type { AgentEvent, CustomAgentDef, CustomAgentInput } from '../src/shared/types';
import { createService, mockP, ofType, runToEnd, stubDriver, tempDir } from './helpers';

const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.mjs');
const NODE = process.execPath;
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** node -e 脚本当作命令行 agent；「--」之后的参数才会交给脚本，不被 node 自己当成选项 */
function cliDef(script: string, extra: Partial<CustomAgentDef> = {}): CustomAgentDef {
  return { id: 'x-cli', name: 'Echo', kind: 'cli', command: NODE, args: ['-e', script, '--'], ...extra };
}

function runOpts(events: AgentEvent[], o: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    prompt: 'hello world',
    cwd: tempDir(),
    permission: 'edit',
    signal: new AbortController().signal,
    timeoutMs: 20_000,
    onEvent: (e) => events.push(e),
    settings: {},
    env: process.env,
    ...o,
  };
}

describe('命令行模板', () => {
  it('拼参数：模板 → 权限 → 模型 → 额外参数 → 提示词', () => {
    const def = cliDef('', { args: ['run'], permArgs: { read: ['--ro'], full: ['--yolo'] }, modelArgs: ['--model', '{model}'] });
    expect(buildTemplateArgs(def, { prompt: 'p', permission: 'read', model: 'm1' }, ['-v'])).toEqual({ args: ['run', '--ro', '--model', 'm1', '-v'], stdin: 'p' });
    expect(buildTemplateArgs({ ...def, promptVia: 'arg' }, { prompt: 'p q', permission: 'full' })).toEqual({ args: ['run', '--yolo', 'p q'], stdin: undefined });
    const placeholder = cliDef('', { args: ['-p', '{prompt}', '--json'], promptVia: 'arg' });
    expect(buildTemplateArgs(placeholder, { prompt: 'hi', permission: 'edit' }).args).toEqual(['-p', 'hi', '--json']);
    // 走标准输入时 {prompt} 不展开
    expect(buildTemplateArgs({ ...placeholder, promptVia: 'stdin' }, { prompt: 'hi', permission: 'edit' }).args).toEqual(['-p', '', '--json']);
  });

  it('从 JSON 输出里取回复', () => {
    expect(extractReply('{"result":"ok"}', 'result')).toEqual({ text: 'ok', parsed: true });
    expect(extractReply('{"a":{"b":[{"c":"deep"}]}}', 'a.b.0.c')).toEqual({ text: 'deep', parsed: true });
    expect(extractReply('{"type":"start"}\n{"type":"end","text":"last"}\n', 'text')).toEqual({ text: 'last', parsed: true });
    expect(extractReply('not json', 'x')).toEqual({ text: 'not json', parsed: false });
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
  });

  it('提示词走标准输入，输出边跑边显示', async () => {
    const events: AgentEvent[] = [];
    const def = cliDef("let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('line1');console.log('ECHO:'+d.trim())})");
    const r = await createTemplateDriver(def).run(runOpts(events));
    expect(r).toMatchObject({ ok: true, text: 'line1\nECHO:hello world' });
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)).toEqual(['line1\n', 'ECHO:hello world\n']);
    // 「可改文件」没有配置参数：提醒一下
    expect(events.some((e) => e.type === 'log' && e.text.includes('没有配置「可改文件」'))).toBe(true);
  });

  it('提示词作为参数、JSON 输出、失败退出码、没有输出', async () => {
    const events: AgentEvent[] = [];
    const arg = await createTemplateDriver(cliDef("console.log('ARG:'+process.argv.slice(1).join('|'))", { promptVia: 'arg', permArgs: { edit: ['--edit'] } })).run(runOpts(events));
    expect(arg.text).toBe('ARG:--edit|hello world');
    const json = await createTemplateDriver(
      cliDef("console.log(JSON.stringify({result:{text:'J:'+require('fs').readFileSync(0,'utf8').trim()}}))", { output: 'json', resultPath: 'result.text' }),
    ).run(runOpts(events));
    expect(json).toMatchObject({ ok: true, text: 'J:hello world' });
    const fail = await createTemplateDriver(cliDef("console.error('boom');process.exit(2)")).run(runOpts(events));
    expect(fail.ok).toBe(false);
    expect(fail.error).toContain('退出码 2');
    expect(fail.error).toContain('boom');
    const empty = await createTemplateDriver(cliDef('')).run(runOpts(events));
    expect(empty.error).toContain('没有输出任何内容');
  });

  it('检测只看命令在不在，不运行它', async () => {
    const marker = join(tempDir(), 'ran');
    const def = cliDef(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
    expect(await createTemplateDriver(def).detect(process.env, {})).toMatchObject({ installed: true, loggedIn: null });
    expect(existsSync(marker)).toBe(false);
    expect(await createTemplateDriver({ ...def, command: 'no-such-cmd-xyz' }).detect(process.env, {})).toMatchObject({ installed: false });
  });
});

describe('自定义 agent 的定义', () => {
  it('校验并整理', () => {
    expect(() => normalizeCustomAgent({ kind: 'acp', command: 'x' })).toThrow('请填写名称');
    expect(() => normalizeCustomAgent({ name: 'A', command: 'x' })).toThrow('接入方式');
    expect(() => normalizeCustomAgent({ name: 'A', kind: 'acp', command: ' ' })).toThrow('启动命令');
    expect(() => normalizeCustomAgent({ name: 'A', kind: 'acp', command: 'x', env: { 'BAD-KEY': '1' } })).toThrow('环境变量名');
    expect(() => normalizeCustomAgent({ name: 'A', kind: 'acp', command: 'x', website: 'javascript:alert(1)' })).toThrow('http');
    const acp = normalizeCustomAgent({ name: ' A ', kind: 'acp', command: 'x', args: ['--acp'], promptVia: 'arg', icon: 'https://evil/x.svg' });
    expect(acp).toEqual({ name: 'A', kind: 'acp', command: 'x', args: ['--acp'] });
    const cli = normalizeCustomAgent({ name: 'B', kind: 'cli', command: 'y', permArgs: { read: ['--ro'], edit: [] }, output: 'json', resultPath: 'r' });
    expect(cli).toMatchObject({ promptVia: 'stdin', output: 'json', resultPath: 'r', permArgs: { read: ['--ro'] } });
    expect(cli.permArgs?.edit).toBeUndefined();
  });

  it('生成编号', () => {
    expect(newCustomId('Qwen Code', [])).toBe('x-qwen-code');
    expect(newCustomId('Qwen Code', ['x-qwen-code'])).toBe('x-qwen-code-2');
    expect(newCustomId('通义', [])).toBe('x-agent');
    expect(newCustomId('x-auggie', [])).toBe('x-auggie');
  });
});

// ---------------- ACP 目录 ----------------

function makeTarball(): { archive: string; sha: string } {
  const src = tempDir('ac-pkg-');
  mkdirSync(join(src, 'bin'));
  const script = join(src, 'bin', 'fake-agent');
  writeFileSync(script, `#!/bin/sh\nexec ${JSON.stringify(NODE)} ${JSON.stringify(FIXTURE)} "$@"\n`);
  chmodSync(script, 0o644); // 故意不给执行权限，安装时应该补上
  const archive = join(tempDir('ac-dl-'), 'fake-agent-linux.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', src, 'bin']);
  return { archive, sha: sha256(archive) };
}

function registryJson(archiveUrl: string, sha: string) {
  return {
    version: '1.0.0',
    agents: [
      {
        id: 'fake-bin',
        name: 'Fake Bin',
        version: '1.2.3',
        description: 'A test agent',
        authors: ['Tester'],
        license: 'MIT',
        repository: 'https://example.com/fake',
        distribution: { binary: Object.fromEntries(platformKeys().map((p) => [p, { archive: archiveUrl, cmd: './bin/fake-agent', sha256: sha }])) },
      },
      { id: 'pkg', name: 'Pkg', version: '1.0.0', description: '', authors: [], distribution: { npx: { package: '@x/pkg@1.0.0', args: ['--acp'], env: { A: '1' } }, uvx: { package: 'pkg==1.0.0' } } },
      { id: 'evil', name: 'Evil', version: '1', description: '', authors: [], distribution: { npx: { package: '--registry=http://evil' }, binary: { 'linux-x86_64': { archive: 'https://x/a.tgz', cmd: '../../etc/passwd' } } } },
      { id: 'http-only', name: 'Http', version: '1', description: '', authors: [], distribution: { binary: { 'linux-x86_64': { archive: 'http://x/a.tgz', cmd: 'a' } } } },
      { id: 'bad id!', name: 'Bad', distribution: {} },
    ],
  };
}

describe('ACP 目录', () => {
  it('解析时丢掉不安全的条目', () => {
    const list = parseRegistry(registryJson('https://example.com/a.tgz', 'a'.repeat(64)));
    expect(list.map((a) => a.id)).toEqual(['fake-bin', 'pkg', 'evil', 'http-only']);
    const evil = list.find((a) => a.id === 'evil')!;
    expect(evil.npx).toBeUndefined();
    expect(evil.binary).toBeUndefined();
    expect(list.find((a) => a.id === 'http-only')!.binary).toBeUndefined();
    expect(list.find((a) => a.id === 'fake-bin')!.website).toBe('https://example.com/fake');
    // 网上的目录不能指向本地文件
    expect(parseRegistry(registryJson('file:///tmp/a.tgz', 'a'.repeat(64)))[0].binary).toBeUndefined();
    expect(parseRegistry(registryJson('file:///tmp/a.tgz', 'a'.repeat(64)), '/local/registry.json')[0].binary).toBeDefined();
  });

  it('挑安装方式：npx > uvx > 下载程序', () => {
    const bin = tempDir('ac-path-');
    const list = parseRegistry(registryJson('https://example.com/a.tgz', 'a'.repeat(64)));
    const pkg = list.find((a) => a.id === 'pkg')!;
    expect(planInstall(pkg, { PATH: bin })).toEqual({ unavailable: '需要先安装 Node.js（npx） 或 uv（uvx）' });
    writeFileSync(join(bin, 'uvx'), '');
    expect(planInstall(pkg, { PATH: bin })).toMatchObject({ via: 'uvx', command: 'uvx', args: ['pkg==1.0.0'] });
    writeFileSync(join(bin, 'npx'), '');
    expect(planInstall(pkg, { PATH: bin })).toMatchObject({ via: 'npx', args: ['-y', '@x/pkg@1.0.0', '--acp'], env: { A: '1' }, hint: 'npx -y @x/pkg@1.0.0 --acp' });
    const fakeBin = list.find((a) => a.id === 'fake-bin')!;
    expect(planInstall(fakeBin, { PATH: bin }, platformKeys())).toMatchObject({ via: 'binary', platform: platformKeys()[0] });
    expect(planInstall(fakeBin, { PATH: bin }, ['plan9-mips'])).toMatchObject({ unavailable: expect.stringContaining('没有适合这台电脑') });
    expect(platformKeys('darwin', 'arm64')).toEqual(['darwin-aarch64']);
    expect(platformKeys('win32', 'x64')).toEqual(['windows-x86_64']);
    expect(platformKeys('linux', 'x64')[0]).toMatch(/^linux-x86_64/);
    const view = registryView({ source: 's', fetchedAt: 1, agents: list }, { PATH: bin }, [
      { id: 'x-pkg', name: 'Pkg', kind: 'acp', command: 'npx', args: [], registry: { id: 'pkg', version: '1.0.0', via: 'npx' } },
    ]);
    expect(view.agents.find((a) => a.id === 'pkg')).toMatchObject({ addedAs: 'x-pkg', via: 'npx' });
  });

  it('拉取目录：图标转成 data URL，失败时用上次的副本', async () => {
    const dataDir = tempDir('ac-reg-');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const json = { agents: [{ id: 'a', name: 'A', version: '1', description: 'd', authors: [], icon: 'https://cdn.example/a.svg', distribution: { npx: { package: 'a@1' } } }] };
    let fail = false;
    const fetchFn = async (url: string) => {
      if (fail) throw new Error('offline');
      if (url.endsWith('.svg')) return new Response(svg, { headers: { 'content-type': 'image/svg+xml' } });
      return new Response(JSON.stringify(json));
    };
    const reg = new AcpRegistry(dataDir, fetchFn, () => 'https://cdn.example/registry.json');
    const first = await reg.get();
    expect(first.error).toBeUndefined();
    expect(first.data?.agents[0].icon).toBe(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
    expect(existsSync(join(dataDir, 'acp-registry.json'))).toBe(true);
    fail = true;
    const again = await new AcpRegistry(dataDir, fetchFn, () => 'https://cdn.example/registry.json').get(true);
    expect(again.stale).toBe(true);
    expect(again.error).toContain('offline');
    expect(again.data?.agents[0].id).toBe('a');
  });

  it.runIf(process.platform !== 'win32')('下载、校验、解压；校验不通过时不留文件；删除时只删自己的目录', async () => {
    const dataDir = tempDir('ac-inst-');
    const { archive, sha } = makeTarball();
    const entry = parseRegistry(registryJson(pathToFileURL(archive).href, sha), '/local/registry.json')[0];
    const dist = entry.binary![platformKeys()[0]];
    const r = await installBinary(dataDir, entry, dist, process.env, fetch);
    expect(r.command).toBe(join(dataDir, 'agents', 'fake-bin', '1.2.3', 'bin', 'fake-agent'));
    expect(statSync(r.command).mode & 0o111).toBeTruthy();
    expect(r.verified).toBe(true);

    await expect(installBinary(dataDir, { ...entry, version: '9' }, { ...dist, sha256: 'b'.repeat(64) }, process.env, fetch)).rejects.toThrow('校验不通过');
    expect(existsSync(join(dataDir, 'agents', 'fake-bin', '9'))).toBe(false);

    // zip 和不打包的单个文件
    const zipDir = tempDir('ac-zip-');
    const zip = join(zipDir, 'agent.zip');
    execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("pkg/run.sh","echo hi"); z.close()', zip]);
    const z = await installBinary(dataDir, { ...entry, id: 'zipped' }, { archive: pathToFileURL(zip).href, cmd: 'pkg/run.sh', args: [], env: {} }, process.env, fetch);
    expect(readFileSync(z.command, 'utf8')).toBe('echo hi');
    const raw = join(zipDir, 'tool');
    writeFileSync(raw, 'binary');
    const rr = await installBinary(dataDir, { ...entry, id: 'raw' }, { archive: pathToFileURL(raw).href, cmd: 'tool', args: [], env: {} }, process.env, fetch);
    expect(readFileSync(rr.command, 'utf8')).toBe('binary');

    await removeInstall(dataDir, r.installDir);
    expect(existsSync(r.installDir)).toBe(false);
    expect(existsSync(join(dataDir, 'agents', 'fake-bin'))).toBe(false);
    const outside = tempDir('ac-outside-');
    await removeInstall(dataDir, outside);
    expect(existsSync(outside)).toBe(true);
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/bc')).toBe(false);
    expect(isInside('/a/b', '/a/b')).toBe(false);
  });
});

// ---------------- 在 AppService 里 ----------------

const fakeInput = (env: Record<string, string> = {}): CustomAgentInput => ({ name: 'Fake Agent', kind: 'acp', command: NODE, args: [FIXTURE], env });

describe('AppService 里的自定义 agent', () => {
  it('添加、检测、修改、删除', async () => {
    const svc = createService();
    let s = await svc.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_STATE: tempDir() }) });
    expect(s.customAgents).toHaveLength(1);
    const id = s.customAgents[0].id;
    expect(id).toBe('x-fake-agent');
    expect(s.agents[id]).toEqual({});
    const pushes: string[] = [];
    svc.on('push', (m) => m.kind === 'agentStatus' && pushes.push(m.status.id));
    const statuses = await svc.getAgents();
    expect(statuses.find((a) => a.id === id)).toMatchObject({ installed: true, loggedIn: true, version: '9.9.9' });
    expect(pushes).toContain(id);

    s = await svc.updateAgent(id, { ...fakeInput({ FAKE_ACP_AUTH: 'required', FAKE_ACP_STATE: tempDir() }), name: 'Renamed' });
    expect(s.customAgents[0]).toMatchObject({ id, name: 'Renamed' });
    expect((await svc.getAgents()).find((a) => a.id === id)).toMatchObject({ loggedIn: false });

    // 设置里改不了自定义 agent，也不能给不存在的 agent 写设置
    s = await svc.saveSettings({ customAgents: [], agents: { 'x-ghost': { model: 'm' } } } as never);
    expect(s.customAgents).toHaveLength(1);
    expect(s.agents['x-ghost']).toBeUndefined();

    s = await svc.removeAgent(id);
    expect(s.customAgents).toHaveLength(0);
    expect(s.agents[id]).toBeUndefined();
    expect((await svc.getAgents()).some((a) => a.id === id)).toBe(false);
    await expect(svc.removeAgent(id)).rejects.toThrow('找不到');
    await expect(svc.addAgent({ source: 'manual', def: { ...fakeInput(), name: '' } })).rejects.toThrow('请填写名称');
  });

  it('自定义 ACP agent 参与协作，记录里带上名称', async () => {
    const svc = createService();
    const s = await svc.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_STATE: tempDir() }) });
    const id = s.customAgents[0].id;
    const { summary, events } = await runToEnd(svc, {
      task: '要不要用 TypeScript？',
      mode: 'debate',
      cwd: tempDir(),
      participants: [{ id: 'pro', role: 'pro', agent: id, permission: 'read' }, mockP('con', 'con'), mockP('judge', 'judge')],
      options: { rounds: 1 },
    });
    expect(summary.status).toBe('done');
    expect(summary.participants.find((p) => p.id === 'pro')?.agentName).toBe('Fake Agent');
    const starts = ofType(events, 'turn.start').filter((t) => t.agent === id);
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.every((t) => t.agentName === 'Fake Agent')).toBe(true);
    const ends = ofType(events, 'turn.end').filter((t) => starts.some((st) => st.turnId === t.turnId));
    expect(ends.every((t) => t.ok)).toBe(true);
    expect(ends[0].text).toContain('收到第 1 条');
    // 第二次发言续接了会话
    if (ends.length > 1) expect(ends[1].text).toContain('收到第 2 条');
  });

  it('失败时互相接手：自定义 agent 失败由内置的接手，内置的都不能用时由自定义的接手', async () => {
    const svc = createService();
    const broken = (await svc.addAgent({ source: 'manual', def: { ...fakeInput({ FAKE_ACP_AUTH: 'required' }), name: 'Needs Login' } })).customAgents[0].id;
    const r1 = await runToEnd(svc, {
      task: 't',
      mode: 'debate',
      cwd: tempDir(),
      participants: [{ id: 'pro', role: 'pro', agent: broken, permission: 'read' }, mockP('con', 'con'), mockP('judge', 'judge')],
      options: { rounds: 1 },
    });
    expect(r1.summary.status).toBe('done');
    expect(ofType(r1.events, 'note').some((n) => n.text.includes('似乎还没有登录') && n.text.includes('「登录与 API」'))).toBe(true);
    expect(ofType(r1.events, 'note').some((n) => n.text.includes('改由 Claude Code 接手'))).toBe(true);

    const off = (id: string) => stubDriver(id, { detect: async () => ({ id, installed: false }) });
    const failing = stubDriver('codex', { run: async () => ({ ok: false, text: '', error: 'quota exceeded' }) });
    const svc2 = createService(undefined, { codex: failing, claude: off('claude'), gemini: off('gemini') });
    const good = (await svc2.addAgent({ source: 'manual', def: fakeInput({ FAKE_ACP_STATE: tempDir() }) })).customAgents[0].id;
    const r2 = await runToEnd(svc2, {
      task: 't',
      mode: 'debate',
      cwd: tempDir(),
      participants: [{ id: 'pro', role: 'pro', agent: 'codex', permission: 'read' }, mockP('con', 'con'), mockP('judge', 'judge')],
      options: { rounds: 1 },
    });
    expect(r2.summary.status).toBe('done');
    expect(ofType(r2.events, 'note').some((n) => n.text.includes('改由 Fake Agent 接手'))).toBe(true);
    expect(ofType(r2.events, 'turn.start').some((t) => t.agent === good && t.replacing === 'codex')).toBe(true);
  });

  it('删除后旧配置里的 agent 不能再用来启动', async () => {
    const svc = createService();
    const id = (await svc.addAgent({ source: 'manual', def: fakeInput() })).customAgents[0].id;
    await svc.removeAgent(id);
    await expect(
      svc.startRun({ task: 't', mode: 'debate', cwd: tempDir(), participants: [{ id: 'pro', role: 'pro', agent: id, permission: 'read' }, mockP('con', 'con'), mockP('judge', 'judge')], options: {} }),
    ).rejects.toThrow('可能已经被删除');
  });

  it.runIf(process.platform !== 'win32')('从目录添加：下载安装、检测、标记已添加、删除时清理文件', async () => {
    const dataDir = tempDir('ac-data-');
    const { archive, sha } = makeTarball();
    const regFile = join(tempDir('ac-regsrc-'), 'registry.json');
    writeFileSync(regFile, JSON.stringify(registryJson(pathToFileURL(archive).href, sha)));
    const svc = new AppService({
      dataDir,
      flushMs: 5,
      registrySource: () => regFile,
      drivers: { claude: stubDriver('claude'), codex: stubDriver('codex'), gemini: stubDriver('gemini') },
    });
    const view = await svc.getAcpRegistry();
    expect(view.error).toBeUndefined();
    expect(view.agents.find((a) => a.id === 'fake-bin')).toMatchObject({ via: 'binary', builtin: undefined });
    expect(view.agents.find((a) => a.id === 'evil')?.unavailable).toBeTruthy();

    const s = await svc.addAgent({ source: 'registry', registryId: 'fake-bin' });
    const def = s.customAgents[0];
    expect(def).toMatchObject({ id: 'x-fake-bin', name: 'Fake Bin', kind: 'acp', registry: { id: 'fake-bin', version: '1.2.3', via: 'binary' } });
    expect(isInside(join(dataDir, 'agents'), def.command)).toBe(true);
    await expect(svc.addAgent({ source: 'registry', registryId: 'fake-bin' })).rejects.toThrow('已经添加过了');
    expect((await svc.getAcpRegistry()).agents.find((a) => a.id === 'fake-bin')?.addedAs).toBe('x-fake-bin');
    expect((await svc.getAgents()).find((a) => a.id === def.id)).toMatchObject({ installed: true, loggedIn: true, title: 'Fake Agent' });

    await svc.removeAgent(def.id);
    expect(existsSync(def.registry!.installDir!)).toBe(false);
    await expect(svc.addAgent({ source: 'registry', registryId: 'nope' })).rejects.toThrow('目录里没有');
  });
});
