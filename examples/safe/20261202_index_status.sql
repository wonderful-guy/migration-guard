-- Runs outside a transaction so CONCURRENTLY is allowed.
CREATE INDEX CONCURRENTLY IF NOT EXISTS payouts_status_idx ON payouts (status);
