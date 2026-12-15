# Architecture & Developer Guide: Desktop Time Tracker

Welcome! This guide explains how the **Time Tracker Desktop App** (`time-tracker/`) and its **Backend Sync Server** (`server/`) work from the ground up. It is written for beginners and new contributors—no prior Electron or systems-programming experience is assumed.

---

## 1. Big Picture: How the System Fits Together

The application is an **offline-first, multi-tier desktop time tracker** with team reporting, optional input-activity counts, and admin-controlled on-demand + automatic screenshot monitoring.

"Offline-first" means the desktop app **always works even without internet**: it saves your time entries, app activity, and keyboard/mouse counts locally in a SQLite database on your computer first, and syncs completed sessions to the backend server in the background whenever you are online.

```
+-----------------------------------------------------------------------------------+
|                                 1. REACT RENDERER                                 |
|   (`time-tracker/src/renderer/src/`) — Vite + React 19 + Tailwind CSS v4          |
|   - Sandboxed browser UI (NO direct Node.js, filesystem, or SQLite access)        |
|   - User views: Dashboard (Timer, Live Activity, Input Counts), Timeline           |
|   - Admin/Manager views: Team Overview, Projects, User Details, Screen Surveillance|
|   - Super Admin views: Superadmin Console, Admin Oversight, Audit Logs, Defaults  |
|   - Auth views: Login (two-panel), Account, AccountBlockedPage                    |
+------------------------------------------^----------------------------------------+
                                           |
                                  `window.api` (contextBridge)
                                           |
+------------------------------------------v----------------------------------------+
|                                2. PRELOAD BRIDGE                                  |
|   (`time-tracker/src/preload/index.ts` & `index.d.ts`)                            |
|   - Runs in Electron's isolated bridge between Chromium and Node.js               |
|   - Exposes ONLY typed, named functions on `window.api`                           |
|   - Translates calls into `ipcRenderer.invoke(...)` & `ipcRenderer.on(...)`       |
+------------------------------------------^----------------------------------------+
                                           |
                              IPC (ipcRenderer <-> ipcMain)
                                           |
+------------------------------------------v----------------------------------------+
|                             3. ELECTRON MAIN PROCESS                              |
|   (`time-tracker/src/main/`) — Node.js + OS APIs                                  |
|   - Single Source of Truth for Timer & Activity state machines                    |
|   - Local SQLite DB (`better-sqlite3`, WAL mode, `PRAGMA user_version` v9)        |
|   - Active Window Poller (`active-win`, generation counter, junk window filter)   |
|   - Power & Idle Monitor (`electron.powerMonitor`, 30s idle threshold)            |
|   - Input Tracker (`uiohook-napi` counts only — never logs keystrokes/text)       |
|   - Screenshot Monitor (`desktopCapturer` JPEG on-demand & auto + offline queue)|
|   - OS Token Security (`safeStorage` DPAPI / Keychain / Secret Service)           |
|   - Desktop Daemon (System Tray, close-to-tray, single-instance lock, auto-start) |
|   - Background Sync Worker (Exponential backoff with jitter + `onSyncSuccess`)    |
+------------------------------------------^----------------------------------------+
                                           |
                         HTTPS / JSON (Bearer JWT Auth)
                                           |
+------------------------------------------v----------------------------------------+
|                              4. BACKEND SYNC SERVER                               |
|   (`server/src/`) — Express.js + PostgreSQL + Zod                                 |
|   - Role-based REST API (`super_admin`, `admin`, `manager`, `user`)                |
|   - Auth: Argon2 password hashing, JWT access tokens, rotating refresh tokens     |
|   - Idempotent batch sync (`POST /api/sync/push` with `ON CONFLICT` upserts)      |
|   - Team & project reports, user management, and screenshot storage/signed URLs   |
|   - In-memory database fallback for local development without PostgreSQL          |
+-----------------------------------------------------------------------------------+
```

### Why 4 Separate Layers?

1. **React Renderer (`time-tracker/src/renderer/`):**
   Runs inside Chromium with `nodeIntegration: false` and `contextIsolation: true`. Even if a bug occurred in UI code, it cannot touch the filesystem, read OS tokens, or corrupt SQLite directly. It simply sends commands to the Main process and renders state snapshots pushed back to it.
2. **Preload Bridge (`time-tracker/src/preload/`):**
   Acts as a strict security checkpoint. Instead of giving React raw `ipcRenderer`, it exposes a curated `window.api` object (like `window.api.timer.start()` or `window.api.screenshots.download(id)`).
3. **Electron Main Process (`time-tracker/src/main/`):**
   The brain of the desktop app. It owns the SQLite database, calculates elapsed time, polls the OS for the active window, detects idle/lock/sleep, captures screenshots when requested, encrypts auth tokens, and keeps running in the system tray even when you close the window.
4. **Backend Sync Server (`server/src/`):**
   The central Express API backed by PostgreSQL. It stores users, projects, synced time entries, activity segments, input buckets, and screenshot metadata/files, and serves aggregated team reports to Admins and Managers.

---

## 2. Complete Project File Inventory

### Shared Utilities (`time-tracker/src/shared/`)
Pure TypeScript functions with zero Node/Electron dependencies so both Main and Renderer can reuse them:

| File | Purpose |
| :--- | :--- |
| `time-tracker/src/shared/timeUtils.ts` | Elapsed time math (`computeLiveElapsedSeconds`), duration formatting, and epoch time helpers. |
| `time-tracker/src/shared/recoveryUtils.ts` | Crash-recovery decision logic (`evaluateRecoveryState`) for unclosed timer sessions on app restart. |
| `time-tracker/src/shared/activityUtils.ts` | Window-title sanitization, OS app-name normalization, junk-window filtering, and the 2-second minimum focus rule. |
| `time-tracker/src/shared/analyticsUtils.ts` | Analytics date presets (`7d`/`30d`/`this_month`/`custom`), 92-day validation, duration/score formatting, and comparison picker helpers. |
| `time-tracker/src/shared/anomalyFormatUtils.ts` | Plain-language anomaly titles/meanings, severity badge mapping, `Xh Ym` comparison text, and timezone-aware date formatting. |
| `time-tracker/src/shared/attendanceFormat.ts` | Timezone-aware attendance formatting, status badges, and timezone dropdown helpers. |
| `time-tracker/src/shared/ipcErrorUtils.ts` | `getIpcErrorMessage` helper stripping Electron's `"Error invoking remote method ..."` prefix. |

### Electron Main Process (`time-tracker/src/main/`)

| File | Purpose |
| :--- | :--- |
| `time-tracker/src/main/index.ts` | App bootstrap, single-instance lock, CSP setup, IPC handler registration (`handleIpc`), and service startup/shutdown. |
| `time-tracker/src/main/ipcHelper.ts` | Standardized `handleIpc` wrapper for safe IPC error logging and serialization. |
| `time-tracker/src/main/safeSend.ts` | Safe `broadcastToWindows` helper so destroyed windows never crash IPC broadcasts. |
| `time-tracker/src/main/logger.ts` | Structured logging (`logInfo`, `logWarn`, `logError`, `logErrorThrottled`). |
| `time-tracker/src/main/constants.ts` | Fixed system constants (`IDLE_THRESHOLD_SECONDS = 30`). |
| `time-tracker/src/main/db.ts` | SQLite setup (`better-sqlite3`, WAL mode), versioned migrations (`PRAGMA user_version = 9`), and queries (including `offline_screenshots`). |
| `time-tracker/src/main/timerService.ts` | Single source of truth for timer state (`running`, `paused`, `stopped`), 5-second heartbeats, and pause back-dating. |
| `time-tracker/src/main/activityPoller.ts` | 2.5-second active window poller (`active-win`), generation counters, and 500ms debounced timeline notifications. |
| `time-tracker/src/main/services/presence.ts` | `powerMonitor` idle polling (1s interval), screen lock/unlock, and system suspend/resume handlers. |
| `time-tracker/src/main/services/inputTracker.ts` | Opt-in keyboard/mouse **counts** tracker using `uiohook-napi` (never stores characters or coordinates). |
| `time-tracker/src/main/services/screenshotService.ts` | Polls pending capture commands, runs automatic 5–10 min captures (6/hr cap), encrypts/queues offline automatic screenshots, and uploads/lists/deletes/downloads JPEGs. |
| `time-tracker/src/main/auth.ts` | Email/password login, persistent `safeStorage` session restore on launch (non-blocking), JWT refresh rotation, and build-time server URL (`MAIN_VITE_SERVER_URL`). |
| `time-tracker/src/main/tokenStorage.ts` | Encrypts/decrypts refresh tokens (`safeStorage` file in `userData` with one-time SQLite migration; session-only fallback if encryption is unavailable). |
| `time-tracker/src/main/syncWorker.ts` | Pushes closed `time_entries`, `activity_segments`, and `input_buckets` to `POST /api/sync/push` with exponential backoff + jitter, `runFreshSync`, and `onSyncSuccess` hooks. |
| `time-tracker/src/main/projectsService.ts` | Fetches and caches user projects from the server (`GET /api/projects`). |
| `time-tracker/src/main/reportsService.ts` | Main-process client for Admin/Manager report endpoints (`/api/reports/*`). |
| `time-tracker/src/main/usersService.ts` | Main-process client for Admin user management (`/api/users/*`, `/api/admins/users`, and default-password status/update). |
| `time-tracker/src/main/superAdminService.ts` | Main-process client for Super Admin console (`/api/super-admin/*`, `/api/admins/*`). |
| `time-tracker/src/main/services/attendanceService.ts` | Main-process client for Attendance Management (`/api/attendance/*`). |
| `time-tracker/src/main/services/analyticsService.ts` | Main-process client for Advanced Admin Analytics (`/api/analytics/*`). |
| `time-tracker/src/main/services/managementReportService.ts` & `managementReportHtml.ts` | Main-process client for `/api/analytics/management-report` and escaped-HTML + `webContents.printToPDF` PDF export. |
| `time-tracker/src/main/services/aiService.ts` | Main-process client for `/api/ai/*` (`daily-summary`, `app-category-suggestions`, `anomalies/explain`, `analytics/query`). |
| `time-tracker/src/main/windowManager.ts` | Creates `BrowserWindow`, enforces dark background, handles close-to-tray, and sizes window by user role. |
| `time-tracker/src/main/tray.ts` | System tray icon, live timer tooltip, context menu, and quit handling. |
| `time-tracker/src/main/autoStart.ts` | Configures OS login auto-start (`--hidden` flag). |
| `time-tracker/src/main/idleService.ts` | Backward-compatibility re-export facade. |

