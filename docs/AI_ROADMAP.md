# AI Insights Suite — Implementation Roadmap

> **Core Principle:** Every AI output is a **suggestion for management**, never proof of productivity and never an input to employee discipline, rankings, or automated employment decisions. All AI API/UI responses carry `"AI-generated suggestion, not proof of productivity"` (or `"Suggested categories, not proof of productivity"` for app categories).

---

## 1. Current State Summary (from Phase 1 Audit)

- **AI Daily Summary:** ~95% complete (implemented on server `master` + desktop branch `feature/ai-daily-summary-ui`, uncommitted on desktop; live Gemini/Render runtime unverified).
- **AI Work Classification:** ~60% complete (server complete on uncommitted `feature/app-classification` with migration `v17`, `activityCategoryService.ts`, `aiAppClassificationService.ts`, `browserApps.ts`, and `GET /api/analytics/apps`; desktop UI/IPC/preload = 0%; browser-tab `domain`/`title_keyword` `v18` = 0%).
- **AI Anomaly Detection:** 0% (Not started).
- **AI Workload Prediction:** 0% (Not started; deterministic current-period `GET /api/analytics/workload` exists).
- **AI Report Generator:** 0% (Not started; deterministic `weekly` and `monthly` analytics endpoints exist).
- **Natural Language Analytics:** 0% (Not started).

---

## 2. Shared AI Foundations & Quota Strategy

### 2.1 Existing Reusable Infrastructure
- **Provider:** `server/src/services/aiProvider.ts` (`AiTextProvider`, `GeminiAiProvider` using `fetch` + `AbortSignal.timeout(15_000)`, zero retries, `x-goog-api-key` header, `GEMINI_API_KEY` + `GEMINI_MODEL` required, `503` on missing env/error/blocked/non-`STOP`/empty).
- **Quota:** `consumeDailyAiQuota()` (`AI_DAILY_MAX_CALLS` default `200`/UTC day).
- **Rate Limiting:** `express-rate-limit` keyed by `req.user?.id || ipKeyGenerator(...)` after `requireAuth` (`15 req/min` per admin in `aiRoutes.ts`).
- **Scope & Roles:** `requireRole('super_admin', 'admin')` + `appendAssignedUserScopeCondition` / `canAccessUserInAssignedScope` (`server/src/services/scopeService.ts`).
- **Audit Logging:** `recordAuditLog` (`audit_logs` table with `actor_id`, `action`, `target_type`, `target_id`, `metadata JSONB`).
- **Desktop Patterns:** `handleIpc` (`src/main/ipcHelper.ts`), `postAiApi` (`src/main/services/aiService.ts`), `getIpcErrorMessage` (`src/shared/ipcErrorUtils.ts`).

### 2.2 Managing the Shared 200/Day AI Quota
Because all AI features share `AI_DAILY_MAX_CALLS` (default `200`/day):
1. **Deterministic-first rule:** Anomaly Detection, Workload Prediction, and Report Generation compute all math/statistics in SQL/TypeScript **without** calling Gemini. LLM calls are reserved for optional/on-demand narrative explanations and NL intent parsing.
2. **Per-feature sub-caps + global ceiling (approved):** Implement `consumeDailyAiQuota(feature)` with env-configurable sub-caps plus the global `AI_DAILY_MAX_CALLS = 200` ceiling:
   - `daily_summary` + `app_classification` (`AI_QUOTA_CORE_MAX`, default `60`/day)
   - `anomaly_explain` (`AI_QUOTA_ANOMALY_MAX`, default `40`/day)
   - `workload_summary` (`AI_QUOTA_WORKLOAD_MAX`, default `40`/day)
   - `nl_analytics` (`AI_QUOTA_NL_MAX`, default `30`/day)
   - `reports` (`AI_QUOTA_REPORTS_MAX`, default `30`/day)
   - Sum of default sub-caps = `200`, bounded by `AI_DAILY_MAX_CALLS` (default `200`/UTC day).
