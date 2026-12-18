/**
 * One-shot diagnostic: connect to the dongle, read input registers 0..39 once, print everything.
 * Deliberately does NOT retry: if the dongle resets the connection we want to know about it.
 *
 *   npm run read-once                  # uses .env
 *   npm run read-once -- 192.168.1.50  # override LUX_HOST
 */
import net from 'node:net';
import { existsSync } from 'node:fs';
import {
  DeviceFunction,
  FrameReader,
  decodeFrame,
  encodeHeartbeat,
  encodeReadRequest,
  registerWords,
  toHex,
  type Packet,
} from '../collector/lux/packet.js';
import { decodeInputBlock0 } from '../collector/lux/registers.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const host = process.argv[2] ?? process.env.LUX_HOST;
const port = Number(process.env.LUX_PORT ?? 8000);
const datalog = process.env.LUX_DATALOG ?? '';
const serialFromEnv = (process.env.LUX_INVERTER_SERIAL ?? '').trim();
const inverter = serialFromEnv || '0000000000';
const replyHeartbeats = process.env.LUX_REPLY_HEARTBEATS === 'true';
const CONNECT_TIMEOUT_MS = 5000;
const REPLY_TIMEOUT_MS = 15000;

if (!host) fail('LUX_HOST not set (in .env or as first argument)');
if (datalog.length !== 10) fail(`LUX_DATALOG must be 10 characters, got "${datalog}"`);
if (!serialFromEnv) {
  console.warn('! LUX_INVERTER_SERIAL not set: sending 0000000000. The reply will tell us the real serial, if the dongle answers.');
}

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`;
const describe = (p: Packet) =>
  p.kind === 'heartbeat'
    ? `heartbeat (datalog ${p.datalog})`
    : p.kind === 'translated'
      ? `translated fn=0x${p.deviceFunction.toString(16)} reg=${p.register} n=${p.values.length / 2} inverter=${p.inverter} protocol=${p.protocol}`
      : `tcp_function=0x${p.tcpFunction.toString(16)} (unhandled)`;

console.log(`→ connecting to ${host}:${port} (datalog ${datalog}, inverter ${inverter})`);
const sock = net.createConnection({ host, port });
sock.setNoDelay(true);
let connectedAt = 0;
let gotData = false;
let done = false;

const connectTimer = setTimeout(() => {
  sock.destroy();
  fail(`no TCP connection after ${CONNECT_TIMEOUT_MS / 1000}s. Check the IP, that the dongle is on the LAN, and that port ${port} is open.`);
}, CONNECT_TIMEOUT_MS);

let replyTimer: NodeJS.Timeout | undefined;
const reader = new FrameReader();

sock.on('connect', () => {
  clearTimeout(connectTimer);
  connectedAt = Date.now();
  console.log(`${ts()} ✓ TCP connected`);
  const req = encodeReadRequest({
    datalog,
    inverter,
    deviceFunction: DeviceFunction.ReadInput,
    register: 0,
    count: 40,
  });
  console.log(`${ts()} TX read input 0..39: ${toHex(req)}`);
  sock.write(req);
  replyTimer = setTimeout(() => {
    console.error(
      `${ts()} ✗ no reply to the read within ${REPLY_TIMEOUT_MS / 1000}s` +
        (gotData ? ' (other frames did arrive, see above)' : ' and nothing else arrived either'),
    );
    sock.destroy();
    process.exit(2);
  }, REPLY_TIMEOUT_MS);
});

sock.on('data', (chunk: Buffer) => {
  gotData = true;
  const { frames, discarded } = reader.push(chunk);
  if (discarded) console.log(`${ts()} (discarded ${discarded} non-frame bytes)`);
  for (const frame of frames) {
    let p: Packet;
    try {
      p = decodeFrame(frame);
    } catch (e) {
      console.log(`${ts()} RX undecodable (${(e as Error).message}): ${toHex(frame)}`);
      continue;
    }
    console.log(`${ts()} RX ${describe(p)}\n        ${toHex(frame)}`);

    if (p.kind === 'heartbeat' && replyHeartbeats) {
      const hb = encodeHeartbeat(datalog);
      console.log(`${ts()} TX heartbeat reply: ${toHex(hb)}`);
      sock.write(hb);
    }

    if (p.kind === 'translated' && p.deviceFunction === DeviceFunction.ReadInputError) {
      console.error(`${ts()} ✗ inverter returned a read-input error (exception code ${registerWords(p.values)[0]})`);
    }

    if (
      p.kind === 'translated' &&
      p.deviceFunction === DeviceFunction.ReadInput &&
      p.register === 0 &&
      p.values.length >= 80
    ) {
      clearTimeout(replyTimer);
      done = true;
      report(p);
      sock.end();
    }
  }
});

sock.on('error', (err: NodeJS.ErrnoException) => {
  clearTimeout(connectTimer);
  clearTimeout(replyTimer);
  if (err.code === 'ECONNRESET') {
    const after = connectedAt ? `${((Date.now() - connectedAt) / 1000).toFixed(2)}s after connecting` : 'during connect';
    fail(
      `connection RESET by the dongle ${after}${gotData ? '' : ', before it sent any data'}.\n` +
        '  Some dongle firmware blocks local access on port 8000, or allows only one client at a time.\n' +
        '  Not retrying (as asked). Tell me what you see and we can decide what to do.',
    );
  }
  if (err.code === 'ECONNREFUSED') fail(`connection refused on ${host}:${port}: nothing is listening there.`);
  fail(`socket error: ${err.code ?? ''} ${err.message}`);
});

sock.on('close', () => {
  clearTimeout(replyTimer);
  if (!done && connectedAt) {
    fail(`connection closed by the dongle after ${((Date.now() - connectedAt) / 1000).toFixed(2)}s without a reply.`);
  }
});

function report(p: Extract<Packet, { kind: 'translated' }>) {
  const regs = registerWords(p.values);
  const d = decodeInputBlock0(regs);

  console.log(`\n=== Input registers 0..39 · inverter ${p.inverter} · datalog ${p.datalog} · protocol ${p.protocol} ===`);
  if (!serialFromEnv) console.log(`→ Your inverter serial looks like: ${p.inverter}  (set LUX_INVERTER_SERIAL to this)`);
  console.log('\nRaw words:');
  for (let i = 0; i < regs.length; i += 10) {
    console.log('  ' + regs.slice(i, i + 10).map((v, j) => `${String(i + j).padStart(2)}:${String(v).padStart(5)}`).join('  '));
  }

  const f = (v: number | null, unit: string, dp = 1) => (v === null ? '—' : `${v.toFixed(dp)} ${unit}`);
  const rows: [string, string][] = [
    ['Status', `${d.status_text} (0x${d.status.toString(16)})`],
    ['PV1', `${f(d.v_pv_1, 'V')}  ${d.p_pv_1} W  today ${d.e_pv_day_1} kWh`],
    ['PV2', `${f(d.v_pv_2, 'V')}  ${d.p_pv_2} W  today ${d.e_pv_day_2} kWh`],
    ['PV3', `${f(d.v_pv_3, 'V')}  ${d.p_pv_3} W  today ${d.e_pv_day_3} kWh`],
    ['PV total', `${d.p_pv} W  today ${d.e_pv_day} kWh`],
    ['Battery', `${f(d.v_bat, 'V')}  SOC ${d.soc}%  SOH ${d.soh}%`],
    ['Battery power', `charge ${d.p_charge} W  discharge ${d.p_discharge} W  (net ${d.p_battery > 0 ? '+' : ''}${d.p_battery} W)`],
    ['Battery today', `charged ${d.e_chg_day} kWh  discharged ${d.e_dischg_day} kWh`],
    ['Grid', `${d.v_ac_r.toFixed(1)} V  ${d.f_ac.toFixed(2)} Hz  PF ${d.pf.toFixed(3)}`],
    ['Grid power', `import ${d.p_to_user} W  export ${d.p_to_grid} W`],
    ['Grid today', `imported ${d.e_to_user_day} kWh  exported ${d.e_to_grid_day} kWh`],
    ['Inverter', `out ${d.p_inv} W  rectifier ${d.p_rec} W  ${d.i_inv_rms.toFixed(2)} A rms`],
    ['Inverter today', `out ${d.e_inv_day} kWh  rectifier ${d.e_rec_day} kWh`],
    ['Load (derived)', `${d.p_load_derived} W  = inv + import − export − rect  (reg 170 is the real one)`],
    ['EPS', `${d.v_eps_r.toFixed(1)} V  ${d.f_eps.toFixed(2)} Hz  ${d.p_eps} W  ${d.s_eps} VA  today ${d.e_eps_day} kWh`],
    ['Bus', `${d.v_bus_1.toFixed(1)} V / ${d.v_bus_2.toFixed(1)} V`],
    ['Internal fault', String(d.internal_fault)],
  ];
  console.log('\nDecoded:');
  for (const [k, v] of rows) console.log(`  ${k.padEnd(15)} ${v}`);
  console.log('\n(3-phase fields v_ac_s/t and v_eps_s/t are meaningless on a single-phase Lux 3600, so they are not shown.)');
}
