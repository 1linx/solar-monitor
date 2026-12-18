import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { migrate } from '../../../collector/db.ts';
import { serverConfig } from './config.ts';

// The web app's own database (on Scaleway). Filled only by /api/ingest from the collector.
let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;
  mkdirSync(dirname(serverConfig.dbPath), { recursive: true });
  db = new Database(serverConfig.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  migrate(db, join(process.cwd(), 'migrations'));
  return db;
}
