// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Session Replay: conversations their owner chose to upload.
 *
 * Off until `massu replay on` writes a grant into this project's local store. The store sits
 * inside the project folder, so the grant is signed with this machine's own key: a store, a
 * config file or anything else that arrives with a repository cannot switch Replay on. The
 * grant also names the server (and, for a key kept in the config file, the key), so a later
 * change to the repository cannot send conversations somewhere the person did not agree to.
 *
 * Each session has one `replay:<session>` row holding how far the server has confirmed it.
 * Turns are rebuilt from the store for every request and nothing is queued. Only a 200 that
 * counts every turn sent moves the row forward.
 */
import { realpathSync } from 'fs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import type Database from 'better-sqlite3';
import { DEFAULT_CLOUD_REQUEST_TIMEOUT_MS, postSync, readErrorReason } from './cloud-sync.ts';
import { getConfig, getProjectRoot, getResolvedApiKeySource } from './config.ts';
import { recordHookFailure } from './hooks/lib/hook-failure-signal.ts';
import { ensureRenderKey, readRenderKey } from './memory-authorship.ts';
import { getConversationTurns, getMemoryMeta, markUnsent, releaseMetaLease, setMemoryMeta, tryAcquireMetaLease, UNSENT_PREFIX } from './memory-db.ts';
import { redactSecrets } from './memory-llm.ts';

const GRANT_KEY = 'replay_grant';
const ROW_PREFIX = 'replay:';
const LEASE_PREFIX = 'replay_lease:';
const MAC_DOMAIN = 'massu.session-replay.v1';

/** Wire numbers reserved for one local turn: 0 the prompt, 1.. its tool calls, the last one the reply. */
export const TURN_STRIDE = 10_000;
const REPLY_SLOT = TURN_STRIDE - 1;
/** Said instead of the tool calls that do not fit. */
const MORE_TOOLS_SLOT = REPLY_SLOT - 1;

/** The server's limits are 500 turns and a 1 MiB body. */
const MAX_REQUEST_TURNS = 500;
const MAX_REQUEST_BYTES = 700_000;
const MIN_REQUEST_BYTES = 20_000;
/** One message. Fits a request even when every character needs a six-byte escape. */
export const MAX_CONTENT_CHARS = 100_000;
/** The server takes 20 requests a minute, and the session uploads need them more. */
const MAX_REQUESTS_PER_RUN = 5;
/** Not worth starting an upload with less than this left. */
const MIN_UPLOAD_MS = 3_000;

const HOUR_MS = 60 * 60 * 1000;
/**
 * How long a session waits after an answer that will not change by itself soon. Any other
 * failure (a timeout, an outage, a rate limit) is tried again, once, by the next run.
 */
const HOLD_MS: Record<number, number> = {
  400: 24 * HOUR_MS, 403: 24 * HOUR_MS, 413: 24 * HOUR_MS, 422: 24 * HOUR_MS,
  401: HOUR_MS, 404: HOUR_MS, 503: HOUR_MS,
  // 200 without counting every turn: a server that does not know this request yet.
  200: HOUR_MS,
};

/** Statuses that judge the data sent, as in cloud-history.ts. */
const DATA_REFUSED = [400, 413, 422];

/** Claude Code opens a compacted conversation with a summary of everything before it, which may predate the switch. */
const COMPACTION_SUMMARY = 'This session is being continued from a previous conversation';

export interface ReplayGrant {
  id: string;
  /** Epoch ms. A turn that began earlier is never uploaded. */
  since: number;
  endpoint: string;
  /** A short hash of the key in use when it was switched on. */
  key: string;
}

interface SessionRow {
  /** The grant these turns were made under; another grant's rows are not uploaded. */
  grant: string;
  /** First wire number the server has not confirmed. */
  next: number;
  /** Highest local turn ever put in a request. Kept after a deletion: the server refuses numbers it has expired. */
  high: number;
  /** The server may hold turns of this session. */
  uploaded?: boolean;
  holdUntil?: number;
  problem?: string;
  /** Request size to use after one timed out or was too large. */
  maxBytes?: number;
}

export interface WireTurn {
  turn_number: number;
  role: 'user' | 'assistant' | 'tool_use';
  content: string;
  tool_name?: string;
  tokens?: number;
  timestamp: string;
}

// ------------------------------------------------------------------ the switch

const keyId = (apiKey: string): string => createHash('sha256').update(apiKey).digest('hex').slice(0, 12);

