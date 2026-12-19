/**
 * Grid ("AC") charge control: the only thing the collector will ever write to the inverter.
 *
 * Registers (holding), from luxpower-ha-integration constants/hold_registers.py and the lxp-bridge
 * wiki Holdings page; see NOTES.md:
 *   12-14  inverter clock: [year-2000, month], [day, hour], [minute, second] (low byte first)
 *   21     function enable bits; bit 7 = ACChargeEn. The other 15 bits are left exactly as they are.
 *   66     AC charge power, % (read only here)
 *   67     AC charge SOC limit, %
 *   68-73  three AC charge windows (start, end); each u16 = hour | minute << 8. start == end = unused.
 *   120    bits 1-3 AC charge type on newer firmware (read only here, for display)
 *
 * Safety:
 *   - Only the registers in WRITABLE can be written, and register 21 only by flipping bit 7.
 *   - A charge uses a free window and ends at a fixed time stored in the inverter, so it stops
 *     even if the NAS, the internet or the website is down. It never crosses midnight.
 *   - Every write is echo-checked by the client and then read back.
 *   - Stopping clears our window (lxp-bridge wiki: leftover windows can keep drawing grid power)
 *     and puts bit 7 and the SOC limit back to what they were before we started.
 *   - The active charge is saved before the first write, so a restart can still clean up.
 */

export type HoldIo = {
  readHold(register: number, count: number): Promise<number[]>;
  writeSingle(register: number, value: number): Promise<void>;
};

export type ChargeWindow = { start: string; end: string };

export type ChargeSettings = {
  readAt: number;
  inverterTime: string | null; // 'YYYY-MM-DD HH:MM:SS', the inverter's own clock
  clockSkewSeconds: number | null; // inverter clock minus collector clock (both local time)
  acChargeEnabled: boolean;
  socLimit: number;
  powerPercent: number;
  windows: ChargeWindow[]; // 3
  chargeType: number | null;
};

export type ActiveCharge = {
  commandId: number | null;
  slot: number; // 0-2
  start: string; // HH:MM
  end: string; // HH:MM
  endsAt: number; // epoch ms (collector clock)
  targetSoc: number;
  startedAt: number;
  restore: { acChargeEnabled: boolean; socLimit: number };
};

export type ControlState = { settings: ChargeSettings | null; active: ActiveCharge | null };

export type Store = { load(): ActiveCharge | null; save(a: ActiveCharge | null): void };

export const REG = { clock: 12, func: 21, power: 66, socLimit: 67, windows: 68, chargeType: 120 } as const;
const AC_CHARGE_BIT = 1 << 7;
const WRITABLE = new Set([REG.func, REG.socLimit, 68, 69, 70, 71, 72, 73]);

export const LIMITS = { minMinutes: 15, maxMinutes: 360, minSoc: 20, maxSoc: 100 } as const;

const hhmm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
const decodeTime = (w: number) => hhmm(w & 0xff, (w >> 8) & 0xff);
const encodeTime = (t: string) => {
  const [h = 0, m = 0] = t.split(':').map(Number);
  return (h & 0xff) | ((m & 0xff) << 8);
};
const minutesOf = (t: string) => {
  const [h = 0, m = 0] = t.split(':').map(Number);
  return h * 60 + m;
};

/** The collector's own local wall-clock time, in the inverter's time zone. */
function localParts(ms: number, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p: Record<string, string> = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  const n = (k: string) => Number(p[k] ?? 0);
  return { y: n('year'), mo: n('month'), d: n('day'), h: n('hour'), mi: n('minute'), s: n('second') };
}

export class ChargeController {
  private active: ActiveCharge | null;
  settings: ChargeSettings | null = null;

  constructor(
    private io: HoldIo,
    private store: Store,
    private opts: { timeZone?: string; now?: () => number } = {},
  ) {
    this.active = store.load();
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  state(): ControlState {
    return { settings: this.settings, active: this.active };
  }

  /** Read the clock and charge settings. Register 120 is optional (older firmware). */
  async refresh(): Promise<ChargeSettings> {
    const a = await this.io.readHold(REG.clock, 10); // 12..21
    const b = await this.io.readHold(REG.power - 2, 10); // 64..73
    let chargeType: number | null = null;
    try {
      chargeType = ((await this.io.readHold(REG.chargeType, 1))[0]! >> 1) & 0x7;
    } catch {
      chargeType = null;
    }
    const w = (i: number) => a[i] ?? 0;
    const y = 2000 + (w(0) & 0xff), mo = w(0) >> 8, d = w(1) & 0xff, h = w(1) >> 8, mi = w(2) & 0xff, s = w(2) >> 8;
    const plausible = mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && s < 60;
    const now = this.now();
    let skew: number | null = null;
    if (plausible) {
      const l = localParts(now, this.opts.timeZone ?? 'Europe/London');
      skew = Math.round((Date.UTC(y, mo - 1, d, h, mi, s) - Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi, l.s)) / 1000);
    }
    const hb = (reg: number) => b[reg - 64] ?? 0;
    this.settings = {
      readAt: now,
      inverterTime: plausible ? `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${hhmm(h, mi)}:${String(s).padStart(2, '0')}` : null,
      clockSkewSeconds: skew,
      acChargeEnabled: (w(9) & AC_CHARGE_BIT) !== 0,
      socLimit: hb(REG.socLimit),
      powerPercent: hb(REG.power),
      windows: [0, 1, 2].map((i) => ({ start: decodeTime(hb(68 + i * 2)), end: decodeTime(hb(69 + i * 2)) })),
      chargeType,
    };
    return this.settings;
  }

