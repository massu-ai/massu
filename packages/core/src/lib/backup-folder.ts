// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * One backup folder per backed-up folder, shared by the database and memory-file backups.
 *
 * The folder name is the original's name plus a hash of its real full path, so two folders with
 * the same name never share backups. `project.json` inside it says which folder it belongs to.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { atomicWriteFileSync } from './safe-write.ts';

const OWNER_FILE = 'project.json';

/** The full path with links resolved. For a path that is not there, its parents are resolved. */
export function realFullPath(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(realFullPath(parent), basename(full));
  }
}

/** The last part of `path` as given, safe as a file name. Two folders can share it. */
export function backupFolderLabel(path: string): string {
  return basename(path).replace(/[^A-Za-z0-9._-]/g, '_') || 'project';
}

/** `<label>-<first 12 hex of the SHA-256 of the real full path>`. */
export function backupFolderName(path: string): string {
  const full = realFullPath(path);
  const id = createHash('sha256').update(full, 'utf-8').digest('hex').slice(0, 12);
  return `${backupFolderLabel(full)}-${id}`;
}

/** The path that `project.json` in `dir` names, or why it cannot be read. Neither when there is none. */
export function readBackupFolderOwner(dir: string): { path?: string; error?: string } {
  const file = join(dir, OWNER_FILE);
  try {
    const owner = (JSON.parse(readFileSync(file, 'utf-8')) as { path?: unknown } | null)?.path;
    if (typeof owner !== 'string') throw new Error('it names no path');
    return { path: owner };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { error: `${file} cannot be read (${(err as Error).message})` };
  }
}

/** Why the backup folder `dir` must not be used for `path`; undefined when it may be. */
export function backupFolderProblem(dir: string, path: string): string | undefined {
  const full = realFullPath(path);
  const { path: owner, error } = readBackupFolderOwner(dir);
  if (error) {
    return (
      `cannot tell whose backups are in ${dir}: ${error}. ` +
      `No backup was written or removed. If they are the backups of ${full}, delete that file and try again.`
    );
  }
  if (owner === undefined || owner === full) return undefined;
  return `the backups in ${dir} belong to ${owner}, not to ${full}. No backup was written or removed.`;
}

/** Record in `dir` that it holds the backups of `path`. Call only when there is no problem. */
export function recordBackupFolderOwner(dir: string, path: string): void {
  const file = join(dir, OWNER_FILE);
  if (existsSync(file)) return;
  atomicWriteFileSync(file, `${JSON.stringify({ path: realFullPath(path) }, null, 2)}\n`);
}