function grantMac(g: ReplayGrant, machineKey: Buffer): string {
  const own = createHmac('sha256', machineKey).update(MAC_DOMAIN).digest();
  return createHmac('sha256', own).update(JSON.stringify([realpathSync(getProjectRoot()), g.id, g.since, g.endpoint, g.key])).digest('hex');
}

/** The grant this person made for this project on this machine, or null: Replay is off. */
export function readGrant(db: Database.Database): ReplayGrant | null {
  const raw = getMemoryMeta(db, GRANT_KEY);
  if (!raw) return null;
  try {
    const { mac, ...g } = JSON.parse(raw) as ReplayGrant & { mac: string };
    const machineKey = readRenderKey();
    if (!machineKey) return null;
    const want = Buffer.from(grantMac(g, machineKey));
    const got = Buffer.from(String(mac));
    return want.length === got.length && timingSafeEqual(want, got) ? g : null;
  } catch {
    return null;
  }
}

/** Why the grant does not cover where uploads would go now, or null when it does. */
function destinationProblem(g: ReplayGrant): string | null {
  const cloud = getConfig().cloud;
  if (!cloud?.enabled || !cloud.apiKey || !cloud.endpoint) return 'cloud sync is not set up for this project (run: massu login)';
  if (cloud.sync?.memory === false) return 'session uploads are turned off in this project (cloud.sync.memory)';
  if (cloud.endpoint !== g.endpoint) return `the cloud address changed to ${cloud.endpoint} after Replay was switched on`;
  if (getResolvedApiKeySource() === 'config' && keyId(cloud.apiKey) !== g.key) return 'the key in massu.config.yaml changed after Replay was switched on';
  return null;
}

export function switchOn(db: Database.Database): { grant: ReplayGrant; already: boolean } | { error: string } {
  const cloud = getConfig().cloud;
  const now = readGrant(db);
  if (now && destinationProblem(now) === null) {
    // Asked again: do not wait out an earlier refusal.
    db.prepare("UPDATE memory_meta SET value = json_remove(value, '$.holdUntil') WHERE key >= 'replay:' AND key < 'replay;' AND json_valid(value)").run();
    return { grant: now, already: true };
  }
  if (!cloud?.enabled || !cloud.apiKey || !cloud.endpoint) return { error: 'Replay needs a Massu cloud key. Run: massu login' };
  if (cloud.sync?.memory === false) return { error: 'Replay needs session uploads, which this project turns off (cloud.sync.memory).' };
  const machineKey = ensureRenderKey();
  if (!machineKey) return { error: 'Could not create this machine\'s key in ~/.massu, so the choice cannot be recorded safely.' };
  const grant: ReplayGrant = { id: randomUUID(), since: Date.now(), endpoint: cloud.endpoint, key: keyId(cloud.apiKey) };
  setMemoryMeta(db, GRANT_KEY, JSON.stringify({ ...grant, mac: grantMac(grant, machineKey) }));
  return { grant, already: false };
}

/** Also drops what was waiting: rows made under this grant match no later one. */
export function switchOff(db: Database.Database): boolean {
  return Number(db.prepare('DELETE FROM memory_meta WHERE key = ?').run(GRANT_KEY).changes) > 0;
}

// ------------------------------------------------------------------ progress

function readRow(db: Database.Database, sid: string): SessionRow | null {
  try {
    const row = JSON.parse(getMemoryMeta(db, ROW_PREFIX + sid) ?? 'null') as SessionRow | null;
    return row && Number.isInteger(row.next) && Number.isInteger(row.high) ? row : null;
  } catch {
    return null;
  }
}

const writeRow = (db: Database.Database, sid: string, row: SessionRow): void =>
  setMemoryMeta(db, ROW_PREFIX + sid, JSON.stringify(row));

function rows(db: Database.Database): Array<[string, SessionRow]> {
  // ';' is the character after ':'.
  const keys = db.prepare("SELECT key FROM memory_meta WHERE key >= 'replay:' AND key < 'replay;' LIMIT 100000").all() as Array<{ key: string }>;
  return keys.flatMap(({ key }) => {
    const sid = key.slice(ROW_PREFIX.length);
    const row = readRow(db, sid);
    return row ? [[sid, row] as [string, SessionRow]] : [];
  });
}

/**
 * The highest local turn number that must not be used again. Local turns are pruned after a
 * week, and numbering a resumed session from 1 again would overwrite its earlier turns.
 */
export function usedTurnFloor(db: Database.Database, sid: string): number {
  const row = readRow(db, sid);
  return row ? Math.max(row.high, Math.floor((row.next - 1) / TURN_STRIDE)) : 0;
}

