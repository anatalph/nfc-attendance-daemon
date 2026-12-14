import fs from 'fs';
import path from 'path';
import { initDb } from '../src/db';
import Database from 'better-sqlite3';

const TEST_DB_PATH = path.join(__dirname, '..', 'data', 'test-attendance.sqlite');

let db: Database.Database;
let insertStmt: Database.Statement;

beforeAll(() => {
  ({ db, insertStmt } = initDb(TEST_DB_PATH));
});

afterAll(() => {
  db.close();
  if (fs.existsSync(TEST_DB_PATH)) {
    fs.unlinkSync(TEST_DB_PATH);
  }
  const walPath = TEST_DB_PATH + '-wal';
  const shmPath = TEST_DB_PATH + '-shm';
  if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
  if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath);
});

test('WAL mode is active', () => {
  const result = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
  expect(result[0].journal_mode).toBe('wal');
});

test('busy_timeout is set to 5000ms', () => {
  const result = db.pragma('busy_timeout') as Array<{ timeout: number }>;
  expect(result[0].timeout).toBe(5000);
});

test('attendance_logs table exists', () => {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='attendance_logs'"
  ).all() as Array<{ name: string }>;
  expect(rows.length).toBe(1);
  expect(rows[0].name).toBe('attendance_logs');
});

test('indexes are created', () => {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_attendance_logs%'"
  ).all() as Array<{ name: string }>;
  const indexNames = rows.map(r => r.name);
  expect(indexNames).toContain('idx_attendance_logs_uid');
  expect(indexNames).toContain('idx_attendance_logs_scanned_at');
  expect(indexNames).toContain('idx_attendance_logs_uid_scanned_at');
});

test('insertStmt.run() inserts a row', () => {
  const uid = 'A1B2C3D4';
  const scannedAt = '2026-04-26T10:00:00.000Z';
  const result = insertStmt.run(uid, scannedAt);
  expect(result.changes).toBe(1);

  const row = db.prepare(
    'SELECT uid, scanned_at FROM attendance_logs WHERE uid = ?'
  ).get(uid) as { uid: string; scanned_at: string };
  expect(row.uid).toBe(uid);
  expect(row.scanned_at).toBe(scannedAt);
});
