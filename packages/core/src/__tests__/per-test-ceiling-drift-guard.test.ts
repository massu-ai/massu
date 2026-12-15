// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * D-9 of plan-2026-09-24-a-hang-is-the-absence-of-events: a run root that removed the per-test
 * wall-clock ceiling must not have it reinstated one test at a time.
 *
 * The scope is the PROPERTY, asked of vitest itself: every tracked vitest config's directory is
 * resolved by scripts/lib/vitest-effective-scope.mjs (vitest's own createVitest), and every
 * project whose RESOLVED testTimeout is 0 contributes exactly the test files vitest RUNS for it.
 *
 * ⛔ AMENDED 2026-12-06 — THE FIRST SCOPE WAS A SPELLING, AND IT MISSED A WHOLE RUN ROOT. It read
 * each config's TEXT for `testTimeout: 0`. From 2026-11-09 `withHangDetection` defaults both
 * ceilings to 0, so website/ ran at 0 without spelling it, stayed out of scope "on purpose", and
 * kept 9 per-test ceilings — one (security-scanner-check5, 30 s) failed a push battery at load
 * ~24 and passed alone in 3 s. Second occurrence of this guard's class (first: knowledge-e2e,
 * 2026-11-08).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { findPositiveCeilings } from './helpers/per-test-ceilings.ts';
import { gitSafeEnv } from './helpers/git-safe-env.ts';
import { report } from './helpers/report.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function tracked(...pathspec: string[]): string[] {
  return execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '--', ...pathspec], { encoding: 'utf-8', env: gitSafeEnv() })
    .split('\n')
    .filter(Boolean);
}

describe('the detector fires on every form it claims to see (one fixture per path)', () => {
  const cases: Array<[string, string, string]> = [
    ['positional', "it('a', () => {}, 30_000);", 'positional'],
    ['options object', "it('a', { timeout: 30000 }, () => {});", 'options.timeout'],
    ['chained runner', "it.skipIf(x)('a', () => {}, 120_000);", 'positional'],
    ['hook', 'beforeAll(() => {}, 600_000);', 'positional'],
    ['file-level setConfig', 'vi.setConfig({ testTimeout: 60_000 });', 'vi.setConfig'],
  ];
  for (const [name, code, form] of cases) {
    it(`MUST FIRE: ${name}`, () => {
      const found = findPositiveCeilings('fixture.test.ts', code);
      expect(found, code).toHaveLength(1);
      expect(found[0].form).toBe(form);
    });
  }

  it('MUST STAY SILENT on a zero (the removal itself), on no timeout, and on a non-timeout number', () => {
    const code = [
      "it('a', () => {}, 0);",
      "it('b', () => {});",
      "it('c', () => { const s = longText.slice(0, 5000); execFileSync('x', [], { timeout: 30_000 }); });",
      'vi.setConfig({ testTimeout: 0 });',
    ].join('\n');
    expect(findPositiveCeilings('fixture.test.ts', code)).toEqual([]);
  });
});

interface ResolvedProject {
  name: string;
  root: string;
  testTimeout: number;
  hookTimeout: number;
  files: string[];
}

/** Ask vitest what each run root enforces. Fails CLOSED: a resolver error throws, never returns []. */
function resolveRunRoot(dir: string): ResolvedProject[] {
  const out = execFileSync('node', [join(REPO_ROOT, 'scripts', 'lib', 'vitest-effective-scope.mjs'), join(REPO_ROOT, dir)], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: gitSafeEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return (JSON.parse(out) as { projects: ResolvedProject[] }).projects;
}

describe('no positive per-test ceiling in any project vitest runs at testTimeout 0', () => {
  const configDirs = [...new Set(tracked('*vitest.config.ts', '*vitest.config.mts').map((c) => dirname(c)))].sort();
  const resolved = configDirs.flatMap((d) => resolveRunRoot(d));
  const zeroFiles = new Map<string, string>(); // file -> project root that runs it at 0
  for (const p of resolved) {
    if (p.testTimeout === 0) for (const f of p.files) zeroFiles.set(f, p.root);
  }
  const zeroRoots = [...new Set(zeroFiles.values())].sort();

  it('M1: reports its denominator, and resolves the run roots it must cover', () => {
    report(
      `[D-9 scope] vitest config dirs: ${configDirs.length}  projects resolved: ${resolved.length}  ` +
        `run at testTimeout 0: ${zeroRoots.join(', ')}  files: ${zeroFiles.size}`,
    );
    expect(configDirs.length).toBeGreaterThan(0);
    // DERIVED from this checkout, never a roster: the internal repo has website/, the public mirror
    // does not, and both must pass. Every directory holding a tracked vitest config must resolve to
    // a project that runs at testTimeout 0 (the repo root resolves to its projects, not to itself).
    const resolvedRoots = new Set(resolved.map((p) => p.root));
    for (const d of configDirs.filter((d) => d !== '.')) {
      expect(resolvedRoots, `${d} has a tracked vitest config but resolved no project`).toContain(d);
      expect(zeroRoots, `${d} does not run at testTimeout 0`).toContain(d);
    }
    for (const p of resolved) expect(p.files.length, `${p.name} resolved 0 files: blind, not clean`).toBeGreaterThan(0);
  });

  it('no project vitest runs keeps a positive DEFAULT ceiling while the detector owns hangs', () => {
    const positive = resolved.filter((p) => p.testTimeout !== 0 || p.hookTimeout !== 0);
    expect(
      positive.map((p) => `${p.root} (${p.name}): testTimeout ${p.testTimeout}, hookTimeout ${p.hookTimeout}`),
      'a run root resolved a positive default ceiling. Arm it with withHangDetection ' +
        '(scripts/lib/vitest-hang-armed.mjs), which defaults both to 0.',
    ).toEqual([]);
  });

  it('every test file vitest runs at 0 is free of positive per-test ceilings', () => {
    const offenders: string[] = [];
    for (const f of [...zeroFiles.keys()].sort()) {
      for (const c of findPositiveCeilings(f, readFileSync(join(REPO_ROOT, f), 'utf-8'))) {
        offenders.push(`${f}:${c.line}  ${c.call} ${c.form} = ${c.value}`);
      }
    }
    expect(
      offenders,
      `${offenders.length} positive per-test ceiling(s) in files vitest runs at testTimeout 0. ` +
        'A hang is decided by scripts/lib/hang_watch.mjs; a fixed duration fails a healthy test ' +
        'on a busy host. Remove the ceiling (or, for a unit that legitimately goes silent for ' +
        'longer than the cadence, emit an explicit beat):\n  ' + offenders.join('\n  '),
    ).toEqual([]);
  });
});
