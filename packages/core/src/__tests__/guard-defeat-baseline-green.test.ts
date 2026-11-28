// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/*
 * X-7 of docs/plans/2026-07-26-anti-vacuity-9-unproven-gates.md — a proof against an
 * already-red test proves nothing.
 *
 * `scripts/tests/_run_guard_defeat.py` proves a guard can fail by planting a defect and
 * demanding its test go RED. Until 2026-11-28 only the `dist-artifact` recipe first checked
 * the test was GREEN on the clean tree; the 305 `source-plant` gates and the `shell-gate-script
 * / plant` recipe did not, so a test that was already failing printed "went RED on the planted
 * defect", the same line a working guard prints.
 *
 * This drives the REAL `run()` (it never re-implements it, G15). Only its process boundary is
 * replaced: `sh` answers as the subject would, reading the plant target to decide, and
 * `porcelain` reports a clean tree. Each red case has a genuine twin that must still pass, so
 * a runner that always refuses fails here just as one that never checks does.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(__dirname, '../../../..');
const EXECUTOR_DIR = join(REPO, 'scripts/tests');

// The subject is GREEN until the plant writes PLANTED into the target, unless it is
// declared always-red. Payloads are inert text (G25): nothing here is executed.
const DRIVER = `
import json, os, sys, types
sys.path.insert(0, sys.argv[1])
import _run_guard_defeat as m
repo, reg, gid, always_red = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] == "1"
calls = []
cwds = []
def fake_sh(cmd, cwd, env=None, timeout=1200):
    calls.append(cmd if isinstance(cmd, str) else " ".join(cmd))
    cwds.append(cwd)
    planted = "PLANTED" in open(os.path.join(repo, "target.txt")).read()
    if isinstance(cmd, str):                      # the oracle
        rc = 0 if planted else 1
    else:                                         # the subject: vitest or the gate script
        rc = 1 if (always_red or planted) else 0
    return types.SimpleNamespace(returncode=rc, stdout=b"subject output tail")
m.sh = fake_sh
m.porcelain = lambda r, p: ""
rc = m.run(reg, repo, gid)
print(json.dumps({"rc": rc, "calls": calls, "cwds": cwds, "target": open(os.path.join(repo, "target.txt")).read()}))
`;

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function drive(recipe: 'source-plant' | 'plant', alwaysRed: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'guard-defeat-baseline-'));
  roots.push(root);
  writeFileSync(join(root, 'target.txt'), 'clean\n');
  // the vitest root a source-plant proof runs in is derived from the nearest vitest.config.*
  mkdirSync(join(root, 'pkg'));
  writeFileSync(join(root, 'pkg', 'vitest.config.ts'), '// inert fixture\n');
  const gate =
    recipe === 'source-plant'
      ? { id: 'g', kind: 'vitest-guard', recipe, test: 'pkg/fake.test.ts' }
      : { id: 'g', kind: 'shell-gate-script', recipe, path: 'fake-gate.sh' };
  const reg = join(root, 'registry.json');
  writeFileSync(
    reg,
    JSON.stringify({
      gates: [
        {
          ...gate,
          plant: [{ path: 'target.txt', pattern: '^clean$', replace: 'PLANTED' }],
          oracle: 'oracle-confirms-the-plant',
        },
      ],
    }),
  );
  const r = spawnSync('python3', ['-c', DRIVER, EXECUTOR_DIR, root, reg, 'g', alwaysRed ? '1' : '0'], {
    encoding: 'utf8',
  });
  expect(r.status, `driver crashed:\n${r.stderr}`).toBe(0);
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!) as { rc: number; calls: string[]; cwds: string[]; target: string };
  return { ...out, root, stderr: r.stderr, stdout: r.stdout };
}

describe('_run_guard_defeat.py: every plant recipe checks the subject is green before planting (X-7)', () => {
  it('source-plant: an already-red test FAILS as BASELINE, and the plant is never applied', () => {
    const r = drive('source-plant', true);
    expect(r.rc).toBe(1);
    expect(r.stderr).toContain('BASELINE: test is RED before planting');
    expect(r.stderr).toContain('subject output tail'); // X-3: the tail is printed
    expect(r.stdout).not.toContain('went RED on the planted defect');
    expect(r.calls).toHaveLength(1); // the baseline run, and nothing after it
    expect(r.target).toBe('clean\n');
  });

  it('source-plant: a genuine guard (green, then red under the plant) still proves (negative control)', () => {
    const r = drive('source-plant', false);
    expect(r.rc, r.stderr).toBe(0);
    expect(r.stdout).toContain('went RED on the planted defect');
    expect(r.calls).toHaveLength(3); // baseline, oracle, planted run
    expect(r.target).toBe('clean\n'); // restored
    // both vitest runs happen in the package that owns the test, with the path relative to it
    expect(r.calls[0]).toBe('npx vitest run fake.test.ts');
    expect(r.cwds[0]).toBe(join(r.root, 'pkg'));
    expect(r.cwds[2]).toBe(join(r.root, 'pkg'));
  });

  it('shell-gate-script/plant: an already-red script FAILS as BASELINE, and the plant is never applied', () => {
    const r = drive('plant', true);
    expect(r.rc).toBe(1);
    expect(r.stderr).toContain('BASELINE: script is RED before planting');
    expect(r.calls).toHaveLength(1);
    expect(r.target).toBe('clean\n');
  });

  it('shell-gate-script/plant: a genuine gate still proves (negative control)', () => {
    const r = drive('plant', false);
    expect(r.rc, r.stderr).toBe(0);
    expect(r.stdout).toContain('went RED on the planted defect');
    expect(r.target).toBe('clean\n');
  });

  it('the check lives in ONE helper that both plant recipes call', () => {
    const src = readFileSync(join(EXECUTOR_DIR, '_run_guard_defeat.py'), 'utf8');
    const calls = src.match(/if not baseline_green\(gid,/g) ?? [];
    expect(calls).toHaveLength(2);
    expect(src).toMatch(/^def baseline_green\(/m);
  });
});

// The registry-wide case (every registered vitest proof resolves to its own package) reads
// operator-only files, so it lives in gate-reddening-proof-drift-guard.test.ts.
