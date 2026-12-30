/**
 * DATABASE BACKUP + RESTORE — real backups for every store Massu owns.
 *
 * WHY THIS EXISTS (incident 2026-07-13):
 * Adding ONE table to the live 135 MB `memory.db` corrupted it — "malformed database
 * schema (hook_health) - invalid rootpage". Every query failed. 251,956 recorded tool
 * calls and 29 sessions became unreadable.
 *
 * It was recovered ONLY because a copy happened to exist: I had snapshotted the DB
 * earlier in the same session for an unrelated reason. **"We got lucky" is not a
 * control.** SQLite's own `.recover` was tried and was WORSE — it salvaged 184,089 of
 * 251,956 rows (27% loss) and produced a still-malformed FTS5 index.
 *
 * Massu rewrites its schema (`initMemorySchema`) on EVERY open of the database, from
 * 10 of its 18 hooks. Until now, nothing anywhere backed those databases up.
 *
 * DESIGN — the four rules inherited from `memory-backup.ts` (B-11), which learned them
 * the hard way, plus one this incident adds:
 *
 *   1. OUTSIDE GIT. `~/.massu/db-backups/<project>-<id>/` — never inside the repo, so a
 *      backup can never be committed, pushed, or wiped by a `git clean`. One folder per
 *      project path (`lib/backup-folder.ts`).
 *   2. BOUNDED. Retention caps growth; a 197 MB DB × unbounded snapshots fills a disk
 *      (this host hit 99.9% full once already).
 *   3. FRESH. "A backup exists" is satisfied forever by ONE backup taken years ago,
 *      while the gate reports green. Freshness is what matters: a backup that actually
 *      contains what is about to be modified.
 *   4. RESTORABLE. **An untested restore path is not a backup; it is a folder you hope
 *      is right.** `restoreDb()` ships with a row-identical test.
 *   5. (NEW) VERIFIED ON WRITE. A corrupt backup is worse than no backup, because you
 *      only discover it at the moment you need it. Every backup is `integrity_check`ed
 *      immediately after it is written, and a failing one is DELETED and raises.
 *   6. FINISHED OR INVISIBLE. SQLite documents that an interrupted `VACUUM INTO` leaves an
 *      incomplete file (sqlite.org/lang_vacuum.html). A copy is therefore written as
 *      `<name>.db.partial` and renamed only once verified, and every run first removes what a
 *      killed one left. Before this, cleanup ran only after a success, so a process killed
 *      part-way left its copy behind for good and the next one started another.
 *
 * WHY `VACUUM INTO` AND NOT `cp`:
 * These databases run in WAL mode. A plain `cp` of the `.db` file captures only the last
 * CHECKPOINTED state and silently drops everything sitting in the `-wal` — you get a
 * backup that is quietly out of date. (My lucky snapshot was exactly such a `cp`; it
 * happened to be consistent, which is precisely the sort of thing one should not rely
 * on.) `VACUUM INTO` asks SQLite itself for a transactionally-consistent, defragmented
 * copy, WAL included. It is the only correct way to snapshot a live SQLite database.
 */

import type Database from 'better-sqlite3';
import { openDatabase, openDatabaseImmutable } from './db-driver.ts';
import {
  existsSync, mkdirSync, readdirSync, statSync, unlinkSync, copyFileSync, rmSync, renameSync,
  openSync, readSync, closeSync,
} from 'fs';
import { resolve, join, basename, isAbsolute } from 'path';
import { homedir } from 'os';
import {
  backupFolderLabel,
  backupFolderName,
  backupFolderProblem,
  readBackupFolderOwner,
  recordBackupFolderOwner,
} from './lib/backup-folder.ts';

/** Keep the last N backups per database. */
export const DEFAULT_RETENTION = 5;

/** A backup older than this no longer counts as "fresh" for the pre-DDL gate. */
export const FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export class DbBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbBackupError';
  }
}

