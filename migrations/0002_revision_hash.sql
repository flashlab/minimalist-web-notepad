ALTER TABLE revisions ADD COLUMN rev_hash TEXT;

ALTER TABLE notes ADD COLUMN last_rev_hash TEXT;

-- Backfill existing rows with a 7-character lowercase hex revision id.
UPDATE revisions
SET rev_hash = lower(substr(hex(randomblob(8)), 1, 7))
WHERE rev_hash IS NULL;

CREATE UNIQUE INDEX idx_rev_name_hash ON revisions(name, rev_hash);

UPDATE notes
SET last_rev_hash = (
  SELECT r.rev_hash
  FROM revisions r
  WHERE r.name = notes.name
  ORDER BY r.id DESC
  LIMIT 1
);
