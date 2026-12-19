import { STATUS_NAMES } from '../../../collector/lux/registers.ts';
import type { CollectorHealth, ControlView, LivePayload, PvInput, Snapshot } from '#lib/types.ts';
import { recentLog, sweep } from './control.ts';
import { arrayInfo, serverConfig } from './config.ts';
import { getDb } from './db.ts';

type Row = Record<string, number | null> & { ts: number };

const r1 = (v: number) => Math.round(v * 10) / 10;

function toSnapshot(r: Row): Snapshot {
  const n = (k: string) => (r[k] ?? 0) as number;
  const o = (k: string): number | null => r[k] ?? null;
  const pvInput = (input: 'PV1' | 'PV2', array: string, w: number, v: number | null, today: number): PvInput => {
    const { kwp, label } = arrayInfo(array);
    return { input, array, label, kwp, w, v, wPerKwp: kwp ? Math.round(w / kwp) : 0, todayKwh: today };
  };

  const pvToday = r1(n('e_pv_day_1') + n('e_pv_day_2'));
  // No load-energy register on this firmware: AC-side balance of the inverter's own daily counters.
  const loadToday = Math.max(0, r1(n('e_inv_day') + n('e_import_day') - n('e_export_day') - n('e_rec_day')));
  const importToday = n('e_import_day');

  return {
    ts: r.ts,
    status: n('status'),
    statusText: STATUS_NAMES[n('status')] ?? `Unknown (0x${n('status').toString(16)})`,
    pv: {
      w: n('p_pv'),
      todayKwh: pvToday,
      inputs: [
        pvInput('PV1', serverConfig.pv1Array, n('p_pv_1'), o("v_pv_1"), n('e_pv_day_1')),
        pvInput('PV2', serverConfig.pv2Array, n('p_pv_2'), o("v_pv_2"), n('e_pv_day_2')),
      ],
    },
    battery: {
      soc: n('soc'),
      soh: n('soh'),
      w: n('p_charge') - n('p_discharge'),
      fromGridW: n('p_rec'),
      v: o("v_bat"),
      capacityKwh: serverConfig.batteryKwh,
      kwhStored: r1((serverConfig.batteryKwh * n('soc')) / 100),
      cellTMin: o("cell_t_min"),
      cellTMax: o("cell_t_max"),
      cycles: o("bat_cycles"),
    },
    grid: { w: n('p_import') - n('p_export'), v: n('v_grid'), f: n('f_grid') },
    home: { w: n('p_load') },
    today: {
      pvKwh: pvToday,
      loadKwh: loadToday,
      importKwh: importToday,
      exportKwh: n('e_export_day'),
      chargeKwh: n('e_chg_day'),
      dischargeKwh: n('e_dischg_day'),
      selfSufficiency: loadToday > 0 ? Math.max(0, Math.min(1, 1 - importToday / loadToday)) : null,
    },
    inverter: { tInner: o("t_inner"), faultCode: o("fault_code"), warningCode: o("warning_code") },
  };
}

export function getLive(): LivePayload {
  const now = Date.now();
  const db = getDb();
  const row = db.prepare('SELECT * FROM readings ORDER BY ts DESC LIMIT 1').get() as Row | undefined;
  const st = db.prepare('SELECT key, value, ts FROM collector_state').all() as { key: string; value: string; ts: number }[];
  const get = (k: string) => st.find((s) => s.key === k);
  const numOf = (k: string) => (get(k) ? Number(get(k)!.value) : null);
  const collector: CollectorHealth = {
    connection: get('connection')?.value ?? null,
    lastSuccess: numOf('last_success'),
    lastError: get('last_error')?.value ?? null,
    lastErrorAt: get('last_error')?.ts ?? null,
    lastIngest: numOf('last_ingest'),
    backlog: numOf('backlog') ?? 0,
  };
  sweep(db, now);
  const log = recentLog(db, 10);
  let parsed: Pick<ControlView, 'settings' | 'active' | 'owned'> = { settings: null, active: null, owned: [] };
  try {
    if (get('control')?.value) parsed = JSON.parse(get('control')!.value) as typeof parsed;
  } catch {}
  const control: ControlView = {
    writesEnabled: get('writes_enabled')?.value === 'true',
    settings: parsed.settings ?? null,
    active: parsed.active ?? null,
    owned: parsed.owned ?? (parsed.active ? [parsed.active] : []),
    reportedAt: get('control')?.ts ?? null,
    busy: log.some((l) => l.status === 'pending' || l.status === 'sent'),
    log,
  };
  return {
    now,
    snapshot: row ? toSnapshot(row) : null,
    collector,
    control,
    error: row ? undefined : 'No readings received yet. Is the collector running and pointed at this site?',
  };
}
