#!/usr/bin/env node
// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

// ============================================================
// P3-003: Stop (Session End) Hook
// Generates session summary and archives CURRENT.md.
// Dependencies: P1-002, P5-001, P5-002
// ============================================================

import { uploadHistory } from '../cloud-history.ts';
import { noteCapturedTurns, readGrant, uploadReplay, usedTurnFloor } from '../cloud-replay.ts';
import { redactSecrets } from '../memory-llm.ts';
import { getMemoryDb, markUnsent, endSession, addSummary, createSession, addConversationTurn, addToolCallDetail, getLastProcessedLine, setLastProcessedLine, getRecurrenceCountForPromptHash, embedMissingObservations, getMemoryMeta, setMemoryMeta, tryAcquireMetaLease, releaseMetaLease } from '../memory-db.ts';
// Layer 2: learned rules are delivered under a lease/ack contract — a promoted
// rule is deleted ONLY when the server confirms it. See rule-delivery.ts.
import { leaseLearning, ackLearning, nackLearning, type LearningLease } from '../rule-delivery.ts';
import { generateCurrentMd } from '../session-state-generator.ts';
import { archiveAndRegenerate } from '../session-archiver.ts';
import { parseTranscriptFrom, estimateTokens } from '../transcript-parser.ts';
import { syncToCloud, drainSyncQueue } from '../cloud-sync.ts';
import { pullTeamPromotions } from '../team-rule-sync.ts';
import { importSharedMemories } from '../shared-memory-sync.ts';
import { exportSharedMemories } from '../shared-memory-export.ts';
import { LocalFsTransport } from '../shared-memory-transport.ts';
import { getConfig } from '../config.ts';
import { calculateQualityScore, storeQualityScore, backfillQualityScores } from '../analytics.ts';
import { updateSessionCost, repriceStoredSessions, sessionLeaseKey } from '../cost-reprice.ts';
import { analyzeSessionPrompts } from '../prompt-analyzer.ts';
import { runSessionSupersedeSweep } from '../memory-supersede.ts';
import { runConsolidation } from '../memory-consolidate.ts';
import { resolveConsolidationConfig } from '../consolidation-config.ts';
import type { SyncPayload } from '../cloud-sync.ts';
import type { SessionSummary } from '../memory-db.ts';
import type { TranscriptEntry, TranscriptContentBlock } from '../transcript-parser.ts';
import { recordHookFailure } from './lib/hook-failure-signal.ts';
import { runMemoryRetention, describeRetention, releaseFreePages, describeFreePages } from '../memory-retention.ts';
import { isDirectInvocation } from './lib/is-direct-invocation.ts';

interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
}

// ============================================================
// Time budget, watchdog and coalescing
// (plan-2026-07-23-hook-latency-silent-loss-fixes, P3; operator decision 2026-11-09)
//
// This hook runs on Stop, i.e. at the end of EVERY assistant turn. It used to block the
// turn: measured 11-15 s per turn (max 21 s) on a 15 MB transcript, for every user `massu
// init` installs. It now runs as an `async` hook, so nobody waits for it — which moves
// three responsibilities INTO this file, because Claude Code enforces no timeout on an
// async hook and starts a new one at the end of every turn whether the last has finished:
//   1. a DEADLINE shared by every phase, so a run is bounded and defers what it cannot do;
//   2. a WATCHDOG, so a run that hangs anyway cannot live forever;
//   3. COALESCING per session, so two runs never process one session's transcript at
//      once (they would both read the same cursors and double-count turns and cost).
// ============================================================

export const SESSION_END_BUDGET_ENV = 'MASSU_SESSION_END_BUDGET_MS';
export const DEFAULT_SESSION_END_BUDGET_MS = 20_000;
/** Past the budget, how long a run may overrun before the watchdog ends the process. */
export const SESSION_END_WATCHDOG_GRACE_MS = 15_000;
/** Most back-to-back runs one process will do when later turns keep asking for one. */
export const MAX_COALESCED_RUNS = 3;
/** Below this much budget a phase is skipped (and says so) rather than started. */
const MIN_PHASE_BUDGET_MS = 500;

