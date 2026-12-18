import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db.ts';

/** Unauthenticated liveness check for Docker / uptime monitors. Reveals no data. */
export const GET: RequestHandler = () => {
  getDb().prepare('SELECT 1').get();
  return new Response('ok', { headers: { 'cache-control': 'no-store' } });
};
