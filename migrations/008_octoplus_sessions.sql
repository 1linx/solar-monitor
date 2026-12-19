-- Bookings and sign-ups from Octoplus Saving Sessions (Happy Hours, Power Ups, Saving Sessions) live in
-- octopus_events too. gone_at: no longer in the account's joined list (cancelled in the Octopus app).
ALTER TABLE octopus_events ADD COLUMN gone_at INTEGER;
