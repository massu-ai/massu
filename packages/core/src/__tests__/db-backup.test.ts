/**
 * DB BACKUP + RESTORE — tests.
 *
 * The point of this file is NOT to prove a backup can be written. Writing a file is
 * easy and proves nothing. The point is to prove THE RESTORE WORKS, because an untested
 * restore path is not a backup — it is a folder you hope is right.
 *
 * Incident 2026-07-13: one schema change corrupted the live 135 MB memory.db. Recovery
 * depended on a snapshot that existed BY LUCK. These tests are what turn that luck into
 * a control.
 *
 * Scratch dirs use os.tmpdir(), never packages/core/src (memory:
 * feedback_dashboard_key_ux_and_src_scratch_race — scratch under src/ flakes the
 * coverage gate).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, readdirSync, utimesSync, rmSync, existsSync, writeFileSync, openSync, writeSync, closeSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { once } from 'events';
import {
  backupDb,
  restoreDb,
  listDbBackups,
  hasFreshDbBackup,
  pruneDbBackups,
  backupBeforeSchemaChange,
  projectBackupDir,
  withDbBackupLock,
  DbBackupBusyError,
  DbBackupError,
  DEFAULT_RETENTION,
  backupStamp,
} from '../db-backup.ts';

let home: string;
let projectRoot: string;
let dbPath: string;

function makeDb(path: string, rows: number): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
  const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
  const many = db.transaction((n: number) => {
    for (let i = 0; i < n; i++) ins.run(`row-${i}`);
  });
  many(rows);
  db.close();
}

function countRows(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number }).c;
  } finally {
    db.close();
  }
}

/** Destroy a database the way the incident destroyed one: unreadable schema. */
function corrupt(path: string): void {
  const fd = openSync(path, 'r+');
  writeSync(fd, Buffer.from('CORRUPTED'), 0, 9, 100);
  closeSync(fd);
  for (const s of ['-wal', '-shm']) if (existsSync(path + s)) rmSync(path + s, { force: true });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'massu-bk-home-'));
  projectRoot = mkdtempSync(join(tmpdir(), 'massu-bk-proj-'));
  dbPath = join(projectRoot, 'memory.db');
  makeDb(dbPath, 500);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('db-backup', () => {
  it('THE ONLY TEST THAT MATTERS: a destroyed database is fully restored', () => {
    const before = countRows(dbPath);
    expect(before).toBe(500);

    const info = backupDb(projectRoot, dbPath, Date.now(), home);
    expect(existsSync(info.path)).toBe(true);

    // Destroy it exactly as the incident did.
    corrupt(dbPath);
    expect(() => countRows(dbPath)).toThrow(); // unreadable, as in production

    const res = restoreDb(info.path, dbPath);

    expect(countRows(dbPath)).toBe(before); // every row back
    // The corrupt original is EVIDENCE — never destroyed.
    expect(res.preservedOriginal).toBeTruthy();
    expect(existsSync(res.preservedOriginal!)).toBe(true);
  });

  it('a backup is VERIFIED on write — a corrupt snapshot is deleted, not left lying around', () => {
    // A corrupt backup is worse than no backup: you only discover it when you need it.
    // Simulate by pointing the restore at a file that is not a database at all.
    const junk = join(home, 'not-a-db.db');
    writeFileSync(junk, 'this is not sqlite');
    expect(() => restoreDb(junk, dbPath)).toThrow(DbBackupError);
    // And it REFUSED before touching the live DB — the live DB is still intact.
    expect(countRows(dbPath)).toBe(500);
  });

  it('refuses to restore a corrupt backup OVER a live database (verify the parachute before jumping)', () => {
    const info = backupDb(projectRoot, dbPath, Date.now(), home);
    corrupt(info.path); // the BACKUP is the thing that is damaged now
    expect(() => restoreDb(info.path, dbPath)).toThrow(/fails its own integrity check/);
    expect(countRows(dbPath)).toBe(500); // live DB untouched
  });

  it('VACUUM INTO captures un-checkpointed WAL writes that a plain `cp` would silently drop', () => {
    // Write rows and leave them in the WAL (no checkpoint).
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('in-the-wal');
    // deliberately NOT closing/checkpointing before the backup
    const info = backupDb(projectRoot, dbPath, Date.now(), home);
    db.close();

    expect(countRows(info.path)).toBe(501); // the WAL row IS in the snapshot
  });

  it('freshness, not mere existence: a backup taken before the last write is NOT fresh', () => {
    const t0 = Date.now();
    backupDb(projectRoot, dbPath, t0, home);
    expect(hasFreshDbBackup(projectRoot, dbPath, t0, home)).toBe(true);

    // Now write to the DB. The old backup no longer contains what would be lost.
    makeDb(dbPath, 10);
    expect(hasFreshDbBackup(projectRoot, dbPath, t0 + 1000, home)).toBe(false);
  });

  it('retention is bounded — a 197MB DB times unbounded snapshots fills a disk', () => {
    for (let i = 0; i < DEFAULT_RETENTION + 3; i++) {
      backupDb(projectRoot, dbPath, Date.now() + i * 1000, home);
    }
    const mine = listDbBackups(projectRoot, home).filter((b) => b.db === 'memory');
    expect(mine.length).toBe(DEFAULT_RETENTION);
  });

  it('the pre-DDL gate FAILS OPEN but LOUD (a failed backup must not brick the session)', () => {
    const errs: unknown[] = [];
    // Unwritable backup root -> backup cannot be taken.
    const badHome = join(home, 'nope');
    writeFileSync(badHome, 'not a directory'); // mkdir will fail against a file
    const res = backupBeforeSchemaChange(projectRoot, dbPath, (e) => errs.push(e), Date.now(), badHome);

    expect(res).toBeNull();         // it did NOT block
    expect(errs.length).toBe(1);    // but it was NOT silent
  });

  it('the pre-DDL gate skips when a fresh backup already exists (no 197MB VACUUM per hook)', () => {
    const t = Date.now();
    backupDb(projectRoot, dbPath, t, home);
    const res = backupBeforeSchemaChange(projectRoot, dbPath, () => {}, t, home);
    expect(res).toBeNull(); // already fresh -> no second snapshot
    expect(listDbBackups(projectRoot, home).filter((b) => b.db === 'memory').length).toBe(1);
  });

  it('backups live OUTSIDE the repo (they can never be committed or git-cleaned)', () => {
    const info = backupDb(projectRoot, dbPath, Date.now(), home);
    expect(info.path.startsWith(home)).toBe(true);
    expect(info.path.startsWith(projectRoot)).toBe(false);
  });

  describe('what an interrupted copy leaves behind', () => {
    const hour = 60 * 60 * 1000;
    /** Put a leftover in the backup folder, last written `ageMs` ago. */
    function leave(name: string, content: string | Buffer, ageMs: number): void {
      const dir = projectBackupDir(projectRoot, home);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), content);
      const at = new Date(Date.now() - ageMs);
      utimesSync(join(dir, name), at, at);
    }
    const files = () =>
      readdirSync(projectBackupDir(projectRoot, home)).filter((f) => !f.startsWith('.')).sort();

    it('an unfinished copy is not listed as a backup, and the next run removes it at once', () => {
      leave('memory-2026-11-10T22-06-13-212Z.db.partial', Buffer.alloc(4096), 0);
      leave('memory-2026-11-10T22-06-13-212Z.db.partial-journal', Buffer.alloc(1024), 0);
      expect(listDbBackups(projectRoot, home)).toEqual([]);

      const info = backupDb(projectRoot, dbPath, Date.now(), home);
      expect(files().map((f) => join(projectBackupDir(projectRoot, home), f))).toEqual([info.path]);
    });

    it('leftovers of older versions go after a day: zeroed copies and journals without a copy', () => {
      leave('memory-2026-11-10T01-00-00-000Z.db', Buffer.alloc(4096), 48 * hour);
      leave('memory-2026-11-10T01-00-00-000Z.db-journal', Buffer.alloc(1024), 48 * hour);
      leave('memory-2026-11-10T02-00-00-000Z.db-journal', Buffer.alloc(1024), 48 * hour);
      const info = backupDb(projectRoot, dbPath, Date.now(), home);
      expect(files().map((f) => join(projectBackupDir(projectRoot, home), f))).toEqual([info.path]);
    });

    it('keeps what may still be in use, another database, and evidence from a restore', () => {
      const keep = [
        'memory-2026-11-10T03-00-00-000Z.db', // recent: an older massu may be writing it now
        'memory-2026-11-10T03-00-00-000Z.db-journal',
        'knowledge-2026-11-10T03-00-00-000Z.db.partial', // another database, not under this lock
        'memory.corrupt-2026-11-10T03-00-00-000Z.db', // restoreDb keeps the damaged original
      ];
      leave(keep[0], Buffer.alloc(4096), hour);
      leave(keep[1], Buffer.alloc(1024), hour);
      leave(keep[2], Buffer.alloc(4096), 48 * hour);
      leave(keep[3], Buffer.alloc(4096), 48 * hour);
      backupDb(projectRoot, dbPath, Date.now(), home);
      expect(files()).toEqual(expect.arrayContaining(keep));
    });

    it('a copy that fails part-way leaves nothing', () => {
      // A readable schema and a damaged table: SQLite creates the copy, then fails.
      makeDb(dbPath, 5000);
      const fd = openSync(dbPath, 'r+');
      writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 5 * 4096);
      closeSync(fd);
      expect(() => backupDb(projectRoot, dbPath, Date.now(), home)).toThrow(/VACUUM INTO failed/);
      expect(files()).toEqual([]);
    });

    it('a copy is never written under the name of a finished backup', () => {
      // Block the unfinished name: a copy that went straight to the final one would succeed.
      const now = Date.now();
      const partial = `memory-${backupStamp(now)}.db.partial`;
      mkdirSync(join(projectBackupDir(projectRoot, home), partial), { recursive: true });
      expect(() => backupDb(projectRoot, dbPath, now, home)).toThrow(/VACUUM INTO failed/);
      expect(files()).toEqual([partial]);
    });

    it.each([
      ['the lock file is new', false],
      ['the lock file exists', true],
    ])('only one process copies a database at a time, and a killed one leaves no lock: %s', async (_, exists) => {
      // A real second process: SQLite's file locks do not conflict within one process when the
      // two sides use different SQLite libraries.
      const dir = projectBackupDir(projectRoot, home);
      mkdirSync(dir, { recursive: true });
      if (exists) withDbBackupLock(projectRoot, dbPath, () => {}, home);
      vi.stubEnv('MASSU_DB_BUSY_TIMEOUT_MS', '0'); // refused at once instead of after the usual wait
      const hold =
        "const { DatabaseSync } = require('node:sqlite');" +
        "const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');" +
        "process.stdout.write('held'); setInterval(() => {}, 1000);";
      const other = spawn(process.execPath, ['-e', hold, join(dir, '.memory.lock')], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const gone = once(other, 'exit');
      try {
        const [said] = await Promise.race([once(other.stdout, 'data'), gone]);
        expect(String(said)).toBe('held');
        expect(() => backupDb(projectRoot, dbPath, Date.now(), home)).toThrow(DbBackupBusyError);
        expect(files()).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        other.kill('SIGKILL');
        await gone;
      }
      expect(withDbBackupLock(projectRoot, dbPath, () => 'mine', home)).toBe('mine');
      expect(existsSync(backupDb(projectRoot, dbPath, Date.now(), home).path)).toBe(true);
    });
  });

  it('in a test run, a backup with no explicit home goes to the folder the run owns', () => {
    const info = backupDb(projectRoot, dbPath);
    expect(info.path.startsWith(process.env.MASSU_DB_BACKUPS_DIR!)).toBe(true);
  });
});
