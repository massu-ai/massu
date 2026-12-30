// Slice 5 — B-04/B-05/B-07: the trust-critical import → PENDING → accept core.
//
// The two laws under test:
//   1. IMPORT MATERIALIZES ONLY A PENDING ROW — never observations/FTS/recall.
//   2. ACCEPT RE-VERIFIES the retained envelope bytes (D2). A tampered byte is
//      refused with ZERO mutation; a claim is never authority.
// Plus B-07 revocation (accepted row expires, stays out of recall, never deleted).
//
// Topology: two :memory: stores sharing ONE faked $HOME (the real single-machine
// LocalFsTransport case — same ~/.massu keys, registry, outbox).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { sign as cryptoSign } from 'crypto';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { openDatabase } from '../db-driver.ts';
import { initMemorySchema, createSession, getMemoryMeta, MEMORY_SCHEMA_VERSION } from '../memory-db.ts';
import { exportSharedMemories } from '../shared-memory-export.ts';
import {
  importSharedMemories,
  acceptSharedMemory,
  refuseSharedMemory,
  listPendingSharedMemories,
  purgeSharedMemories,
} from '../shared-memory-sync.ts';
import { LocalFsTransport, outboxDirFor, type SharedMemoryTransport } from '../shared-memory-transport.ts';
import { runMemoryShareCli } from '../commands/memory-share-cli.ts';
import { repinSharedFingerprint } from '../memory-repo-identity.ts';
import { readReposRegistry, upsertRepoRegistration } from '../memory-repos-registry.ts';
import {
  signSharedMemoryEnvelope,
  ensureLocalShareKeypair,
  localSharePrivKeyPath,
} from '../security/local-share-signer.ts';
import { envelopeContentHash, hashSharedMemoryRecord, SHARED_MEMORY_KIND, type SharedMemoryEnvelope, type SharedMemoryRecord } from '../shared-memory-envelope.ts';
import { hybridSearch } from '../memory-hybrid-search.ts';

const lookup = vi.hoisted(() => ({ findsSelf: false }));
vi.mock('../memory-repos-registry.ts', async (original) => {
  const real = await original<typeof import('../memory-repos-registry.ts')>();
  const resolveSubscriptions: typeof real.resolveSubscriptions = (names, own, home) =>
    real.resolveSubscriptions(names, lookup.findsSelf ? null : own, home);
  return { ...real, resolveSubscriptions };
});

const NOW = 1_752_000_000;
const TERM = 'zqxwvutoken'; // a distinctive term to probe recall unambiguously

function openStore(): Database.Database {
  const db = new Database(':memory:');
  initMemorySchema(db);
  createSession(db, 'S1');
  return db;
}

function seedDecision(db: Database.Database, detail: string): number {
  const r = db
    .prepare(
      `INSERT INTO observations (session_id, type, title, detail, importance, origin, shareable, created_at, created_at_epoch)
       VALUES ('S1','decision', ?, ?, 4, 'local', 1, '2026-07-21T00:00:00Z', ?)`,
    )
    .run(`decision ${TERM}`, detail, NOW);
  return Number(r.lastInsertRowid);
}

function repoIdOf(db: Database.Database): string {
  return (db.prepare(`SELECT value FROM memory_meta WHERE key='repo_id'`).get() as { value: string }).value;
}

function recallCount(db: Database.Database): number {
  return hybridSearch(db, null, { queryText: TERM, sources: ['observation'], now: (NOW + 1) * 1000 }).length;
}

