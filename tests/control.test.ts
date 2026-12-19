import { beforeEach, describe, expect, it } from 'vitest';
import { ChargeController, type HoldIo, type Persisted, type ScheduleItem } from '../collector/control.ts';

/** A pretend inverter: a holding-register map plus a log of writes. */
class FakeInverter implements HoldIo {
  regs = new Map<number, number>();
  writes: [number, number][] = [];
  failWrite: number | null = null;
  async readHold(register: number, count: number) {
    this.syncClock();
    if (register === 120 && this.regs.get(120) === undefined) throw new Error('unsupported');
    return Array.from({ length: count }, (_, i) => this.regs.get(register + i) ?? 0);
  }
  async writeSingle(register: number, value: number) {
    if (register === this.failWrite) throw new Error(`timeout writing hold ${register}`);
    this.writes.push([register, value]);
    this.regs.set(register, value);
  }
  /** The inverter clock runs with the test's `now`, offset by however far it's set wrong. */
  skewMs = 0;
  setClock(y: number, mo: number, d: number, h: number, mi: number) {
    this.skewMs = Date.UTC(y, mo - 1, d, h - 1, mi) - now; // test dates are in June: BST = UTC+1
  }
  private syncClock() {
    const f = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    });
    const p: Record<string, number> = Object.fromEntries(f.formatToParts(now + this.skewMs).map((x) => [x.type, Number(x.value)]));
    this.regs.set(12, (p.year! - 2000) | (p.month! << 8));
    this.regs.set(13, p.day! | (p.hour! << 8));
    this.regs.set(14, p.minute! | (p.second! << 8));
  }
}

const t = (h: number, m: number) => h | (m << 8);
// 2026-06-10 14:30 BST = 13:30 UTC
const NOW = Date.UTC(2026, 5, 10, 13, 30);
const FUNC_BITS = 0b1000_0010_0101_0001; // assorted unrelated bits set, AC charge (bit 7) off

let inv: FakeInverter;
let saved: Persisted | null;
let now: number;
const store = { load: () => saved, save: (p: Persisted) => void (saved = structuredClone(p)) };
const manual = () => saved?.owned.find((o) => o.key === 'manual') ?? null;
const make = () => new ChargeController(inv, store, { now: () => now });

beforeEach(() => {
  now = NOW;
  inv = new FakeInverter();
  inv.setClock(2026, 6, 10, 14, 30);
  inv.regs.set(21, FUNC_BITS);
  inv.regs.set(66, 100);
  inv.regs.set(67, 80);
  inv.regs.set(68, t(0, 30)); // the owner's own overnight window 00:30–04:30 in slot 1
  inv.regs.set(69, t(4, 30));
  saved = null;
  now = NOW;
});

describe('reading settings', () => {
  it('decodes clock, AC charge bit, limits and windows', async () => {
    const s = await make().refresh();
    expect(s).toMatchObject({
      inverterTime: '2026-06-10 14:30:00',
      clockSkewSeconds: 0,
      acChargeEnabled: false,
      socLimit: 80,
      powerPercent: 100,
      windows: [
        { start: '00:30', end: '04:30' },
        { start: '00:00', end: '00:00' },
        { start: '00:00', end: '00:00' },
      ],
      chargeType: null,
    });
  });

  it('reports clock skew', async () => {
    inv.setClock(2026, 6, 10, 14, 33);
    expect((await make().refresh()).clockSkewSeconds).toBe(180);
  });
});

