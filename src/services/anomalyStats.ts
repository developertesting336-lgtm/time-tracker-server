// server/src/services/anomalyStats.ts
// Pure, dependency-free statistical helpers for deterministic anomaly detection.

import { ANOMALY_Z_SCORE_THRESHOLD } from '../constants/anomalyThresholds.js'

export function computeMean(values: number[]): number {
  if (values.length === 0) return 0
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

export function computeStdDev(values: number[], mean?: number): number {
  if (values.length === 0) return 0
  const m = mean ?? computeMean(values)
  let sqDiffSum = 0
  for (const v of values) {
    const d = v - m
    sqDiffSum += d * d
  }
  return Math.sqrt(sqDiffSum / values.length)
}

export function computeZScore(observed: number, mean: number, stdDev: number): number | null {
  if (!Number.isFinite(stdDev) || stdDev <= 0) {
    return null
  }
  const z = (observed - mean) / stdDev
  return Math.round(z * 100) / 100
}

export function isZScoreFlagged(
  zScore: number | null,
  threshold: number = ANOMALY_Z_SCORE_THRESHOLD
): boolean {
  return zScore !== null && Math.abs(zScore) > threshold
}
