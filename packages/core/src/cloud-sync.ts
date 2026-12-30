// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { getConfig } from './config.ts';
import {
  enqueueSyncPayload,
  dequeuePendingSync,
  removePendingSync,
  incrementRetryCount,
  discardPendingSync,
  discardAllPendingSync,
  getMemoryMeta,
  setMemoryMeta,
} from './memory-db.ts';
import type { RulePromotionEventType } from './memory-db.ts';
import type { CloudSession } from './cloud-session.ts';
import { stripLearningFromPayload } from './rule-delivery.ts';
import { classifyVisibility } from './observation-extractor.ts';

// ============================================================
// Cloud Sync Module
// Internal module — NOT an MCP tool. Called by session-end hook.
// ============================================================

export interface SyncPayload {
  sessions?: CloudSession[];
  observations?: Array<{
    local_observation_id: string;
    session_id?: string;
    type: string;
    content: string;
    importance: number;
    file_path?: string;
  }>;
  analytics?: Array<{
    event_type: string;
    event_data: Record<string, unknown>;
  }>;
  audit?: Array<{
    action: string;
    resource?: string;
    details: Record<string, unknown>;
  }>;
  // PB-006 (plan-2026-05-28-team-shared-rule-promotion): team-shared rule
  // promotions / revocations drained from the outbound stores at session end.
  // The server `/sync` ingest (ingestRulePromotions/ingestRuleRevocations)
  // server-attests `promoted_by` from the authenticated key — the client cannot
  // claim authorship. `content_hash` drives server-side dedup.
  rule_promotions?: Array<{
    prompt_hash: string;
    destination: string;
    draft_text: string;
    score?: number;
    signals?: unknown[];
    content_hash: string;
    /**
     * P1-002a (plan-2026-06-01-auto-learning-analytics-dashboard): the CR-53
     * effectiveness signal (audit_log rule_promoted metadata.recurrence_count)
     * for this rule, attached client-side keyed by prompt_hash. Omitted when no
     * recurrence row exists → server leaves promoted_rules.recurrence_count NULL.
     */
    recurrence_count?: number;
    /** PA3-004: true for a hardened (executable-destination) promotion. */
    hardened?: boolean;
    /** PA3-004: publisher review attestation (server requires it for hardened rows). */
    review_attestation?: unknown;
  }>;
  rule_revocations?: Array<{
    prompt_hash: string;
  }>;
  // P1-002 (plan-2026-06-01-auto-learning-analytics-dashboard): promotion
  // FUNNEL events (proposed/shown/approved/dismissed) drained from the local
  // outbound store at session end. The server `/sync` ingest
  // (ingestRulePromotionEvents) server-attests `user_id`/`org_id` from the
  // authenticated key — the client cannot claim authorship. Team-gated +
  // metadata-only (no draft_text). `event_type` references the single client
  // SoT RulePromotionEventType (memory-db.ts) — the CLIENT-EMITTER surface of the
  // enum drift-guard (P1-004), kept byte-identical to the server allowlist +
  // migration 046 CHECK + dashboard reader. No re-declared literal (CR-46).
  rule_promotion_events?: Array<{
    prompt_hash: string;
    event_type: RulePromotionEventType;
    created_at: string;
    metadata?: Record<string, unknown>;
  }>;
}

export interface SyncResult {
  success: boolean;
  /**
   * TRUE only when the payload was actually PUT ON THE WIRE and the server answered
   * 2xx. Distinct from `success`, which is ALSO true when cloud sync is simply
   * DISABLED (nothing attempted, nothing wrong).
   *
   * That conflation is not academic. A learned rule may be deleted only on a
   * confirmed server receipt, and `success: true` from a disabled cloud is not a
   * receipt — it means "we never sent it". Acking on `success` alone deletes every
   * learned rule on a local-only seat at session end. `transmitted` is the only
   * flag an ack may trust.
   */
  transmitted?: boolean;
  /**
   * The server refused the payload in a way retrying cannot change (a 4xx other than 408/429).
   * Never queued. 401/403 are account-level and pause sync (see CLOUD_SYNC_REFUSAL_KEY).
   */
  permanent?: boolean;
  /** Of the permanent ones: the server refused the key or the plan, not this payload. */
  accountRefused?: boolean;
  /** The HTTP status of a permanent refusal. */
  status?: number;
  /** Sync is paused by a recorded account-level refusal; nothing was sent. */
  paused?: boolean;
  synced: {
    sessions: number;
    observations: number;
    analytics: number;
    audit: number;
  };
  error?: string;
}

