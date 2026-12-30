// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Session Replay's client (plan-2026-12-24-session-replay, phase D), against a local server
 * that enforces the wire contract. The end-to-end half runs the BUILT command and hook.
 *   R1  nothing leaves without the person's own switch, on this machine, for this project
 *   R6  known secret shapes are removed before upload, and no cut leaves half of one
 *   R8  off stops at once; delete removes what was uploaded
 *   R10 a failed Replay upload changes nothing about the session upload or the hook
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import type Database from 'better-sqlite3';
import { deleteReplay, noteCapturedTurns, readGrant, replayStatus, switchOff, switchOn, toWireTurns, TURN_STRIDE, uploadReplay, usedTurnFloor, type WireTurn } from '../cloud-replay.ts';
import { readCloudSyncRefusal } from '../cloud-sync.ts';
import { resetConfig } from '../config.ts';
import { addConversationTurn, addUserPrompt, createSession, getConversationTurns, getMemoryDb, getMemoryMeta, markUnsent, setMemoryMeta, tryAcquireMetaLease, UNSENT_PREFIX } from '../memory-db.ts';
import { redactSecrets } from '../memory-llm.ts';

const DIST = resolve(__dirname, '..', '..', 'dist');
const KEY = 'ms_live_fixture_key_0001'; // gitleaks:allow — fake fixture key
const REPLY_SLOT = TURN_STRIDE - 1;

// ------------------------------------------------------------------ the server

interface Upload { session_local_id: string; turns: WireTurn[] }
interface Body { transcripts?: Upload[]; transcript_deletes?: string[]; sessions?: Array<{ local_session_id: string }> }
let server: Server;
let endpoint: string;
let requests: Body[] = [];
let bytes: number[] = [];
let sessionsKnown: Set<string>;
let stored: Map<string, Map<number, WireTurn>>;
/** Close the connection of this many Replay requests unanswered. */
let hangUps = 0;
/** Override the answer to a Replay request. `null` status: never answer. */
let replayAnswer: ((b: Body) => { status: number | null; body?: unknown } | undefined) | undefined;
let onReplay: ((b: Body) => void) | undefined;

function answer(b: Body, size: number): { status: number | null; body?: unknown } {
  const no = (status: number, error: string) => ({ status, body: { error } });
  if (size > 1_048_576) return no(400, 'Payload too large');
  if (b.transcripts || b.transcript_deletes) {
    if (Object.keys(b).length !== 1) return no(400, 'a request of its own');
    onReplay?.(b);
    const other = replayAnswer?.(b);
    if (other) return other;
  }
  if (b.transcript_deletes) {
    const n = b.transcript_deletes.filter((sid) => stored.delete(sid)).length;
    return { status: 200, body: { synced: { transcript_deletes: n } } };
  }
  if (b.transcripts) {
    const all = b.transcripts.flatMap((t) => t.turns);
    if (all.length > 500) return no(400, 'too many turns');
    for (const { session_local_id: sid, turns } of b.transcripts) {
      if (!sessionsKnown.has(sid)) return no(404, 'Session not uploaded yet');
      let last = -1;
      for (const t of turns) {
        if (!Number.isInteger(t.turn_number) || t.turn_number <= last || t.turn_number > 2147483647) return no(400, 'turn_number');
        if (!['user', 'assistant', 'tool_use'].includes(t.role) || typeof t.content !== 'string') return no(400, 'turn');
        last = t.turn_number;
      }
    }
    for (const { session_local_id: sid, turns } of b.transcripts) {
      const s = stored.get(sid) ?? new Map<number, WireTurn>();
      turns.forEach((t) => s.set(t.turn_number, t));
      stored.set(sid, s);
    }
    return { status: 200, body: { synced: { transcripts: all.length } } };
  }
  b.sessions?.forEach((s) => sessionsKnown.add(s.local_session_id));
  return { status: 200, body: { synced: { sessions: b.sessions?.length ?? 0 } } };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (req.url !== '/v1/sync') { res.writeHead(404).end('{}'); return; }
      const b = JSON.parse(raw.toString()) as Body;
      requests.push(b);
      bytes.push(raw.length);
      if ((b.transcripts || b.transcript_deletes) && hangUps > 0) { hangUps--; req.socket.destroy(); return; }
      const a = answer(b, raw.length);
      if (a.status !== null) res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

const uploads = () => requests.filter((b) => b.transcripts);
const sentTurns = () => uploads().flatMap((b) => b.transcripts!.flatMap((t) => t.turns));
const contents = (sid: string) => [...(stored.get(sid)?.values() ?? [])].sort((a, b) => a.turn_number - b.turn_number).map((t) => t.content);

// ------------------------------------------------------------------ the project

let root: string;
let project: string;
let db: Database.Database;
const ENV = ['HOME', 'USERPROFILE', 'MASSU_API_KEY', 'MASSU_CLOUD_ENDPOINT', 'CLAUDE_PROJECT_DIR', 'MASSU_SESSION_END_BUDGET_MS'];
const savedEnv = new Map(ENV.map((k) => [k, process.env[k]]));
const savedCwd = process.cwd();

const useProject = (dir: string) => { process.chdir(dir); resetConfig(); };
const newProject = (name: string, config = 'project:\n  name: demo\n'): string => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'massu.config.yaml'), config);
  return dir;
};

