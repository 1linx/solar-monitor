-- Joining Saving Sessions and booking Happy Hours from this site.
ALTER TABLE octopus_events ADD COLUMN ext_code TEXT;                         -- Octopus's event code (EVENT_…), needed to cancel
ALTER TABLE octopus_events ADD COLUMN auto_joined INTEGER NOT NULL DEFAULT 0; -- joined automatically by this site
ALTER TABLE octopus_events ADD COLUMN reminded_at INTEGER;                   -- "use less power" reminder sent
