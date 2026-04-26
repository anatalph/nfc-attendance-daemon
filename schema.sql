-- NFC Attendance Daemon — SQLite Schema
-- Target: SQLite 3.x (via better-sqlite3)
-- Mode: WAL (Write-Ahead Logging)

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- Attendance logs: one row per unique card tap (post-deduplication)
CREATE TABLE IF NOT EXISTS attendance_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    uid         TEXT    NOT NULL,
    scanned_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- Index for querying by uid (e.g., "show all taps for this card")
CREATE INDEX IF NOT EXISTS idx_attendance_logs_uid
    ON attendance_logs (uid);

-- Index for querying by time range (e.g., "show today's attendance")
CREATE INDEX IF NOT EXISTS idx_attendance_logs_scanned_at
    ON attendance_logs (scanned_at);

-- Composite index for dedup queries (uid + scanned_at)
CREATE INDEX IF NOT EXISTS idx_attendance_logs_uid_scanned_at
    ON attendance_logs (uid, scanned_at);
