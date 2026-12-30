// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/** `massu replay on|off|status|delete`: the person's own switch for uploading conversations. */
import { cloudProjectName } from '../cloud-session.ts';
import { deleteReplay, MAX_CONTENT_CHARS, replayStatus, switchOff, switchOn } from '../cloud-replay.ts';
import { getMemoryDb } from '../memory-db.ts';

const USAGE = 'Usage: massu replay <on | off | status | delete>\n';

const WHAT_IS_UPLOADED = (endpoint: string): string =>
  `What is uploaded, at the end of each reply, to ${endpoint}:
  - your messages (the first ${MAX_CONTENT_CHARS.toLocaleString('en-US')} characters of each)
  - the assistant's replies, cut at 10,000 characters
  - a summary of each tool call (up to 200 characters; a short input is sent whole), not its output
Who can read it: you and your organization's owner.
What the same two people can read, with or without Replay: the session's summary, which is up to
  the first 500 characters of your first message, and the session's observations. Every member of
  your organization can read its project, times, turns, tokens, cost and the names of the tools used.
  Team insights, the weekly digest and the onboarding guide show file paths and short excerpts from
  observations to the owner only.
  Cloud sync uploads these. Replay off and replay delete do not remove them.
How long: each conversation is deleted automatically after 30 days.
Encryption: conversations are stored encrypted. Massu's server holds the key, so this protects
  against a leaked database, not against whoever runs the server.
Secrets: known secret shapes (API keys, tokens, labelled passwords) are removed on this machine
  first. Others may remain, so do not switch this on where conversations hold secrets you
  could not afford to upload. While this is on, replies and tool summaries kept on this machine are
  cleaned the same way; your own messages stay there as you typed them.
From when: only from now on. Conversations from before this moment are not uploaded.
Needs: the Enterprise plan. Applies to this project on this machine only.
Stop: massu replay off        Delete what was uploaded: massu replay delete
`;

export async function runReplayCommand(args: string[] = []): Promise<{ exitCode: number }> {
  const say = (s: string) => process.stdout.write(s);
  const [sub] = args;
  if (args.length !== 1 || !['on', 'off', 'status', 'delete'].includes(sub)) {
    process.stderr.write(USAGE);
    return { exitCode: 1 };
  }
  const db = getMemoryDb();
  try {
    const project = cloudProjectName();
    if (sub === 'on') {
      const r = switchOn(db);
      if ('error' in r) {
        process.stderr.write(`Replay was not switched on. ${r.error}\n`);
        return { exitCode: 1 };
      }
      say(`Replay is ${r.already ? 'already ' : ''}on for ${project}${r.already ? `, since ${new Date(r.grant.since).toISOString()}` : ''}.\n\n${WHAT_IS_UPLOADED(r.grant.endpoint)}`);
      return { exitCode: 0 };
    }
    if (sub === 'off') {
      say(`Replay is ${switchOff(db) ? 'now' : 'already'} off for ${project}. Nothing more is uploaded, including conversations that were waiting. A request already on its way may still arrive.\n` +
        'What was already uploaded stays until it expires. To delete it now: massu replay delete\n');
      return { exitCode: 0 };
    }
    if (sub === 'status') {
      const s = replayStatus(db);
      say(`Replay is ${s.grant ? `on for ${project}, since ${new Date(s.grant.since).toISOString()}, to ${s.grant.endpoint}` : `off for ${project}`}.\n`);
      if (s.foreign) say('It was switched on for another folder or machine, which does not count here. To switch it on: massu replay on\n');
      if (s.destinationProblem) say(`Nothing is being uploaded: ${s.destinationProblem}. If that is right, run: massu replay on\n`);
      say(`Uploaded from here and not deleted: ${s.uploadedSessions} conversation(s) (the server deletes each after 30 days).\n`);
      if (s.grant) say(`Waiting to be uploaded: ${s.waitingSessions} conversation(s).\n`);
      for (const p of s.problems) say(`Last problem: ${p}\n`);
      return { exitCode: 0 };
    }
    const r = await deleteReplay(db);
    if (r.sessions === 0 && r.busy === 0) {
      say(`Nothing uploaded from ${project} on this machine is recorded, so there is nothing to delete.\n`);
      return { exitCode: 0 };
    }
    say(`${project}: asked the server to delete ${r.sessions} conversation(s). The server confirmed ${r.confirmed} deleted.\n`);
    if (!r.error && r.confirmed < r.sessions) say('The rest had already expired or been deleted, or were uploaded with another account. If you changed accounts, delete those on massu.ai while signed in to that account.\n');
    if (r.busy) process.stderr.write(`${r.busy} conversation(s) are being uploaded right now and were not deleted. Run it again in a minute.\n`);
    if (r.error) process.stderr.write(`Stopped: ${r.error}. Run it again to finish.\n`);
    if (replayStatus(db).grant) say('Replay is still on: new messages are uploaded. To stop: massu replay off\n');
    return { exitCode: r.error || r.busy ? 1 : 0 };
  } finally {
    db.close();
  }
}
