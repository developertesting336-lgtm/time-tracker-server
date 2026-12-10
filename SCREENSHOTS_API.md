# Screenshots API (`server/`)

All endpoints are mounted under `/api` and require `Authorization: Bearer <access_token>` (`requireAuth`) and PostgreSQL (returns `503` if running in memory-fallback mode).

---

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `SUPABASE_URL` | `""` | Supabase project URL for Storage REST API |
| `SUPABASE_SERVICE_ROLE_KEY` | `""` | Service role key for private bucket upload/sign/delete |
| `SCREENSHOT_BUCKET` | `""` | Private Supabase Storage bucket name |
| `SCREENSHOT_MAX_PER_USER` | `10` | Maximum stored screenshots per user |
| `SCREENSHOT_MAX_BYTES` | `512000` | Maximum JPEG upload size in bytes |
| `SCREENSHOT_RETENTION_DAYS` | `30` | Retention window used by `npm run purge-screenshots` |
| `SCREENSHOT_SIGNED_URL_TTL_SECONDS` | `120` | Signed URL TTL in seconds |
| `SCREENSHOT_CONSENT_VERSION` | `1` | Current consent version required for capture/requests |

---

## Settings & Consent

### `GET /api/screenshots/settings`
Returns the signed-in user's screenshot settings and consent status.
- **Auth:** Any authenticated user.
- **Response `200`:**
  ```json
  {
    "enabled": true,
    "interval_minutes": 10,
    "consent_version_required": 1,
    "consent_accepted": true
  }
  ```

### `POST /api/screenshots/consent`
Records one-time consent for the signed-in user at `SCREENSHOT_CONSENT_VERSION`.
- **Auth:** Any authenticated user.
- **Response `200`:**
  ```json
  {
    "consent_version": 1,
    "accepted": true,
    "accepted_at": "2026-11-30T08:00:00.000Z"
  }
  ```

### `PUT /api/admin/users/:id/screenshot-settings`
Enables/disables screenshots and optionally updates `interval_minutes` (`5..60`) for a user.
- **Auth:** `admin` only.
- **Body:** `{ "enabled": boolean, "interval_minutes"?: number }`
- **Response `200`:** `{ "settings": { user_id, enabled, interval_minutes, updated_by, updated_at } }`

---

## On-Demand Capture Requests

### `POST /api/screenshots/requests`
Creates an on-demand screenshot capture request (`expires_at = created_at + 2 minutes`). If an unexpired `pending` request already exists for that user, returns it (`200`, `deduplicated: true`) instead of creating a new one. Audits `request` in `screenshot_access_log`.
- **Auth:** `admin`, or `manager` for users in projects they manage (`403` otherwise).
- **Preconditions:** Target user must have `screenshot_settings.enabled === true` (`403 { "error": "disabled" }`) and `consent_accepted === true` (`403 { "error": "consent_required" }`).
- **Body:** `{ "user_id": "<uuid>" }`
- **Response `201` (or `200` with `deduplicated: true`):**
  ```json
  {
    "request": {
      "id": "<uuid>",
      "user_id": "<uuid>",
      "requested_by": "<uuid>",
      "status": "pending",
      "failure_reason": null,
      "created_at": "2026-11-30T08:00:00.000Z",
      "expires_at": "2026-11-30T08:02:00.000Z",
      "completed_at": null,
      "screenshot_id": null
    }
  }
  ```

### `GET /api/screenshots/requests/pending`
For the **signed-in desktop user only**. Marks any expired pending requests for that user as `expired` and returns their remaining pending, unexpired requests ordered by `created_at ASC`.
- **Auth:** Any authenticated user (scoped to `req.user.id`).
- **Response `200`:**
  ```json
  {
    "requests": [
      {
        "id": "<uuid>",
        "user_id": "<uuid>",
        "requested_by": "<uuid>",
        "status": "pending",
        "failure_reason": null,
        "created_at": "2026-11-30T08:00:00.000Z",
        "expires_at": "2026-11-30T08:02:00.000Z",
        "completed_at": null,
        "screenshot_id": null
      }
    ]
  }
  ```

### `GET /api/screenshots/requests/:id`
Polls the status of a specific capture request (`pending` | `completed` | `expired` | `failed`). Automatically transitions `pending` to `expired` if `expires_at <= NOW()`.
- **Auth:** Requester (`requested_by === req.user.id`), `admin`, or scoped `manager`.
- **Response `200`:** `{ "request": { ... } }`

### `POST /api/screenshots/requests/:id/fail`
Reports a desktop capture or upload failure for a `pending` request owned by the signed-in user.
- **Auth:** Target user (`user_id === req.user.id`; `404` otherwise). Idempotent on non-pending requests.
- **Body:**
  ```json
  {
    "reason": "locked_or_asleep | capture_failed | capture_timeout | upload_timeout | capture_empty | upload_rejected | entry_not_synced",
    "detail": { "status": 409, "code": "entry_not_open" }
  }
  ```
  (`detail` is optional; `code` is truncated to max 60 chars).
