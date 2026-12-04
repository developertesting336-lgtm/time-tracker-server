# Production Deployment Guide

This guide covers pre-deployment checks, PostgreSQL migrations (`v5`–`v11`), environment configuration, deployment ordering, smoke tests, and rollback procedures for the **Backend Sync Server** (`server/`) and **Desktop App** (`time-tracker/`).

---

## 1. Pre-Deploy Checklist

1. **Back up the production PostgreSQL database** (`pg_dump` or managed snapshot) before starting the server or running migrations.
2. **Verify environment variables** in `server/` and the desktop build pipeline (see Section 5). In particular:
   - `NODE_ENV=production`
   - `JWT_SECRET` is set and at least **32 characters** (`validateAuthConfig()` throws on startup otherwise).
   - `DATABASE_URL` points to production PostgreSQL (`ALLOW_MEMORY_FALLBACK` unset or `false`).
   - `ENABLE_SUPER_ADMIN=true` if Super Admin Console routes (`/api/admins/*`, `/api/super-admin/*`) should be mounted.
   - `MAIN_VITE_SERVER_URL` is set at desktop build time to the production `https://` API origin (packaged builds have no UI server-URL editor and default to empty if unset).
3. **Verify `schema_migrations` state** on production before deploying so you know which versions (`v5`–`v11`) will apply on startup.
4. **Ship server and desktop together** for the `employee` → `user` role rename: the server always returns `role: "user"` (while temporarily accepting `"employee"` on input/JWTs), so older desktop builds still expecting `"employee"` will misread server responses.

---

## 2. How Migrations Run & Transaction Safety

- **Execution timing:** Migrations run **automatically on server startup** inside `initDb()` (`server/src/db.ts` → `runMigrations(pool)` in `server/src/migrations/index.ts`) before `app.listen()`. There is no separate CLI migration script in `server/package.json`.
- **Concurrency & atomicity:**
  - `runMigrations()` acquires a PostgreSQL session advisory lock (`pg_advisory_lock(74829103)`) so concurrent instances wait instead of racing.
  - Each pending migration (`v1`–`v11`) executes inside its own `BEGIN ... COMMIT` transaction together with `INSERT INTO schema_migrations (version, name)`.
  - If a migration fails, `ROLLBACK` runs and the transaction is aborted—**a failed migration does not leave the database half-applied** (PostgreSQL rolls back DDL and DML together), and `initDb()` throws in `NODE_ENV=production` so the server refuses to start.

---

## 3. Migration Plan (`v5` to `v11`)

> Note: In `server/src/migrations/index.ts`, versions jump from `v4` (`input_buckets_and_rls`) to `v8` (`super_admin_and_audit`); `v5`–`v7` (reporting indexes and screenshots schema) were applied outside `MIGRATIONS` in earlier environments. Always inspect `schema_migrations` first.

| Version | Name | What It Does | Risk & Caveats |
| :--- | :--- | :--- | :--- |
| **v5–v7** | Reporting indexes / screenshots *(legacy external)* | Adds reporting indexes, `screenshots`, `screenshot_settings`, `screenshot_requests`, `screenshot_access_logs`. | **Low** if already applied; verify presence in `schema_migrations`. |
| **v8** | `super_admin_and_audit` | Widens `users_role_check` to include `'super_admin'`; adds `status`, `blocked_at`, `blocked_by`, `admin_id`, `scope_mode`; creates `admin_permissions` and `audit_logs` with RLS. | **Low** (additive columns with defaults + new tables). |
| **v9** | `cascade_block_marker` | Adds `users.cascade_blocked_by` + `idx_users_cascade_blocked_by`. | **Low** (nullable column + index). |
| **v10** | `default_password_and_remove_forced_change` | Creates `system_settings` (RLS); adds `users.uses_default_password`; drops `NOT NULL` on `users.password_hash`; sets `must_change_password = false` for all users; adds `chk_users_default_password_role`. | **Medium**: rewrites `must_change_password = false` on all existing rows; **rollback caveat:** `010_default_password.down.sql` will fail if any user was created with `password_hash IS NULL` after deploy. |
| **v11** | `rename_employee_to_user` | Drops `chk_users_default_password_role` and `users_role_check`; updates `UPDATE users SET role = 'user' WHERE role = 'employee'`; re-adds both constraints with `'user'`. | **Medium**: takes an `ACCESS EXCLUSIVE` lock on `users` briefly to swap constraints and update rows; breaks older desktop clients that hardcode `'employee'`. |

---

## 4. Deploy Order & Smoke Tests

### Deploy Order
1. **Take a full DB backup** of production PostgreSQL.
2. **Deploy and start the `server/`**:
   - Confirm startup logs show `[server:migrations] Applied migration v...` and `PostgreSQL schema verified successfully.`
   - If using `seed-super-admin` for initial bootstrap, run `npm --prefix server run seed:super-admin` with required env vars, then remove any temporary seed env vars.
3. **Publish / distribute the `time-tracker/` desktop build** built with `MAIN_VITE_SERVER_URL` pointing to the production API.
4. **Configure Super Admin Default Password** (if using blank-password user creation) via **Superadmin Console → Default Password**.

