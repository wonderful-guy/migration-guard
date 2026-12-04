-- The same change, done in steps that never block traffic.
SET lock_timeout = '5s';

ALTER TABLE payouts ADD COLUMN status text DEFAULT 'pending';
ALTER TABLE payouts ADD CONSTRAINT payouts_status_not_null CHECK (status IS NOT NULL) NOT VALID;

-- New tables are empty, so indexes and constraints on them are fine.
CREATE TABLE payout_events (
  id bigserial PRIMARY KEY,
  payout_id bigint NOT NULL REFERENCES payouts (id),
  status text NOT NULL
);
CREATE INDEX payout_events_payout_idx ON payout_events (payout_id);
