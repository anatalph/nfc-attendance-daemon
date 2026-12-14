# NFC Attendance Daemon — Technical Documentation

## 1. Overview

The NFC Attendance Daemon is a single-purpose, event-driven background process that listens for NFC card taps via the ACR155U Smart Card Reader and records each unique tap to a local SQLite database. It is designed for zero-touch deployment on macOS Monterey via `launchd`.

**Key properties**: No network I/O. No encryption. No UI. Entry-only (no check-out). Deduplication via 3-second in-memory TTL cache.

---

## 2. Architecture

### 2.1 Module Graph

```
src/index.ts          ← entry point, wires everything together
  ├── src/logger.ts   ← pino logger (stdout + file)
  ├── src/db.ts       ← SQLite init (WAL, schema, prepared INSERT)
  └── src/nfc-reader.ts ← smartcard.Devices wrapper (event listeners, APDU, dedup)
```

### 2.2 Data Flow (End-to-End)

```
                      ┌─────────────────┐
                      │  ACR155U Reader  │
                      │  (PC/SC device)  │
                      └────────┬────────┘
                               │ card physically tapped
                               ▼
               ┌──────────────────────────────┐
               │  smartcard.Devices           │
               │  emits 'card-inserted' event │
               └──────────────┬───────────────┘
                              │
                              ▼
 ┌─────────────────────────────────────────────────────────┐
 │  NfcReader._handleCardInserted(event)                   │
 │                                                         │
 │  1. await card.transmit(Buffer from [FF CA 00 00 00])   │
 │     └── try/catch: failure → log error, return          │
 │                                                         │
 │  2. Validate response.length ≥ 2                        │
 │     └── too short → log warn, return                    │
 │                                                         │
 │  3. Check SW1=0x90, SW2=0x00                            │
 │     └── unexpected → log warn, return                   │
 │                                                         │
 │  4. Extract UID: response[0..-2] → hex → uppercase      │
 │     └── empty → log warn, return                        │
 │                                                         │
 │  5. Dedup cache check: Map<UID, timestamp>              │
 │     └── seen within 3s → log debug, return              │
 │                                                         │
 │  6. onUid(uid) callback                                 │
 │     └── update cache                                    │
 └──────────────────────┬──────────────────────────────────┘
                        │
                        ▼
 ┌──────────────────────────────────────────┐
 │  index.ts onUid callback                 │
 │                                          │
 │  insertStmt.run(uid, ISO timestamp)      │
 │  logger.info({ uid }, 'Attendance recorded')│
 └──────────────────────┬───────────────────┘
                        │
                        ▼
               ┌────────────────┐
               │  SQLite (WAL)  │
               │  attendance_logs│
               └────────────────┘
```

---

## 3. Component Reference

### 3.1 `src/index.ts` — Entry Point

**Role**: Bootstrap, wire, and lifecycle management.

**Sequence**:
1. `createLogger()` — dual-stream pino logger
2. `initDb()` — opens SQLite in WAL mode, runs schema, returns `{ db, insertStmt }`
3. `new NfcReader({ onUid, logger })` — constructs reader, attaches all listeners
4. `reader.start()` — begins monitoring PC/SC for card events
5. Signal handlers — `SIGTERM`/`SIGINT` → `shutdown()` → `reader.stop()` → `db.close()` → `process.exit(0)`

