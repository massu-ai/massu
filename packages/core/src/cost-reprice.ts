// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Session cost, kept current from the session's own transcript — the ONE writer of a
 * session's cost row, used by the session-end hook (this session, incrementally) and by
 * the repricer (old rows, from scratch).
 *
 * A row priced under an older PRICING_VERSION — including every row written before
 * per-response pricing existed, all of which held 0 tokens — is recomputed from its
 * transcript when the transcript still exists. When it does not, a row that was measured keeps
 * its numbers (Claude Code deletes old transcripts, so a new price list must not erase them),
 * and a row that never was is marked 'unknown' (operator decision 2026-11-09). Never $0 for a
 * cost nobody measured.
 */
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import type Database from 'better-sqlite3';
import { getResolvedPaths, getProjectRoot } from './config.ts';
import { getDataDb } from './db.ts';
import { attributeSessionCost } from './feature-cost-attribution.ts';
import { recordHookFailure } from './hooks/lib/hook-failure-signal.ts';
import { getMemoryMeta, setMemoryMeta, tryAcquireMetaLease, releaseMetaLease } from './memory-db.ts';
import { parseTranscriptFrom } from './transcript-parser.ts';
import { costTranscriptEntries, storeSessionCost, markSessionCostUnknown } from './cost-tracker.ts';
import { PRICING_VERSION } from './model-pricing.ts';

const cursorKey = (sid: string) => `cost_processed_line:${sid}`;
const lastIdKey = (sid: string) => `cost_last_message:${sid}`;
/** Same key the session-end hook holds while it runs, so the two never price one session at once. */
export const sessionLeaseKey = (sid: string) => `session_end_lease:${sid}`;

/**
 * Bring `sessionId`'s cost row up to date from `transcriptPath`.
 *
 * Incremental when the row is already priced under the current PRICING_VERSION: parse only
 * the lines after the cost cursor, skip lines of the last response already counted (one
 * response spans several lines, and a run can end between them), and add. Otherwise —
 * no row, an older pricing version, or no cursor — parse from line 0 and REPLACE, unless the
 * transcript no longer holds what was measured from it: then the measured row stands.
 */
export async function updateSessionCost(
  db: Database.Database,
  sessionId: string,
  transcriptPath: string,
  attribute: Attributor = attributeFeatureCosts,
): Promise<void> {
  // A total with tokens but no day rows predates the per-day split: read the transcript again.
  const row = db.prepare(`
    SELECT pricing_version, total_tokens, total_tokens > 0 AND NOT EXISTS (
      SELECT 1 FROM session_cost_days d WHERE d.session_id = c.session_id) AS undated
    FROM session_costs c WHERE session_id = ?`)
    .get(sessionId) as { pricing_version: number; total_tokens: number; undated: number } | undefined;
  const cursor = Number(getMemoryMeta(db, cursorKey(sessionId)) ?? '0') || 0;
  const incremental = row?.pricing_version === PRICING_VERSION && !row.undated && cursor > 0;
  const from = incremental ? cursor : 0;
  const { entries, totalLines } = await parseTranscriptFrom(transcriptPath, from);
  const slice = costTranscriptEntries(entries, {
    skipMessageId: incremental ? getMemoryMeta(db, lastIdKey(sessionId)) : null,
  });
  if (!incremental && row && row.total_tokens > 0) {
    const counted = getMemoryMeta(db, lastIdKey(sessionId));
    const complete = totalLines >= cursor && (!counted || entries.some((e) => e.message?.id === counted));
    if (!complete) return;
  }
  storeSessionCost(db, sessionId, slice, incremental ? 'add' : 'replace');
  setMemoryMeta(db, cursorKey(sessionId), String(totalLines));
  if (slice.lastMessageId) setMemoryMeta(db, lastIdKey(sessionId), slice.lastMessageId);
  attribute(db, sessionId);
}

/** How a session's cost is split across features after it changes. Injectable for tests. */
export type Attributor = (db: Database.Database, sessionId: string) => void;

