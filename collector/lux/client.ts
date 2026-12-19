/**
 * One persistent connection to the dongle.
 *
 * - Reconnects with exponential backoff + jitter (1 s → 60 s).
 * - Serialises requests: one read in flight at a time. The dongle handles concurrency badly.
 * - Matches replies on (device function, start register, length), because while LuxCloud is
 *   connected the dongle also forwards the cloud's replies to us (see NOTES.md).
 * - Optionally echoes heartbeats (LUX_REPLY_HEARTBEATS; only needed without LuxCloud).
 * - Logs repeated immediate resets loudly: that pattern means the firmware is refusing local clients.
 */
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { log } from '../log.js';
import {
  DeviceFunction,
  FrameReader,
  decodeFrame,
  encodeHeartbeat,
  encodeReadRequest,
  encodeWriteSingle,
  registerWords,
  toHex,
  type Packet,
  type TranslatedDataPacket,
} from './packet.js';

export type LuxClientOptions = {
  host: string;
  port: number;
  datalog: string;
  inverter: string;
  replyHeartbeats?: boolean;
  requestTimeoutMs?: number;
};

type Pending = {
  fn: number;
  register: number;
  count: number;
  resolve: (words: number[]) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  frame: Uint8Array;
};

const MIN_BACKOFF = 1_000;
const MAX_BACKOFF = 60_000;
const STABLE_AFTER_MS = 30_000;
const QUICK_CLOSE_MS = 3_000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;

export class LuxClient extends EventEmitter {
  private sock: net.Socket | null = null;
  private reader = new FrameReader();
  private queue: Pending[] = [];
  private inflight: Pending | null = null;
  private backoff = MIN_BACKOFF;
  private connectedAt = 0;
  private gotDataThisConnection = false;
  private quickCloses = 0;
  private consecutiveTimeouts = 0;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | undefined;
  connected = false;

  constructor(private opts: LuxClientOptions) {
    super();
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.failAll(new Error('client stopped'));
    this.sock?.destroy();
  }

