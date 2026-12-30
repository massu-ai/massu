/**
 * `massu db` — backup / list / restore every SQLite store Massu owns.
 *
 * WHY (incident 2026-07-13): adding one table corrupted the live 135 MB memory.db. It
 * was recovered only because a snapshot happened to exist, taken by luck. This is the
 * command that makes recovery a CONTROL instead of a coincidence.
 *
 * The automatic pre-DDL backup (memory-db.ts) covers the schema-change case. This CLI
 * covers everything else: taking a snapshot on demand, seeing what you have, and — the
 * part that actually matters — GETTING YOUR DATA BACK.
 */

import { existsSync, statSync } from 'fs';
import { basename } from 'path';
import {
  backupDb,
  listDbBackups,
  listOlderDbBackups,
  listSameNameFolders,
  restoreDb,
  DbBackupError,
  olderBackupDir,
  projectBackupDir,
  DEFAULT_RETENTION,
} from '../db-backup.ts';
import { getProjectRoot, getResolvedPaths } from '../config.ts';
import { getMemoryDb, needsUpgrade } from '../memory-db.ts';
import { recordHookFailure } from '../hooks/lib/hook-failure-signal.ts';

export interface CliResult {
  exitCode: number;
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** Every store Massu owns. A backup that covers only some of them is not a backup. */
function allStores(): Array<{ name: string; path: string }> {
  const p = getResolvedPaths();
  return [
    { name: 'memory', path: p.memoryDbPath },
    { name: 'knowledge', path: p.knowledgeDbPath },
    { name: 'data', path: p.dataDbPath },
    { name: 'codegraph', path: p.codegraphDbPath },
  ];
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Backups that are not this project's own, or may not be. '' when there are none. */
function otherBackupsText(root: string): string {
  return olderBackupsText(root) + sameNameText(root);
}

function sameNameText(root: string): string {
  const folders = listSameNameFolders(root);
  if (folders.length === 0) return '';
  const rows = folders.map((f) => {
    const whose = f.error ?? f.path ?? `${f.dir} does not say which project it is for`;
    const newest = f.backups[0] ? `, newest ${utc(f.backups[0].mtimeMs)}: ${f.backups[0].path}` : '';
    return `  ${whose}  (${f.backups.length} backup(s)${newest})\n`;
  });
  return (
    `\nother projects with this name, or this one before it was moved:\n\n${rows.join('')}\n` +
    `Restore one by its file name:  massu db restore "<file>"\n`
  );
}

/** The backups that do not say which project they came from, or '' when there are none. */
function olderBackupsText(root: string): string {
  const older = listOlderDbBackups(root);
  if (older.length === 0) return '';
  const dir = olderBackupDir(root);
  const rows = older.map((b) => {
    const last = b.lastSession ? `, last ${b.lastSession.slice(0, 10)}` : '';
    const holds = b.note ?? `${b.sessions} session(s)${last}`;
    return `  ${b.db.padEnd(11)} ${human(b.bytes).padStart(9)}  ${utc(b.mtimeMs)}  ${basename(b.path)}  (${holds})\n`;
  });
  return (
    `\nolder backups, project not certain, in ${dir}:\n\n${rows.join('')}\n` +
    `Every project named ${basename(dir)} may have written these. Massu leaves them as they are.\n` +
    `Restore one with:  massu db restore "${dir}/<file>"\n`
  );
}

function usage(): void {
  process.stdout.write(
    `massu db — backup and restore Massu's databases\n\n` +
      `  massu db backup            snapshot every store (verified, keeps last ${DEFAULT_RETENTION})\n` +
      `  massu db migrate           back up and upgrade the memory database now (Massu also\n` +
      `                             does this by itself, in the background)\n` +
      `  massu db list              show the snapshots you have\n` +
      `  massu db restore <file>    restore a database from a snapshot\n` +
      `  massu db restore --latest <store>   restore a store from its newest snapshot\n\n` +
      `Snapshots live OUTSIDE your repo, at ~/.massu/db-backups/<project>-<id>/,\n` +
      `so they can never be committed, pushed, or wiped by a git clean. The id comes from the\n` +
      `project's full path, so a project you move or rename starts a new folder. The old folder\n` +
      `stays: after a move, massu db list shows it; after a rename, it is still there under the\n` +
      `old name.\n`,
  );
}

export async function handleDbSubcommand(args: string[]): Promise<CliResult> {
  const sub = args[0];
  const root = getProjectRoot();

  if (!sub || sub === '--help' || sub === '-h') {
    usage();
    return { exitCode: sub ? 0 : 1 };
  }

  // ---- backup ----
  if (sub === 'backup') {
    let failed = 0;
    let taken = 0;
    process.stdout.write(`Backing up Massu's databases (${basename(root)})\n\n`);
    for (const store of allStores()) {
      if (!existsSync(store.path)) {
        process.stdout.write(`  ${'—'} ${store.name.padEnd(10)} not present, skipped\n`);
        continue;
      }
      try {
        const info = backupDb(root, store.path);
        taken++;
        process.stdout.write(
          `  ✓ ${store.name.padEnd(10)} ${human(info.bytes).padStart(9)}  ${basename(info.path)}\n`,
        );
      } catch (err) {
        failed++;
        // A failed backup is LOUD. A backup system that fails quietly is worse than
        // none, because you will believe you are protected.
        process.stderr.write(
          `  ✗ ${store.name.padEnd(10)} FAILED: ${err instanceof DbBackupError ? err.message : String(err)}\n`,
        );
      }
    }
    process.stdout.write(
      `\n${taken} snapshot(s) written to ${projectBackupDir(root)}\n` +
        (failed ? `${failed} FAILED — see above.\n` : `Every snapshot passed its own integrity check.\n`),
    );
    return { exitCode: failed > 0 ? 1 : 0 };
  }

  // ---- migrate ----
  if (sub === 'migrate') {
    // Opening it is the upgrade: getMemoryDb() backs up and changes the layout under a lock.
    if (!existsSync(getResolvedPaths().memoryDbPath)) {
      process.stdout.write('No memory database here yet, so there is nothing to upgrade.\n');
      return { exitCode: 0 };
    }
    let db: ReturnType<typeof getMemoryDb>;
    try {
      db = getMemoryDb();
    } catch (err) {
      // A hook starts this with nobody reading its output, so leave a trace.
      recordHookFailure('memory-upgrade:migrate', err);
      throw err;
    }
    try {
      const pending = needsUpgrade(db);
      process.stdout.write(
        pending
          ? 'Another process is upgrading the memory database right now.\n'
          : 'The memory database is up to date.\n',
      );
      return { exitCode: 0 };
    } finally {
      db.close();
    }
  }

  // ---- list ----
  if (sub === 'list') {
    let backups: ReturnType<typeof listDbBackups>;
    try {
      backups = listDbBackups(root);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.stdout.write(otherBackupsText(root));
      return { exitCode: 1 };
    }
    if (backups.length === 0) {
      process.stdout.write(
        `No snapshots yet.\n\nRun:  massu db backup\n` +
          `(Massu also snapshots automatically before it changes a database's schema.)\n` +
          otherBackupsText(root),
      );
      return { exitCode: 0 };
    }
    process.stdout.write(`Snapshots in ${projectBackupDir(root)}:\n\n`);
    for (const b of backups) {
      const age = Date.now() - b.mtimeMs;
      const hrs = age / 3_600_000;
      const when = hrs < 1 ? `${Math.round(age / 60_000)}m ago` : hrs < 48 ? `${Math.round(hrs)}h ago` : `${Math.round(hrs / 24)}d ago`;
      process.stdout.write(
        `  ${b.db.padEnd(11)} ${human(b.bytes).padStart(9)}  ${when.padStart(9)}  ${basename(b.path)}\n`,
      );
    }
    process.stdout.write(`\nRestore with:  massu db restore --latest memory\n${otherBackupsText(root)}`);
    return { exitCode: 0 };
  }

  // ---- restore ----
  if (sub === 'restore') {
    let backupPath: string | undefined;
    let target: string | undefined;

    if (args[1] === '--latest') {
      const store = args[2];
      if (!store) {
        process.stderr.write(`massu db restore --latest <store>   (memory | knowledge | data | codegraph)\n`);
        return { exitCode: 1 };
      }
      const found = allStores().find((s) => s.name === store);
      if (!found) {
        process.stderr.write(`Unknown store "${store}". Known: ${allStores().map((s) => s.name).join(', ')}\n`);
        return { exitCode: 1 };
      }
      let newest: ReturnType<typeof listDbBackups>[number] | undefined;
      try {
        newest = listDbBackups(root).find((b) => b.db === basename(found.path, '.db'));
      } catch (err) {
        process.stderr.write(`RESTORE FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
        return { exitCode: 1 };
      }
      if (!newest) {
        process.stderr.write(
          `This project has no snapshot of "${store}", so nothing was restored.\n${otherBackupsText(root)}`,
        );
        return { exitCode: 1 };
      }
      backupPath = newest.path;
      target = found.path;
    } else {
      backupPath = args[1];
      if (!backupPath) {
        usage();
        return { exitCode: 1 };
      }
      // Infer the target store from the snapshot's filename, or from that of a file a restore replaced.
      const dbName = basename(backupPath).replace(/(\.corrupt)?-\d{4}-\d{2}-\d{2}T.*$/, '');
      const found = allStores().find((s) => basename(s.path, '.db') === dbName);
      if (!found) {
        process.stderr.write(`Cannot tell which database "${basename(backupPath)}" belongs to.\n`);
        return { exitCode: 1 };
      }
      target = found.path;
    }

    try {
      const before = existsSync(target) ? statSync(target).size : 0;
      const res = restoreDb(backupPath, target, Date.now(), undefined, root);
      process.stdout.write(
        `Restored ${basename(target)}\n` +
          `  from : ${res.restoredFrom}\n` +
          `  size : ${human(before)} -> ${human(statSync(target).size)}\n` +
          (res.preservedOriginal
            ? `  the previous file was NOT destroyed — kept at:\n    ${res.preservedOriginal}\n`
            : '') +
          `  integrity_check: ok (verified before AND after the restore)\n`,
      );
      return { exitCode: 0 };
    } catch (err) {
      process.stderr.write(
        `RESTORE FAILED: ${err instanceof DbBackupError ? err.message : String(err)}\n`,
      );
      return { exitCode: 1 };
    }
  }

  process.stderr.write(`Unknown subcommand "${sub}".\n\n`);
  usage();
  return { exitCode: 1 };
}