/** Same validated-integer rule as `resolveBusyTimeoutMs`: a malformed knob falls back. */
export function resolveSessionEndBudgetMs(): number {
  const raw = process.env[SESSION_END_BUDGET_ENV];
  if (raw === undefined || raw === '') return DEFAULT_SESSION_END_BUDGET_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SESSION_END_BUDGET_MS;
}

const leaseKey = sessionLeaseKey;
const rerunKey = (sessionId: string) => `session_end_rerun:${sessionId}`;

export type CoalescedOutcome = 'ran' | 'handed-off';

/**
 * Run `work` for this session unless another process is already running it, in which
 * case ask that process to run once more when it finishes and return 'handed-off'.
 *
 * Ordering is what makes this lossless: a waiter SETS the rerun flag before its second
 * try at the lease, and a holder RELEASES before it reads the flag. Whatever the
 * interleaving, either the waiter gets the lease or the holder sees the flag.
 */
export async function runCoalesced(
  db: ReturnType<typeof getMemoryDb>,
  sessionId: string,
  budgetMs: number,
  work: (deadlineAt: number) => Promise<void>,
): Promise<CoalescedOutcome> {
  const ttlSec = Math.ceil((budgetMs + SESSION_END_WATCHDOG_GRACE_MS) / 1000) + 1;
  let runs = 0;
  while (runs < MAX_COALESCED_RUNS) {
    if (!tryAcquireMetaLease(db, leaseKey(sessionId), ttlSec)) {
      setMemoryMeta(db, rerunKey(sessionId), '1');
      if (!tryAcquireMetaLease(db, leaseKey(sessionId), ttlSec)) {
        return runs === 0 ? 'handed-off' : 'ran';
      }
    }
    runs++;
    try {
      setMemoryMeta(db, rerunKey(sessionId), '');
      await work(Date.now() + budgetMs);
    } finally {
      releaseMetaLease(db, leaseKey(sessionId));
    }
    if (getMemoryMeta(db, rerunKey(sessionId)) !== '1') return 'ran';
  }
  // Cap reached with a rerun still requested: the flag stays set and the next Stop of
  // this session runs it. Nothing is lost; the transcript cursors make every run resume.
  return 'ran';
}

function phaseBudget(deadlineAt: number, phase: string, cap: number): number | null {
  const left = deadlineAt - Date.now();
  if (left < MIN_PHASE_BUDGET_MS) {
    process.stderr.write(`[massu] session-end: skipped ${phase} — ${Math.max(0, left)}ms of budget left\n`);
    return null;
  }
  return Math.min(cap, left);
}

async function main(): Promise<void> {
  try {
    const input = await readStdin();
    const hookInput = JSON.parse(input) as HookInput;
    const budgetMs = resolveSessionEndBudgetMs();

    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const db = getMemoryDb();
    try {
      await runCoalesced(db, hookInput.session_id, budgetMs, async (deadlineAt) => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          recordHookFailure(
            'session-end:watchdog',
            new Error(`a run exceeded its ${budgetMs}ms budget by ${SESSION_END_WATCHDOG_GRACE_MS}ms`),
          );
          process.exit(0);
        }, budgetMs + SESSION_END_WATCHDOG_GRACE_MS);
        watchdog.unref();
        await runSessionEnd(db, hookInput, deadlineAt);
      });
    } finally {
      clearTimeout(watchdog);
      db.close();
    }
  } catch (err) {
    // G-2: a hook may fail; it may not fail SILENTLY. Exit stays 0 (a Massu
    // bug must never block the user's session) but the failure now leaves a
    // durable trace: .massu/hook-failures.jsonl + stderr + hook_health.
    recordHookFailure('session-end', err);
  }
  process.exit(0);
}

