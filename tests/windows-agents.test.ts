import { mkdirSync, renameSync, rmdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { which } from '../src/core/process';
import { desktopCodex, missingRuntime, scanWindowsAgents } from '../src/core/windows-agents';
import { createService, stubDriver, tempDir } from './helpers';

function launcher(dir: string, name: string, content = '') {
  const file = join(dir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

describe('Windows agent discovery', () => {
  it('finds desktop Codex after an update without redirecting unrelated explicit paths', () => {
    const local = tempDir();
    const root = join(local, 'OpenAI', 'Codex', 'bin');
    const old = launcher(root, 'aaaaaaaaaaaaaaaa/codex.exe');
    utimesSync(old, 1, 1);
    const latest = launcher(root, 'bbbbbbbbbbbbbbbb/codex.exe');
    launcher(root, 'unrelated/codex.exe');
    const env = { LOCALAPPDATA: local, PATH: '' };
    const stale = join(root, 'cccccccccccccccc', 'codex.exe');
    expect(desktopCodex(env, stale)).toEqual([latest, old]);
    expect(desktopCodex(env, join(local, 'manual', 'codex.exe'))).toEqual([]);
    expect(desktopCodex(env, 'claude')).toEqual([]);
    if (process.platform === 'win32') {
      expect(which('codex', env)).toBe(latest);
      expect(which(stale, env)).toBe(latest);
      expect(which(old, env)).toBe(old);
      const manual = launcher(local, 'my tools/codex.cmd');
      expect(which('codex', { ...env, Path: dirname(manual), PATH: undefined })).toBe(manual);
    }
  });

  it('deduplicates PATH hits, retains multiple versions and finds local npm scripts', async () => {
    const root = tempDir();
    const cmd = launcher(root, '软件 目录/node_modules/.bin/pi.cmd', 'SET "_prog=node"\r\n');
    const exe = launcher(root, 'bin/pi.exe');
    const custom = launcher(root, 'extra/bin/myagent.cmd');
    launcher(root, 'ignored/bin/myagent.ps1');
    const hits = await scanWindowsAgents({ Path: `"${dirname(cmd)}";${dirname(cmd)}` }, root, 'myagent');
    expect(hits.map((h) => h.path).sort()).toEqual([cmd, exe, custom].sort());
    expect(hits.find((h) => h.path === cmd)?.issue).toContain('Node.js');
    expect(hits.find((h) => h.path === exe)?.issue).toBeUndefined();
  });

  it('recognizes a runtime next to an npm shim or in PATH', () => {
    const dir = tempDir();
    const shim = launcher(dir, 'pi.cmd', 'IF EXIST "%dp0%\\node.exe" (\r\n) ELSE (\r\n SET "_prog=node"\r\n)');
    expect(missingRuntime(shim, {})).toContain('Node.js');
    const node = launcher(dir, 'runtime/node.exe');
    expect(missingRuntime(shim, { PATH: dirname(node) })).toBeUndefined();
    launcher(dir, 'node.exe');
    expect(missingRuntime(shim, {})).toBeUndefined();
    expect(missingRuntime(launcher(dir, 'claude.cmd', '"%dp0%\\..\\node_modules\\claude.exe" %*'), {})).toBeUndefined();
  });

  it('persists a selected launcher on first add and invalidates a previous failed detection', async () => {
    const dir = tempDir();
    const path = launcher(dir, 'codex.exe');
    const codex = stubDriver('codex', { detect: async (_, s) => ({ id: 'codex', installed: !!s.path, path: s.path }) });
    const svc = createService(dir, { codex }, []);
    expect((await svc.scanNativeAgents()).find((a) => a.id === 'codex')?.status.installed).toBe(false);
    await svc.addAgent({ source: 'native', id: 'codex', path });
    expect((await svc.getAgents()).find((a) => a.id === 'codex')?.path).toBe(path);
    expect((await createService(dir).getSettings()).agents.codex.path).toBe(path);
  });

  it('allows retry after a failed settings write', async () => {
    const dir = tempDir();
    const svc = createService(dir, {}, []);
    await svc.getSettings();
    const file = join(dir, 'settings.json');
    renameSync(file, join(dir, 'original.json'));
    mkdirSync(file);
    const input = { source: 'native', id: 'codex', path: join(dir, 'codex.exe') } as const;
    await expect(svc.addAgent(input)).rejects.toThrow();
    expect((await svc.getSettings()).nativeAgents).toEqual([]);
    rmdirSync(file);
    expect((await svc.addAgent(input)).nativeAgents).toEqual(['codex']);
  });
});
