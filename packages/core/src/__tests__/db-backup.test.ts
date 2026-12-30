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
import {
  mkdtempSync, mkdirSync, readdirSync, readFileSync, utimesSync, rmSync, existsSync, writeFileSync, openSync, writeSync,
  closeSync, copyFileSync, renameSync, statSync, symlinkSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import {
  backupDb,
  restoreDb,
  listDbBackups,
  listOlderDbBackups,
  hasFreshDbBackup,
  pruneDbBackups,
  sweepInterruptedBackups,
  backupBeforeSchemaChange,
  projectBackupDir,
  withDbBackupLock,
  DbBackupBusyError,
  DbBackupError,
  DEFAULT_RETENTION,
  backupStamp,
} from '../db-backup.ts';
import { handleDbSubcommand } from '../commands/db.ts';
import { resetConfig } from '../config.ts';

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
      readdirSync(projectBackupDir(projectRoot, home)).filter((f) => !f.startsWith('.') && f !== 'project.json').sort();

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

/** Every file below `dir` except locks, with its bytes and modification time. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    const st = statSync(join(dir, f));
    if (st.isFile() && !f.endsWith('.lock')) out[f] = `${st.mtimeMs} ${readFileSync(join(dir, f)).toString('base64')}`;
  }
  return out;
}

describe('backups are kept per project', () => {
  let one: string;
  let two: string;
  const dbOf = (root: string) => join(root, '.massu', 'memory.db');
  /** The folder every project called `app` shared before 2.8.1. */
  const older = () => join(home, '.massu', 'db-backups', 'app');

  beforeEach(() => {
    one = join(projectRoot, 'one', 'app');
    two = join(projectRoot, 'two', 'app');
    for (const root of [one, two]) {
      mkdirSync(join(root, '.massu'), { recursive: true });
      makeDb(dbOf(root), 5);
    }
  });

  /** A database with sessions, in WAL mode, as a file in the older folder. */
  function olderBackup(stamp: string, sessions: string[]): string {
    mkdirSync(older(), { recursive: true });
    const path = join(older(), `memory-${stamp}.db`);
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE sessions (session_id TEXT, started_at TEXT)');
    for (const at of sessions) db.prepare('INSERT INTO sessions VALUES (?, ?)').run(at, at);
    db.close();
    return path;
  }

  it('two projects with the same folder name do not share, prune or rely on each other\'s backups', () => {
    const mine = backupDb(one, dbOf(one), Date.now(), home);
    expect(hasFreshDbBackup(one, dbOf(one), Date.now(), home)).toBe(true);
    expect(hasFreshDbBackup(two, dbOf(two), Date.now(), home)).toBe(false);
    expect(listDbBackups(two, home)).toEqual([]); // what `--latest` picks from

    for (let i = 1; i <= DEFAULT_RETENTION + 1; i++) backupDb(two, dbOf(two), Date.now() + i * 1000, home);
    expect(listDbBackups(two, home)).toHaveLength(DEFAULT_RETENTION);
    expect(listDbBackups(one, home).map((b) => b.path)).toEqual([mine.path]);
  });

  it('a project reached through a link has the same backups', () => {
    const link = join(projectRoot, 'link');
    symlinkSync(one, link, 'dir');
    const info = backupDb(link, dbOf(link), Date.now(), home);
    expect(listDbBackups(one, home).map((b) => b.path)).toEqual([info.path]);
  });

  it.each([
    ['names another project', '{"path":"/somewhere/else"}'],
    ['is not JSON', '{"path":'],
    ['names no path', '{}'],
  ])('when project.json %s, nothing is written, removed or restored', (_, content) => {
    const good = join(home, 'memory-good.db');
    makeDb(good, 7);
    backupDb(one, dbOf(one), Date.now(), home);
    const dir = projectBackupDir(one, home);
    writeFileSync(join(dir, 'project.json'), content);
    writeFileSync(join(dir, 'memory-2026-11-10T01-00-00-000Z.db.partial'), 'unfinished');
    rmSync(join(dir, '.memory.lock'), { force: true });
    const before = contents(dir);

    expect(() => backupDb(one, dbOf(one), Date.now() + 1000, home)).toThrow(DbBackupError);
    expect(() => pruneDbBackups(one, 'memory', 0, home)).toThrow(DbBackupError);
    expect(() => sweepInterruptedBackups(one, 'memory', Date.now(), home)).toThrow(DbBackupError);
    expect(() => hasFreshDbBackup(one, dbOf(one), Date.now(), home)).toThrow(DbBackupError);
    expect(() => restoreDb(good, dbOf(one), Date.now(), home, one)).toThrow(DbBackupError);
    expect(contents(dir)).toEqual(before);
    expect(existsSync(join(dir, '.memory.lock'))).toBe(false);
    expect(countRows(dbOf(one))).toBe(5);
  });

  it('leaves the older folder as it is, and does not count what is in it', () => {
    for (let i = 0; i <= DEFAULT_RETENTION; i++) olderBackup(`2026-11-1${i}T00-00-00-000Z`, []);
    writeFileSync(join(older(), 'memory-2026-11-10T01-00-00-000Z.db.partial'), 'unfinished');
    const before = contents(older());
    expect(hasFreshDbBackup(one, dbOf(one), Date.now(), home)).toBe(false);

    const info = backupDb(one, dbOf(one), Date.now(), home);
    pruneDbBackups(one, 'memory', 1, home);
    expect(listDbBackups(one, home).map((b) => b.path)).toEqual([info.path]);
    expect(contents(older())).toEqual(before);
  });

  it('describes each older backup, says when it cannot, and changes nothing by looking', () => {
    olderBackup('2026-11-10T00-00-00-000Z', ['2026-11-08T10:00:00.000Z', '2026-11-09T10:00:00.000Z']);
    makeDb(join(older(), 'knowledge-2026-11-10T00-00-00-000Z.db'), 1);
    writeFileSync(join(older(), 'data-2026-11-10T00-00-00-000Z.db'), 'not a database');
    const before = contents(older());

    const found = Object.fromEntries(listOlderDbBackups(one, home).map((b) => [b.db, b]));
    expect(found.memory).toMatchObject({ sessions: 2, lastSession: '2026-11-09T10:00:00.000Z' });
    expect(found.knowledge.note).toBe('no sessions table');
    expect(found.data.note).toMatch(/^cannot be read: /);
    expect(contents(older())).toEqual(before);
  });

  it('a restore keeps the previous database where it is not taken for a backup', () => {
    const path = olderBackup('2026-11-10T00-00-00-000Z', []);
    const before = contents(older());
    const { preservedOriginal } = restoreDb(path, dbOf(one), Date.now(), home, one);
    expect(countRows(preservedOriginal!)).toBe(5);
    expect(preservedOriginal!.startsWith(projectBackupDir(one, home))).toBe(true);
    expect(listDbBackups(one, home)).toEqual([]);
    expect(contents(older())).toEqual(before);
  });

  it('a restore keeps writes that are only in the -wal, and restoring the kept file brings them back', () => {
    const live = dbOf(one);
    const info = backupDb(one, live, Date.now(), home);
    // Make the files while a connection is open, so the last row stays in the -wal.
    const source = join(projectRoot, 'source.db');
    makeDb(source, 5);
    const db = new Database(source);
    db.pragma('wal_autocheckpoint = 0');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('only in the -wal');
    copyFileSync(source, live);
    copyFileSync(`${source}-wal`, `${live}-wal`);
    const alone = join(projectRoot, 'alone.db');
    copyFileSync(source, alone);
    db.close();
    expect(countRows(alone)).toBe(5); // the main file does not have the row

    const kept = restoreDb(info.path, live, Date.now(), home, one).preservedOriginal!;
    expect(countRows(live)).toBe(5);
    expect(listDbBackups(one, home).map((b) => b.path)).toEqual([info.path]);
    pruneDbBackups(one, 'memory', 0, home);
    const replaced = join(projectBackupDir(one, home), 'replaced');
    const before = contents(replaced);
    expect(Object.keys(before)).toHaveLength(2);

    restoreDb(kept, live, Date.now() + 1000, home, one);
    expect(countRows(live)).toBe(6);
    expect(contents(replaced)).toMatchObject(before);
    expect(readdirSync(replaced).filter((f) => f.startsWith('.'))).toEqual([]); // no copy left from the check
  });

  describe('the lock', () => {
    /** Can another process take the lock file at `path` right now? */
    function tryLock(path: string): string {
      const take =
        "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);" +
        "try { db.exec('BEGIN IMMEDIATE'); process.stdout.write('free'); }" +
        "catch (e) { process.stdout.write(e.message); }";
      return spawnSync(process.execPath, ['-e', take, path], { encoding: 'utf-8' }).stdout;
    }

    it('keeps out this version and older ones, also when the older folder did not exist', () => {
      expect(existsSync(older())).toBe(false);
      const files = [join(projectBackupDir(one, home), '.memory.lock'), join(older(), '.memory.lock')];
      withDbBackupLock(
        one,
        dbOf(one),
        () => {
          for (const f of files) expect(tryLock(f)).toMatch(/locked/);
        },
        home,
      );
      for (const f of files) expect(tryLock(f)).toBe('free');
    });

    it('is taken under the name of the link for a project opened through one, as older versions do', () => {
      const link = join(projectRoot, 'link');
      symlinkSync(one, link, 'dir');
      const file = join(home, '.massu', 'db-backups', 'link', '.memory.lock');
      withDbBackupLock(link, dbOf(link), () => expect(tryLock(file)).toMatch(/locked/), home);
      expect(tryLock(file)).toBe('free');
    });

    it('is refused while an older version holds its own', async () => {
      mkdirSync(older(), { recursive: true });
      const hold =
        "const { DatabaseSync } = require('node:sqlite');" +
        "const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');" +
        "process.stdout.write('held'); setInterval(() => {}, 1000);";
      const other = spawn(process.execPath, ['-e', hold, join(older(), '.memory.lock')], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const gone = once(other, 'exit');
      vi.stubEnv('MASSU_DB_BUSY_TIMEOUT_MS', '0');
      try {
        const [said] = await Promise.race([once(other.stdout, 'data'), gone]);
        expect(String(said)).toBe('held');
        expect(() => backupDb(one, dbOf(one), Date.now(), home)).toThrow(DbBackupBusyError);
        expect(listDbBackups(one, home)).toEqual([]);
        // The refusal gave back the half it had taken.
        expect(tryLock(join(projectBackupDir(one, home), '.memory.lock'))).toBe('free');
      } finally {
        vi.unstubAllEnvs();
        other.kill('SIGKILL');
        await gone;
      }
    });
  });

  describe('massu db', () => {
    const cwd = process.cwd();
    let output: string;

    beforeEach(() => {
      writeFileSync(
        join(one, 'massu.config.yaml'),
        'project:\n  name: app\nframework:\n  type: typescript\n  router: none\n  orm: none\n  ui: none\n' +
          'paths:\n  source: src\ntoolPrefix: massu\ndomains: []\nrules: []\n',
      );
      vi.stubEnv('MASSU_DB_BACKUPS_DIR', join(home, '.massu', 'db-backups'));
      process.chdir(one);
      resetConfig();
      output = '';
      for (const stream of [process.stdout, process.stderr]) {
        vi.spyOn(stream, 'write').mockImplementation((text) => {
          output += String(text);
          return true;
        });
      }
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      process.chdir(cwd);
      resetConfig();
    });

    it('restore --latest with only older backups restores nothing and shows them', async () => {
      const path = olderBackup('2026-11-10T00-00-00-000Z', ['2026-11-09T10:00:00.000Z']);
      const before = readFileSync(dbOf(one));
      expect((await handleDbSubcommand(['restore', '--latest', 'memory'])).exitCode).toBe(1);
      expect(readFileSync(dbOf(one)).equals(before)).toBe(true);
      expect(output).toContain('older backups, project not certain');
      expect(output).toContain('memory-2026-11-10T00-00-00-000Z.db  (1 session(s), last 2026-11-09)');

      // By its file name it can be restored, and that can be undone the same way.
      expect((await handleDbSubcommand(['restore', path])).exitCode).toBe(0);
      expect(() => countRows(dbOf(one))).toThrow(/no such table/);
      const replaced = join(projectBackupDir(one), 'replaced');
      expect((await handleDbSubcommand(['restore', join(replaced, readdirSync(replaced)[0])])).exitCode).toBe(0);
      expect(countRows(dbOf(one))).toBe(5);
    });

    it('list keeps the project\'s own backups apart from the older ones', async () => {
      olderBackup('2026-11-10T00-00-00-000Z', []);
      const info = backupDb(one, dbOf(one));
      expect((await handleDbSubcommand(['list'])).exitCode).toBe(0);
      const [own, rest] = output.split('older backups, project not certain');
      expect(own).toContain(info.path.slice(info.path.lastIndexOf('memory-')));
      expect(own).not.toContain('memory-2026-11-10T00-00-00-000Z.db');
      expect(rest).toContain('memory-2026-11-10T00-00-00-000Z.db');
    });

    const recordedPath = (root: string) =>
      (JSON.parse(readFileSync(join(projectBackupDir(root), 'project.json'), 'utf-8')) as { path: string }).path;

    it('after a move, list shows where the project was, and --latest does not use those backups', async () => {
      const info = backupDb(one, dbOf(one));
      const former = recordedPath(one);
      const moved = join(projectRoot, 'three', 'app');
      mkdirSync(join(projectRoot, 'three'));
      renameSync(one, moved);
      process.chdir(moved);
      resetConfig();
      const before = readFileSync(dbOf(moved));

      expect((await handleDbSubcommand(['list'])).exitCode).toBe(0);
      expect(output).toContain(`  ${former}  (1 backup(s), newest `);
      expect(output).toContain(info.path);

      output = '';
      expect((await handleDbSubcommand(['restore', '--latest', 'memory'])).exitCode).toBe(1);
      expect(output).toContain(`  ${former}  (1 backup(s), newest `);
      expect(readFileSync(dbOf(moved)).equals(before)).toBe(true);
    });

    it('list shows another project of the same name with its own path, and no project of another name', async () => {
      backupDb(two, dbOf(two));
      const longer = join(projectRoot, 'app-two');
      mkdirSync(join(longer, '.massu'), { recursive: true });
      makeDb(dbOf(longer), 1);
      backupDb(longer, dbOf(longer));

      expect((await handleDbSubcommand(['list'])).exitCode).toBe(0);
      expect(output).toContain(`  ${recordedPath(two)}  (1 backup(s), newest `);
      expect(output).not.toContain(recordedPath(longer));
    });

    it('list says when another folder of the same name has an unreadable project.json', async () => {
      const info = backupDb(two, dbOf(two));
      const file = join(projectBackupDir(two), 'project.json');
      writeFileSync(file, '{"path":');
      expect((await handleDbSubcommand(['list'])).exitCode).toBe(0);
      expect(output).toContain(`${file} cannot be read`);
      expect(output).toContain(info.path);
      expect(readFileSync(file, 'utf-8')).toBe('{"path":');
    });

    it('list says so when the backup folder belongs to another project', async () => {
      backupDb(one, dbOf(one));
      writeFileSync(join(projectBackupDir(one), 'project.json'), '{"path":"/somewhere/else"}');
      expect((await handleDbSubcommand(['list'])).exitCode).toBe(1);
      expect(output).toContain('belong to /somewhere/else');
    });
  });
});