async function runSessionEnd(
  db: ReturnType<typeof getMemoryDb>,
  hookInput: HookInput,
  deadlineAt: number,
): Promise<void> {
    const { session_id, cwd } = hookInput;
    {
      // Ensure session exists
      createSession(db, session_id);

      // Marked now, so a run killed halfway is still sent later, and again below once the
      // numbers are final. Only a confirmed upload clears a mark (cloud-history.ts).
      const cloudCfg = getConfig().cloud;
      const willTransmit =
        !!cloudCfg?.enabled && !!cloudCfg?.apiKey && !!cloudCfg?.endpoint &&
        cloudCfg?.sync?.memory !== false;
      if (willTransmit) markUnsent(db, session_id);

      // 1. Get all observations for this session. LIMIT 10000 caps per-session
      // observation count (P-DG-001) — a long session has thousands; 10000 is
      // multiple orders beyond realistic.
      const observations = db.prepare(
        'SELECT * FROM observations WHERE session_id = ? ORDER BY created_at_epoch ASC LIMIT 10000'
      ).all(session_id) as Array<Record<string, unknown>>;

      // 2. Get user prompts. LIMIT 10000 caps per-session prompts (P-DG-001).
      const prompts = db.prepare(
        'SELECT prompt_text FROM user_prompts WHERE session_id = ? ORDER BY prompt_number ASC LIMIT 10000'
      ).all(session_id) as Array<{ prompt_text: string }>;

      // 3. Generate structured summary from observations
      const summary = buildSummaryFromObservations(observations, prompts);

      // 4. Insert summary
      addSummary(db, session_id, summary);

      // 4.5. Capture conversation turns and tool call details from transcript (P2-002)
      try {
        await captureConversationData(db, session_id, hookInput.transcript_path);
      } catch (_captureErr) {
        // Best-effort: never block session end
      }

      // 4.6. Calculate and store quality score
      try {
        const { score, breakdown } = calculateQualityScore(db, session_id);
        if (score !== 50) {
          storeQualityScore(db, session_id, score, breakdown);
        }
        backfillQualityScores(db);
      } catch (_qualityErr) {
        // Best-effort: never block session end
      }

      // 4.7. Session cost, priced response by response (cost-reprice.ts is the one writer).
      // Incremental from its own cursor; it used to re-parse the whole transcript every
      // turn, drop every usage figure, and fail its INSERT on every turn after the first.
      try {
        await updateSessionCost(db, session_id, hookInput.transcript_path);
      } catch (costErr) {
        recordHookFailure('session-end:cost', costErr);
      }

      // 4.8. Analyze prompt effectiveness
      try {
        analyzeSessionPrompts(db, session_id);
      } catch (_promptErr) {
        // Best-effort: never block session end
      }

      // NOTE (plan-memory-ingestion-decision-noise-fix D-E, REVERTED): a session-end
      // extractDecisions capture was tried here and REFUTED by evidence — regex-extracting
      // "decisions" from free-text assistant reasoning is too noisy for durable memory
      // files: in massu-dev sessions the assistant DISCUSSES decisions constantly, so every
      // paragraph containing "decision"/"chose"/"approach:" was captured as an importance-5
      // "decision" titled with a raw sentence fragment (40 junk rows in one session). Same
      // noise class as D-A, just sourced from assistant text. Genuine decisions are captured
      // ONLY via the explicit `massu_adr_create` tool. See CR-52 arch finding + the incident.

      // 4.9. Embed-on-capture sweep (P2-002, plan-living-memory-slice-2a).
      // Embed this session's new observations so semantic recall works next
      // turn. Budgeted (~3s) + fail-open: NEVER delays or breaks session end —
      // a slow/absent embedder just embeds fewer rows (recall stays FTS-only).
      try {
        const budget = phaseBudget(deadlineAt, 'embed sweep', 3000);
        if (budget !== null) await embedMissingObservations(db, { budgetMs: budget });
      } catch (_embedErr) {
        // Best-effort: never block session end.
      }

      // 4.10. Supersede-don't-delete contradiction sweep (P2-003,
      // plan-living-memory-slice-2-temporal-model). Runs AFTER the embed sweep
      // so this session's gated observations + auto-captured decisions have
      // vectors to compare. When a new record contradicts a semantically-related
      // live prior, the prior is marked superseded (valid_to/expired_at set) —
      // NEVER deleted. Budgeted + fail-open: a slow/absent embedder or disabled
      // config just supersedes nothing (prior behavior). Kept here (not in the
      // hot post-tool-use hook) because it embeds text.
      try {
        const budget = phaseBudget(deadlineAt, 'supersede sweep', 4000);
        if (budget !== null) await runSessionSupersedeSweep(db, session_id, { budgetMs: budget });
      } catch (_supersedeErr) {
        // Best-effort: never block session end.
      }

      // 4.11. Bounded consolidation sweep (plan-living-memory-slice-3).
      //
      // THIS is how consolidation reaches someone who just downloaded Massu:
      // no scheduler, no cron, no Guardian, no OS dependency — each session
      // does a small, budgeted slice of the maintenance work (dedupe,
      // summarize dying sessions, promote repeated corrections, expire dead
      // weight, reweight by what actually got used). The engine is resumable
      // and idempotent, so "a slice per session" converges to the same result
      // as one big nightly pass.
      //
      // A scheduled deep pass (`massu consolidate`) is an OPTIONAL extra for
      // people who want one; the lease inside runConsolidation guarantees the
      // two can never run at once and corrupt each other's cursors.
      //
      // Budgeted + fail-open: session end is never delayed or broken by it.
      try {
        const consolidationCfg = resolveConsolidationConfig();
        if (consolidationCfg.enabled && consolidationCfg.sessionSweepEnabled) {
          const budget = phaseBudget(deadlineAt, 'consolidation', consolidationCfg.budgetMs);
          if (budget !== null) {
            await runConsolidation(db, {
              config: consolidationCfg,
              budgetMs: budget,
              projectRoot: cwd,
            });
          }
        }
      } catch (_consolidateErr) {
        // Best-effort: never block session end.
      }

      // 4.12. Reprice stored session costs that predate the current price list — a
      // budgeted slice per run, like consolidation, so an upgrade repairs old rows (every
      // row written before per-response pricing held 0 tokens) with no command to run.
      try {
        const budget = phaseBudget(deadlineAt, 'cost reprice', 3000);
        if (budget !== null) await repriceStoredSessions(db, { deadlineAt: Date.now() + budget });
      } catch (repriceErr) {
        recordHookFailure('session-end:cost-reprice', repriceErr);
      }

      // 4.13. Retention, the same pass the MCP server runs at startup (plan 2026-07-23 P8-004): before this it ran
      // only when the server restarted. Measured 2026-11-21: ~7 ms in steady state; deleting EVERY row of the
      // pruned tables on the largest store seen (250k tool-call details) took ~1.1 s. Not deadline-aware, so it
      // only starts with the minimum phase budget left.
      try {
        if (phaseBudget(deadlineAt, 'retention', MIN_PHASE_BUDGET_MS) !== null) {
          process.stderr.write(describeRetention(runMemoryRetention(db), 'at session end'));
        }
      } catch (retentionErr) {
        recordHookFailure('session-end:retention', retentionErr);
      }

      // 4.14. Hand freed pages back to the filesystem (P8-002), after 4.13 so this run's deletions are included.
      // Only in auto_vacuum=INCREMENTAL; otherwise it reports the skip. Batch size measured, see
      // INCREMENTAL_VACUUM_BATCH_PAGES.
      try {
        const budget = phaseBudget(deadlineAt, 'release free pages', 3000);
        if (budget !== null) {
          process.stderr.write(describeFreePages(releaseFreePages(db, { deadlineAt: Date.now() + budget })));
        }
      } catch (vacuumErr) {
        recordHookFailure('session-end:release-free-pages', vacuumErr);
      }

      // 5. Mark session as completed
      endSession(db, session_id, 'completed');

      // 6. Auto-generate CURRENT.md and archive old one
      archiveAndRegenerate(db, session_id);

      // 7. Cloud sync (if enabled)
      // Order: drain pending queue first, then sync current session
      // Held outside the try so the catch can release it — a lease stranded by an
      // exception would otherwise sit until its TTL expires.
      let openLease: LearningLease | null = null;
      try {
        if (willTransmit) markUnsent(db, session_id);

        // 7a. Drain the queue older versions filled, inside the run's deadline. Items it has no time
        // for stay queued with their retry count untouched (skip is not failure).
        const drained = await drainSyncQueue(db, deadlineAt);
        if (drained.deferred > 0) {
          process.stderr.write(`[massu] session-end: deferred ${drained.deferred} queued sync item(s) to the next run\n`);
        }

        // 7b. Send the learned rules, then the sessions (7b-2).
        //
        // LEARNED RULES ARE LEASED, NOT DRAINED (Layer 2). The old code DELETED
        // the team-promotion / revocation / funnel rows the instant it read them
        // into the payload; a failed upload then lost them forever (17 of 18 real
        // rules died this way — see rule-delivery.ts). Now they are leased, and a
        // row is deleted ONLY when the server confirms receipt (ack). Any failure
        // keeps every row and counts an attempt (nack), and a rule that keeps
        // failing raises a LOUD stall alarm rather than a silent zero.
        // Only LEASE when the rules will actually be put on the wire. A seat with
        // cloud sync off (every Free/Pro local-only seat) must not lease at all —
        // there is nothing to deliver them to, and an unleased row is untouchable.
        const lease = willTransmit ? leaseLearning(db) : null;
        openLease = lease;
        const rules = buildRulesPayload(db, lease);
        if (lease && Object.keys(rules).length > 0) {
          const result = await syncToCloud(db, rules, { deadlineAt, enqueueOnFailure: false });
          // ACK ONLY ON A REAL RECEIPT (`transmitted`), never on `success` alone.
          // `syncToCloud` returns success:true when cloud sync is DISABLED — nothing
          // was sent. Acking on that would delete every learned rule on a local-only
          // seat: the exact silent-loss bug this whole module exists to abolish,
          // reintroduced inside its own fix. Caught by an adversarial re-read, then
          // pinned by a test (rule-delivery-never-loses-a-rule: "cloud disabled").
          if (result.transmitted === true) {
            ackLearning(db, lease);
          } else {
            nackLearning(db, lease, result.error ?? 'not transmitted (sync disabled or unreachable)');
          }
        }
        openLease = null;

        // 7b-2. This session and any earlier one the cloud has not confirmed.
        if (willTransmit) await uploadHistory(db, { which: 'unsent', first: session_id, deadlineAt });

        // 7c. Team-shared promotion PULL (PB-006). Best-effort, bounded by the
        // same request budget — materializes the org's promotions as reviewable
        // candidates (NEVER applies). Free/Pro seats no-op at the tier gate.
        // Deliberately at session-END, not session-start/user-prompt (those hooks
        // are latency-critical).
        try {
          if (phaseBudget(deadlineAt, 'team promotion pull', Infinity) !== null) {
            await pullTeamPromotions(db);
          }
        } catch (_pullErr) {
          // Non-blocking: pull failure never blocks session end
        }

        // 7d. Cross-repo shared-memory EXPORT + IMPORT (Slice 5, B-02/B-08). Crypto +
        // file I/O, so it runs HERE at session-END (never the recall hot path). Both
        // are self-gating on the two independent opt-ins (export→memory.share.enabled,
        // import→a non-empty subscribe list); a dormant install does nothing. session-
        // end is the composition root that wires the concrete transport into the
        // transport-agnostic halves. Export publishes THIS repo's human-marked shareable
        // decisions (fail-closed); import verifies others' → PENDING only (a human still
        // accepts each). One shared transport instance.
        try {
          if (phaseBudget(deadlineAt, 'shared-memory exchange', Infinity) !== null) {
            const shareTransport = new LocalFsTransport();
            await exportSharedMemories(db, shareTransport);
            await importSharedMemories(db, shareTransport);
          }
        } catch (_shareErr) {
          // Non-blocking: a cross-repo share failure never blocks session end
        }
      } catch (syncErr) {
        // Non-blocking: a sync failure never blocks session end — but it may not
        // pass SILENTLY either. If a lease was open when this threw, release it so
        // the rules retry on the next session instead of waiting out the lease TTL.
        // Nothing is deleted on this path.
        const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
        if (openLease) nackLearning(db, openLease, msg);
        recordHookFailure('session-end:cloud-sync', syncErr);
      }

      // 8. Session Replay, only where `massu replay on` was run. Last and on its own, so it
      // can neither delay nor change anything above.
      try {
        const replay = await uploadReplay(db, { first: session_id, deadlineAt });
        if (replay.stopped) process.stderr.write(`[massu] session-end: replay upload stopped: ${replay.stopped}\n`);
      } catch (replayErr) {
        recordHookFailure('session-end:replay', replayErr);
      }
    }
}

