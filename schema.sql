-- PostgreSQL Schema for Time Tracker Server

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

-- Seed initial projects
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

CREATE INDEX IF NOT EXISTS idx_time_entries_device ON time_entries(device_id);
CREATE INDEX IF NOT EXISTS idx_time_entries_started ON time_entries(started_at);
CREATE INDEX IF NOT EXISTS idx_time_entries_updated ON time_entries(updated_at);
CREATE INDEX IF NOT EXISTS idx_activity_segments_entry ON activity_segments(entry_id);