beforeEach(() => {
  requests = []; bytes = []; sessionsKnown = new Set(); stored = new Map(); replayAnswer = undefined; onReplay = undefined; hangUps = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'massu-replay-')));
  mkdirSync(join(root, 'home'));
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  expect(homedir()).toBe(join(root, 'home')); // never the real ~/.massu
  process.env.MASSU_API_KEY = KEY;
  process.env.MASSU_CLOUD_ENDPOINT = endpoint;
  delete process.env.CLAUDE_PROJECT_DIR;
  project = newProject('project');
  useProject(project);
  db = getMemoryDb();
});
afterEach(() => {
  db.close();
  process.chdir(savedCwd);
  // One by one: replacing process.env with a copy would leave os.homedir() on the old value.
  for (const [k, v] of savedEnv) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const run = (first = 's1', ms = 20_000) => uploadReplay(db, { first, deadlineAt: Date.now() + ms });
const on = () => { const r = switchOn(db); if ('error' in r) throw new Error(r.error); return r.grant; };
/** Store a turn the way the hook does, on a session the server has. */
function turn(sid: string, prompt: string, reply: string | null = 'ok', tools: unknown[] = []): number {
  if (!db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sid)) createSession(db, sid);
  sessionsKnown.add(sid);
  const { m } = db.prepare('SELECT MAX(turn_number) AS m FROM conversation_turns WHERE session_id = ?').get(sid) as { m: number | null };
  const n = Math.max(m ?? 0, usedTurnFloor(db, sid)) + 1;
  addConversationTurn(db, sid, n, prompt, reply, tools.length ? JSON.stringify(tools) : null, tools.length, 1, 1);
  const grant = readGrant(db);
  if (grant) noteCapturedTurns(db, sid, grant, [{ turn: n, startedAt: new Date().toISOString() }]);
  return n;
}

// ------------------------------------------------------------------ the built command and hook

function spawnBuilt(file: string, args: string[], cwd: string, stdin = ''): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const path = join(DIST, file);
  expect(existsSync(path), `${path} is missing: run "npm run build:cli && npm run build:hooks"`).toBe(true);
  return new Promise((done) => {
    const p = spawn(process.execPath, [path, ...args], { cwd, env: process.env });
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('close', (code) => done({ code, stdout, stderr }));
    p.stdin.end(stdin);
  });
}
const replay = (...args: string[]) => spawnBuilt('cli.js', ['replay', ...args], project);
const transcript = () => join(root, 'transcript.jsonl');
const say = (...entries: Array<Record<string, unknown>>) =>
  appendFileSync(transcript(), entries.map((e) => JSON.stringify({ timestamp: new Date().toISOString(), ...e })).join('\n') + '\n');
