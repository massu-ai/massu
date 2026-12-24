// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import Database from 'better-sqlite3';
import { initMemorySchema, createSession, addSummary } from '../memory-db.ts';
import { updateSessionCost } from '../cost-reprice.ts';
import { markSessionCostUnknown } from '../cost-tracker.ts';
import { buildCloudSession, cloudProjectName } from '../cloud-session.ts';
import { getConfig, getProjectRoot } from '../config.ts';

const reply = (id: string, at: string, model: string, input: number) => JSON.stringify({
  type: 'assistant', timestamp: at,
  message: { role: 'assistant', id, model, content: [], usage: { input_tokens: input, output_tokens: 0 } },
});
let db: Database.Database;
let file: string;
const write = (...lines: string[]) => writeFileSync(file, lines.join('\n') + '\n');
const price = () => updateSessionCost(db, 's1', file, () => {});

beforeEach(() => {
  db = new Database(':memory:');
  initMemorySchema(db);
  createSession(db, 's1');
  file = join(mkdtempSync(join(tmpdir(), 'cloud-session-')), 't.jsonl');
});
afterEach(() => db.close());

const first = reply('a', '2026-12-01T23:59:00Z', 'claude-opus-5-5', 1_000_000);
const second = reply('b', '2026-12-02T00:01:00Z', 'claude-opus-5-5', 2_000_000);

describe('what the cloud is told about a session', () => {
  it('sends the measured turns, tokens, cost, tools, project and start', async () => {
    write(first, first, second);
    await price();
    db.prepare("INSERT INTO user_prompts (session_id, prompt_text, created_at, created_at_epoch) VALUES ('s1','hi','x',1)").run();
    db.prepare("INSERT INTO tool_cost_events (session_id, tool_name) VALUES ('s1','Bash'),('s1','Bash')").run();
    addSummary(db, 's1', { request: 'S' } as Parameters<typeof addSummary>[2]);
    const out = buildCloudSession(db, 's1');
    expect(out).toMatchObject({ turns: 1, tokens_used: 3_000_000, cost_status: 'priced', tools_used: ['Bash'], summary: 'S' });
    expect(out.estimated_cost).toBeGreaterThan(0);
    expect(out.started_at).toBeTruthy();
    expect(out.project_name).toBe(cloudProjectName());
  });

  it('puts each response on its own day, and the days add up to the total', async () => {
    write(first, second);
    await price();
    const out = buildCloudSession(db, 's1');
    expect(out.cost_days!.map((d) => [d.day, d.tokens])).toEqual([['2026-12-01', 1_000_000], ['2026-12-02', 2_000_000]]);
    expect(out.cost_days!.reduce((n, d) => n + d.cost_usd, 0)).toBeCloseTo(out.estimated_cost!, 6);
  });

  it('adding a later turn does not count the earlier ones again', async () => {
    write(first);
    await price();
    write(first, second);
    await price();
    await price();
    expect(buildCloudSession(db, 's1').cost_days!.map((d) => d.tokens)).toEqual([1_000_000, 2_000_000]);
  });

  it('gives days to a session priced before days were recorded', async () => {
    write(first, second);
    await price();
    db.exec('DELETE FROM session_cost_days');
    await price();
    const out = buildCloudSession(db, 's1');
    expect(out.tokens_used).toBe(3_000_000);
    expect(out.cost_days).toHaveLength(2);
  });

  it('leaves out what was not measured instead of sending 0', async () => {
    const bare = buildCloudSession(db, 's1');
    markSessionCostUnknown(db, 's1');
    for (const out of [bare, buildCloudSession(db, 's1')]) {
      for (const k of ['turns', 'tokens_used', 'estimated_cost', 'cost_status', 'tools_used', 'cost_days']) expect(out).not.toHaveProperty(k);
    }
  });

  it('a model with no price has tokens but no cost', async () => {
    write(reply('u', '2026-12-01T10:00:00Z', 'some-unlisted-model', 5));
    await price();
    const out = buildCloudSession(db, 's1');
    expect(out).toMatchObject({ tokens_used: 5, cost_status: 'unknown' });
    expect(out).not.toHaveProperty('estimated_cost');
  });

  it('names the folder when the config holds only the default name', () => {
    const { name } = getConfig().project;
    expect(cloudProjectName()).toBe(name === 'my-project' ? basename(getProjectRoot()) : name);
  });
});