### Post-Deploy Smoke Tests
1. `GET /api/health` returns `200` with `"db": "postgres"`.
2. **Login & Persistent Session:** Log in as a `user`, `manager`, `admin`, and `super_admin`; confirm `user.role` is `'user'` (never `'employee'`), restart the desktop app, and confirm session restores silently without flashing `LoginPage`.
3. **Admin Panel Server-Side List:** Open Admin Dashboard → verify KPI cards load once, pagination/search/role/status filters update the table with dimmed rows + progress bar, and no `super_admin` appears.
4. **Default Password & Role Guards:** Confirm `admin` gets `403` on `/api/admins` and `PUT /api/admin/default-password`, while `super_admin` can set the default password and create a blank-password `user`.
5. **Audit Logs:** Open Super Admin → Audit Logs and confirm historical entries render without errors.
6. **Verify after deploy (Rate Limiting & `TRUST_PROXY`):** Log in with wrong passwords from two different networks (or two distinct client IPs) and confirm the per-IP / IP+email rate limits count separately rather than sharing one proxy IP bucket.

---

## 5. Environment Variables

### Server (`server/`)

| Variable | Required | Default | Purpose & Example |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | Yes (prod) | `development` | Set to `production` in prod (disables memory fallback, hides stack traces). |
| `PORT` | No | `3000` | HTTP listen port (e.g. `3000`). |
| `TRUST_PROXY` | No | `false` | Proxy hop count for Express `trust proxy` (`false` or `0` with no proxy, `1` behind one nginx/Caddy/platform load balancer, `2` with a CDN in front; never `true`). |
| `DATABASE_URL` | Yes (prod) | Localhost in dev | PostgreSQL connection string (`postgresql://user:pass@host:5432/db?sslmode=require`). |
| `TEST_DATABASE_URL` | Test only | — | Separate PostgreSQL database used only by Vitest integration tests. |
| `ALLOW_MEMORY_FALLBACK` | No | `false` | Dev/test only; keep `false`/unset in production. |
| `JWT_SECRET` | Yes | — | HMAC-SHA256 signing secret, **minimum 32 characters**. |
| `ACCESS_TOKEN_TTL` | No | `15m` | Access token lifetime (`15m`, `1h`, etc.). |
| `REFRESH_TOKEN_TTL_DAYS` | No | `30` | Refresh token lifetime in days. |
| `ENABLE_SUPER_ADMIN` | No | `false` | Set to `true` to mount `/api/admins/*` and `/api/super-admin/*`. |
| `SUPABASE_URL` | For screenshots | — | Supabase project URL for screenshot object storage. |
| `SUPABASE_SERVICE_ROLE_KEY` | For screenshots | — | Supabase service-role key for bucket uploads & signed URLs. |
| `SCREENSHOT_BUCKET` | For screenshots | — | Storage bucket name (e.g. `screenshots`). |
| `SCREENSHOT_MAX_BYTES` | No | `512000` | Max screenshot upload size in bytes. |
| `SCREENSHOT_SIGNED_URL_TTL_SECONDS` | No | `120` | Signed URL expiration in seconds. |
| `SCREENSHOT_CONSENT_VERSION` | No | `1` | Active screenshot consent version integer. |
| `SCREENSHOT_RETENTION_DAYS` | No | `30` | Screenshot retention period in days. |
| `SCREENSHOT_MAX_PER_USER` | No | `10` | Maximum stored screenshots per user. |

### Desktop Build (`time-tracker/`)

| Variable | Required | Default | Purpose & Example |
| :--- | :--- | :--- | :--- |
| `MAIN_VITE_SERVER_URL` | Yes (packaged) | `http://localhost:3000` (dev only) | Embedded at build time via `electron-vite` for the production API origin (e.g. `https://api.example.com`). Must use `https://` for non-localhost hosts. |
| `TIME_TRACKER_SERVER_URL` | No | — | Optional runtime fallback if `MAIN_VITE_SERVER_URL` was not set at build time. |

---

## 6. Rollback Steps

### Code Rollback
- Re-deploy the previous server release artifact and re-publish the previous desktop installer.

### Database Restore (Preferred for Production)
- Restore the pre-deploy `pg_dump` / snapshot taken in Step 1 if you need a guaranteed clean state, especially if new default-password users (with `password_hash IS NULL`) were created after `v10`/`v11`.

### Down Scripts & Caveats (`server/src/migrations/down/`)
Run down scripts manually against PostgreSQL inside their transaction **in reverse version order** (`011` → `010` → `009` → `008`) only if you cannot restore from snapshot:

- `011_rename_employee_to_user.down.sql`: Converts `role = 'user'` back to `'employee'` and restores `users_role_check` + `chk_users_default_password_role` with `'employee'`, then deletes `v11` from `schema_migrations`.
  - **Caveat:** Any newly issued access tokens carrying `role: 'user'` will no longer match `'employee'` unless the reverted server code accepts `'user'`.
- `010_default_password.down.sql`: Drops `chk_users_default_password_role`, `uses_default_password`, and `system_settings`, and restores `NOT NULL` on `users.password_hash`.
  - **Caveat:** **Will fail** on `ALTER COLUMN password_hash SET NOT NULL` if any user currently has `password_hash IS NULL` (i.e., users created with the shared default password). Backfill or delete those accounts first.
- `009_cascade_block.down.sql`: Drops `idx_users_cascade_blocked_by` and `users.cascade_blocked_by`.
  - **Caveat:** Loses cascade-block attribution for currently blocked users.
- `008_super_admin.down.sql`: Drops `audit_logs`, `admin_permissions`, `scope_mode`, `admin_id`, `blocked_by`, `blocked_at`, `status`, and removes `'super_admin'` from `users_role_check`.
  - **Caveat:** **Destructive**—deletes all `audit_logs` and `admin_permissions` data, and **fails** if any `super_admin` row still exists in `users`.
