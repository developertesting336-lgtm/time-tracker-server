-- Rollback script for Migration v8 (super_admin_and_audit)
-- Run manually inside a transaction if rolling back v8.

BEGIN;

DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS admin_permissions;

DROP INDEX IF EXISTS idx_users_status;
DROP INDEX IF EXISTS idx_users_admin_id;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_scope_mode_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;

ALTER TABLE users
  DROP COLUMN IF EXISTS scope_mode,
  DROP COLUMN IF EXISTS admin_id,
  DROP COLUMN IF EXISTS blocked_by,
  DROP COLUMN IF EXISTS blocked_at,
  DROP COLUMN IF EXISTS status;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'manager', 'employee'));

DELETE FROM schema_migrations WHERE version = 8;

COMMIT;