/**
 * The learned rules to send. Sessions go through uploadHistory.
 *
 * Layer 2: the learned rules come from a LEASE (`rule-delivery.ts`), never from a
 * destructive drain. The caller acks the lease when the server confirms receipt
 * and nacks it otherwise; either way nothing is deleted here.
 *
 * The old `willTransmit` guard existed to stop the DELETE firing when the rows
 * would be filtered off the wire. Under lease/ack a delete cannot happen without
 * a server confirmation, so the guard is no longer load-bearing for safety — but
 * it is kept as a TRANSMIT filter: when cloud sync is off, the rules stay queued
 * (unleased rows are simply omitted from the payload) rather than being shipped
 * into a request that would drop them.
 */
function buildRulesPayload(
  db: import('better-sqlite3').Database,
  lease: LearningLease | null
): SyncPayload {
  // A null lease means "we are not transmitting this session" — the learned rules
  // stay queued and untouched. The payload simply carries no rule sections.
  const promotions = lease?.promotions ?? [];
  const revocations = lease?.revocations ?? [];
  const funnelEvents = lease?.events ?? [];
  return {
    ...(promotions.length > 0
      ? {
          rule_promotions: promotions.map((p) => {
            // P1-002a (CR-39 effectiveness): attach the canonical CR-53
            // recurrence_count (audit_log rule_promoted metadata) keyed by
            // prompt_hash. null when no recurrence row exists (column nullable);
            // this is what powers the "which rules actually work" view server-side.
            const recurrence = getRecurrenceCountForPromptHash(db, p.prompt_hash);
            return {
              prompt_hash: p.prompt_hash,
              destination: p.destination,
              draft_text: p.draft_text,
              score: p.score,
              signals: p.signals,
              content_hash: p.content_hash,
              ...(recurrence !== null ? { recurrence_count: recurrence } : {}),
              // PA3-004: hardened-destination publish carries the flag + attestation.
              ...(p.hardened ? { hardened: true } : {}),
              ...(p.review_attestation !== undefined
                ? { review_attestation: p.review_attestation }
                : {}),
            };
          }),
        }
      : {}),
    ...(revocations.length > 0
      ? { rule_revocations: revocations.map((prompt_hash) => ({ prompt_hash })) }
      : {}),
    ...(funnelEvents.length > 0
      ? {
          rule_promotion_events: funnelEvents.map((e) => ({
            prompt_hash: e.prompt_hash,
            event_type: e.event_type,
            created_at: e.created_at,
            ...(e.metadata && Object.keys(e.metadata).length > 0
              ? { metadata: e.metadata }
              : {}),
          })),
        }
      : {}),
  };
}