### Preload Bridge (`time-tracker/src/preload/`)

| File | Purpose |
| :--- | :--- |
| `time-tracker/src/preload/index.ts` | Exposes `window.api` (`timer`, `activity`, `system`, `projects`, `entries`, `auth`, `sync`, `input`, `reports`, `users`, `screenshots`, `tasks`, `projectsAdmin`, `attendance`, `analytics`, `ai`, `diagnostics`) via `contextBridge`. |
| `time-tracker/src/preload/index.d.ts` | TypeScript declarations for `Window.api` and all shared DTO types. |

### React Renderer (`time-tracker/src/renderer/src/`)

| File / Folder | Purpose |
| :--- | :--- |
| `main.tsx` | React root mount, `ErrorBoundary`, and `ToastProvider`. |
| `App.tsx` | Central UI state hub, IPC event subscriptions, 1s display ticker, auth gating (`LoginPage`, `MustChangePasswordPage`), and role-based routing. |
| `assets/styles/tokens.css` & `globals.css` | Dark-theme CSS variables (`--bg-app`, `--color-success`, etc.), typography, and custom thin scrollbars. |
| `components/layout/AppShell.tsx` & `TopBar.tsx` | Responsive layout wrapper, sticky top navigation, and cloud sync status pill. |
| `pages/DashboardPage.tsx` | Employee dashboard: `HeroTimerCard`, `LiveActivityCard`, `InputActivityCard`, and today's entries. |
| `pages/TimelinePage.tsx` | Chronological activity timeline with 2-second noise filtering. |
| `pages/AccountPage.tsx` | Account info, server URL settings, password change, and sync status. |
| `pages/LoginPage.tsx` & `AccountBlockedPage.tsx` | Two-panel login screen (no Advanced URL editor) and blocked-account notice screen. |
| `pages/dashboard/OverviewView.tsx`, `ProjectsManageView.tsx`, `TasksView.tsx` | Admin/Manager dashboard views using server-side search/filter/pagination, KPI summary cards, project CRUD/members/breakdown, and task management. |
| `pages/dashboard/AttendanceView.tsx` & `AttendanceDetailDrawer.tsx` | Admin Attendance sub-tab (`Daily`, `Monthly`, `Alerts`, `Schedule`) and right-side employee detail drawer with on-demand AI Daily Summary. |
| `pages/dashboard/AnalyticsView.tsx` | Admin Analytics sub-tab (`Productivity`, `Workload`, `Overtime`, `Comparison`, `Weekly`, `Monthly`, `Apps`, `Anomalies`). |
| `pages/dashboard/AskAiView.tsx` | Dedicated `"Ask AI"` page (`super_admin`/`admin`) for Natural Language Analytics (`ai:nlAnalyticsQuery`). |
| `pages/dashboard/ReportsView.tsx` | Dedicated `"Reports"` page (`super_admin`/`admin`) for deterministic Management Reports with Markdown and PDF export. |
| `pages/superadmin/SuperAdminDashboard.tsx` & `SuperAdminModals.tsx` | Superadmin Control Center: admin oversight, cascade blocking, self-edit, default password management, and Audit Logs viewer. |
| `pages/dashboard/ScreenshotModal.tsx` | Screen Surveillance modal: large preview, fullscreen overlay, horizontal thumbnail strip, capture, single/all delete, and download. |
| `pages/dashboard/UserDetailsModal.tsx`, `CreateUserModal.tsx`, `EditUserModal.tsx`, `DeactivateUserModal.tsx` | Admin/Manager modals for inspecting user sessions and managing team accounts. |
| `components/ui/` | Reusable primitives: `Badge`, `Button`, `Card`, `Input`, `Modal`, `Skeleton`, `Toast`. |

### Backend Server (`server/src/`)

| File | Purpose |
| :--- | :--- |
| `server/src/index.ts` | Loads config, initializes PostgreSQL/migrations (or in-memory fallback), and starts the HTTP server. |
| `server/src/app.ts` | Express app factory: request logging, CORS, 10MB JSON limit, `/api/health`, and router mounting. |
| `server/src/config.ts` | Environment configuration (port, JWT secrets, screenshot size/count/TTL limits). |
| `server/src/db.ts` | PostgreSQL pool, query helpers, and in-memory fallback store. |
| `server/src/migrations/index.ts` | Advisory-locked PostgreSQL schema migrations (`schema_migrations`). |
| `server/src/types.ts` | Zod schemas for validating request payloads and query params. |
| `server/src/middleware/auth.ts` | `requireAuth` (JWT verification) and `requireRole(...)` authorization middleware. |
| `server/src/middleware/errorHandlers.ts` | Request logger, 404 handler, and global error handler. |
| `server/src/routes/authRoutes.ts` | `/api/auth/login`, `/refresh`, `/logout`, `/me`, `/change-password`, `/verify`. |
| `server/src/routes/syncRoutes.ts` | `/api/sync/push` for idempotent ingestion of entries, segments, and input buckets. |
| `server/src/routes/entriesRoutes.ts` | `/api/entries` read endpoints. |
| `server/src/routes/projectsRoutes.ts` | `/api/projects` listing and management. |
| `server/src/routes/usersRoutes.ts` | `/api/users` admin user CRUD, `/api/admins/users` server-side paginated list (`requireRole('admin')`), and `super_admin`-only `/api/admin/default-password*`. |
| `server/src/routes/adminsRoutes.ts` & `superAdminRoutes.ts` | `super_admin`-only (`requireExactRole('super_admin')`) admin management, cascade block/unblock, audit logs, and self-edit (`/api/super-admin/me*`). |
| `server/src/routes/reportsRoutes.ts` | `/api/reports/*` summary, by-user, by-project, by-day, and user-details queries. |
| `server/src/routes/screenshotsRoutes.ts` | `/api/screenshots/*` settings, consent, capture requests, JPEG upload, signed URLs, download, and single/bulk delete. |
| `server/src/routes/attendanceRoutes.ts`, `analyticsRoutes.ts`, `aiRoutes.ts`, `activityCategoryRoutes.ts` | `/api/attendance/*`, `/api/analytics/*` (including `/analytics/apps`), `/api/ai/*` (Daily Summary & App Classification), and `/api/activity/*` category rules. |
| `server/src/constants/browserApps.ts` & `anomalyThresholds.ts` | Normalized browser process set (`BROWSER_APPS`) and centralized anomaly detection thresholds (`ANOMALY_*`). |
| `server/src/services/authService.ts`, `reportsService.ts`, `screenshotsService.ts`, `screenshotStorage.ts`, `superAdminService.ts`, `attendanceService.ts`, `analyticsService.ts`, `analyticsAnomalyService.ts`, `anomalyStats.ts`, `managementReportService.ts`, `aiProvider.ts`, `aiDailySummaryService.ts`, `aiAppClassificationService.ts`, `aiAnomalyExplainService.ts`, `nlAnalyticsService.ts`, `activityCategoryService.ts` | Server business logic, shared user/stats listing, audit logging, cascade blocking, Supabase/local screenshot storage, attendance/analytics/anomaly/report queries, Gemini provider + per-feature quota, and AI features. |