describe('start', () => {
  it('uses a free window, sets the target and turns on only bit 7', async () => {
    const c = make();
    const msg = await c.start({ minutes: 120, targetSoc: 100, commandId: 7 });
    expect(msg).toBe('charging from grid 14:30–16:30 to 100%, window 3');
    expect(inv.regs.get(72)).toBe(t(14, 30));
    expect(inv.regs.get(73)).toBe(t(16, 30));
    expect(inv.regs.get(67)).toBe(100);
    expect(inv.regs.get(21)).toBe(FUNC_BITS | 0x80);
    // the owner's own window is untouched
    expect(inv.regs.get(68)).toBe(t(0, 30));
    expect(inv.writes.map(([r]) => r)).toEqual([72, 73, 67, 21]);
    expect(manual()).toMatchObject({ slot: 2, commandId: 7, targetSoc: 100, endsAt: NOW + 120 * 60_000 });
    expect(saved?.restore).toEqual({ acChargeEnabled: false, socLimit: 80 });
  });

  it('never crosses midnight', async () => {
    inv.setClock(2026, 6, 10, 23, 0);
    const msg = await make().start({ minutes: 120, targetSoc: 90 });
    expect(msg).toContain('23:00–23:59 (capped at 23:59)');
    inv.setClock(2026, 6, 10, 23, 57);
    saved = null;
    inv.regs.set(72, 0); inv.regs.set(73, 0);
    await expect(make().start({ minutes: 60, targetSoc: 90 })).rejects.toThrow('too close to midnight');
  });

  it('validates duration and target', async () => {
    await expect(make().start({ minutes: 5, targetSoc: 90 })).rejects.toThrow('duration');
    await expect(make().start({ minutes: 60, targetSoc: 101 })).rejects.toThrow('target');
    expect(inv.writes).toEqual([]);
  });

  it('refuses when every window is in use', async () => {
    for (const r of [70, 72]) { inv.regs.set(r, t(1, 0)); inv.regs.set(r + 1, t(2, 0)); }
    await expect(make().start({ minutes: 60, targetSoc: 90 })).rejects.toThrow('all three');
    expect(inv.writes).toEqual([]);
  });

  it('replacing a running charge keeps the original restore values', async () => {
    const c = make();
    await c.start({ minutes: 60, targetSoc: 90 });
    await c.start({ minutes: 30, targetSoc: 100 });
    expect(saved?.restore).toEqual({ acChargeEnabled: false, socLimit: 80 });
    expect(manual()?.slot).toBe(2);
    expect(saved?.owned).toHaveLength(1);
  });

  it('rolls back if a write fails part-way', async () => {
    inv.failWrite = 21;
    await expect(make().start({ minutes: 60, targetSoc: 100 })).rejects.toThrow('rolled back');
    expect(inv.regs.get(72)).toBe(0);
    expect(inv.regs.get(73)).toBe(0);
    expect(inv.regs.get(67)).toBe(80);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
    expect(saved?.owned).toEqual([]);
  });

  it('detects a write that did not stick', async () => {
    const c = make();
    inv.writeSingle = async (r, v) => { inv.writes.push([r, v]); inv.regs.set(r, r === 73 ? 0 : v); };
    await expect(c.start({ minutes: 60, targetSoc: 100 })).rejects.toThrow('read back');
  });
});

describe('stop', () => {
  it('clears the window and restores the SOC limit and AC charge bit', async () => {
    const c = make();
    await c.start({ minutes: 60, targetSoc: 100 });
    const msg = await c.stop();
    expect(msg).toContain('window 3 cleared, AC charge off');
    expect(inv.regs.get(72)).toBe(0);
    expect(inv.regs.get(73)).toBe(0);
    expect(inv.regs.get(67)).toBe(80);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
    expect(inv.regs.get(68)).toBe(t(0, 30));
    expect(saved?.owned).toEqual([]);
  });

  it('leaves AC charge on if it was on before (the owner uses it for their own schedule)', async () => {
    inv.regs.set(21, FUNC_BITS | 0x80);
    const c = make();
    await c.start({ minutes: 60, targetSoc: 100 });
    expect(await c.stop()).toContain('left on');
    expect(inv.regs.get(21)).toBe(FUNC_BITS | 0x80);
  });

  it('leaves the SOC limit alone if someone changed it meanwhile', async () => {
    const c = make();
    await c.start({ minutes: 60, targetSoc: 100 });
    inv.regs.set(67, 95); // changed in LuxCloud during the charge
    await c.stop();
    expect(inv.regs.get(67)).toBe(95);
  });

  it('does nothing when no charge of ours is active', async () => {
    expect(await make().stop()).toBe('no charge started from this app is active');
    expect(inv.writes).toEqual([]);
  });

  it('survives a restart: a new controller can still stop the charge', async () => {
    await make().start({ minutes: 60, targetSoc: 100 });
    const after = make(); // collector restarted
    await after.stop();
    expect(inv.regs.get(72)).toBe(0);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
  });
});

describe('tick (automatic stop)', () => {
  it('stops when the window has ended', async () => {
    const c = make();
    await c.start({ minutes: 30, targetSoc: 100 });
    now += 29 * 60_000;
    expect(await c.tick(50)).toEqual([]);
    now += 2 * 60_000;
    const [o] = await c.tick(50);
    expect(o).toMatchObject({ action: 'auto_stop', ok: true, message: expect.stringContaining('time window ended') });
    expect(inv.regs.get(72)).toBe(0);
  });

  it('stops when the battery reaches the target', async () => {
    const c = make();
    await c.start({ minutes: 120, targetSoc: 90 });
    expect(await c.tick(89)).toEqual([]);
    expect((await c.tick(90))[0]?.message).toContain('battery reached 90%');
    expect(saved?.owned).toEqual([]);
  });
});

describe('allow-list', () => {
  it('cannot write anything outside AC charge registers', async () => {
    const c = make() as unknown as { write(r: number, v: number): Promise<void> };
    await expect(c.write(20, 1)).rejects.toThrow('not writable');
    await expect(c.write(64, 1)).rejects.toThrow('not writable');
    expect(inv.writes).toEqual([]);
  });
});

