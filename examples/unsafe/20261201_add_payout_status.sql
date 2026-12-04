-- A migration that looks harmless and would take a production table down.
ALTER TABLE payouts ADD COLUMN status text NOT NULL;
CREATE INDEX payouts_status_idx ON payouts (status);
ALTER TABLE payouts ALTER COLUMN amount TYPE bigint;
ALTER TABLE payouts RENAME COLUMN account_id TO destination_id;
UPDATE payouts SET status = 'pending';