**The `shutdown()` function**:
- Logs the signal name
- Calls `reader.stop()` (stops PC/SC monitoring)
- Calls `db.close()` (sync close, flushes WAL)
- Calls `process.exit(0)` (launchd interprets exit 0 as intentional stop, won't restart)

---

### 3.2 `src/nfc-reader.ts` — Hardware Abstraction

**Role**: Owns the `smartcard.Devices` instance. Translates raw PC/SC events into validated, deduplicated UID callbacks.

#### Constructor

| Parameter | Required | Purpose |
|-----------|----------|---------|
| `onUid` | Yes | Callback `(uid: string) => void` invoked with validated+deduplicated UID |
| `logger` | No | Pino-compatible logger; falls back to `console.*` with labels |
| `devices` | No | Injected `Devices` instance (used by tests to mock `smartcard`) |

Initialization order:
1. Validate `onUid` is a function — throw `TypeError` if not
2. Set up logger (provided or console fallback)
3. `try { new Devices() } catch { NOOP_DEVICES }` — graceful failure when pcscd absent
4. Attach **all 5 event listeners once** in constructor (hardware-robustness rule #3)

#### Event Listeners

| Event | Handler | Crash-safe? |
|-------|---------|-------------|
| `reader-attached` | `log.info({ reader })` | ✅ |
| `reader-detached` | `log.warn({ reader })` | ✅ |
| `error` | `log.error({ err })` | ✅ |
| `card-inserted` | async → `_handleCardInserted` → `.catch(log.error)` | ✅ |
| `card-removed` | `log.debug({ reader })` | ✅ |

#### `_handleCardInserted(event)` — The Core Pipeline

This is the only code path that changes database state. Every other handler is read-only logging.

```
                    ┌──────────────┐
                    │ card inserted │
                    └──────┬───────┘
                           │
                    ┌──────▼──────┐  try/catch
                    │ transmit    │───fail──► log.error, RETURN
                    │ APDU        │
                    └──────┬──────┘
                           │ OK
                    ┌──────▼──────┐
                    │ len ≥ 2?    │───no───► log.warn, RETURN
                    └──────┬──────┘
                           │ yes
                    ┌──────▼──────┐
                    │ SW=90 00?   │───no───► log.warn, RETURN
                    └──────┬──────┘
                           │ yes
                    ┌──────▼──────┐
                    │ UID non-    │───no───► log.warn, RETURN
                    │ empty?      │
                    └──────┬──────┘
                           │ yes
                    ┌──────▼──────┐
                    │ dup within  │───yes──► log.debug, RETURN
                    │ 3000ms?     │
                    └──────┬──────┘
                           │ no
                    ┌──────▼──────┐
                    │ cache +     │
                    │ onUid(uid)  │
                    └─────────────┘
```

#### Deduplication Cache

- **Data structure**: `Map<string, number>` (UID → `Date.now()` timestamp)
- **TTL**: 3000ms (3 seconds)
- **Eviction**: Lazy — entries are only checked when a matching UID is tapped again. The stale entry is compared against current time; if `now - cachedTs ≥ 3000`, it passes through and the cache entry is updated.
- **No cleanup timers**: No `setInterval` or `setTimeout` for cache eviction. This avoids timer-based memory leaks and GC pressure.

#### NOOP_DEVICES Stub

When `new Devices()` throws (pcscd not running), the constructor falls back to a stub that accepts `.on()`, `.start()`, and `.stop()` calls silently. The daemon stays alive, logging the error, and `launchd` does not restart it (it's not a crash).

---

### 3.3 `src/db.ts` — Database Layer

**Export**: `initDb(dbPath?: string): { db: Database, insertStmt: Statement }`

**Defaults**: `dbPath` = `'data/attendance.sqlite'`

**Startup sequence**:
1. `fs.mkdirSync(dir, { recursive: true })` — creates `data/` if missing
2. `new Database(path)` — opens SQLite (creates file if missing)
3. PRAGMAs:
   - `journal_mode = WAL` — write-ahead logging for concurrent reads
   - `synchronous = NORMAL` — safe tradeoff for local storage
   - `foreign_keys = ON` — referential integrity
   - `busy_timeout = 5000` — wait up to 5s for lock release
4. `db.exec(schemaSql)` — idempotent DDL (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`)
5. `db.prepare('INSERT INTO attendance_logs ...')` — prepared statement for hot-path reuse

**Why a prepared statement**: The INSERT is called on every card tap. Pre-compiling avoids SQL parsing overhead on every invocation.

**Schema loading**: Reads `schema.sql` from disk at startup via `path.join(__dirname, '..', 'schema.sql')`. In the compiled output (`dist/src/db.js`), `__dirname` resolves to `dist/src/`, so `..` reaches `dist/` where the build script copies `schema.sql`.

---

### 3.4 `src/logger.ts` — Logging

**Export**: `createLogger(options?: LoggerOptions): pino.Logger`

**Options**:
| Option | Default | Purpose |
|--------|---------|---------|
| `level` | `'info'` | Log level (trace, debug, info, warn, error, fatal) |
| `logDir` | `'logs'` | Directory for file output |
| `logFile` | `'daemon.log'` | Log file name |

**Dual output**:
- **stdout** → captured by launchd's `StandardOutPath` → `logs/stdout.log`
- **File** → `pino.destination({ dest, mkdir: true })` → `logs/daemon.log`

Both streams receive the same structured JSON log lines. This means all pino messages appear in both stdout.log and daemon.log. The file stream provides persistence; stdout provides launchd integration.

---

### 3.5 `schema.sql` — Database Schema

**Table**: `attendance_logs`

| Column | Type | Constraint | Purpose |
|--------|------|-----------|---------|
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT | Synthetic row ID |
| `uid` | TEXT | NOT NULL | NFC card UID as uppercase hex |
| `scanned_at` | TEXT | NOT NULL, DEFAULT `datetime('now','localtime')` | ISO timestamp |

**Indexes**:
- `idx_attendance_logs_uid` — find all taps for a given card
- `idx_attendance_logs_scanned_at` — find taps within a time range
- `idx_attendance_logs_uid_scanned_at` — composite cover for both patterns

**PRAGMAs** (set by `db.ts` at startup):
- `journal_mode = WAL` — non-blocking reads during writes
- `synchronous = NORMAL` — safe after OS crash, fastest commit
- `busy_timeout = 5000` — avoids `SQLITE_BUSY` errors under contention

---

## 4. Edge Cases

### 4.1 Reader Not Plugged In at Startup

`new Devices()` throws. Constructor catches it, logs the error, and sets `this._devices = NOOP_DEVICES`. The daemon starts successfully with a no-op stub. All `.on()`, `.start()`, `.stop()` calls succeed silently. The daemon stays alive, waiting for pcscd/reader to become available.

**Limitation**: The stub does not automatically reconnect when pcscd starts. A manual `SIGHUP` or relaunch is needed to reinitialize.

### 4.2 Reader Unplugged While Running

`smartcard.Devices` emits `reader-detached`. Handler logs a warning with the reader name. No crash. The daemon continues running. When the reader is re-plugged, `reader-attached` fires and the daemon resumes normal operation automatically.

### 4.3 pcscd Service Crashes

`smartcard.Devices` emits `error`. Handler logs the error. The daemon continues. `smartcard.Devices` internally re-monitors and reconnects when pcscd becomes available again, emitting `reader-attached`.

### 4.4 Multiple Rapid Taps (Same Card)

Each physical tap triggers a `card-inserted` event. The first tap: UID extracted, not in cache → recorded. Second tap within 3s: UID matches cache entry, `Date.now() - cacheTs < 3000` → skipped (logged at debug level). Third tap after 3s: cache entry is stale → recorded, cache updated.

### 4.5 Card Held on Reader

Some readers emit repeated `card-inserted` events while a card is held. Each event goes through the dedup cache. Only the first within any 3-second window is recorded. All subsequent are deduplicated.

### 4.6 Card Removed During APDU Transmit

`card.transmit()` returns a rejected promise. The `try/catch` block catches it, logs "Card transmit failed", and returns. No record created. No crash.

### 4.7 Corrupt / Unexpected APDU Response

| Scenario | Detection | Handling |
|----------|-----------|---------|
| Response too short (< 2 bytes) | `response.length < 2` | Log warning, skip |
| Invalid SW bytes (not 0x90 0x00) | `sw1 !== 0x90 or sw2 !== 0x00` | Log warning with SW values, skip |
| Empty UID (only SW bytes) | `uid === ''` after slicing | Log warning, skip |
| `null` response | `!response` check | Log warning, skip |

### 4.8 Database Disk Full

`insertStmt.run()` throws when SQLite cannot write to disk. This exception propagates to `_handleCardInserted`, which is wrapped in `.catch()` on the `card-inserted` listener. The error is logged. The daemon continues running (no crash). However, all subsequent inserts will also fail until disk space is freed.

### 4.9 Database File Corrupted

SQLite detects corruption on `db.exec(schemaSql)` or `insertStmt.run()`. In `initDb`, this is uncaught and will crash the daemon on startup. `launchd` sees exit ≠ 0 and, with `SuccessfulExit = false` in `KeepAlive`, restarts the daemon. The daemon will crash again on the next startup — effectively a crash loop that alerts operators via `launchd` logs.

### 4.10 Concurrent Card Taps (Multiple Readers)

Not supported. The daemon is designed for a single ACR155U reader. If multiple readers are connected, `smartcard.Devices` will discover all of them, but the dedup cache is global (not per-reader). This could lead to unexpected deduplication across readers. Use one reader per daemon instance.

### 4.11 Process Killed (SIGKILL)

`SIGKILL` cannot be caught. The daemon terminates immediately. SQLite's WAL mode ensures database integrity — unfinished transactions are rolled back on next open. The `-wal` and `-shm` files are temporary and will be cleaned up. No data corruption.

### 4.12 SIGTERM Arriving During Card Transmission

The `card-inserted` handler is `async` but not cancellable. If SIGTERM arrives while `await card.transmit(...)` is in-flight, the transmit completes (or fails), the handler runs to completion or catches the error, and THEN the signal handler fires. This is because Node.js processes signals between event loop ticks, not mid-await. The graceful shutdown runs after the current card handler finishes.

### 4.13 UID with Leading Null Bytes

`response.subarray(0, -2)` preserves all bytes before SW. `Buffer.toString('hex')` produces a hex string including leading zeros (e.g., `00A1B2C3`). The UID is stored as-is. The dedup cache uses the full hex string as key, so `00A1B2C3` and `A1B2C3` are distinct entries (correct behavior — different cards).

### 4.14 Memory Growth from Dedup Cache

The `Map<string, number>` grows with each unique UID seen. For a typical attendance system with <10,000 unique cards, this is negligible (~1 MB). For extremely long uptime (months/years) with many unique UIDs, the cache grows unboundedly. Lazy eviction is only triggered on re-tap of the same UID. If a UID is tapped once and never again, its cache entry lives forever.

**Mitigation**: This is acceptable for the target use case (fixed attendee population). If needed, a periodic cleanup sweep of entries older than, say, 1 hour could be added.

### 4.15 Multiple Instances (Duplicate launchd Jobs)

If the same plist is loaded twice, two daemon processes will run. Both will open the same SQLite database. WAL mode supports multiple concurrent readers and one writer. With two writers, one may encounter `SQLITE_BUSY` and retry via `busy_timeout`. This is functional but wasteful. Not a recommended configuration.

### 4.16 Timezone Changes

`scanned_at` defaults to `` datetime('now', 'localtime') `` in SQLite, which uses the system's local time. If the system timezone changes while the daemon is running, already-inserted rows retain their original localtime string. New rows will use the new timezone. Queries across the boundary should filter by `scanned_at` string comparison or convert to UTC.

---

## 5. Deployment

### 5.1 Build

```bash
npm run build
```

This runs:
1. `tsc` — compiles `src/**/*.ts` to `dist/src/**/*.js`
2. `cp schema.sql dist/` — copies the schema so `db.ts` can read it at runtime

### 5.2 launchd Plist

**File**: `deploy/com.nfc-attendance.daemon.plist`

**Key behaviors**:
| Key | Value | Effect |
|-----|-------|--------|
| `RunAtLoad` | `true` | Starts immediately on load (and at boot if loaded) |
| `KeepAlive` | `SuccessfulExit → false` | Restarts ONLY on crash/abnormal exit; clean exit (0) is permanent |
| `StandardOutPath` | `logs/stdout.log` | Pino stdout captured here |
| `StandardErrorPath` | `logs/stderr.log` | Uncaught errors captured here |

### 5.3 Install

```bash
npm run build
cp deploy/com.nfc-attendance.daemon.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist
```

### 5.4 Verify

```bash
# Is it running?
launchctl list | grep nfc-attendance

# See logs
cat logs/stdout.log
cat logs/daemon.log

# Query attendance
sqlite3 data/attendance.sqlite "SELECT * FROM attendance_logs ORDER BY scanned_at DESC LIMIT 10;"
```

### 5.5 Stop / Uninstall

```bash
launchctl unload ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist
rm ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist
```

---

## 6. Troubleshooting

| Symptom | Diagnosis | Fix |
|---------|-----------|-----|
| Daemon exits immediately | `logs/stderr.log` shows ENOENT for `schema.sql` | Run `npm run build` to copy schema to `dist/` |
| Daemon exits immediately | `logs/stderr.log` shows EACCES | Check `data/` and `logs/` directory permissions |
| "Failed to initialize smartcard Devices" in logs | pcscd not running | `sudo /usr/sbin/pcscd` or install ACS driver |
| Cards not detected | Launch in foreground (`node dist/src/index.js`) to see if reader events fire | Check reader USB connection |
| Duplicate entries despite dedup | Two daemon instances running | `launchctl list \| grep nfc` — unload duplicates |
| "SQLITE_BUSY" in logs | Disk contention or two writers | `busy_timeout = 5000` should handle it; increase if needed |
| Memory creeping up over months | Dedup cache holds stale single-tap UIDs | Restart daemon (acceptable for attendance use case) |