const user = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content } });
const text = (t: string) => ({ type: 'text', text: t });
const stop = (sid = 'live') => {
  // The prompt hook has stored the message by now; a session with nothing in it is not uploaded.
  if (!db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sid)) { createSession(db, sid); addUserPrompt(db, sid, 'hi', 1); }
  return spawnBuilt('hooks/session-end.js', [], project,
  JSON.stringify({ session_id: sid, transcript_path: transcript(), cwd: project, hook_event_name: 'Stop' }));
};

describe('R1: nothing is uploaded unless this person switched it on here', () => {
  it('off by default, and no config key switches it on', async () => {
    writeFileSync(join(project, 'massu.config.yaml'),
      'project:\n  name: demo\nreplay: true\ntranscripts: true\nreplay_grant: on\ncloud:\n  replay: true\n  transcripts: true\n  sync:\n    memory: true\n    replay: true\n    transcripts: true\n    session_replay: on\n');
    say(user('a private question'), assistant(text('a private answer')));
    expect((await stop()).code).toBe(0);
    expect(requests.some((b) => b.sessions)).toBe(true); // the session itself did go
    expect(uploads()).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain('a private answer');
    expect((await replay('status')).stdout).toContain('Replay is off');
  });

  it('costs one lookup while it is off', async () => {
    turn('s1', 'hello');
    const prepare = vi.spyOn(db, 'prepare');
    await run();
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockRestore();
    expect(requests).toEqual([]);
  });

  it('a switch that arrives inside another project or machine does not count', async () => {
    on();
    turn('s1', 'hello');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const copy = newProject('clone');
    mkdirSync(join(copy, '.massu'), { recursive: true });
    copyFileSync(join(project, '.massu', 'memory.db'), join(copy, '.massu', 'memory.db'));
    db.close();
    useProject(copy);
    db = getMemoryDb();
    expect(await run()).toEqual({ sent: 0 });
    expect(replayStatus(db)).toMatchObject({ grant: null, foreign: true });

    // The same folder on another machine: this machine's key is not there.
    db.close();
    useProject(project);
    db = getMemoryDb();
    expect(readGrant(db)).not.toBeNull();
    process.env.HOME = process.env.USERPROFILE = join(root, 'other-home');
    expect(await run()).toEqual({ sent: 0 });
    expect(uploads()).toEqual([]);
  });

  it('a repository cannot redirect conversations after they were switched on', async () => {
    on();
    turn('s1', 'hello');
    for (const cloud of ['endpoint: https://elsewhere.invalid/v1', 'apiKey: ms_live_someone_elses_key']) { // gitleaks:allow — fake fixture key
      writeFileSync(join(project, 'massu.config.yaml'), `project:\n  name: demo\ncloud:\n  ${cloud}\n`);
      resetConfig();
      const r = await run();
      expect(r.sent, cloud).toBe(0);
      expect(r.stopped, cloud).toContain('after Replay was switched on');
    }
    expect(requests).toEqual([]);
    // The person's own new key, from their own login, is not a redirection.
    writeFileSync(join(project, 'massu.config.yaml'), 'project:\n  name: demo\n');
    process.env.MASSU_API_KEY = 'ms_live_my_next_key_0002'; // gitleaks:allow — fake fixture key
    resetConfig();
    expect((await run()).sent).toBe(2);
  });

  it('uploads only turns that began while it was on, also in a resumed session', async () => {
    const old = new Date(Date.now() - 60_000).toISOString();
    say(user('before one', { timestamp: old }), assistant(text('reply before')));
    await stop();
    expect((await replay('on')).code).toBe(0);
    // Began before the switch, captured after it.
    say(user('before two', { timestamp: old }), assistant(text('still before')));
    say(user('first while on'), assistant(text('reply one')));
    await stop();
    await replay('off');
    say(user('while off'), assistant(text('hidden')));
    await stop();
    await replay('on');
    say(user('This session is being continued from a previous conversation that ran out of context. It was about: while off'), assistant(text('continuing')));
    say(user('second while on'), assistant(text('reply two')));
    await stop();
    expect(contents('live')).toEqual(['first while on', 'reply one', '[Summary of the earlier conversation: not uploaded]', 'continuing', 'second while on', 'reply two']);
  });

  it('`on` says what is uploaded, who reads it, for how long and what may remain; needs no answer', async () => {
    const r = await replay('on');
    expect(r.code).toBe(0);
    for (const said of [endpoint, 'your messages', 'cut at 10,000 characters', 'a summary of each tool call', "you and your organization's owner", '30 days', 'known secret shapes', 'Others may remain', 'not uploaded', 'replay off', 'replay delete']) {
      expect(r.stdout).toContain(said);
    }
    expect((await replay('on')).stdout).toContain('already on');
    delete process.env.MASSU_API_KEY;
    await replay('off');
    const noKey = await replay('on');
    expect(noKey.code).toBe(1);
    expect(noKey.stderr).toContain('massu login');
    for (const args of [[], ['maybe'], ['on', '--yes']]) expect((await replay(...args)).code).toBe(1);
  });
});

