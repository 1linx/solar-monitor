import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

function req(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
}

const ingestUrl = process.env.INGEST_URL?.trim() || null;
const ingestToken = process.env.INGEST_TOKEN?.trim() || null;
if (ingestUrl && !ingestToken) throw new Error('INGEST_URL is set but INGEST_TOKEN is not');
if (ingestUrl && !/^https:\/\//.test(ingestUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(ingestUrl)) {
  throw new Error('INGEST_URL must be https:// (plain http is only allowed for localhost testing)');
}

const enableWrites = process.env.ENABLE_WRITES?.trim() === 'true';
if (enableWrites && !process.env.LUX_INVERTER_SERIAL?.trim()) {
  throw new Error('ENABLE_WRITES=true needs LUX_INVERTER_SERIAL, so writes are addressed to your inverter');
}

export const config = {
  host: req('LUX_HOST'),
  port: Number(process.env.LUX_PORT ?? 8000),
  datalog: req('LUX_DATALOG'),
  inverter: process.env.LUX_INVERTER_SERIAL?.trim() || '0000000000',
  replyHeartbeats: process.env.LUX_REPLY_HEARTBEATS === 'true',
  pollSeconds: Math.max(5, Number(process.env.POLL_SECONDS ?? 10)),
  dbPath: process.env.COLLECTOR_DB_PATH ?? './data/collector.db',
  retentionDays: Number(process.env.COLLECTOR_RETENTION_DAYS ?? 30),
  ingestUrl,
  ingestToken,
  /** Grid-charge control (the only writes). Off unless ENABLE_WRITES=true in the collector's env. */
  enableWrites,
};