  /** Read `count` registers. Resolves with u16 words. Rejects on timeout, error reply or disconnect. */
  read(fn: DeviceFunction.ReadInput | DeviceFunction.ReadHold, register: number, count: number): Promise<number[]> {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error('not connected'));
      const frame = encodeReadRequest({
        datalog: this.opts.datalog,
        inverter: this.opts.inverter,
        deviceFunction: fn,
        register,
        count,
      });
      this.queue.push({ fn, register, count, resolve, reject, frame });
      this.pump();
    });
  }

  /**
   * Write one holding register (0x06). Resolves once the inverter echoes the same register and
   * value; rejects on a different echo, an error reply, timeout or disconnect.
   */
  writeSingle(register: number, value: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error('not connected'));
      const frame = encodeWriteSingle({ datalog: this.opts.datalog, inverter: this.opts.inverter, register, value });
      this.queue.push({
        fn: DeviceFunction.WriteSingle,
        register,
        count: 1,
        resolve: (words) =>
          words[0] === value
            ? resolve()
            : reject(new Error(`write ${register}=${value}: inverter echoed ${words[0]}`)),
        reject,
        frame,
      });
      this.pump();
    });
  }

  private connect() {
    if (this.stopped) return;
    const { host, port } = this.opts;
    log.info(`lux: connecting to ${host}:${port}`);
    const sock = net.createConnection({ host, port });
    this.sock = sock;
    this.reader = new FrameReader();
    this.gotDataThisConnection = false;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);
    sock.setTimeout(10_000); // connect timeout; cleared once connected

    sock.on('connect', () => {
      sock.setTimeout(0);
      this.connected = true;
      this.connectedAt = Date.now();
      this.consecutiveTimeouts = 0;
      log.info('lux: connected');
      this.emit('connected');
      this.pump();
    });

    sock.on('timeout', () => {
      log.warn('lux: connect timed out');
      sock.destroy();
    });

    sock.on('data', (chunk: Buffer) => this.onData(chunk));

    sock.on('error', (err: NodeJS.ErrnoException) => {
      log.warn(`lux: socket error ${err.code ?? ''} ${err.message}`);
    });

    sock.on('close', () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.sock = null;
      const upFor = wasConnected ? Date.now() - this.connectedAt : 0;

      if (wasConnected && upFor < QUICK_CLOSE_MS && !this.gotDataThisConnection) {
        this.quickCloses++;
        if (this.quickCloses >= 3) {
          log.error(
            `lux: dongle has closed the connection immediately ${this.quickCloses} times in a row. ` +
              'Its firmware may be refusing local clients, or another client is connected.',
          );
        }
      } else if (upFor > STABLE_AFTER_MS) {
        this.quickCloses = 0;
        this.backoff = MIN_BACKOFF;
      }

      this.failAll(new Error('connection closed'));
      if (wasConnected) this.emit('disconnected');
      if (this.stopped) return;

      const delay = Math.round(this.backoff * (0.75 + Math.random() * 0.5));
      log.info(`lux: disconnected${wasConnected ? ` after ${(upFor / 1000).toFixed(1)}s` : ''}; retrying in ${(delay / 1000).toFixed(1)}s`);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private onData(chunk: Buffer) {
    this.gotDataThisConnection = true;
    const { frames, discarded } = this.reader.push(chunk);
    if (discarded) log.debug(`lux: discarded ${discarded} non-frame bytes`);
    for (const frame of frames) {
      if (log.isDebug()) log.debug(`lux: RX ${toHex(frame)}`);
      let p: Packet;
      try {
        p = decodeFrame(frame);
      } catch (e) {
        log.warn(`lux: undecodable frame (${(e as Error).message})`);
        continue;
      }
      this.handlePacket(p);
    }
  }

  private handlePacket(p: Packet) {
    if (p.kind === 'heartbeat') {
      log.debug('lux: heartbeat');
      if (this.opts.replyHeartbeats && this.sock) this.write(encodeHeartbeat(this.opts.datalog));
      return;
    }
    if (p.kind === 'translated') {
      const cur = this.inflight;
      if (cur && this.matches(cur, p)) {
        this.complete(cur);
        this.consecutiveTimeouts = 0;
        if ((p.deviceFunction & 0x80) !== 0) {
          cur.reject(new Error(`inverter error reply fn=0x${p.deviceFunction.toString(16)} code=${registerWords(p.values)[0]}`));
        } else {
          cur.resolve(registerWords(p.values));
        }
        return;
      }
      this.emit('unsolicited', p);
    }
  }

  private matches(req: Pending, p: TranslatedDataPacket) {
    if (p.register !== req.register) return false;
    if (p.deviceFunction === (req.fn | 0x80)) return true;
    return p.deviceFunction === req.fn && p.values.length === req.count * 2;
  }

  private pump() {
    if (this.inflight || !this.connected) return;
    const next = this.queue.shift();
    if (!next) return;
    this.inflight = next;
    next.timer = setTimeout(() => {
      this.complete(next);
      this.consecutiveTimeouts++;
      next.reject(
        new Error(
          next.fn === DeviceFunction.WriteSingle
            ? `timeout writing hold ${next.register}`
            : `timeout reading ${next.fn === DeviceFunction.ReadInput ? 'input' : 'hold'} ${next.register}+${next.count}`,
        ),
      );
      if (this.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
        log.warn(`lux: ${this.consecutiveTimeouts} consecutive timeouts; forcing reconnect`);
        this.consecutiveTimeouts = 0;
        this.sock?.destroy();
      }
    }, this.opts.requestTimeoutMs ?? 8_000);
    this.write(next.frame);
  }

  private complete(req: Pending) {
    clearTimeout(req.timer);
    if (this.inflight === req) this.inflight = null;
    // let the reply handler finish before sending the next one
    setImmediate(() => this.pump());
  }

  private write(frame: Uint8Array) {
    if (log.isDebug()) log.debug(`lux: TX ${toHex(frame)}`);
    this.sock?.write(frame);
  }

  private failAll(err: Error) {
    const all = [...(this.inflight ? [this.inflight] : []), ...this.queue];
    this.inflight = null;
    this.queue = [];
    for (const r of all) {
      clearTimeout(r.timer);
      r.reject(err);
    }
  }
}