function buildSummaryFromObservations(
  observations: Array<Record<string, unknown>>,
  prompts: Array<{ prompt_text: string }>
): SessionSummary {
  // request = first user prompt
  const request = prompts[0]?.prompt_text?.slice(0, 500) ?? undefined;

  // investigated = discovery observations
  const discoveries = observations
    .filter(o => o.type === 'discovery')
    .map(o => (o.title as string))
    .join('; ');

  // decisions = decision observations
  const decisions = observations
    .filter(o => o.type === 'decision')
    .map(o => `- ${o.title}`)
    .join('\n');

  // completed = feature/bugfix/refactor observations
  const completed = observations
    .filter(o => ['feature', 'bugfix', 'refactor'].includes(o.type as string))
    .map(o => `- ${o.title}`)
    .join('\n');

  // failed_attempts = failed_attempt observations
  const failedAttempts = observations
    .filter(o => o.type === 'failed_attempt')
    .map(o => `- ${o.title}`)
    .join('\n');

  // next_steps = observations from last 10% if no completion markers
  const lastTenPercent = observations.slice(Math.floor(observations.length * 0.9));
  const hasCompletion = completed.length > 0;
  const nextSteps = hasCompletion ? undefined : lastTenPercent
    .map(o => `- [${o.type}] ${o.title}`)
    .join('\n');

  // files created/modified
  const filesCreated: string[] = [];
  const filesModified: string[] = [];
  for (const o of observations) {
    if (o.type !== 'file_change') continue;
    const files = safeParseJson(o.files_involved as string, []) as string[];
    const title = o.title as string;
    if (title.startsWith('Created') || title.startsWith('Created/wrote')) {
      filesCreated.push(...files);
    } else if (title.startsWith('Edited')) {
      filesModified.push(...files);
    }
  }

  // verification results
  const verificationResults: Record<string, string> = {};
  for (const o of observations) {
    if (o.type !== 'vr_check') continue;
    const vrType = o.vr_type as string;
    const passed = (o.title as string).includes('PASS');
    if (vrType) verificationResults[vrType] = passed ? 'PASS' : 'FAIL';
  }

  // plan progress
  const planProgress: Record<string, string> = {};
  for (const o of observations) {
    if (!o.plan_item) continue;
    planProgress[o.plan_item as string] = 'in_progress';
  }

  return {
    request,
    investigated: discoveries || undefined,
    decisions: decisions || undefined,
    completed: completed || undefined,
    failedAttempts: failedAttempts || undefined,
    nextSteps,
    filesCreated: [...new Set(filesCreated)],
    filesModified: [...new Set(filesModified)],
    verificationResults,
    planProgress,
  };
}

