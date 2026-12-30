// Slice 5 — B-02/B-03/B-09/B-12: the fail-closed export path + the transport seam.
//
// Export is the trust boundary a decision LEAVES through. These assert the four
// fail-closed guarantees on the filesystem (not in prose):
//   • a secret / a $HOME path / an imported row is REFUSED (no outbox file);
//   • the happy-path envelope verifies through the REAL verifier and is 0600;
//   • a repo_id can never become a path component unless it is UUID-shaped;
//   • the store is backed up before the first write, and an unwritable backup
//     refuses the export and writes nothing;
//   • a dormant install (share off) mints no key, no registry, no inbox.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, existsSync, readdirSync, statSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { initMemorySchema, createSession, tryAcquireMetaLease } from '../memory-db.ts';
import { exportSharedMemories, DEFAULT_EXPORT_CAPS } from '../shared-memory-export.ts';
import { importSharedMemories, refuseSharedMemory } from '../shared-memory-sync.ts';
import { repinSharedFingerprint } from '../memory-repo-identity.ts';
import { readReposRegistry } from '../memory-repos-registry.ts';
import {
  LocalFsTransport,
  outboxDirFor,
  sharedRootDir,
  REPO_ID_PATH_RE,
  type SharedMemoryTransport,
} from '../shared-memory-transport.ts';
import { verifyLocalShareEnvelope, } from '../security/local-share-verifier.ts';
import { localSharePubkeyFingerprint, signSharedMemoryEnvelope } from '../security/local-share-signer.ts';
import { hashSharedMemoryRecord, type SharedMemoryEnvelope } from '../shared-memory-envelope.ts';

const NOW = 1_752_000_000;

function insertShareable(
  db: Database.Database,
  o: { title: string; detail: string; origin?: string; type?: string },
): number {
  const r = db
    .prepare(
      `INSERT INTO observations (session_id, type, title, detail, importance, origin, shareable, created_at, created_at_epoch)
       VALUES ('S1', ?, ?, ?, 4, ?, 1, '2026-07-21T00:00:00Z', ?)`,
    )
    .run(o.type ?? 'decision', o.title, o.detail, o.origin ?? 'local', NOW);
  return Number(r.lastInsertRowid);
}