describe('Slice 5 B-04/B-05/B-07 — import → pending → accept', () => {
  let home: string;
  let dbA: Database.Database; // exporter
  let dbB: Database.Database; // importer
  let originLabel: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'massu-sync-'));
    dbA = openStore();
    dbB = openStore();
    // Repo A shares a decision → outbox + self-registers in ~/.massu/repos.json.
    seedDecision(dbA, `never use echo for env vars ${TERM}`);
    const exp = await exportSharedMemories(dbA, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(exp.published).toBe(true);
    originLabel = readReposRegistry(home).repos.find((r) => r.repo_id === repoIdOf(dbA))!.label;
  });
  afterEach(() => {
    dbA.close();
    dbB.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('B-04: import lands a PENDING row and NOTHING in observations/recall', async () => {
    const res = await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    expect(res.imported).toBe(1);
    expect(db_count(dbB, 'shared_memory_pending')).toBe(1);
    // observations has ZERO cross-repo rows, and recall cannot see the imported text.
    expect(db_count(dbB, "observations WHERE origin LIKE 'repo:%'")).toBe(0);
    expect(recallCount(dbB)).toBe(0);
  });

  it('B-04: import is idempotent by record_hash (re-import skips)', async () => {
    const tp = new LocalFsTransport(home);
    await importSharedMemories(dbB, tp, { home, subscribe: [originLabel], nowEpoch: NOW });
    dbB.exec('DELETE FROM shared_memory_processed'); // so that the same envelope is read again
    const res2 = await importSharedMemories(dbB, tp, { home, subscribe: [originLabel], nowEpoch: NOW });
    expect(res2.imported).toBe(0);
    expect(res2.skipped).toBe(1);
    expect(db_count(dbB, 'shared_memory_pending')).toBe(1);
  });

  it('B-05: accept RE-VERIFIES and materializes origin=repo:<id>, recall-visible', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const hash = pendingHash(dbB);
    const res = acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW });
    expect(res.ok).toBe(true);
    const obs = dbB.prepare(`SELECT origin, shareable FROM observations WHERE id = ?`).get(res.observationId) as {
      origin: string;
      shareable: number;
    };
    expect(obs.origin).toBe(`repo:${repoIdOf(dbA)}`);
    expect(obs.shareable).toBe(0); // re-export forbidden
    expect(recallCount(dbB)).toBe(1);
  });

  it('B-05 (D2): a tampered envelope byte is REFUSED at accept with ZERO mutation', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const hash = pendingHash(dbB);
    // Flip a byte INSIDE the retained signed bytes (the term in the detail).
    const raw = (dbB.prepare(`SELECT envelope FROM shared_memory_envelopes`).get() as { envelope: string }).envelope;
    const tampered = raw.replace(TERM, TERM.replace('z', 'Z'));
    expect(tampered).not.toBe(raw);
    dbB.prepare(`UPDATE shared_memory_envelopes SET envelope=?`).run(tampered);

    const res = acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/reverify|record_hash_mismatch|not_in_signed/);
    expect(db_count(dbB, "observations WHERE origin LIKE 'repo:%'")).toBe(0); // zero mutation

    // A change that leaves the note itself intact is caught by the signature alone.
    const other = raw.replace('"issued_at":"2', '"issued_at":"3');
    expect(other).not.toBe(raw);
    dbB.prepare(`UPDATE shared_memory_envelopes SET envelope=?`).run(other);
    expect(acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW })).toEqual({ ok: false, reason: 'reverify_bad_signature' });

    // Untamper → accept now succeeds (the store is the arbiter, the bytes are checked live).
    dbB.prepare(`UPDATE shared_memory_envelopes SET envelope=?`).run(raw);
    expect(acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW }).ok).toBe(true);
  });

  it('B-05: accept is idempotent (second accept is a no-op)', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const hash = pendingHash(dbB);
    expect(acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW }).ok).toBe(true);
    const again = acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW });
    expect(again.ok).toBe(true);
    expect(again.alreadyAccepted).toBe(true);
    expect(db_count(dbB, "observations WHERE origin LIKE 'repo:%'")).toBe(1); // not duplicated
  });

  it('B-05: an unknown record type is REFUSED at accept, never coerced', async () => {
    ensureLocalShareKeypair(home);
    // Craft a signed envelope whose record has a type OUTSIDE the CHECK vocabulary.
    const base: Omit<SharedMemoryRecord, 'record_hash'> = {
      type: 'evil_type', title: `t ${TERM}`, detail: 'body', importance: 3, created_at_epoch: NOW, superseded_by_hash: null,
    };
    const rec: SharedMemoryRecord = { ...base, record_hash: hashSharedMemoryRecord(base) };
    const env = signSharedMemoryEnvelope(
      {
        kind: SHARED_MEMORY_KIND, origin_repo_id: repoIdOf(dbA), origin_repo_label: originLabel, seq: 99,
        issued_at: '2026-07-21T00:00:00Z', records_json: JSON.stringify([rec]), revokes_json: '[]',
      },
      home,
    );
    await new LocalFsTransport(home).publish(env);
    const res = await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    expect(res.imported).toBe(2); // the real decision + the evil one both land as pending
    const acc = acceptSharedMemory(dbB, rec.record_hash, { home, nowEpoch: NOW });
    expect(acc.ok).toBe(false);
    expect(acc.reason).toBe('unknown_type');
    expect(db_count(dbB, "observations WHERE origin LIKE 'repo:%'")).toBe(0);
  });

  it('B-06: refuse marks the pending row and blocks a later accept', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const hash = pendingHash(dbB);
    expect(refuseSharedMemory(dbB, hash, { nowEpoch: NOW }).ok).toBe(true);
    expect(listPendingSharedMemories(dbB, { home })).toHaveLength(0); // gone from review
    expect(acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW }).ok).toBe(false);
  });

  it('B-06: review is sanitized and live-verified', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const [view] = listPendingSharedMemories(dbB, { home });
    expect(view.signature_valid).toBe(true);
    expect(view.origin_repo_label).toBe(originLabel);
  });

  it('B-07: revoke expires an accepted cross-repo memory (out of recall, still present, never deleted)', async () => {
    // B imports + accepts.
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const hash = pendingHash(dbB);
    expect(acceptSharedMemory(dbB, hash, { home, nowEpoch: NOW }).ok).toBe(true);
    expect(recallCount(dbB)).toBe(1);

    // Repo A expires the decision, then re-exports → emits a revoke.
    dbA.prepare(`UPDATE observations SET expired_at='2026-07-22T00:00:00Z', expired_at_epoch=? WHERE shareable=1`).run(NOW + 10);
    const exp = await exportSharedMemories(dbA, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW + 20 });
    expect(exp.published).toBe(true);

    // B imports the revoke → the accepted row expires; recall no longer sees it; row still present.
    const res = await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW + 30 });
    expect(res.revoked).toBe(1);
    expect(recallCount(dbB)).toBe(0);
    expect(db_count(dbB, "observations WHERE origin LIKE 'repo:%'")).toBe(1); // expired, not deleted
  });

  it('B-10 actor provenance: sweep events are actor=hook, CLI accept is actor=human', async () => {
    await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [originLabel], nowEpoch: NOW });
    const importedActor = (dbB.prepare(`SELECT actor FROM audit_log WHERE event_type='shared_memory_imported' LIMIT 1`).get() as { actor: string }).actor;
    expect(importedActor).toBe('hook'); // automated session-end sweep — no human present
    acceptSharedMemory(dbB, pendingHash(dbB), { home, nowEpoch: NOW });
    const acceptedActor = (dbB.prepare(`SELECT actor FROM audit_log WHERE event_type='shared_memory_accepted' LIMIT 1`).get() as { actor: string }).actor;
    expect(acceptedActor).toBe('human'); // CLI-only human act
  });

  it('dormant: subscribe=[] imports nothing', async () => {
    const res = await importSharedMemories(dbB, new LocalFsTransport(home), { home, subscribe: [], nowEpoch: NOW });
    expect(res).toEqual({ imported: 0, dropped: 0, revoked: 0, skipped: 0 });
    expect(db_count(dbB, 'shared_memory_pending')).toBe(0);
  });
});

