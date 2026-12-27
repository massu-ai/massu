// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/** A failure that repeats must not fill the disk: one planted loop wrote 336 MB in 28 minutes. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MAX_FAILURE_LOG_BYTES, recordHookFailure } from '../hooks/lib/hook-failure-signal.ts';

let dir: string;
let log: string;
const hooks = (path: string) =>
  readFileSync(path, 'utf-8').trim().split('\n').map((l) => (JSON.parse(l) as { hook: string }).hook);
const row = (hook: string, bytes: number) => JSON.stringify({ hook, error: 'x'.repeat(bytes) }) + '\n';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'failure-log-'));
  log = join(dir, 'failures.jsonl');
  vi.stubEnv('MASSU_HOOK_FAILURE_LOG', log);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('the failure log has a size limit', () => {
  it('a full log becomes the one older copy, and the new failure is written', () => {
    writeFileSync(log, row('old', MAX_FAILURE_LOG_BYTES));
    writeFileSync(`${log}.1`, row('oldest', 10));
    recordHookFailure('new', new Error('boom'));
    expect(hooks(log)).toEqual(['new']);
    expect(hooks(`${log}.1`)).toEqual(['old']);
    expect(readdirSync(dir).sort()).toEqual(['failures.jsonl', 'failures.jsonl.1']);
  });

  it('a log under the limit only grows', () => {
    writeFileSync(log, row('old', 10));
    recordHookFailure('new', new Error('boom'));
    expect(hooks(log)).toEqual(['old', 'new']);
    expect(existsSync(`${log}.1`)).toBe(false);
  });

  it('a log that cannot be moved aside still takes the failure', () => {
    writeFileSync(log, row('old', MAX_FAILURE_LOG_BYTES));
    mkdirSync(join(`${log}.1`, 'in-the-way'), { recursive: true });
    const before = statSync(log).size;
    expect(recordHookFailure('new', new Error('boom'))).toBe(true);
    expect(statSync(log).size).toBeGreaterThan(before);
    expect(hooks(log)).toEqual(['old', 'new']);
  });
});
