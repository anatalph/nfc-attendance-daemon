import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

export function initDb(dbPath?: string): { db: Database.Database; insertStmt: Database.Statement } {
  const resolvedPath = dbPath || 'data/attendance.sqlite';

  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  const db = new Database(resolvedPath);

  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const schemaSql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  db.exec(schemaSql);

  const insertStmt = db.prepare(
    'INSERT INTO attendance_logs (uid, scanned_at) VALUES (?, ?)'
  );

  return { db, insertStmt };
}
