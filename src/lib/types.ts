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

export type LivePayload = {
  now: number;
  snapshot: Snapshot | null;
  collector: CollectorHealth;
  error?: string;
};
