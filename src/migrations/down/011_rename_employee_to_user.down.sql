-- Down migration for v11 (rename_employee_to_user)
BEGIN;

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_default_password_role;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;

UPDATE users SET role = 'employee' WHERE role = 'user';

ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (role IN ('super_admin', 'admin', 'manager', 'employee'));

ALTER TABLE users ADD CONSTRAINT chk_users_default_password_role CHECK (
  (uses_default_password = false AND password_hash IS NOT NULL)
  OR (uses_default_password = true AND role = 'employee')
);

DELETE FROM schema_migrations WHERE version = 11;

COMMIT;
