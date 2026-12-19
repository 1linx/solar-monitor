-- Grid-charge control: the command queue and the permanent record of every charge.
-- source 'app' = a button press; 'collector' = something the collector did by itself (auto stop).
CREATE TABLE control_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  INTEGER NOT NULL,
  source      TEXT NOT NULL,      -- app | collector
  action      TEXT NOT NULL,      -- charge_start | charge_stop | auto_stop
  params      TEXT,               -- JSON, e.g. {"minutes":120,"targetSoc":100}
  status      TEXT NOT NULL,      -- pending | sent | done | failed | expired
  sent_at     INTEGER,
  finished_at INTEGER,
  message     TEXT,
  client_ip   TEXT
) STRICT;

CREATE INDEX control_log_status ON control_log (status, created_at);
