import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { mainRendererUrl, recoveryHandler } from '../src/main/recovery';
import { MAX_GROUP_MEMBERS } from '../src/shared/groups';
import { API_METHODS, type CollabBridge } from '../src/shared/types';

const file = resolve('app #1', 'renderer', 'index.html');
const fileUrl = pathToFileURL(file).href;
const devUrl = 'http://localhost:5173/app/';
const id = 'Group_1-a';
const revision = '12345678-1234-4abc-8def-123456789abc';
const inspect = { action: 'inspect' } as const;
const discard = { action: 'discard', revision, confirmed: true } as const;
const resume = { action: 'resume', revision, confirmed: true, skipUncertain: ['member_1', 'M-2'] };

function desktop(url = fileUrl) {
  const frame = { url, detached: false };
  const sender = { mainFrame: frame, getURL: () => url, isDestroyed: () => false };
  const win = { webContents: sender, isDestroyed: () => false };
  const event: { sender: typeof sender; senderFrame: typeof frame | null } = { sender, senderFrame: frame };
  const getWindow = vi.fn((): BrowserWindow | null => win as unknown as BrowserWindow);
  const recover = vi.fn<NonNullable<CollabBridge['recovery']>>().mockResolvedValue(null);
  const handle = recoveryHandler(getWindow, url, recover);
  const invoke = (...args: unknown[]) => handle(event as unknown as IpcMainInvokeEvent, ...args);
  return { frame, sender, win, event, getWindow, recover, invoke };
}

describe('mainRendererUrl', () => {
  it('always uses the encoded file URL when packaged or without a dev server', () => {
    expect(mainRendererUrl(file, true, devUrl)).toBe(fileUrl);
    expect(mainRendererUrl(file, false)).toBe(fileUrl);
  });

  it.each([
    ['http://localhost:5173', 'http://localhost:5173/'],
    ['https://127.0.0.1:443/app/', 'https://127.0.0.1/app/'],
    ['http://[::1]:5173/index.html', 'http://[::1]:5173/index.html'],
  ])('allows a loopback dev entry and preserves its path: %s', (input, expected) => {
    expect(mainRendererUrl(file, false, input)).toBe(expected);
  });

  it.each([
    'not a URL', 'file:///other.html', 'ftp://localhost/', 'https://localhost.example.org/',
    'http://192.0.2.1/', 'http://user@localhost/', 'http://:pass@localhost/', `${devUrl}?x=1`, `${devUrl}#route`,
  ])('falls back to the file for an invalid dev entry: %s', (input) => {
    expect(mainRendererUrl(file, false, input)).toBe(fileUrl);
  });
});

describe('desktop recovery IPC trust boundary', () => {
  it('keeps recovery out of the shared API dispatch list', () => {
    expect(API_METHODS).not.toContain('recovery');
  });

  it.each([fileUrl, devUrl])('accepts hash navigation on the trusted entry: %s', async (url) => {
    const { frame, sender, invoke, recover } = desktop(url);
    frame.url = `${url}#/groups`;
    sender.getURL = () => `${url}#/groups`;
    const view = { revision, taskId: 't1', step: 1, assignments: [] };
    recover.mockResolvedValue(view);
    await expect(invoke(id, inspect)).resolves.toEqual(view);
    expect(recover).toHaveBeenCalledExactlyOnceWith(id, inspect);
  });

  const untrusted: [string, (mock: ReturnType<typeof desktop>) => void][] = [
    ['no current window', ({ getWindow }) => { getWindow.mockReturnValue(null); }],
    ['destroyed window', ({ win }) => { win.isDestroyed = () => true; }],
    ['destroyed sender', ({ sender }) => { sender.isDestroyed = () => true; }],
    ['another window at the same URL', ({ event }) => { event.sender = { ...event.sender }; }],
    ['missing frame', ({ event }) => { event.senderFrame = null; }],
    ['same-URL subframe', ({ event, frame }) => { event.senderFrame = { ...frame }; }],
    ['detached main frame', ({ frame }) => { frame.detached = true; }],
    ['frame alone navigated', ({ frame }) => { frame.url += '?other'; }],
    ['sender alone navigated', ({ sender }) => { sender.getURL = () => `${fileUrl}.other`; }],
  ];
  it.each(untrusted)('rejects %s before invoking the service', async (_, change) => {
    const mock = desktop();
    change(mock);
    await expect(mock.invoke(id, discard)).rejects.toThrow(/桌面主窗口/);
    expect(mock.recover).not.toHaveBeenCalled();
  });

  it.each([
    [fileUrl, devUrl], [devUrl, fileUrl], [devUrl, 'http://localhost:5174/app/'],
    [devUrl, `${devUrl}other`], [devUrl, `${devUrl}?other`],
  ])('pins %s even if both URLs change to %s', async (entry, navigated) => {
    const { frame, sender, invoke, recover } = desktop(entry);
    frame.url = navigated;
    sender.getURL = () => navigated;
    await expect(invoke(id, inspect)).rejects.toThrow(/桌面主窗口/);
    expect(recover).not.toHaveBeenCalled();
  });
});

