// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * What the cloud is told about one session. The ONE builder: the session-end hook and the
 * history upload both use it, so the two cannot disagree.
 *
 * A field that was not measured is LEFT OUT, never sent as 0. The hook used to send a literal
 * 0 for turns, tokens and cost, and the dashboard showed those as real numbers.
 */
import { basename } from 'path';
import type Database from 'better-sqlite3';
import { getConfig, getProjectRoot } from './config.ts';
import type { CostStatus } from './cost-tracker.ts';

export interface CloudCostDay {
  day: string;
  model: string;
  tokens: number;
  cost_usd: number;
  priced_responses: number;
  unpriced_responses: number;
}

export interface CloudSession {
  local_session_id: string;
  project_name?: string;
  summary?: string;
  started_at?: string;
  ended_at?: string;
  turns?: number;
  tokens_used?: number;
  estimated_cost?: number;
  cost_status?: CostStatus;
  tools_used?: string[];
  cost_days?: CloudCostDay[];
}

/** The configured name, or the folder's when the config still holds the schema default. */
export function cloudProjectName(): string {
  const configured = getConfig().project?.name;
  return configured && configured !== 'my-project' ? configured : basename(getProjectRoot());
}

export interface CloudObservation {
  local_observation_id: string;
  session_id: string;
  type: string;
  content: string;
  importance: number;
  created_at?: string;
}

/** The server refuses a whole upload when one observation is longer than this. */
const MAX_OBSERVATION_CHARS = 10_000;

/** A session's observations, numbered in order so a repeat upload updates the same rows. */
export function buildCloudObservations(sessionId: string, observations: Array<Record<string, unknown>>): CloudObservation[] {
  return observations.map((o, idx) => ({
    local_observation_id: `${sessionId}_obs_${idx}`,
    session_id: sessionId,
    type: o.type as string,
    content: ((o.title as string) + (o.detail ? `: ${o.detail}` : '')).slice(0, MAX_OBSERVATION_CHARS),
    importance: (o.importance as number) ?? 3,
    ...(typeof o.created_at === 'string' ? { created_at: o.created_at } : {}),
  }));
}

export function buildCloudSession(
  db: Database.Database,
  sessionId: string,
): CloudSession {
  const s = db.prepare('SELECT started_at, ended_at FROM sessions WHERE session_id = ?')
    .get(sessionId) as { started_at: string | null; ended_at: string | null } | undefined;
  const { turns } = db.prepare('SELECT COUNT(*) AS turns FROM user_prompts WHERE session_id = ?')
    .get(sessionId) as { turns: number };
  const cost = db.prepare(
    'SELECT total_tokens, estimated_cost_usd, cost_status FROM session_costs WHERE session_id = ?',
  ).get(sessionId) as { total_tokens: number; estimated_cost_usd: number; cost_status: CostStatus } | undefined;
  const tools = (db.prepare(
    'SELECT DISTINCT tool_name FROM tool_cost_events WHERE session_id = ? ORDER BY tool_name LIMIT 500',
  ).all(sessionId) as Array<{ tool_name: string }>).map((r) => r.tool_name);
  const days = db.prepare(`
    SELECT day, model, tokens, cost_usd, priced_responses, unpriced_responses
    FROM session_cost_days WHERE session_id = ? AND day <> '' ORDER BY day, model LIMIT 5000`,
  ).all(sessionId) as CloudCostDay[];

  const out: CloudSession = { local_session_id: sessionId, project_name: cloudProjectName() };
  const summary = (db.prepare(
    'SELECT request FROM session_summaries WHERE session_id = ? ORDER BY id DESC LIMIT 1',
  ).get(sessionId) as { request: string | null } | undefined)?.request;
  if (summary) out.summary = summary;
  if (s?.started_at) out.started_at = s.started_at;
  if (s?.ended_at) out.ended_at = s.ended_at;
  if (turns > 0) out.turns = turns;
  if (cost && cost.total_tokens > 0) {
    out.tokens_used = cost.total_tokens;
    out.cost_status = cost.cost_status;
    // Tokens can be known while no response has a price; that cost is unknown, not 0.
    if (cost.cost_status !== 'unknown') out.estimated_cost = cost.estimated_cost_usd;
  }
  if (tools.length > 0) out.tools_used = tools;
  if (days.length > 0) out.cost_days = days;
  return out;
}