describe('two shared projects with the same label', () => {
  let home: string;
  let dbA: Database.Database;
  let dbB: Database.Database;
  let reader: Database.Database;
  let label: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'massu-label-'));
    [dbA, dbB, reader] = [openStore(), openStore(), openStore()];
    seedDecision(dbA, 'from the first project');
    seedDecision(dbB, 'from the second project');
    const tp = new LocalFsTransport(home);
    await exportSharedMemories(dbA, tp, { home, shareEnabled: true, nowEpoch: NOW });
    await exportSharedMemories(dbB, tp, { home, shareEnabled: true, nowEpoch: NOW });
    const repos = readReposRegistry(home).repos;
    expect(repos).toHaveLength(2);
    expect(repos[0].label).toBe(repos[1].label);
    label = repos[0].label;
  });
  afterEach(() => {
    for (const db of [dbA, dbB, reader]) db.close();
    rmSync(home, { recursive: true, force: true });
  });

  const details = (): string[] => listPendingSharedMemories(reader, { home }).map((p) => p.detail).sort();

  it('both are reached when each is named by its id', async () => {
    const subscribe = [repoIdOf(dbA), repoIdOf(dbB)];
    const res = await importSharedMemories(reader, new LocalFsTransport(home), { home, subscribe, nowEpoch: NOW });
    expect(res.imported).toBe(2);
    expect(details()).toEqual(['from the first project', 'from the second project']);
    expect(listPendingSharedMemories(reader, { home }).map((p) => p.origin_repo_id).sort()).toEqual([...subscribe].sort());
  });

  it('the shared label picks neither, whichever project registered last', async () => {
    const tp = new LocalFsTransport(home);
    for (const last of [dbA, dbB]) {
      await exportSharedMemories(last, tp, { home, shareEnabled: true, nowEpoch: NOW });
      const res = await importSharedMemories(reader, tp, { home, subscribe: [label], nowEpoch: NOW });
      expect(res.imported).toBe(0);
    }
    expect(getMemoryMeta(reader, `shared_pin:${repoIdOf(dbA)}`)).toBeNull();
    expect(getMemoryMeta(reader, `shared_pin:${repoIdOf(dbB)}`)).toBeNull();
  });

  it('a project that subscribes to its own label reaches the other project of that name', async () => {
    const res = await importSharedMemories(dbA, new LocalFsTransport(home), { home, subscribe: [label], nowEpoch: NOW });
    expect(res.imported).toBe(1);
    expect(listPendingSharedMemories(dbA, { home })[0].detail).toBe('from the second project');
  });

  it('an entry with an unusable id does not make a label ambiguous', async () => {
    upsertRepoRegistration({ ...readReposRegistry(home).repos[0], repo_id: '../x', label: 'solo' }, home);
    upsertRepoRegistration({ ...readReposRegistry(home).repos.find((r) => r.repo_id === repoIdOf(dbA))!, label: 'solo' }, home);
    const res = await importSharedMemories(reader, new LocalFsTransport(home), { home, subscribe: ['solo'], nowEpoch: NOW });
    expect(res.imported).toBe(1);
  });
});

