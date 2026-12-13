import type { CageReadOnlySnapshot, CageReadOnlyCheck, CageQuotaInfo } from '../../shared/workbench';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const unknown = { state: 'unknown', checkedAt: null, expiresAt: null } as const;

function observation<S extends string>(o: Obj, states: readonly S[], now: number, ttl = 15000): CageReadOnlyCheck & { state: S | 'unknown' } {
  const { state, checkedAt, expiresAt } = o;
  if (!integer(checkedAt) || !integer(expiresAt) || !checkedAt || checkedAt > now || expiresAt <= checkedAt ||
      expiresAt - checkedAt > ttl || !states.includes(state as S)) return { ...unknown };
  return { state: expiresAt > now ? state as S : 'unknown', checkedAt, expiresAt };
}

/** Never infer liveness from merged timestamps, static settings or another observation. */
export function readDiagnostics(raw: unknown, now: number): CageReadOnlySnapshot | undefined {
  const data = obj(raw);
  if (data.schema !== 1 || !integer(now)) return;
  const account = observation(obj(data.account), ['logged-in', 'logged-out', 'unknown'], now);
  const seat = observation(obj(data.seat), ['busy', 'idle', 'unknown'], now);
  const auth = obj(data.authorization), mount = obj(data.mount), compute = obj(data.compute);
  const a = observation(auth, ['matched', 'mismatch', 'none', 'unknown'], now);
  const m = observation(mount, ['mounted', 'unmounted', 'unknown'], now, 75000);
  const c = observation(compute, ['ready', 'busy', 'disabled', 'unavailable', 'unknown'], now);
  const projects = auth.projectCount, running = compute.runningCount;
  const validAuth = a.state !== 'unknown' && (projects === null || integer(projects)) &&
    (a.state !== 'matched' || (integer(projects) && projects > 0)) && (a.state !== 'none' || projects === 0);
  const validCompute = c.state !== 'unknown' && (running === null || integer(running)) &&
    (c.state === 'busy' ? integer(running) && running > 0 : c.state === 'ready' ? running === 0 : !running);
  const mode = mount.mode;
  const validMode = mode === 'vps' || mode === 'vmware' || mode === 'unknown';
  return {
    schema: 1, account, seat,
    authorization: { ...a, state: validAuth ? a.state : 'unknown', projectCount: validAuth ? projects : null },
    mount: { ...m, state: validMode && !(mode === 'unknown' && m.state === 'mounted') ? m.state : 'unknown',
      mode: validMode && m.expiresAt && m.expiresAt > now ? mode : 'unknown' },
    compute: { ...c, state: validCompute ? c.state : 'unknown', runningCount: validCompute ? running : null },
  };
}

export function observedQuota(raw: unknown, now: number): CageQuotaInfo | undefined {
  const { supported, fetchedAt, fiveHourPercent, sevenDayPercent } = obj(raw);
  if (supported !== true || !integer(fetchedAt) || !fetchedAt || fetchedAt > now || now - fetchedAt >= 60000) return;
  const percent = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 100 ? n : undefined;
  return { supported, fetchedAt, fiveHourPercent: percent(fiveHourPercent), sevenDayPercent: percent(sevenDayPercent) };
}