---

## 3. Database Architecture (Local SQLite vs. Server PostgreSQL)

### Local SQLite (`time-tracker/src/main/db.ts`)
- Stored on the user's machine in Electron's `userData` directory.
- Runs in **WAL (Write-Ahead Logging) mode** (`PRAGMA journal_mode = WAL`) so UI reads and background writes (5s timer heartbeats, 2.5s window segments) never block each other.
- Uses `PRAGMA user_version` (currently **v9**) for automatic migrations.
- Core tables:
  - `projects`: Cached projects from the server.
  - `settings`: Key-value local settings (e.g., server URL, encrypted tokens, rolling auto-capture timestamps).
  - `time_entries`: Tracked work sessions (`started_at`, `ended_at`, `accumulated_ms`, `status`, `pause_reason`, `last_heartbeat_at`, `sync_status`).
  - `activity_segments`: Focused app/window intervals linked to `time_entry_id`.
  - `activity_logs`: Legacy/compatibility activity log table.
  - `input_buckets`: 1-minute aggregated keyboard/mouse counts (`keys`, `clicks`, `mouse_active_seconds`).
  - `offline_screenshots`: Metadata for AES-256-GCM encrypted automatic screenshots queued while offline (`id`, `user_id`, `entry_id`, `captured_at`, `file_path`, `attempts`, `next_attempt_at`).

### Server PostgreSQL (`server/src/migrations/index.ts`)
- Uses `schema_migrations` (`v1`–`v17`) with a PostgreSQL advisory lock so concurrent server instances never race on startup.
- Core tables include `users`, `refresh_tokens`, `devices`, `projects`, `project_members`, `time_entries`, `activity_segments`, `input_buckets`, `admin_permissions`, `audit_logs`, `system_settings`, `tasks`, `task_sessions`, `attendance_schedules` (`v15`–`v16`), `activity_category_rules` (`v17`), plus screenshot tables (`screenshots`, `screenshot_settings`, `screenshot_requests`, `screenshot_access_logs`).
- **Role & Auth Model (`v8`–`v11`):**
  - Roles: `super_admin`, `admin`, `manager`, `user` (renamed from `employee` in `v11`; input/JWT/cached-session compatibility aliases marked `TODO(remove-after-release)` map `'employee'` → `'user'`).
  - **Super Admin & Audit Logs (`v8`):** `super_admin` is gated by `ENABLE_SUPER_ADMIN=true` and `requireExactRole('super_admin')`; admins cannot view, edit, reset, block, or assign `super_admin`. Mutations write immutable rows to `audit_logs`.
  - **Blocked Accounts & Cascade Blocking (`v8`–`v9`):** Blocked accounts receive `403 ACCOUNT_BLOCKED` on API calls. Blocking an `admin` cascades to their assigned `manager`/`user` accounts (`cascade_blocked_by`); unblocking restores only cascade-blocked accounts.
  - **Shared Default Password (`v10`):** Stored as an Argon2 hash in `system_settings` (managed only by `super_admin`) and usable only by `role = 'user'` accounts with `uses_default_password = true` (enforced by `chk_users_default_password_role`). Forced `must_change_password` was removed.
- **In-memory fallback**: If PostgreSQL is not configured/available during local dev, `server/src/db.ts` can run with an in-memory fallback (note: screenshot, super-admin, default-password, and `/api/admins/users` endpoints require PostgreSQL and return `503` in memory fallback mode).

---

## 4. Full IPC Channel Reference (`window.api`)

All communication between React and Electron Main uses two patterns:
1. **Request-Response (`ipcRenderer.invoke` -> `ipcMain.handle`)**: Renderer calls an async method and awaits a Promise.
2. **Push Broadcasts (`broadcastToWindows` -> `ipcRenderer.on`)**: Main pushes real-time updates to all open windows.

### Request-Response Channels (Renderer -> Main)

| Group | IPC Channel | Purpose |
| :--- | :--- | :--- |
| **Projects** | `projects:getAll`, `projects:refresh` | Read cached projects or fetch fresh list from server. |
| **Timer** | `timer:start`, `timer:pause`, `timer:resume`, `timer:stop`, `timer:getState`, `timer:getRecoveryNotice` | Control the single-source-of-truth timer and retrieve crash-recovery notices. |
| **Entries** | `entries:getToday` | Fetch today's local `time_entries` from SQLite. |
| **Activity** | `activity:getToday`, `activity:getTodaySegments`, `activity:getState` | Fetch today's window activity and current live focus state. |
| **System** | `system:openSettings` | Open OS privacy/accessibility settings (e.g., screen/input permissions). |
| **Auth** | `auth:getStatus`, `auth:login`, `auth:logout`, `auth:changePassword`, `auth:setServerUrl` | Manage user login, JWT session, password updates, and server URL. |
| **Sync** | `sync:getState`, `sync:trigger` | Inspect pending/failed/synced counts and trigger immediate background sync. |
| **Reports** | `reports:summary`, `reports:byUser`, `reports:byProject`, `reports:byDay`, `reports:userDetails`, `reports:managementReport`, `reports:exportPdf` | Admin/Manager reporting queries and deterministic Management Report + PDF export (`admin`/`super_admin` for management report). |
| **Users** | `users:list`, `users:create`, `users:update`, `users:resetPassword` | Admin user management. |
| **Input** | `input:getTodayTotals`, `input:getStatus`, `input:setEnabled` | Read/toggle opt-in keyboard/mouse activity counts. |
| **Screenshots** | `screenshots:getSettings`, `screenshots:refreshSettings`, `screenshots:capture`, `screenshots:getScreenshots`, `screenshots:getScreenshotUrl`, `screenshots:deleteAll`, `screenshots:deleteOne`, `screenshots:download` | Screenshot settings, on-demand capture trigger, signed URLs, single/bulk delete, and main-process file download. |
| **Attendance** | `attendance:getSchedule`, `attendance:updateSchedule`, `attendance:daily`, `attendance:monthly`, `attendance:alerts`, `attendance:alertsSummary` | Work schedule CRUD, daily/monthly attendance reports, and missing-attendance alerts (`admin`/`super_admin`). |
| **Analytics** | `analytics:productivity`, `analytics:compare`, `analytics:workload`, `analytics:overtime`, `analytics:weekly`, `analytics:monthly`, `analytics:apps`, `analytics:anomalies` | Advanced Admin Analytics queries (`admin`/`super_admin`). |
| **AI** | `ai:dailySummary`, `ai:appCategorySuggestions`, `ai:explainAnomaly`, `ai:nlAnalyticsQuery` | On-demand AI endpoints (`admin`/`super_admin`). |

### One-Way & Push Channels

| Channel | Direction | Purpose |
| :--- | :--- | :--- |
| `network:online` | Renderer -> Main (`send`) | Notifies `syncWorker` when browser detects internet connectivity restored. |
| `renderer:logError` | Renderer -> Main (`send`) | Forwards uncaught React errors to `logger.ts`. |
| `timer:stateChanged` | Main -> Renderer | Pushes updated `TimerState` on start/pause/resume/stop. |
| `activity:stateChanged` | Main -> Renderer | Pushes live focused app/window or idle/locked status. |
| `activity:segmentsChanged` | Main -> Renderer | Debounced (500ms) notification that today's segments changed. |
| `projects:changed` | Main -> Renderer | Notifies UI when project list refreshes. |
| `sync:stateChanged` | Main -> Renderer | Pushes `SyncStateSnapshot` (`isSyncing`, `pendingCount`, `failedCount`, etc.). |
| `auth:changed`, `auth:unauthorized` | Main -> Renderer | Updates `AuthStatus` or prompts re-login on unrecoverable 401. |
| `input:statsChanged` | Main -> Renderer | Pushes live input count bucket updates. |
| `screenshots:settingsChanged` | Main -> Renderer | Pushes updated `ScreenshotSettingsState`. |

---

## 5. Key Flows & Sequence Diagrams

### Flow 1: App Startup & Crash Recovery

