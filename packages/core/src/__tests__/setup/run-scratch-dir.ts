// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * One scratch directory per test RUN, removed when the run ends.
 *
 * `hook-failure-isolation.ts` runs once per test FILE and used to make its own temp
 * directory each time, which nothing removed: about 400 left behind by every full run. A
 * per-file `afterAll` would not cover it, because vitest skips a file's hooks when every
 * test in it is skipped. The run owns the directory instead, so there is one thing to
 * remove and one place that removes it.
 */

import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    massuRunScratchDir: string;
  }
}

let dir: string | null = null;

export function setup(project: TestProject): void {
  dir = mkdtempSync(join(tmpdir(), 'massu-hook-failures-'));
  project.provide('massuRunScratchDir', dir);
}

export function teardown(): void {
  // Only ever the directory this run made; never a pattern, so a run in progress elsewhere
  // on the machine keeps its own.
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
}