/** Called as turns are stored: remember the first one that began while Replay was on. */
export function noteCapturedTurns(db: Database.Database, sid: string, grant: ReplayGrant, turns: Array<{ turn: number; startedAt?: string }>): void {
  const row = readRow(db, sid);
  if (row?.grant === grant.id) return;
  const first = turns.find((t) => Date.parse(t.startedAt ?? '') >= grant.since);
  if (first) writeRow(db, sid, { grant: grant.id, next: first.turn * TURN_STRIDE, high: row?.high ?? 0, uploaded: row?.uploaded });
}

// ------------------------------------------------------------------ what is sent

/** Secrets go first, then the size: a cut must not leave half a secret that no pattern matches. */
function clean(text: string): string {
  const safe = redactSecrets(text);
  return safe.length <= MAX_CONTENT_CHARS ? safe
    : `${safe.slice(0, MAX_CONTENT_CHARS)}\n[${safe.length - MAX_CONTENT_CHARS} more characters were not uploaded]`;
}

type StoredTurn = ReturnType<typeof getConversationTurns>[number];

/** One local turn as the server sees it. The same turn always gets the same numbers. */
export function toWireTurns(t: StoredTurn): WireTurn[] {
  const base = t.turn_number * TURN_STRIDE;
  const at = { timestamp: t.created_at };
  let tools: Array<{ name: string; input_summary: string; is_error?: boolean }> = [];
  try { tools = JSON.parse(t.tool_calls_json ?? '[]') as typeof tools; } catch { /* the turn still has its text */ }
  const out: WireTurn[] = [{
    turn_number: base, role: 'user', tokens: t.prompt_tokens ?? 0, ...at,
    content: t.user_prompt.startsWith(COMPACTION_SUMMARY) ? '[Summary of the earlier conversation: not uploaded]' : clean(t.user_prompt),
  }];
  const kept = tools.slice(0, MORE_TOOLS_SLOT - 1);
  kept.forEach((tool, i) => out.push({
    turn_number: base + 1 + i, role: 'tool_use', tool_name: tool.name, ...at,
    content: clean(tool.input_summary) + (tool.is_error ? ' [error]' : ''),
  }));
  if (tools.length > kept.length) {
    out.push({ turn_number: base + MORE_TOOLS_SLOT, role: 'tool_use', tool_name: 'more', content: `[${tools.length - kept.length} more tool calls were not uploaded]`, ...at });
  }
  if (t.assistant_response) {
    out.push({ turn_number: base + REPLY_SLOT, role: 'assistant', content: clean(t.assistant_response), tokens: t.response_tokens ?? 0, ...at });
  }
  return out;
}

/** The next request for a session, and the first wire number after it. Null: nothing waits. */
function nextRequest(db: Database.Database, sid: string, row: SessionRow): { turns: WireTurn[]; next: number; high: number } | null {
  const limit = row.maxBytes ?? MAX_REQUEST_BYTES;
  const turns: WireTurn[] = [];
  let bytes = 0;
  let next = row.next;
  let high = row.high;
  // At most this many local turns fit, since each has at least its prompt.
  const from = Math.floor(row.next / TURN_STRIDE);
  const stored = db.prepare(
    'SELECT DISTINCT turn_number AS n FROM conversation_turns WHERE session_id = ? AND turn_number >= ? ORDER BY turn_number LIMIT ?',
  ).all(sid, from, MAX_REQUEST_TURNS) as Array<{ n: number }>;
  for (const { n } of stored) {
    const [t] = getConversationTurns(db, sid, { turnFrom: n, turnTo: n });
    for (const w of toWireTurns(t)) {
      if (w.turn_number < row.next) continue;
      const size = Buffer.byteLength(JSON.stringify(w)) + 1;
      // A single turn over the limit still goes, alone; its content is already bounded.
      if (turns.length === MAX_REQUEST_TURNS || (turns.length > 0 && bytes + size > limit)) return { turns, next, high };
      turns.push(w);
      bytes += size;
      next = w.turn_number + 1;
      high = Math.max(high, n);
    }
    next = (n + 1) * TURN_STRIDE;
  }
  return turns.length > 0 ? { turns, next, high } : null;
}

// ------------------------------------------------------------------ sending

interface Answer { status: number; body?: { synced?: { transcripts?: unknown; transcript_deletes?: unknown } }; reason: string; timedOut?: boolean }

/** The server closed the connection without answering. It may, at any moment while one is idle. */
const CONNECTION_LOST = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

