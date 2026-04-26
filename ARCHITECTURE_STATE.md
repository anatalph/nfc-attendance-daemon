# Architecture State

## Project
nfc-attendance-daemon — Local NFC attendance tracking daemon for macOS Monterey.

## Active Schema
SQLite 3.x via `better-sqlite3` with WAL mode enabled.

### Tables
| Table | Purpose |
|-------|---------|
| `attendance_logs` | One row per valid UID tap (post-deduplication) |

### Columns
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT |
| `uid` | TEXT | NOT NULL |
| `scanned_at` | TEXT | NOT NULL, DEFAULT datetime('now', 'localtime') |

### Indexes
- `idx_attendance_logs_uid` — Query by UID
- `idx_attendance_logs_scanned_at` — Query by time range
- `idx_attendance_logs_uid_scanned_at` — Composite dedup queries

## Module Interfaces

### `src/logger.js`
```js
const { createLogger } = require('./src/logger');
const logger = createLogger({ level: 'info' });
```

### `src/db.js`
```js
const { initDb } = require('./src/db');
const { db, insertStmt } = initDb('data/attendance.sqlite');
```

### `src/nfc-reader.js`
```js
const { NfcReader } = require('./src/nfc-reader');
const reader = new NfcReader({ onUid: (uid) => { ... }, logger });
reader.start();
```

## Data Flow
```
ACR155U Reader
    │
    ▼
smartcard 'card-inserted' event
    │
    ▼
transmit APDU: FF CA 00 00 00
    │
    ▼
Parse UID (strip SW1=0x90, SW2=0x00)
    │
    ▼
3s TTL dedup cache check
    │
    ├── DUPLICATE → skip
    │
    └── NEW → INSERT INTO attendance_logs (uid, scanned_at)
              └── log attendance event
```

## Deployment
- **launchd plist**: `deploy/com.nfc-attendance.daemon.plist`
- **Install**: `cp deploy/com.nfc-attendance.daemon.plist ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist`
- **Logs**: `logs/stdout.log`, `logs/stderr.log`, `logs/daemon.log`
- **Database**: `data/attendance.sqlite` (+ WAL/SHM)

## Constraints Enforced
- Entry-only scans (no exit/checkout)
- No data encryption
- No ORM (raw SQL only)
- No blocking loops (event-driven)
- Single listener attachment per device
- Graceful USB disconnect handling
