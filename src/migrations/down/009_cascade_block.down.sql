-- Rollback script for Migration v9 (cascade_block_marker)
-- Run manually inside a transaction if rolling back v9.

BEGIN;

DROP INDEX IF EXISTS idx_users_cascade_blocked_by;
ALTER TABLE users DROP COLUMN IF EXISTS cascade_blocked_by;
DELETE FROM schema_migrations WHERE version = 9;

COMMIT;
