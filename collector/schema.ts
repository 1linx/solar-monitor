/**
 * The `readings` columns, shared by the collector (local insert + push) and the web app (ingest
 * validation + insert). Must match migrations/001_readings.sql.
 */
export const READING_COLUMNS = {
  ts: 'int',
  status: 'int',
  v_pv_1: 'real?',
  v_pv_2: 'real?',
  p_pv_1: 'int',
  p_pv_2: 'int',
  p_pv: 'int',
  soc: 'int',
  soh: 'int',
  v_bat: 'real?',
  p_charge: 'int',
  p_discharge: 'int',
  v_grid: 'real',
  f_grid: 'real',
  p_import: 'int',
  p_export: 'int',
  p_inv: 'int',
  p_rec: 'int',
  p_eps: 'int',
  p_load: 'int',
  e_pv_day_1: 'real',
  e_pv_day_2: 'real',
  e_inv_day: 'real',
  e_rec_day: 'real',
  e_chg_day: 'real',
  e_dischg_day: 'real',
  e_eps_day: 'real',
  e_export_day: 'real',
  e_import_day: 'real',
  e_pv_all_1: 'real?',
  e_pv_all_2: 'real?',
  e_inv_all: 'real?',
  e_rec_all: 'real?',
  e_chg_all: 'real?',
  e_dischg_all: 'real?',
  e_export_all: 'real?',
  e_import_all: 'real?',
  t_inner: 'int?',
  t_rad_1: 'int?',
  t_rad_2: 'int?',
  t_bat: 'int?',
  bat_current: 'real?',
  cell_v_max: 'real?',
  cell_v_min: 'real?',
  cell_t_max: 'real?',
  cell_t_min: 'real?',
  bat_cycles: 'int?',
  internal_fault: 'int',
  fault_code: 'int?',
  warning_code: 'int?',
  bms_fault: 'int?',
  bms_warning: 'int?',
} as const;

export type ReadingColumn = keyof typeof READING_COLUMNS;
export type Reading = { [K in ReadingColumn]: number | null } & { ts: number };

const cols = Object.keys(READING_COLUMNS) as ReadingColumn[];

/** INSERT for a `readings` row with named parameters. `OR IGNORE` makes re-sent rows harmless. */
export const INSERT_READING_SQL = `INSERT OR IGNORE INTO readings (${cols.join(', ')}) VALUES (${cols
  .map((c) => '@' + c)
  .join(', ')})`;

/** Validate one untrusted reading (from the network). Returns the clean row or an error string. */
export function validateReading(input: unknown): Reading | string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'not an object';
  const obj = input as Record<string, unknown>;
  for (const k of Object.keys(obj)) if (!(k in READING_COLUMNS)) return `unknown column ${k}`;
  const out: Record<string, number | null> = {};
  for (const c of cols) {
    const kind = READING_COLUMNS[c];
    const v = obj[c];
    const nullable = kind.endsWith('?');
    if (v === null || v === undefined) {
      if (!nullable) return `${c} is required`;
      out[c] = null;
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${c} must be a finite number`;
    if (kind.startsWith('int') && !Number.isInteger(v)) return `${c} must be an integer`;
    out[c] = v;
  }
  const ts = out.ts!;
  // sanity: after 2020 and no more than a day in the future
  if (ts < 1_577_836_800_000 || ts > Date.now() + 86_400_000) return `ts ${ts} out of range`;
  return out as Reading;
}

/** What the collector sends to the web app. */
export type IngestPayload = {
  collector: {
    connection: string | null;
    lastSuccess: number | null;
    lastError: string | null;
    lastErrorAt: number | null;
    backlog: number;
    /** Whether the collector accepts control commands (ENABLE_WRITES). */
    writesEnabled?: boolean;
    /** Charge settings read from the inverter, and the charge this app started (if any). */
    control?: unknown;
  };
  readings: Reading[];
  /** Outcomes of commands, and charges the collector ended by itself. */
  controlEvents?: ControlEvent[];
};

export type ControlEvent = {
  commandId: number | null;
  /** Set for scheduled charges. */
  scheduleId?: number | null;
  at: number;
  /** charge_start | charge_stop | auto_stop | schedule_start | schedule_end | schedule_cancel | schedule_fail | schedule_missed */
  action: string;
  ok: boolean;
  message: string;
};

/** Sent back to the collector in the ingest response. Only these two exist. */
export type ControlCommand =
  | { id: number; action: 'charge_start'; minutes: number; targetSoc: number; createdAt: number }
  | { id: number; action: 'charge_stop'; createdAt: number };

/** A planned charge (free hour / low-use hour), as sent to the collector. Times are epoch ms. */
export type { ScheduleItem } from './control.js';
import type { ScheduleItem } from './control.js';

export type IngestResponse = {
  ok: true;
  received: number;
  inserted: number;
  commands?: ControlCommand[];
  /** Every upcoming planned charge. The collector replaces its copy with this list. */
  schedule?: ScheduleItem[];
};

export const INGEST_MAX_ROWS = 200;