When the app launches, it prevents duplicate instances, runs SQLite migrations, checks for any orphaned `running` entry left behind by a crash or power cut, and truncates it cleanly at its last 5-second heartbeat.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant OS as Operating System
    participant Main as Electron Main (index.ts)
    participant DB as SQLite (db.ts)
    participant TimerSvc as Timer Service
    participant Tray as System Tray
    participant WinMgr as Window Manager
    participant UI as React UI (App.tsx)

    User->>Main: Launch Application
    Main->>OS: app.requestSingleInstanceLock()
    alt Another instance is already running
        Main->>OS: app.quit()
    else Primary instance
        Main->>DB: getDb() -> Open SQLite in WAL mode & run migrations (v9)
        Main->>TimerSvc: initTimerService()
        TimerSvc->>DB: Check for unclosed entry (ended_at IS NULL)
        alt Orphaned entry found past recovery threshold
            TimerSvc->>DB: Close entry at last_heartbeat_at & mark recovered=1
        end
        Main->>Tray: initTray()
        Main->>WinMgr: createMainWindow(!shouldStartHidden())
        WinMgr->>UI: Load renderer & mount App.tsx
        UI->>Main: auth:getStatus, timer:getState, projects:getAll
        Main-->>UI: Initial state snapshots
    end
```

### Flow 2: Timer Lifecycle & Idle Auto-Pause

Elapsed time is computed from timestamps (`started_at` and `accumulated_ms`), never by counting React `setInterval` ticks. If the user is inactive for **30 seconds** (`IDLE_THRESHOLD_SECONDS = 30`), `presence.ts` automatically pauses the timer—and **never auto-resumes** when the user returns.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as React UI (HeroTimerCard)
    participant TimerSvc as Timer Service
    participant DB as SQLite (time_entries)
    participant Poller as Activity Poller
    participant Presence as Presence (powerMonitor)

    User->>UI: Click "Start"
    UI->>TimerSvc: timer:start(projectId)
    TimerSvc->>DB: INSERT time_entries (status='running', started_at=now)
    TimerSvc->>Poller: Start 2.5s active-win polling
    TimerSvc-->>UI: Push 'timer:stateChanged' (running)

    loop Every 5 seconds
        TimerSvc->>DB: Update last_heartbeat_at = Date.now()
    end

    Note over User,Presence: User stops moving mouse / typing for 30s
    Presence->>TimerSvc: pauseTimer('idle', pauseTime)
    TimerSvc->>DB: accumulated_ms += (pauseTime - started_at), status='paused'
    TimerSvc->>Poller: Flush segment & pause poller
    TimerSvc-->>UI: Push 'timer:stateChanged' (paused, reason='idle')
    Note over Presence,UI: Never auto-resumes! User must click Resume.
```

### Flow 3: Offline-First Cloud Sync

When a timer stops, its `time_entry` is marked `sync_status = 'pending'`. `syncWorker.ts` bundles closed entries along with their `activity_segments` and `input_buckets` and uploads them to `POST /api/sync/push`. If the network is down, it retries using exponential backoff with random jitter.

```mermaid
sequenceDiagram
    autonumber
    participant SyncWorker as Sync Worker (syncWorker.ts)
    participant DB as Local SQLite
    participant Auth as Auth Service (auth.ts)
    participant Server as Express API (/api/sync/push)
    participant PG as PostgreSQL

    SyncWorker->>DB: Query pending closed entries (ended_at IS NOT NULL)
    DB-->>SyncWorker: Batch of entries + segments + input_buckets
    SyncWorker->>Auth: getAccessToken() (refreshing if needed)
    SyncWorker->>Server: POST /api/sync/push (Authorization: Bearer JWT)
    alt Network error / 5xx
        Server--xSyncWorker: Error
        SyncWorker->>SyncWorker: Schedule retry (exponential backoff + jitter)
    else HTTP 200 OK
        Server->>PG: Idempotent upsert (ON CONFLICT (id) DO UPDATE)
        Server-->>SyncWorker: { accepted_ids, rejected }
        SyncWorker->>DB: Mark accepted entries as sync_status = 'synced'
        SyncWorker-->>SyncWorker: Broadcast 'sync:stateChanged' to UI
    end
```

### Flow 4: Screenshot Monitoring (On-Demand, Automatic & Offline Queue)

- **On-Demand Capture:** Admins/Managers can request a screenshot from the **Screen Surveillance** modal (`ScreenshotModal.tsx`). The target user's desktop app polls `/api/screenshots/requests/pending` every 3s while their timer is `running` or `paused`, warms up `desktopCapturer` on login and first timer start, retries empty captures up to 2 times inside a 50s per-command deadline, runs `runFreshSync()` on `404 Time entry not found`, and reports granular failure reasons (`capture_empty`, `upload_rejected`, `entry_not_synced`, `capture_timeout`, `upload_timeout`, `locked_or_asleep`, `capture_failed`) with optional `{ status, code }` detail to `/fail`.
- **Automatic Capture:** While the timer is `running` (and enabled + consented), `screenshotService.ts` schedules random **5–10 minute** captures (`AUTO_CAPTURE_PROD_MIN_MS` / `AUTO_CAPTURE_PROD_MAX_MS`), capped at **6 per rolling hour** counted at capture time. On `409 LIMIT_REACHED`, it deletes the oldest server screenshot and retries once.
- **Offline Automatic Queue:** If an automatic upload fails due to network loss, timeout, or `5xx` (and is not a `4xx` rejection), the JPEG is encrypted with **AES-256-GCM** (random key stored via `safeStorage`), saved under `userData`, and tracked in SQLite `offline_screenshots` (capped at `min(20, max_per_user)` or `10`, 24h max age, 10 MB total). When `syncWorker` completes a sync (`onSyncSuccess`) or on app start/login, a single-flight drain uploads queued items oldest-first for the active user using the original `captured_at` (server `POST /api/screenshots/:id` clamps `±10 min` clock skew and accepts finalized entries within `[started_at - 10m, ended_at + 10m]`). Queued items are purged on logout, account block, or user switch, and orphan files/rows are cleaned up on startup.
- **Viewing & Download:** Viewing uses short-lived signed URLs (120s TTL), and downloading saves files via the main process (`dialog.showSaveDialog` + `net.fetch`) so renderer CSP stays strict. See `docs/AUTOSCREENSHOT.MD` for full details.

---

## 6. Recommended Reading Roadmap for Beginners

If you want to learn the codebase step by step, read the files in this order:

1. **Pure Logic (Easy to read, no Electron APIs):**
   - `time-tracker/src/shared/timeUtils.ts`
   - `time-tracker/src/shared/recoveryUtils.ts`
   - `time-tracker/src/shared/activityUtils.ts`
2. **Local Storage & Security:**
   - `time-tracker/src/main/db.ts`
   - `time-tracker/src/main/tokenStorage.ts`
3. **Core Desktop Engines:**
   - `time-tracker/src/main/timerService.ts`
   - `time-tracker/src/main/activityPoller.ts`
   - `time-tracker/src/main/services/presence.ts`
   - `time-tracker/src/main/services/screenshotService.ts`
4. **Electron Wiring & Security Boundary:**
   - `time-tracker/src/main/index.ts`
   - `time-tracker/src/preload/index.ts` & `time-tracker/src/preload/index.d.ts`
5. **React UI:**
   - `time-tracker/src/renderer/src/App.tsx`
   - `time-tracker/src/renderer/src/pages/DashboardPage.tsx`
   - `time-tracker/src/renderer/src/pages/dashboard/OverviewView.tsx`
   - `time-tracker/src/renderer/src/pages/dashboard/ScreenshotModal.tsx`
6. **Backend Server:**
   - `server/src/app.ts`
   - `server/src/middleware/auth.ts`
   - `server/src/routes/syncRoutes.ts`
   - `server/src/routes/screenshotsRoutes.ts`

---

## 7. Architectural Glossary

- **IPC (Inter-Process Communication):** How the sandboxed React UI (`Renderer`) talks to Node.js (`Main`). Think of it like a local client-server API inside the same app.
- **`contextBridge`:** Electron's mechanism in `preload/index.ts` that exposes only safe, specific functions (`window.api.*`) to the browser UI without leaking Node.js or raw `ipcRenderer`.
- **`safeStorage`:** Electron's wrapper around OS-level encryption (Windows DPAPI, macOS Keychain, Linux Secret Service) so stored auth tokens cannot be read if someone copies the SQLite file.
- **SQLite WAL Mode:** Write-Ahead Logging (`PRAGMA journal_mode = WAL`) allows background writers and UI readers to access SQLite concurrently without `database is locked` errors.
- **Generation Counter:** An integer (`pollGeneration++`) incremented on pause/lock so any slow async `active-win` call that finishes *after* the user locked their screen is safely discarded.
- **Idempotency:** Using `ON CONFLICT (id) DO UPDATE` on the server so retrying a failed network sync never creates duplicate time entries.
- **Heartbeat:** Writing `last_heartbeat_at` every 5 seconds while a timer runs so crash recovery loses at most 5 seconds of tracked time.
- **Exponential Backoff with Jitter:** Waiting progressively longer between failed sync retries (`5s, 10s, 20s...` up to 5 minutes) plus a random offset so many clients don't overwhelm the server at once.
- **Close-to-Tray:** Intercepting the window close button (`X`) in `windowManager.ts` to hide the window instead of quitting, keeping the timer and background services alive.
- **Tabular Numbers (`tabular-nums`):** A CSS font setting where every digit `0–9` has equal width so ticking clocks never jitter horizontally.

