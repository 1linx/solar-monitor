-- Planned grid charges for Octopus events. The website owns this list; the collector gets a copy
-- with every push and carries the charges out itself (so they run even if the internet is down).
CREATE TABLE schedule (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL,     -- free | low
  event_start  INTEGER NOT NULL,  -- epoch ms
  event_end    INTEGER NOT NULL,
  charge_start INTEGER NOT NULL,  -- the grid-charge window worked out from the event
  charge_end   INTEGER NOT NULL,
  status       TEXT NOT NULL,     -- scheduled | charging | done | missed | cancelled
  message      TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

CREATE INDEX schedule_status ON schedule (status, charge_end);