describe('an envelope is kept once, for as long as a note needs it', () => {
  let home: string;
  let sender: Database.Database;
  let reader: Database.Database;
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'massu-envelope-'));
    [sender, reader] = [openStore(), openStore()];
    for (const d of ['one', 'two', 'three']) seedDecision(sender, d);
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
  });
  afterEach(() => {
    for (const d of [sender, reader]) d.close();
    rmSync(home, { recursive: true, force: true });
  });
  const receive = () => importSharedMemories(reader, new LocalFsTransport(home), { home, subscribe: [repoIdOf(sender)], nowEpoch: NOW });
  const hashes = (): string[] =>
    (reader.prepare('SELECT record_hash FROM shared_memory_pending ORDER BY id LIMIT 10').all() as Array<{ record_hash: string }>).map((r) => r.record_hash);
  const kept = () => db_count(reader, 'shared_memory_envelopes');
  const withdrawAll = async (where: string) => {
    sender.prepare(`UPDATE observations SET expired_at = '2026-07-22T00:00:00Z' WHERE ${where}`).run();
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    await receive();
  };
  /** The layout of the previous version: neither new table, the whole envelope in each row. */
  const previousLayout = (db: Database.Database) => {
    db.exec('DROP TABLE shared_memory_envelopes; DROP TABLE shared_memory_processed');
    db.pragma('user_version = 3');
  };

  it('three notes of one envelope share it, and it goes with the last note that needs it', async () => {
    await receive();
    expect(kept()).toBe(1);
    expect(listPendingSharedMemories(reader, { home }).map((p) => p.signature_valid)).toEqual([true, true, true]);
    const [one, two, three] = hashes();
    expect(acceptSharedMemory(reader, one, { home, nowEpoch: NOW }).ok).toBe(true);
    expect(refuseSharedMemory(reader, two).ok).toBe(true);
    expect(kept()).toBe(1);
    expect(acceptSharedMemory(reader, three, { home, nowEpoch: NOW }).ok).toBe(true);
    await withdrawAll(`detail = 'one'`);
    expect(kept()).toBe(1); // an accepted note still needs it
    await withdrawAll('1');
    expect(kept()).toBe(0);
    expect(hashes()).toHaveLength(3); // the notes themselves stay on the books
  });

  it('withdrawing or purging waiting notes lets the envelope go', async () => {
    await receive();
    await withdrawAll('1');
    expect(kept()).toBe(0);
    seedDecision(sender, 'four');
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    seedDecision(sender, 'five');
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    await receive();
    expect(kept()).toBe(2);
    expect(acceptSharedMemory(reader, hashes()[3], { home, nowEpoch: NOW }).ok).toBe(true);
    purgeSharedMemories(reader, { nowEpoch: NOW });
    expect(kept()).toBe(0);
  });

  it('a note whose envelope is missing is refused, and review says why', async () => {
    await receive();
    reader.exec('DELETE FROM shared_memory_envelopes');
    expect(listPendingSharedMemories(reader, { home }).map((p) => p.signature_valid)).toEqual([false, false, false]);
    expect(acceptSharedMemory(reader, hashes()[0], { home, nowEpoch: NOW })).toEqual({ ok: false, reason: 'envelope_missing' });
    const missing = 'the signed envelope of this note is missing, so its signature cannot be checked';
    expect((await runMemoryShareCli('review', [], { db: reader, home, subscribe: [] })).output).toContain(`⚠ ${missing}`);
    expect((await runMemoryShareCli('accept', [hashes()[0]], { db: reader, home })).output).toBe(`Refused: ${missing}. Nothing was materialized.`);
    expect(db_count(reader, "observations WHERE origin LIKE 'repo:%'")).toBe(0);
  });

  it('a database that has not been upgraded yet still receives, and keeps every note through the upgrade', async () => {
    previousLayout(reader);
    seedDecision(sender, 'refused before the upgrade');
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    expect(await receive()).toMatchObject({ imported: 4 });
    expect(await receive()).toEqual({ imported: 0, dropped: 0, revoked: 0, skipped: 0 }); // by number, as before
    expect(refuseSharedMemory(reader, hashes()[3]).ok).toBe(true);
    expect(acceptSharedMemory(reader, hashes()[0], { home, nowEpoch: NOW }).ok).toBe(true);
    initMemorySchema(reader);
    expect(reader.pragma('user_version', { simple: true })).toBe(MEMORY_SCHEMA_VERSION);
    expect(kept()).toBe(0);
    expect(listPendingSharedMemories(reader, { home }).map((p) => p.signature_valid)).toEqual([true, true]);
    expect(acceptSharedMemory(reader, hashes()[1], { home, nowEpoch: NOW }).ok).toBe(true);
    expect(refuseSharedMemory(reader, hashes()[2]).ok).toBe(true);
    expect(db_count(reader, `shared_memory_pending WHERE envelope_raw = ''`)).toBe(2); // refused: nothing to verify any more
    seedDecision(sender, 'four');
    await exportSharedMemories(sender, new LocalFsTransport(home), { home, shareEnabled: true, nowEpoch: NOW });
    await receive();
    expect(kept()).toBe(1);
    expect(acceptSharedMemory(reader, hashes()[4], { home, nowEpoch: NOW }).ok).toBe(true);
  });
});