function safeParseJson(json: string, fallback: unknown): unknown {
  try {
    return JSON.parse(json);
  } catch (_e) {
    return fallback;
  }
}

/**
 * Capture conversation turns and tool call details from the JSONL transcript.
 * Uses incremental parsing to only process new lines since last invocation.
 * P2-002 + P2-003: Stop hook conversation capture with state tracking.
 */
async function captureConversationData(
  db: import('better-sqlite3').Database,
  sessionId: string,
  transcriptPath: string
): Promise<void> {
  if (!transcriptPath) return;

  // P2-003: Incremental parsing - only process new lines
  const lastLine = getLastProcessedLine(db, sessionId);
  const { entries, totalLines } = await parseTranscriptFrom(transcriptPath, lastLine);

  if (entries.length === 0) {
    setLastProcessedLine(db, sessionId, totalLines);
    return;
  }

  // Group entries into turns (user prompt -> assistant response(s) with tool calls)
  const turns = groupEntriesIntoTurns(entries);

  // With Session Replay on, secrets come out before any text is cut to size here: half a
  // secret matches no pattern, and the upload reads these stored texts.
  const grant = readGrant(db);
  const clean = grant ? redactSecrets : (s: string) => s;

  // Use a transaction for batch insert (P4-002: performance safeguard)
  const insertTurns = db.transaction(() => {
    // Determine starting turn number (continue from existing turns)
    const existingMax = db.prepare(
      'SELECT MAX(turn_number) as max_turn FROM conversation_turns WHERE session_id = ?'
    ).get(sessionId) as { max_turn: number | null };
    let turnNumber = Math.max(existingMax.max_turn ?? 0, usedTurnFloor(db, sessionId)) + 1;
    if (grant) noteCapturedTurns(db, sessionId, grant, turns.map((t, i) => ({ turn: turnNumber + i, startedAt: t.startedAt })));

    for (const turn of turns) {
      const toolCallSummaries = turn.toolCalls.map(tc => ({
        name: tc.toolName,
        input_summary: clean(summarizeToolInput(tc.toolName, tc.input, clean)).slice(0, 200),
        is_error: tc.isError ?? false,
      }));

      // P4-001: assistant_response capped at 10000 chars
      const assistantText = turn.assistantText === null ? null : clean(turn.assistantText).slice(0, 10000);

      addConversationTurn(
        db, sessionId, turnNumber,
        turn.userPrompt,
        assistantText,
        toolCallSummaries.length > 0 ? JSON.stringify(toolCallSummaries) : null,
        turn.toolCalls.length,
        estimateTokens(turn.userPrompt),
        assistantText ? estimateTokens(assistantText) : 0
      );

      // Insert tool call details for this turn (all tools, no filtering)
      for (const tc of turn.toolCalls) {
        const inputStr = JSON.stringify(tc.input);
        const outputStr = tc.result ?? '';
        const files = extractFilesFromToolCall(tc.toolName, tc.input);

        addToolCallDetail(
          db, sessionId, turnNumber,
          tc.toolName,
          clean(summarizeToolInput(tc.toolName, tc.input, clean)),
          inputStr.length,
          outputStr.length,
          !(tc.isError ?? false),
          files.length > 0 ? files : undefined
        );
      }

      turnNumber++;
    }
  });

  insertTurns();

  // Update last processed line
  setLastProcessedLine(db, sessionId, totalLines);
}

