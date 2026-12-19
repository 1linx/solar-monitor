import type { Snapshot } from '#lib/types.ts';

export type DayEnergy = Snapshot['today'];

const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * A day's energy from the inverter's own daily counters (kWh). There's no load-energy register on this
 * firmware, so home use is the AC-side balance: inverter out + import − export − rectifier (AC charging).
 */
export function dayEnergy(c: Record<string, number | null | undefined>): DayEnergy {
  const n = (k: string) => c[k] ?? 0;
  const loadKwh = Math.max(0, r1(n('e_inv_day') + n('e_import_day') - n('e_export_day') - n('e_rec_day')));
  const importKwh = n('e_import_day');
  return {
    pvKwh: r1(n('e_pv_day_1') + n('e_pv_day_2')),
    loadKwh,
    importKwh,
    exportKwh: n('e_export_day'),
    chargeKwh: n('e_chg_day'),
    dischargeKwh: n('e_dischg_day'),
    selfSufficiency: loadKwh > 0 ? Math.max(0, Math.min(1, 1 - importKwh / loadKwh)) : null,
  };
}