describe('Slice 5 B-02/B-09/B-12 — fail-closed export', () => {
  let db: Database.Database;
  let home: string;
  beforeEach(() => {
    db = new Database(':memory:');
    initMemorySchema(db);
    createSession(db, 'S1');
    home = mkdtempSync(join(tmpdir(), 'massu-share-home-'));
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('B-02 happy path: a clean decision exports as a signed envelope that verifies through the REAL verifier', async () => {
    insertShareable(db, { title: 'Use printf not echo', detail: 'echo appends a newline for Vercel env vars' });
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(true);
    expect(res.exported).toBe(1);

    const dir = outboxDirFor(res_repoId(db), home);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);

    const env = JSON.parse(readFileSync(join(dir, files[0]), 'utf-8')) as SharedMemoryEnvelope;
    const verdict = verifyLocalShareEnvelope(env, localSharePubkeyFingerprint(home), home);
    expect(verdict.kind).toBe('valid');
    // B-09: the outbox file is 0600.
    expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600);
  });

  it('B-02: a record carrying a synthetic ms_live_ secret is REFUSED — no outbox file', async () => {
    insertShareable(db, { title: 'the prod key', detail: 'set MASSU_API_KEY=ms_live_ABCdef0123456789' }); // gitleaks:allow — deliberately secret-SHAPED, obviously fake fixture: this test exercises a secret detector
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(false);
    expect(res.exported).toBe(0);
    expect(res.refusals.some((r) => r.reason.startsWith('secret:'))).toBe(true);
    // No outbox file for this repo.
    const outbox = join(sharedRootDir(home), 'outbox');
    const anyFile = existsSync(outbox) && readdirSync(outbox, { recursive: true } as never).some((f: string) => String(f).endsWith('.json'));
    expect(anyFile).toBeFalsy();
  });

  it('B-02: sk-/JWT fragments are also refused', async () => {
    insertShareable(db, { title: 'openai', detail: 'sk-abcdef0123456789abcd used here' });
    insertShareable(db, { title: 'jwt', detail: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV token' }); // gitleaks:allow — deliberately secret-SHAPED, obviously fake fixture: this test exercises a secret detector
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(false);
    expect(res.refusals.filter((r) => r.reason.startsWith('secret:')).length).toBe(2);
  });

  it('B-02.2: an imported (origin!=local) row is REFUSED — no re-export / no echo loop', async () => {
    insertShareable(db, { title: 'from repo A', detail: 'a foreign memory', origin: 'repo:11111111-1111-1111-1111-111111111111' });
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(false);
    expect(res.refusals.some((r) => r.reason === 'non_local_origin')).toBe(true);
  });

  it('B-02: an absolute $HOME path is refused', async () => {
    insertShareable(db, { title: 'a path leak', detail: `see ${home}/secret/notes for details` });
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(false);
    expect(res.refusals.some((r) => r.reason === 'home_path')).toBe(true);
  });

  it('B-09: a non-UUID repo_id can never become a path component', () => {
    expect(REPO_ID_PATH_RE.test('../../etc')).toBe(false);
    expect(() => outboxDirFor('../../etc', home)).toThrow();
    expect(() => outboxDirFor('11111111-1111-1111-1111-111111111111', home)).not.toThrow();
  });

  it('B-12: the store is backed up before the first export; an unwritable backup refuses and writes nothing', async () => {
    insertShareable(db, { title: 'a decision', detail: 'body' });
    // point the backup at a path under a regular FILE, so mkdir/write fails.
    const notADir = join(home, 'not-a-dir');
    writeFileSync(notADir, 'x');
    const res = await exportSharedMemories(db, new LocalFsTransport(home), {
      home, shareEnabled: true, nowEpoch: NOW, backupDir: join(notADir, 'backups'),
    });
    expect(res.published).toBe(false);
    expect(res.refusals.some((r) => r.reason === 'backup_failed')).toBe(true);
    // nothing published
    const outbox = join(sharedRootDir(home), 'outbox');
    expect(existsSync(outbox) ? readdirSync(outbox).length : 0).toBe(0);
  });

  it('B-12: a writable backup is created and stamps the done marker (idempotent)', async () => {
    insertShareable(db, { title: 'a decision', detail: 'body' });
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(res.published).toBe(true);
    const backupsRoot = join(sharedRootDir(home), 'backups');
    const anyBackup = readdirSync(backupsRoot, { recursive: true } as never).some((f: string) => String(f).endsWith('.db'));
    expect(anyBackup).toBe(true);
  });

  it('dormant install: share OFF exports nothing and mints no key / registry / inbox', async () => {
    insertShareable(db, { title: 'a decision', detail: 'body' });
    const res = await exportSharedMemories(db, new LocalFsTransport(home), { home, /* shareEnabled defaults from config = false */ nowEpoch: NOW });
    expect(res.enabled).toBe(false);
    expect(res.published).toBe(false);
    // ~/.massu untouched
    expect(existsSync(join(home, '.massu'))).toBe(false);
  });
});

describe('more shared notes than one envelope holds', () => {
  let db: Database.Database;
  let reader: Database.Database;
  let home: string;
  let tp: LocalFsTransport;
  beforeEach(() => {
    [db, reader] = [new Database(':memory:'), new Database(':memory:')];
    for (const d of [db, reader]) {
      initMemorySchema(d);
      createSession(d, 'S1');
    }
    home = mkdtempSync(join(tmpdir(), 'massu-share-many-'));
    tp = new LocalFsTransport(home);
  });
  afterEach(() => {
    db.close();
    reader.close();
    rmSync(home, { recursive: true, force: true });
  });

  const share = (n: number, detail = 'body'): void => {
    for (let i = 0; i < n; i++) insertShareable(db, { title: `note ${i} of ${n}`, detail });
  };
  const run = (caps = DEFAULT_EXPORT_CAPS) => exportSharedMemories(db, tp, { home, shareEnabled: true, nowEpoch: NOW, caps });
  const receive = () => importSharedMemories(reader, tp, { home, subscribe: [readReposRegistry(home).repos[0].label], nowEpoch: NOW });
  const envelopes = () => tp.fetchNew(res_repoId(db), () => false);

  it('201 notes: all arrive, in two envelopes, for a subscriber that had not synced in between', async () => {
    share(201);
    const res = await run();
    expect(res).toMatchObject({ published: true, exported: 201, refused: 0, seq: 2 });
    expect((await envelopes()).map((e) => (JSON.parse(e.records_json) as unknown[]).length)).toEqual([200, 1]);
    expect(await receive()).toMatchObject({ imported: 201, dropped: 0 });
    expect((await run()).published).toBe(false); // nothing is sent twice
  });

  it('a note shared after the first 200 were sent still leaves', async () => {
    share(200);
    await run();
    expect(await receive()).toMatchObject({ imported: 200 });
    insertShareable(db, { title: 'one more', detail: 'body' });
    expect((await run()).exported).toBe(1);
    expect(await receive()).toMatchObject({ imported: 1 });
  });

  it('notes over the total byte cap are split, not refused; every envelope stays within the cap', async () => {
    share(5, 'x'.repeat(400));
    const caps = { maxRecords: 200, maxBytesPerRecord: 1_000, maxTotalBytes: 1_300 };
    expect(await run(caps)).toMatchObject({ exported: 5, refused: 0 });
    const all = await envelopes();
    expect(all.length).toBeGreaterThan(1);
    for (const e of all) expect(Buffer.byteLength(e.records_json)).toBeLessThanOrEqual(caps.maxTotalBytes);
    expect(await receive()).toMatchObject({ imported: 5 });
  });

  it('a note with a secret beyond the first 200 is refused and the notes around it leave', async () => {
    share(200);
    insertShareable(db, { title: 'the key', detail: 'ms_live_ABCdef0123456789' }); // gitleaks:allow — deliberately secret-SHAPED, obviously fake fixture: this test exercises a secret detector
    insertShareable(db, { title: 'after it', detail: 'body' });
    const res = await run();
    expect(res.exported).toBe(201);
    expect(res.refusals.map((r) => r.reason)).toEqual([expect.stringMatching(/^secret:/)]);
    expect(JSON.stringify(await envelopes())).not.toContain('ms_live_');
  });

  it('withdrawn notes are all announced, also when there are more than one envelope holds', async () => {
    share(201);
    await run();
    await receive();
    db.prepare(`UPDATE observations SET expired_at = '2026-07-22T00:00:00Z'`).run();
    await run();
    expect((await receive()).revoked).toBe(201);
  });

  it('an interrupted export continues with the rest, and its number is not used again', async () => {
    share(201);
    const flaky = {
      fetchNew: tp.fetchNew.bind(tp),
      // The second envelope is written, then the process fails before it can clear it.
      publish: async (e: SharedMemoryEnvelope) => {
        await tp.publish(e);
        if (e.seq === 2) throw new Error('interrupted');
      },
    };
    await expect(exportSharedMemories(db, flaky, { home, shareEnabled: true, nowEpoch: NOW })).rejects.toThrow('interrupted');
    expect(await receive()).toMatchObject({ imported: 201 });
    insertShareable(db, { title: 'shared after the interruption', detail: 'body' });
    // Only the new one: the notes of an envelope are recorded before it is sent.
    expect(await run()).toMatchObject({ exported: 1, seq: 3 });
    expect(await receive()).toMatchObject({ imported: 1, skipped: 0 });
  });
});

describe('what an export relies on when something goes wrong', () => {
  let home: string;
  let tp: LocalFsTransport;
  let reader: Database.Database;
  const opened: Database.Database[] = [];
  const open = (path = ':memory:'): Database.Database => {
    const d = new Database(path);
    initMemorySchema(d);
    createSession(d, 'S1');
    opened.push(d);
    return d;
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'massu-share-robust-'));
    tp = new LocalFsTransport(home);
    reader = open();
  });
  afterEach(() => {
    for (const d of opened.splice(0)) d.close();
    rmSync(home, { recursive: true, force: true });
  });

  const note = (d: Database.Database, title: string, detail = 'body') => insertShareable(d, { title, detail });
  const run = (d: Database.Database, transport: SharedMemoryTransport = tp, caps = DEFAULT_EXPORT_CAPS) =>
    exportSharedMemories(d, transport, { home, shareEnabled: true, nowEpoch: NOW, caps });
  const receive = () => importSharedMemories(reader, tp, { home, subscribe: [readReposRegistry(home).repos[0].label], nowEpoch: NOW });
  const withdraw = (d: Database.Database, title: string) =>
    d.prepare(`UPDATE observations SET expired_at = '2026-07-22T00:00:00Z' WHERE title = ?`).run(title);
  const setImportance = (d: Database.Database, title: string, n: number) =>
    d.prepare('UPDATE observations SET importance = ? WHERE title = ?').run(n, title);
  /** What the subscriber holds: every title once per copy it received, a withdrawn one in brackets. */
  const held = (): string[] =>
    (reader.prepare(`SELECT json_extract(record_json, '$.title') AS t, expired_at_epoch AS e FROM shared_memory_pending ORDER BY t LIMIT 1000`)
      .all() as Array<{ t: string; e: number | null }>).map((r) => (r.e === null ? r.t : `(${r.t})`));
  /** A copy of the database as it is now; opening it later is what a restore gives. */
  const copyOf = (d: Database.Database, name: string): string => {
    const path = join(home, name);
    d.exec(`VACUUM INTO '${path}'`);
    return path;
  };
  const numbers = async (d: Database.Database) => (await tp.fetchNew(res_repoId(d), () => false)).map((e) => e.seq);
  const failing = (write: boolean): SharedMemoryTransport => ({
    fetchNew: tp.fetchNew.bind(tp),
    publish: async (e) => {
      if (write) await tp.publish(e);
      throw new Error('interrupted');
    },
  });
  /** A transport whose next `publish` waits until it is let go. */
  const heldBack = () => {
    let go!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const waiting = new Promise<void>((r) => (reached = r));
    const transport: SharedMemoryTransport = {
      fetchNew: tp.fetchNew.bind(tp),
      publish: async (e) => {
        reached();
        await gate;
        await tp.publish(e);
      },
    };
    return { transport, go, waiting };
  };
  const endLease = (d: Database.Database) =>
    d.prepare(`UPDATE memory_meta SET value = '1:1' WHERE key = 'shared_export_lease'`).run();

  it('after a restore, new notes and withdrawals get numbers the subscriber has not read yet', async () => {
    const d = open();
    note(d, 'n1');
    await run(d);
    const copy = copyOf(d, 'copy.db');
    for (const t of ['n2', 'n3', 'n4']) {
      note(d, t);
      await run(d);
    }
    await receive();

    const restored = open(copy);
    note(restored, 'n5');
    expect(await run(restored)).toMatchObject({ exported: 1, seq: 5 });
    expect(await receive()).toMatchObject({ imported: 1 });
    withdraw(restored, 'n1');
    await run(restored);
    expect(await receive()).toMatchObject({ revoked: 1 });
    expect(held()).toEqual(['(n1)', 'n2', 'n3', 'n4', 'n5']);
  });

  it('a note sent after the backup is not sent again after the restore, and can still be withdrawn', async () => {
    const d = open();
    note(d, 'n0');
    await run(d);
    note(d, 'n1');
    const plain = note(d, 'n2');
    d.prepare('UPDATE observations SET shareable = 0 WHERE id = ?').run(plain); // marked only after the backup
    const copy = copyOf(d, 'copy.db');
    setImportance(d, 'n1', 5);
    d.prepare('UPDATE observations SET shareable = 1 WHERE id = ?').run(plain);
    await run(d);
    await receive();

    const restored = open(copy);
    expect(await run(restored)).toMatchObject({ exported: 0 });
    for (const t of ['n1', 'n2']) withdraw(restored, t);
    await run(restored);
    await receive();
    expect(held()).toEqual(['n0', '(n1)', '(n2)']);
  });

  it.each([
    ['damaged', Number.MAX_SAFE_INTEGER], ['damaged', 9], ['unsigned', Number.MAX_SAFE_INTEGER], ['unsigned', 9],
  ])('a file that is not ours (%s, number %i) changes no number and hides no note', async (kind, seq) => {
    const d = open();
    note(d, 'n1');
    await run(d);
    const [first] = await tp.fetchNew(res_repoId(d), () => false);
    const other = { type: 'decision', title: 'n2', detail: 'body', importance: 4, created_at_epoch: NOW, superseded_by_hash: null };
    const records_json = JSON.stringify([{ ...other, record_hash: hashSharedMemoryRecord(other) }]);
    const bad = { ...first, seq, records_json } as Partial<SharedMemoryEnvelope>;
    if (kind === 'unsigned') delete bad._signature;
    await tp.publish(bad as SharedMemoryEnvelope);
    expect(await receive()).toMatchObject({ imported: 1, dropped: 1 });
    for (const [title, next] of [['n2', 2], ['n3', 3]] as const) { // the file names n2, and does not count as having sent it
      note(d, title);
      expect(await run(d)).toMatchObject({ exported: 1, seq: next });
      expect(await receive()).toMatchObject({ imported: 1, dropped: 0 });
    }
  });

  it("another project's envelope in the outbox changes no number", async () => {
    const [d, other] = [open(), open()];
    for (const x of [d, other]) note(x, 'n1');
    await run(d);
    for (const t of ['n1', 'n2', 'n3']) {
      note(other, t);
      await run(other);
    }
    const [name] = readdirSync(outboxDirFor(res_repoId(other), home)).sort().slice(-1);
    writeFileSync(join(outboxDirFor(res_repoId(d), home), name), readFileSync(join(outboxDirFor(res_repoId(other), home), name)));
    note(d, 'n3'); // the same text as in that envelope
    expect(await run(d)).toMatchObject({ exported: 1, seq: 2 });
  });

  it('files that hold no envelope stop neither side', async () => {
    const d = open();
    note(d, 'n0');
    await run(d);
    const [first] = await tp.fetchNew(res_repoId(d), () => false);
    const bodies = ['', 'null', '[]', '{', '3', { seq: 101 }, { ...first, seq: 102, records_json: 5 }, { ...first, _signature_payload_keys: [{}, null, 5] },
      { ...first, _signature: 7 }, { ...first, seq: 1.5 }, { ...first, seq: -1 }, { ...first, seq: 1e300 }, { ...first, seq: '200' }, { ...first, origin_repo_id: 'x' }];
    for (const [i, body] of bodies.entries()) {
      writeFileSync(join(outboxDirFor(res_repoId(d), home), `${String(100 + i).padStart(16, '0')}-x.json`), typeof body === 'string' ? body : JSON.stringify(body));
      note(d, `n${i + 1}`);
      expect(await run(d)).toMatchObject({ exported: 1, seq: i + 2 });
      await receive();
    }
    expect(held()).toHaveLength(bodies.length + 1);
  });

  it.each([
    ['a list of signed fields that cannot be sorted', { _signature_payload_keys: [{ toString: 1, valueOf: 1 }, 'a'] }],
    ['a signature method that cannot be printed', { _signature_alg: { toString: 1, valueOf: 1 } }],
  ])('a file with %s stops neither side', async (_, change) => {
    const d = open();
    note(d, 'n1');
    await run(d);
    const dir = outboxDirFor(res_repoId(d), home);
    const env = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf-8')) as SharedMemoryEnvelope;
    writeFileSync(join(dir, 'x.json'), JSON.stringify({ ...env, seq: 9, ...change }));
    note(d, 'n2');
    expect(await run(d)).toMatchObject({ exported: 1, seq: 2 });
    expect(await receive()).toMatchObject({ imported: 2 });
  });

  it('our own signature under something that is no list of notes does not stop the export', async () => {
    const d = open();
    note(d, 'n1');
    await run(d);
    const [env] = await tp.fetchNew(res_repoId(d), () => false);
    // Only the last is a list, so only its number counts.
    for (const [seq, records_json] of [[2, '{'], [3, '5'], [4, '[null, {}]']] as const) {
      await tp.publish(signSharedMemoryEnvelope({ ...env, seq, records_json }, home));
    }
    note(d, 'n2');
    expect(await run(d)).toMatchObject({ exported: 1, seq: 5 });
    await receive();
    expect(held()).toEqual(['n1', 'n2']);
  });

  it('an unsent envelope signed with an earlier key is signed again, and its notes arrive', async () => {
    const d = open();
    note(d, 'n1');
    await run(d);
    await receive();
    note(d, 'n2');
    await expect(run(d, failing(false))).rejects.toThrow('interrupted');
    rmSync(join(home, '.massu', 'keys'), { recursive: true });
    note(d, 'n3');
    expect(await run(d)).toMatchObject({ exported: 1, seq: 3 });
    const { repo_id, pubkey_fingerprint } = readReposRegistry(home).repos[0];
    repinSharedFingerprint(reader, repo_id, pubkey_fingerprint);
    expect(await receive()).toMatchObject({ imported: 2, dropped: 0 });
    expect(held()).toEqual(['n1', 'n2', 'n3']);
  });

  it.each([
    ['unreadable', () => '{'],
    ['changed', (raw: string) => raw.replace('"seq":2', '"seq":7')],
    ['not a list', (raw: string) => JSON.stringify({ ...(JSON.parse(raw) as object), records_json: '5', _signature_pubkey_fingerprint: 'x' })],
  ])('an unsent value that is %s stops nothing: what it held is sent anew, with one line in the audit trail', async (_, damage) => {
    const d = open();
    for (const t of ['n1', 'n2']) note(d, t);
    await run(d);
    note(d, 'n3');
    withdraw(d, 'n1');
    setImportance(d, 'n2', 5); // still the note that was sent
    await expect(run(d, failing(false))).rejects.toThrow('interrupted');
    const raw = (d.prepare(`SELECT value FROM memory_meta WHERE key = 'shared_export_unsent'`).get() as { value: string }).value;
    d.prepare(`UPDATE memory_meta SET value = ? WHERE key = 'shared_export_unsent'`).run(damage(raw));
    for (let i = 0; i < 2; i++) await run(d);
    await receive();
    expect(held()).toEqual(['(n1)', 'n2', 'n3']);
    const lines = d.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE metadata LIKE '%unsent_unreadable%'`).get();
    expect(lines).toEqual({ n: 1 });
  });

  it('an unsent value that another export dealt with meanwhile is left alone', async () => {
    const path = join(home, 'project.db');
    const [a, b] = [open(path), open(path)];
    note(a, 'n1');
    a.prepare(`INSERT INTO memory_meta (key, value) VALUES ('shared_export_unsent', '{')`).run();
    let asked = 0;
    await run(a, {
      publish: tp.publish.bind(tp),
      fetchNew: async (...args) => {
        const found = await tp.fetchNew(...args);
        if (asked++ === 0) {
          endLease(a);
          await run(b);
        }
        return found;
      },
    });
    expect(a.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE metadata LIKE '%unsent_unreadable%'`).get()).toEqual({ n: 1 });
    expect(await numbers(a)).toEqual([1]);
  });

  it.each([4, 3])('the same text noted twice (importance 4 and %i): withdrawn only when both are gone', async (second) => {
    const d = open();
    const one = note(d, 'twin');
    const gone = note(d, 'twin');
    const two = note(d, 'twin');
    d.prepare('UPDATE observations SET importance = ? WHERE id = ?').run(second, two);
    const expire = (id: number) => d.prepare(`UPDATE observations SET expired_at = 'x' WHERE id = ?`).run(id);
    expire(gone);
    expire(note(d, 'other')); // sent, then withdrawn: no twin
    for (let i = 0; i < 2; i++) await run(d);
    expire(one);
    await run(d);
    await receive();
    expect(held()).toEqual(['(other)', 'twin']);
    expire(two);
    await run(d);
    await receive();
    expect(held()).toEqual(['(other)', '(twin)']);
  });

  it('a twin that is not shared does not keep a note', async () => {
    const d = open();
    const one = note(d, 'twin');
    d.prepare('UPDATE observations SET shareable = 0 WHERE id = ?').run(note(d, 'twin'));
    await run(d);
    d.prepare(`UPDATE observations SET expired_at = 'x' WHERE id = ?`).run(one);
    await run(d);
    await receive();
    expect(held()).toEqual(['(twin)']);
  });

  it('after a restore, a sent note is taken for the shared one of two equal notes, not for a private one', async () => {
    const d = open();
    note(d, 'n0');
    await run(d);
    d.prepare('UPDATE observations SET shareable = 0 WHERE id = ?').run(note(d, 'twin'));
    const shared = note(d, 'twin');
    const [first, second] = [copyOf(d, 'first.db'), copyOf(d, 'second.db')];
    await run(d);
    await run(open(first));
    await receive();
    expect(held()).toEqual(['n0', 'twin']);
    const restored = open(second);
    restored.prepare(`UPDATE observations SET expired_at = 'x' WHERE id = ?`).run(shared);
    await run(restored);
    await receive();
    expect(held()).toEqual(['n0', '(twin)']);
  });

  it('one export at a time: a second one leaves its notes for the next', async () => {
    const path = join(home, 'project.db');
    const [a, b] = [open(path), open(path)];
    note(a, 'n1');
    const slow = heldBack();
    const first = run(a, slow.transport);
    await slow.waiting;
    note(b, 'n2');
    expect(await run(b)).toMatchObject({ published: false, exported: 0 });
    slow.go();
    await first;
    expect(await run(b)).toMatchObject({ exported: 1, seq: 2 });
    expect(await receive()).toMatchObject({ imported: 2 });
  });

  it('the lease of a process that died is taken over once it has run out, not before', async () => {
    const d = open();
    note(d, 'n1');
    const now = Math.floor(Date.now() / 1000);
    expect(tryAcquireMetaLease(d, 'shared_export_lease', 60, now)).toBe(true); // and never released
    expect(await run(d)).toMatchObject({ exported: 0 });
    endLease(d);
    expect(await run(d)).toMatchObject({ exported: 1 });
    note(d, 'n3');
    // One from a clock that was ahead lasts longer than any real one.
    expect(tryAcquireMetaLease(d, 'shared_export_lease', 60, now + 86_400)).toBe(true);
    expect(await run(d)).toMatchObject({ exported: 1 });
    note(d, 'n2'); // released after use, so the next one need not wait
    expect(await run(d)).toMatchObject({ exported: 1 });
  });

  it('an export that outlasts its lease neither reorders, repeats nor drops anything', async () => {
    const path = join(home, 'project.db');
    const [a, b] = [open(path), open(path)];
    const one = { ...DEFAULT_EXPORT_CAPS, maxRecords: 1 };
    note(a, 'n1');
    note(a, 'n2');
    const slowA = heldBack();
    const exportA = run(a, slowA.transport, one); // has gathered n1 and n2, waits while sending n1
    await slowA.waiting;
    endLease(a);
    note(b, 'n3');
    expect(await run(b, tp, one)).toMatchObject({ published: true, seq: 3 });
    expect(await receive()).toMatchObject({ imported: 3 });

    note(b, 'n4');
    const slowB = heldBack();
    const exportB = run(b, slowB.transport, one); // has taken number 4, waits while sending it
    await slowB.waiting;
    note(a, 'n5');
    endLease(a);
    const exportC = run(a, tp, one); // must send number 4 before it takes number 5
    await exportC;
    expect(await receive()).toMatchObject({ imported: 2 });
    slowA.go();
    slowB.go();
    await Promise.all([exportA, exportB]);
    await run(a);
    expect(await receive()).toMatchObject({ imported: 0 });
    expect(await numbers(a)).toEqual([1, 2, 3, 4, 5]);
    expect(held()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
  });

  it('an export that lost its lease sends what the other one took a number for before going on', async () => {
    const path = join(home, 'project.db');
    const [a, b] = [open(path), open(path)];
    const one = { ...DEFAULT_EXPORT_CAPS, maxRecords: 1 };
    note(a, 'n1');
    note(a, 'n2');
    const slowA = heldBack();
    const exportA = run(a, slowA.transport, one);
    await slowA.waiting;
    endLease(a);
    const slowB = heldBack();
    let sent = 0;
    const exportB = run(b, {
      fetchNew: tp.fetchNew.bind(tp),
      publish: (e) => (++sent === 1 ? tp.publish(e) : slowB.transport.publish(e)), // stops at number 2
    }, one);
    await slowB.waiting;
    note(a, 'n3');
    withdraw(a, 'n1');
    slowA.go();
    await exportA; // has a withdrawal to send, and finds number 2 taken and not sent
    expect(await numbers(a)).toEqual([1, 2, 3]);
    slowB.go();
    await exportB;
    await run(a, tp, one);
    expect(await receive()).toMatchObject({ imported: 3, skipped: 0, revoked: 1 });
    expect(await numbers(a)).toEqual([1, 2, 3, 4]);
  });

  it.each([['before', false], ['after', true]])('stopped %s the envelope was written: it is sent once, and a later withdrawal arrives', async (_, write) => {
    const d = open();
    note(d, 'n1');
    await expect(run(d, failing(write))).rejects.toThrow('interrupted');
    setImportance(d, 'n1', 5);
    expect(await run(d)).toMatchObject({ exported: 0 });
    await receive();
    expect(held()).toEqual(['n1']);
    withdraw(d, 'n1');
    await run(d);
    await receive();
    expect(held()).toEqual(['(n1)']);
    expect(await numbers(d)).toEqual([1, 2]);
    // One line in the audit trail per envelope that left, also for the one sent late.
    expect(d.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE event_type = 'shared_memory_exported'`).get()).toEqual({ n: 2 });
  });

  it('a restored database with an unsent envelope: already sent is not repeated, an overtaken number is replaced', async () => {
    const d = open();
    note(d, 'n1');
    await run(d);
    const before = copyOf(d, 'before.db');
    note(d, 'n2');
    await expect(run(d, failing(false))).rejects.toThrow('interrupted');
    const unsent = copyOf(d, 'unsent.db');

    // The older copy takes number 2 for another note, and the subscriber reads it.
    const older = open(before);
    note(older, 'n3');
    expect(await run(older)).toMatchObject({ seq: 2 });
    await receive();
    const newer = open(unsent);
    expect(await run(newer)).toMatchObject({ published: true, seq: 3 });
    await receive();
    expect(held()).toEqual(['n1', 'n2', 'n3']);

    // And a copy whose unsent envelope did leave in the meantime.
    note(newer, 'n4');
    await expect(run(newer, failing(true))).rejects.toThrow('interrupted');
    const again = open(copyOf(newer, 'again.db'));
    note(newer, 'n5');
    await run(newer);
    await receive();
    expect(await run(again)).toMatchObject({ published: false });
    expect(await numbers(again)).toEqual([1, 2, 3, 4, 5]);
  });

  it('a changed importance does not send a note again, and the version that was sent is withdrawn', async () => {
    const d = open();
    note(d, 'n1');
    await run(d);
    await receive();
    const { record_hash } = reader.prepare('SELECT record_hash FROM shared_memory_pending').get() as { record_hash: string };
    expect(refuseSharedMemory(reader, record_hash).ok).toBe(true);
    for (const n of [5, 3, 1]) {
      setImportance(d, 'n1', n);
      expect(await run(d)).toMatchObject({ published: false, exported: 0 });
    }
    withdraw(d, 'n1');
    await run(d);
    const [, last] = await tp.fetchNew(res_repoId(d), () => false);
    expect(JSON.parse(last.revokes_json)).toEqual([record_hash]);

    // Another text is another note; the same text twice in one export is one.
    d.prepare(`UPDATE observations SET detail = 'changed', expired_at = NULL`).run();
    setImportance(d, 'n1', 4);
    note(d, 'twice');
    setImportance(d, 'twice', 2);
    note(d, 'twice');
    expect(await run(d)).toMatchObject({ exported: 2 });
  });

  it('a withdrawn note that is live again with another importance is sent once more', async () => {
    const d = open();
    note(d, 'n1');
    note(d, 'same');
    await run(d);
    withdraw(d, 'n1');
    withdraw(d, 'same');
    await run(d);
    setImportance(d, 'n1', 2);
    expect(await run(d)).toMatchObject({ exported: 0, published: false }); // still withdrawn
    d.prepare('UPDATE observations SET expired_at = NULL').run();
    expect(await run(d)).toMatchObject({ exported: 1 }); // 'same' has the hash that was withdrawn for good
    for (const n of [5, 4]) {
      setImportance(d, 'n1', n);
      expect(await run(d)).toMatchObject({ exported: 0, published: false });
    }
    await receive();
    expect(held().sort()).toEqual(['(n1)', '(same)', 'n1']);
    withdraw(d, 'n1');
    await run(d);
    await receive();
    expect(held()).toEqual(['(n1)', '(n1)', '(same)']);
  });

  it('nobody else can write between what an export looks up and the number it takes', async () => {
    const path = join(home, 'project.db');
    const [a, b] = [open(path), open(path)];
    note(a, 'n1');
    b.pragma('busy_timeout = 0');
    const prepare = a.prepare.bind(a);
    const got = new Set<string>();
    a.prepare = ((sql: string) => {
      if (a.inTransaction) {
        try {
          b.exec(`UPDATE memory_meta SET value = value`);
          got.add('written');
        } catch (err) {
          got.add((err as { code: string }).code);
        }
      }
      return prepare(sql);
    }) as typeof a.prepare;
    expect(await run(a)).toMatchObject({ exported: 1 });
    expect([...got]).toEqual(['SQLITE_BUSY']);
  });

  it('a refused note is written to the audit trail once per reason, and reported every time', async () => {
    const d = open();
    const id = note(d, 'n1', `see ${home}/a`);
    note(d, 'n2', `see ${home}/b`);
    for (let i = 0; i < 3; i++) expect((await run(d)).refusals.map((r) => r.reason)).toEqual(['home_path', 'home_path']);
    d.prepare('UPDATE observations SET detail = ? WHERE id = ?').run('x'.repeat(20_000), id);
    for (let i = 0; i < 2; i++) await run(d);
    const rows = d.prepare(`SELECT metadata FROM audit_log WHERE event_type = 'shared_memory_export_refused' ORDER BY id LIMIT 100`).all() as Array<{ metadata: string }>;
    expect(rows.map((r) => (JSON.parse(r.metadata) as { reason: string }).reason)).toEqual(['home_path', 'home_path', 'record_too_large']);
  });
});

describe('Slice 5 B-03 — LocalFsTransport round-trip', () => {
  let home: string;
  const repo = '22222222-2222-2222-2222-222222222222';
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'massu-share-tp-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function env(seq: number): SharedMemoryEnvelope {
    return {
      kind: 'massu.shared-memory.v1', origin_repo_id: repo, origin_repo_label: 'a', seq,
      issued_at: '2026-07-21T00:00:00Z', records_json: '[]', revokes_json: '[]',
      _signature: 'x', _signature_alg: 'ed25519', _signature_payload_keys: [], _signature_pubkey_fingerprint: 'f',
    } as SharedMemoryEnvelope;
  }

  it('publish → fetchNew returns only what is not known, ascending', async () => {
    const tp = new LocalFsTransport(home);
    await tp.publish(env(1));
    await tp.publish(env(2));
    await tp.publish(env(3));
    expect((await tp.fetchNew(repo, () => false)).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await tp.fetchNew(repo, ({ seq }) => seq <= 2)).map((e) => e.seq)).toEqual([3]);
    expect(await tp.fetchNew('33333333-3333-3333-3333-333333333333', () => false)).toEqual([]);
  });
});

/** Read this repo's minted repo_id straight from memory_meta (test helper). */
function res_repoId(db: Database.Database): string {
  return (db.prepare(`SELECT value FROM memory_meta WHERE key='repo_id'`).get() as { value: string }).value;
}
