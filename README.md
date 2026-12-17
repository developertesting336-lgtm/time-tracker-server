# Time Tracker Server

## Integration Tests & Database Safety

The PostgreSQL integration tests in `test/postgres.test.ts` **wipe and recreate the entire `public` schema** (`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`) before running migrations.

Never point `TEST_DATABASE_URL` at a development, staging, or production database. Before wiping or migrating, `test/postgres.test.ts` enforces:

- `NODE_ENV` is not `production`
- `TEST_DATABASE_URL` is set in `.env.test` and does not match `DATABASE_URL` in `.env`
- `TEST_DATABASE_ALLOWED_HOST` is set in `.env.test` and matches the test connection host
- The target database name contains `"test"`
- `ALLOW_TEST_DB_WIPE=yes` is explicitly set

## Local Embedded Postgres Tests (`npm run test:pg`)

To run real-PostgreSQL tests locally without Docker or touching any shared Supabase database:

```bash
npm run test:pg
```

This starts an ephemeral `embedded-postgres` instance in `.tmp-pg-test/` (gitignored), creates `timetracker_test`, sets `TEST_DATABASE_URL`, runs `vitest` (defaulting to `test/leaveServiceUnit.test.ts`, or pass extra test paths as arguments), and stops/cleans up `.tmp-pg-test/` on exit or failure.
