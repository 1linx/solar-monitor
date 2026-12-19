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
 * The app "owns" a window while one of its charges runs: a manual charge from the Live page, or a
 * scheduled one (free hour / low-use hour). Several can be owned at once, each in its own window.
 *
 * Safety:
 *   - Only the registers in WRITABLE can be written, and register 21 only by flipping bit 7.
 *   - A charge uses a free window and ends at a fixed time stored in the inverter, so it stops
 *     even if the NAS, the internet or the website is down. It never crosses midnight.
 *   - Windows repeat daily on the inverter and have no date, so scheduled windows are only written
 *     minutes before they start, and every owned window is cleared as soon as it ends.
 *   - Every write is echo-checked by the client and then read back.
 *   - When the last owned window goes, bit 7 and the SOC limit go back to what they were before.
 *   - What we own is saved before the first write, so a restart can still clean up.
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

export type ChargeKind = 'manual' | 'free' | 'low';

/** A window this app has written and must clear again. */
export type OwnedCharge = {
  key: string; // 'manual' | 'schedule:<id>'
  kind: ChargeKind;
  slot: number; // 0-2
  start: string; // HH:MM, inverter clock
  end: string; // HH:MM, inverter clock
  startsAt: number; // epoch ms
  endsAt: number; // epoch ms
  targetSoc: number;
  /** Manual charges end when the battery reaches the target; scheduled ones hold it until the end. */
  stopAtTarget: boolean;
  commandId: number | null;
  scheduleId: number | null;
};

/** Kept for the website's Live card: the manual charge, if any. */
export type ActiveCharge = OwnedCharge;

export type Restore = { acChargeEnabled: boolean; socLimit: number };

export type Persisted = {
  owned: OwnedCharge[];
  /** Settings from before the first owned window, put back when the last one goes. */
  restore: Restore | null;
  /** The SOC limit we last wrote, so we only undo it if nobody changed it since. */
  socSet: number | null;
  /** Scheduled events already handled (started, missed or failed), so they don't run twice. */
  handled: number[];
};

export type ControlState = { settings: ChargeSettings | null; active: OwnedCharge | null; owned: OwnedCharge[] };

export type Store = { load(): Persisted | null; save(p: Persisted): void };

/** A planned charge, as the website sends it. */
export type ScheduleItem = { id: number; kind: 'free' | 'low'; chargeStart: number; chargeEnd: number };

/** Something worth telling the website about. */
export type ControlOutcome = {
  action: 'auto_stop' | 'schedule_start' | 'schedule_end' | 'schedule_cancel' | 'schedule_fail' | 'schedule_missed';
  ok: boolean;
  message: string;
  commandId: number | null;
  scheduleId: number | null;
};

export const REG = { clock: 12, func: 21, power: 66, socLimit: 67, windows: 68, chargeType: 120 } as const;
const AC_CHARGE_BIT = 1 << 7;
const WRITABLE = new Set([REG.func, REG.socLimit, 68, 69, 70, 71, 72, 73]);

export const LIMITS = { minMinutes: 15, maxMinutes: 360, minSoc: 20, maxSoc: 100 } as const;
/** Scheduled windows are written this long before they start. */
export const ARM_AHEAD_MS = 5 * 60_000;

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
const fromMinutes = (m: number) => hhmm(Math.floor(m / 60), m % 60);
const LAST_MINUTE = 23 * 60 + 59;

/** Local wall-clock parts of an instant in a time zone. */
function localParts(ms: number, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p: Record<string, string> = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  const n = (k: string) => Number(p[k] ?? 0);
  return { y: n('year'), mo: n('month'), d: n('day'), h: n('hour'), mi: n('minute'), s: n('second') };
}

const empty = (): Persisted => ({ owned: [], restore: null, socSet: null, handled: [] });

export class ChargeController {
  private p: Persisted;
  /** Last arming error per scheduled event (kept in memory: retried every poll until the window ends). */
  private armErrors = new Map<number, { message: string; reportedAt: number }>();
  settings: ChargeSettings | null = null;