describe('R6: known secrets are removed on this machine', () => {
  // Joined at run time, so no scanner reads these as real keys.
  const secret = ['sk', 'a1B2c3D4e5F6g7H8i9J0'.repeat(2)].join('-');
  const labelled = ['pass', 'word: Zx9Yw8Vu7Ts6Rq5Po4Nm3'].join('');

  it('in messages, replies and tool summaries, also where the text is cut', async () => {
    await replay('on');
    const tool = (name: string, input: unknown) => ({ type: 'tool_use', id: `${name}-${JSON.stringify(input).length}`, name, input });
    say(user(`key ${secret} and ${labelled}`), assistant(
      // The secret straddles the 10,000-character cut, and is split over two joined blocks' text.
      text('x'.repeat(9_980)), text(`y ${secret} tail`),
      tool('Bash', { command: `${'e'.repeat(185)} ${secret}` }),
      tool('Task', { description: `${'d'.repeat(90)} ${secret}` }),
      tool('mcp__x__y', { note: `he said "${labelled}"`, pad: 'p'.repeat(100), k: secret }),
      tool('Read', { file_path: `/tmp/${secret}/file` }),
    ));
    await stop();
    const all = JSON.stringify(sentTurns());
    expect(sentTurns()).toHaveLength(6);
    for (const s of ['sk-a1B2', 'a1B2c3', 'Zx9Yw8']) expect(all).not.toContain(s);
    expect(all).toContain('[REDACTED');
  });

  it('a label far into a long name is still found, and only a bounded part of the name is searched', () => {
    const out = redactSecrets(`${'a-'.repeat(60)}${labelled}`);
    expect(out).not.toContain('Zx9Yw8');
    expect(out.startsWith('a-a-')).toBe(true);
  });

  it('a message cut for size is cleaned first', () => {
    const t = { id: 1, turn_number: 1, user_prompt: `${'x '.repeat(49_995)}${secret}`, assistant_response: null, tool_calls_json: null, tool_call_count: 0, prompt_tokens: 1, response_tokens: 0, created_at: '' };
    const [w] = toWireTurns(t);
    expect(w.content).not.toContain('a1B2');
    expect(w.content).toContain('more characters were not uploaded');
  });
});

