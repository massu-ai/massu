// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Who may upgrade the memory database, and how the others get it done.
 *
 * The upgrade copies the whole database first. On a 9 GB one that took 40 to 56 seconds, while
 * a hook is stopped after 5 to 15 and an MCP client waits for its server to start. A copy begun
 * there is killed part-way, and the next hook begins another. So a hook and the server never
 * copy: they start `massu db migrate` as a separate process and carry on with the layout that
 * is on disk. Only one such process does the work; the rest find the lock taken and exit.
 */

import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { DbBackupBusyError, withDbBackupLock } from './db-backup.ts';
import { recordHookFailure } from './hooks/lib/hook-failure-signal.ts';

let isServer = false;

/** Called once by the MCP server, before it opens the database. */
export function markAsServer(): void {
  isServer = true;
}

/** `hook-runner` sets MASSU_HOOK_RUNTIME on every hook it starts. */
export function mustNotUpgradeHere(): boolean {
  return isServer || process.env.MASSU_HOOK_RUNTIME === '1';
}

/** The CLI bundle: beside this file in `dist/`, or one level up from `dist/hooks/`. */
function cliBundle(from: string): string | undefined {
  return [join(from, 'cli.js'), join(from, '..', 'cli.js')].find((p) => existsSync(p));
}

let started = false;

/** Every hook that fires during a long copy would otherwise start a process only to exit. */
function upgradeIsRunning(projectRoot: string, dbPath: string): boolean {
  try {
    withDbBackupLock(projectRoot, dbPath, () => {});
    return false;
  } catch (err) {
    return err instanceof DbBackupBusyError;
  }
}

/** Start the upgrade in its own process, at most once per process. Never throws. */
export function startMemoryUpgrade(
  projectRoot: string,
  dbPath: string,
  from: string = dirname(fileURLToPath(import.meta.url)),
): boolean {
  if (started || upgradeIsRunning(projectRoot, dbPath)) return false;
  try {
    const cli = cliBundle(from);
    if (!cli) throw new Error(`no cli.js beside or above ${from}`);
    const env = { ...process.env };
    delete env.MASSU_HOOK_RUNTIME;
    // `detached` puts it in its own process group, so it outlives the hook's time limit.
    spawn(process.execPath, [cli, 'db', 'migrate'], { cwd: projectRoot, env, detached: true, stdio: 'ignore' })
      .on('error', (err) => recordHookFailure('memory-upgrade:spawn', err))
      .unref();
    started = true;
    return true;
  } catch (err) {
    recordHookFailure('memory-upgrade:spawn', err);
    return false;
  }
}
