CREATE TABLE IF NOT EXISTS capture_protection (
  capture_session_id TEXT PRIMARY KEY NOT NULL REFERENCES capture_sessions(id) ON DELETE CASCADE,
  protected_at_ms INTEGER NOT NULL DEFAULT 0
);