  constructor(
    private io: HoldIo,
    private store: Store,
    private opts: { timeZone?: string; now?: () => number } = {},
  ) {
    this.p = { ...empty(), ...(store.load() ?? {}) };
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private get tz() {
    return this.opts.timeZone ?? 'Europe/London';
  }

  private save() {
    this.store.save(this.p);
  }

  state(): ControlState {
    return { settings: this.settings, active: this.p.owned.find((o) => o.key === 'manual') ?? null, owned: this.p.owned };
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
      const l = localParts(now, this.tz);
      skew = Math.round((Date.UTC(y, mo - 1, d, h, mi, s) - Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi, l.s)) / 1000);
    }
    const hb = (reg: number) => b[reg - 64] ?? 0;
    this.settings = {
      readAt: now,
      inverterTime: plausible
        ? `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${hhmm(h, mi)}:${String(s).padStart(2, '0')}`
        : null,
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

  /** HH:MM on the inverter's clock for an instant (collector local time plus measured skew). */
  private inverterHHMM(ms: number, skewSeconds: number): number {
    const l = localParts(ms + skewSeconds * 1000, this.tz);
    return l.h * 60 + l.mi;
  }

  /** Write a window we own (new or replacing one with the same key), then the SOC limit and bit 7. */
  private async claim(c: Omit<OwnedCharge, 'slot'>, s: ChargeSettings): Promise<OwnedCharge> {
    const existing = this.p.owned.find((o) => o.key === c.key);
    let slot: number;
    if (existing) {
      slot = existing.slot;
    } else {
      const ownedSlots = new Set(this.p.owned.map((o) => o.slot));
      const free = [2, 1, 0].filter((i) => !ownedSlots.has(i) && s.windows[i]!.start === s.windows[i]!.end);
      if (!free.length) throw new Error('all three AC charge windows are in use on the inverter; clear one first');
      slot = free[0]!;
    }
    if (!this.p.owned.length) this.p.restore = { acChargeEnabled: s.acChargeEnabled, socLimit: s.socLimit };
    const owned: OwnedCharge = { ...c, slot };
    this.p.owned = [...this.p.owned.filter((o) => o.key !== c.key), owned];
    this.save(); // before touching the inverter, so a crash can still clean up

    try {
      await this.write(68 + slot * 2, encodeTime(owned.start));
      await this.write(69 + slot * 2, encodeTime(owned.end));
      const target = Math.max(...this.p.owned.map((o) => o.targetSoc));
      if (s.socLimit !== target) {
        await this.write(REG.socLimit, target);
        this.p.socSet = target;
        this.save();
      }
      await this.setAcCharge(true);
    } catch (e) {
      const why = (e as Error).message;
      try {
        await this.release(c.key);
      } catch (e2) {
        throw new Error(`${why}; rollback also failed: ${(e2 as Error).message}`);
      }
      throw new Error(`${why} (rolled back)`);
    }
    return owned;
  }

  /** Clear an owned window. When it's the last one, put bit 7 and the SOC limit back. */
  private async release(key: string): Promise<{ o: OwnedCharge; restoredBit: boolean | null } | null> {
    const o = this.p.owned.find((x) => x.key === key);
    if (!o) return null;
    const s = await this.refresh();
    await this.write(68 + o.slot * 2, 0);
    await this.write(69 + o.slot * 2, 0);
    const rest = this.p.owned.filter((x) => x.key !== key);
    let restoredBit: boolean | null = null;
    if (!rest.length && this.p.restore) {
      // Only undo the SOC limit if nobody has changed it since we set it.
      if (this.p.socSet !== null && s.socLimit === this.p.socSet && this.p.restore.socLimit !== s.socLimit) {
        await this.write(REG.socLimit, this.p.restore.socLimit);
      }
      if (!this.p.restore.acChargeEnabled) await this.setAcCharge(false);
      restoredBit = this.p.restore.acChargeEnabled;
      this.p.restore = null;
      this.p.socSet = null;
    } else if (rest.length && this.p.socSet !== null && s.socLimit === this.p.socSet) {
      const target = Math.max(...rest.map((x) => x.targetSoc));
      if (target !== s.socLimit) {
        await this.write(REG.socLimit, target);
        this.p.socSet = target;
      }
    }
    this.p.owned = rest;
    this.save();
    await this.refresh();
    return { o, restoredBit };
  }

  private releasedText(r: { o: OwnedCharge; restoredBit: boolean | null }) {
    const bit = r.restoredBit === null ? 'AC charge left on for another charge' : r.restoredBit ? 'AC charge left on (it was on before)' : 'AC charge off';
    return `window ${r.o.slot + 1} cleared, ${bit}`;
  }

  /** Start (or replace) a manual grid charge for `minutes`, up to `targetSoc` %. */
  async start(p: { minutes: number; targetSoc: number; commandId?: number | null }): Promise<string> {
    const minutes = Math.round(p.minutes), targetSoc = Math.round(p.targetSoc);
    if (!(minutes >= LIMITS.minMinutes && minutes <= LIMITS.maxMinutes)) throw new Error(`duration must be ${LIMITS.minMinutes}-${LIMITS.maxMinutes} minutes`);
    if (!(targetSoc >= LIMITS.minSoc && targetSoc <= LIMITS.maxSoc)) throw new Error(`target must be ${LIMITS.minSoc}-${LIMITS.maxSoc}%`);

    const s = await this.refresh();
    if (!s.inverterTime) throw new Error('could not read the inverter clock');
    const nowMin = minutesOf(s.inverterTime.slice(11, 16));
    const endMin = Math.min(nowMin + minutes, LAST_MINUTE);
    if (endMin - nowMin < 5) throw new Error('too close to midnight on the inverter clock; try again after 00:00');

    const now = this.now();
    const o = await this.claim(
      {
        key: 'manual', kind: 'manual', start: fromMinutes(nowMin), end: fromMinutes(endMin),
        startsAt: now, endsAt: now + (endMin - nowMin) * 60_000, targetSoc, stopAtTarget: true,
        commandId: p.commandId ?? null, scheduleId: null,
      },
      s,
    );
    await this.refresh();
    const capped = nowMin + minutes > endMin ? ' (capped at 23:59)' : '';
    return `charging from grid ${o.start}–${o.end}${capped} to ${targetSoc}%, window ${o.slot + 1}`;
  }

  /** Stop the manual charge. Scheduled charges and the owner's own schedule are left alone. */
  async stop(reason = 'stopped'): Promise<string> {
    const r = await this.release('manual');
    return r ? `${reason}: ${this.releasedText(r)}` : 'no charge started from this app is active';
  }

  /** Write the window for a scheduled charge. */
  private async arm(item: ScheduleItem): Promise<string> {
    const s = await this.refresh();
    if (s.clockSkewSeconds === null) throw new Error('could not read the inverter clock');
    const now = this.now();
    const startsAt = Math.max(item.chargeStart, now);
    const startMin = this.inverterHHMM(startsAt, s.clockSkewSeconds);
    let endMin = this.inverterHHMM(item.chargeEnd, s.clockSkewSeconds);
    if (endMin <= startMin) endMin = LAST_MINUTE; // the inverter's clock would cross midnight: stop at 23:59
    if (endMin - startMin < 2) throw new Error('too little time left in the window');
    const o = await this.claim(
      {
        key: `schedule:${item.id}`, kind: item.kind, start: fromMinutes(startMin), end: fromMinutes(endMin),
        startsAt, endsAt: item.chargeEnd, targetSoc: 100, stopAtTarget: false, commandId: null, scheduleId: item.id,
      },
      s,
    );
    await this.refresh();
    return `${item.kind === 'free' ? 'free hour' : 'low-use hour'} charge set for ${o.start}–${o.end}, window ${o.slot + 1}`;
  }

  private markHandled(id: number) {
    this.p.handled = [...this.p.handled.filter((x) => x !== id), id].slice(-100);
    this.save();
  }

  /**
   * Called every poll. Ends charges whose time is up (or manual ones at their target), drops
   * scheduled windows that were cancelled, and arms scheduled charges that are about to start.
   * `allowArm` is false when control is switched off: cleanup still happens, nothing new starts.
   */
  async tick(soc: number | null, schedule: ScheduleItem[] | null = null, allowArm = true): Promise<ControlOutcome[]> {
    const out: ControlOutcome[] = [];
    const now = this.now();

    for (const o of [...this.p.owned]) {
      const ids = { commandId: o.commandId, scheduleId: o.scheduleId };
      if (now >= o.endsAt) {
        const r = await this.release(o.key);
        if (r) out.push({ action: o.scheduleId ? 'schedule_end' : 'auto_stop', ok: true, message: `time window ended: ${this.releasedText(r)}`, ...ids });
      } else if (o.stopAtTarget && soc !== null && soc >= o.targetSoc) {
        const r = await this.release(o.key);
        if (r) out.push({ action: 'auto_stop', ok: true, message: `battery reached ${o.targetSoc}%: ${this.releasedText(r)}`, ...ids });
      } else if (o.scheduleId !== null && schedule !== null && !schedule.some((i) => i.id === o.scheduleId)) {
        const r = await this.release(o.key);
        if (r) out.push({ action: 'schedule_cancel', ok: true, message: `cancelled: ${this.releasedText(r)}`, ...ids });
      }
    }

    for (const item of schedule ?? []) {
      if (this.p.handled.includes(item.id) || this.p.owned.some((o) => o.scheduleId === item.id)) continue;
      const ids = { commandId: null, scheduleId: item.id };
      if (now >= item.chargeEnd - 60_000) {
        this.markHandled(item.id);
        const err = this.armErrors.get(item.id)?.message;
        this.armErrors.delete(item.id);
        const why = err ? `could not set the charge: ${err}` : allowArm ? 'the collector was not running at the time' : 'control was switched off on the collector';
        out.push({ action: 'schedule_missed', ok: false, message: why, ...ids });
      } else if (allowArm && now >= item.chargeStart - ARM_AHEAD_MS) {
        try {
          const msg = await this.arm(item);
          this.markHandled(item.id);
          this.armErrors.delete(item.id);
          out.push({ action: 'schedule_start', ok: true, message: msg, ...ids });
        } catch (e) {
          // Keep trying every poll until the window ends; tell the website at most every 10 minutes.
          const message = (e as Error).message;
          const prev = this.armErrors.get(item.id);
          if (!prev || now - prev.reportedAt >= 600_000) {
            this.armErrors.set(item.id, { message, reportedAt: now });
            out.push({ action: 'schedule_fail', ok: false, message: `${message} (will keep trying)`, ...ids });
          } else {
            this.armErrors.set(item.id, { message, reportedAt: prev.reportedAt });
          }
        }
      }
    }
    return out;
  }
}