interface ConversationTurn {
  startedAt?: string;
  userPrompt: string;
  assistantText: string | null;
  toolCalls: Array<{
    toolName: string;
    toolUseId: string;
    input: Record<string, unknown>;
    result?: string;
    isError?: boolean;
  }>;
}

/**
 * Group transcript entries into conversation turns.
 * A turn starts with a user message and includes all subsequent assistant messages
 * and tool calls until the next user message.
 */
function groupEntriesIntoTurns(entries: TranscriptEntry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let currentTurn: ConversationTurn | null = null;
  const toolUseMap = new Map<string, { toolName: string; toolUseId: string; input: Record<string, unknown>; result?: string; isError?: boolean }>();

  for (const entry of entries) {
    if (entry.type === 'user' && entry.message && !entry.isMeta) {
      // A tool result also arrives as a user entry, with no text: it belongs to the turn it
      // is in. Pushing the turn there stored it once more for every tool result.
      const text = getTextFromBlocks(entry.message.content);
      if (text.trim()) {
        if (currentTurn) turns.push(currentTurn);
        currentTurn = {
          startedAt: entry.timestamp,
          userPrompt: text.trim(),
          assistantText: null,
          toolCalls: [],
        };
      }
    } else if (entry.type === 'assistant' && entry.message && currentTurn) {
      // Add assistant text
      const text = getTextFromBlocks(entry.message.content);
      if (text.trim()) {
        currentTurn.assistantText = currentTurn.assistantText
          ? currentTurn.assistantText + '\n' + text.trim()
          : text.trim();
      }

      // Extract tool calls from this assistant message
      for (const block of entry.message.content) {
        if (block.type === 'tool_use') {
          const tc = {
            toolName: (block as { name: string }).name,
            toolUseId: (block as { id: string }).id,
            input: (block as { input: Record<string, unknown> }).input ?? {},
          };
          currentTurn.toolCalls.push(tc);
          toolUseMap.set(tc.toolUseId, tc);
        } else if (block.type === 'tool_result') {
          const toolUseId = (block as { tool_use_id: string }).tool_use_id;
          const existing = toolUseMap.get(toolUseId);
          if (existing) {
            existing.result = getToolResultFromBlock(block);
            existing.isError = (block as { is_error?: boolean }).is_error ?? false;
          }
        }
      }
    }
  }

  // Push the last turn
  if (currentTurn) {
    turns.push(currentTurn);
  }

  return turns;
}

