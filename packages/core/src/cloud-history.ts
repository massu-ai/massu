// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * The ONE way a session reaches the cloud.
 *
 * 'unsent' - sessions the cloud has not confirmed. The session-end hook marks its session
 *            before sending and only a confirmed upload clears the mark, so a refused key, an
 *            outage or a killed process leaves it marked for the next run.
 * 'all'    - every session in this project's store. Only `massu sync --history` asks for it.
 *
 * A session is rebuilt from this store each time it is sent; no copy waits in a queue, so an
 * old copy cannot replace newer numbers. Every row is an upsert, so a run can be repeated.
 */
import type Database from 'better-sqlite3';
import { syncToCloud } from './cloud-sync.ts';
import { buildCloudObservations, buildCloudSession } from './cloud-session.ts';
import { defaultTranscriptFor, sessionLeaseKey, updateSessionCost } from './cost-reprice.ts';
import { recordHookFailure } from './hooks/lib/hook-failure-signal.ts';
import { getConfig } from './config.ts';
import { PRICING_VERSION } from './model-pricing.ts';
import { getMemoryMeta, markUnsent, releaseMetaLease, settleUnsent, tryAcquireMetaLease, UNSENT_PREFIX } from './memory-db.ts';

/** The server refuses a body over 1 MiB; leave room for the envelope. */
const MAX_BATCH_BYTES = 700_000;
const MAX_BATCH_SESSIONS = 20;
/** The server takes 20 requests a minute. */
const PACE_MS = 3_200;
/** Not worth starting an upload with less than this left. */
const MIN_UPLOAD_MS = 3_000;
/** Statuses that judge the data sent. Any other failure (a wrong route, an outage) says nothing about it. */
const DATA_REFUSED = [400, 413, 422];
/** A refused session is tried again after this: the server may have been fixed. */
const REFUSED_RETRY_MS = 24 * 60 * 60 * 1000;

export interface HistoryResult {
  /** Sessions chosen; one with no prompt, observation or cost is left out. */
  found: number;
  sent: number;
  /** Sessions whose data the server refused; tried again a day later. */
  refused: number;
  /** Of the chosen, how many have a measured cost. */
  withCost: number;
  /** Why it stopped early, in the server's words; absent when it finished. */
  stopped?: string;
}

/** Price a session from its transcript. While another run holds the session it stays marked, so it is sent again with its new cost. */
async function priceFrom(db: Database.Database, sid: string, transcript: string): Promise<void> {
  if (!tryAcquireMetaLease(db, sessionLeaseKey(sid), 120)) {
    markUnsent(db, sid);
    return;
  }
  try {
    await updateSessionCost(db, sid, transcript);
  } catch (err) {
    recordHookFailure('cloud-history:price', err, { sessionId: sid }); // sent without a cost
  } finally {
    releaseMetaLease(db, sessionLeaseKey(sid));
  }
}

function sessionIds(db: Database.Database, which: 'unsent' | 'all', first: string): string[] {
  const sql = which === 'all'
    ? 'SELECT session_id FROM sessions WHERE ? > 0 ORDER BY session_id = ? DESC, started_at_epoch DESC LIMIT 100000'
    : `SELECT session_id FROM sessions WHERE '${UNSENT_PREFIX}' || session_id IN (
         SELECT key FROM memory_meta WHERE value NOT LIKE 'refused:%' OR CAST(substr(value, 9) AS INTEGER) < ?)
       ORDER BY session_id = ? DESC, started_at_epoch DESC LIMIT 1000`;
  return (db.prepare(sql).all(Date.now() - REFUSED_RETRY_MS, first) as Array<{ session_id: string }>).map((r) => r.session_id);
}

