-- Sessions now also end after a time without use. Everyone signs in again once,
-- because the cookie has a new name and the old sessions can no longer be used.

ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER;
DELETE FROM sessions;