---

## 8. Project Management

Admins (`super_admin`, `admin`) manage projects from the Admin **Projects** tab (`ProjectsManageView.tsx`), which replaced the old `ProjectsView` report page (removed from the UI while keeping `reports:byProject` IPC/endpoints intact for backwards compatibility). Managers have read-only access to the list.

### Endpoints & Rules

| Method & Path | Allowed Roles (`requireRole`) | Purpose & Rules |
| :--- | :--- | :--- |
| `GET /api/projects/manage` | `admin`, `manager` (`super_admin` via `admin`) | Paginated management list with `member_count`, `task_count`, `tracked_seconds`. Excludes `is_personal = true` (`personal_*`) projects. |
| `POST /api/projects` | `admin`, `manager` (`super_admin` via `admin`) | Create project (`CreateProjectModal.tsx`). |
| `PATCH /api/projects/:id` | `admin` (`super_admin` via `admin`) | Rename project (`EditProjectModal.tsx`). |
| `DELETE /api/projects/:id` | `admin` (`super_admin` via `admin`) | Permanently delete inside one transaction with `SELECT ... FOR UPDATE` row lock, **only if** the project has `0` `time_entries` and `0` `tasks` (otherwise `409 Conflict`: `"This project has time entries or tasks and cannot be deleted."`). Personal projects are never deletable; `time_entries.original_project_id` has no FK constraint so the check is re-run after locking. |

- **Visibility Scope:** For `admin` with `scope_mode = 'assigned'`, `/manage` and `DELETE` restrict access to projects created by the admin or having a member who is the admin or assigned to the admin.
- **Legacy Compatibility:** `projects.archived_at` remains in the database but is unused; old clients sending `archived`, `include_archived`, or `status` are silently ignored.

---

## 9. Project-Based Time Tracking

### 1. Overview (5 Requirements)

1. **R1 (Admin Project CRUD):** Admins and Super Admins create and edit projects from the Admin **Projects** tab (`ProjectsManageView.tsx`).
2. **R2 (Employee Project Selection):** Employees select a project in `HeroTimerCard.tsx` before starting; the selector is locked whenever `timerState.status !== 'stopped'`.
3. **R3 (Employee Time-by-Project Table):** `ProjectTimeTableCard.tsx` on `DashboardPage.tsx` displays the employee's tracked time per project.
4. **R4 (Admin Employee Breakdown):** `EmployeeProjectBreakdownView.tsx` (sub-tab in `ProjectsManageView.tsx`) displays per-employee, per-project totals with date presets and project filtering.
5. **R5 (Employee-to-Project Assignment):** `ProjectMembersModal.tsx` lets Admins/Super Admins view, add, and remove members on non-personal projects.

### 2. Endpoints

`requireRole(...)` is **not** hierarchical, except that `requireRole` in `server/src/middleware/auth.ts` explicitly treats `super_admin` as matching `'admin'`. Endpoints that only need `admin` or `super_admin` either list `('super_admin', 'admin')` or `'admin'`; endpoints shared with `manager` list `'manager'` explicitly.

| Method & Path | Allowed Roles | Query / Body Params | Response Shape |
| :--- | :--- | :--- | :--- |
| `GET /api/projects/my-summary` | `requireAuth` (any authenticated role; scoped to `req.user.id`) | Query: `from`, `to`, `tz` | `{ items: [{ project_id, project_name, is_personal, entry_count, total_duration_ms, open_entries_count }], grand_total_duration_ms, grand_open_entries_count }` |
| `GET /api/projects/employee-breakdown` | `requireRole('super_admin', 'admin', 'manager')` | Query: `from`, `to`, `tz`, `user_id`, `project_id`, `limit` (default `10`), `offset` | `{ items: [{ user_id, user_name, user_email, project_id, project_name, entry_count, total_duration_ms, open_entries_count }], total, limit, offset, grand_total_duration_ms, grand_open_entries_count }` |
| `GET /api/projects/:id/members` | `requireAuth` + `canManageProject` (`super_admin`, `admin`, or project `manager`) | — | `{ members: [...] }` |
| `POST /api/projects/:id/members` | `requireAuth` + `canManageProject` | Body: `{ user_id, role_in_project }` | `201` `{ member }` |
| `DELETE /api/projects/:id/members/:userId` | `requireAuth` + `canManageProject` | — | `200` `{ success: true }` |
| `GET /api/projects/:id/assignable-users` | `requireRole('super_admin', 'admin')` + `canManageProject` | Query: `q`, `limit` (default `10`, max `50`), `offset` | `{ total, limit, offset, users: [{ id, name, email, global_role }] }` |

### 3. Breakdown & Date-Range Rules

- **Stopped entries only:** `total_duration_ms` sums `duration_ms` only where `status = 'stopped' AND ended_at IS NOT NULL`.
- **Open entries:** Active/paused entries (`status IN ('running', 'paused') AND ended_at IS NULL`) are counted in `open_entries_count` and `grand_open_entries_count`.
- **`personal_*` projects:** `personal_*` (`is_personal = true`) projects are **excluded** from `employee-breakdown` but **included** in `my-summary` for the requesting user.
- **Date range:** `from` and `to` must be provided together (400 `"from and to must be provided together"` if only one is supplied); max range is **366 days**; omitting both returns all-time data. Filtering uses `started_at` with `tz` resolved via `parseUtcDateRange`.

### 4. Scope Rules

- **`super_admin` and `scope_mode = 'all'` admins:** Unrestricted across all projects and users.
- **Assigned-scope admins (`scope_mode = 'assigned'`):** Restricted by **both** project scope (`appendProjectScopeCondition`) and user scope (`appendAssignedUserScopeCondition` / `canAccessUserInAssignedScope` / `listAssignableUsersForProject` in `server/src/services/scopeService.ts`, plus `canAssignedAdminAccessProject`).
  > **Note:** The project-scope SQL in `scopeService.ts` is duplicated in `server/src/services/projectsAdminService.ts` (`/manage`) and must stay in sync.
- **Managers:** Restricted to projects where `project_members.role_in_project = 'manager'`.

### 5. Members Rules

- **Target user & UI limits:** Target user must be active and within an assigned-scope admin's scope (`403` otherwise). Managers cannot manage members from the UI (`ProjectsManageView.tsx` hides the Members action for managers, and `projects:admin*Members` IPCs allow `super_admin` and `admin` only). The UI (`ProjectMembersModal.tsx`) adds members only with `role_in_project = 'member'`.

### 6. Desktop Main & Preload Layer

- **IPC Channels (`time-tracker/src/main/index.ts` → `time-tracker/src/main/services/projectsAdminService.ts`):**
  - `projects:mySummary`: any authenticated user (`getAuthStatus().authenticated`).
  - `projects:adminEmployeeBreakdown`: `['super_admin', 'admin', 'manager']`.
  - `projects:adminListMembers`, `projects:adminListAssignableUsers`, `projects:adminAddMember`, `projects:adminRemoveMember`: `['super_admin', 'admin']`.
- **Preload:** Exposed under `window.api.projectsAdmin` in `time-tracker/src/preload/index.ts` and `index.d.ts`.
- **Error Formatting (`time-tracker/src/shared/ipcErrorUtils.ts`):** `getIpcErrorMessage(err, fallback)` strips Electron's `"Error invoking remote method '<channel>': "` prefix because Electron serializes thrown main-process `Error` objects into strings and drops custom properties (like HTTP status codes).

### 7. Renderer Layer

- **Components:** `ProjectMembersModal.tsx`, `EmployeeProjectBreakdownView.tsx`, `ProjectTimeTableCard.tsx`, and shared date preset/validation helpers in `time-tracker/src/shared/breakdownDateUtils.ts`.
- **`<1m` display rule:** In `EmployeeProjectBreakdownView.tsx` and `ProjectTimeTableCard.tsx`, durations with `0 < total_duration_ms < 60000` render as `"<1m"` locally without altering shared `formatTaskDuration`.
- **Locked selector:** `HeroTimerCard.tsx` disables `ProjectCombobox` whenever `timerState.status !== 'stopped'` (`TimerStatus` is strictly `'running' | 'paused' | 'stopped'`), showing `"Stop the timer to change project"`.