/**
 * Default attributor: rewrite this session's feature_costs (feature-cost-attribution.ts).
 * A failure is RECORDED, never thrown — the cost row it derives from is already stored and
 * must not be reported as failed because the split could not be computed.
 */
export const attributeFeatureCosts: Attributor = (db, sessionId) => {
  let dataDb: Database.Database | null = null;
  try {
    dataDb = getDataDb();
    attributeSessionCost(db, dataDb, sessionId, getProjectRoot());
  } catch (err) {
    recordHookFailure('cost:feature-attribution', err, { sessionId });
  } finally {
    dataDb?.close();
  }
};

/** Where Claude Code keeps this project's session transcripts: beside its memory dir. */
export function defaultTranscriptFor(sessionId: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
  const path = join(dirname(getResolvedPaths().memoryDir), `${sessionId}.jsonl`);
  return existsSync(path) ? path : null;
}

export interface RepriceResult {
  repriced: number;
  /** Measured rows whose transcript is gone: they stand, still marked with the price list they are from. */
  kept: number;
  markedUnknown: number;
  /** Sessions skipped because a session-end run held them; they are retried next time. */
  busy: number;
  /** Sessions whose repricing threw; counted, reported, retried next run (never aborts the batch). */
  failed: number;
  /** Rows still to do when the run stopped. */
  remaining: number;
}

/**
 * Reprice stored rows that predate the current price list, oldest first, until
 * `deadlineAt`. Resumable: each repriced row carries PRICING_VERSION and drops out of the
 * candidate set, so slices across many runs converge to one full pass. A kept row costs one
 * file lookup per run.
 */
export async function repriceStoredSessions(
  db: Database.Database,
  opts: { deadlineAt?: number; findTranscript?: (sid: string) => string | null; batch?: number; attribute?: Attributor } = {},
): Promise<RepriceResult> {
  const deadlineAt = opts.deadlineAt ?? Infinity;
  const find = opts.findTranscript ?? defaultTranscriptFor;
  const out: RepriceResult = { repriced: 0, kept: 0, markedUnknown: 0, busy: 0, failed: 0, remaining: 0 };
  const stale = db.prepare(
    `SELECT id, session_id FROM session_costs WHERE pricing_version < ? AND id > ? ORDER BY id LIMIT ?`,
  );
  const current = db.prepare('SELECT pricing_version, total_tokens FROM session_costs WHERE session_id = ?');
  const ttlSec = 120;
  let after = 0;
  outer: while (Date.now() < deadlineAt) {
    const rows = stale.all(PRICING_VERSION, after, opts.batch ?? 50) as Array<{ id: number; session_id: string }>;
    if (rows.length === 0) break;
    for (const { id, session_id: sid } of rows) {
      if (Date.now() >= deadlineAt) break outer;
      after = id;
      if (!tryAcquireMetaLease(db, sessionLeaseKey(sid), ttlSec)) {
        out.busy++;
        continue;
      }
      try {
        // The session's own run may have stored its cost since this page was read.
        const row = current.get(sid) as { pricing_version: number; total_tokens: number };
        if (row.pricing_version >= PRICING_VERSION) continue;
        const path = find(sid);
        if (path) {
          await updateSessionCost(db, sid, path, opts.attribute);
          out.repriced++;
        } else if (row.total_tokens > 0) {
          out.kept++;
        } else {
          markSessionCostUnknown(db, sid);
          (opts.attribute ?? attributeFeatureCosts)(db, sid); // unknown cost -> no feature rows
          out.markedUnknown++;
        }
      } catch (err) {
        // One unreadable transcript says nothing about the others (G26): count it, say so,
        // and keep going. The row keeps its old version, so a later run retries it.
        out.failed++;
        process.stderr.write(`[massu] cost reprice: ${sid}: ${err instanceof Error ? err.message : String(err)}\n`);
      } finally {
        releaseMetaLease(db, sessionLeaseKey(sid));
      }
    }
  }
  out.remaining = (db.prepare('SELECT COUNT(*) n FROM session_costs WHERE pricing_version < ?')
    .get(PRICING_VERSION) as { n: number }).n - out.kept;
  return out;
}
