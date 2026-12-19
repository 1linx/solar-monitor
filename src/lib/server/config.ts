import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

const PANEL_W = 405;
export const ARRAYS: Record<string, { panels: number; orientation: number; inclination: number }> = {
  A: { panels: 12, orientation: 18, inclination: 40 },
  B: { panels: 4, orientation: 110, inclination: 40 },
};

export const serverConfig = {
  dbPath: process.env.WEB_DB_PATH ?? './data/web.db',
  pv1Array: (process.env.PV1_ARRAY ?? 'A').toUpperCase(),
  pv2Array: (process.env.PV2_ARRAY ?? 'B').toUpperCase(),
  batteryKwh: Number(process.env.BATTERY_KWH ?? 6.4),
  ingestToken: process.env.INGEST_TOKEN?.trim() || null,
  passwordHash: process.env.APP_PASSWORD_HASH?.trim() || null,
  sessionSecret: process.env.SESSION_SECRET?.trim() || null,
  totpSecret: process.env.TOTP_SECRET?.trim().toUpperCase().replace(/\s/g, '') || null,
  sessionDays: Number(process.env.SESSION_DAYS ?? 30),
  octopusApiKey: process.env.OCTOPUS_API_KEY?.trim() || null,
  // Web Push (VAPID). Generate with `npm run vapid-keys`. The subject must be https: or mailto:;
  // it defaults to ORIGIN (Apple refuses localhost).
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY?.trim() || null,
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY?.trim() || null,
  vapidSubject: process.env.VAPID_SUBJECT?.trim() || process.env.ORIGIN?.trim() || null,
};

export function arrayInfo(key: string) {
  const a = ARRAYS[key] ?? { panels: 0, orientation: 0, inclination: 0 };
  const kwp = (a.panels * PANEL_W) / 1000;
  return { kwp, label: `Array ${key} · ${a.panels} panels · ${kwp.toFixed(2)} kWp` };
}