export interface DbBackupInfo {
  db: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

/** Backups live OUTSIDE every repo. Never inside `.massu/` (which lives in the repo). */
export function dbBackupsRoot(home?: string): string {
  // The seam a test run uses, in this process and in every process it starts, so no test
  // copies a throwaway database into the real folder. An explicit `home` still wins.
  const override = process.env.MASSU_DB_BACKUPS_DIR;
  if (home === undefined && override && isAbsolute(override)) return override;
  const homeDir = home ?? homedir();
  return resolve(homeDir, '.massu', 'db-backups');
}

/** One folder per project path, so two projects never share backups, whatever they are called. */
export function projectBackupDir(projectRoot: string, home?: string): string {
  return join(dbBackupsRoot(home), backupFolderName(projectRoot));
}

/**
 * Where versions before 2.8.1 keep backups: a folder shared by every project of that name. Only
 * listed, and restored from by file name. Nothing is written there except the lock. Links are not
 * resolved, because those versions do not resolve them either.
 */
export function olderBackupDir(projectRoot: string, home?: string): string {
  return join(dbBackupsRoot(home), backupFolderLabel(projectRoot));
}

/** @throws {DbBackupError} when the project's backup folder says it is another project's. */
function requireOwnFolder(projectRoot: string, home?: string): string {
  const dir = projectBackupDir(projectRoot, home);
  const problem = backupFolderProblem(dir, projectRoot);
  if (problem) throw new DbBackupError(problem);
  return dir;
}

/** The project's backup folder, made and marked as its own if it is new. */
function claimOwnFolder(projectRoot: string, home?: string): string {
  const dir = requireOwnFolder(projectRoot, home);
  mkdirSync(dir, { recursive: true });
  recordBackupFolderOwner(dir, projectRoot);
  return dir;
}

/** Sortable, filesystem-safe UTC stamp. */
export function backupStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-');
}

export function listDbBackups(projectRoot: string, home?: string): DbBackupInfo[] {
  if (!existsSync(projectBackupDir(projectRoot, home))) return [];
  return backupsIn(requireOwnFolder(projectRoot, home));
}