### 8. Data Freshness

- **`ProjectTimeTableCard.tsx`:** Displays **synced entries only** and refetches on: preset/custom-range change, timer transitioning from active (`running`/`paused`) to `stopped`, `window.api.sync.onStateChange` sync completion (`isSyncing: false`, `lastError: null`, new `lastSyncedAt`), and window `focus` (throttled to once per **60 seconds**).
- **Employee project assignments:** Propagate to the employee's desktop via `refreshProjects()` on startup/sync, window `focus` (throttled to **60s** in `refreshProjectsOnFocus`), and the **5-minute** background interval (`REFRESH_INTERVAL_MS` in `projectsService.ts`).

### 9. Migrations

- **No new database migrations** were added for Project-Based Time Tracking (`project_members` already existed from server migration `v3`).

### 10. Test Files Added

- **Server (`server/test/`):** `projectBreakdownUnit.test.ts`, `projectBreakdownRoutes.test.ts`, `projectMembersRoutes.test.ts`, `projectsAdminUnit.test.ts`, `projectsAdminScope.test.ts`, `projectsAdminRoutes.test.ts`.
- **Desktop (`time-tracker/test/`):** `projectsAdminUnit.test.ts`, `breakdownDateUtilsUnit.test.ts`, `ipcErrorUtilsUnit.test.ts`, `paginationUtilsUnit.test.ts`.

### 11. Known Limitations

- No employee picker/filter in `EmployeeProjectBreakdownView.tsx` (project filter only, though the server endpoint supports `user_id`).
- `role_in_project = 'manager'` cannot be assigned from `ProjectMembersModal.tsx` (UI sends `'member'` only).
- On a shared project, an assigned-scope admin who has access to that project can remove another admin's employee from `project_members`.
- Older screens still display raw Electron IPC error prefixes where `getIpcErrorMessage` has not yet been adopted.
- Project-scope SQL is duplicated between `scopeService.ts` and `projectsAdminService.ts`.
- Open entries (`running`/`paused`) that started *before* the selected `from` date are not counted in `open_entries_count` for that date range because the query filters on `started_at`.

---

## 10. Attendance Management

Attendance Management derives daily/monthly attendance, overtime, and missing-attendance alerts directly from synced `time_entries` and a configurable singleton work schedule (no separate login/logout events).

### 1. Core Attendance Rules

- **Local day attribution:** A time entry belongs to the calendar date of its `started_at` in `schedule.timezone`. Entries are never split across midnight.
- **Qualifying entry:** A synced `stopped` entry (`ended_at IS NOT NULL`) with `duration_ms >= min_entry_seconds * 1000`.
- **First check-in:** Start timestamp (`started_at`) of the earliest qualifying stopped entry or open (`running`/`paused`) entry on that local day.
- **Last check-out:** End timestamp (`ended_at`) of the latest qualifying stopped entry on that local day (`null` if none).
- **Total hours:** Sum of `duration_ms` across **all** `stopped` entries on that local day (not `last_check_out - first_check_in`).
- **Open timers:** An active/paused entry counts as checked in (`first_check_in` is populated and `has_open_entry = true`), but its hours are not added to `total_duration_ms` until it stops and syncs.

### 2. Definitions & Statuses

- **Late (`is_late`):** Evaluated on working days only when `first_check_in` is strictly after `start_time + grace_minutes` (compared in seconds since midnight in `schedule.timezone`).
- **Early departure (`is_early_departure`):** Evaluated on working days only when `last_check_out` is strictly before `end_time` (no grace period). Not evaluated while a timer is open (`has_open_entry = true`) or for `today` before `end_time`.
- **Overtime (`overtime_ms`):** `max(0, total_duration_ms - standard_daily_minutes * 60_000)` on working days; always `0` on off days.
- **Off-day hours:** Tracked `total_duration_ms` on non-working days is aggregated in `off_day_ms` in monthly reports, with status `off_day`.
- **Statuses (`AttendanceStatus`):** `present`, `late`, `early_departure`, `late_early`, `absent`, `not_checked_in`, `in_progress`, `incomplete`, `off_day`, `future`.

### 3. Data Model (Migration `v15`)

- **`attendance_schedules` (server migration `v15` in `server/src/migrations/index.ts`):**
  - Singleton row enforced by `id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1)`.
  - Columns & `CHECK` constraints:
    - `start_time TIME NOT NULL DEFAULT '09:00'` and `end_time TIME NOT NULL DEFAULT '18:00'` with `CHECK (start_time < end_time)`
    - `grace_minutes INT NOT NULL DEFAULT 15 CHECK (grace_minutes >= 0 AND grace_minutes <= 120)`
    - `working_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}' CHECK (cardinality(working_days) BETWEEN 1 AND 7 AND working_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[])` (ISO weekdays `1`–`7`, Monday–Sunday)
    - `timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata'` (updated from `'UTC'` in migration `v16`, which also updates the untouched default row `id = 1` where `timezone = 'UTC' AND updated_by IS NULL`)
    - `standard_daily_minutes INT NOT NULL DEFAULT 480 CHECK (standard_daily_minutes >= 30 AND standard_daily_minutes <= 1440)`
    - `min_entry_seconds INT NOT NULL DEFAULT 60 CHECK (min_entry_seconds >= 0 AND min_entry_seconds <= 3600)`
    - `updated_by UUID REFERENCES users(id) ON DELETE SET NULL`
    - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - Seeded with `INSERT INTO attendance_schedules (id) VALUES (1) ON CONFLICT (id) DO NOTHING`.
  - Row-Level Security (`ENABLE ROW LEVEL SECURITY`) with `REVOKE ALL` from `anon` and `authenticated`.
- **Existing tables unchanged:** No columns or constraints were added to `time_entries` or `users`.

### 4. Endpoints (`server/src/routes/attendanceRoutes.ts`)

All attendance endpoints require `requireAuth` + `requireRole('super_admin', 'admin')` explicitly (`manager` and `user` receive `403` for viewing/editing attendance) and return `503` when running with the in-memory DB fallback.

| Endpoint | Roles | Request / Query Params & Limits | Response Shape |
| :--- | :--- | :--- | :--- |
| `GET /api/attendance/schedule` | `super_admin`, `admin` | — | `{ schedule }` |
| `PUT /api/attendance/schedule` | `super_admin`, `admin` | Body (`UpdateAttendanceScheduleSchema`): `start_time`, `end_time`, `grace_minutes`, `working_days`, `timezone`, `standard_daily_minutes`, `min_entry_seconds` | `{ schedule }` |
| `GET /api/attendance/daily` | `super_admin`, `admin` | `date` (`YYYY-MM-DD`, defaults to today in schedule tz), `status`, `q`, `limit` (`1`–`100`, default `10`), `offset` (`>= 0`); 1 day/request, `2000` tracked-users cap | `{ date, schedule, summary, total, limit, offset, items }` |
| `GET /api/attendance/monthly` | `super_admin`, `admin` | `month` (`YYYY-MM`, defaults to current month in schedule tz), `q`, `limit` (`1`–`100`, default `10`), `offset` (`>= 0`); 1 month/request | `{ month, from, to, schedule, total, limit, offset, items }` |
| `GET /api/attendance/alerts` | `super_admin`, `admin` | `date` (`YYYY-MM-DD`, defaults to today in schedule tz), `limit` (`1`–`100`, default `10`), `offset` (`>= 0`); `2000` tracked-users cap | `{ date, count, total, limit, offset, items }` |
| `GET /api/attendance/alerts/summary` | `super_admin`, `admin` | `date` (`YYYY-MM-DD`, defaults to today in schedule tz); `2000` tracked-users cap | `{ date, count }` |

### 5. Scope & Search Rules (`server/src/services/attendanceService.ts`)

- **Tracked users:** All active users (`is_active = true`, `status = 'active'`) across all roles (`super_admin`, `admin`, `manager`, and `user`/employee) whose local creation date in `schedule.timezone` is on or before the target date (or last day of the target month). No role is excluded from attendance tracking.
- **Assigned-scope admins:** Admins with `scope_mode = 'assigned'` are restricted via `appendAssignedUserScopeCondition` (`server/src/services/scopeService.ts`) so they only see users assigned to them (`users.admin_id = viewer`). `super_admin` and `scope_mode = 'all'` admins see all tracked users.
- **Search (`q`):** Case-insensitive substring match against `name` and `email` using `escapeLikePattern`.

### 6. Missing-Attendance Alerts