describe('scheduled charges', () => {
  // 14:30 now (inverter and collector agree). A free hour 16:00-17:00 charges 16:01-16:59.
  const free: ScheduleItem = { id: 11, kind: 'free', chargeStart: NOW + 91 * 60_000, chargeEnd: NOW + 149 * 60_000 };

  it('waits until shortly before the start, then writes the window', async () => {
    const c = make();
    expect(await c.tick(50, [free])).toEqual([]);
    expect(inv.writes).toEqual([]);
    now = free.chargeStart - 4 * 60_000; // inside the 5-minute arming lead
    const [o] = await c.tick(50, [free]);
    expect(o).toMatchObject({ action: 'schedule_start', ok: true, scheduleId: 11, message: 'free hour charge set for 16:01–16:59, window 3' });
    expect(inv.regs.get(72)).toBe(t(16, 1));
    expect(inv.regs.get(73)).toBe(t(16, 59));
    expect(inv.regs.get(67)).toBe(100);
    expect(inv.regs.get(21)).toBe(FUNC_BITS | 0x80);
  });

  it('holds the battery full instead of stopping at 100% (the house runs on free power)', async () => {
    const c = make();
    now = free.chargeStart;
    await c.tick(50, [free]);
    expect(await c.tick(100, [free])).toEqual([]);
    expect(inv.regs.get(72)).toBe(t(16, 1));
  });

  it('clears everything when the window ends, and never runs the same event twice', async () => {
    const c = make();
    now = free.chargeStart;
    await c.tick(50, [free]);
    now = free.chargeEnd;
    const [o] = await c.tick(100, [free]);
    expect(o).toMatchObject({ action: 'schedule_end', ok: true });
    expect(inv.regs.get(72)).toBe(0);
    expect(inv.regs.get(67)).toBe(80);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
    expect(await c.tick(100, [free])).toEqual([]);
  });

  it('drops an armed window when the event is cancelled', async () => {
    const c = make();
    now = free.chargeStart;
    await c.tick(50, [free]);
    const [o] = await c.tick(50, []);
    expect(o).toMatchObject({ action: 'schedule_cancel', scheduleId: 11 });
    expect(inv.regs.get(72)).toBe(0);
  });

  it('keeps the last schedule when the website is unreachable (null means "no update")', async () => {
    const c = make();
    now = free.chargeStart;
    await c.tick(50, [free]);
    expect(await c.tick(50, null)).toEqual([]);
    expect(inv.regs.get(72)).toBe(t(16, 1));
  });

  it('reports a charge it was too late for', async () => {
    now = free.chargeEnd + 60_000;
    const [o] = await make().tick(50, [free]);
    expect(o).toMatchObject({ action: 'schedule_missed', ok: false });
    expect(inv.writes).toEqual([]);
  });

  it('does not arm with control switched off, but still cleans up', async () => {
    const c = make();
    now = free.chargeStart;
    expect(await c.tick(50, [free], false)).toEqual([]);
    expect(inv.writes).toEqual([]);
  });

  it('runs alongside a manual charge in its own window, restoring only after both end', async () => {
    const c = make();
    await c.start({ minutes: 240, targetSoc: 90 }); // 14:30-18:30 in window 3
    now = free.chargeStart;
    await c.tick(50, [free]); // free hour takes window 2
    expect(inv.regs.get(70)).toBe(t(16, 1));
    expect(inv.regs.get(67)).toBe(100);
    now = free.chargeEnd;
    await c.tick(60, [free]);
    expect(inv.regs.get(70)).toBe(0);
    expect(inv.regs.get(67)).toBe(90); // back to the manual target
    expect(inv.regs.get(21)).toBe(FUNC_BITS | 0x80); // still charging manually
    await c.stop();
    expect(inv.regs.get(67)).toBe(80);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
  });

  it('uses the inverter clock when it differs from ours', async () => {
    inv.setClock(2026, 6, 10, 14, 33); // 3 minutes fast
    const c = make();
    now = free.chargeStart;
    await c.tick(50, [free]);
    expect(inv.regs.get(72)).toBe(t(16, 4));
    expect(inv.regs.get(73)).toBe(t(17, 2));
  });

  it('keeps retrying if arming fails, then reports it as missed with the reason', async () => {
    const c = make();
    for (const r of [70, 72]) { inv.regs.set(r, t(1, 0)); inv.regs.set(r + 1, t(2, 0)); }
    now = free.chargeStart;
    expect((await c.tick(50, [free]))[0]).toMatchObject({ action: 'schedule_fail', message: expect.stringContaining('will keep trying') });
    now += 60_000;
    expect(await c.tick(50, [free])).toEqual([]); // retried quietly
    inv.regs.set(72, 0); inv.regs.set(73, 0); // a window comes free
    now += 60_000;
    expect((await c.tick(50, [free]))[0]).toMatchObject({ action: 'schedule_start', ok: true });
  });
});