/**
 * An account-level refusal (401 bad key, 403 e.g. "Sync not available for current plan
 * status") is recorded here and pauses sending until it is re-checked. Before this, every
 * refusal was queued and retried forever: 2026-11-09, one repo held 43,503 refused uploads
 * (7.6 GB) and re-sent a ~179 KB payload at the end of every reply.
 */
export const CLOUD_SYNC_REFUSAL_KEY = 'cloud_sync_refused';
/** How long a recorded refusal pauses sync before one attempt re-checks it. */
export const CLOUD_SYNC_RECHECK_MS = 24 * 60 * 60 * 1000;

export interface CloudSyncRefusal {
  status: number;
  reason: string;
  at: string;
  /** Which key was refused (a short hash). Another key is tried at once. */
  key?: string;
}

/** 4xx except 408 (timeout) and 429 (rate limited): the same request will never succeed. */
export function isPermanentSyncStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function readCloudSyncRefusal(db: Database.Database): CloudSyncRefusal | null {
  try {
    const raw = getMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as CloudSyncRefusal;
    return v && typeof v.status === 'number' ? v : null;
  } catch {
    return null;
  }
}

const keyId = (apiKey: string): string => createHash('sha256').update(apiKey).digest('hex').slice(0, 12);

/** The refusal that still pauses sending: recent, and about the key in use now. */
function activeRefusal(db: Database.Database, apiKey: string): CloudSyncRefusal | null {
  const r = readCloudSyncRefusal(db);
  return r && r.key === keyId(apiKey) && Date.now() - Date.parse(r.at) < CLOUD_SYNC_RECHECK_MS ? r : null;
}

/** A session-start line while sync is paused, or null. The server's own reason, verbatim. */
export function cloudSyncRefusalBanner(db: Database.Database): string | null {
  const r = readCloudSyncRefusal(db);
  if (!r) return null;
  return (
    `=== MASSU CLOUD SYNC PAUSED ===\n` +
    `The massu cloud refused uploads from this project (HTTP ${r.status}: ${r.reason || 'no reason given'}) ` +
    `on ${r.at}. Nothing is being uploaded; local memory is unaffected, and the sessions are sent once uploads are accepted again. ` +
    (r.status === 401
      ? `To fix it, create a key at https://massu.ai/dashboard/settings and run: massu login\n`
      : `It re-checks once a day and resumes on its own when the account allows it.\n`) +
    `=== END ===\n\n`
  );
}

const MAX_RETRIES = 3;
const RETRY_DELAYS = [1000, 2000, 4000]; // exponential backoff

