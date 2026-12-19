import { describe, expect, it } from 'vitest';
import { crc16Modbus } from '../collector/lux/crc16.js';
import {
  DeviceFunction,
  FrameReader,
  decodeFrame,
  encodeHeartbeat,
  encodeReadRequest,
  encodeWriteSingle,
  registerWords,
  toHex,
} from '../collector/lux/packet.js';
import { decodeInputBlock0 } from '../collector/lux/registers.js';

// Golden on-wire frames copied verbatim from eg4-bridge tests/test_packet_tcp_frames/golden.rs
// (datalog "2222222222", inverter "5555555555").
const HEARTBEAT = [161, 26, 2, 0, 13, 0, 1, 193, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 0];
const READ_HOLD_REPLY = [
  161, 26, 2, 0, 37, 0, 1, 194, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 23, 0, 1, 3, 53, 53, 53, 53, 53, 53, 53,
  53, 53, 53, 12, 0, 6, 22, 6, 20, 5, 16, 57, 93, 135,
];
const READ_INPUTS_REPLY = [
  161, 26, 2, 0, 111, 0, 1, 194, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 97, 0, 1, 4, 53, 53, 53, 53, 53, 53, 53,
  53, 53, 53, 0, 0, 80, 32, 0, 0, 0, 0, 0, 0, 0, 250, 1, 77, 0, 0, 53, 0, 0, 0, 0, 0, 0, 128, 13, 0, 0, 114, 9, 0,
  16, 132, 0, 142, 19, 0, 0, 198, 13, 202, 5, 232, 3, 114, 9, 0, 10, 80, 112, 142, 19, 0, 0, 0, 0, 0, 0, 36, 15, 0,
  0, 0, 0, 0, 0, 91, 0, 83, 0, 87, 0, 114, 0, 0, 0, 1, 0, 102, 0, 174, 14, 183, 12, 71, 187,
];
const WRITE_SINGLE_REPLY = [
  161, 26, 2, 0, 32, 0, 1, 194, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 18, 0, 1, 6, 53, 53, 53, 53, 53, 53, 53,
  53, 53, 53, 66, 0, 100, 0, 73, 173,
];
const WRITE_MULTI_REPLY = [
  161, 26, 2, 0, 32, 0, 1, 194, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 18, 0, 1, 16, 53, 53, 53, 53, 53, 53, 53,
  53, 53, 53, 12, 0, 3, 0, 226, 187,
];

const u8 = (a: number[]) => new Uint8Array(a);

describe('crc16Modbus', () => {
  it('matches the CRC-16/MODBUS check value (eg4-bridge tests/test_crc16_modbus.rs)', () => {
    expect(crc16Modbus(new TextEncoder().encode('123456789'))).toBe(0x4b37);
  });

  it.each([[READ_HOLD_REPLY], [READ_INPUTS_REPLY], [WRITE_SINGLE_REPLY], [WRITE_MULTI_REPLY]])(
    'matches stored CRC on golden TranslatedData frame %#',
    (frame: number[]) => {
      const stored = frame[frame.length - 2]! | (frame[frame.length - 1]! << 8);
      expect(crc16Modbus(u8(frame.slice(20, -2)))).toBe(stored);
    },
  );
});

describe('decodeFrame', () => {
  it('decodes a heartbeat', () => {
    expect(decodeFrame(u8(HEARTBEAT))).toEqual({ kind: 'heartbeat', protocol: 2, datalog: '2222222222' });
  });

  it('decodes a read-hold reply', () => {
    const p = decodeFrame(u8(READ_HOLD_REPLY));
    expect(p.kind).toBe('translated');
    if (p.kind !== 'translated') return;
    expect(p.deviceFunction).toBe(DeviceFunction.ReadHold);
    expect(p.inverter).toBe('5555555555');
    expect(p.register).toBe(12);
    expect(p.values.length).toBe(6);
  });

  it('decodes a 40-register read-input reply', () => {
    const p = decodeFrame(u8(READ_INPUTS_REPLY));
    if (p.kind !== 'translated') throw new Error('expected translated');
    expect(p.deviceFunction).toBe(DeviceFunction.ReadInput);
    expect(p.register).toBe(0);
    expect(p.values.length).toBe(80);
  });

  it('decodes write single / multi replies (no length byte)', () => {
    const s = decodeFrame(u8(WRITE_SINGLE_REPLY));
    if (s.kind !== 'translated') throw new Error();
    expect(s.register).toBe(66);
    expect(registerWords(s.values)).toEqual([100]);
    const m = decodeFrame(u8(WRITE_MULTI_REPLY));
    if (m.kind !== 'translated') throw new Error();
    expect(m.register).toBe(12);
    expect(registerWords(m.values)).toEqual([3]);
  });

  it('rejects a corrupted CRC', () => {
    const bad = READ_INPUTS_REPLY.slice();
    bad[40] = bad[40]! ^ 0xff;
    expect(() => decodeFrame(u8(bad))).toThrow(/CRC mismatch/);
  });
});