3. **Caching & Deduplication:** Every LLM-backed endpoint uses an in-memory TTL cache + in-flight promise deduplication map (`Map<string, Promise<...>>`) so repeated clicks or concurrent requests consume at most 1 quota unit. *(Note: in-memory cache and quota reset when Render restarts.)*

---

## 3. Feature Plans

### 3.1 Feature 2 (Remaining Work): AI Work Classification — Desktop UI + Migration `v18`

- **Status:** Server process-level classification & `/api/analytics/apps` implemented on `feature/app-classification`; Desktop UI + `v18` browser-tab/domain rules not started.
- **Design:**
  - **Milestone 2A (Desktop UI for existing server endpoints, no `v18` needed):**
    - Add `apps` sub-tab to `AnalyticsView.tsx` calling `GET /api/analytics/apps` (shows `productive_ms`, `neutral_ms`, `unproductive_ms`, `unclassified_ms`, total segment hours, and label `"Suggested categories, not proof of productivity"`).
    - Add an `"App Categories"` management drawer/modal in `AnalyticsView.tsx` (`GET /api/activity/categories`, `"Auto-Classify New Apps"` button -> `POST /api/ai/app-category-suggestions` for `admin`/`super_admin`, and manual category override `PUT /api/activity/categories` for `super_admin` only).
  - **Milestone 2B (Migration `v18` — Future Browser-Tab/Domain Classification, requires separate approval):**
    - Migration `v18` on `activity_category_rules`: extend `target_type CHECK (target_type IN ('app', 'domain', 'title_keyword'))`, add `source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_auto', 'browser_rule'))`, and `confidence DOUBLE PRECISION CHECK (confidence >= 0 AND confidence <= 1)`.
    - Still **never** send raw `window_title` or personal URLs to the LLM; only sanitized domain names (parsed locally on desktop/server) or admin-entered keywords.
- **Backend:** Already complete for `v17` on `feature/app-classification`. `v18` requires separate approval.
- **Desktop:**
  - `src/main/services/aiService.ts`: add `triggerAppCategorySuggestions()`.
  - `src/main/services/analyticsService.ts`: add `getAnalyticsApps(filter)`.
  - `src/main/services/activityCategoryService.ts` (new): `listAppCategories()`, `upsertAppCategory()`, `getUserActivitySummary()`.
  - IPC (`src/main/index.ts`): `ai:suggestAppCategories`, `analytics:apps`, `activity:listCategories`, `activity:upsertCategory`.
  - Preload (`index.ts` & `index.d.ts`): expose under `window.api.ai`, `window.api.analytics`, `window.api.activity`.
- **Tests:** `time-tracker/test/aiServiceUnit.test.ts` (extend), `time-tracker/test/activityCategoryServiceUnit.test.ts` (new), `server/test/v18Migration.test.ts` (when `v18` is approved).
- **Effort:** **M** (Desktop UI + IPC = S/M; `v18` domain classification = M).
- **Acceptance Criteria:**
  - `super_admin` can override any app category; `admin` gets `403` on manual `PUT` but can trigger `POST /api/ai/app-category-suggestions` within assigned scope.
  - `unclassified_ms` stays visually distinct from `neutral_ms`.
  - Browsers always display as Neutral at the process level without overwriting stored rules.

---

### 3.2 Feature 3: AI Anomaly Detection

