// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../config.ts', async (orig) => ({
  ...(await orig<typeof import('../config.ts')>()),
  getConfig: vi.fn(() => ({
    toolPrefix: 'massu', project: { name: 'demo' },
    cloud: { enabled: true, apiKey: 'ms_live_test', endpoint: 'https://api.example.invalid/v1', sync: { memory: true, analytics: true, audit: true } },
  })),
}));

import { initMemorySchema, createSession, addUserPrompt, addObservation, enqueueSyncPayload, getMemoryMeta, setMemoryMeta, markUnsent, releaseMetaLease, tryAcquireMetaLease } from '../memory-db.ts';
import { uploadHistory } from '../cloud-history.ts';
import { updateSessionCost } from '../cost-reprice.ts';
import { CLOUD_SYNC_REFUSAL_KEY, drainSyncQueue, readCloudSyncRefusal } from '../cloud-sync.ts';

type Body = { sessions?: Array<{ local_session_id: string; summary?: string }>; observations?: Array<{ session_id: string; content: string }> };
const bodies: Body[] = [];
let answer: (b: Body) => Response;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
  const body = JSON.parse(init.body) as Body;
  bodies.push(body);
  return answer(body);
}));

let db: Database.Database;
const session = (sid: string, prompt = 'hi') => { createSession(db, sid); addUserPrompt(db, sid, prompt, 1); };
const run = (over: Partial<Parameters<typeof uploadHistory>[1]> = {}) =>
  uploadHistory(db, { which: 'all', paceMs: 0, findTranscript: () => null, ...over });
const sentIds = () => bodies.flatMap((b) => (b.sessions ?? []).map((s) => s.local_session_id)).sort();

beforeEach(() => {
  db = new Database(':memory:');
  initMemorySchema(db);
  bodies.length = 0;
  answer = () => json(200, { synced: {} });
});
afterEach(() => db.close());