describe('R8: off stops at once, delete removes', () => {
  it('off drops what was waiting, and switching on again does not bring it back', async () => {
    on();
    turn('s1', 'waiting');
    replayAnswer = () => ({ status: 500, body: { error: 'down' } });
    await run();
    switchOff(db);
    replayAnswer = undefined;
    expect(await run()).toEqual({ sent: 0 });
    on();
    turn('s1', 'later');
    await run();
    expect(contents('s1')).toEqual(['later', 'ok']);
  });

  it('off between two requests stops the second', async () => {
    on();
    for (let i = 0; i < 12; i++) turn('s1', 'p'.repeat(99_000));
    onReplay = () => { switchOff(db); };
    const { stopped } = await run();
    expect(uploads(), stopped).toHaveLength(1);
  });

  it('delete removes every uploaded conversation, says what the server confirmed, and nothing old comes back', async () => {
    db.close();
    await replay('on');
    db = getMemoryDb();
    for (const s of ['s1', 's2']) turn(s, `about ${s}`);
    await run('s1');
    expect(stored.size).toBe(2);
    replayAnswer = () => ({ status: 500, body: { error: 'down' } });
    turn('s1', 'waiting when deleted');
    turn('s3', 'never uploaded');
    markUnsent(db, 's3');
    await run('s1');
    const failed = await replay('delete');
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('down');
    replayAnswer = undefined;
    const r = await replay('delete');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('confirmed 2 deleted');
    expect(r.stdout).toContain('Replay is still on');
    expect(stored.size).toBe(0);
    db.prepare('DELETE FROM memory_meta WHERE key LIKE ?').run(`${UNSENT_PREFIX}%`);
    await run('s1');
    expect(stored.size).toBe(0);
    // Numbers are not used again: the server ignores ones it has already expired.
    db.prepare('DELETE FROM conversation_turns').run();
    expect(turn('s1', 'new')).toBe(3);
    await run('s1');
    expect(contents('s1')).toEqual(['new', 'ok']);
  });

  it('a 200 that does not name the deletion is not a confirmation', async () => {
    on();
    turn('s1', 'hello');
    await run();
    replayAnswer = () => ({ status: 200, body: { synced: {} } });
    expect((await deleteReplay(db)).error).toContain('did not confirm');
    expect(replayStatus(db).uploadedSessions).toBe(1);
  });

  it('delete does not race an upload that is still running', async () => {
    on();
    turn('s1', 'hello');
    await run();
    // Another live process holds the session.
    expect(tryAcquireMetaLease(db, 'replay_lease:s1', 60)).toBe(true);
    expect(await deleteReplay(db, { waitMs: 0 })).toMatchObject({ sessions: 0, busy: 1 });
    expect(stored.size).toBe(1);
  });
});

