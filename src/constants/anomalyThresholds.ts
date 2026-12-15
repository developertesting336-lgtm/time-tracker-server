// server/src/constants/anomalyThresholds.ts
// Centralized statistical anomaly detection thresholds and required labels.

export const ANOMALY_Z_SCORE_THRESHOLD = 2
export const ANOMALY_BASELINE_DAYS = 28
export const ANOMALY_MIN_ACTIVE_DAYS = 7

// Minimum absolute deviations before flagging
export const ANOMALY_HOURS_MIN_DEVIATION_MINUTES = 60
export const ANOMALY_AFTER_HOURS_BUFFER_SECONDS = 2 * 3600
export const ANOMALY_AFTER_HOURS_MIN_MINUTES = 30
export const ANOMALY_LOW_INPUT_MIN_SESSION_MINUTES = 120
export const ANOMALY_LOW_INPUT_RATIO_THRESHOLD = 0.1
export const ANOMALY_LOW_INPUT_MIN_BASELINE_SESSIONS = 5
export const ANOMALY_UNPRODUCTIVE_MIN_MINUTES = 30

export const ANOMALY_AI_LABEL = 'AI-generated suggestion, not proof of productivity'
export const ANOMALY_STATS_DISCLAIMER =
  'Anomalies are statistical signals, not proof of misconduct.'