- **Design (Deterministic Detection + Optional LLM Explanation):**
  - **Data used:** `time_entries` (stopped entries only: `status = 'stopped' AND ended_at IS NOT NULL`), `input_buckets` (`click_count`, `key_count`), `attendance_schedules`, and `activity_segments` category totals (read-only).
  - **Deterministic / Statistical Layer (`analyticsAnomalyService.ts`):**
    - Compute a 28-day rolling baseline (mean $\mu$ and standard deviation $\sigma$) per active scoped user up to `date - 1` (respecting `users.created_at` so new users with `< 7` active days are skipped rather than flagged).
    - Flag anomalies when $|x - \mu| > 2\sigma$ **and** a minimum absolute deviation is met (all thresholds centralized in one constants file `server/src/constants/anomalyThresholds.ts`):
      1. `hours_spike` / `hours_drop` (daily tracked duration vs 28-day baseline, minimum absolute deviation `>= 60` minutes).
      2. `after_hours_burst` (stopped duration outside `[start_time - 2h, end_time + 2h]` in `schedule.timezone`, minimum `>= 30` minutes).
      3. `low_input_long_session` (session `> 2h` with `input_buckets` click+key rate `< 10%` of user's baseline).
      4. `unproductive_spike` (if `v17` rules exist: unproductive app share `> 2\sigma` above user's baseline, minimum `>= 30` minutes).
  - **LLM Layer (On-Demand Explanation Only):**
    - `POST /api/ai/anomalies/explain` takes `{ user_id, date, anomaly_type }` (or returns deterministic metrics on `GET /api/analytics/anomalies` with **zero** LLM calls).
    - Sends only anonymized aggregate numbers (`"the employee"`, `z_score`, baseline avg, observed value, date) to Gemini for a 2–3 sentence neutral explanation.
- **Backend:**
  - `GET /api/analytics/anomalies?from=&to=&q=&limit=&offset=` (`super_admin`, `admin`; `BaseQuerySchema`, 92-day max, assigned-scope SQL across all scoped users batched by `MAX_ANALYTICS_LIMIT`, deterministic sort + in-memory slice so `total` is total anomalies, `503` on memory fallback).
  - `POST /api/ai/anomalies/explain` (`requireAuth` → `requireRole('super_admin', 'admin')` → rate limiter → `canAccessUserInAssignedScope` → `consumeDailyAiQuota()` + cache).
  - New Zod schemas in `src/types.ts`. No new migration required.
- **Desktop:**
  - IPC: `analytics:anomalies`, `ai:explainAnomaly`.
  - Renderer: new `"Anomalies"` sub-tab in `AnalyticsView.tsx` showing plain-language titles/meanings, `Xh Ym` comparisons against `"usual"`, severity badges (`Slightly unusual` / `Unusual` / `Very unusual` with raw `z` in tooltip), and an on-demand `"Explain"` button (one-time privacy consent reused from session).
- **Safety & Privacy:** No names, emails, IDs, window titles, URLs, or screenshots sent to LLM; untrusted-data framing; `"AI-generated suggestion, not proof of productivity"` label; explicit note that anomalies are statistical signals, not misconduct proof.
- **Tests:** `server/test/analyticsAnomalies.test.ts` (z-score math, new-user `< 7` days guard, role/scope matrix, stopped-entry filter, schema-aware SQL check, no PII in explain prompt); `time-tracker/test/analyticsServiceUnit.test.ts` (extend).
- **Effort:** **M** (depends on `analyticsService.ts` + `aiProvider.ts`).
- **Acceptance Criteria:**
  - `GET /api/analytics/anomalies` runs in SQL/TS with 0 LLM calls.
  - Users created `< 7` days ago are never flagged for baseline anomalies.
  - Explaining an anomaly caches by `user_id|date|anomaly_type` and strips all PII.

---

### 3.3 Feature 4: AI Workload Prediction

- **Design (Deterministic Trend / Linear Regression + Optional LLM Mitigation Suggestion):**
  - **Data used:** Last 4–8 weeks of stopped `time_entries`, `attendance_schedules` (`working_days`, `standard_daily_minutes`), `users.created_at`, and `OVERLOAD_THRESHOLD_RATIO` (`1.1`).
  - **Deterministic / Statistical Layer (`workloadPredictionService.ts`):**
    - Compute per-user weekly utilization % over the trailing 4–6 completed weeks (only weeks where user existed).
    - Fit simple ordinary least squares (OLS) linear trend ($y = mx + b$) over weekly utilization % to project next-week and next-2-week utilization, plus slope (`trend_per_week_pct`) and a risk band:
      - `high_risk`: projected utilization $> 110\%$ AND positive upward slope (or 2+ consecutive weeks $> 110\%$).
      - `watch`: projected utilization $100\%..110\%$ with positive slope.
      - `stable`: otherwise.
    - Require at least 3 weeks of history; otherwise return `prediction_status: 'insufficient_data'` rather than guessing.
  - **LLM Layer (Optional Narrative):**
    - `POST /api/ai/workload-prediction/summary` takes scoped aggregate counts/anonymized trend stats (`"Employee A"`, weekly utilization array, projected %, risk band) and asks Gemini for 3 neutral capacity-planning suggestions (no disciplinary framing).
- **Backend:**
  - `GET /api/analytics/workload-predictions?weeks=6&q=&limit=&offset=` (`super_admin`, `admin`, assigned-scope SQL, paginated users first, 0 LLM calls).
  - `POST /api/ai/workload-prediction/summary` (`super_admin`, `admin`, rate-limited, quota-checked, cached 1h per `viewerScopeKey|weeks`).
  - No new migration required.
- **Desktop:**
  - IPC: `analytics:workloadPredictions`, `ai:summarizeWorkloadPredictions`.
  - Renderer: add a `"Workload Forecast"` section/toggle inside `AnalyticsView.tsx` → Workload tab showing current vs projected utilization %, trend arrow, risk badge, and optional `"AI Capacity Note"` button.
- **Safety & Privacy:** Anonymized labels only (`Employee 1`, `Employee 2` or aggregate team counts — never names/emails/IDs to Gemini); label `"AI-generated suggestion, not proof of productivity"`.
- **Tests:** `server/test/workloadPrediction.test.ts` (OLS regression accuracy, `< 3` weeks -> `insufficient_data`, role/scope matrix, no PII in LLM prompt, schema-aware SQL check).
- **Effort:** **M** (depends on `getAnalyticsWorkload` patterns).
- **Acceptance Criteria:**
  - Deterministic forecast returns exact projected utilization and `insufficient_data` when history `< 3` weeks.
  - Assigned-scope admin sees predictions only for `u.id = $viewer OR u.admin_id = $viewer`.

---

### 3.4 Feature 5: AI Report Generator

- **Design (Deterministic Weekly/Monthly Aggregates + LLM Narrative + Caching + Export):**
  - **Data used:** Reuses `getAnalyticsProductivity`, `getAnalyticsOvertime`, `getAnalyticsWorkload`, `getAnalyticsMonthly`, and `getAnalyticsApps` (when `v17` is present) for the requested `[from, to]` range (max 92 days).
  - **Deterministic Layer:** Computes exact team totals (tracked hours, overtime hours, overload count, attendance absences/late days, app category totals) and builds a structured `report_data` object.
  - **LLM Layer (`aiReportService.ts`):**
    - Sends only anonymized team aggregates + anonymized per-member placeholders (`Employee 1..N` if top contributors are mentioned) to Gemini to generate an executive narrative (`overview`, `workload_notes`, `attendance_notes`, `limitations`).
    - Caches generated reports in memory only (no `ai_reports` DB table/migration; 15m TTL if range includes today, 24h TTL for completed past ranges; in-flight dedupe).
- **Backend:**
  - `POST /api/ai/reports/generate` (`{ period: 'weekly' | 'monthly' | 'custom', from?, to? }`, `requireAuth` → `requireRole('super_admin', 'admin')` → rate limiter → `consumeDailyAiQuota()`).
  - Scope-aware: cache key includes `${viewerRole}:${viewerScopeMode}:${viewerScopeMode === 'assigned' ? viewerId : 'all'}:${from}:${to}` so scoped admins never share cached reports with org-wide admins!
  - Returns `{ title, period, from, to, label: "AI-generated suggestion, not proof of productivity", model, generated_at, cached, narrative, report_data, markdown }`.
- **Desktop:**
  - IPC: `ai:generateReport`, plus Markdown file save via Electron `dialog.showSaveDialog` + `fs.writeFile` (and optional print-to-PDF via `webContents.printToPDF` — zero new dependencies!).
  - Renderer: `"AI Report"` button/modal or sub-tab in `AnalyticsView.tsx` with period selector, preview of deterministic numbers + AI narrative, **Copy Markdown**, **Export Markdown (.md)**, and **Export PDF** buttons.
- **Safety & Privacy:** Never sends employee names, emails, IDs, window titles, or screenshots to Gemini; never logs prompt/output/API key; label always included in API, UI, and exported Markdown/PDF.
- **Tests:** `server/test/aiReportGenerator.test.ts` (scope isolation in cache keys, role matrix, deterministic totals match analytics, no PII in prompt, quota & rate limit, Markdown output includes disclaimer label); `time-tracker/test/aiServiceUnit.test.ts` (extend).
- **Effort:** **M/L** (depends on Analytics + AI Provider + Export wiring).
- **Acceptance Criteria:**
  - Cache keys isolate `assigned`-scope admins from `all`-scope admins.
  - Exported Markdown/PDF includes both the `"AI-generated suggestion, not proof of productivity"` disclaimer and deterministic `report_data` figures.

---

### 3.5 Feature 6: Natural Language Analytics

- **Design (Strict Intent Classification + Whitelisted Query Execution — NEVER Raw SQL):**
  - **Hard Safety Rule:** The LLM **NEVER** writes, sees, or executes SQL.
  - **2-Step Pipeline (`nlAnalyticsService.ts`):**
    1. **Intent & Parameter Extraction (LLM + Zod):**
       - Send the admin's question + today's date (`schedule.timezone`) + a fixed schema of allowed intents to Gemini:
         - `top_overtime` → maps to `getAnalyticsOvertime`
         - `productivity_ranking` → maps to `getAnalyticsProductivity`
         - `workload_overloaded` → maps to `getAnalyticsWorkload`
         - `attendance_summary` → maps to `getMonthlyAttendance` / `getDailyAttendance`
         - `app_categories` → maps to `getAnalyticsApps`
         - `unsupported` → returns a polite message listing supported question types (0 DB queries).
       - Validate LLM JSON with a strict Zod schema (`NlIntentSchema`: `intent`, `from` `YYYY-MM-DD`, `to` `YYYY-MM-DD`, `sort`, `limit` `1..20`). Reject/clamp dates to `<= 92` days using `resolveAnalyticsRange`.
    2. **Whitelisted Execution + Deterministic Answer Phrasing:**
       - Execute the corresponding existing TypeScript service function with the caller's exact `viewerId`, `viewerRole`, and `viewerScopeMode` (guaranteeing assigned-scope isolation).
       - Format a concise, factual answer using **deterministic template phrasing only** from the returned rows (0 extra LLM calls, 100% immune to hallucinated numbers).
- **Backend:**
  - `POST /api/ai/analytics/query` (`{ question: string }` max 300 chars; `requireAuth` → `requireRole('super_admin', 'admin')` → rate limiter → `consumeDailyAiQuota()` + short cache keyed by `scopeKey|normalizedQuestion`).
  - Returns `{ answer, label: "AI-generated suggestion, not proof of productivity", intent, params_used, model, cached, rows }`.
- **Desktop:**
  - IPC: `ai:nlAnalyticsQuery`.
  - Renderer: search/question bar at the top of `AnalyticsView.tsx` (e.g. `"Ask a question (e.g. Who worked the most overtime this month?)"`) with example chips, answer card, and underlying verifiable data table.
- **Safety & Privacy:** Question text sanitized & capped at 300 chars; system prompt forbids SQL generation and marks user question as untrusted; DB queries use only existing parameterized, scoped service functions; no PII sent to LLM during intent parsing.
- **Tests:** `server/test/nlAnalytics.test.ts` (Zod rejection of invalid intent/date/`> 92` days, SQL-injection question returns `unsupported` or safe parameterized call without raw SQL, assigned-scope enforced on executed query, quota + rate limit).
- **Effort:** **M/L** (depends on all existing analytics services).
- **Acceptance Criteria:**
  - Zero dynamic/raw SQL construction anywhere in `nlAnalyticsService.ts`.
  - Scoped admin asking `"Who worked the most overtime?"` only receives totals for their assigned users.

---

## 4. Recommended Build Order & Milestones

| Milestone | Scope | Effort | Independently Shippable? |
| --- | --- | --- | --- |
| **M0: Stabilize & Commit Current Work** | Commit/merge `feature/ai-daily-summary-ui` (`time-tracker`) and `feature/app-classification` (`server`), deploy & verify live `POST /api/ai/daily-summary`, `POST /api/ai/app-category-suggestions`, `GET /api/analytics/apps` | S | Yes |
| **M1: Shared AI Foundations + App Classification Desktop UI** | Add `AnalyticsView` `"Apps"` tab + `"App Categories"` modal (`window.api.activity` + `analytics.apps` + `ai.suggestAppCategories`), plus shared `extractJsonObject` helper in `aiProvider.ts` | M | Yes |
| **M2: Anomaly Detection** | `GET /api/analytics/anomalies` (28-day z-score) + `POST /api/ai/anomalies/explain` + `"Anomalies"` sub-tab in `AnalyticsView` | M | Yes |
| **M3: Workload Prediction** | `GET /api/analytics/workload-predictions` (4–6 week OLS regression) + `POST /api/ai/workload-prediction/summary` + Forecast view in Workload tab | M | Yes |
| **M4: Natural Language Analytics** | `POST /api/ai/analytics/query` (whitelisted intent extraction -> existing analytics services -> deterministic/safe answer) + Ask bar in `AnalyticsView` | M/L | Yes |
| **M5: Management Report Generator** | Deterministic `GET /api/analytics/management-report` + `ReportsView.tsx` Markdown & `printToPDF` export (0 LLM calls; AI narrative deferred) | M/L | Yes |
| **M6: Migration `v18` (Domain/Tab Classification)** | Separate approval for `v18` (`target_type IN ('app','domain','title_keyword')`, `source`, `confidence`) + desktop domain extraction | M | Yes |

**Justification for Order:** Finishing M0 + M1 ships the already-built server features end-to-end. M2 (Anomaly Detection) and M3 (Workload Prediction) establish deterministic statistical helpers with minimal quota burn. M4 (NL Analytics) and M5 (Report Generator) build directly on top of M2/M3 and existing analytics. M6 (`v18`) is isolated last because it requires a schema migration and desktop URL/domain capture changes.

---

## 5. Approved Decisions

1. **Migration `v18` & Caching:** `v18` (`domain`/`title_keyword` browser-tab rules + `source`/`confidence` columns) stays at M6 and requires separate approval. Report Generator keeps in-memory caching (no `ai_reports` table).
2. **Quota Split:** `consumeDailyAiQuota(feature)` enforces per-feature sub-caps (`daily_summary+classification`: 60, `anomaly_explain`: 40, `workload_summary`: 40, `nl_analytics`: 30, `reports`: 30) bounded by `AI_DAILY_MAX_CALLS=200`.
3. **NL Analytics Phrasing:** Deterministic template phrasing only (LLM used strictly for intent + parameter extraction).
4. **PDF Export:** Electron built-in `webContents.printToPDF` (zero new dependencies).
5. **Anomaly Thresholds:** `|z| > 2`, 28-day rolling baseline, 7-active-day minimum, and minimum absolute deviation (`>= 60` min for hours spikes/drops) centralized in one constants file.