  /** The only path to the inverter. Enforces the allow-list and reads every write back. */
  private async write(register: number, value: number) {
    if (!WRITABLE.has(register)) throw new Error(`register ${register} is not writable from this app`);
    await this.io.writeSingle(register, value);
    const [back] = await this.io.readHold(register, 1);
    if (back !== value) throw new Error(`register ${register}: wrote ${value}, read back ${back}`);
  }

  /** Flip only bit 7 of register 21, using a fresh read so no other bit can change. */
  private async setAcCharge(on: boolean) {
    const [cur = 0] = await this.io.readHold(REG.func, 1);
    const next = on ? cur | AC_CHARGE_BIT : cur & ~AC_CHARGE_BIT;
    if (next === cur) return;
    if ((next ^ cur) !== AC_CHARGE_BIT) throw new Error('refusing to change any bit of register 21 except AC charge');
    await this.write(REG.func, next);
  }

  /** Start (or replace) a grid charge for `minutes`, up to `targetSoc` %. Returns a summary. */
  async start(p: { minutes: number; targetSoc: number; commandId?: number | null }): Promise<string> {
    const minutes = Math.round(p.minutes), targetSoc = Math.round(p.targetSoc);
    if (!(minutes >= LIMITS.minMinutes && minutes <= LIMITS.maxMinutes)) throw new Error(`duration must be ${LIMITS.minMinutes}-${LIMITS.maxMinutes} minutes`);
    if (!(targetSoc >= LIMITS.minSoc && targetSoc <= LIMITS.maxSoc)) throw new Error(`target must be ${LIMITS.minSoc}-${LIMITS.maxSoc}%`);

    const s = await this.refresh();
    if (!s.inverterTime) throw new Error('could not read the inverter clock');
    const nowMin = minutesOf(s.inverterTime.slice(11, 16));
    const endMin = Math.min(nowMin + minutes, 23 * 60 + 59);
    if (endMin - nowMin < 5) throw new Error('too close to midnight on the inverter clock; try again after 00:00');

    let slot: number;
    let restore: ActiveCharge['restore'];
    if (this.active) {
      slot = this.active.slot; // replacing our own charge: keep the original restore values
      restore = this.active.restore;
    } else {
      const free = [2, 1, 0].filter((i) => s.windows[i]!.start === s.windows[i]!.end);
      if (!free.length) throw new Error('all three AC charge windows are in use on the inverter; clear one first');
      slot = free[0]!;
      restore = { acChargeEnabled: s.acChargeEnabled, socLimit: s.socLimit };
    }

    const start = hhmm(Math.floor(nowMin / 60), nowMin % 60);
    const end = hhmm(Math.floor(endMin / 60), endMin % 60);
    const now = this.now();
    this.active = {
      commandId: p.commandId ?? null, slot, start, end, targetSoc, startedAt: now,
      endsAt: now + (endMin - nowMin) * 60_000, restore,
    };
    this.store.save(this.active); // before touching the inverter, so a crash can still clean up

    try {
      await this.write(68 + slot * 2, encodeTime(start));
      await this.write(69 + slot * 2, encodeTime(end));
      if (s.socLimit !== targetSoc) await this.write(REG.socLimit, targetSoc);
      await this.setAcCharge(true);
    } catch (e) {
      const why = (e as Error).message;
      try {
        await this.stop('rolled back after a failed start');
      } catch (e2) {
        throw new Error(`${why}; rollback also failed: ${(e2 as Error).message}`);
      }
      throw new Error(`${why} (rolled back)`);
    }
    await this.refresh();
    const capped = nowMin + minutes > endMin ? ' (capped at 23:59)' : '';
    return `charging from grid ${start}–${end}${capped} to ${targetSoc}%, window ${slot + 1}`;
  }

  /** Stop our charge and put everything back. Does nothing to schedules this app didn't create. */
  async stop(reason = 'stopped'): Promise<string> {
    const a = this.active;
    if (!a) return 'no charge started from this app is active';
    const s = await this.refresh();
    await this.write(68 + a.slot * 2, 0);
    await this.write(69 + a.slot * 2, 0);
    // Only undo the SOC limit if nobody has changed it since we set it.
    if (s.socLimit === a.targetSoc && a.restore.socLimit !== a.targetSoc) await this.write(REG.socLimit, a.restore.socLimit);
    if (!a.restore.acChargeEnabled) await this.setAcCharge(false);
    this.active = null;
    this.store.save(null);
    await this.refresh();
    return `${reason}: window ${a.slot + 1} cleared, AC charge ${a.restore.acChargeEnabled ? 'left on (it was on before)' : 'off'}`;
  }

  /** Called every poll: end our charge once its time is up or the battery reached the target. */
  async tick(soc: number | null): Promise<string | null> {
    const a = this.active;
    if (!a) return null;
    if (this.now() >= a.endsAt) return this.stop('time window ended');
    if (soc !== null && soc >= a.targetSoc) return this.stop(`battery reached ${a.targetSoc}%`);
    return null;
  }
}
