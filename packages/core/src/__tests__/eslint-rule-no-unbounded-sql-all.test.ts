// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * P-DG-001 (plan-stage-d-medium-sweep), widened by P8-011 (plan-2026-07-23-hook-latency-and-silent-loss-fixes).
 *
 * `massu/no-unbounded-sql-all` is the ONLY implementation of the read-limit check (pattern-scanner
 * Check 25, its awk copy, was deleted). This runs the real rule through ESLint's RuleTester with
 * the real TypeScript parser. Every path the rule follows has an `invalid` case that must report
 * AND a `valid` twin that must not, so a rule that reports everything fails just as one that
 * reports nothing does.
 */

import { describe, it, expect } from 'vitest';
import { ESLint, RuleTester } from 'eslint';
import { resolve } from 'node:path';
import tsParser from '@typescript-eslint/parser';
import rule from '../../../../eslint-rules/no-unbounded-sql-all.js';

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parser: tsParser } });
const err = [{ messageId: 'missingLimit' }];

tester.run('no-unbounded-sql-all', rule, {
  valid: [
    // literal, template, chained: bounded
    "db.prepare('SELECT id FROM t LIMIT 10').all();",
    'db.prepare(`SELECT id FROM t WHERE a = ? LIMIT ?`).all(1, 5);',
    "db.prepare('SELECT id FROM t LIMIT :n').pluck().all({ n: 5 });",
    // an interpolated LIMIT is a bound
    'const N = 200; db.prepare(`SELECT path FROM files WHERE x LIMIT ${N}`).all();',
    // a single aggregate row
    "db.prepare('SELECT COUNT(*) AS n FROM t').all();",
    // not a SELECT
    "db.prepare('DELETE FROM t').all();",
    // a statement in a const, bounded
    "const s = db.prepare('SELECT id FROM t LIMIT 5'); s.all();",
    // SQL in a const, bounded
    "const SQL = 'SELECT id FROM t LIMIT 5'; db.prepare(SQL).all();",
    // SQL built at runtime is not judgeable, so it is not reported
    'let sql = build(); db.prepare(sql).all();',
    'function f(sql: string) { return db.prepare(sql).all(); }',
  ],
  invalid: [
    { code: "db.prepare('SELECT id FROM t').all();", errors: err },
    { code: 'db.prepare(`SELECT id FROM t WHERE a = ?`).all(1);', errors: err },
    { code: "db.prepare('SELECT id FROM t').pluck().all();", errors: err },
    // the shape Check 25 reached only by text proximity
    { code: "const s = db.prepare('SELECT id FROM t'); s.all();", errors: err },
    { code: "const s = db.prepare('SELECT id FROM t'); s.raw().all();", errors: err },
    { code: "const SQL = 'SELECT id FROM t'; db.prepare(SQL).all();", errors: err },
    { code: 'const SQL = `SELECT id FROM t WHERE a = ?`; db.prepare(SQL).all(1);', errors: err },
    // GROUP BY returns one row per group, so COUNT no longer bounds it
    { code: "db.prepare('SELECT s, COUNT(*) FROM t GROUP BY s HAVING COUNT(*) > 1').all();", errors: err },
    // the report sits on the .prepare line (where an exemption goes), not on the chain's first line
    { code: "const r = db\n  .prepare('SELECT id FROM t')\n  .all();", errors: [{ messageId: 'missingLimit', line: 2 }] },
  ],
});

// Exemptions are judged by the REAL packages/core config, not a copy of it.
describe('packages/core lint config: exemptions', () => {
  const eslint = new ESLint({ cwd: resolve(__dirname, '../..') });
  const lint = async (code: string) => {
    const [r] = await eslint.lintText(code, { filePath: 'src/probe.ts' });
    return r.messages.map((m) => `${m.line}:${m.ruleId ?? 'directive'}`);
  };
  const unbounded = "const r = db.prepare('SELECT * FROM domains').all();";

  it('an unbounded read fails (positive control: the config loads the rule)', async () => {
    expect(await lint(unbounded)).toEqual(['1:massu/no-unbounded-sql-all']);
  });
  it('an exemption with a reason, directly above the .prepare line, passes', async () => {
    expect(await lint(`// eslint-disable-next-line massu/no-unbounded-sql-all -- one row per domain\n${unbounded}`)).toEqual([]);
  });
  it('an exemption without a reason fails', async () => {
    const m = await lint(`// eslint-disable-next-line massu/no-unbounded-sql-all\n${unbounded}`);
    expect(m).toContain('1:@eslint-community/eslint-comments/require-description');
  });
  it('an exemption that covers nothing fails', async () => {
    const m = await lint("// eslint-disable-next-line massu/no-unbounded-sql-all -- stale\nconst n = 1;");
    expect(m).toEqual(['1:directive']);
  });
});