- **Response `200`:** `{ "request": { ... } }`

### `POST /api/screenshots/requests/:id/expire`
Marks a `pending` capture request as `expired`.
- **Auth:** Requester, `admin`, or scoped `manager`.
- **Response `200`:** `{ "request": { ... } }`

---

## Upload (with 10-Per-User Cap)

### `POST /api/screenshots/:id`
Uploads a raw `image/jpeg` screenshot for an open (`running` or `paused`) time entry, or a finalized time entry (excluding `deleted`, `cancelled`, `canceled`) when `ended_at >= started_at` and `captured_at` falls within `[started_at - 10m, ended_at + 10m]`, owned by the signed-in user. Wrapped in a PostgreSQL transaction with `pg_advisory_xact_lock` keyed on `user_id` to enforce `SCREENSHOT_MAX_PER_USER` concurrently.
- **Auth:** Signed-in user (owner of `entry_id`).
- **Headers / Query Params:**
  - `Content-Type: image/jpeg` (raw JPEG body, max `SCREENSHOT_MAX_BYTES`)
  - `entry_id` or `x-entry-id` (required UUID)
  - `captured_at` or `x-captured-at` (required ISO-8601 timestamp; clamped within `±10 min` of the valid entry window / `serverNow`, rejected with `400 invalid_captured_at` if invalid ISO or more than `10 min` outside)
  - `width` / `x-width` (optional positive int)
  - `height` / `x-height` (optional positive int)
  - `request_id` or `x-request-id` (optional UUID of a `screenshot_requests` row owned by `req.user.id`)
- **Behavior with `request_id`:**
  - On success (`201`): marks the `screenshot_requests` row `completed` with `screenshot_id` and `completed_at`.
  - When `count + 1 > SCREENSHOT_MAX_PER_USER`: rejects with `409` without storing the file, and marks the `screenshot_requests` row `failed` with `failure_reason = "LIMIT_REACHED"`.
- **Response `201`:** `{ "screenshot": { id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height, created_at } }`
- **Response `200` (idempotent retry):** `{ "screenshot": { ... }, "deduplicated": true }`
- **Response `409` (cap reached):**
  ```json
  {
    "code": "LIMIT_REACHED",
    "count": 10,
    "max": 10,
    "message": "Screenshot limit reached (10/10)"
  }
  ```

---

## Listing, Viewing & Download

### `GET /api/screenshots`
Lists screenshot metadata.
- **Auth:** `admin` (all), `manager` (users in managed projects), `employee` (own only).
- **Query:** `entry_id?`, `user_id?`, `from?`, `to?`, `limit?` (1..200, default 50), `offset?` (default 0).
- **Response `200`:** `{ from, to, total, limit, offset, items: [...] }`

### `GET /api/screenshots/:id/url`
Generates a short-lived signed URL for viewing and audits `url`.
- **Auth:** `admin`, owner, or scoped `manager`.
- **Response `200`:** `{ "url": "<signed_url>", "expires_in_seconds": 120 }`

### `GET /api/screenshots/:id/download`
Generates a short-lived signed URL with `download={username}_{YYYY-MM-DD}_{HH-mm}.jpg` (`Content-Disposition: attachment`) and audits `download`.
- **Auth:** `admin`, owner, or scoped `manager`.
- **Response `200`:** `{ "url": "<signed_url>", "filename": "user_2026-11-30_08-00.jpg", "expires_in_seconds": 120 }`

### `GET /api/screenshots/download-all?user_id=<uuid>`
Returns signed download URLs and deduplicated filenames for all screenshots of `user_id` so the client can download/zip them without buffering files through the API server. Audits `download_all` once for the batch.
- **Auth:** `admin`, owner, or scoped `manager`.
- **Response `200`:**
  ```json
  {
    "user_id": "<uuid>",
    "expires_in_seconds": 120,
    "items": [
      {
        "id": "<uuid>",
        "captured_at": "2026-11-30T08:00:00.000Z",
        "filename": "user_2026-11-30_08-00.jpg",
        "signed_url": "<signed_url>"
      }
    ]
  }
  ```

---

## Deletion

### `DELETE /api/screenshots/:id`
Deletes a single screenshot from storage and PostgreSQL, immediately freeing a cap slot. Audits `delete`.
- **Auth:** Owner or `admin` (`403` for managers/other users).
- **Response `200`:** `{ "success": true }`

### `DELETE /api/screenshots?user_id=<uuid>&ids=<uuid1,uuid2,...>` or `?user_id=<uuid>&oldest=<N>`
Bulk deletes either specific screenshot IDs or the `N` oldest screenshots (`1..200`) for `user_id`, auditing `delete` per deleted screenshot.
- **Auth:** Owner (`user_id === req.user.id`) or `admin` (`403` for managers/other users).
- **Response `200`:** `{ "success": true, "deleted_count": 2, "deleted_ids": ["<uuid1>", "<uuid2>"] }`
