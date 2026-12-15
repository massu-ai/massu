// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * A STALE KNOWLEDGE INDEX IS REBUILT IN THE BACKGROUND AT SESSION START.
 *
 * The index is read on every prompt and at session start, read-only. Its only other rebuild runs
 * inside a `massu_knowledge_*` tool call, so without one it stays stale and recall keeps surfacing
 * replaced text. Session start now launches `session-start.js --reindex-knowledge`, detached.
 *
 * Driven against the COMPILED hook in a scratch project, the way users run it: the child mode
 * directly (rebuilds a changed file, is a no-op when nothing changed), and the parent hook (says a
 * rebuild started and the index actually changes afterwards; refuses to start one when disabled).
 */

import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'fs';
import { resolve } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';

const HOOK = resolve(__dirname, '..', '..', 'dist', 'hooks', 'session-start.js');
const created: string[] = [];

const MINIMAL_CONFIG = `schema_version: 2
project:
  name: reindex-test
  root: auto
framework:
  type: typescript
  router: none
  orm: none
  ui: none
paths:
  source: src
toolPrefix: massu
domains: []
rules: []
`;

function makeProject(): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'massu-reindex-'));
  created.push(dir);
  writeFileSync(resolve(dir, 'massu.config.yaml'), MINIMAL_CONFIG);
  mkdirSync(resolve(dir, '.massu'), { recursive: true });
  mkdirSync(resolve(dir, '.claude'), { recursive: true });
  writeFileSync(resolve(dir, '.claude', 'note.md'), '# Note\n\nThe OLDWORDING rule applies.\n');
  return dir;
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, MASSU_DISABLE_EMBEDDINGS: '1', MASSU_RECALL_WARMUP: '0', ...extra };
}

function runChild(cwd: string) {
  return spawnSync('node', [HOOK, '--reindex-knowledge'], { cwd, encoding: 'utf-8', env: env(), timeout: 60000 });
}

function runSessionStart(cwd: string, extra: Record<string, string> = {}) {
  const input = JSON.stringify({
    session_id: 'reindex-test', transcript_path: '', cwd, hook_event_name: 'SessionStart', source: 'startup',
  });
  return spawnSync('node', [HOOK], { cwd, input, encoding: 'utf-8', env: env(extra), timeout: 60000 });
}

function readIndex(cwd: string): { epoch: string; old: number; fresh: number } {
  const db = new Database(resolve(cwd, '.massu', 'knowledge.db'), { readonly: true });
  try {
    const epoch = (db.prepare("SELECT value FROM knowledge_meta WHERE key='last_index_epoch'").get() as { value: string }).value;
    const count = (s: string) =>
      (db.prepare('SELECT COUNT(*) n FROM knowledge_chunks WHERE content LIKE ?').get(`%${s}%`) as { n: number }).n;
    return { epoch, old: count('OLDWORDING'), fresh: count('NEWWORDING') };
  } finally {
    db.close();
  }
}

/** Replace the note and move its mtime past the last build, as a real edit would. */
function editNote(cwd: string): void {
  const f = resolve(cwd, '.claude', 'note.md');
  writeFileSync(f, '# Note\n\nThe NEWWORDING rule applies.\n');
  const future = new Date(Date.now() + 60_000);
  utimesSync(f, future, future);
}

/** Age the recorded build so session start prints its index-status line (it does past 24 h). */
function ageIndex(cwd: string): void {
  const db = new Database(resolve(cwd, '.massu', 'knowledge.db'));
  try {
    db.prepare("UPDATE knowledge_documents SET indexed_at = '2026-01-01T00:00:00.000Z'").run();
  } finally {
    db.close();
  }
}

// Needs dist/hooks/, which the public mirror deliberately does not carry (sync-public.sh excludes
// dist), so skip where the artifact is absent and stay strict wherever it exists.
describe.skipIf(!existsSync(HOOK))('session start rebuilds a stale knowledge index in the background', () => {
  afterAll(() => {
    for (const d of created) rmSync(d, { recursive: true, force: true });
  });

  it('the child rebuilds a changed file, and is a no-op when nothing changed', () => {
    const dir = makeProject();
    expect(runChild(dir).status).toBe(0);
    const first = readIndex(dir);
    expect(first.old).toBeGreaterThan(0);

    const again = runChild(dir);
    expect(again.status).toBe(0);
    expect(readIndex(dir).epoch).toBe(first.epoch); // fresh: no rebuild

    editNote(dir);
    expect(runChild(dir).status).toBe(0);
    const after = readIndex(dir);
    expect(after.epoch).not.toBe(first.epoch);
    expect(after.old).toBe(0);
    expect(after.fresh).toBeGreaterThan(0);
  });

  it('session start announces a background rebuild, and the index really changes after it', async () => {
    const dir = makeProject();
    expect(runChild(dir).status).toBe(0);
    ageIndex(dir);
    editNote(dir);
    const before = readIndex(dir).epoch;

    const r = runSessionStart(dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('A background rebuild has started');

    // The rebuild is detached; wait for its result, bounded, and fail with what was observed.
    let now = readIndex(dir);
    for (let i = 0; i < 100 && (now.epoch === before || now.fresh === 0); i++) {
      await new Promise((res) => setTimeout(res, 200));
      now = readIndex(dir);
    }
    expect(now.epoch).not.toBe(before);
    expect(now.old).toBe(0);
    expect(now.fresh).toBeGreaterThan(0);
  });

  it('MASSU_KNOWLEDGE_REINDEX=0 starts no rebuild and says so', () => {
    const dir = makeProject();
    expect(runChild(dir).status).toBe(0);
    ageIndex(dir);
    const r = runSessionStart(dir, { MASSU_KNOWLEDGE_REINDEX: '0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Not rebuilding automatically');
    expect(r.stdout).not.toContain('A background rebuild has started');
  });
});
