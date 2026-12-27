// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * F2 / A-001 — GIVE THE `MASSU_HOOK_FAILURE_LOG` SEAM ITS CALLER, AT ONE SITE.
 *
 * `recordHookFailure()` appends to `.massu/hook-failures.jsonl`, resolved by walking up
 * from `process.cwd()` for a repo marker unless `MASSU_HOOK_FAILURE_LOG` overrides it
 * (`hooks/lib/hook-failure-signal.ts`). That log is INCIDENT EVIDENCE — the only surviving
 * record of 9,796 permanently lost hook invocations — so a test appending to it corrupts
 * the corpus and, historically, moved the reality gate's own numbers. Seventeen such rows
 * are already in it, written by an earlier version of the entry-guard harness.
 *
 * WHY THIS IS ONE FILE AND NOT AN EXPORT IN EVERY HOOK-EXECUTING TEST
 * -------------------------------------------------------------------
 * The obvious scope is "every test that runs a hook", enumerated by
 * `grep -rln 'dist/hooks/' scripts/tests/ packages/core/src/__tests__/`. Measured, that
 * command returns 9 files of which only THREE execute a hook; four are static tests that
 * merely read filenames, one is not a test, and one imports the bundles without ever
 * calling `main()`. Worse, it is not the property: `memory-db.ts` calls
 * `recordHookFailure()` from its pre-DDL backup path, outside any hook, and 81 test files
 * reach `getMemoryDb()`. The predicate is `dist/hooks/`; the property is "can reach
 * `recordHookFailure`" (G28 — a gate's scope predicate must BE the property).
 *
 * Declaring the seam once, here, covers all three spawners (each composes its child env
 * from `process.env`, so each inherits it), every in-process caller, and every test written
 * from now on — with no roster to rot (Rule 25). `hook-log-untouched.ts` then asserts the
 * PROPERTY itself, end to end, rather than trusting this declaration.
 *
 * Set UNCONDITIONALLY. A test that genuinely needs its own path assigns `process.env`
 * in its own `beforeEach`, which runs after this file; honouring a pre-existing value
 * instead would let a stale or hostile environment point the log back into the repo.
 */

import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { inject } from 'vitest';

// The directory belongs to the RUN (`run-scratch-dir.ts` makes and removes it). Each test
// file only gets its own file name inside it, so nothing is created here to clean up.
const dir = inject('massuRunScratchDir');
if (!dir?.startsWith(tmpdir() + sep)) {
  throw new Error(
    `[hook-failure-isolation] expected a run scratch directory under ${tmpdir()}, got `
      + `${String(dir)}. Is setup/run-scratch-dir.ts still listed in globalSetup?`,
  );
}

process.env.MASSU_HOOK_FAILURE_LOG = join(dir, `${randomUUID()}.jsonl`);

// The same for database backups: a test that opens an old-layout database, or runs a hook that
// does, must not put a copy of it in the real `~/.massu/db-backups`.
process.env.MASSU_DB_BACKUPS_DIR = join(dir, `db-backups-${randomUUID()}`);
