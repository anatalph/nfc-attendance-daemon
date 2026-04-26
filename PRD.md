# NFC Attendance Daemon — Product Requirements Document

## 1. Overview

A lightweight, unattended macOS daemon that records NFC card-tap attendance events to a local SQLite database. Designed for the ACR155U Smart Card Reader, it runs as a background service via `launchd` and requires no user interaction after deployment.

## 2. Tech Stack

| Layer | Technology | Version |
|-------|-----------|---------|
| Runtime | Node.js | v20.20.2 LTS |
| Package Manager | npm | (ships with Node) |
| Hardware Bridge | `smartcard` (tomkp) via pcsclite | ^3.7.0 |
| Database | `better-sqlite3` (raw, no ORM) | ^11.0.0 |
| Logging | `pino` (structured JSON) | ^9.0.0 |
| Testing | `jest` | ^29.0.0 |
| OS | macOS 12 Monterey | Xcode 14.2 CLI tools |
| Process Manager | macOS `launchd` | native plist |

## 3. Business Logic

### 3.1 Entry-Only Scan System

The daemon records **entry scans only**. There is no exit/checkout tracking. Each NFC tap produces exactly one attendance record (uid, scanned_at).

### 3.2 UID Extraction

- APDU command: `FF CA 00 00 00` (PC/SC pseudo-APDU for contactless UID)
- Response format: `[UID bytes] [SW1] [SW2]`
- Success condition: SW1=0x90, SW2=0x00
- UID stored as uppercase hex string (e.g., `A1B2C3D4`)
- On unexpected SW1/SW2: log warning, skip this tap

### 3.3 3-Second TTL Deduplication Cache

- In-memory `Map<string, number>` mapping UID → last-seen timestamp
- On each valid tap, check if UID exists in cache AND `Date.now() - cachedTs < 3000`
  - If yes → **skip** (duplicate within debounce window)
  - If no → **insert** into database, update cache entry
- Cache entries older than 3 seconds are stale (no explicit eviction needed; lazy evaluation)
- The cache is NOT persisted across restarts — acceptable tradeoff for simplicity

### 3.4 Data Flow

```
ACR155U Reader ──► smartcard 'card-inserted' event
       │
       ▼
  APDU transmit: FF CA 00 00 00
       │
       ▼
  Parse response: extract UID (strip SW1 SW2)
       │
       ▼
  Deduplication cache lookup (3s TTL)
       │
       ├── DUPLICATE → log & skip
       │
       └── NEW → INSERT into attendance_logs
                  └── update cache
                  └── log attendance event
```

### 3.5 Shutdown Flow

```
SIGTERM / SIGINT received
       │
       ▼
  Stop smartcard Devices monitor (devices.stop())
       │
       ▼
  Close SQLite database (db.close())
       │
       ▼
  Exit process with code 0
```

## 4. Error Handling

### 4.1 Hardware Errors

| Condition | Handling |
|-----------|---------|
| Reader physically unplugged | `reader-detached` event → log warning, continue running, wait for `reader-attached` |
| Card transmit failure | `try/catch` around `card.transmit()` → log error, skip this tap |
| Unexpected SW1/SW2 | Log warning with status bytes, skip this tap |
| PC/SC service down | `error` event → log, `Devices` auto-remonitors when service returns |
| Card removed before transmit | `try/catch` → log, skip |

### 4.2 Database Errors

| Condition | Handling |
|-----------|---------|
| DB locked (WAL mitigates) | `better-sqlite3` is synchronous; WAL mode prevents most lock contention |
| Disk full | `try/catch` on INSERT → log critical error, continue (do not crash) |
| Schema corruption | Fatal — log and exit with non-zero code; `launchd` restarts via `KeepAlive` |

### 4.3 Process Signals

- `SIGTERM` / `SIGINT`: Close database, stop `Devices` monitor, exit 0
- `SIGHUP`: Ignored (launchd handles reload)

### 4.4 Hardware Robustness (Mandatory)

Per `.opencode/skills/hardware-robustness.md`:

1. **Non-Blocking Loop**: All hardware listeners are fully asynchronous via `smartcard` event emitters. No `while(true)` polling loops. The `Devices` class yields to the Node.js event loop.
2. **Graceful Disconnects**: `try/catch` wraps every `card.transmit()` call. Listeners for `reader-detached` and `error` events prevent crashes on USB yank. The process waits for `reader-attached` to resume.
3. **Memory Leak Prevention**: Event listeners on `Devices` are attached **once** in the `NfcReader` constructor. No re-attachment on card events. The dedup cache uses lazy evaluation (no timer-based cleanup that could leak).

