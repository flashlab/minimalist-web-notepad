ALTER TABLE shares ADD COLUMN token_tail TEXT;

ALTER TABLE shares ADD COLUMN last_used_ip TEXT;

-- The old append-only permission is now the editable read/write permission.
UPDATE shares SET permission = 'readwrite' WHERE permission = 'append';

-- Notes named temp* intentionally keep no revision history.
DELETE FROM revisions WHERE name GLOB 'temp*';

UPDATE notes
SET last_rev_id = NULL, last_rev_hash = NULL
WHERE name GLOB 'temp*';