/**
 * Per-request timeout, and the OVERALL DEADLINE for a whole sync attempt.
 *
 * THE BUG THIS REPLACES (measured 2026-07-14, against the live api.massu.ai):
 * the old default was 2_000ms, with a comment asserting it was "well under hook
 * timeout while still tolerating typical latency". Both halves were false, and
 * nobody had ever probed the endpoint to check:
 *
 *     empty payload (auth only) .................  777ms mean
 *     1 session + 50 observations ............... 2018ms mean   <-- OVER the 2s limit
 *
 * Server-side bcrypt `compareSync` alone (cost 12, on every request) eats ~40% of a
 * 2s budget before any work happens. So a perfectly ordinary session payload timed
 * out EVERY TIME, was queued, retried, timed out again, and after 10 retries was
 * DISCARDED. That is not a hypothetical: a single workspace logged three
 * `cloud_sync_giveup` events in one day, all with "aborted due to timeout".
 * Cloud sync had, in practice, never succeeded for a real session.
 *
 * THE SECOND MEASUREMENT (2026-07-20, plan-2026-07-20-cloud-sync-timeout):
 * the 8s default sized for a 50-observation payload was in turn too small for a LARGE
 * accumulated session. massu-internal queued 1003 payloads, each carrying a single
 * 423-observation session, and every one timed out:
 *
 *     423-observation payload (148 KB) .......... 9220ms   <-- OVER the 8s limit
 *
 * On a TimeoutError the loop does NOT retry (an AbortError breaks out), so each drain
 * failed, re-queued, and the queue GREW every session-end until the retry>=10 shredder
 * discarded payloads — 83 `cloud_sync_giveup` events, real data lost. Two config-layer
 * bugs (see config.ts CloudConfigSchema) meant the `cloud.requestTimeoutMs` knob that
 * should have raised this could not be set. Both are fixed; the default is raised too so
 * the fix is universal (a normal large session should sync on the first attempt).
 *
 * The numbers below are sized from those MEASUREMENTS, not from a guess:
 *   - request timeout 15s covers the measured 9.2s 423-observation payload with margin,
 *     and stays inside the 20s deadline. Tunable per-workspace via
 *     `cloud.requestTimeoutMs` (capped at SYNC_DEADLINE_MS).
 *   - an overall 20s DEADLINE, inside the 30s Stop-hook budget declared in
 *     .claude/settings.json. The deadline is what makes this safe: no combination of
 *     retries and backoff can overrun the hook, because every attempt is clamped to
 *     the time actually remaining. Bounding only the per-request timeout (the old
 *     design) leaves total time = retries × timeout + backoff, which is unbounded in
 *     practice as soon as anyone tunes a knob.
 *
 * To re-derive these: run scripts/measure-sync-latency.sh and read the mean. Do not
 * copy a number out of this comment into a plan — re-run it.
 */
export const DEFAULT_CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const SYNC_DEADLINE_MS = 20_000;
/** Below this much remaining budget, a further attempt cannot plausibly finish. */
const MIN_ATTEMPT_BUDGET_MS = 1_000;

/**
 * The least budget a QUEUED item must have left before the drain attempts it.
 *
 * Not a zero-check, on purpose: a failed attempt costs the item a retry credit, and
 * `dequeuePendingSync` discards an item at `retry_count >= 10`. Attempting an item with
 * a hopeless sliver of budget would convert "we ran out of time" into "the item failed"
 * and walk it toward the shredder. Below this floor the item is SKIPPED with its
 * retry_count untouched (plan-2026-07-23-hook-latency-silent-loss-fixes, P3-001 / D-3).
 */
export const MIN_SYNC_ATTEMPT_MS = 3_000;

export interface SyncOptions {
  /**
   * Absolute epoch-ms deadline shared with the caller's other work. The call never runs
   * past it, and never past its own SYNC_DEADLINE_MS either: the earlier of the two wins.
   */
  deadlineAt?: number;
  /**
   * Queue the payload in `pending_sync` when every attempt fails. Default true. The
   * drain passes false: its payload is ALREADY a queued row, and queuing it again
   * duplicated the row on every failed drain while the original's retry_count also rose.
   */
  enqueueOnFailure?: boolean;
  /**
   * Attempts within this one call (default 3, with 1 s / 2 s backoff). The queue drain passes 1:
   * a queued item is already a retry, and in-call backoff spent the session-end budget sleeping.
   */
  maxAttempts?: number;
}