## 5. Deployment — launchd

### 5.1 Plist Configuration

- **Label**: `com.nfc-attendance.daemon`
- **Install path**: `~/Library/LaunchAgents/com.nfc-attendance.daemon.plist`
- **ProgramArguments**: `[/absolute/path/to/node, /absolute/path/to/nfc-attendance-daemon/src/index.js]`
- **WorkingDirectory**: `/absolute/path/to/nfc-attendance-daemon`
- **RunAtLoad**: `true`
- **KeepAlive**: `<dict><key>SuccessfulExit</key><false/></dict>` (restart only on crash, not clean exit)
- **StandardOutPath**: `WorkingDirectory` + `/logs/stdout.log`
- **StandardErrorPath**: `WorkingDirectory` + `/logs/stderr.log`

### 5.2 Install/Uninstall Commands

```bash
# Install daemon
cp deploy/com.nfc-attendance.daemon.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist

# Unload (stop)
launchctl unload ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist

# Reload (after plist change)
launchctl unload ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist
launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist

# Check status
launchctl list | grep nfc-attendance
```

## 6. Constraints

1. **No data encryption** — UID values stored as plaintext hex
2. **No ORM** — Raw SQL via `better-sqlite3` only
3. **No pm2** — `launchd` is the only process manager
4. **Single reader** — Designed for one ACR155U plugged into the host Mac
5. **Node.js v20 only** — Uses N-API native modules; no older Node support
6. **macOS Monterey only** — pcsclite framework availability guaranteed on 12.x
7. **Entry-only** — No exit/checkout tracking
8. **No network** — Pure local daemon; no API endpoints, no remote sync
9. **No blocking loops** — Hardware listener is fully asynchronous (per hardware-robustness.md)
10. **No listener duplication** — Event listeners attached once in constructor (per hardware-robustness.md)

## 7. Non-Functional Requirements

- **Startup time**: < 2 seconds to first read-ready state
- **Memory ceiling**: < 50 MB RSS under normal operation
- **Tap latency**: < 100 ms from physical tap to DB insert
- **Uptime**: Unattended 24/7 operation with crash-only restart via launchd

## 8. Module Interface Contracts

### `src/logger.js`

```
export: createLogger(options?)
returns: pino.Logger instance
  - level: 'info' (default)
  - transport: pino.destination({ dest: 'logs/daemon.log', mkdir: true })
  - also pipes to stdout for launchd StandardOutPath
```

### `src/db.js`

```
export: initDb(dbPath?)
params: dbPath — path to SQLite file (default: 'data/attendance.sqlite')
returns: { db, insertStmt }
  - db: better-sqlite3 Database instance (WAL mode, busy_timeout 5000ms)
  - insertStmt: prepared statement for INSERT INTO attendance_logs (uid, scanned_at)
behavior:
  - Creates data/ directory if missing
  - Runs schema.sql DDL (CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS)
  - Sets PRAGMA journal_mode=WAL, synchronous=NORMAL, foreign_keys=ON, busy_timeout=5000
```

### `src/nfc-reader.js`

```
export: class NfcReader
constructor: new NfcReader({ onUid(uid) })
  - Instantiates smartcard.Devices
  - Attaches ALL event listeners ONCE in constructor (no re-attachment)
  - Implements 3s TTL dedup cache (Map<string, number>)
events handled:
  - card-inserted → transmit APDU → parse UID → dedup check → onUid(uid)
  - card-removed → log.debug
  - reader-attached → log.info
  - reader-detached → log.warn, do NOT crash
  - error → log.error, do NOT crash
methods:
  - start(): calls devices.start()
  - stop(): calls devices.stop()
APDU handling:
  - Buffer.from([0xFF, 0xCA, 0x00, 0x00, 0x00])
  - Valid response: last 2 bytes === 0x90 0x00
  - UID: response.slice(0, -2).toString('hex').toUpperCase()
  - All transmit calls wrapped in try/catch
  - card.transmit is async; must await result
```

### `src/index.js`

```
entry point:
  1. Create logger via createLogger()
  2. Init DB via initDb()
  3. Create NfcReader with onUid callback:
     - dedup check (handled inside NfcReader)
     - insertStmt.run({ uid, scanned_at: new Date().toISOString() })
     - logger.info({ uid }, 'Attendance recorded')
  4. Call reader.start()
  5. Attach SIGTERM/SIGINT handler:
     - reader.stop()
     - db.close()
     - process.exit(0)
```
