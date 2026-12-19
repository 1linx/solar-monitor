/**
 * Collector: owns the single dongle connection, polls input registers, writes to SQLite.
 * Runs as its own process so the UI can restart without dropping the connection.
 */
import { config } from './config.js';
import { ChargeController, type OwnedCharge, type Persisted, type ScheduleItem } from './control.js';
import { openDb } from './db.js';
import { Pusher } from './pusher.js';
import { INSERT_READING_SQL, type ControlCommand } from './schema.js';
import { log } from './log.js';
import { LuxClient } from './lux/client.js';
import { DeviceFunction } from './lux/packet.js';
import {
  decodeInputBlock0,
  decodeInputBlock40,
  decodeInputBlock80,
  type InputBlock40,
  type InputBlock80,
} from './lux/registers.js';

const db = openDb(config.dbPath);

const insert = db.prepare(INSERT_READING_SQL);

const setState = db.prepare(
  'INSERT INTO collector_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts',
);
const state = (key: string, value: string) => setState.run(key, value, Date.now());

const getState = db.prepare('SELECT value FROM collector_state WHERE key = ?').pluck();

const pusher = config.ingestUrl
  ? new Pusher(db, config.ingestUrl, config.ingestToken!, {
      status: () => ({ writesEnabled: config.enableWrites, control: charge.state() }),
      onCommands: (cmds) => cmds.forEach(enqueueCommand),
      onSchedule: (items) => {
        plan = items;
        state('charge_schedule', JSON.stringify(items));
      },
    })
  : null;
if (!pusher) log.warn('push: INGEST_URL not set, readings are stored locally only');

// Local retention: drop raw rows older than the window, but never rows not yet pushed.
const prune = db.prepare(
  `DELETE FROM readings WHERE ts < ? AND ts <= COALESCE((SELECT CAST(value AS INTEGER) FROM collector_state WHERE key = 'push_cursor'), 0)`,
);
function pruneOld() {
  const cutoff = Date.now() - config.retentionDays * 86_400_000;
  const { changes } = prune.run(cutoff);
  if (changes) log.info(`retention: deleted ${changes} local reading(s) older than ${config.retentionDays} days`);
}
const pruneTimer = setInterval(pruneOld, 3_600_000);

const client = new LuxClient({
  host: config.host,
  port: config.port,
  datalog: config.datalog,
  inverter: config.inverter,
  replyHeartbeats: config.replyHeartbeats,
});

// ── Grid-charge control ──────────────────────────────────────────────────────────────────────
const charge = new ChargeController(
  {
    readHold: (register, count) => client.read(DeviceFunction.ReadHold, register, count),
    writeSingle: (register, value) => client.writeSingle(register, value),
  },
  {
    load: () => {
      const v = getState.get('charge_active') as string | undefined;
      if (!v) return null;
      const parsed = JSON.parse(v) as Persisted | (Omit<OwnedCharge, 'key' | 'kind'> & { restore: Persisted['restore'] });
      if ('owned' in parsed) return parsed;
      // A manual charge saved by the previous version: carry it over so it still gets cleaned up.
      const { restore, ...old } = parsed;
      return {
        owned: [{ ...old, key: 'manual', kind: 'manual', stopAtTarget: true, scheduleId: null, startsAt: (old as { startedAt?: number }).startedAt ?? Date.now() }],
        restore,
        socSet: old.targetSoc,
        handled: [],
      };
    },
    save: (p) => state('charge_active', JSON.stringify(p)),
  },
);

/** Planned charges from the website, kept locally so they still run if the internet is down. */
let plan: ScheduleItem[] | null = (() => {
  try {
    const v = getState.get('charge_schedule') as string | undefined;
    return v ? (JSON.parse(v) as ScheduleItem[]) : null; // null = never received: don't cancel anything
  } catch {
    return null;
  }
})();
if (config.enableWrites) log.warn('control: ENABLE_WRITES=true, grid-charge commands from the website will be carried out');