describe('uploading past sessions', () => {
  it('sends every session that has something in it, once, in bounded batches', async () => {
    for (let i = 0; i < 45; i++) session(`s${String(i).padStart(2, '0')}`);
    createSession(db, 'empty');
    expect(await run()).toEqual({ found: 45, sent: 45, refused: 0, withCost: 0 });
    expect(new Set(sentIds()).size).toBe(45);
    expect(bodies.map((b) => b.sessions!.length)).toEqual([20, 20, 5]);
    expect(sentIds()).not.toContain('empty');
  });

  it('splits a session too large for one body and loses none of it', async () => {
    session('big');
    for (let i = 0; i < 200; i++) addObservation(db, 'big', 'discovery', `n${i} ${'x'.repeat(9_000)}`, null);
    expect(await run()).toMatchObject({ found: 1, sent: 1 });
    expect(bodies.length).toBeGreaterThan(1);
    for (const b of bodies) expect(JSON.stringify(b).length).toBeLessThan(1_048_576);
    expect(bodies.flatMap((b) => b.observations ?? [])).toHaveLength(200);
    // The server can link an observation only to a session it has been sent.
    for (const b of bodies) expect(b.sessions!.map((s) => s.local_session_id)).toEqual(['big']);
  });

  it('a session priced under an older price list is priced again before it is sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'history-price-'));
    try {
      session('s1');
      const file = join(dir, 's1.jsonl');
      writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: '2026-12-24T10:00:00Z', message: {
        role: 'assistant', id: 'a', model: 'claude-opus-5-6', content: [], usage: { input_tokens: 1_000_000, output_tokens: 0 } } }) + '\n');
      await updateSessionCost(db, 's1', file, () => {});
      // What the version before the price was added stored: the tokens and the day, and no cost.
      db.exec(`UPDATE session_costs SET pricing_version = pricing_version - 1, cost_status = 'unknown', estimated_cost_usd = 0;
               UPDATE session_cost_days SET cost_usd = 0`);
      // Another run holds the session, so it goes as it is and stays marked for the next upload.
      tryAcquireMetaLease(db, 'session_end_lease:s1', 600);
      await run({ findTranscript: () => file });
      releaseMetaLease(db, 'session_end_lease:s1');
      expect(getMemoryMeta(db, 'cloud_unsent:s1')).not.toBeNull();
      bodies.length = 0;

      await run({ findTranscript: () => file });
      expect(getMemoryMeta(db, 'cloud_unsent:s1')).toBeNull();
      expect(bodies[0].sessions).toMatchObject([{ local_session_id: 's1', cost_status: 'priced', estimated_cost: 4 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a dry run sends nothing', async () => {
    session('s1');
    expect(await run({ dryRun: true })).toMatchObject({ found: 1, sent: 0 });
    expect(bodies).toEqual([]);
  });

  it('a refused key stops the run and keeps the sessions for later', async () => {
    session('s1');
    markUnsent(db, 's1');
    answer = () => json(401, { error: 'Invalid key' });
    expect((await run({ which: 'unsent' })).stopped).toContain('Invalid key');
    expect(readCloudSyncRefusal(db)).not.toBeNull();

    setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, '');
    answer = () => json(200, { synced: {} });
    expect(await run({ which: 'unsent' })).toMatchObject({ sent: 1 });
    expect(await run({ which: 'unsent' })).toMatchObject({ found: 0, sent: 0 });
  });

  it('one session the server can never accept does not take the others with it', async () => {
    for (let i = 0; i < 25; i++) { session(`s${i}`); markUnsent(db, `s${i}`); }
    const stored = new Set<string>();
    answer = (b) => {
      if (b.sessions!.some((s) => s.local_session_id === 's7')) return json(400, { error: 'Invalid session data' });
      b.sessions!.forEach((s) => stored.add(s.local_session_id));
      return json(200, { synced: {} });
    };
    expect(await run({ which: 'unsent' })).toMatchObject({ found: 25, refused: 1, sent: 24 });
    expect(stored.size).toBe(24);
    // Left alone for a day, then tried again: the server may have been fixed.
    answer = () => json(200, { synced: {} });
    expect(await run({ which: 'unsent' })).toMatchObject({ found: 0 });
    vi.useFakeTimers({ now: Date.now() + 25 * 60 * 60 * 1000, toFake: ['Date'] });
    try { expect(await run({ which: 'unsent' })).toMatchObject({ sent: 1, refused: 0 }); } finally { vi.useRealTimers(); }
  });

  it('a failure that says nothing about the data keeps every session for the next run', async () => {
    for (const s of ['a', 'b']) { session(s); markUnsent(db, s); }
    for (const status of [404, 405, 401]) {
      answer = () => json(status, { error: 'x' });
      expect(await run({ which: 'unsent' }), String(status)).toMatchObject({ sent: 0, refused: 0 });
    }
    setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, '');
    answer = () => json(200, { synced: {} });
    expect(await run({ which: 'unsent' })).toMatchObject({ sent: 2 });
  });

  it('the session that just ran goes first and alone', async () => {
    for (const s of ['now', 'b', 'c']) { session(s); markUnsent(db, s); }
    await run({ which: 'unsent', first: 'now' });
    expect(bodies.map((b) => b.sessions!.length)).toEqual([1, 2]);
    expect(bodies[0].sessions![0].local_session_id).toBe('now');
  });

  it('a mark set while an upload is running survives that upload', async () => {
    session('s1');
    markUnsent(db, 's1');
    answer = () => { markUnsent(db, 's1'); return json(200, { synced: {} }); };
    await run({ which: 'unsent' });
    answer = () => json(200, { synced: {} });
    expect(await run({ which: 'unsent' })).toMatchObject({ sent: 1 });
  });

  it('a queue left by an older version is not lost when the key is refused', async () => {
    session('old');
    enqueueSyncPayload(db, JSON.stringify({ sessions: [{ local_session_id: 'old', turns: 0 }] }));
    answer = () => json(401, { error: 'Invalid key' });
    await drainSyncQueue(db);
    setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, '');
    answer = () => json(200, { synced: {} });
    expect(await run({ which: 'unsent' })).toMatchObject({ sent: 1 });
  });

  it('a refusal pauses the refused key only', async () => {
    session('s1');
    answer = () => json(401, { error: 'Invalid key' });
    await run();
    expect((await run()).stopped).toContain('paused');
    const r = readCloudSyncRefusal(db)!;
    expect(JSON.stringify(r)).not.toContain('ms_live_test');
    setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, JSON.stringify({ ...r, key: 'another' }));
    answer = () => json(200, { synced: {} });
    expect(await run()).toMatchObject({ sent: 1 });
    expect(readCloudSyncRefusal(db)).toBeNull();
  });

  it('half an emoji left by a cut text is never sent', async () => {
    session('s1');
    // The upload cuts an observation at 10,000 characters: here, inside the emoji.
    addObservation(db, 's1', 'discovery', `${'a'.repeat(9_999)}\u{1F600}`, null);
    await run();
    expect(bodies[0].observations![0].content.slice(-2)).toBe('a\ufffd');
  });

  it('a summary holding a secret is left out', async () => {
    session('s1');
    db.prepare("INSERT INTO session_summaries (session_id, request, created_at, created_at_epoch) VALUES ('s1', ?, 'x', 1)")
      .run(`use Bearer ${'abc123'.repeat(6)}`);
    await run();
    expect(sentIds()).toEqual(['s1']);
    expect(bodies[0].sessions![0].summary).toBeUndefined();
  });
});
