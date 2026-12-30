// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * shared-memory-export.ts — the FAIL-CLOSED export half of cross-repo surfacing
 * (Living Memory Slice 5, B-02 + B-09 + B-12).
 *
 * Export is the trust boundary where a decision LEAVES this repo. It is
 * fail-closed by construction:
 *   • It only ever runs when the operator set `memory.share.enabled: true`
 *     (opt-in #1) — a dormant install exports NOTHING and mints NOTHING.
 *   • A record whose title/detail matches `SECRET_PATTERNS` (the write-boundary
 *     DETECTOR, not `redactSecrets`) or embeds an absolute `$HOME` path is
 *     REFUSED — never redacted, never truncated. A memory silently rewritten
 *     before it crosses is a memory that lies about what you decided.
 *   • A row that is not local (isLocalOrigin is false) is REFUSED — you may not
 *     re-export what you imported (no echo loops, no provenance laundering).
 *   • Over a cap, nothing is dropped silently: more records than one envelope holds
 *     continue in further envelopes; a single record over its own cap is REFUSED.
 *   • Before the FIRST export, the store is snapshotted (B-12); an unwritable
 *     backup path REFUSES the export and writes nothing.
 *
 * The envelope is signed (A-06) and handed to the injected transport (B-03) —
 * export knows nothing about WHERE it goes, so the local and cloud paths share it.
 */

import type Database from 'better-sqlite3';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { mkdirSync, chmodSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'fs';
import { getConfig, getProjectRoot } from './config.ts';
import { getCachedTierReadOnly } from './license.ts';
import { entitledForCrossRepoSurfacing } from './auto-learning-entitlement.ts';
import { isLocalOrigin } from './memory-origin.ts';
import { getRepoId, mintRepoId, getRepoLabel } from './memory-repo-identity.ts';
import { upsertRepoRegistration } from './memory-repos-registry.ts';
import {
  ensureLocalShareKeypair,
  localSharePubkeyFingerprint,
  signSharedMemoryEnvelope,
} from './security/local-share-signer.ts';
import {
  hashSharedMemoryRecord,
  isWellFormedRecord,
  SHARED_MEMORY_KIND,
  type SharedMemoryEnvelope,
  type SharedMemoryRecord,
  type UnsignedSharedMemoryEnvelope,
} from './shared-memory-envelope.ts';
import { containsSecret } from './memory-llm.ts';
import {
  getMemoryMeta,
  setMemoryMeta,
  recordTelemetry,
  tryAcquireMetaLease,
  releaseMetaLease,
} from './memory-db.ts';
import { verifyLocalShareEnvelope } from './security/local-share-verifier.ts';
import { writeSharedAudit } from './shared-memory-audit.ts';
import type { SharedMemoryTransport } from './shared-memory-transport.ts';

/** Caps per ENVELOPE (`maxRecords`, `maxTotalBytes`) and per record (`maxBytesPerRecord`). */
export interface ExportCaps {
  maxRecords: number;
  maxBytesPerRecord: number;
  maxTotalBytes: number;
}
export const DEFAULT_EXPORT_CAPS: ExportCaps = {
  maxRecords: 200,
  maxBytesPerRecord: 16_384,
  maxTotalBytes: 512_000,
};

/** `memory_meta` key holding the last-used export seq for this repo. */
const EXPORT_SEQ_KEY = 'shared_export_seq';
/** `memory_meta` key holding the signed envelope that has a number but may not have left yet. */
const UNSENT_KEY = 'shared_export_unsent';
/**
 * One export at a time per project. The lease only saves two exports from doing the same
 * work: what must hold (one number per envelope, sent in order) also holds without it, by the
 * unsent envelope and the `stage` transaction, so an export may outlast it. A lease left by a
 * process that died runs out after this many seconds.
 */
const LEASE_KEY = 'shared_export_lease';
const LEASE_SEC = 60;
/** The `observations.importance` range. */
const IMPORTANCES = [1, 2, 3, 4, 5];
/** `memory_meta` key stamped once the pre-share backup exists (B-12). */
const BACKUP_DONE_KEY = 'shared_backup_at';

export interface ExportRefusal {
  observation_id: number | null;
  /** A REASON, never the offending content (a refusal must not re-record a secret). */
  reason: string;
}
export interface ExportResult {
  enabled: boolean;
  published: boolean;
  /** Notes that left for the first time; an envelope sent late was counted by the export that stopped. */
  exported: number;
  refused: number;
  refusals: ExportRefusal[];
  seq: number | null;
}

interface ExportOpts {
  home?: string;
  nowEpoch?: number;
  tier?: Parameters<typeof entitledForCrossRepoSurfacing>[0];
  caps?: ExportCaps;
  /** Opt-in #1 override; defaults to `config.memory.share.enabled` (team-rule-sync idiom). */
  shareEnabled?: boolean;
  /** Backup destination dir override (tests); default `~/.massu/shared/backups/<repo_id>`. */
  backupDir?: string;
}

function zero(enabled: boolean): ExportResult {
  return { enabled, published: false, exported: 0, refused: 0, refusals: [], seq: null };
}

/** Snapshot the store before the first cross-repo write (B-12). Throws on failure. */
export function ensureSharingBackup(
  db: Database.Database,
  repoId: string,
  home: string,
  nowEpoch: number,
  backupDirOverride?: string,
): void {
  if (getMemoryMeta(db, BACKUP_DONE_KEY)) return; // already backed up once
  const backupDir = backupDirOverride ?? join(home, '.massu', 'shared', 'backups', repoId);
  const dest = join(backupDir, `memory-${nowEpoch}.db`);
  // db.serialize() gives a consistent snapshot of BOTH file-backed and in-memory
  // stores — one code path, no dependence on the store's on-disk location.
  const snapshot = (db as unknown as { serialize: () => Buffer }).serialize();
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  // Atomic binary write (atomicWriteFileSync is UTF-8 text, so a binary-aware sibling):
  // temp + fsync + rename, matching the transport's durability discipline — a crash can
  // never leave a half-written backup. An unwritable dir throws → export refuses (B-12).
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, snapshot, { mode: 0o600 });
  const fd = openSync(tmp, 'r+');
  fsyncSync(fd);
  closeSync(fd);
  renameSync(tmp, dest);
  chmodSync(dest, 0o600);
  setMemoryMeta(db, BACKUP_DONE_KEY, String(nowEpoch));
}

export interface ShareableRow {
  id: number;
  type: string;
  title: string;
  detail: string | null;
  importance: number;
  created_at_epoch: number;
  origin: string;
}

/**
 * The record a decision would leave as, or the reason it may not (a REASON, never the
 * content). `massu memory share` asks too, so a person hears it while marking the decision.
 */
export function toExportRecord(
  r: ShareableRow,
  home: string,
  caps: ExportCaps = DEFAULT_EXPORT_CAPS,
): { record: SharedMemoryRecord; bytes: number } | { refusal: string } {
  // (5a) No re-export of imports (B-02.2) — no echo loops / provenance laundering.
  if (!isLocalOrigin(r.origin)) return { refusal: 'non_local_origin' };

  const title = r.title ?? '';
  const detail = r.detail ?? '';

  // (5b) Secret DETECTOR — refuse, never redact (memory-llm.ts:containsSecret).
  const sTitle = containsSecret(title);
  const sDetail = containsSecret(detail);
  if (sTitle.matched || sDetail.matched) return { refusal: `secret:${sTitle.patternName ?? sDetail.patternName}` };

  // (5c) Absolute $HOME path refusal — machine-specific, client-identifying.
  if (home && (title.includes(home) || detail.includes(home))) return { refusal: 'home_path' };

  const base: Omit<SharedMemoryRecord, 'record_hash'> = {
    type: r.type,
    title,
    detail,
    importance: r.importance,
    created_at_epoch: r.created_at_epoch,
    superseded_by_hash: null,
  };
  const record = { ...base, record_hash: hashSharedMemoryRecord(base) };

  // (5d) Byte cap — refuse the record, never truncate it. It must also fit an envelope
  //      by itself (`[` + record + `]`).
  const bytes = Buffer.byteLength(JSON.stringify(record), 'utf-8');
  if (bytes > Math.min(caps.maxBytesPerRecord, caps.maxTotalBytes - 2)) return { refusal: 'record_too_large' };
  return { record, bytes };
}

/**
 * Export this repo's shareable, local, not-yet-exported decisions as signed
 * envelopes, published via the injected transport. Fail-closed at every gate;
 * returns a structured result (never throws for a policy refusal — a caller can
 * surface counts). A hard failure (backup unwritable) refuses the whole export.
 *
 * Several envelopes are safe because the transport ADDS each one under its own seq and
 * serves every envelope a subscriber has not read, in order: a later one never
 * replaces an earlier one that a subscriber has not read yet.
 *
 * While another export of this project runs, nothing is done: its notes wait for the next one.
 */
export async function exportSharedMemories(
  db: Database.Database,
  transport: SharedMemoryTransport,
  opts: ExportOpts = {},
): Promise<ExportResult> {
  const home = opts.home ?? homedir();
  const nowEpoch = opts.nowEpoch ?? Math.floor(Date.now() / 1000);
  const caps = opts.caps ?? DEFAULT_EXPORT_CAPS;
  const config = getConfig();

  // (1) Opt-in #1. Dormant install ⇒ nothing exists, nothing exports.
  const shareEnabled = opts.shareEnabled ?? config.memory?.share?.enabled ?? false;
  if (!shareEnabled) return zero(false);

  // (2) Entitlement chokepoint (the SoT — Free passes; never a parallel scheme).
  const tier = opts.tier ?? getCachedTierReadOnly(db);
  if (!entitledForCrossRepoSurfacing(tier)) return zero(true);

  // Written under a clock that was ahead, a lease could hold for years: no real one lasts longer.
  db.prepare(
    `UPDATE memory_meta SET value = '' WHERE key = ? AND CAST(substr(value, instr(value, ':') + 1) AS INTEGER) > ?`,
  ).run(LEASE_KEY, Math.floor(Date.now() / 1000) + LEASE_SEC);
  if (!tryAcquireMetaLease(db, LEASE_KEY, LEASE_SEC)) return zero(true);
  try {
    return await exportUnderLease(db, transport, home, nowEpoch, caps, opts.backupDir);
  } finally {
    releaseMetaLease(db, LEASE_KEY);
  }
}

async function exportUnderLease(
  db: Database.Database,
  transport: SharedMemoryTransport,
  home: string,
  nowEpoch: number,
  caps: ExportCaps,
  backupDir: string | undefined,
): Promise<ExportResult> {
  // (3) Identity: this is the first-share-enable materialization point. Mint the
  //     repo_id + key lazily, register self. Idempotent.
  const repoId = getRepoId(db) ?? mintRepoId(db);
  const label = getRepoLabel();
  ensureLocalShareKeypair(home);
  const fingerprint = localSharePubkeyFingerprint(home);
  upsertRepoRegistration(
    {
      repo_id: repoId,
      label,
      pubkey_fingerprint: fingerprint,
      last_seen_path: getProjectRoot(),
      share_enabled: true,
    },
    home,
  );

  // (4) B-12 — backup before the first cross-repo write. Unwritable ⇒ refuse all.
  try {
    ensureSharingBackup(db, repoId, home, nowEpoch, backupDir);
  } catch (err) {
    recordTelemetry(db, 'shared_memory_export_refused', {
      reason: 'backup_failed',
      detail: err instanceof Error ? err.message : String(err),
    });
    auditExportRefused(db, null, 'backup_failed');
    return { ...zero(true), refused: 1, refusals: [{ observation_id: null, reason: 'backup_failed' }] };
  }

  // (5) First learn what this project already sent, then gather shareable, local decisions, a
  //     page at a time, into as many envelopes as they
  //     need. record_hash is content-derived, so the "not-yet-exported" filter is a
  //     per-candidate existence probe against shared_memory_outbound.
  await catchUpWithOutbox(db, transport, repoId, home, nowEpoch);
  const page = db.prepare(
    `SELECT id, type, title, detail, importance, created_at_epoch, origin
       FROM observations
      WHERE shareable = 1 AND id > ?
      ORDER BY id
      LIMIT ?`,
  );
  const sent = db.prepare(
    `SELECT 1 FROM shared_memory_outbound
      WHERE record_hash IN (${IMPORTANCES.map(() => '?').join(', ')})
        AND (revoked_at_epoch IS NULL OR record_hash = ?
             OR EXISTS (SELECT 1 FROM observations WHERE id = ? AND expired_at IS NOT NULL))
      LIMIT 1`,
  );
  // Memory upkeep changes a note's importance, and the importance is part of its hash. The same
  // text, type and creation time is the same note, whichever importance it was sent with.
  const hashesOf = ({ record_hash: _, ...rest }: SharedMemoryRecord): string[] =>
    IMPORTANCES.map((importance) => hashSharedMemoryRecord({ ...rest, importance }));
  // A note that was withdrawn and is live again is sent once more, unless its hash is the one that
  // was withdrawn: subscribers do not take that one back.
  const wasExported = ({ record, id }: { record: SharedMemoryRecord; id: number }): boolean =>
    !!sent.get(...hashesOf(record), record.record_hash, id);
  const seen = new Set<string>();
  const audited = auditedRefusals(db);

  const refusals: ExportRefusal[] = [];
  const batches: Array<Array<{ record: SharedMemoryRecord; id: number }>> = [];
  let batchBytes = 0; // size of the last batch as a JSON array
  let rows: ShareableRow[];
  let lastId = 0;
  while ((rows = page.all(lastId, caps.maxRecords) as ShareableRow[]).length > 0) {
    for (const r of rows) {
      lastId = r.id;
      const out = toExportRecord(r, home, caps);
      if ('refusal' in out) {
        refusals.push({ observation_id: r.id, reason: out.refusal });
        if (!audited.has(refusalMetadata(r.id, out.refusal))) auditExportRefused(db, r.id, out.refusal);
        continue;
      }
      const [text] = hashesOf(out.record); // the same for equal notes, whatever their importance
      if (seen.has(text) || wasExported({ record: out.record, id: r.id })) continue;
      seen.add(text);

      const last = batches.at(-1);
      if (last && last.length < caps.maxRecords && batchBytes + 1 + out.bytes <= caps.maxTotalBytes) {
        last.push({ record: out.record, id: r.id });
        batchBytes += 1 + out.bytes; // the comma and the record
      } else {
        batches.push([{ record: out.record, id: r.id }]);
        batchBytes = 2 + out.bytes; // the brackets and the record
      }
    }
  }

  // (6) B-07 export side — a previously-exported decision that has since been
  //     superseded/expired (obs.expired_at set) crosses the boundary as a REVOCATION.
  //     Bounded scan; outbound rows are marked revoked with the envelope that says so, and
  //     the next envelope carries the ones that did not fit.
  const revokePage = db.prepare(
    `SELECT o.record_hash AS h
       FROM shared_memory_outbound o
       JOIN observations obs ON obs.id = o.observation_id
      WHERE o.revoked_at_epoch IS NULL
        AND obs.expired_at IS NOT NULL
      LIMIT ?`,
  );
  // The same text may be noted twice and is sent once. When the row it was sent for expires and
  // an equal one stays shared, the sent note belongs to that one and is not withdrawn.
  const twin = `SELECT t.id FROM observations o
      JOIN observations t ON t.created_at_epoch = o.created_at_epoch AND t.type = o.type
       AND t.title = o.title AND COALESCE(t.detail, '') = COALESCE(o.detail, '')
     WHERE o.id = shared_memory_outbound.observation_id AND o.expired_at IS NOT NULL
       AND t.expired_at IS NULL AND t.shareable = 1`;
  const followTwin = db.prepare(
    `UPDATE shared_memory_outbound SET observation_id = (${twin} LIMIT 1) WHERE revoked_at_epoch IS NULL AND EXISTS (${twin})`,
  );
  const insertOutbound = prepareInsertOutbound(db);
  const markRevoked = db.prepare(
    `UPDATE shared_memory_outbound SET revoked_at_epoch = ? WHERE record_hash = ? AND revoked_at_epoch IS NULL`,
  );

  const result: ExportResult = { ...zero(true), refused: refusals.length, refusals };

  // (7) Take the next number, sign, and record the notes as sent, in ONE transaction, with the
  //     envelope kept as unsent. A process that stops at any point after this leaves an envelope
  //     the next export sends, and notes whose withdrawal is known to be owed. Returns null
  //     when an envelope is still unsent: a later number must never leave before an earlier one.
  const stage = db.transaction((batch: Array<{ record: SharedMemoryRecord; id: number }>) => {
    if (getMemoryMeta(db, UNSENT_KEY)) return null;
    // Asked again here: an export that outlasted its lease may find its notes sent by another.
    const fresh = batch.filter((b) => !wasExported(b));
    followTwin.run();
    const revokedHashes = (revokePage.all(caps.maxRecords) as Array<{ h: string }>).map((r) => r.h);
    // Nothing (more) to send AND nothing to revoke. Refusals are already audited.
    if (fresh.length === 0 && revokedHashes.length === 0) return { sent: 0, seq: null };

    const seq = lastSeq(db) + 1;
    const body: UnsignedSharedMemoryEnvelope = {
      kind: SHARED_MEMORY_KIND,
      origin_repo_id: repoId,
      origin_repo_label: label,
      seq,
      issued_at: new Date(nowEpoch * 1000).toISOString(),
      records_json: JSON.stringify(fresh.map((b) => b.record)),
      revokes_json: JSON.stringify(revokedHashes),
    };
    setMemoryMeta(db, EXPORT_SEQ_KEY, String(seq));
    setMemoryMeta(db, UNSENT_KEY, JSON.stringify(signSharedMemoryEnvelope(body, home)));
    for (const b of fresh) insertOutbound.run(b.record.record_hash, b.id, repoId, seq, nowEpoch);
    for (const h of revokedHashes) markRevoked.run(nowEpoch, h);
    return { sent: fresh.length, seq };
  });

  // (8) Send what is unsent, first of all what an earlier export left, then stage the next.
  for (let i = 0; ; ) {
    const sentSeq = await sendUnsent(db, transport);
    if (sentSeq !== null) {
      result.published = true;
      result.seq = sentSeq;
    }
    const staged = stage.immediate(batches[i] ?? []);
    if (!staged) continue; // another export took a number meanwhile: send that envelope first
    if (staged.seq === null && i >= batches.length) break;
    i += 1;
    result.exported += staged.sent;
  }
  return result;
}

/**
 * Publish the unsent envelope, if there is one, clear it, and return its number. Publishing the
 * same envelope twice is harmless: the transport names it by its number and content.
 */
async function sendUnsent(db: Database.Database, transport: SharedMemoryTransport): Promise<number | null> {
  const raw = getMemoryMeta(db, UNSENT_KEY);
  if (!raw) return null;
  const env = JSON.parse(raw) as SharedMemoryEnvelope;
  await transport.publish(env);
  clearUnsent(db, raw, env);
  return env.seq;
}

/** The envelope left: clear exactly that one, and write the audit line if nobody cleared it before. */
function clearUnsent(db: Database.Database, raw: string, env: SharedMemoryEnvelope): void {
  const cleared = db.prepare(`UPDATE memory_meta SET value = '' WHERE key = ? AND value = ?`).run(UNSENT_KEY, raw);
  if (cleared.changes === 0) return;
  const count = (JSON.parse(env.records_json) as unknown[]).length;
  const revoked = (JSON.parse(env.revokes_json) as unknown[]).length;
  recordTelemetry(db, 'shared_memory_exported', { count, revoked, seq: env.seq });
  auditExported(db, count, env.seq);
}

/**
 * Learn from the project's own outbox what this database does not know. A restored database is
 * older than the outbox: its last number is one that an older subscriber has read past, and
 * notes sent since the backup look unsent. Only envelopes this project signed count; a foreign
 * or damaged file changes nothing.
 *
 *   • Numbers go on above the highest one.
 *   • A note found there is recorded as sent, so that it is not sent again and its withdrawal
 *     reaches the version that left.
 *   • An unsent envelope that did leave is cleared. One whose number was used by another
 *     envelope in the meantime gets a new number, and one signed with an earlier key is signed
 *     again: under the old key no subscriber could take it.
 */
async function catchUpWithOutbox(
  db: Database.Database,
  transport: SharedMemoryTransport,
  repoId: string,
  home: string,
  nowEpoch: number,
): Promise<void> {
  const fingerprint = localSharePubkeyFingerprint(home);
  const isOwn = (e: SharedMemoryEnvelope): boolean => {
    try {
      return (
        e.origin_repo_id === repoId &&
        verifyLocalShareEnvelope(e, fingerprint, home).kind === 'valid' &&
        Array.isArray(JSON.parse(e.records_json))
      );
    } catch {
      return false; // one file never stops the export
    }
  };
  const raw = getMemoryMeta(db, UNSENT_KEY);
  const unsent = raw ? parseUnsent(raw) : null;
  const oldKey = unsent !== null && unsent._signature_pubkey_fingerprint !== fingerprint;
  const unusable = !!raw && (unsent === null || (!oldKey && !isOwn(unsent)));

  const since = unusable ? 0 : Math.min(lastSeq(db), unsent ? unsent.seq - 1 : Infinity);
  const newer = (await transport.fetchNew(repoId, ({ seq }) => seq <= since)).filter(isOwn);

  const insertOutbound = prepareInsertOutbound(db);
  const source = db.prepare(
    `SELECT id FROM observations
      WHERE created_at_epoch = ? AND type = ? AND title = ? AND COALESCE(detail, '') = ?
      ORDER BY shareable DESC, id LIMIT 1`,
  );
  db.transaction(() => {
    let highest = Math.max(lastSeq(db), ...newer.map((e) => e.seq));
    if (raw && getMemoryMeta(db, UNSENT_KEY) === raw) {
      if (unusable) {
        // Which notes and withdrawals it held is not known: forget what was sent, and learn it
        // again from the outbox below. What never left is gathered again.
        setMemoryMeta(db, UNSENT_KEY, '');
        db.prepare(`DELETE FROM shared_memory_outbound`).run();
        auditExportRefused(db, null, 'unsent_unreadable');
      } else if (unsent && newer.some((e) => e._signature === unsent._signature)) {
        clearUnsent(db, raw, unsent);
      } else if (unsent) {
        const overtaken = newer.some((e) => e.seq >= unsent.seq);
        if (overtaken) highest += 1;
        if (overtaken || oldKey) {
          const seq = overtaken ? highest : unsent.seq;
          setMemoryMeta(db, UNSENT_KEY, JSON.stringify(signSharedMemoryEnvelope({ ...unsent, seq }, home)));
        }
      }
    }
    if (highest > lastSeq(db)) setMemoryMeta(db, EXPORT_SEQ_KEY, String(highest));
    for (const e of newer) {
      for (const r of (JSON.parse(e.records_json) as unknown[]).filter(isWellFormedRecord)) {
        const row = source.get(r.created_at_epoch, r.type, r.title, r.detail) as { id: number } | undefined;
        if (row) insertOutbound.run(r.record_hash, row.id, repoId, e.seq, nowEpoch);
      }
    }
  }).immediate();
}

/** The kept envelope, or null when the value cannot be one. */
function parseUnsent(raw: string): SharedMemoryEnvelope | null {
  try {
    const env = JSON.parse(raw) as SharedMemoryEnvelope;
    const lists = [JSON.parse(env.records_json), JSON.parse(env.revokes_json)] as unknown[];
    return Number.isSafeInteger(env.seq) && lists.every(Array.isArray) ? env : null;
  } catch {
    return null;
  }
}

function prepareInsertOutbound(db: Database.Database): Database.Statement {
  return db.prepare(
    `INSERT OR IGNORE INTO shared_memory_outbound (record_hash, observation_id, origin_repo_id, seq, exported_at_epoch)
     VALUES (?, ?, ?, ?, ?)`,
  );
}

function lastSeq(db: Database.Database): number {
  const raw = getMemoryMeta(db, EXPORT_SEQ_KEY);
  return raw !== null && Number.isInteger(Number(raw)) ? Number(raw) : 0;
}

// --- audit_log writers (B-10) — via the shared session-resolving writer. ---

function auditExported(db: Database.Database, count: number, seq: number): void {
  writeSharedAudit(db, 'shared_memory_exported', `exported ${count} record(s) at seq ${seq}`, { count, seq });
}

function auditExportRefused(db: Database.Database, obsId: number | null, reason: string): void {
  writeSharedAudit(db, 'shared_memory_export_refused', `export refused: ${reason}`, { observation_id: obsId, reason });
}

/** The metadata of the refusals already in the audit trail: a note refused at every session end is written once per reason. */
function auditedRefusals(db: Database.Database): Set<string> {
  const { all } = db
    .prepare(`SELECT json_group_array(DISTINCT metadata) AS "all" FROM audit_log WHERE event_type = 'shared_memory_export_refused'`)
    .get() as { all: string };
  return new Set(JSON.parse(all) as string[]);
}

function refusalMetadata(obsId: number | null, reason: string): string {
  return JSON.stringify({ observation_id: obsId, reason });
}