function backupsIn(dir: string): DbBackupInfo[] {
  const out: DbBackupInfo[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.db')) continue;
    const p = join(dir, f);
    const st = statSync(p);
    // "<db>-<stamp>.db" -> "<db>"
    const db = f.replace(/-\d{4}-\d{2}-\d{2}T.*$/, '');
    out.push({ db, path: p, bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** A backup from the shared folder, with what helps a person tell whose it is. */
export interface OlderDbBackup extends DbBackupInfo {
  sessions?: number;
  lastSession?: string;
  /** Why there is no session count. */
  note?: string;
}

/** What is in the older, shared folder. Reads only. */
export function listOlderDbBackups(projectRoot: string, home?: string): OlderDbBackup[] {
  const dir = olderBackupDir(projectRoot, home);
  if (!existsSync(dir)) return [];
  return backupsIn(dir).map((b) => ({ ...b, ...readSessions(b.path) }));
}

/** Another folder of backups made for a project with this one's name. */
export interface SameNameFolder {
  dir: string;
  /** The project path it was made for. */
  path?: string;
  /** Why that path, or the backups, cannot be read. */
  error?: string;
  backups: DbBackupInfo[];
}

/** Other projects with this project's name, and this project where it used to be. Reads only. */
export function listSameNameFolders(projectRoot: string, home?: string): SameNameFolder[] {
  const root = dbBackupsRoot(home);
  if (!existsSync(root)) return [];
  const own = backupFolderName(projectRoot);
  const prefix = own.slice(0, -12);
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== own && e.name.startsWith(prefix))
    .filter((e) => /^[0-9a-f]{12}$/.test(e.name.slice(prefix.length)))
    .map((e) => describeFolder(join(root, e.name)))
    .filter((f) => f.path || f.error || f.backups.length > 0); // the lock alone is not a backup
}

function describeFolder(dir: string): SameNameFolder {
  const owner = readBackupFolderOwner(dir);
  try {
    return { dir, ...owner, backups: backupsIn(dir) };
  } catch (err) {
    return { dir, error: (err as Error).message, ...owner, backups: [] };
  }
}

function readSessions(path: string): Pick<OlderDbBackup, 'sessions' | 'lastSession' | 'note'> {
  let db: Database.Database | null = null;
  try {
    db = openDatabaseImmutable(path);
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get()) {
      return { note: 'no sessions table' };
    }
    const row = db.prepare('SELECT COUNT(*) AS n, MAX(started_at) AS last FROM sessions').get() as {
      n: number;
      last: string | null;
    };
    return { sessions: row.n, lastSession: row.last ?? undefined };
  } catch (err) {
    return { note: `cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    db?.close();
  }
}

/**
 * Is there a backup of `dbPath` newer than the database's own last modification?
 *
 * This is the freshness question that matters: not "does a backup exist" (a question
 * that is satisfied forever by one ancient file) but "does a backup contain what is
 * about to be modified".
 */
export function hasFreshDbBackup(
  projectRoot: string,
  dbPath: string,
  nowMs: number = Date.now(),
  home?: string,
): boolean {
  const name = basename(dbPath, '.db');
  const backups = listDbBackups(projectRoot, home).filter((b) => b.db === name);
  if (backups.length === 0) return false;
  const newest = backups[0];
  if (nowMs - newest.mtimeMs > FRESH_WINDOW_MS) return false;
  // A backup taken BEFORE the last write does not contain the last write.
  if (existsSync(dbPath) && statSync(dbPath).mtimeMs > newest.mtimeMs) return false;
  return true;
}

function integrityOk(
  dbPath: string,
  open: (path: string) => Database.Database = (path) => openDatabase(path, { readonly: true }),
): boolean {
  let db: Database.Database | null = null;
  try {
    db = open(dbPath);
    const rows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    return rows.length === 1 && rows[0].integrity_check === 'ok';
  } catch {
    // Cannot even open it -> definitively not ok. (Not a swallow: the boolean IS the
    // signal, and every caller treats false as failure.)
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* SWALLOW-OK: closing a handle we are discarding; the verdict is already computed. */
    }
  }
}

/** Another process is copying (or upgrading) this database right now. */
export class DbBackupBusyError extends DbBackupError {}

/** Locks this process already holds, so an upgrade can take its backup under its own lock. */
const heldLocks = new Set<string>();

/**
 * Run `fn` as the only process copying or upgrading this database.
 *
 * The lock is a SQLite write lock on a small file, not a pid file: the operating system
 * releases it when the holder dies, so a killed process never leaves a stale lock to judge.
 *
 * It is taken in the project's own folder and in the older, shared one, which is the only place
 * versions before 2.8.1 look. That folder is made when missing: an older version that starts
 * while this one is busy would make it itself and find it free.
 *
 * @throws {DbBackupBusyError} without waiting for the holder to finish, when another process holds it.
 */
export function withDbBackupLock<T>(projectRoot: string, dbPath: string, fn: () => T, home?: string): T {
  const dir = projectBackupDir(projectRoot, home);
  const lockName = `.${basename(dbPath, '.db')}.lock`;
  const held = join(dir, lockName);
  if (heldLocks.has(held)) return fn();
  requireOwnFolder(projectRoot, home);
  const locks: Database.Database[] = [];
  try {
    for (const folder of [dir, olderBackupDir(projectRoot, home)]) {
      mkdirSync(folder, { recursive: true });
      locks.push(takeLock(join(folder, lockName), dbPath));
    }
    heldLocks.add(held);
    return fn();
  } finally {
    heldLocks.delete(held);
    for (const lock of locks) lock.close(); // ends the transaction, which is the lock
  }
}

function takeLock(lockPath: string, dbPath: string): Database.Database {
  let lock: Database.Database | null = null;
  try {
    // Opening an EMPTY file already writes to it (openDatabase sets auto_vacuum), so when two
    // processes make the lock file at the same moment, the open itself can be refused.
    lock = openDatabase(lockPath);
    lock.pragma('busy_timeout = 0');
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (err) {
    lock?.close();
    const message = err instanceof Error ? err.message : String(err);
    if (/locked|busy/i.test(message)) {
      throw new DbBackupBusyError(`another process is already backing up or upgrading ${dbPath}, or a project with the same name`);
    }
    throw new DbBackupError(`cannot lock ${lockPath}: ${message}`);
  }
}

/** Does the file start like a SQLite database? A copy killed part-way has a zeroed header. */
function hasSqliteHeader(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    return head.toString('latin1') === 'SQLite format 3\u0000';
  } finally {
    closeSync(fd);
  }
}

/**
 * Remove what interrupted copies of one database left behind. Call only under its lock: that
 * is what proves a `.partial` has no living writer.
 *
 * Versions before the lock wrote straight to `<name>.db` with a `-journal` beside it, and one
 * may still be running from another install, so those are left alone for FRESH_WINDOW_MS. A
 * file with a valid header is never removed here, only by retention.
 */
export function sweepInterruptedBackups(
  projectRoot: string,
  dbName: string,
  nowMs: number = Date.now(),
  home?: string,
): number {
  if (!existsSync(projectBackupDir(projectRoot, home))) return 0;
  const dir = requireOwnFolder(projectRoot, home);
  const files = new Set(readdirSync(dir));
  const stamped = /^(.+)-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db(\.partial|\.partial-journal|-journal)?$/;
  let removed = 0;
  for (const f of files) {
    const m = stamped.exec(f);
    if (!m || m[1] !== dbName) continue;
    const path = join(dir, f);
    try {
      const old = nowMs - statSync(path).mtimeMs > FRESH_WINDOW_MS;
      const dead =
        m[2]?.startsWith('.partial') ||
        (m[2] === '-journal' && old && !files.has(f.slice(0, -'-journal'.length))) ||
        (m[2] === undefined && old && !hasSqliteHeader(path));
      if (!dead) continue;
      unlinkSync(path);
      if (m[2] === undefined) rmSync(`${path}-journal`, { force: true });
      removed++;
    } catch {
      /* SWALLOW-OK: gone already, or not ours to delete; the next run looks again. */
    }
  }
  return removed;
}

/**
 * Take a transactionally-consistent, integrity-VERIFIED snapshot of one database.
 *
 * @throws {DbBackupError} if the snapshot cannot be taken, or if the snapshot it took
 *   fails its own integrity check (in which case the bad snapshot is deleted — a corrupt
 *   backup that sits there looking like a backup is the worst possible outcome).
 */
export function backupDb(
  projectRoot: string,
  dbPath: string,
  nowMs: number = Date.now(),
  home?: string,
): DbBackupInfo {
  if (!existsSync(dbPath)) {
    throw new DbBackupError(`cannot back up a database that does not exist: ${dbPath}`);
  }
  return withDbBackupLock(projectRoot, dbPath, () => writeBackup(projectRoot, dbPath, nowMs, home), home);
}

function writeBackup(projectRoot: string, dbPath: string, nowMs: number, home?: string): DbBackupInfo {
  const name = basename(dbPath, '.db');
  const dest = join(claimOwnFolder(projectRoot, home), `${name}-${backupStamp(nowMs)}.db`);
  const partial = `${dest}.partial`;
  sweepInterruptedBackups(projectRoot, name, nowMs, home);

  let src: Database.Database | null = null;
  try {
    src = openDatabase(dbPath, { readonly: true });
    // VACUUM INTO — SQLite's own consistent-snapshot primitive. Includes the WAL.
    // A `cp` here would silently drop un-checkpointed writes.
    src.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`);
  } catch (err) {
    discardPartial(partial);
    throw new DbBackupError(
      `VACUUM INTO failed for ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try {
      src?.close();
    } catch {
      /* SWALLOW-OK: read-only handle being discarded; the snapshot is already written. */
    }
  }

  // RULE 5: verify the backup we just wrote. An unverified backup is a hope.
  if (!integrityOk(partial)) {
    discardPartial(partial);
    throw new DbBackupError(
      `the backup of ${dbPath} FAILED its own integrity check and was deleted. ` +
        `A corrupt backup is worse than none — you only discover it when you need it.`,
    );
  }

  renameSync(partial, dest);
  pruneDbBackups(projectRoot, name, DEFAULT_RETENTION, home);
  const st = statSync(dest);
  return { db: name, path: dest, bytes: st.size, mtimeMs: st.mtimeMs };
}

function discardPartial(partial: string): void {
  for (const path of [partial, `${partial}-journal`]) {
    try {
      rmSync(path, { force: true });
    } catch {
      /* SWALLOW-OK: the caller is about to raise, and the next run sweeps it. */
    }
  }
}

/** Bounded retention: keep the newest `keep` snapshots of one database, delete the rest. */
export function pruneDbBackups(
  projectRoot: string,
  dbName: string,
  keep: number = DEFAULT_RETENTION,
  home?: string,
): number {
  const mine = listDbBackups(projectRoot, home).filter((b) => b.db === dbName);
  let removed = 0;
  for (const old of mine.slice(keep)) {
    try {
      unlinkSync(old.path);
      removed++;
    } catch {
      /* SWALLOW-OK: a snapshot we failed to delete is a disk-space issue, not a
         correctness one; retention is best-effort and re-runs every backup. */
    }
  }
  return removed;
}

/** The `-wal` beside a database file, which holds writes that are not in the file itself yet. */
function walOf(dbPath: string): string | undefined {
  const wal = `${dbPath}-wal`;
  return existsSync(wal) && statSync(wal).size > 0 ? wal : undefined;
}

/**
 * Copy a database byte for byte with its `-wal`, because it may be too damaged for SQLite to copy.
 * The `-wal` goes first: writes moved from it into the file in between are then in both copies.
 */
function copyRaw(from: string, to: string): void {
  const wal = walOf(from);
  if (wal) copyFileSync(wal, `${to}-wal`);
  copyFileSync(from, to);
}

/** A stale -wal or -shm beside another .db is corruption, so the three go together. */
function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
}

/** Check a backup without writing beside it. With a `-wal` only a copy of the two can be checked. */
function backupIntegrityOk(backupPath: string, scratchDir: () => string): boolean {
  if (!walOf(backupPath)) return integrityOk(backupPath, openDatabaseImmutable);
  const copy = join(scratchDir(), `.checking-${process.pid}.db`);
  try {
    copyRaw(backupPath, copy);
    return integrityOk(copy);
  } finally {
    removeDbFiles(copy);
  }
}

/**
 * Restore a database from a backup.
 *
 * THE RESTORE PATH IS A FIRST-CLASS DELIVERABLE. An untested restore is not a backup.
 * The corrupt original is preserved in the project's backup folder, under `replaced/`, as
 * `<db>.corrupt-<stamp>.db` with its `-wal` — never destroyed, because it is evidence, and because a restore
 * that turns out to be wrong must be reversible.
 *
 * @throws {DbBackupError} if the backup is missing or fails integrity BEFORE we touch
 *   the live database. We verify the parachute before jumping.
 */
export function restoreDb(
  backupPath: string,
  dbPath: string,
  nowMs: number = Date.now(),
  home?: string,
  projectRoot: string = process.cwd(),
): { restoredFrom: string; preservedOriginal: string | null } {
  if (!existsSync(backupPath)) {
    throw new DbBackupError(`backup not found: ${backupPath}`);
  }
  // In a subfolder, because the folder itself is what gets listed as this project's backups.
  const replacedDir = (): string => {
    const dir = join(claimOwnFolder(projectRoot, home), 'replaced');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  // Verify the backup BEFORE we disturb the live file. Restoring a corrupt backup over
  // a corrupt database leaves you with nothing at all.
  if (!backupIntegrityOk(backupPath, replacedDir)) {
    throw new DbBackupError(
      `REFUSING TO RESTORE: the backup at ${backupPath} fails its own integrity check.`,
    );
  }

  let preserved: string | null = null;
  if (existsSync(dbPath)) {
    // The corrupt original is EVIDENCE and is never destroyed — but it does NOT belong
    // beside the live database. The first version of this wrote it next to `.massu/memory.db`,
    // which dropped a 188 MB file inside the repo working tree and FAILED the deploy
    // pre-flight ("working tree has uncommitted changes"). A recovery artifact belongs
    // where the backups live: outside the repo, where it can never be committed, pushed,
    // or picked up by a gate that reasonably expects a clean tree.
    preserved = join(replacedDir(), `${basename(dbPath, '.db')}.corrupt-${backupStamp(nowMs)}.db`);
    copyRaw(dbPath, preserved);
  }

  removeDbFiles(dbPath);
  copyRaw(backupPath, dbPath);

  if (!integrityOk(dbPath)) {
    throw new DbBackupError(
      `restore completed but the restored database fails integrity_check — original preserved at ${preserved}`,
    );
  }
  return { restoredFrom: backupPath, preservedOriginal: preserved };
}

/**
 * THE PRE-DDL GATE — the direct fix for the 2026-07-13 incident.
 *
 * Called immediately before a schema change is applied to a database. Takes a backup
 * first, unless a fresh one already exists.
 *
 * FAIL-OPEN, DELIBERATELY: if the backup cannot be taken we do NOT block the schema
 * change — blocking would make a full disk (or a read-only $HOME) brick every hook, and
 * Massu must never take the user's session down. But it is LOUD: the caller records a
 * durable hook-failure signal. Broken may never be quiet (G-2).
 *
 * @returns the backup taken, or null if one was already fresh / could not be taken.
 */
export function backupBeforeSchemaChange(
  projectRoot: string,
  dbPath: string,
  onError: (err: unknown) => void,
  nowMs: number = Date.now(),
  home?: string,
): DbBackupInfo | null {
  try {
    if (!existsSync(dbPath)) return null; // a brand-new DB has nothing to lose
    if (hasFreshDbBackup(projectRoot, dbPath, nowMs, home)) return null;
    return backupDb(projectRoot, dbPath, nowMs, home);
  } catch (err) {
    onError(err);
    return null;
  }
}
