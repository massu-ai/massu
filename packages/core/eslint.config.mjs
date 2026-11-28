// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

// P8-011 (plan-2026-07-23-hook-latency-and-silent-loss-fixes): packages/core runs ONE lint rule,
// `massu/no-unbounded-sql-all`, the same rule file the website loads. It replaced pattern-scanner
// Check 25, an awk copy that missed one-line reads. Run: `npm run lint` (in pre-push and CI).
import tsParser from '@typescript-eslint/parser';
import comments from '@eslint-community/eslint-plugin-eslint-comments';
import noUnboundedSqlAll from '../../eslint-rules/no-unbounded-sql-all.js';

export default [
  {
    files: ['src/**/*.ts'],
    ignores: ['src/__tests__/**'],
    languageOptions: { parser: tsParser },
    // A stale exemption fails instead of lingering.
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: {
      massu: { rules: { 'no-unbounded-sql-all': noUnboundedSqlAll } },
      '@eslint-community/eslint-comments': comments,
    },
    rules: {
      'massu/no-unbounded-sql-all': 'error',
      // Every exemption says why the set is bounded.
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
    },
  },
];
