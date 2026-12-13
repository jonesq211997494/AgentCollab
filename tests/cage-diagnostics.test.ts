import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectCageStatus } from '../src/core/cage/status';
import { observedQuota, readDiagnostics } from '../src/core/cage/diagnostics';
import fixture from './fixtures/Cage.fixture.json';

const { now, cases } = fixture;
const empty = ['unknown','unknown','unknown','unknown','unknown','unknown',null,null];
const expected: Record<string, unknown[]> = {
  'fresh-display-only': ['logged-in','idle','matched','vps','mounted','ready',2,0],
  'busy-mismatch': ['logged-out','busy','mismatch','vps','unknown','busy',1,1],
  'expired-and-future': empty, 'legacy-no-proof': empty, unsupported: empty,
};
afterEach(() => vi.restoreAllMocks());
for (const sample of cases) it(`Cage 1.2 → 1.4: ${sample.name}`, async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const cageDir = await mkdtemp(join(tmpdir(), 'cage-synthetic-'));
  try {
    for (const [name, data] of Object.entries(sample.files)) await writeFile(join(cageDir, name), JSON.stringify(data));
    const status = await detectCageStatus({ cageDir, live: true, force: true });
    const d = status.readOnly;
    expect([d?.account.state ?? 'unknown', d?.seat.state ?? 'unknown', d?.authorization.state ?? 'unknown',
      d?.mount.mode ?? 'unknown', d?.mount.state ?? 'unknown', d?.compute.state ?? 'unknown',
      d?.authorization.projectCount ?? null, d?.compute.runningCount ?? null]).toEqual(expected[sample.name]);
    expect(status.enrolled).toBe(false);
    expect(status.connected).toBe(sample.name === 'fresh-display-only');
    if (expected[sample.name] === empty) {
      expect(status.loggedIn).toBeUndefined();
      expect(status.localExecReady).toBeUndefined();
    }
    if (sample.name === 'expired-and-future') {
      expect(d?.account.expiresAt).toBe(now);
      expect(d?.seat.checkedAt).toBeNull();
    }
  } finally { await rm(cageDir, {recursive:true, force:true}); }
});
it('expires each observation without refreshing it on read', () => {
  const raw = cases[0].files['collab-state.json'].readOnly;
  expect(readDiagnostics(raw, now + 13000)?.compute.state).toBe('unknown');
  expect(readDiagnostics(raw, now + 14000)?.account.state).toBe('unknown');
  expect(readDiagnostics(raw, now + 64999)?.mount.state).toBe('mounted');
  expect(readDiagnostics(raw, now + 65000)?.mount.mode).toBe('unknown');
});
it('rejects contradictions, excess TTL, identities and malformed fields', () => {
  const t = { checkedAt: now, expiresAt: now + 15000, holder:'private' };
  const d = readDiagnostics({schema:1, account:{...t,state:'logged-in',expiresAt:now+15001},
    seat:{...t,state:'reserved'}, mount:{...t,state:'mounted',mode:'other'},
    compute:{...t,state:'ready',runningCount:1},authorization:{...t,state:'matched',projectCount:0}},now)!;
  for (const k of ['account','seat','authorization','mount','compute'] as const) expect(d[k].state).toBe('unknown');
  expect(JSON.stringify(d)).not.toContain('private');
});
it('quota age is independent of login and includes neither reset strings nor identities', () => {
  const q = {supported:true, fetchedAt:now, fiveHourPercent:0, sevenDayPercent:120, email:'private',fiveHourResetsAt:'private'};
  expect(observedQuota(q, now - 1)).toBeUndefined();
  expect(observedQuota(q, now + 60000)).toBeUndefined();
  expect(observedQuota(q, now)?.fiveHourPercent).toBe(0);
  expect(observedQuota(q, now)?.sevenDayPercent).toBeUndefined();
  expect(JSON.stringify(observedQuota(q, now))).not.toContain('private');
});