- **On-demand computation:** Alerts are computed dynamically from the daily report helper on request (no background cron/job, since Render free tier instances sleep when idle).
- **Alert reasons (`AttendanceAlertReason`, working days only):**
  - `not_checked_in`: Raised for `today` once local time in `schedule.timezone` is past `start_time + grace_minutes` and the user has no qualifying entry and no open entry.
  - `absent`: Raised for past working days (or `today` after `end_time`) when status is `absent`.
  - `incomplete`: Raised for past working days when an open entry was left unstopped.
- **Badge count:** The desktop UI polls `GET /api/attendance/alerts/summary` (with no `date`, always today) on tab open, throttled window `focus` (`60s`), and manual refresh.

### 7. Desktop Main, Preload & Renderer

- **Main (`time-tracker/src/main/services/attendanceService.ts`, `index.ts`):**
  - Exposes IPC channels `attendance:getSchedule`, `attendance:updateSchedule`, `attendance:daily`, `attendance:monthly`, `attendance:alerts`, and `attendance:alertsSummary`.
  - Every handler enforces `assertAttendanceRole(getAuthStatus(), ['super_admin', 'admin'])` and validates arguments (`attendance:updateSchedule` also validates `HH:MM` format and `start_time < end_time`).
- **Preload (`time-tracker/src/preload/index.ts` & `index.d.ts`):** Exposed under `window.api.attendance`.
- **Renderer (`time-tracker/src/renderer/src/pages/dashboard/AttendanceView.tsx`, `App.tsx`):**
  - Added as an `"Attendance"` admin sub-tab in `App.tsx` visible to `admin` and `super_admin` only (hidden from `manager`).
  - Contains 4 sub-tabs: **Daily**, **Monthly**, **Alerts**, and **Schedule**, plus a header timezone indicator, today-only alerts count badge, and manual Refresh button.
  - Uses `getIpcErrorMessage` (`time-tracker/src/shared/ipcErrorUtils.ts`) for inline errors and `time-tracker/src/shared/attendanceFormat.ts` to format all check-in/check-out times in `schedule.timezone` (with `"First check-in"` / `"Last check-out"` labels), durations (`"7h 05m"`, `"<1m"`), and status badges.

### 8. Test Files Added

- **Server (`server/test/`):** `attendanceScheduleRoutes.test.ts`, `attendanceCalcUnit.test.ts`, `attendanceDailyRoutes.test.ts`, `attendanceMonthlyRoutes.test.ts`, `attendanceAlertsRoutes.test.ts`.
- **Desktop (`time-tracker/test/`):** `attendanceServiceUnit.test.ts`, `attendanceFormatUnit.test.ts`.

### 9. Known Limitations

- Unsynced local entries on employee devices are not included in server attendance reports.
- Updating the work schedule recalculates historical reports retroactively (no schedule version history).
- No company holiday calendar or leave/PTO tracking.
- One global schedule and one global timezone for the entire organization (no per-employee schedules).
- Alerts cover one day at a time.
- Deactivated users (`is_active = false`) disappear from past attendance reports.
- A user created later on the same local day can be flagged as `not_checked_in` / `absent` for that day.
- Overnight shifts are unsupported (`start_time` must be earlier than `end_time`).

---

## 11. Advanced Admin Analytics

### 1. Scope & Core Rules (`server/src/services/analyticsService.ts`)

- **Roles:** Every `/api/analytics/*` endpoint uses `requireAuth` + `requireRole('super_admin', 'admin')` (`user` and `manager` get `403`).
- **Assigned-scope enforcement:** Every endpoint (including `weekly` and `monthly`, even when `user_id` is omitted) applies `appendAssignedUserScopeCondition` for `admin` with `scope_mode = 'assigned'`; `compare` and `weekly` (`user_id`) also call `canAccessUserInAssignedScope`.
- **User set:** All active users (`u.is_active = true AND u.status = 'active'`).
- **Stopped entries only:** `t.status = 'stopped' AND t.ended_at IS NOT NULL` (active/running timers excluded).
- **Account creation boundary:** Per-user metrics (`productivity`, `compare`, `workload`, `overtime`, `monthly`) select `(u.created_at AT TIME ZONE $tz)::date::text AS created_local_date` and skip days before `created_local_date` when computing absences and workload `expected_ms`.
- **Date validation:** `resolveAnalyticsRange` requires `from` and `to` together (`400` if only one), defaults to the last 30 days in `schedule.timezone` when both are omitted, enforces `MAX_ANALYTICS_RANGE_DAYS = 92`, and converts to UTC bounds via `parseUtcDateRange(from, to, timezone)`. `MAX_ANALYTICS_LIMIT = 100`.
- **Informational activity score (`computeInformationalActivityScore`):** Pure helper weighted over `input_buckets` (`click_count * 0.6 + key_count * 0.4`, target `30` weighted events/min, capped `0..100`, label `"Informational"`). Returns `null` when `hasInputData` is `false` or active duration is `0`; excluded from `avg_activity_score`. In `getAnalyticsWeekly`, `activeMs` uses `input_users_duration_ms` (only users with `input_buckets` rows in that week) so un-tracked users do not dilute the score.

### 2. Endpoints (`server/src/routes/analyticsRoutes.ts`)

| Method & Path | Roles | Purpose & Notes |
| --- | --- | --- |
| `GET /api/analytics/productivity` | `super_admin`, `admin` | Per-user tracked hours, entries, active days, overtime, and informational activity score (`sort`: `duration_desc`, `duration_asc`, `name_asc`). |
| `GET /api/analytics/compare` | `super_admin`, `admin` | Side-by-side comparison of 2–10 (`MAX_COMPARE_USERS = 10`) active scoped users. |
| `GET /api/analytics/workload` | `super_admin`, `admin` | Compares actual hours vs `expected_ms` (working days from `max(from, created_local_date)` up to `min(to, today)`). `total > expected_ms * 1.1` (`OVERLOAD_THRESHOLD_RATIO = 1.1`) → `'overloaded'`, else `'normal'`. |
| `GET /api/analytics/overtime` | `super_admin`, `admin` | Per-user regular vs overtime hours using `computeDailyAttendanceFromAggregates` (off-days = `0`). |
| `GET /api/analytics/weekly` | `super_admin`, `admin` | ISO week breakdown (`partial: true` when clipped by `[from, to]`), optional `user_id` filter. |
| `GET /api/analytics/monthly` | `super_admin`, `admin` | Monthly trend buckets (`partial: true` when clipped) plus per-user `days_present`, `late_days`, `absences`, and `overtime_ms` (no activity score). |
| `GET /api/analytics/apps` | `super_admin`, `admin` | Per-user app category time breakdown (see Section 13). |
| `GET /api/analytics/anomalies` | `super_admin`, `admin` | Deterministic 28-day baseline anomaly detection across all scoped users (see Section 14). |
| `GET /api/analytics/management-report` | `super_admin`, `admin` | Deterministic multi-section Management Report (zero LLM calls; see Section 15). |

### 3. Desktop Main, Preload & Renderer (`time-tracker/`)

- **Main & Preload:** `time-tracker/src/main/services/analyticsService.ts`, `managementReportService.ts`, `index.ts` (`analytics:*`, `reports:managementReport`, `reports:exportPdf`), exposed at `window.api.analytics` and `window.api.reports`.
- **Renderer:** `AnalyticsView.tsx` (admin sub-tab `"Analytics"` in `App.tsx`, `super_admin`/`admin` only) with Productivity, Workload, Overtime, Comparison (searchable multi-select picker, max 10, 300 ms debounce, no mount fetch), Weekly, Monthly, Apps, and Anomalies views, using `time-tracker/src/shared/analyticsUtils.ts` and `anomalyFormatUtils.ts`. `AskAiView.tsx` (`"Ask AI"`) and `ReportsView.tsx` (`"Reports"`) are top-level admin sections gated by `canViewAttendance`.

---

## 12. AI Daily Summary

- **Provider (`server/src/services/aiProvider.ts`):** `AiTextProvider` interface with `GeminiAiProvider` calling the Gemini REST API via plain `fetch` (`AbortSignal.timeout(15_000)`, zero retries, `temperature: 0.2`, `maxOutputTokens: 300`). Requires `GEMINI_API_KEY` (sent in `x-goog-api-key` header only) and `GEMINI_MODEL` (no default model); returns `503` if missing, blocked, non-`STOP`, empty, or timed out. Never logs the API key, prompt, or summary.
- **Global quota:** `consumeDailyAiQuota()` enforces an in-memory UTC-day cap (`AI_DAILY_MAX_CALLS`, default `200`, shared with AI app classification) and throws `503` when reached.
- **Endpoint (`server/src/routes/aiRoutes.ts`, `server/src/services/aiDailySummaryService.ts`):**
  - `POST /api/ai/daily-summary` (`{ user_id, date }`): `requireAuth` → `requireRole('super_admin', 'admin')` → per-admin `express-rate-limit` (`15/min` keyed by `req.user.id`) → `canAccessUserInAssignedScope` before DB user lookup (`403` for scoped admins on out-of-scope, missing, or inactive users).
  - **Privacy:** Sends only aggregated metrics (never user name, email, ID, screenshots, window titles, or URLs); replaces the subject with `"the employee"`, sanitizes project names (strips control chars, caps at 60 chars), and marks JSON values as untrusted data. Includes `running_timer_excluded` when an open entry exists.
  - **Caching & deduplication:** In-memory cache keyed by `user_id|date` (`5m` TTL for today, `24h` TTL for past dates; resets on Render restart) plus an in-flight promise map to deduplicate concurrent identical requests. Returns `{ summary, label: "AI-generated suggestion, not proof of productivity", model, generated_at, cached, data_basis }`.
