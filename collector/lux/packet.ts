/**
 * LuxPower dongle TCP framing.
 *
 * Sources (cloned and read, not written from memory):
 *  - Outer header (send side): celsworth/lxp-bridge src/lxp/packet.rs `TcpFrameFactory::build`.
 *    NB: the current eg4-bridge `TcpFrameFactory::create_frame` (src/eg4/packet.rs ~L1449) omits the
 *    0xA1 0x1A header entirely and doesn't match its own decoder; we deliberately don't follow it.
 *  - TranslatedData encode: eg4-bridge src/eg4/packet.rs `impl PacketCommon for TranslatedData::bytes`
 *    (identical to celsworth's). Cross-checked byte-for-byte against luxpower-ha-integration
 *    classes/lxp_request_builder.py `prepare_packet_for_read`.
 *  - Decode: eg4-bridge src/eg4/packet_decoder.rs (framing) + packet.rs `TranslatedData::decode`,
 *    `has_value_length_byte`, `Heartbeat::decode`.
 *
 * Layout:
 *   [0..2]  0xA1 0x1A
 *   [2..4]  protocol (LE)
 *   [4..6]  length of everything after this field (LE) -> frame = 6 + length
 *   [6]     always 1
 *   [7]     tcp function
 *   [8..18] datalog serial (ASCII)
 *   [18..]  payload
 *
 * TranslatedData payload:
 *   [18..20] inner data length (LE, excludes CRC)
 *   [20]     address (0 = to inverter, 1 = from inverter)
 *   [21]     device function
 *   [22..32] inverter serial
 *   [32..34] start register (LE)
 *   then: request -> register count (LE u16) | reply -> [len byte if protocol != 1] + values
 *   last 2   CRC16/MODBUS over [20..len-2], LE
 */
import { crc16Modbus } from './crc16.js';

export const HEADER = [0xa1, 0x1a] as const;

export enum TcpFunction {
  Heartbeat = 0xc1,
  TranslatedData = 0xc2,
  ReadParam = 0xc3,
  WriteParam = 0xc4,
}

export enum DeviceFunction {
  ReadHold = 0x03,
  ReadInput = 0x04,
  WriteSingle = 0x06,
  WriteMulti = 0x10,
  ReadHoldError = 0x83,
  ReadInputError = 0x84,
  WriteSingleError = 0x86,
  WriteMultiError = 0x90,
}

export type HeartbeatPacket = {
  kind: 'heartbeat';
  protocol: number;
  datalog: string;
};

export type TranslatedDataPacket = {
  kind: 'translated';
  protocol: number;
  datalog: string;
  address: number;
  deviceFunction: number;
  inverter: string;
  register: number;
  /** Raw register bytes, little-endian u16 pairs. */
  values: Uint8Array;
};

export type OtherPacket = {
  kind: 'other';
  protocol: number;
  tcpFunction: number;
  datalog: string;
  raw: Uint8Array;
};

export type Packet = HeartbeatPacket | TranslatedDataPacket | OtherPacket;

function serialBytes(serial: string, what: string): Uint8Array {
  if (serial.length !== 10) throw new Error(`${what} must be exactly 10 characters, got "${serial}"`);
  return new TextEncoder().encode(serial);
}

const ascii = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

function buildFrame(protocol: number, tcpFunction: number, datalog: string, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(18 + payload.length);
  const dv = new DataView(frame.buffer);
  frame[0] = HEADER[0];
  frame[1] = HEADER[1];
  dv.setUint16(2, protocol, true);
  dv.setUint16(4, frame.length - 6, true);
  frame[6] = 1;
  frame[7] = tcpFunction;
  frame.set(serialBytes(datalog, 'datalog serial'), 8);
  frame.set(payload, 18);
  return frame;
}

/**
 * A translated-data request: address 0 (to inverter), device function, inverter serial,
 * register, then one u16 (the register count for reads, the value for a single write), CRC.
 * Layout from luxpower-ha-integration lxp_request_builder.py (prepare_packet_for_read / _write)
 * and lxp-bridge packet.rs (TranslatedData::bytes).
 */
function encodeTranslated(datalog: string, inverter: string, fn: DeviceFunction, register: number, word: number) {
  if (!Number.isInteger(register) || register < 0 || register > 0xffff) throw new Error(`bad register ${register}`);
  if (!Number.isInteger(word) || word < 0 || word > 0xffff) throw new Error(`bad 16-bit value ${word}`);
  // inner: len(2) addr(1) fn(1) serial(10) reg(2) word(2) = 18, then CRC(2)
  const data = new Uint8Array(20);
  const dv = new DataView(data.buffer);
  dv.setUint16(0, 18, true);
  data[2] = 0; // address: 0 = to inverter
  data[3] = fn;
  data.set(serialBytes(inverter, 'inverter serial'), 4);
  dv.setUint16(14, register, true);
  dv.setUint16(16, word, true);
  dv.setUint16(18, crc16Modbus(data.subarray(2, 18)), true);
  // Requests are protocol 1 (TranslatedData::protocol() returns 1 except for WriteMulti).
  return buildFrame(1, TcpFunction.TranslatedData, datalog, data);
}