/** Commands older than this are refused: a button pressed during an outage must not fire hours later. */
const COMMAND_MAX_AGE_MS = 120_000;
let latestSoc: number | null = null;
let commandChain = Promise.resolve();

function report(commandId: number | null, action: string, ok: boolean, message: string, scheduleId: number | null = null) {
  const ref = commandId ? ` #${commandId}` : scheduleId ? ` schedule #${scheduleId}` : '';
  (ok ? log.info : log.warn)(`control: ${action}${ref}: ${message}`);
  pusher?.report({ commandId, scheduleId, at: Date.now(), action, ok, message });
}

function enqueueCommand(cmd: ControlCommand) {
  commandChain = commandChain.then(() => runCommand(cmd)).catch(() => {});
}

async function runCommand(cmd: ControlCommand) {
  try {
    if (!config.enableWrites) throw new Error('control is switched off on the collector (ENABLE_WRITES is not true)');
    if (Date.now() - cmd.createdAt > COMMAND_MAX_AGE_MS) throw new Error('command expired before it reached the collector');
    if (!client.connected) throw new Error('not connected to the inverter');
    if (cmd.action === 'charge_start') {
      if (latestSoc !== null && latestSoc >= cmd.targetSoc) throw new Error(`battery is already at ${latestSoc}%`);
      report(cmd.id, cmd.action, true, await charge.start({ minutes: cmd.minutes, targetSoc: cmd.targetSoc, commandId: cmd.id }));
    } else if (cmd.action === 'charge_stop') {
      report(cmd.id, cmd.action, true, await charge.stop('stopped from the app'));
    } else {
      throw new Error(`unknown command ${(cmd as { action: string }).action}`);
    }
  } catch (e) {
    report(cmd.id, cmd.action, false, (e as Error).message);
  }
}

/**
 * Every poll: end charges whose time is up, arm scheduled ones that are about to start.
 * Every minute: re-read the charge settings for the website.
 */
let pollCount = 0;
let lastTickFailure = 0;
async function controlTick() {
  if (pollCount++ % 6 === 0) {
    await optional('charge settings', () => charge.refresh());
  }
  // Cleanup runs even with writes switched off (a window repeats daily until it's cleared);
  // arming new scheduled charges only with writes on.
  if (!charge.state().owned.length && !plan?.length) return;
  await (commandChain = commandChain.then(async () => {
    try {
      for (const o of await charge.tick(latestSoc, plan, config.enableWrites)) {
        report(o.commandId, o.action, o.ok, o.message, o.scheduleId);
      }
    } catch (e) {
      // keeps retrying every poll, but only reports every 10 minutes
      if (Date.now() - lastTickFailure > 600_000) {
        lastTickFailure = Date.now();
        report(null, 'auto_stop', false, `could not end a charge, will keep trying: ${(e as Error).message}`);
      }
    }
  }));
}

client.on('connected', () => {
  state('connection', 'connected');
  // poll straight away on (re)connect rather than waiting a full interval
  schedule(0);
});
client.on('disconnected', () => state('connection', 'disconnected'));
client.on('unsolicited', (p) => log.debug(`unsolicited fn=0x${p.deviceFunction.toString(16)} reg=${p.register}`));

async function optional<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    log.warn(`poll: ${what} failed: ${(e as Error).message}`);
    return null;
  }
}

