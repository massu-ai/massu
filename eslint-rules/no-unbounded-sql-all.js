// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * P-DG-001 (plan-stage-d-medium-sweep), widened by P8-011
 * (plan-2026-07-23-hook-latency-and-silent-loss-fixes): ESLint rule `massu/no-unbounded-sql-all`.
 *
 * Forbids `.prepare(SELECT ...).all()` where the SELECT carries no LIMIT, so an unbounded query
 * cannot load every row of a table that keeps growing. This rule is the ONLY implementation of
 * the check: it runs in packages/core and in website, in pre-push and in CI.
 *
 * What it follows (scope analysis via @eslint-community/eslint-utils, not text matching):
 *   - a chain:                 db.prepare(SQL).pluck().all()
 *   - a statement in a const:  const s = db.prepare(SQL); ... s.all()
 *   - SQL in a const:          const SQL = `SELECT ...`; db.prepare(SQL).all()
 *   - a LIMIT whose value is interpolated: `... LIMIT ${n}` counts as bounded.
 * What it cannot judge, and therefore does not report: SQL built at runtime (a `let`, a
 * function's return value, a parameter). That is the one remaining blind spot, stated here.
 *
 * The report sits on the `.prepare` call, where the SQL is, so an exemption goes directly above
 * that line and must give its reason after `--`:
 *
 *   // eslint-disable-next-line massu/no-unbounded-sql-all -- one row per configured domain
 *   const rows = db.prepare(`SELECT * FROM domains`).all();
 *
 * COUNT(...) SELECTs are permitted (an aggregate returns one row), except with GROUP BY.
 */

'use strict';

const { findVariable, getStaticValue } = require('@eslint-community/eslint-utils');

// A LIMIT with a value: a number, a bound parameter (?, ?1, :name, $name, $1), or an
// interpolation (rendered as `?` by sqlTextOf).
function hasLimit(sql) {
  return /\blimit\s+(\d+|\?|:[a-zA-Z_]|\$\d+|\$[a-zA-Z_])/i.test(sql);
}

// A COUNT returns one row, unless the query groups: `GROUP BY … HAVING COUNT(*) > 1` returns
// one row PER GROUP, which is unbounded (P8-011: the old rule let that shape through).
function looksLikeSelect(sql) {
  if (!/^\s*select\b/i.test(sql)) return false;
  return !/\bcount\s*\(/i.test(sql) || /\bgroup\s+by\b/i.test(sql);
}

/**
 * The SQL text of a `.prepare(...)` argument, or null when it cannot be known statically.
 * Template interpolations become `?`: what they insert is a value, never SQL structure we judge.
 */
function sqlTextOf(arg, scope) {
  if (!arg) return null;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (arg.type === 'TemplateLiteral') {
    return arg.quasis.map((q) => q.value.cooked ?? q.value.raw).join('?');
  }
  if (arg.type === 'Identifier') {
    const v = findVariable(scope, arg);
    const def = v && v.defs.length === 1 ? v.defs[0] : null;
    if (def && def.type === 'Variable' && def.parent.kind === 'const' && def.node.init) {
      if (def.node.init.type === 'TemplateLiteral') return sqlTextOf(def.node.init, scope);
      const s = getStaticValue(def.node.init, scope);
      if (s && typeof s.value === 'string') return s.value;
    }
  }
  return null;
}

/** Walk a call chain back to its `.prepare(...)` call. */
function prepareCallIn(expr) {
  let cursor = expr;
  while (
    cursor &&
    cursor.type === 'CallExpression' &&
    cursor.callee.type === 'MemberExpression' &&
    cursor.callee.property &&
    cursor.callee.property.type === 'Identifier'
  ) {
    if (cursor.callee.property.name === 'prepare') return cursor;
    cursor = cursor.callee.object;
  }
  return null;
}

/** `s.all()` where `s` is a const bound once to a `.prepare(...)` chain. */
function prepareCallBoundTo(ident, scope) {
  const v = findVariable(scope, ident);
  const def = v && v.defs.length === 1 ? v.defs[0] : null;
  if (!def || def.type !== 'Variable' || def.parent.kind !== 'const' || !def.node.init) return null;
  return prepareCallIn(def.node.init);
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow `.prepare(SQL).all()` where SQL is a SELECT without a LIMIT clause.',
      recommended: true,
    },
    schema: [],
    messages: {
      missingLimit:
        'This SELECT reaches `.all()` with no LIMIT, so it loads every matching row. ' +
        'Add `LIMIT <N>`, or `// eslint-disable-next-line massu/no-unbounded-sql-all -- <why the set is bounded>` ' +
        'directly above the `.prepare` line.',
    },
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    return {
      CallExpression(node) {
        if (
          node.callee.type !== 'MemberExpression' ||
          node.callee.property.type !== 'Identifier' ||
          node.callee.property.name !== 'all'
        ) {
          return;
        }
        const scope = sourceCode.getScope ? sourceCode.getScope(node) : context.getScope();
        const receiver = node.callee.object;
        let prepareCall = prepareCallIn(receiver);
        if (!prepareCall) {
          // the chain before `.all()` may start at a const statement: s.all(), s.raw().all()
          let head = receiver;
          while (head && head.type === 'CallExpression' && head.callee.type === 'MemberExpression') {
            head = head.callee.object;
          }
          if (head && head.type === 'Identifier') prepareCall = prepareCallBoundTo(head, scope);
        }
        if (!prepareCall || !prepareCall.arguments.length) return;

        const sql = sqlTextOf(prepareCall.arguments[0], scope);
        if (sql === null) return; // built at runtime: not judgeable statically
        if (!looksLikeSelect(sql) || hasLimit(sql)) return;

        context.report({ node: prepareCall.callee.property, messageId: 'missingLimit' });
      },
    };
  },
};