- **Desktop (`time-tracker/`):** `src/main/services/aiService.ts`, IPC `ai:dailySummary`, preload `window.api.ai.dailySummary`, and `AttendanceDetailDrawer.tsx` (opened from employee name `<button>` in `AttendanceView.tsx`; one-time session privacy confirmation, session cache, focus trap, Escape/backdrop close, stale-response guard).

---

## 13. AI-Powered Application Classification & Apps Analytics

- **Migration `v17` (`server/src/migrations/index.ts`):** Creates `activity_category_rules (id, target_type CHECK ('app'), target_value, category CHECK ('productive'|'neutral'|'unproductive'), updated_by, updated_at, UNIQUE (target_type, target_value))` with RLS enabled and `idx_activity_segments_entry_id` on `activity_segments(entry_id)`.
- **Browser precedence (`server/src/constants/browserApps.ts`):** `normalizeAppName` trims, lowercases, and strips `.exe`. Normalized browser processes (`msedge`, `chrome`, `firefox`, `brave`, `opera`, `safari`, etc.) are always treated as `'neutral'` at the application-process level without overwriting existing admin-defined rules.
- **Rule Management (`server/src/routes/activityCategoryRoutes.ts`, `server/src/services/activityCategoryService.ts`):**
  - `GET /api/activity/categories` (`super_admin`, `admin`, assigned-scope filtered): lists 90-day stopped-entry apps joined with `activity_category_rules`, returning `category: ActivityCategory | null` and `rule_exists: boolean`.
  - `PUT /api/activity/categories` (`super_admin` only): manually upserts global rules and writes `audit_logs` (`activity.category.update`).
  - `GET /api/activity/users/:id/summary` (`super_admin`, `admin`, assigned-scope checked): stopped entries only, clipped to `[from, to]`, keeps `unclassified_ms` (`rule_exists = false`) separate from `neutral_ms`.
- **Automatic AI Classification (`POST /api/ai/app-category-suggestions` in `aiRoutes.ts`, `aiAppClassificationService.ts`):**
  - `requireAuth` → `requireRole('super_admin', 'admin')` → per-admin rate limiter (`15/min`).
  - Discovers distinct normalized `app_name` values from stopped-entry `activity_segments` (last 90 days, assigned-scope filtered), excludes apps with existing rules, classifies unruled browsers server-side as `'neutral'` without consuming AI quota, and sends only unruled non-browser normalized app names (never `window_title` or PII) to Gemini (5m batch cache + in-flight dedupe, shared 200/day quota).
  - Validates AI JSON with Zod, drops unrequested apps, and persists only `'productive'|'neutral'|'unproductive'` predictions meeting `AI_APP_CONFIDENCE_THRESHOLD` (default `0.75`); low-confidence and `'unclassified'` apps stay without rules.
  - Inserts via `ON CONFLICT (target_type, target_value) DO NOTHING RETURNING ...` and writes one `audit_logs` row per inserted rule (`activity.category.auto_classify` with `app_name`, `assigned_category`, `source`, `confidence`) inside the same DB transaction (`ROLLBACK` on audit failure).
- **Apps Analytics (`GET /api/analytics/apps` in `analyticsRoutes.ts`, `analyticsService.ts`):**
  - Paginates active scoped users first, then aggregates clipped stopped-entry `activity_segments` for that page using SQL gap-and-islands interval merging (`MAX(seg_end) OVER (...)`) per `(user_id, normalized_app)` to prevent overlapping-segment inflation.
  - Applies browser-neutral read precedence (`CASE WHEN normalized_app = ANY($browsers) THEN 'neutral' ELSE r.category END`), keeps `unclassified_ms` separate from `neutral_ms`, never selects `window_title`, never invokes AI, and labels results `"Suggested categories, not proof of productivity"`.
- **Known Limitation:** `v17` supports `target_type = 'app'` only; browser-tab (`domain` / `title_keyword`) classification and rule metadata columns require a future `v18` migration.

---

## 14. Anomaly Detection & Natural Language Analytics

- **Deterministic Anomaly Detection (`GET /api/analytics/anomalies` in `analyticsRoutes.ts`, `analyticsAnomalyService.ts`, `anomalyStats.ts`, `constants/anomalyThresholds.ts`):**
  - Evaluates stopped `time_entries`, `input_buckets`, `attendance_schedules`, and read-only `activity_segments` category rules across **all** scoped users (batched in `MAX_ANALYTICS_LIMIT = 100` pages), then sorts deterministically (`|z_score|` desc, `date` desc, `user_name` asc, `user_id` asc, `anomaly_type` asc) and slices `limit`/`offset` so `total` equals total detected anomalies.
  - Evaluates `hours_spike`, `hours_drop`, `after_hours_burst`, `low_input_long_session`, and `unproductive_spike` against a 28-day rolling baseline (`|z| > 2`, 7-active-day minimum, and minimum absolute deviation thresholds). Zero LLM calls.
  - Desktop `AnalyticsView.tsx` (`Anomalies` tab) formats items via `time-tracker/src/shared/anomalyFormatUtils.ts` into plain-language titles, one-line meanings, `Xh Ym` comparisons against `"usual"`, timezone-aware dates, and severity badges (`Slightly unusual` for `|z| < 3`, `Unusual` for `3..6`, `Very unusual` for `> 6`, with raw `z` in tooltip). Clamps `offset` if it exceeds `total`.
- **On-Demand Explanation (`POST /api/ai/anomalies/explain` in `aiRoutes.ts`, `aiAnomalyExplainService.ts`):**
  - Recomputes the anomaly server-side (`404` if not found, without consuming quota), enforces `canAccessUserInAssignedScope`, sends only anonymized numbers (no PII), and caches in memory.
- **Natural Language Analytics (`POST /api/ai/analytics/query` in `aiRoutes.ts`, `nlAnalyticsService.ts`, `AskAiView.tsx`):**
  - The LLM converts the admin's question into a strict `NlAnalyticsPlanSchema` (never sees or executes SQL, and never sees employee rows). The server executes existing scoped service functions and formats deterministic template answers with `"AI-generated suggestion, not proof of productivity"`.

---

## 15. Deterministic Management Report Generator

- **Server (`GET /api/analytics/management-report` in `analyticsRoutes.ts`, `managementReportService.ts`):**
  - Deterministic (zero LLM calls), `requireAuth` + `requireRole('super_admin', 'admin')`, `503` on memory fallback, `ManagementReportQuerySchema` (`from`, `to` via `resolveAnalyticsRange`, max 92 days).
  - Composes `getAnalyticsProductivity`, `getAnalyticsMonthly`, `getAnalyticsWorkload`, `getAnalyticsApps`, `getEmployeeProjectBreakdown` (paged via `MAX_ANALYTICS_LIMIT` and summed per project), and `getAnalyticsAnomalies`, forwarding `viewerId`, `viewerRole`, and `viewerScopeMode` to every service.
  - Returns `totals`, `attendance`, `workload`, `app_categories` (`"Suggested categories, not proof of productivity"`), `top_projects` (top 10), and `anomalies` (`"Anomalies are statistical signals, not proof of misconduct."`). Does not modify `reportsService.ts` or `reportsRoutes.ts`.
- **Desktop (`time-tracker/`):**
  - `src/main/services/managementReportService.ts` and `managementReportHtml.ts`, IPC `reports:managementReport` and `reports:exportPdf`, preload `window.api.reports`.
  - `ReportsView.tsx` (`'reports'` admin sub-section in `App.tsx`, gated by `canViewAttendance`) provides a period picker, section cards/tables, `"Download Markdown"` (Blob), and `"Export PDF"` (escaped HTML written to a temp file, rendered in a hidden `BrowserWindow` with `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `javascript: false`, `webContents.printToPDF`, `dialog.showSaveDialog`, and temp-file cleanup in `finally`).