async function poll() {
  const ts = Date.now();
  const w0 = await client.read(DeviceFunction.ReadInput, 0, 40);
  const b40: InputBlock40 | null = await optional('input 40', async () =>
    decodeInputBlock40(await client.read(DeviceFunction.ReadInput, 40, 40)),
  );
  const b80: InputBlock80 | null = await optional('input 80', async () =>
    decodeInputBlock80(await client.read(DeviceFunction.ReadInput, 80, 40)),
  );
  const a = decodeInputBlock0(w0);

  insert.run({
    ts,
    status: a.status,
    v_pv_1: a.v_pv_1,
    v_pv_2: a.v_pv_2,
    p_pv_1: a.p_pv_1,
    p_pv_2: a.p_pv_2,
    p_pv: a.p_pv_1 + a.p_pv_2, // PV3 unused on a Lux 3600
    soc: a.soc,
    soh: a.soh,
    v_bat: a.v_bat,
    p_charge: a.p_charge,
    p_discharge: a.p_discharge,
    v_grid: a.v_ac_r,
    f_grid: a.f_ac,
    p_import: a.p_to_user,
    p_export: a.p_to_grid,
    p_inv: a.p_inv,
    p_rec: a.p_rec,
    p_eps: a.p_eps,
    p_load: Math.max(0, a.p_load_derived),
    e_pv_day_1: a.e_pv_day_1,
    e_pv_day_2: a.e_pv_day_2,
    e_inv_day: a.e_inv_day,
    e_rec_day: a.e_rec_day,
    e_chg_day: a.e_chg_day,
    e_dischg_day: a.e_dischg_day,
    e_eps_day: a.e_eps_day,
    e_export_day: a.e_to_grid_day,
    e_import_day: a.e_to_user_day,
    e_pv_all_1: b40?.e_pv_all_1 ?? null,
    e_pv_all_2: b40?.e_pv_all_2 ?? null,
    e_inv_all: b40?.e_inv_all ?? null,
    e_rec_all: b40?.e_rec_all ?? null,
    e_chg_all: b40?.e_chg_all ?? null,
    e_dischg_all: b40?.e_dischg_all ?? null,
    e_export_all: b40?.e_to_grid_all ?? null,
    e_import_all: b40?.e_to_user_all ?? null,
    t_inner: b40?.t_inner ?? null,
    t_rad_1: b40?.t_rad_1 ?? null,
    t_rad_2: b40?.t_rad_2 ?? null,
    t_bat: b40?.t_bat ?? null,
    bat_current: b80?.bat_current ?? null,
    cell_v_max: b80?.cell_v_max ?? null,
    cell_v_min: b80?.cell_v_min ?? null,
    cell_t_max: b80?.cell_t_max ?? null,
    cell_t_min: b80?.cell_t_min ?? null,
    bat_cycles: b80?.bat_cycles ?? null,
    internal_fault: a.internal_fault,
    fault_code: b40?.fault_code ?? null,
    warning_code: b40?.warning_code ?? null,
    bms_fault: b80?.bms_fault ?? null,
    bms_warning: b80?.bms_warning ?? null,
  });
  state('last_success', String(ts));
  latestSoc = a.soc;
  await controlTick();
  pusher?.kick();
  log.debug(`poll: pv ${a.p_pv}W load ${a.p_load_derived}W soc ${a.soc}% grid ${a.p_to_user - a.p_to_grid}W`);
}

let timer: NodeJS.Timeout | undefined;
let polling = false;

function schedule(delayMs: number) {
  clearTimeout(timer);
  timer = setTimeout(tick, delayMs);
}

async function tick() {
  if (polling) return;
  polling = true;
  const started = Date.now();
  try {
    if (client.connected) await poll();
  } catch (e) {
    const msg = (e as Error).message;
    log.warn(`poll failed: ${msg}`);
    state('last_error', msg);
  } finally {
    polling = false;
    // keep a steady cadence: next poll POLL_SECONDS after this one started
    schedule(Math.max(0, config.pollSeconds * 1000 - (Date.now() - started)));
  }
}

function shutdown(signal: string) {
  log.info(`collector: ${signal}, shutting down`);
  clearTimeout(timer);
  clearInterval(pruneTimer);
  pusher?.stop();
  client.stop();
  state('connection', 'stopped');
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

log.info(`collector: polling ${config.host}:${config.port} every ${config.pollSeconds}s → ${config.dbPath}`);
state('connection', 'connecting');
client.start();
pusher?.start();
pruneOld();
