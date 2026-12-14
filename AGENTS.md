# AGENTS.md — nfc-attendance-daemon

## Quick Start

```bash
npm install --cache ./.npm-cache   # root-owned cache workaround
npm run build                       # tsc + copies schema.sql to dist/
npm test                            # 26 tests via ts-jest
npm start                           # build then run dist/src/index.js
```

## Architecture (4 modules, 1 entry)

```
src/index.ts         ← bootstrap: logger → db → nfc-reader → start
  ├── src/logger.ts  ← pino dual-stream (stdout + logs/daemon.log)
  ├── src/db.ts      ← SQLite WAL init, schema bootstrap, prepared INSERT
  └── src/nfc-reader.ts ← smartcard.Devices wrapper, APDU, 3s dedup cache
```

All sources are TypeScript (strict, ES2022, CommonJS). Compiled output goes to `dist/src/`. Entry point is `dist/src/index.js`, **not** `dist/index.js`.

## Build GOTCHA

`db.ts` reads `schema.sql` from `path.join(__dirname, '..', 'schema.sql')`. At runtime, `__dirname` is `dist/src/`, so `..` resolves to `dist/`. The `build` script copies `schema.sql` to `dist/`. If you move files or change the build pipeline, this path breaks.

## Hardware Robustness (READ BEFORE MODIFYING NFC CODE)

`.opencode/skills/hardware-robustness.md` mandates three rules. Violating any is a bug:

1. **Non-blocking** — no `while(true)`, no sync loops. Event-driven via `smartcard.Devices` emitters.
2. **Graceful disconnects** — `try/catch` around `card.transmit()`. `reader-detached` and `error` events must log, never throw. USB yank must not crash the process.
3. **Memory leak prevention** — attach `Devices` event listeners **once** in constructor. Never re-attach on `card-inserted` events.

Current status: all three pass (audited 2026-04-26).

## Constraints (DO NOT BREAK)

- **Entry-only scans** — no exit/checkout tracking
- **No encryption** — UIDs stored as plaintext hex
- **No ORM** — raw SQL via `better-sqlite3` only
- **No pm2** — daemonized via macOS `launchd` plist only
- **No network** — pure local daemon, no API endpoints
- **Node v20.20.2** — uses N-API native modules
- **npm only** — `package-lock.json` must exist, no yarn
- **Single reader** — one ACR155U per daemon instance
- **3-second dedup TTL** — in-memory `Map<UID, timestamp>`, lazy eviction

## Commands

| Task | Command |
|------|---------|
| Type check (no emit) | `npx tsc --noEmit` |
| Single test file | `npm test -- test/db.test.ts` |
| Full test suite | `npm test` |
| Validate plist | `plutil -lint deploy/com.nfc-attendance.daemon.plist` |
| Install daemon | `cp deploy/*.plist ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist` |
| Uninstall | `launchctl unload ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist && rm ~/Library/LaunchAgents/com.nfc-attendance.daemon.plist` |

There is no lint script, formatter, or `npm run typecheck` — the only static check is `npx tsc --noEmit`.

## Runtime-created directories

`data/` (SQLite DB + WAL/SHM) and `logs/` (daemon.log) are created at runtime by `db.ts` and `logger.ts`. They are in `.gitignore`. Do not commit them.

## State Tracking

`ARCHITECTURE_STATE.md` is a living document. Update it after every major change (new modules, schema changes, flow changes). The constraints section and hardware robustness audit table must stay current.

**GOTCHA**: `ARCHITECTURE_STATE.md` Module Interfaces section lists import paths as `'./src/logger'`, `'./src/db'`, etc. The actual paths omit `src/` (e.g., `'./logger'`). Trust the actual source files.

## Outdated Docs

`FOLDER_STRUCTURE.md` was written during Phase 1 planning and still references `.js` files. The project was migrated to `.ts`. Trust the actual filesystem, not that document's file names.

## Tests

26 tests, all pass. NFC reader tests mock `smartcard.Devices` — no hardware required. DB tests use a temporary path (`data/test-attendance.sqlite`) and clean up WAL/SHM files on teardown. Logger test uses a temp directory for file output.

## Troubleshooting

| Symptom | Likely Cause |
|---------|-------------|
| `ENOENT: schema.sql` at startup | Forgot `npm run build` (schema not copied to `dist/`) |
| `EACCES` on npm install | Root-owned cache — use `--cache ./.npm-cache` |
| Daemon exits with 0 immediately | No reader + clean exit = expected; check `logs/daemon.log` |
| "Failed to initialize smartcard Devices" | pcscd not running — daemon falls back to NOOP_DEVICES stub |
