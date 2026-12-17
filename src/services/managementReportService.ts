// server/src/services/managementReportService.ts
// Deterministic management report aggregating existing scoped analytics, project,
// and anomaly services (zero LLM calls, zero new SQL).

import { getPool } from '../db.js'
import type { AdminScopeMode, AnomalyType, UserRole } from '../types.js'
import { getAnalyticsAnomalies } from './analyticsAnomalyService.js'
import {
  AnalyticsServiceError,
  MAX_ANALYTICS_LIMIT,
  getAnalyticsApps,
  getAnalyticsMonthly,
  getAnalyticsProductivity,
  getAnalyticsWorkload,
  loadNormalizedSchedule,
  resolveAnalyticsRange
} from './analyticsService.js'
import { getEmployeeProjectBreakdown } from './projectBreakdownService.js'
import { parseUtcDateRange } from './reportsService.js'

const MAX_PAGES = 20

export interface ManagementReportWorkloadUser {
  user_id: string
  user_name: string
  user_email: string
  total_duration_ms: number
  expected_ms: number
  utilization_pct: number
  status: 'overloaded' | 'normal'
}

export interface ManagementReportProjectItem {
  project_id: string
  project_name: string
  total_duration_ms: number
  entry_count: number
}

export interface ManagementReportResponse {
  from: string
  to: string
  timezone: string
  generated_at: string
  labels: {
    app_categories: string
    anomalies: string
  }
  totals: {
    active_users: number
    total_duration_ms: number
    overtime_ms: number
    entries_count: number
  }
  attendance: {
    days_present: number
    late_days: number
    absences: number
  }
  workload: {
    overloaded_count: number
    normal_count: number
    avg_utilization_pct: number
    top_by_hours: ManagementReportWorkloadUser[]
  }
  app_categories: {
    label: string
    productive_ms: number
    neutral_ms: number
    unproductive_ms: number
    unclassified_ms: number
    total_segment_ms: number
  }
  top_projects: ManagementReportProjectItem[]
  anomalies: {
    disclaimer: string
    total_flagged: number
    by_type: Record<AnomalyType, number>
  }
}

async function collectAllPages<T>(
  fetchPage: (offset: number) => Promise<{ total: number; items: T[] }>
): Promise<{ total: number; items: T[] }> {
  const all: T[] = []
  let offset = 0
  let total = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchPage(offset)
    total = res.total
    all.push(...res.items)
    offset += res.items.length
    if (res.items.length === 0 || offset >= total) break
  }
  return { total, items: all }
}

export async function getManagementReport(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
}): Promise<ManagementReportResponse> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const parsedUtc = parseUtcDateRange(range.from, range.to, schedule.timezone)

  const [prodAll, monthlyAll, workloadAll, appsAll, projectsAll, anomaliesAll] = await Promise.all([
    collectAllPages((offset) =>
      getAnalyticsProductivity({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: range.from,
        to: range.to,
        sort: 'duration_desc',
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    ),
    collectAllPages((offset) =>
      getAnalyticsMonthly({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: range.from,
        to: range.to,
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    ),
    collectAllPages((offset) =>
      getAnalyticsWorkload({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: range.from,
        to: range.to,
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    ),
    collectAllPages((offset) =>
      getAnalyticsApps({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: range.from,
        to: range.to,
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    ),
    collectAllPages((offset) =>
      getEmployeeProjectBreakdown({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: parsedUtc.ok ? parsedUtc.from : null,
        to: parsedUtc.ok ? parsedUtc.to : null,
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    ),
    collectAllPages((offset) =>
      getAnalyticsAnomalies({
        viewerId: input.viewerId,
        viewerRole: input.viewerRole,
        viewerScopeMode: input.viewerScopeMode,
        from: range.from,
        to: range.to,
        limit: MAX_ANALYTICS_LIMIT,
        offset
      })
    )
  ])

  let totalDurationMs = 0
  let totalOvertimeMs = 0
  let entriesCount = 0
  for (const item of prodAll.items) {
    totalDurationMs += item.total_duration_ms
    totalOvertimeMs += item.overtime_ms
    entriesCount += item.entries_count
  }

  let daysPresent = 0
  let lateDays = 0
  let absences = 0
  for (const item of monthlyAll.items) {
    daysPresent += item.days_present
    lateDays += item.late_days
    absences += item.absences
  }

  let overloadedCount = 0
  let normalCount = 0
  let utilizationSum = 0
  for (const item of workloadAll.items) {
    if (item.status === 'overloaded') overloadedCount += 1
    else normalCount += 1
    utilizationSum += item.utilization_pct
  }
  const topByHours = [...workloadAll.items]
    .sort((a, b) => b.total_duration_ms - a.total_duration_ms || a.user_name.localeCompare(b.user_name))
    .slice(0, 10)

  let productiveMs = 0
  let neutralMs = 0
  let unproductiveMs = 0
  let unclassifiedMs = 0
  let totalSegmentMs = 0
  for (const item of appsAll.items) {
    productiveMs += item.productive_ms
    neutralMs += item.neutral_ms
    unproductiveMs += item.unproductive_ms
    unclassifiedMs += item.unclassified_ms
    totalSegmentMs += item.total_segment_ms
  }

  const projectMap = new Map<string, ManagementReportProjectItem>()
  for (const item of projectsAll.items) {
    const existing = projectMap.get(item.project_id) ?? {
      project_id: item.project_id,
      project_name: item.project_name,
      total_duration_ms: 0,
      entry_count: 0
    }
    existing.total_duration_ms += Number(item.total_duration_ms ?? 0)
    existing.entry_count += Number(item.entry_count ?? 0)
    projectMap.set(item.project_id, existing)
  }
  const topProjects = [...projectMap.values()]
    .sort(
      (a, b) =>
        b.total_duration_ms - a.total_duration_ms || a.project_name.localeCompare(b.project_name)
    )
    .slice(0, 10)

  const byType: Record<AnomalyType, number> = {
    hours_spike: 0,
    hours_drop: 0,
    after_hours_burst: 0,
    low_input_long_session: 0,
    unproductive_spike: 0,
    work_on_leave: 0
  }
  for (const item of anomaliesAll.items) {
    byType[item.anomaly_type] = (byType[item.anomaly_type] ?? 0) + 1
  }

  const appCategoriesLabel = 'Suggested categories, not proof of productivity'
  const anomaliesDisclaimer = 'Anomalies are statistical signals, not proof of misconduct.'

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    generated_at: new Date().toISOString(),
    labels: {
      app_categories: appCategoriesLabel,
      anomalies: anomaliesDisclaimer
    },
    totals: {
      active_users: prodAll.total,
      total_duration_ms: totalDurationMs,
      overtime_ms: totalOvertimeMs,
      entries_count: entriesCount
    },
    attendance: {
      days_present: daysPresent,
      late_days: lateDays,
      absences
    },
    workload: {
      overloaded_count: overloadedCount,
      normal_count: normalCount,
      avg_utilization_pct:
        workloadAll.items.length > 0
          ? Math.round((utilizationSum / workloadAll.items.length) * 10) / 10
          : 0,
      top_by_hours: topByHours
    },
    app_categories: {
      label: appCategoriesLabel,
      productive_ms: productiveMs,
      neutral_ms: neutralMs,
      unproductive_ms: unproductiveMs,
      unclassified_ms: unclassifiedMs,
      total_segment_ms: totalSegmentMs
    },
    top_projects: topProjects,
    anomalies: {
      disclaimer: anomaliesDisclaimer,
      total_flagged: anomaliesAll.items.length,
      by_type: byType
    }
  }
}