describe('R10: a failed Replay upload changes nothing else', () => {
  it('whatever the server answers, the session is confirmed and the hook ends well', async () => {
    await replay('on');
    const cases: Array<() => { status: number | null; body?: unknown }> = [
      ...[400, 401, 403, 404, 413, 429, 500, 503].map((status) => () => ({ status, body: { error: `no ${status}` } })),
      () => ({ status: 200, body: { synced: {} } }),
      () => ({ status: 200, body: 'not what was agreed' }),
      () => ({ status: null }),
    ];
    process.env.MASSU_SESSION_END_BUDGET_MS = '8000';
    for (const [i, reply] of cases.entries()) {
      replayAnswer = reply;
      rmSync(transcript(), { force: true });
      const sid = `case-${i}`;
      say(user(`question ${i}`), assistant(text('answer')));
      const before = uploads().length;
      const r = await stop(sid);
      const label = `case ${i}: ${r.stderr}`;
      expect(r.code, label).toBe(0);
      expect(uploads().length - before, label).toBe(1); // one attempt, no retry
      expect(sessionsKnown.has(sid), label).toBe(true);
      // The next run still sends sessions: no recorded refusal, nothing queued.
      expect(readCloudSyncRefusal(db), label).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS n FROM pending_sync').get(), label).toEqual({ n: 0 });
      // 404 is the one answer about the session itself: the server says it does not have it.
      expect(getMemoryMeta(db, UNSENT_PREFIX + sid) === null, label).toBe(i !== 3);
      expect(stored.size, label).toBe(0);
      db.prepare("DELETE FROM memory_meta WHERE key LIKE 'replay:%'").run();
    }
  });

  it('a Replay upload that throws leaves the session confirmed and the hook ending well', async () => {
    await replay('on');
    say(user('hello'), assistant(text('hi')));
    await stop();
    // A stored prompt that is not text breaks the upload while it is being built.
    db.prepare("INSERT INTO conversation_turns (session_id, turn_number, user_prompt) VALUES ('live', 2, x'00ff')").run();
    requests = [];
    const r = await stop();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('session-end:replay');
    expect(requests.filter((b) => b.sessions)).toHaveLength(1);
    expect(getMemoryMeta(db, `${UNSENT_PREFIX}live`)).toBeNull();
  });

  it('sends nothing for a session the cloud has not confirmed, or with no time left', async () => {
    on();
    turn('s1', 'hello');
    markUnsent(db, 's1');
    expect(await run()).toEqual({ sent: 0 });
    db.prepare('DELETE FROM memory_meta WHERE key = ?').run(UNSENT_PREFIX + 's1');
    expect((await run('s1', 1_000)).sent).toBe(0);
    expect(requests).toEqual([]);
    expect((await run()).sent).toBe(2);
  });

  it('a request ends inside the deadline', async () => {
    on();
    turn('s1', 'hello');
    replayAnswer = () => ({ status: null });
    const timeout = AbortSignal.timeout;
    const asked: number[] = [];
    AbortSignal.timeout = (ms) => { asked.push(ms); return timeout.call(AbortSignal, 10); };
    try { await run('s1', 4_000); } finally { AbortSignal.timeout = timeout; }
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeLessThanOrEqual(4_000);
  });

  it('time spent building a request is not given to sending it', async () => {
    on();
    turn('s1', 'hello');
    // A clock that moves only while the request is built: each text measured costs `cost`.
    let now = Date.now();
    let cost = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { byteLength } = Buffer;
    const measure = vi.spyOn(Buffer, 'byteLength').mockImplementation((...a) => {
      if (typeof a[0] === 'string' && a[0].startsWith('{"turn_number"')) now += cost;
      return byteLength(...a);
    });
    const limits = vi.spyOn(AbortSignal, 'timeout');
    try {
      cost = 4_000; // message and reply: 8 of the 12 seconds
      await run('s1', 12_000);
      expect(limits.mock.calls).toEqual([[4_000]]);
      turn('s1', 'again');
      cost = 7_000; // the deadline passes while the request is built
      const before = uploads().length;
      expect(await run('s1', 12_000)).toMatchObject({ sent: 0, stopped: 'the rest is sent next time' });
      expect(uploads()).toHaveLength(before);
      // Requests get smaller until one can be built in time, so a slow machine still gets there.
      for (let i = 0; i < 8; i++) turn('s1', 'p'.repeat(90_000));
      cost = 1_000;
      for (let i = 0; i < 20 && replayStatus(db).waitingSessions > 0; i++) await run('s1', 12_000);
      expect(replayStatus(db).waitingSessions).toBe(0);
    } finally { clock.mockRestore(); measure.mockRestore(); limits.mockRestore(); }
  });
});