function getTextFromBlocks(content: TranscriptContentBlock[]): string {
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n');
}

function getToolResultFromBlock(block: TranscriptContentBlock): string {
  const content = (block as { content: string | TranscriptContentBlock[] }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: 'text'; text: string } => typeof b === 'object' && b !== null && b.type === 'text')
      .map(b => b.text)
      .join('\n');
  }
  return '';
}

/**
 * Create a concise summary of tool input for the tool_input_summary column.
 */
function summarizeToolInput(toolName: string, input: Record<string, unknown>, clean: (s: string) => string): string {
  switch (toolName) {
    case 'Read':
      return `Read ${input.file_path ?? ''}`;
    case 'Write':
      return `Write ${input.file_path ?? ''}`;
    case 'Edit':
      return `Edit ${input.file_path ?? ''}`;
    case 'Bash':
      return `$ ${clean(String(input.command ?? '')).slice(0, 200)}`;
    case 'Grep':
      return `Grep "${input.pattern ?? ''}" in ${input.path ?? '.'}`;
    case 'Glob':
      return `Glob "${input.pattern ?? ''}" in ${input.path ?? '.'}`;
    case 'Task':
      return `Task: ${clean(String(input.description ?? '')).slice(0, 100)}`;
    case 'WebFetch':
      return `Fetch ${input.url ?? ''}`;
    case 'WebSearch':
      return `Search "${input.query ?? ''}"`;
    default:
      return `${toolName}: ${clean(JSON.stringify(input, (_k, v) => (typeof v === 'string' ? clean(v) : v))).slice(0, 200)}`;
  }
}

/**
 * Extract file paths from a tool call input.
 */
function extractFilesFromToolCall(toolName: string, input: Record<string, unknown>): string[] {
  const filePath = input.file_path as string | undefined;
  if (filePath) return [filePath];

  const path = input.path as string | undefined;
  if (path && !path.startsWith('.') && toolName !== 'Grep') return [path];

  return [];
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk: string) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 5000);
  });
}

// Run main() only when this file IS the process entry point. Written bare,
// `main()` at module scope means IMPORTING this module RUNS the hook: it reads
// stdin, does its work, and exits the host process.
if (isDirectInvocation(import.meta.url)) {
  main();
}