describe('what was read is remembered by envelope, not by number', () => {
  let home: string;
  let sender: Database.Database;
  let reader: Database.Database;
  let tp: LocalFsTransport;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'massu-processed-'));
    [sender, reader] = [openStore(), openStore()];
    tp = new LocalFsTransport(home);
  });
  afterEach(() => {
    for (const d of [sender, reader]) d.close();
    rmSync(home, { recursive: true, force: true });
  });
  const send = async (detail?: string) => {
    if (detail) seedDecision(sender, detail);
    await exportSharedMemories(sender, tp, { home, shareEnabled: true, nowEpoch: NOW });
  };
  const receive = (transport: SharedMemoryTransport = tp) =>
    importSharedMemories(reader, transport, { home, subscribe: [repoIdOf(sender)], nowEpoch: NOW });
  const withdraw = async (detail: string) => {
    sender.prepare(`UPDATE observations SET expired_at = 'x' WHERE detail = ?`).run(detail);
    await send();
  };
  /** Every note the reader holds, with its state. */
  const held = (): Record<string, string> =>
    Object.fromEntries((reader.prepare(
      `SELECT json_extract(record_json, '$.detail') AS d,
              CASE WHEN expired_at_epoch IS NOT NULL THEN 'gone' WHEN accepted_at_epoch IS NOT NULL THEN 'accepted'
                   WHEN refused_at_epoch IS NOT NULL THEN 'refused' ELSE 'waiting' END AS s
         FROM shared_memory_pending ORDER BY id LIMIT 100`).all() as Array<{ d: string; s: string }>).map((r) => [r.d, r.s]));
  const hashOf = (detail: string): string =>
    (reader.prepare(`SELECT record_hash AS h FROM shared_memory_pending WHERE json_extract(record_json, '$.detail') = ?`).get(detail) as { h: string }).h;
  const outbox = () => outboxDirFor(repoIdOf(sender), home);
  const files = () => readdirSync(outbox()).sort();
  const hide = (name: string): (() => void) => {
    renameSync(join(outbox(), name), join(home, name));
    return () => renameSync(join(home, name), join(outbox(), name));
  };
  const signed = (seq: number, details: string[], revokes: string[] = []): SharedMemoryEnvelope => {
    const records = details.map((detail) => {
      const base = { type: 'decision', title: 't', detail, importance: 3, created_at_epoch: NOW, superseded_by_hash: null };
      return { ...base, record_hash: hashSharedMemoryRecord(base) };
    });
    return signSharedMemoryEnvelope({
      kind: SHARED_MEMORY_KIND, origin_repo_id: repoIdOf(sender), origin_repo_label: 'x', seq, issued_at: 'x',
      records_json: JSON.stringify(records), revokes_json: JSON.stringify(revokes),
    }, home);
  };

  it('a repeated, lower or late number hides nothing, and each envelope is opened once', async () => {
    await send('one');
    await receive();
    for (const [seq, d] of [[1, 'same number'], [9, 'jump'], [3, 'late'], [0, 'zero']] as const) {
      await tp.publish(signed(seq, [d]));
      expect(await receive()).toEqual({ imported: 1, dropped: 0, revoked: 0, skipped: 0 });
    }
    // Known files are not opened: one that cannot be read any more goes unnoticed, and so does its content.
    for (const f of files()) writeFileSync(join(outbox(), f), JSON.stringify(signed(50, ['not looked at'])));
    expect(await receive()).toEqual({ imported: 0, dropped: 0, revoked: 0, skipped: 0 });
    expect(getMemoryMeta(reader, `shared_cursor:${repoIdOf(sender)}`)).toBe('9'); // where an older version goes on
  });

  it('a withdrawal that arrives before its note wins when the note arrives, for that origin only', async () => {
    await send('one');
    const restore = hide(files()[0]);
    await withdraw('one');
    expect(await receive()).toMatchObject({ imported: 0, revoked: 0 });
    restore();
    expect(await receive()).toEqual({ imported: 0, dropped: 0, revoked: 0, skipped: 1 });
    expect(held()).toEqual({});
    // The same text shared by another project is that project's to withdraw.
    const other = openStore();
    seedDecision(other, 'one');
    await exportSharedMemories(other, tp, { home, shareEnabled: true, nowEpoch: NOW });
    expect(await importSharedMemories(reader, tp, { home, subscribe: [repoIdOf(other)], nowEpoch: NOW })).toMatchObject({ imported: 1 });
    other.close();
  });

  it('a damaged envelope is reported once and hides neither the good one it is named after nor any other', async () => {
    await send('one');
    const [good] = files();
    const restore = hide(good);
    // Under the name of the good one, with a very high number inside.
    writeFileSync(join(outbox(), good), JSON.stringify({ ...signed(Number.MAX_SAFE_INTEGER, ['bad']), issued_at: 'changed' }));
    expect(await receive()).toMatchObject({ imported: 0, dropped: 1 });
    expect(await receive()).toMatchObject({ imported: 0, dropped: 0 });
    await send('two');
    expect(await receive()).toMatchObject({ imported: 1 });
    restore();
    expect(await receive()).toMatchObject({ imported: 1 });
    expect(held()).toEqual({ one: 'waiting', two: 'waiting' });
    expect(getMemoryMeta(reader, `shared_cursor:${repoIdOf(sender)}`)).toBe('2');
  });

  it('an envelope under an unknown key is tried again until the key is trusted, with one line in the audit trail', async () => {
    await send('one');
    const { pubkey_fingerprint } = readReposRegistry(home).repos[0];
    repinSharedFingerprint(reader, repoIdOf(sender), 'f'.repeat(64));
    for (let i = 0; i < 3; i++) expect(await receive()).toMatchObject({ imported: 0, dropped: 1 });
    expect(db_count(reader, `audit_log WHERE event_type = 'shared_memory_dropped'`)).toBe(1);
    repinSharedFingerprint(reader, repoIdOf(sender), pubkey_fingerprint);
    expect(await receive()).toMatchObject({ imported: 1, dropped: 0 });
  });

  it('a file no verdict was foreseen for stops nothing, and one that throws is read again', async () => {
    await send('one');
    const crafted = { ...signed(1, ['bad']), _signature_payload_keys: [{ toString: 1, valueOf: 1 }, 'a'] };
    writeFileSync(join(outbox(), 'x.json'), JSON.stringify(crafted));
    // Whatever the reason: an envelope that throws, in front of a good one and of another project.
    const broken = Object.assign(signed(0, ['broken']), { toJSON: () => { throw new TypeError('broken'); } });
    const other = openStore();
    seedDecision(other, 'other');
    await exportSharedMemories(other, tp, { home, shareEnabled: true, nowEpoch: NOW });
    let whole = false;
    const both = () => importSharedMemories(reader, {
      publish: tp.publish.bind(tp),
      fetchNew: async (id, isKnown) => [
        ...(id !== repoIdOf(sender) ? [] : !whole ? [broken] : [signed(0, ['broken'])].filter((e) => !isKnown({ seq: 0, hash: envelopeContentHash(e) }))),
        ...(await tp.fetchNew(id, isKnown)),
      ],
    }, { home, subscribe: [repoIdOf(sender), repoIdOf(other)], nowEpoch: NOW });
    expect(await both()).toMatchObject({ imported: 2, dropped: 2 });
    expect(await both()).toMatchObject({ imported: 0, dropped: 2 });
    expect(db_count(reader, `audit_log WHERE event_type = 'shared_memory_dropped'`)).toBe(2);
    whole = true;
    expect(await both()).toMatchObject({ imported: 1, dropped: 1 });
    expect(held()).toEqual({ one: 'waiting', other: 'waiting', broken: 'waiting' });
    other.close();
  });

  it('a write the database refuses stops the import and is not taken for a bad envelope', async () => {
    await send('one');
    const native = openDatabase(':memory:');
    initMemorySchema(native);
    for (const d of [reader, native]) {
      d.exec(`CREATE TRIGGER stop BEFORE INSERT ON shared_memory_pending BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
      await expect(importSharedMemories(d, tp, { home, subscribe: [repoIdOf(sender)], nowEpoch: NOW })).rejects.toThrow('stopped');
      expect(db_count(d, `audit_log WHERE event_type = 'shared_memory_dropped'`)).toBe(0);
      d.exec('DROP TRIGGER stop');
    }
    native.close();
    expect(await receive()).toMatchObject({ imported: 1 });
  });

  it('a project never takes in its own notes, even if the list of projects names it', async () => {
    await send('one');
    lookup.findsSelf = true;
    try {
      expect(await importSharedMemories(sender, tp, { home, subscribe: [repoIdOf(sender)], nowEpoch: NOW })).toMatchObject({ imported: 0, dropped: 1 });
    } finally {
      lookup.findsSelf = false;
    }
    expect(db_count(sender, 'shared_memory_pending')).toBe(0);
  });

  it('an envelope is taken in completely or not at all', async () => {
    await send('one');
    await receive();
    await tp.publish(signed(5, ['two', 'three'], [hashOf('one')]));
    reader.exec(`CREATE TRIGGER stop BEFORE INSERT ON shared_memory_pending WHEN NEW.record_json LIKE '%three%' BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
    await expect(receive()).rejects.toThrow('stopped');
    expect(held()).toEqual({ one: 'waiting' });
    reader.exec('DROP TRIGGER stop');
    expect(await receive()).toMatchObject({ imported: 2, revoked: 1 });
    expect(held()).toEqual({ one: 'gone', two: 'waiting', three: 'waiting' });
  });

  it('the first import after the upgrade reads everything once more: what was missed arrives, what was decided stays', async () => {
    for (const d of ['accepted', 'refused', 'withdrawn', 'withdrawn after accept', 'purged', 'purged after accept']) await send(d);
    await receive();
    for (const d of ['accepted', 'withdrawn after accept', 'purged after accept']) acceptSharedMemory(reader, hashOf(d), { home, nowEpoch: NOW });
    refuseSharedMemory(reader, hashOf('refused'));
    await withdraw('withdrawn');
    await withdraw('withdrawn after accept');
    await receive();
    const live = () => db_count(reader, `observations WHERE origin LIKE 'repo:%' AND expired_at IS NULL`);
    expect(live()).toBe(2);
    // An older version skipped these two: their numbers were read already.
    await tp.publish(signed(1, ['missed']));
    await tp.publish(signed(2, ['missed and withdrawn']));
    const { record_hash } = (JSON.parse(signed(2, ['missed and withdrawn']).records_json) as SharedMemoryRecord[])[0];
    await tp.publish(signed(8, [], [record_hash]));

    const upgrade = () => reader.exec('DELETE FROM shared_memory_processed');
    const before = held();
    upgrade();
    expect(await receive()).toMatchObject({ imported: 2, dropped: 0 });
    expect(held()).toEqual({ ...before, missed: 'waiting', 'missed and withdrawn': 'gone' });
    expect(live()).toBe(2);
    expect(await receive()).toEqual({ imported: 0, dropped: 0, revoked: 0, skipped: 0 });

    // `purge` retires everything; reading it all again brings nothing back.
    purgeSharedMemories(reader, { nowEpoch: NOW });
    upgrade();
    expect(await receive()).toMatchObject({ imported: 0, dropped: 0 });
    expect(listPendingSharedMemories(reader, { home })).toEqual([]);
    expect(live()).toBe(0);
    expect(db_count(reader, 'shared_memory_envelopes')).toBe(0);
    for (const d of Object.keys(held())) acceptSharedMemory(reader, hashOf(d), { home, nowEpoch: NOW });
    expect(live()).toBe(0);
  });

  it('review and accept agree about a note that refers to another valid envelope', async () => {
    await send('one');
    await send('two');
    await receive();
    const [one, two] = ['one', 'two'].map(hashOf);
    reader.prepare(`UPDATE shared_memory_pending SET envelope_raw = (SELECT envelope_raw FROM shared_memory_pending WHERE record_hash = ?)`).run(two);
    const review = Object.fromEntries(listPendingSharedMemories(reader, { home }).map((p) => [p.record_hash, p.signature_valid]));
    expect(review).toEqual({ [one]: false, [two]: true });
    expect(acceptSharedMemory(reader, one, { home, nowEpoch: NOW })).toEqual({ ok: false, reason: 'not_in_signed_records' });
    expect(acceptSharedMemory(reader, two, { home, nowEpoch: NOW }).ok).toBe(true);
  });

  it('review checks each note against the key trusted for its own project', async () => {
    seedDecision(sender, 'one');
    await send('two');
    await receive();
    repinSharedFingerprint(reader, 'other', 'f'.repeat(64));
    for (const d of ['one', 'two']) {
      reader.prepare(`UPDATE shared_memory_pending SET origin_repo_id = CASE record_hash WHEN ? THEN 'other' ELSE ? END`).run(hashOf(d), repoIdOf(sender));
      expect(Object.fromEntries(listPendingSharedMemories(reader, { home }).map((p) => [p.detail, p.signature_valid]))).toEqual({ one: d !== 'one', two: d !== 'two' });
    }
  });

  it('a note that an envelope names twice arrives once', async () => {
    await send('one');
    await tp.publish(signed(2, ['two', 'two']));
    expect(await receive()).toMatchObject({ imported: 2 });
  });

  it('review shows the signed text, not a changed copy of it', async () => {
    await send('one');
    await receive();
    reader.exec(`UPDATE shared_memory_pending SET record_json = replace(record_json, 'one', 'other')`);
    expect(listPendingSharedMemories(reader, { home }).map((p) => p.detail)).toEqual(['one']);
  });

  it('accept refuses an envelope that leaves a field out of its signature', async () => {
    await send('one');
    await receive();
    const { hash, envelope } = reader.prepare('SELECT hash, envelope FROM shared_memory_envelopes').get() as { hash: string; envelope: string };
    const env = JSON.parse(envelope) as SharedMemoryEnvelope;
    const keys = env._signature_payload_keys.filter((k) => k !== 'revokes_json');
    const canonical = JSON.stringify(Object.fromEntries(keys.map((k) => [k, env[k as keyof SharedMemoryEnvelope]])), [...keys].sort());
    const partly = { ...env, _signature_payload_keys: keys, _signature: cryptoSign(null, Buffer.from(canonical), readFileSync(localSharePrivKeyPath(home), 'utf-8')).toString('base64') };
    reader.prepare('UPDATE shared_memory_envelopes SET envelope = ? WHERE hash = ?').run(JSON.stringify(partly), hash);
    expect(acceptSharedMemory(reader, hashOf('one'), { home, nowEpoch: NOW })).toEqual({ ok: false, reason: 'unsigned_field' });
  });

  it('review shows control characters as escapes', async () => {
    await send('one');
    const base = { type: 'dec\u001b[2J', title: 'ti\u001b]0;x\u0007\u202e', detail: 'de\u001b[31m\rx\nsecond line', importance: 3, created_at_epoch: NOW, superseded_by_hash: null };
    await tp.publish(signSharedMemoryEnvelope({
      ...signed(2, []), records_json: JSON.stringify([{ ...base, record_hash: hashSharedMemoryRecord(base) }]),
    }, home));
    await receive();
    const { output } = await runMemoryShareCli('review', [], { db: reader, home, subscribe: [] });
    expect(output).toContain('[dec\\u{1b}[2J] ti\\u{1b}]0;x\\u{7}\\u{202e}');
    expect(output).toContain('de\\u{1b}[31m\\u{d}x');
    expect(output).not.toMatch(/[\u001b\u0007\r\u202e]/);
  });
});

function db_count(db: Database.Database, tableAndWhere: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${tableAndWhere}`).get() as { n: number }).n;
}
function pendingHash(db: Database.Database): string {
  return (db.prepare(`SELECT record_hash FROM shared_memory_pending WHERE accepted_at_epoch IS NULL LIMIT 1`).get() as { record_hash: string }).record_hash;
}
