// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * scripts/ops/publish-and-verify-release.sh must not call an ACCEPTED-but-not-yet-visible
 * publish a FAIL.
 *
 * It did twice, on the same code path: 2.5.1 (2026-08-10, after a `sleep 2`) and 2.5.3
 * (2026-11-08, after the fix's 90 s deadline expired; the script printed "this is not
 * propagation lag" over a publish that became visible minutes later). A deadline cannot
 * tell "not yet" from "not ever"; this run's own publish status can. So:
 *   accepted + not visible   -> PENDING, exit 3, "do NOT re-publish"
 *   refused  + not visible   -> FAIL, exit 1
 *   --verify-only + absent   -> FAIL, exit 1
 *
 * Driven against a FIXTURE package (version 9.9.9-test) with a stub `npm` first on PATH
 * and npm's registry pointed at a closed local port, so no case can reach the real
 * registry. The stub's resolution is asserted before any case runs.
 *
 * Incident 2026-11-08: a successful publish was reported FAIL, and every publish left the tree dirty.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync, cpSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts/ops/publish-and-verify-release.sh');
const VERSION = '9.9.9-test';

let work: string;
let stubDir: string;

const DECIDING_GATE =
  "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const c=JSON.parse(d).tool_input.command;" +
  "process.exit(c==='echo hello'?0:2);});\n";
let pkgDir: string;
let tgz: string;

const STUB_NPM = `#!/usr/bin/env bash
# Test stub for npm. Answers only what the verifier asks; anything else is an error.
case "$1" in
  whoami)  echo stub-user ;;
  publish)
    [ -n "\${FAKE_NPM_COUNT_DIR:-}" ] && touch "\${FAKE_NPM_COUNT_DIR}/published"
    exit "\${FAKE_NPM_PUBLISH_RC:-0}" ;;
  view)
    if [ "$2" = "@massu/core" ]; then echo 0.0.1; exit 0; fi
    if [ -n "\${FAKE_NPM_VISIBLE:-}" ]; then echo "\${FAKE_NPM_VISIBLE}"; exit 0; fi
    # Visible only once this run's publish has happened: the real 2.6.3 sequence.
    if [ -n "\${FAKE_NPM_VISIBLE_AFTER_PUBLISH:-}" ] && [ -e "\${FAKE_NPM_COUNT_DIR}/published" ]; then
      echo "\${FAKE_NPM_VISIBLE_AFTER_PUBLISH}"; exit 0
    fi
    exit 1 ;;
  pack)
    # Count every fetch, then fail until FAKE_NPM_PACK_OK_ON (1-based) is reached.
    n=$(( $(cat "\${FAKE_NPM_COUNT_DIR}/pack" 2>/dev/null || echo 0) + 1 )); echo "$n" > "\${FAKE_NPM_COUNT_DIR}/pack"
    if [ -n "\${FAKE_NPM_PACK_OK_ON:-}" ] && [ "$n" -ge "\${FAKE_NPM_PACK_OK_ON}" ]; then
      cp "\${FAKE_NPM_TGZ}" ./massu-core-9.9.9-test.tgz; exit 0
    fi
    exit 1 ;;
  install)
    n=$(( $(cat "\${FAKE_NPM_COUNT_DIR}/install" 2>/dev/null || echo 0) + 1 )); echo "$n" > "\${FAKE_NPM_COUNT_DIR}/install"
    exit 1 ;;
  *) echo "stub npm: unexpected '$*'" >&2; exit 99 ;;
esac
`;

function env(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    npm_config_registry: 'http://127.0.0.1:9/',
    MASSU_RELEASE_PKG_DIR: pkgDir,
    MASSU_PUBLISH_VERIFY_DEADLINE_SECS: '0',
    ...extra,
  };
}

function run(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env: env(extra) });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'publish-verdicts-'));
  stubDir = join(work, 'bin');
  pkgDir = join(work, 'pkg');
  mkdirSync(stubDir);
  mkdirSync(join(pkgDir, 'dist', 'hooks'), { recursive: true });
  writeFileSync(join(stubDir, 'npm'), STUB_NPM);
  chmodSync(join(stubDir, 'npm'), 0o755);
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@massu/core', version: VERSION }));
  // A hook that carries the fix's markers, so the local-artifact step passes and the
  // verdict step is what each case exercises.
  writeFileSync(
    join(pkgDir, 'dist', 'hooks', 'h.js'),
    'function f(){ process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "X", additionalContext: "" } })); }\n',
  );
  // A gate that DECIDES, so the pre-publish exit-code check passes: it denies the release
  // script's two must-deny commands and allows its control.
  writeFileSync(join(pkgDir, 'dist', 'hooks', 'pre-tool-use-gate.js'), DECIDING_GATE);
  // The tarball the stub's `npm pack` serves: the same package under npm's `package/` root.
  const stage = join(work, 'stage');
  cpSync(pkgDir, join(stage, 'package'), { recursive: true });
  tgz = join(work, 'served.tgz');
  const t = spawnSync('tar', ['czf', tgz, '-C', stage, 'package'], { encoding: 'utf-8' });
  if (t.status !== 0) throw new Error(`could not build the fixture tarball: ${t.stderr}`);
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A fresh call-count directory per case, so a count is this case's alone. */
function counts(): { dir: string; read: (cmd: string) => number } {
  const dir = mkdtempSync(join(work, 'counts-'));
  return {
    dir,
    read: (cmd) => {
      const f = join(dir, cmd);
      return existsSync(f) ? Number(readFileSync(f, 'utf-8').trim()) : 0;
    },
  };
}

