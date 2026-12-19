import type { ActiveCharge, ChargeSettings, OwnedCharge } from '../../collector/control.ts';
import type { EventKind } from './schedule.ts';

export type PvInput = {
  input: 'PV1' | 'PV2';
  array: string; // 'A' | 'B'
  label: string; // e.g. "Array A · 12 panels · 4.86 kWp"
  kwp: number;
  w: number;
  v: number | null;
  wPerKwp: number;
  todayKwh: number;
};

export type Snapshot = {
  ts: number;
  status: number;
  statusText: string;
  pv: { w: number; todayKwh: number; inputs: PvInput[] };
  battery: {
    soc: number;
    soh: number;
    w: number; // + charging, - discharging
    fromGridW: number; // AC charging from the grid (rectifier)
    v: number | null;
    kwhStored: number;
    capacityKwh: number;
    cellTMin: number | null;
    cellTMax: number | null;
    cycles: number | null;
  };
  grid: { w: number; v: number; f: number }; // + importing, - exporting
  home: { w: number };
  today: {
    pvKwh: number;
    loadKwh: number;
    importKwh: number;
    exportKwh: number;
    chargeKwh: number;
    dischargeKwh: number;
    selfSufficiency: number | null; // 0..1
  };
  inverter: { tInner: number | null; faultCode: number | null; warningCode: number | null };
};

export type CollectorHealth = {
  connection: string | null;
  lastSuccess: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  /** When the collector last reached this server (any push, including heartbeats). */
  lastIngest: number | null;
  /** Readings still queued on the NAS. */
  backlog: number;
};

export type LogEntry = {
  id: number;
  createdAt: number;
  source: 'app' | 'collector';
  action: string;
  params: { minutes?: number; targetSoc?: number } | null;
  status: 'pending' | 'sent' | 'done' | 'failed' | 'expired';
  finishedAt: number | null;
  message: string | null;
};

export type ControlView = {
  /** The collector accepts commands (ENABLE_WRITES=true in its stack). */
  writesEnabled: boolean;
  /** Charge settings as last read from the inverter, and the charge this app started (if any). */
  settings: ChargeSettings | null;
  active: ActiveCharge | null;
  /** Every window the app currently owns (manual and scheduled charges). */
  owned: OwnedCharge[];
  /** When the collector last reported them. */
  reportedAt: number | null;
  /** A command is waiting for the collector or its result. */
  busy: boolean;
  log: LogEntry[];
};

export type LivePayload = {
  now: number;
  snapshot: Snapshot | null;
  collector: CollectorHealth;
  control: ControlView;
  error?: string;
};

export type ScheduledEvent = {
  id: number;
  kind: EventKind;
  eventStart: number;
  eventEnd: number;
  chargeStart: number;
  chargeEnd: number;
  status: 'scheduled' | 'charging' | 'done' | 'missed' | 'cancelled';
  message: string | null;
};
