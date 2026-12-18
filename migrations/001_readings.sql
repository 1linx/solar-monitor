-- Raw samples, one row per poll. Power in W, energy in kWh, voltage in V, temperature in °C.
-- ts is unix milliseconds (UTC). Columns from blocks 40/80 are NULL if that read failed.
-- PV1/PV2 are the inverter's MPPT inputs; which physical array is on which is config (PV1_ARRAY/PV2_ARRAY).
CREATE TABLE readings (
  ts               INTEGER PRIMARY KEY,
  status           INTEGER NOT NULL,
  -- PV
  v_pv_1           REAL,
  v_pv_2           REAL,
  p_pv_1           INTEGER NOT NULL,
  p_pv_2           INTEGER NOT NULL,
  p_pv             INTEGER NOT NULL,
  -- battery
  soc              INTEGER NOT NULL,
  soh              INTEGER NOT NULL,
  v_bat            REAL,
  p_charge         INTEGER NOT NULL,
  p_discharge      INTEGER NOT NULL,
  -- grid / inverter / load
  v_grid           REAL NOT NULL,
  f_grid           REAL NOT NULL,
  p_import         INTEGER NOT NULL,
  p_export         INTEGER NOT NULL,
  p_inv            INTEGER NOT NULL,
  p_rec            INTEGER NOT NULL,
  p_eps            INTEGER NOT NULL,
  p_load           INTEGER NOT NULL,   -- derived: p_inv + p_import - p_export - p_rec (reg 170 unsupported on this firmware)
  -- inverter daily counters (source of truth; reset at local midnight by the inverter)
  e_pv_day_1       REAL NOT NULL,
  e_pv_day_2       REAL NOT NULL,
  e_inv_day        REAL NOT NULL,
  e_rec_day        REAL NOT NULL,
  e_chg_day        REAL NOT NULL,
  e_dischg_day     REAL NOT NULL,
  e_eps_day        REAL NOT NULL,
  e_export_day     REAL NOT NULL,
  e_import_day     REAL NOT NULL,
  -- inverter lifetime counters
  e_pv_all_1       REAL,
  e_pv_all_2       REAL,
  e_inv_all        REAL,
  e_rec_all        REAL,
  e_chg_all        REAL,
  e_dischg_all     REAL,
  e_export_all     REAL,
  e_import_all     REAL,
  -- temperatures
  t_inner          INTEGER,
  t_rad_1          INTEGER,
  t_rad_2          INTEGER,
  t_bat            INTEGER,
  -- BMS
  bat_current      REAL,
  cell_v_max       REAL,
  cell_v_min       REAL,
  cell_t_max       REAL,
  cell_t_min       REAL,
  bat_cycles       INTEGER,
  -- status / faults
  internal_fault   INTEGER NOT NULL,
  fault_code       INTEGER,
  warning_code     INTEGER,
  bms_fault        INTEGER,
  bms_warning      INTEGER
) STRICT;

-- Collector health, so the UI can tell "no sun" from "collector down".
CREATE TABLE collector_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ts    INTEGER NOT NULL
) STRICT;