/** One POST to `/sync`: the request itself, with no retry, no queue and no recorded refusal. */
export function postSync(cloud: { endpoint: string; apiKey: string }, payload: unknown, timeoutMs: number): Promise<Response> {
  return fetch(`${cloud.endpoint}/sync`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cloud.apiKey}`,
    },
    // Cutting a text can split an emoji, and Postgres refuses the half that is left.
    body: JSON.stringify(payload, (_k, v) => (typeof v === 'string' ? wellFormed(v) : v)),
    // P-H003: bounded request — AbortSignal.timeout fires AbortError when
    // the request stalls (DNS failure, TCP unreachable, slow server). Cleans
    // up before hook timeout kills the whole process.
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Sync data to the cloud endpoint.
 * Respects config flags for selective sync.
 * On failure after retries, enqueues payload for later retry (unless told not to).
 */
export async function syncToCloud(
  db: Database.Database,
  payload: SyncPayload,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const config = getConfig();
  const cloud = config.cloud;

  // Check if cloud sync is enabled
  if (!cloud?.enabled) {
    return { success: true, synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 } };
  }

  // Check API key
  if (!cloud.apiKey) {
    return { success: false, synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 }, error: 'No API key configured' };
  }

  // Check endpoint
  const endpoint = cloud.endpoint;
  if (!endpoint) {
    return { success: false, synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 }, error: 'No sync endpoint configured' };
  }

  // A recorded account-level refusal pauses sending until the re-check window passes.
  const refusal = activeRefusal(db, cloud.apiKey);
  if (refusal) {
    return {
      success: false,
      paused: true,
      synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 },
      error: `cloud sync paused: HTTP ${refusal.status}: ${refusal.reason}`,
    };
  }

  // Apply selective sync filters
  const filteredPayload: SyncPayload = {};
  if (cloud.sync?.memory !== false) {
    // The summary is the start of the person's first message, so it gets the observations' filter.
    filteredPayload.sessions = payload.sessions?.map((s) =>
      s.summary && classifyVisibility(s.summary, s.summary) === 'private' ? { ...s, summary: undefined } : s);
    // P-H020 (plan-stage-c-high-batch): consume classifyVisibility() to drop
    // observations whose title/detail matches PRIVATE_PATTERNS (Stripe keys,
    // env var names, file paths, Bearer tokens, etc.). Pre-fix: cloud-sync
    // transmitted EVERY observation to Massu's Supabase, leaking customer
    // secrets and absolute file paths.
    if (payload.observations) {
      let droppedPrivate = 0;
      filteredPayload.observations = payload.observations.filter((obs) => {
        if (classifyVisibility(obs.content ?? '', obs.content ?? '') === 'private') {
          droppedPrivate += 1;
          return false;
        }
        // Belt-and-suspenders: also drop if file_path matches private patterns.
        if (obs.file_path && classifyVisibility(obs.file_path, obs.file_path) === 'private') {
          droppedPrivate += 1;
          return false;
        }
        return true;
      });
      if (droppedPrivate > 0) {
        // Surface to the customer's stderr so they can audit what got filtered.
        process.stderr.write(
          `[massu] cloud-sync: dropped ${droppedPrivate} private observation(s) (PRIVATE_PATTERNS match)\n`,
        );
      }
    }
  }
  if (cloud.sync?.analytics !== false) {
    filteredPayload.analytics = payload.analytics;
  }
  if (cloud.sync?.audit !== false) {
    filteredPayload.audit = payload.audit;
  }
  // PB-006: team-shared rule promotions/revocations ride the memory channel
  // (learning data). The server enforces the Team plan-gate + H1 destination
  // allowlist + size cap on ingest. Defense-in-depth (security review LOW,
  // 2026-05-31): run each promotion's draft_text through the SAME
  // classifyVisibility private-pattern filter applied to observations above, so
  // a rule body that happens to contain a secret / token / absolute path is
  // dropped before transmission rather than shared cross-seat.
  if (cloud.sync?.memory !== false) {
    if (payload.rule_promotions?.length) {
      let droppedPrivatePromos = 0;
      const safePromos = payload.rule_promotions.filter((p) => {
        if (classifyVisibility(p.draft_text ?? '', p.draft_text ?? '') === 'private') {
          droppedPrivatePromos += 1;
          return false;
        }
        return true;
      });
      if (droppedPrivatePromos > 0) {
        process.stderr.write(
          `[massu] cloud-sync: dropped ${droppedPrivatePromos} team rule promotion(s) (PRIVATE_PATTERNS match in draft_text)\n`,
        );
      }
      if (safePromos.length) filteredPayload.rule_promotions = safePromos;
    }
    if (payload.rule_revocations?.length) filteredPayload.rule_revocations = payload.rule_revocations;
    // P1-002: funnel events ride the same memory channel (org-scoped learning
    // analytics). They are metadata-only by construction (the emit sites never
    // attach draft_text), but apply the SAME classifyVisibility private-pattern
    // filter to the stringified metadata as defense-in-depth — a metadata field
    // that somehow contains a secret/token/absolute path is dropped before
    // transmission rather than aggregated cross-seat.
    if (payload.rule_promotion_events?.length) {
      let droppedPrivateEvents = 0;
      const safeEvents = payload.rule_promotion_events.filter((e) => {
        const meta = e.metadata ? JSON.stringify(e.metadata) : '';
        if (meta && classifyVisibility(meta, meta) === 'private') {
          droppedPrivateEvents += 1;
          return false;
        }
        return true;
      });
      if (droppedPrivateEvents > 0) {
        process.stderr.write(
          `[massu] cloud-sync: dropped ${droppedPrivateEvents} promotion funnel event(s) (PRIVATE_PATTERNS match in metadata)\n`,
        );
      }
      if (safeEvents.length) filteredPayload.rule_promotion_events = safeEvents;
    }
  }

  // Attempt sync with retry, under an OVERALL DEADLINE.
  //
  // The deadline — not the per-request timeout — is what guarantees we cannot
  // overrun the Stop hook. Each attempt gets the SMALLER of the configured request
  // timeout and the time actually left, so retries + backoff can never sum past the
  // budget no matter how the knobs are tuned.
  let lastError = '';
  let permanentStatus: number | null = null;
  let permanentReason = '';
  const configuredTimeoutMs = (cloud as { requestTimeoutMs?: number }).requestTimeoutMs
    ?? DEFAULT_CLOUD_REQUEST_TIMEOUT_MS;
  const deadlineAt = Math.min(Date.now() + SYNC_DEADLINE_MS, opts.deadlineAt ?? Infinity);
  const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? MAX_RETRIES, MAX_RETRIES));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs < MIN_ATTEMPT_BUDGET_MS) {
      // Out of budget. Stop cleanly and queue for later — never silently, and never
      // by blowing through the hook timeout (which would kill the process mid-write).
      lastError = lastError || 'sync deadline exceeded';
      break;
    }
    const requestTimeoutMs = Math.min(configuredTimeoutMs, remainingMs);
    try {
      // CR-59: `cloud.endpoint` is the API BASE (e.g. https://api.massu.ai/v1);
      // every consumer appends its own path. Session-data sync targets the
      // `/sync` ingest — consistent with validateLicense → `/validate-key` and
      // team-rule-sync → `/promoted-rules`.
      const response = await postSync({ endpoint, apiKey: cloud.apiKey }, filteredPayload, requestTimeoutMs);

      if (!response.ok) {
        // Keep the server's own reason: the body says WHY (e.g. "Sync not available for current
        // plan status"); statusText alone logged as an empty `HTTP 403: `.
        const reason = await readErrorReason(response);
        lastError = `HTTP ${response.status}: ${reason}`;
        if (isPermanentSyncStatus(response.status)) {
          permanentStatus = response.status;
          permanentReason = reason;
          break;
        }
        // Server errors — retry
        if (attempt < maxAttempts - 1) {
          await sleep(RETRY_DELAYS[attempt]);
          continue;
        }
        break;
      }

      if (readCloudSyncRefusal(db)) {
        try { setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, ''); } catch { /* re-checked next run */ }
      }
      const result = await response.json() as { synced?: { sessions?: number; observations?: number; analytics?: number } };
      return {
        success: true,
        // THE ONLY place this is ever set. The server received the payload and
        // answered 2xx. This — and nothing else — is a receipt, and a receipt is
        // the sole authority to delete a learned rule.
        transmitted: true,
        synced: {
          sessions: result.synced?.sessions ?? 0,
          observations: result.synced?.observations ?? 0,
          analytics: result.synced?.analytics ?? 0,
          audit: 0,
        },
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // P-H003: AbortError from AbortSignal.timeout means the request stalled
      // (customer offline / DNS failure / unreachable). Don't burn the remaining
      // hook budget retrying; queue for later and bail.
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        break;
      }
      if (attempt < maxAttempts - 1) {
        await sleep(RETRY_DELAYS[attempt]);
        continue;
      }
    }
  }

  // A permanent refusal is never queued: retrying the same request cannot succeed, and a queue
  // of refusals only grows. 401/403 refuse the ACCOUNT, so every queued item would be refused
  // for the same reason: record the refusal (it pauses sync and is shown at session start) and
  // clear the queue, rescuing learned rules first.
  if (permanentStatus !== null) {
    if (permanentStatus === 401 || permanentStatus === 403) {
      try {
        setMemoryMeta(db, CLOUD_SYNC_REFUSAL_KEY, JSON.stringify({
          status: permanentStatus, reason: permanentReason, at: new Date().toISOString(), key: keyId(cloud.apiKey),
        } satisfies CloudSyncRefusal));
        discardAllPendingSync(db, `the cloud refused this account (HTTP ${permanentStatus}: ${permanentReason})`);
      } catch (err) {
        process.stderr.write(`[massu] WARNING: could not record the cloud-sync refusal: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return {
      success: false,
      permanent: true,
      status: permanentStatus,
      accountRefused: permanentStatus === 401 || permanentStatus === 403,
      synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 },
      error: lastError,
    };
  }

  // All retries exhausted — enqueue for later.
  //
  // LEARNED RULES MUST NOT TRAVEL IN pending_sync: that queue DISCARDS its
  // contents after 10 failed retries, which is exactly how 17 of 18 real rules
  // were destroyed. Rules live in the outbound stores under the lease/ack
  // contract instead, so they are stripped from anything handed to this queue.
  if (opts.enqueueOnFailure !== false) {
    try {
      enqueueSyncPayload(db, JSON.stringify(stripLearningFromPayload(payload)));
    } catch (err) {
      // S-9: non-throwing, but NEVER SILENT. A failure to queue is a failure to
      // deliver, and an empty catch here is the exact idiom that made "broken" and
      // "nothing to do" indistinguishable. The learned rules are unaffected — they
      // were stripped out above and live under the lease/ack contract.
      process.stderr.write(
        `[massu] WARNING: could not queue sync payload for retry: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  return {
    success: false,
    synced: { sessions: 0, observations: 0, analytics: 0, audit: 0 },
    error: lastError,
  };
}

export interface DrainResult {
  /** Items handed to syncToCloud. */
  attempted: number;
  /** Items left queued, retry_count untouched, because the deadline was too close. */
  deferred: number;
}

/**
 * Drain the pending sync queue. Processes items oldest-first.
 * Successfully synced items are removed; failed items get their retry count incremented.
 *
 * With `deadlineAt`, an item is attempted only while at least MIN_SYNC_ATTEMPT_MS
 * remains; the rest are DEFERRED (skip is not failure: no state change at all).
 */
export async function drainSyncQueue(
  db: Database.Database,
  deadlineAt?: number,
): Promise<DrainResult> {
  const out: DrainResult = { attempted: 0, deferred: 0 };
  const config = getConfig();
  if (!config.cloud?.enabled || !config.cloud?.apiKey) return out;

  if (activeRefusal(db, config.cloud.apiKey)) return out;

  const pending = dequeuePendingSync(db, 10);
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    const remaining = deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
    if (remaining < MIN_SYNC_ATTEMPT_MS) {
      out.deferred = pending.length - i;
      break;
    }
    out.attempted++;
    try {
      const payload = JSON.parse(item.payload) as SyncPayload;
      const result = await syncToCloud(db, payload, { deadlineAt, enqueueOnFailure: false, maxAttempts: 1 });
      if (result.success) {
        removePendingSync(db, item.id);
      } else if (result.paused) {
        break;
      } else if (result.permanent) {
        // Refused for THIS payload (or the whole account, which already cleared the queue).
        discardPendingSync(db, [{ id: item.id, retry_count: item.retry_count, last_error: result.error ?? null, payload: item.payload }], result.error ?? 'permanent refusal');
        if (result.accountRefused) break;
      } else {
        incrementRetryCount(db, item.id, result.error ?? 'Unknown error');
      }
    } catch (err) {
      incrementRetryCount(db, item.id, err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

const wellFormed = (s: string): string => (s as string & { toWellFormed(): string }).toWellFormed();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function readErrorReason(response: Response): Promise<string> {
  try {
    const text = (await response.text()).slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: unknown; message?: unknown };
      const r = typeof j.error === 'string' ? j.error : typeof j.message === 'string' ? j.message : '';
      if (r) return r;
    } catch { /* not JSON */ }
    return text.trim() || response.statusText;
  } catch {
    return response.statusText;
  }
}