/** Read `count` registers starting at `register` (function 0x03 hold / 0x04 input). */
export function encodeReadRequest(opts: {
  datalog: string;
  inverter: string;
  deviceFunction: DeviceFunction.ReadHold | DeviceFunction.ReadInput;
  register: number;
  count: number;
}): Uint8Array {
  if (opts.count < 1 || opts.count > 127) throw new Error('count must be 1..127');
  return encodeTranslated(opts.datalog, opts.inverter, opts.deviceFunction, opts.register, opts.count);
}

/** Write one holding register (function 0x06). The inverter replies echoing register and value. */
export function encodeWriteSingle(opts: { datalog: string; inverter: string; register: number; value: number }): Uint8Array {
  return encodeTranslated(opts.datalog, opts.inverter, DeviceFunction.WriteSingle, opts.register, opts.value);
}

/** Heartbeat reply: lxp-bridge echoes the received heartbeat (protocol 2, single 0 byte payload). */
export function encodeHeartbeat(datalog: string): Uint8Array {
  return buildFrame(2, TcpFunction.Heartbeat, datalog, new Uint8Array([0]));
}

function hasValueLengthByte(fromInverter: boolean, protocol: number, fn: number): boolean {
  const p1 = protocol === 1;
  switch (fn) {
    case DeviceFunction.ReadHold:
    case DeviceFunction.ReadInput:
      return !p1 && fromInverter;
    case DeviceFunction.WriteMulti:
      return !p1 && !fromInverter;
    default:
      return false;
  }
}

/** Decode one complete frame. Throws on malformed input. */
export function decodeFrame(frame: Uint8Array): Packet {
  if (frame.length < 18) throw new Error(`frame too short (${frame.length} bytes)`);
  if (frame[0] !== HEADER[0] || frame[1] !== HEADER[1]) throw new Error('bad frame prefix');
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const protocol = dv.getUint16(2, true);
  const declared = 6 + dv.getUint16(4, true);
  if (declared !== frame.length) throw new Error(`frame length mismatch: header says ${declared}, have ${frame.length}`);
  const tcpFunction = frame[7]!;
  const datalog = ascii(frame.subarray(8, 18));

  if (tcpFunction === TcpFunction.Heartbeat) {
    return { kind: 'heartbeat', protocol, datalog };
  }

  if (tcpFunction === TcpFunction.TranslatedData) {
    if (frame.length < 38) throw new Error(`TranslatedData too short (${frame.length} bytes)`);
    const data = frame.subarray(20, frame.length - 2);
    const stored = dv.getUint16(frame.length - 2, true);
    const calc = crc16Modbus(data);
    if (stored !== calc) {
      throw new Error(`CRC mismatch: stored 0x${stored.toString(16)}, calculated 0x${calc.toString(16)}`);
    }
    const address = data[0]!;
    const deviceFunction = data[1]!;
    const inverter = ascii(data.subarray(2, 12));
    const register = data[12]! | (data[13]! << 8);
    let offset = 14;
    let valueLen = 2;
    if (hasValueLengthByte(true, protocol, deviceFunction)) {
      valueLen = data[14]!;
      offset = 15;
    }
    const values = data.slice(offset);
    if (values.length !== valueLen) {
      throw new Error(`value length mismatch: got ${values.length}, expected ${valueLen}`);
    }
    return { kind: 'translated', protocol, datalog, address, deviceFunction, inverter, register, values };
  }

  return { kind: 'other', protocol, tcpFunction, datalog, raw: frame.slice() };
}

/** Values bytes -> array of u16 register values. */
export function registerWords(values: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < values.length; i += 2) out.push(values[i]! | (values[i + 1]! << 8));
  return out;
}

/**
 * Stream reassembler: TCP may split or coalesce frames. Feed it chunks, get whole frames back.
 * On garbage, resyncs to the next 0xA1 0x1A (as luxpower-ha-integration lxp_frame_reader.py does).
 */
export class FrameReader {
  private buf: Uint8Array = new Uint8Array(0);
  static readonly MAX_FRAME = 1024 + 6; // eg4-bridge packet_decoder.rs MAX_PACKET_SIZE

  push(chunk: Uint8Array): { frames: Uint8Array[]; discarded: number } {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    const frames: Uint8Array[] = [];
    let discarded = 0;
    for (;;) {
      const start = this.findHeader();
      if (start < 0) {
        // keep a trailing 0xA1 in case the 0x1A is in the next chunk
        const keep = this.buf.length && this.buf[this.buf.length - 1] === HEADER[0] ? 1 : 0;
        discarded += this.buf.length - keep;
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      if (start > 0) {
        discarded += start;
        this.buf = this.buf.slice(start);
      }
      if (this.buf.length < 6) break;
      const len = 6 + (this.buf[4]! | (this.buf[5]! << 8));
      if (len < 18 || len > FrameReader.MAX_FRAME) {
        // not a real header; skip past this prefix and keep searching
        discarded += 2;
        this.buf = this.buf.slice(2);
        continue;
      }
      if (this.buf.length < len) break;
      frames.push(this.buf.slice(0, len));
      this.buf = this.buf.slice(len);
    }
    return { frames, discarded };
  }

  private findHeader(): number {
    for (let i = 0; i + 1 < this.buf.length; i++) {
      if (this.buf[i] === HEADER[0] && this.buf[i + 1] === HEADER[1]) return i;
    }
    return -1;
  }
}

export const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex').replace(/(..)/g, '$1 ').trim();
