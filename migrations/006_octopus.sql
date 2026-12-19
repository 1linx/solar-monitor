-- Octopus Energy data, fetched by the website (src/lib/server/octopus.ts) when OCTOPUS_API_KEY is set.

-- Smart-meter half-hours. ts = interval start (epoch ms). pence = kWh × the unit rate in force then
-- (cost for import, earnings for export); NULL until that rate is known.
CREATE TABLE octopus_halfhours (
  direction TEXT NOT NULL CHECK (direction IN ('import', 'export')),
  ts        INTEGER NOT NULL,
  kwh       REAL NOT NULL,
  pence     REAL,
  PRIMARY KEY (direction, ts)
) STRICT, WITHOUT ROWID;

-- Tariff prices, inc. VAT. kind 'unit' = p/kWh, 'standing' = p/day. valid_to NULL = still in force.
CREATE TABLE octopus_rates (
  direction   TEXT NOT NULL CHECK (direction IN ('import', 'export')),
  tariff_code TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('unit', 'standing')),
  valid_from  INTEGER NOT NULL,
  valid_to    INTEGER,
  pence       REAL NOT NULL,
  PRIMARY KEY (direction, tariff_code, kind, valid_from)
) STRICT, WITHOUT ROWID;

-- Octoplus / flexibility campaign events (free electricity sessions and the like).
CREATE TABLE octopus_events (
  code        TEXT PRIMARY KEY,
  campaign    TEXT NOT NULL,
  name        TEXT NOT NULL,
  start_at    INTEGER NOT NULL,
  end_at      INTEGER NOT NULL,
  participant INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
) STRICT;

-- Account details, tariffs, balance and sync status, as JSON values.
CREATE TABLE octopus_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ts    INTEGER NOT NULL
) STRICT;