describe('recovery IPC arguments', () => {
  it('forwards confirmed commands, including empty and maximum-size skip lists', async () => {
    const { invoke, recover } = desktop();
    const group = 'g'.repeat(100);
    const members = Array.from({ length: MAX_GROUP_MEMBERS }, (_, i) => String(i).padStart(40, 'm'));
    for (const command of [discard, resume, { ...resume, skipUncertain: [] }, { ...resume, skipUncertain: members }]) {
      await expect(invoke(group, command)).resolves.toBeNull();
      expect(recover).toHaveBeenCalledExactlyOnceWith(group, command);
      recover.mockClear();
    }
  });

  it('requires exactly two arguments and a valid group ID', async () => {
    const { invoke, recover } = desktop();
    for (const args of [[], [id], [id, inspect, undefined], [42, inspect], ['', inspect], ['../g', inspect], ['g'.repeat(101), inspect]]) {
      await expect(invoke(...args), JSON.stringify(args)).rejects.toThrow(/请求或项目组编号/);
    }
    expect(recover).not.toHaveBeenCalled();
  });

  it('requires a plain command with exactly the fields for its action', async () => {
    const { invoke, recover } = desktop();
    for (const command of [
      null, 'inspect', [], Object.assign(Object.create(null), inspect), {}, { action: 'unknown' },
      { ...inspect, revision }, { ...discard, skipUncertain: [] }, { ...resume, extra: true },
      { action: 'resume', revision, confirmed: true },
    ]) {
      await expect(invoke(id, command), JSON.stringify(command)).rejects.toThrow(/断点操作/);
    }
    expect(recover).not.toHaveBeenCalled();
  });

  it.each([discard, resume])('requires explicit confirmation and a UUID v4 revision for $action', async (command) => {
    const { invoke, recover } = desktop();
    for (const invalid of [
      { confirmed: false }, { confirmed: 'true' }, { confirmed: 1 }, { confirmed: undefined },
      { revision: undefined }, { revision: 1 }, { revision: 'stale' },
      { revision: revision.replace('-4abc', '-3abc') }, { revision: revision.replace('-8def', '-7def') },
    ]) {
      await expect(invoke(id, { ...command, ...invalid }), JSON.stringify(invalid)).rejects.toThrow(/断点操作/);
    }
    expect(recover).not.toHaveBeenCalled();
  });

  it('rejects malformed, duplicate, sparse or oversized skip lists', async () => {
    const { invoke, recover } = desktop();
    for (const skipUncertain of [
      null, 'm1', [1], [''], ['../m1'], ['m'.repeat(41)], ['m1', 'm1'], new Array(1),
      Object.assign(['m1'], { extra: true }), Array.from({ length: MAX_GROUP_MEMBERS + 1 }, (_, i) => `m${i}`),
    ]) {
      await expect(invoke(id, { ...resume, skipUncertain }), JSON.stringify(skipUncertain)).rejects.toThrow(/断点操作/);
    }
    expect(recover).not.toHaveBeenCalled();
  });
});
