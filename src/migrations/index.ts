// Migrations are append-only: never edit a migration once committed.

import pg from 'pg'

export interface Migration {
  version: number
  name: string
  sql: string
}

const MIGRATION_LOCK_ID = 84729104

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE EXTENSION IF NOT EXISTS "pgcrypto";

      CREATE TABLE IF NOT EXISTS devices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        device_name VARCHAR(255) NOT NULL,
        platform VARCHAR(50),
        hostname VARCHAR(255),
        token_hash VARCHAR(255) NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS projects (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO projects (id, name)
      VALUES 
        ('proj_internal', 'Internal Tools'),
        ('proj_client_a', 'Client Project A'),
        ('proj_client_b', 'Client Project B')
      ON CONFLICT (id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS time_entries (
        id UUID PRIMARY KEY,
        device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
        project_id VARCHAR(64) REFERENCES projects(id) ON DELETE SET NULL,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ,
        duration_ms BIGINT NOT NULL DEFAULT 0,
        accumulated_ms BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(50) NOT NULL DEFAULT 'stopped',
        pause_reason VARCHAR(50),
        idle_seconds INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS activity_segments (
        id UUID PRIMARY KEY,
        entry_id UUID NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        app_name VARCHAR(255) NOT NULL,
        window_title TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `
  },
  {
    version: 2,
    name: 'auth_roles_and_rls',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'employee')),
        is_active BOOLEAN NOT NULL DEFAULT true,
        must_change_password BOOLEAN NOT NULL DEFAULT false,
        failed_login_count INT NOT NULL DEFAULT 0,
        locked_until TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

      ALTER TABLE devices ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_devices_user_id ON devices(user_id);

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        replaced_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id);

      ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_time_entries_user_id ON time_entries(user_id);

      ALTER TABLE users ENABLE ROW LEVEL SECURITY;
      ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
      ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
      ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
      ALTER TABLE time_entries ENABLE ROW LEVEL SECURITY;
      ALTER TABLE activity_segments ENABLE ROW LEVEL SECURITY;
      ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON users, refresh_tokens, devices, projects, time_entries, activity_segments, schema_migrations FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON users, refresh_tokens, devices, projects, time_entries, activity_segments, schema_migrations FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 3,
    name: 'projects_members_and_flags',
    sql: `
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS is_personal BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id);
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_personal_owner ON projects(owner_id) WHERE is_personal;

      CREATE TABLE IF NOT EXISTS project_members (
        project_id VARCHAR(64) REFERENCES projects(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        role_in_project TEXT NOT NULL DEFAULT 'member' CHECK (role_in_project IN ('member', 'manager')),
        added_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (project_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_project_members_user_id ON project_members(user_id);

      ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS original_project_id TEXT;
      ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS flag_reason TEXT;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'time_entries_flag_reason_check'
        ) THEN
          ALTER TABLE time_entries ADD CONSTRAINT time_entries_flag_reason_check
            CHECK (flag_reason IN ('unknown_project', 'not_assigned', 'archived', 'invalid_personal'));
        END IF;
      END $$;
      ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_time_entries_flagged_project ON time_entries(project_id) WHERE flag_reason IS NOT NULL;

      INSERT INTO projects (id, name, owner_id, is_personal, created_by)
      SELECT 'personal_' || u.id::text, 'Personal', u.id, true, u.id
      FROM users u
      ON CONFLICT (id) DO NOTHING;

      ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON project_members FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON project_members FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 4,
    name: 'input_buckets_and_rls',
    sql: `
      CREATE TABLE IF NOT EXISTS input_buckets (
        entry_id UUID NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        bucket_start TIMESTAMPTZ NOT NULL,
        user_id UUID REFERENCES users(id),
        key_count INT NOT NULL DEFAULT 0 CHECK (key_count >= 0),
        click_count INT NOT NULL DEFAULT 0 CHECK (click_count >= 0),
        mouse_active_seconds INT NOT NULL DEFAULT 0 CHECK (mouse_active_seconds BETWEEN 0 AND 3600),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (entry_id, bucket_start)
      );

      CREATE INDEX IF NOT EXISTS idx_input_buckets_user_id ON input_buckets(user_id);
      CREATE INDEX IF NOT EXISTS idx_input_buckets_user_bucket_start ON input_buckets(user_id, bucket_start);

      ALTER TABLE input_buckets ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON input_buckets FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON input_buckets FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 5,
    name: 'reporting_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_time_entries_started_at ON time_entries(started_at);
      CREATE INDEX IF NOT EXISTS idx_time_entries_project_started ON time_entries(project_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_time_entries_user_started ON time_entries(user_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_time_entries_open_status ON time_entries(status) WHERE status IN ('running', 'paused');
    `
  },
  {
    version: 6,
    name: 'screenshots_and_consent',
    sql: `
      CREATE TABLE IF NOT EXISTS screenshot_settings (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT false,
        interval_minutes INT NOT NULL DEFAULT 10 CHECK (interval_minutes BETWEEN 5 AND 60),
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS screenshot_consents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        consent_version INT NOT NULL,
        accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, consent_version)
      );

      CREATE TABLE IF NOT EXISTS screenshots (
        id UUID PRIMARY KEY,
        entry_id UUID NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        captured_at TIMESTAMPTZ NOT NULL,
        storage_path TEXT NOT NULL,
        size_bytes INT NOT NULL CHECK (size_bytes > 0),
        width INT CHECK (width IS NULL OR width > 0),
        height INT CHECK (height IS NULL OR height > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_screenshots_user_captured ON screenshots(user_id, captured_at);
      CREATE INDEX IF NOT EXISTS idx_screenshots_entry_id ON screenshots(entry_id);

      CREATE TABLE IF NOT EXISTS screenshot_access_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        screenshot_id UUID REFERENCES screenshots(id) ON DELETE SET NULL,
        viewer_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL CHECK (action IN ('url', 'delete')),
        at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE screenshot_settings ENABLE ROW LEVEL SECURITY;
      ALTER TABLE screenshot_consents ENABLE ROW LEVEL SECURITY;
      ALTER TABLE screenshots ENABLE ROW LEVEL SECURITY;
      ALTER TABLE screenshot_access_log ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON screenshot_settings, screenshot_consents, screenshots, screenshot_access_log FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON screenshot_settings, screenshot_consents, screenshots, screenshot_access_log FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 7,
    name: 'screenshot_requests_and_cap',
    sql: `
      CREATE TABLE IF NOT EXISTS screenshot_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'expired', 'failed')),
        failure_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 minutes'),
        completed_at TIMESTAMPTZ,
        screenshot_id UUID REFERENCES screenshots(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_screenshot_requests_user_status
        ON screenshot_requests(user_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_screenshot_requests_status_expires
        ON screenshot_requests(status, expires_at);

      ALTER TABLE screenshot_requests ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON screenshot_requests FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON screenshot_requests FROM authenticated;
        END IF;
      END $$;

      ALTER TABLE screenshot_access_log
        DROP CONSTRAINT IF EXISTS screenshot_access_log_action_check;
      ALTER TABLE screenshot_access_log
        ADD CONSTRAINT screenshot_access_log_action_check
        CHECK (action IN ('url', 'delete', 'download', 'download_all', 'request'));
      ALTER TABLE screenshot_access_log
        ADD COLUMN IF NOT EXISTS request_id UUID REFERENCES screenshot_requests(id) ON DELETE SET NULL;
    `
  },
  {
    version: 8,
    name: 'super_admin_and_audit',
    sql: `
      -- Allow super_admin in users.role
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users
        ADD CONSTRAINT users_role_check CHECK (role IN ('super_admin', 'admin', 'manager', 'employee'));

      -- Additive user status, blocking, admin assignment, and opt-in admin scoping
      ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
      ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('active', 'blocked'));

      ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_by UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_id UUID REFERENCES users(id) ON DELETE SET NULL;

      ALTER TABLE users ADD COLUMN IF NOT EXISTS scope_mode TEXT NOT NULL DEFAULT 'all';
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_scope_mode_check;
      ALTER TABLE users ADD CONSTRAINT users_scope_mode_check CHECK (scope_mode IN ('all', 'assigned'));

      CREATE INDEX IF NOT EXISTS idx_users_admin_id ON users(admin_id);
      CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

      -- Fine-grained permissions per admin
      CREATE TABLE IF NOT EXISTS admin_permissions (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        view_screenshots BOOLEAN NOT NULL DEFAULT true,
        create_users BOOLEAN NOT NULL DEFAULT true,
        export_reports BOOLEAN NOT NULL DEFAULT true,
        edit_projects BOOLEAN NOT NULL DEFAULT true,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Immutable audit log for Super Admin / Admin mutations
      CREATE TABLE IF NOT EXISTS audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_id ON audit_logs(actor_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs(target_type, target_id);

      ALTER TABLE admin_permissions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON admin_permissions, audit_logs FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON admin_permissions, audit_logs FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 9,
    name: 'cascade_block_marker',
    sql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS cascade_blocked_by UUID REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_users_cascade_blocked_by ON users(cascade_blocked_by);
    `
  },
  {
    version: 10,
    name: 'default_password_and_remove_forced_change',
    sql: `
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON system_settings FROM authenticated;
        END IF;
      END $$;

      ALTER TABLE users ADD COLUMN IF NOT EXISTS uses_default_password BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

      UPDATE users SET must_change_password = false WHERE must_change_password = true;

      ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_default_password_role;
      ALTER TABLE users ADD CONSTRAINT chk_users_default_password_role CHECK (
        (uses_default_password = false AND password_hash IS NOT NULL)
        OR (uses_default_password = true AND role = 'employee')
      );
    `
  },
  {
    version: 11,
    name: 'rename_employee_to_user',
    sql: `
      ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_default_password_role;
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;

      UPDATE users SET role = 'user' WHERE role = 'employee';

      ALTER TABLE users
        ADD CONSTRAINT users_role_check CHECK (role IN ('super_admin', 'admin', 'manager', 'user'));

      ALTER TABLE users ADD CONSTRAINT chk_users_default_password_role CHECK (
        (uses_default_password = false AND password_hash IS NOT NULL)
        OR (uses_default_password = true AND role = 'user')
      );
    `
  },
  {
    version: 13,
    name: 'task_based_time_tracking',
    sql: `
      CREATE TABLE IF NOT EXISTS tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        assignee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        estimated_seconds INTEGER NOT NULL DEFAULT 0 CHECK (estimated_seconds >= 0),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed')),
        completed_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status ON tasks(assignee_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

      ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON tasks FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON tasks FROM authenticated;
        END IF;
      END $$;

      ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS task_id UUID NULL REFERENCES tasks(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_time_entries_task_id ON time_entries(task_id);
    `
  },
  {
    version: 14,
    name: 'task_sessions',
    sql: `
      CREATE TABLE IF NOT EXISTS task_sessions (
        id UUID PRIMARY KEY,
        task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        time_entry_id UUID NULL,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ NOT NULL,
        active_seconds INTEGER NOT NULL CHECK (active_seconds >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_task_sessions_task_id ON task_sessions(task_id);
      CREATE INDEX IF NOT EXISTS idx_task_sessions_user_started ON task_sessions(user_id, started_at);

      ALTER TABLE task_sessions ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON task_sessions FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON task_sessions FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 15,
    name: 'attendance_schedules',
    sql: `
      CREATE TABLE IF NOT EXISTS attendance_schedules (
        id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        start_time TIME NOT NULL DEFAULT '09:00',
        end_time TIME NOT NULL DEFAULT '18:00',
        grace_minutes INT NOT NULL DEFAULT 15 CHECK (grace_minutes >= 0 AND grace_minutes <= 120),
        working_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}'
          CHECK (cardinality(working_days) BETWEEN 1 AND 7 AND working_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
        timezone TEXT NOT NULL DEFAULT 'UTC',
        standard_daily_minutes INT NOT NULL DEFAULT 480 CHECK (standard_daily_minutes >= 30 AND standard_daily_minutes <= 1440),
        min_entry_seconds INT NOT NULL DEFAULT 60 CHECK (min_entry_seconds >= 0 AND min_entry_seconds <= 3600),
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (start_time < end_time)
      );

      INSERT INTO attendance_schedules (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

      ALTER TABLE attendance_schedules ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON attendance_schedules FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON attendance_schedules FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 16,
    name: 'attendance_schedule_default_ist',
    sql: `
      ALTER TABLE attendance_schedules
        ALTER COLUMN timezone SET DEFAULT 'Asia/Kolkata';

      UPDATE attendance_schedules
      SET timezone = 'Asia/Kolkata'
      WHERE id = 1 AND timezone = 'UTC' AND updated_by IS NULL;
    `
  },
  {
    version: 17,
    name: 'activity_category_rules',
    // Note: runMigrations wraps each migration in a transaction, so CREATE INDEX (without CONCURRENTLY)
    // acquires a SHARE lock on activity_segments while building idx_activity_segments_entry_id.
    sql: `
      CREATE TABLE IF NOT EXISTS activity_category_rules (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        target_type TEXT NOT NULL CHECK (target_type IN ('app')),
        target_value TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('productive', 'neutral', 'unproductive')),
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (target_type, target_value)
      );

      CREATE INDEX IF NOT EXISTS idx_activity_segments_entry_id
        ON activity_segments(entry_id);

      ALTER TABLE activity_category_rules ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON activity_category_rules FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON activity_category_rules FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 18,
    name: 'leave_and_holidays',
    sql: `
      CREATE TABLE IF NOT EXISTS leave_types (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE CHECK (code IN ('casual', 'sick', 'paid', 'unpaid')),
        name TEXT NOT NULL,
        is_paid BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO leave_types (code, name, is_paid) VALUES
        ('casual', 'Casual Leave', true),
        ('sick', 'Sick Leave', true),
        ('paid', 'Paid Leave', true),
        ('unpaid', 'Unpaid Leave', false)
      ON CONFLICT (code) DO NOTHING;

      CREATE TABLE IF NOT EXISTS leave_policies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        leave_type_id UUID NOT NULL UNIQUE REFERENCES leave_types(id) ON DELETE CASCADE,
        yearly_quota NUMERIC(5,1) NOT NULL DEFAULT 0 CHECK (yearly_quota >= 0),
        allow_half_day BOOLEAN NOT NULL DEFAULT true,
        max_consecutive_days INT CHECK (max_consecutive_days IS NULL OR max_consecutive_days >= 1),
        min_notice_days INT NOT NULL DEFAULT 0 CHECK (min_notice_days >= 0),
        carry_forward_max NUMERIC(5,1) NOT NULL DEFAULT 0 CHECK (carry_forward_max >= 0),
        reason_required BOOLEAN NOT NULL DEFAULT true,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO leave_policies (
        leave_type_id, yearly_quota, allow_half_day, max_consecutive_days, min_notice_days, carry_forward_max, reason_required
      )
      SELECT
        lt.id,
        CASE lt.code
          WHEN 'casual' THEN 12.0
          WHEN 'sick' THEN 10.0
          WHEN 'paid' THEN 15.0
          ELSE 0.0
        END,
        true,
        NULL,
        0,
        CASE lt.code WHEN 'paid' THEN 5.0 ELSE 0.0 END,
        true
      FROM leave_types lt
      ON CONFLICT (leave_type_id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS leave_balances (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        leave_type_id UUID NOT NULL REFERENCES leave_types(id) ON DELETE CASCADE,
        year INT NOT NULL CHECK (year >= 2000 AND year <= 2100),
        allocated NUMERIC(5,1) NOT NULL DEFAULT 0 CHECK (allocated >= 0),
        carried_forward NUMERIC(5,1) NOT NULL DEFAULT 0 CHECK (carried_forward >= 0),
        adjustment NUMERIC(5,1) NOT NULL DEFAULT 0,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, leave_type_id, year)
      );

      CREATE INDEX IF NOT EXISTS idx_leave_balances_user_year
        ON leave_balances(user_id, year);

      CREATE TABLE IF NOT EXISTS leave_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        leave_type_id UUID NOT NULL REFERENCES leave_types(id) ON DELETE RESTRICT,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        start_half TEXT NOT NULL DEFAULT 'full' CHECK (start_half IN ('full', 'first_half', 'second_half')),
        end_half TEXT NOT NULL DEFAULT 'full' CHECK (end_half IN ('full', 'first_half', 'second_half')),
        total_days NUMERIC(4,1) NOT NULL CHECK (total_days > 0),
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
        reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMPTZ,
        review_note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (start_date <= end_date)
      );

      CREATE INDEX IF NOT EXISTS idx_leave_requests_user_status
        ON leave_requests(user_id, status, start_date);
      CREATE INDEX IF NOT EXISTS idx_leave_requests_status_created
        ON leave_requests(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS leave_request_days (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id UUID NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        leave_date DATE NOT NULL,
        day_fraction NUMERIC(2,1) NOT NULL CHECK (day_fraction IN (0.5, 1.0)),
        half_slot TEXT NOT NULL DEFAULT 'full' CHECK (half_slot IN ('full', 'first_half', 'second_half')),
        UNIQUE (request_id, leave_date)
      );

      CREATE INDEX IF NOT EXISTS idx_leave_request_days_user_date
        ON leave_request_days(user_id, leave_date);

      CREATE TABLE IF NOT EXISTS holidays (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        holiday_date DATE NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_holidays_date
        ON holidays(holiday_date);

      ALTER TABLE leave_types ENABLE ROW LEVEL SECURITY;
      ALTER TABLE leave_policies ENABLE ROW LEVEL SECURITY;
      ALTER TABLE leave_balances ENABLE ROW LEVEL SECURITY;
      ALTER TABLE leave_requests ENABLE ROW LEVEL SECURITY;
      ALTER TABLE leave_request_days ENABLE ROW LEVEL SECURITY;
      ALTER TABLE holidays ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON leave_types, leave_policies, leave_balances, leave_requests, leave_request_days, holidays FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON leave_types, leave_policies, leave_balances, leave_requests, leave_request_days, holidays FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 19,
    name: 'notifications',
    sql: `
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
        message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
        link TEXT,
        sender_id UUID REFERENCES users(id) ON DELETE SET NULL,
        sender_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        read_at TIMESTAMPTZ
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_user_created_id
        ON notifications(user_id, created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
        ON notifications(user_id)
        WHERE read_at IS NULL;

      ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE notifications FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE notifications FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 20,
    name: 'company_announcements',
    sql: `
      CREATE TABLE IF NOT EXISTS announcements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('general', 'policy', 'event', 'hr', 'achievement', 'maintenance')),
        is_pinned BOOLEAN NOT NULL DEFAULT false,
        is_important BOOLEAN NOT NULL DEFAULT false,
        audience_type TEXT NOT NULL CHECK (audience_type IN ('everyone', 'my_team', 'selected')),
        publish_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        notified_at TIMESTAMPTZ NULL,
        created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
        updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS announcement_audience_users (
        announcement_id UUID NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (announcement_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS announcement_reads (
        announcement_id UUID NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (announcement_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_announcements_publish_at
        ON announcements(publish_at DESC);

      CREATE INDEX IF NOT EXISTS idx_announcements_created_by
        ON announcements(created_by);

      CREATE INDEX IF NOT EXISTS idx_announcements_due_important
        ON announcements(publish_at)
        WHERE notified_at IS NULL AND is_important = true;

      CREATE INDEX IF NOT EXISTS idx_announcement_reads_user_id
        ON announcement_reads(user_id);

      CREATE INDEX IF NOT EXISTS idx_announcement_audience_users_user_id
        ON announcement_audience_users(user_id);

      ALTER TABLE announcements ENABLE ROW LEVEL SECURITY;
      ALTER TABLE announcement_audience_users ENABLE ROW LEVEL SECURITY;
      ALTER TABLE announcement_reads ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE announcements FROM anon;
          REVOKE ALL ON TABLE announcement_audience_users FROM anon;
          REVOKE ALL ON TABLE announcement_reads FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE announcements FROM authenticated;
          REVOKE ALL ON TABLE announcement_audience_users FROM authenticated;
          REVOKE ALL ON TABLE announcement_reads FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 22,
    name: 'slim_announcements_and_attachments',
    // Existing scheduled-but-unpublished rows (publish_at > now()) are kept intact so they become
    // immediately visible to everyone once publish_at and audience columns are dropped.
    sql: `
      DROP INDEX IF EXISTS idx_announcements_due_important;
      DROP INDEX IF EXISTS idx_announcements_publish_at;
      DROP INDEX IF EXISTS idx_announcement_audience_users_user_id;
      DROP TABLE IF EXISTS announcement_audience_users;

      ALTER TABLE IF EXISTS announcements
        DROP COLUMN IF EXISTS category,
        DROP COLUMN IF EXISTS is_pinned,
        DROP COLUMN IF EXISTS is_important,
        DROP COLUMN IF EXISTS audience_type,
        DROP COLUMN IF EXISTS publish_at,
        DROP COLUMN IF EXISTS notified_at;

      CREATE INDEX IF NOT EXISTS idx_announcements_created_at
        ON announcements(created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS announcement_attachments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        announcement_id UUID NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
        storage_path TEXT NOT NULL UNIQUE,
        position SMALLINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_announcement_attachments_announcement_id
        ON announcement_attachments(announcement_id, position);

      ALTER TABLE announcement_attachments ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE announcement_attachments FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE announcement_attachments FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 23,
    name: 'announcement_audience',
    sql: `
      ALTER TABLE IF EXISTS announcements
        ADD COLUMN IF NOT EXISTS audience_type TEXT NOT NULL DEFAULT 'all'
        CHECK (audience_type IN ('all', 'my_team', 'users'));

      CREATE TABLE IF NOT EXISTS announcement_audience_users (
        announcement_id UUID NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (announcement_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_announcement_audience_users_user_id
        ON announcement_audience_users(user_id);

      ALTER TABLE announcement_audience_users ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE announcement_audience_users FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE announcement_audience_users FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 24,
    name: 'meetings',
    sql: `
      CREATE TABLE IF NOT EXISTS meetings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        meet_url TEXT NOT NULL,
        start_at TIMESTAMPTZ NOT NULL,
        end_at TIMESTAMPTZ NOT NULL,
        audience_type TEXT NOT NULL CHECK (audience_type IN ('all', 'my_team', 'users')),
        status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
        created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK (end_at > start_at),
        CHECK (end_at - start_at <= interval '12 hours')
      );

      CREATE INDEX IF NOT EXISTS idx_meetings_start_at_id
        ON meetings(start_at, id);

      CREATE INDEX IF NOT EXISTS idx_meetings_created_by
        ON meetings(created_by);

      CREATE TABLE IF NOT EXISTS meeting_audience_users (
        meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (meeting_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_meeting_audience_users_user_id
        ON meeting_audience_users(user_id);

      ALTER TABLE meetings ENABLE ROW LEVEL SECURITY;
      ALTER TABLE meeting_audience_users ENABLE ROW LEVEL SECURITY;

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE meetings FROM anon;
          REVOKE ALL ON TABLE meeting_audience_users FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE meetings FROM authenticated;
          REVOKE ALL ON TABLE meeting_audience_users FROM authenticated;
        END IF;
      END $$;
    `
  },
  {
    version: 25,
    name: 'screenshots_nullable_entry_id',
    sql: `
      ALTER TABLE screenshots
        ALTER COLUMN entry_id DROP NOT NULL;
    `
  }
]

/**
 * Runs pending SQL migrations under a PostgreSQL advisory lock.
 * Each pending migration executes in its own transaction alongside its schema_migrations record.
 */
export async function runMigrations(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect()
  const appliedNow: number[] = []
  let lockAcquired = false

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID])
    lockAcquired = true

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `)

    const existingRes = await client.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC'
    )
    const appliedVersions = new Set(existingRes.rows.map((r) => r.version))

    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) {
        continue
      }

      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
          [migration.version, migration.name]
        )
        await client.query('COMMIT')
        appliedNow.push(migration.version)
        console.log(`[server:migrations] Applied migration v${migration.version} (${migration.name}).`)
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // ignore rollback error
        }
        throw err
      }
    }

    return appliedNow
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
      } catch {
        // ignore unlock error
      }
    }
    client.release()
  }
}
