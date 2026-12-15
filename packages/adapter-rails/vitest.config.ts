// Plan 3c Phase 9b P-A-013: per-adapter project config under root
// vitest.config.ts `test.projects`.
// plan-2026-09-24-a-hang-is-the-absence-of-events, D-9 amendment (2026-12-06): this config is
// ALSO a run root — `npm test` here runs `vitest run` in this directory — so it arms itself,
// the same way packages/core does. Arming only the repo root left this project enforcing
// vitest's 5 s / 10 s ceilings under BOTH invocations (measured with
// scripts/lib/vitest-effective-scope.mjs), so a busy host failed a healthy test while the
// silence detector, which owns hang decisions, was never armed for a standalone run.
import { defineConfig } from 'vitest/config';
import { withHangDetection } from '../../scripts/lib/vitest-hang-armed.mjs';

export default withHangDetection(defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globals: true,
    pool: 'forks',
  },
}));