describe('every turn arrives once, under one number', () => {
  it('the hook sends a turn once, with its tool calls between message and reply', async () => {
    await replay('on');
    say(user('look'), assistant(text('looking'), { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }),
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a b' }] } }, assistant(text('done')));
    await stop();
    say(user('again'), assistant(text('yes')));
    await stop();
    await stop();
    expect(sentTurns().map((t) => [t.turn_number, t.role, t.content, t.tool_name])).toEqual([
      [TURN_STRIDE, 'user', 'look', undefined],
      [TURN_STRIDE + 1, 'tool_use', '$ ls', 'Bash'],
      [TURN_STRIDE + REPLY_SLOT, 'assistant', 'looking\ndone', undefined],
      [2 * TURN_STRIDE, 'user', 'again', undefined],
      [2 * TURN_STRIDE + REPLY_SLOT, 'assistant', 'yes', undefined],
    ]);
  });

  it('numbers do not move when earlier turns are pruned, and are not used again', async () => {
    on();
    for (const p of ['one', 'two', 'three']) turn('s1', p);
    replayAnswer = () => ({ status: 500, body: { error: 'down' } });
    await run();
    replayAnswer = undefined;
    db.prepare('DELETE FROM conversation_turns WHERE turn_number = 1').run();
    await run();
    expect([...stored.get('s1')!.keys()]).toEqual([20_000, 29_999, 30_000, 39_999]);
    db.prepare('DELETE FROM conversation_turns').run();
    turn('s1', 'four');
    await run();
    expect(contents('s1')).toEqual(['two', 'ok', 'three', 'ok', 'four', 'ok']);
  });

  it('a large session goes in requests within the limits, across runs, and loses nothing', async () => {
    on();
    const many = Array.from({ length: 700 }, (_, i) => ({ name: 'Bash', input_summary: `$ ${i}` }));
    turn('s1', 'many tools', 'done', many);
    for (let i = 0; i < 40; i++) turn('s1', `${i} ${'é'.repeat(60_000)}`);
    turn('s1', '\u0001'.repeat(2_000_000)); // six bytes a character once escaped
    for (let i = 0; i < 20 && replayStatus(db).waitingSessions > 0; i++) await run();
    expect(replayStatus(db).waitingSessions).toBe(0);
    for (const b of uploads()) expect(b.transcripts!.flatMap((t) => t.turns).length).toBeLessThanOrEqual(500);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(700_200);
    expect(sentTurns()).toHaveLength(702 + 40 * 2 + 2);
    expect(stored.get('s1')!.size).toBe(sentTurns().length); // none twice
  });

  it('more tool calls than there are numbers for are counted, not written over the next turn', () => {
    const tools = JSON.stringify(Array.from({ length: 12_000 }, () => ({ name: 'Bash', input_summary: 'x' })));
    const w = toWireTurns({ id: 1, turn_number: 1, user_prompt: 'p', assistant_response: 'r', tool_calls_json: tools, tool_call_count: 12_000, prompt_tokens: 1, response_tokens: 1, created_at: '' });
    const numbers = w.map((t) => t.turn_number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(Math.max(...numbers)).toBeLessThan(2 * TURN_STRIDE);
    expect(w.at(-2)!.content).toBe(`[${12_000 - (w.length - 3)} more tool calls were not uploaded]`);
  });

  it('only a full confirmation moves on; a refusal waits, and asking again ends the wait', async () => {
    on();
    turn('s1', 'one');
    for (const [status, body] of [[200, { synced: { transcripts: 1 } }], [403, { error: 'Enterprise' }], [503, { error: 'no key' }]] as const) {
      replayAnswer = () => ({ status, body });
      expect((await run()).sent, String(status)).toBe(0);
      const before = requests.length;
      await run();
      expect(requests.length, String(status)).toBe(before);
      switchOn(db); // `massu replay on` again
    }
    expect(replayStatus(db).problems.join()).toContain('no key');
    replayAnswer = undefined;
    expect((await run()).sent).toBe(2);
    expect(replayStatus(db)).toMatchObject({ waitingSessions: 0, uploadedSessions: 1, problems: [] });
  });

  it('a request that times out is made smaller, so it cannot fail for ever', async () => {
    on();
    for (let i = 0; i < 8; i++) turn('s1', 'p'.repeat(80_000));
    replayAnswer = (b) => (JSON.stringify(b).length > 200_000 ? { status: 413, body: { error: 'too large' } } : undefined);
    for (let i = 0; i < 10; i++) await run();
    expect(stored.get('s1')!.size).toBe(16);
  });

  it('a closed connection is tried once more, and only once', async () => {
    on();
    turn('s1', 'hello');
    hangUps = 1;
    expect(await run()).toEqual({ sent: 2 });
    expect(contents('s1')).toHaveLength(2);
    expect(uploads()).toHaveLength(2);
    turn('s1', 'again');
    requests = [];
    hangUps = 99;
    expect((await run()).stopped).toMatch(/ECONNRESET|UND_ERR_SOCKET/);
    expect(uploads()).toHaveLength(2);
    hangUps = 0;
    await run();
    expect(contents('s1')).toHaveLength(4);
  });

  it('a stored turn is not changed by sending it', async () => {
    on();
    turn('s1', 'hello');
    const before = getConversationTurns(db, 's1');
    await run();
    expect(getConversationTurns(db, 's1')).toEqual(before);
    setMemoryMeta(db, 'replay:s1', 'not json'); // a damaged row stops this session, not the run
    expect(await run()).toEqual({ sent: 0 });
  });
});
