import { beforeEach, describe, expect, it } from 'vitest';
import { ChargeController, type ActiveCharge, type HoldIo } from '../collector/control.ts';

/** A pretend inverter: a holding-register map plus a log of writes. */
class FakeInverter implements HoldIo {
  regs = new Map<number, number>();
  writes: [number, number][] = [];
  failWrite: number | null = null;
  async readHold(register: number, count: number) {
    if (register === 120 && this.regs.get(120) === undefined) throw new Error('unsupported');
    return Array.from({ length: count }, (_, i) => this.regs.get(register + i) ?? 0);
  }
  async writeSingle(register: number, value: number) {
    if (register === this.failWrite) throw new Error(`timeout writing hold ${register}`);
    this.writes.push([register, value]);
    this.regs.set(register, value);
  }
  setClock(y: number, mo: number, d: number, h: number, mi: number) {
    this.regs.set(12, (y - 2000) | (mo << 8));
    this.regs.set(13, d | (h << 8));
    this.regs.set(14, mi);
  }
}

const t = (h: number, m: number) => h | (m << 8);
// 2026-06-10 14:30 BST = 13:30 UTC
const NOW = Date.UTC(2026, 5, 10, 13, 30);
const FUNC_BITS = 0b1000_0010_0101_0001; // assorted unrelated bits set, AC charge (bit 7) off

let inv: FakeInverter;
let saved: ActiveCharge | null;
let now: number;
const store = { load: () => saved, save: (a: ActiveCharge | null) => void (saved = a ? structuredClone(a) : null) };
const make = () => new ChargeController(inv, store, { now: () => now });

beforeEach(() => {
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
    expect(saved).toMatchObject({ slot: 2, commandId: 7, targetSoc: 100, endsAt: NOW + 120 * 60_000, restore: { acChargeEnabled: false, socLimit: 80 } });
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
    expect(saved?.slot).toBe(2);
  });

  it('rolls back if a write fails part-way', async () => {
    inv.failWrite = 21;
    await expect(make().start({ minutes: 60, targetSoc: 100 })).rejects.toThrow('rolled back');
    expect(inv.regs.get(72)).toBe(0);
    expect(inv.regs.get(73)).toBe(0);
    expect(inv.regs.get(67)).toBe(80);
    expect(inv.regs.get(21)).toBe(FUNC_BITS);
    expect(saved).toBeNull();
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
    expect(saved).toBeNull();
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
    expect(await c.tick(50)).toBeNull();
    now += 2 * 60_000;
    expect(await c.tick(50)).toContain('time window ended');
    expect(inv.regs.get(72)).toBe(0);
  });

  it('stops when the battery reaches the target', async () => {
    const c = make();
    await c.start({ minutes: 120, targetSoc: 90 });
    expect(await c.tick(89)).toBeNull();
    expect(await c.tick(90)).toContain('battery reached 90%');
    expect(saved).toBeNull();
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
