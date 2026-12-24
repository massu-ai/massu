// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/** `massu sync --history [--dry-run]`: upload this project's past sessions. */
import { cloudProjectName } from '../cloud-session.ts';
import { uploadHistory } from '../cloud-history.ts';
import { CLOUD_SYNC_REFUSAL_KEY } from '../cloud-sync.ts';
import { getMemoryDb, setMemoryMeta } from '../memory-db.ts';

export async function runSyncCommand(args: string[] = []): Promise<{ exitCode: number }> {
  const dryRun = args.includes('--dry-run');
  if (!args.includes('--history') || args.some((a) => a !== '--history' && a !== '--dry-run')) {
    process.stderr.write('Usage: massu sync --history [--dry-run]\n');
    return { exitCode: 1 };
  }
  const db = getMemoryDb();
  try {
    // The person asked for this upload, so do not wait for the daily re-check of a refused key.
    if (!dryRun) setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, '');
    const r = await uploadHistory(db, { which: 'all', dryRun });
    const head = `${cloudProjectName()}: ${r.found} session(s), ${r.withCost} with a measured cost`;
    if (dryRun) {
      process.stdout.write(`${head}. Nothing was sent.\n`);
      return { exitCode: 0 };
    }
    process.stdout.write(`${head}. Sent ${r.sent}.${r.refused ? ` The server refused ${r.refused}.` : ''}${r.stopped ? ` Stopped: ${r.stopped}` : ''}\n`);
    return { exitCode: r.stopped || r.refused ? 1 : 0 };
  } finally {
    db.close();
  }
}