export async function uploadHistory(
  db: Database.Database,
  opts: { which: 'unsent' | 'all'; first?: string; dryRun?: boolean; deadlineAt?: number; paceMs?: number; findTranscript?: (sid: string) => string | null },
): Promise<HistoryResult> {
  const out: HistoryResult = { found: 0, sent: 0, refused: 0, withCost: 0 };
  if (getConfig().cloud?.sync?.memory === false) {
    out.stopped = 'session uploads are turned off in this project (cloud.sync.memory)';
    return out;
  }
  const ids = sessionIds(db, opts.which, opts.first ?? '');
  const deadlineAt = opts.deadlineAt ?? Infinity;
  const find = opts.findTranscript ?? defaultTranscriptFor;
  let sessions: ReturnType<typeof buildCloudSession>[] = [];
  let observations: ReturnType<typeof buildCloudObservations> = [];
  /** Sessions whose last part is in the current batch. */
  let complete: string[] = [];
  let bytes = 0;
  let lastSentAt = 0;

  const refusals = new Map<string, string>();
  /** Each session's mark as it was before the session was read. */
  const marks = new Map<string, string | null>();

  /** One request. 'stop': nothing more can be sent now. */
  const send = async (s: typeof sessions, o: typeof observations): Promise<'sent' | 'refused' | 'stop'> => {
    if (opts.deadlineAt === undefined) {
      const wait = lastSentAt + (opts.paceMs ?? PACE_MS) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    lastSentAt = Date.now();
    const result = await syncToCloud(db, { sessions: s, observations: o }, {
      enqueueOnFailure: false, ...(opts.deadlineAt === undefined ? {} : { deadlineAt }),
    });
    if (result.transmitted) return 'sent';
    if (DATA_REFUSED.includes(result.status ?? 0)) {
      if (s.length === 1) {
        // Say so, and leave it out until tomorrow.
        const sid = s[0].local_session_id;
        refusals.set(sid, result.error ?? '');
        recordHookFailure('cloud-history:refused', new Error(result.error ?? 'refused'), { sessionId: sid });
      }
      return 'refused';
    }
    out.stopped = result.error ?? 'cloud sync is not enabled for this project';
    return 'stop';
  };

  /** Send what is collected. False: stop. */
  const flush = async (): Promise<boolean> => {
    if (sessions.length === 0) return true;
    const outcome = await send(sessions, observations);
    if (outcome === 'stop') return false;
    const settle = (sid: string) => {
      const refused = refusals.get(sid);
      if (refused === undefined) out.sent++; else out.refused++;
      settleUnsent(db, sid, marks.get(sid) ?? null, refused);
    };
    if (outcome === 'refused' && sessions.length > 1) {
      // The server stores a request whole or not at all, so find the session it refuses.
      for (const s of sessions) {
        const id = s.local_session_id;
        if ((await send([s], observations.filter((o) => o.session_id === id))) === 'stop') return false;
        if (complete.includes(id)) settle(id);
      }
    } else {
      complete.forEach(settle);
    }
    sessions = []; observations = []; complete = []; bytes = 0;
    return true;
  };

  for (const sid of ids) {
    if (deadlineAt - Date.now() < MIN_UPLOAD_MS) {
      out.stopped = 'out of time; the rest is sent next time';
      return out;
    }
    marks.set(sid, getMemoryMeta(db, UNSENT_PREFIX + sid));
    // Up to date: split per day, and priced under the current price list.
    const priced = db.prepare(`SELECT 1 FROM session_cost_days d JOIN session_costs c ON c.session_id = d.session_id
      WHERE d.session_id = ? AND c.pricing_version = ? LIMIT 1`).get(sid, PRICING_VERSION);
    const transcript = opts.which === 'all' && !priced ? find(sid) : null;
    if (transcript && !opts.dryRun) await priceFrom(db, sid, transcript);
    const session = buildCloudSession(db, sid);
    const rows = buildCloudObservations(sid, db.prepare(
      'SELECT * FROM observations WHERE session_id = ? ORDER BY created_at_epoch ASC LIMIT 10000',
    ).all(sid) as Array<Record<string, unknown>>);
    if (rows.length === 0 && session.turns === undefined && session.tokens_used === undefined && !transcript) {
      if (!opts.dryRun) settleUnsent(db, sid, marks.get(sid) ?? null);
      continue;
    }
    out.found++;
    // A dry run changes nothing, so a cost still to be read from a transcript counts as measured.
    if (session.estimated_cost !== undefined || (opts.dryRun && transcript)) out.withCost++;
    if (opts.dryRun) continue;
    // A session larger than one body goes in parts. Every part carries the session's row,
    // because the server links an observation to a session it already has. The session counts
    // as sent only with its last part, so a run that stops halfway leaves it marked unsent.
    const sessionBytes = Buffer.byteLength(JSON.stringify(session));
    const addSession = () => { sessions.push(session); bytes += sessionBytes; };
    if (bytes + sessionBytes > MAX_BATCH_BYTES && !(await flush())) return out;
    addSession();
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row));
      if (bytes + size > MAX_BATCH_BYTES) {
        if (!(await flush())) return out;
        addSession();
      }
      observations.push(row);
      bytes += size;
    }
    complete.push(sid);
    // The session that just ran goes alone, so a backlog cannot hold it up.
    if ((sid === opts.first || sessions.length >= MAX_BATCH_SESSIONS) && !(await flush())) return out;
  }
  if (!opts.dryRun) await flush();
  return out;
}
