-- Long-term summaries, built on the website from `readings` (see src/lib/server/rollup.ts).
-- Tiers: raw readings ~30 days, 5-minute buckets ~2 years, hourly and daily kept indefinitely.
-- Columns must match BUCKET_AVG / BUCKET_MINMAX / DAILY_* in rollup.ts.

-- Bucket tables: ts = bucket start (epoch ms, UTC-aligned), samples = raw readings in it.
CREATE TABLE readings_5min (
  ts INTEGER PRIMARY KEY,
  samples INTEGER NOT NULL,
  p_pv_1 REAL, p_pv_2 REAL, p_pv REAL,
  p_charge REAL, p_discharge REAL,
  p_import REAL, p_export REAL,
  p_inv REAL, p_rec REAL, p_load REAL,
  soc REAL, v_bat REAL, v_grid REAL, t_inner REAL, t_bat REAL,
  soc_min REAL, soc_max REAL,
  p_pv_min REAL, p_pv_max REAL,
  p_load_min REAL, p_load_max REAL,
  p_import_min REAL, p_import_max REAL,
  p_export_min REAL, p_export_max REAL
) STRICT;

CREATE TABLE readings_1h (
  ts INTEGER PRIMARY KEY,
  samples INTEGER NOT NULL,
  p_pv_1 REAL, p_pv_2 REAL, p_pv REAL,
  p_charge REAL, p_discharge REAL,
  p_import REAL, p_export REAL,
  p_inv REAL, p_rec REAL, p_load REAL,
  soc REAL, v_bat REAL, v_grid REAL, t_inner REAL, t_bat REAL,
  soc_min REAL, soc_max REAL,
  p_pv_min REAL, p_pv_max REAL,
  p_load_min REAL, p_load_max REAL,
  p_import_min REAL, p_import_max REAL,
  p_export_min REAL, p_export_max REAL
) STRICT;

-- One row per local (Europe/London) day. Energy comes from the inverter's own counters:
-- e_*_day = the day counter's peak (kWh), e_*_all = lifetime counter at the end of the day (kWh).
CREATE TABLE readings_daily (
  day TEXT PRIMARY KEY,            -- YYYY-MM-DD, Europe/London
  ts INTEGER NOT NULL,             -- local midnight, epoch ms
  samples INTEGER NOT NULL,
  soc_min REAL, soc_max REAL,
  p_pv_max REAL, p_load_max REAL, p_import_max REAL, p_export_max REAL,
  t_inner_max REAL,
  e_pv_day_1 REAL, e_pv_day_2 REAL, e_inv_day REAL, e_rec_day REAL,
  e_chg_day REAL, e_dischg_day REAL, e_eps_day REAL, e_export_day REAL, e_import_day REAL,
  e_pv_all_1 REAL, e_pv_all_2 REAL, e_inv_all REAL, e_rec_all REAL,
  e_chg_all REAL, e_dischg_all REAL, e_export_all REAL, e_import_all REAL
) STRICT;

-- Rollup bookkeeping. dirty_from = oldest raw ts inserted since the last rollup.
CREATE TABLE maintenance_state (
  key   TEXT PRIMARY KEY,
  value INTEGER
) STRICT;