describe('publish-and-verify-release.sh verdicts', () => {
  // 2.6.3 (2026-12-15): visible to `npm view`, then FAIL "could not fetch the published
  // tarball"; a --verify-only run minutes later passed. Visible is not downloadable.
  it('accepted publish, visible, tarball not yet fetchable -> PENDING (exit 3), never FAIL', () => {
    const c = counts();
    const r = run(['--publish'], {
      FAKE_NPM_PUBLISH_RC: '0',
      FAKE_NPM_VISIBLE_AFTER_PUBLISH: VERSION,
      FAKE_NPM_COUNT_DIR: c.dir,
    });
    expect(c.read('pack')).toBeGreaterThanOrEqual(1);
    expect(r.out).toContain('npm publish exited 0');
    expect(r.out).toContain('RESULT: PENDING');
    expect(r.out).toContain('fetching the published tarball');
    expect(r.out).toContain('Do NOT re-publish');
    expect(r.out).not.toContain('RESULT: FAIL');
    expect(r.status).toBe(3);
  });

  it('a tarball fetch that fails once is RETRIED, not reported (fetch count 2, then fetched)', () => {
    const c = counts();
    const r = run(['--publish'], {
      FAKE_NPM_PUBLISH_RC: '0',
      FAKE_NPM_VISIBLE_AFTER_PUBLISH: VERSION,
      FAKE_NPM_COUNT_DIR: c.dir,
      FAKE_NPM_PACK_OK_ON: '2',
      FAKE_NPM_TGZ: tgz,
      // Deadline 1 s, poll 1 s: attempt 1 fails and sleeps once, attempt 2 succeeds; the
      // install then has no time left, so it is tried exactly once.
      MASSU_PUBLISH_VERIFY_DEADLINE_SECS: '1',
      MASSU_PUBLISH_VERIFY_POLL_SECS: '1',
    });
    expect(c.read('pack')).toBe(2);
    expect(r.out).toContain('fetched massu-core-9.9.9-test.tgz');
    expect(r.out).not.toContain('fetching the published tarball');
    // The stub's install never succeeds, so the run ends on the SAME lag rule for the
    // install step: polled to the deadline, then PENDING because the publish was accepted.
    expect(c.read('install')).toBe(1);
    expect(r.out).toContain('installing @massu/core@9.9.9-test');
    expect(r.out).toContain('RESULT: PENDING');
    expect(r.status).toBe(3);
  });

  it('a poll interval of 0 is refused (exit 2), never a loop that cannot reach its deadline', () => {
    const r = run(['--verify-only'], { FAKE_NPM_VISIBLE: VERSION, MASSU_PUBLISH_VERIFY_POLL_SECS: '0' });
    expect(r.out).toContain('must be a whole number >= 1');
    expect(r.status).toBe(2);
  });

  it('--verify-only, visible, tarball never fetchable -> FAIL (exit 1): no accepted publish to wait on', () => {
    const c = counts();
    const r = run(['--verify-only'], { FAKE_NPM_VISIBLE: VERSION, FAKE_NPM_COUNT_DIR: c.dir });
    expect(c.read('pack')).toBeGreaterThanOrEqual(1);
    expect(r.out).toContain('fetching the published tarball failed');
    expect(r.out).toContain('RESULT: FAIL');
    expect(r.out).not.toContain('RESULT: PENDING');
    expect(r.status).toBe(1);
  });

  it('precondition: `npm` resolves to the stub, so no case can reach a real registry', () => {
    const r = spawnSync('bash', ['-c', 'command -v npm'], { encoding: 'utf-8', env: env({}) });
    expect(r.stdout.trim()).toBe(join(stubDir, 'npm'));
  });

  it('accepted publish, not yet visible -> PENDING (exit 3), never FAIL, and says not to re-publish', () => {
    const r = run(['--publish'], { FAKE_NPM_PUBLISH_RC: '0' });
    expect(r.out).toContain('npm publish exited 0');
    expect(r.out).toContain('RESULT: PENDING');
    expect(r.out).toContain('Do NOT re-publish');
    expect(r.out).not.toContain('RESULT: FAIL');
    expect(r.out).not.toContain('not propagation lag');
    expect(r.status).toBe(3);
  });

  it('refused publish, not visible -> FAIL (exit 1) naming the refusal', () => {
    const r = run(['--publish'], { FAKE_NPM_PUBLISH_RC: '1' });
    expect(r.out).toContain('npm publish exited 1');
    expect(r.out).toContain('refused the write');
    expect(r.out).toContain('RESULT: FAIL');
    expect(r.status).toBe(1);
  });

  it('a local gate that does not DENY refuses the publish before npm is asked', () => {
    const gate = join(pkgDir, 'dist', 'hooks', 'pre-tool-use-gate.js');
    writeFileSync(gate, "process.stdin.resume().on('end',()=>process.exit(0));\n");
    try {
      const r = run(['--publish'], { FAKE_NPM_PUBLISH_RC: '0' });
      expect(r.out).toContain('refusing to publish a security gate that does not deny');
      expect(r.out).not.toContain('npm publish exited');
      expect(r.status).toBe(1);
    } finally {
      writeFileSync(gate, DECIDING_GATE);
    }
  });

  it('--verify-only with the version absent -> FAIL (exit 1), not PENDING', () => {
    const r = run(['--verify-only']);
    expect(r.out).toContain('RESULT: FAIL');
    expect(r.out).not.toContain('RESULT: PENDING');
    expect(r.status).toBe(1);
  });
});