describe('encode', () => {
  it('re-encodes the golden heartbeat byte-for-byte', () => {
    expect([...encodeHeartbeat('2222222222')]).toEqual(HEARTBEAT);
  });

  it('builds a read-input request matching the reference layout', () => {
    const f = encodeReadRequest({
      datalog: '2222222222',
      inverter: '5555555555',
      deviceFunction: DeviceFunction.ReadInput,
      register: 0,
      count: 40,
    });
    // header: A1 1A, protocol 1, length 32, 1, 0xC2, datalog
    expect([...f.slice(0, 8)]).toEqual([161, 26, 1, 0, 32, 0, 1, 194]);
    expect(f.length).toBe(38);
    // inner: data length 18, addr 0, fn 4, serial, reg 0, count 40
    expect([...f.slice(18, 36)]).toEqual([18, 0, 0, 4, ...Array(10).fill(53), 0, 0, 40, 0]);
    const crc = f[36]! | (f[37]! << 8);
    expect(crc).toBe(crc16Modbus(f.slice(20, 36)));
  });

  it('matches luxpower-ha-integration prepare_packet_for_read for the same inputs', () => {
    // Hand-assembled following lxp_request_builder.py field-by-field; CRC computed over [20:36].
    const body = [0, 4, ...new TextEncoder().encode('4434280298'), 40, 0, 40, 0];
    const crc = crc16Modbus(u8(body));
    const expected = [
      0xa1, 0x1a, 1, 0, 32, 0, 1, 194, ...new TextEncoder().encode('DG44302247'), 18, 0, ...body,
      crc & 0xff, crc >> 8,
    ];
    const f = encodeReadRequest({
      datalog: 'DG44302247',
      inverter: '4434280298',
      deviceFunction: DeviceFunction.ReadInput,
      register: 40,
      count: 40,
    });
    expect([...f]).toEqual(expected);
  });
});

describe('FrameReader', () => {
  it('reassembles split and coalesced frames and skips junk', () => {
    const r = new FrameReader();
    const stream = [0x00, 0xff, ...HEARTBEAT, ...READ_INPUTS_REPLY];
    const a = r.push(u8(stream.slice(0, 10)));
    const b = r.push(u8(stream.slice(10, 50)));
    const c = r.push(u8(stream.slice(50)));
    const frames = [...a.frames, ...b.frames, ...c.frames];
    expect(frames.map((f) => [...f])).toEqual([HEARTBEAT, READ_INPUTS_REPLY]);
    expect(a.discarded + b.discarded + c.discarded).toBe(2);
  });
});

describe('decodeInputBlock0', () => {
  it('decodes the golden read-input reply', () => {
    const p = decodeFrame(u8(READ_INPUTS_REPLY));
    if (p.kind !== 'translated') throw new Error();
    const d = decodeInputBlock0(registerWords(p.values));
    // A real overnight AC-charge snapshot: grid import feeds the rectifier, which charges the battery.
    expect(d.status).toBe(0x20);
    expect(d.status_text).toBe('AC Charge');
    expect(d.v_pv_1).toBeNull(); // raw 0 -> null (checked_div10)
    expect(d.v_bat).toBe(50.6); // 506
    expect(d.soc).toBe(77); // reg5 = 0x004D: low byte SOC, high byte SOH
    expect(d.soh).toBe(0);
    expect(d.p_charge).toBe(3456);
    expect(d.p_rec).toBe(3526);
    expect(d.p_to_user).toBe(3876);
    expect(d.v_ac_r).toBe(241.8); // 2418
    expect(d.f_ac).toBe(50.06); // 5006
    expect(d.pf).toBe(1);
    expect(d.e_to_user_day).toBe(10.2);
    expect(d.e_chg_day).toBe(8.7);
    expect(d.v_bus_1).toBe(375.8);
    expect(d.v_bus_2).toBe(325.5);
    expect(d.p_battery).toBe(3456);
    expect(d.p_grid).toBe(3876);
    expect(d.p_load_derived).toBe(350); // 0 + 3876 - 0 - 3526
  });
});

// Generated with luxpower-ha-integration classes/lxp_request_builder.py
// (prepare_packet_for_write / prepare_packet_for_read), datalog "AB12345678", inverter "1234567890".
describe('write requests (golden frames from the HA integration)', () => {
  const hex = (u: Uint8Array) => toHex(u).replace(/\s/g, '').toLowerCase();
  const ids = { datalog: 'AB12345678', inverter: '1234567890' };

  it('writes register 21 (function-enable bits)', () => {
    expect(hex(encodeWriteSingle({ ...ids, register: 21, value: 0x8680 }))).toBe(
      'a11a0100200001c241423132333435363738120000063132333435363738393015008086d5b9',
    );
  });

  it('writes a charge time (hour low byte, minute high byte)', () => {
    expect(hex(encodeWriteSingle({ ...ids, register: 68, value: 14 | (30 << 8) }))).toBe(
      'a11a0100200001c241423132333435363738120000063132333435363738393044000e1ea14f',
    );
  });

  it('reads holding registers 12-21', () => {
    expect(hex(encodeReadRequest({ ...ids, deviceFunction: DeviceFunction.ReadHold, register: 12, count: 10 }))).toBe(
      'a11a0100200001c24142313233343536373812000003313233343536373839300c000a00f124',
    );
  });

  it('rejects out-of-range values', () => {
    expect(() => encodeWriteSingle({ ...ids, register: 21, value: 0x10000 })).toThrow();
    expect(() => encodeWriteSingle({ ...ids, register: -1, value: 0 })).toThrow();
  });

  it('decodes the inverter echo of a write', () => {
    // The reply to a single write carries register + value with no length byte, in any protocol.
    const req = encodeWriteSingle({ ...ids, register: 67, value: 90 });
    const reply = new Uint8Array(req);
    reply[2] = 2; // inverters answer in a newer protocol
    const p = decodeFrame(reply);
    expect(p).toMatchObject({ kind: 'translated', deviceFunction: DeviceFunction.WriteSingle, register: 67 });
    if (p.kind === 'translated') expect(registerWords(p.values)).toEqual([90]);
  });
});