async function post(payload: unknown, timeoutMs: number): Promise<Answer> {
  const cloud = getConfig().cloud!;
  const deadlineAt = Date.now() + timeoutMs;
  for (let retried = false; ; retried = true) {
    try {
      const res = await postSync({ endpoint: cloud.endpoint!, apiKey: cloud.apiKey! }, payload, Math.min(deadlineAt - Date.now(), cloud.requestTimeoutMs ?? DEFAULT_CLOUD_REQUEST_TIMEOUT_MS));
      if (res.status !== 200) return { status: res.status, reason: `HTTP ${res.status}: ${await readErrorReason(res)}` };
      return { status: 200, body: await res.json() as Answer['body'], reason: 'the server did not confirm every turn' };
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const code = String(((err as Error)?.cause as { code?: unknown } | undefined)?.code ?? '');
      // Once more, on a new connection. Sending a turn or a deletion twice changes nothing (RFC 9110, 9.2.2).
      if (!retried && CONNECTION_LOST.has(code) && deadlineAt - Date.now() >= MIN_UPLOAD_MS) continue;
      return { status: 0, timedOut, reason: `${err instanceof Error ? err.message : String(err)}${code && ` (${code})`}` };
    }
  }
}

function freeLease(db: Database.Database, sid: string): void {
  releaseMetaLease(db, LEASE_PREFIX + sid);
  db.prepare("DELETE FROM memory_meta WHERE key = ? AND value = ''").run(LEASE_PREFIX + sid);
}

/** Sessions with unconfirmed turns of this grant, `first` first. Local turns live a week, so this stays small. */
function waiting(db: Database.Database, grant: ReplayGrant, first: string): string[] {
  const stored = db.prepare(
    'SELECT session_id AS sid, MAX(turn_number) AS last FROM conversation_turns GROUP BY session_id ORDER BY session_id = ? DESC, MAX(id) DESC LIMIT 100000',
  ).all(first) as Array<{ sid: string; last: number }>;
  return stored.filter(({ sid, last }) => {
    const row = readRow(db, sid);
    return row?.grant === grant.id && last >= Math.floor(row.next / TURN_STRIDE);
  }).map((s) => s.sid);
}

/**
 * Send what the server has not confirmed. Runs after the session upload, in its own requests,
 * and reports a failure only in the session's own row: it never touches the session upload's
 * marks, its queue or its recorded refusal.
 */
export async function uploadReplay(db: Database.Database, opts: { first: string; deadlineAt: number }): Promise<{ sent: number; stopped?: string }> {
  const out: { sent: number; stopped?: string } = { sent: 0 };
  const grant = readGrant(db);
  if (!grant) return out;
  const problem = destinationProblem(grant);
  if (problem) return { sent: 0, stopped: problem };

  let requests = 0;
  for (const sid of waiting(db, grant, opts.first)) {
    // The server refuses a conversation whose session it does not have.
    if (getMemoryMeta(db, UNSENT_PREFIX + sid) !== null) continue;
    if ((readRow(db, sid)?.holdUntil ?? 0) > Date.now()) continue;
    if (!tryAcquireMetaLease(db, LEASE_PREFIX + sid, Math.ceil(Math.max(0, opts.deadlineAt - Date.now()) / 1000) + 5)) continue;
    try {
      for (;;) {
        const tooLate = () => opts.deadlineAt - Date.now() < MIN_UPLOAD_MS;
        if (tooLate() || requests >= MAX_REQUESTS_PER_RUN) return { ...out, stopped: 'the rest is sent next time' };
        // Read again before every request, so `off` and `delete` take effect at once.
        const row = readRow(db, sid);
        if (readGrant(db)?.id !== grant.id || row?.grant !== grant.id) break;
        const req = nextRequest(db, sid, row);
        if (!req) break;
        const smaller = (): Partial<SessionRow> => {
          const limit = row.maxBytes ?? MAX_REQUEST_BYTES;
          return req.turns.length > 1 && limit > MIN_REQUEST_BYTES ? { maxBytes: Math.max(MIN_REQUEST_BYTES, Math.floor(limit / 2)) } : {};
        };
        // Building a request takes time too. What is left may no longer be enough to send it.
        if (tooLate()) {
          writeRow(db, sid, { ...row, ...smaller() });
          return { ...out, stopped: 'the rest is sent next time' };
        }
        // Recorded before sending: a request that times out may still have been stored.
        writeRow(db, sid, { ...row, high: req.high, uploaded: true });
        requests++;
        const answer = await post({ transcripts: [{ session_local_id: sid, turns: req.turns }] }, opts.deadlineAt - Date.now());
        if (answer.status === 200 && answer.body?.synced?.transcripts === req.turns.length) {
          writeRow(db, sid, { grant: grant.id, next: req.next, high: req.high, uploaded: true, maxBytes: row.maxBytes });
          out.sent += req.turns.length;
          continue;
        }
        const next: SessionRow = { ...row, high: req.high, uploaded: true, problem: answer.reason };
        const shrunk = answer.timedOut || answer.status === 413 ? smaller() : {};
        if (shrunk.maxBytes) {
          next.maxBytes = shrunk.maxBytes;
        } else if (HOLD_MS[answer.status]) {
          next.holdUntil = Date.now() + HOLD_MS[answer.status];
        }
        // The server does not have the session after all: let the session upload send it again.
        if (answer.status === 404) markUnsent(db, sid);
        writeRow(db, sid, next);
        // Only a refusal of the data itself is a defect here; a plan, a key or an outage is not.
        if (DATA_REFUSED.includes(answer.status)) recordHookFailure('cloud-replay', new Error(answer.reason), { sessionId: sid });
        return { ...out, stopped: answer.reason };
      }
    } finally {
      freeLease(db, sid);
    }
  }
  return out;
}

