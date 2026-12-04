-- Down migration for v10 (default_password_and_remove_forced_change).
-- Any users with uses_default_password = true / NULL password_hash receive a random unusable hash
-- and will need a password reset before signing in.

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_default_password_role;

UPDATE users
SET password_hash = '!UNUSABLE_DEFAULT_PASSWORD_RESET_REQUIRED_' || gen_random_uuid()::text
WHERE password_hash IS NULL;

ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL;
ALTER TABLE users DROP COLUMN IF EXISTS uses_default_password;
DROP TABLE IF EXISTS system_settings;

DELETE FROM schema_migrations WHERE version = 10;
