-- Website-only auth bookkeeping (e.g. the last accepted TOTP step, to block code replay).
CREATE TABLE auth_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ts    INTEGER NOT NULL
) STRICT;