export interface ReplayStatus {
  grant: ReplayGrant | null;
  /** A grant is stored but was not made here (another machine, a moved folder, an edited store). */
  foreign: boolean;
  destinationProblem: string | null;
  uploadedSessions: number;
  waitingSessions: number;
  problems: string[];
}

export function replayStatus(db: Database.Database): ReplayStatus {
  const grant = readGrant(db);
  const all = rows(db);
  const queue = grant ? waiting(db, grant, '') : [];
  return {
    grant,
    foreign: !grant && !!getMemoryMeta(db, GRANT_KEY),
    destinationProblem: grant ? destinationProblem(grant) : null,
    uploadedSessions: all.filter(([, r]) => r.uploaded).length,
    waitingSessions: queue.length,
    problems: [...new Set(queue.flatMap((sid) => readRow(db, sid)?.problem ?? []))],
  };
}

const DELETE_BATCH = 100;

/**
 * Delete this project's uploaded conversations, and drop the turns still waiting. A session
 * being uploaded right now is waited for, or the upload would put back what was deleted.
 */
export async function deleteReplay(db: Database.Database, opts: { waitMs?: number } = {}): Promise<{ sessions: number; confirmed: number; busy: number; error?: string }> {
  const out: { sessions: number; confirmed: number; busy: number; error?: string } = { sessions: 0, confirmed: 0, busy: 0 };
  const giveUpAt = Date.now() + (opts.waitMs ?? 30_000);
  const held: string[] = [];
  try {
    for (const [sid] of rows(db)) {
      let got = tryAcquireMetaLease(db, LEASE_PREFIX + sid, 600);
      while (!got && Date.now() < giveUpAt) {
        await new Promise((r) => setTimeout(r, 250));
        got = tryAcquireMetaLease(db, LEASE_PREFIX + sid, 600);
      }
      if (got) held.push(sid); else out.busy++;
    }
    // Matches no grant, so nothing waits; the next turn captured starts it again.
    const forget = (sid: string) => writeRow(db, sid, { grant: '', next: 0, high: usedTurnFloor(db, sid) });
    const uploaded = held.filter((sid) => {
      if (readRow(db, sid)?.uploaded) return true;
      forget(sid);
      return false;
    });
    out.sessions = uploaded.length;
    const cloud = getConfig().cloud;
    if (uploaded.length > 0 && (!cloud?.apiKey || !cloud.endpoint)) {
      out.error = 'no Massu cloud key is configured (run: massu login)';
      return out;
    }
    for (let i = 0; i < uploaded.length; i += DELETE_BATCH) {
      const ids = uploaded.slice(i, i + DELETE_BATCH);
      const answer = await post({ transcript_deletes: ids }, DEFAULT_CLOUD_REQUEST_TIMEOUT_MS);
      const n = answer.body?.synced?.transcript_deletes;
      if (answer.status !== 200 || typeof n !== 'number') {
        out.error = answer.status === 200 ? 'the server did not confirm the deletion' : answer.reason;
        return out;
      }
      out.confirmed += n;
      ids.forEach(forget);
    }
    return out;
  } finally {
    for (const sid of held) freeLease(db, sid);
  }
}
