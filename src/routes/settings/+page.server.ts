import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { serverConfig } from '#lib/server/config.ts';
import { listDevices, pushConfig } from '#lib/server/push.ts';

export const load: PageServerLoad = () => ({
  push: { publicKey: pushConfig()?.publicKey ?? null, devices: listDevices(getDb()) },
  sessionDays: serverConfig.sessionDays,
});
