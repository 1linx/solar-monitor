-- Phones and browsers that asked for push notifications (Web Push; one row per device).
CREATE TABLE push_subscriptions (
  endpoint    TEXT PRIMARY KEY,     -- the push service URL for this device (Apple, Google, Mozilla, Microsoft)
  p256dh      TEXT NOT NULL,        -- device public key (base64url): payloads are encrypted to it
  auth        TEXT NOT NULL,        -- device auth secret (base64url)
  label       TEXT,                 -- e.g. "iPhone", from the browser's user agent
  created_at  INTEGER NOT NULL,
  last_ok_at  INTEGER,
  last_error  TEXT
) STRICT;

-- New Octoplus events are added to the schedule automatically, once each.
ALTER TABLE octopus_events ADD COLUMN handled_at INTEGER;   -- when the sync first dealt with it
ALTER TABLE octopus_events ADD COLUMN auto_result TEXT;     -- scheduled | already | failed | past
ALTER TABLE octopus_events ADD COLUMN auto_message TEXT;    -- what was scheduled, or why it couldn't be
