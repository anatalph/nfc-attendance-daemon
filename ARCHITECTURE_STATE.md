# Architecture State

## Project
nfc-attendance-daemon — Local NFC attendance tracking daemon for macOS Monterey.

## Language & Build
- **Language**: TypeScript (strict mode, ES2022, CommonJS)
- **Compiler**: `tsc` → emits to `dist/`
- **Test Runner**: Jest via `ts-jest`
- **Config Files**: `tsconfig.json`, `jest.config.js`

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

## Module Interfaces (TypeScript)

### `src/logger.ts`
```ts
import { createLogger } from './src/logger';
const logger: pino.Logger = createLogger({ level: 'info' });
```

### `src/db.ts`
```ts
import { initDb } from './src/db';
const { db, insertStmt } = initDb('data/attendance.sqlite');
```
Return type: `{ db: Database; insertStmt: Statement }`

### `src/nfc-reader.ts`
```ts
import { NfcReader } from './src/nfc-reader';
const reader = new NfcReader({ onUid: (uid) => { ... }, logger });
reader.start();
```
Constructor validates `onUid` is a function. Falls back to `NOOP_DEVICES` stub if `pcscd` is unavailable.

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
- **Source**: `src/index.ts` (entry point)
- **Compiled**: `dist/src/index.js` (runnable)
- **Build**: `npm run build` (tsc + copies schema.sql to dist/)
- **launchd plist**: `deploy/com.nfc-attendance.daemon.plist` → points to `dist/src/index.js`
- **Install**: `cp deploy/com.nfc-attendance.daemon.plist ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist`
- **Logs**: `logs/stdout.log`, `logs/stderr.log`, `logs/daemon.log`
- **Database**: `data/attendance.sqlite` (+ WAL/SHM)

## Constraints Enforced
- Entry-only scans (no exit/checkout)
- No data encryption
- No ORM (raw SQL only)
- No blocking loops (event-driven via `smartcard.Devices`)
- Single listener attachment per `Devices` instance (hardware-robustness rule #3)
- Graceful USB disconnect handling — `reader-detached` and `error` handlers log without crashing (rule #2)
- `new Devices()` failure fallback to `NOOP_DEVICES` stub when pcscd unavailable (rule #2)

## Hardware Robustness Audit
| Rule | Status |
|------|--------|
| 1. Non-Blocking Loop | ✅ |
| 2. Graceful Disconnects | ✅ |
| 3. Memory Leak Prevention | ✅ |
