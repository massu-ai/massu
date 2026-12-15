#!/usr/bin/env node
// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Print, for one vitest run root, every project vitest RESOLVES under it, with the
 * per-test and per-hook ceilings it will actually enforce and the test files it will
 * actually run. One JSON document on stdout.
 *
 *   node scripts/lib/vitest-effective-scope.mjs <run-root-dir>
 *
 * Why this exists (plan-2026-09-24-a-hang-is-the-absence-of-events, D-9 amendment
 * 2026-12-06): the per-test ceiling guard chose its scope by READING a config for the
 * text `testTimeout: 0`. From 2026-11-09 `withHangDetection` DEFAULTS both ceilings to 0,
 * so website/ ran at 0 without spelling it, fell outside the guard, and kept 9 per-test
 * ceilings; one failed a push battery under load. A scope read from the spelling is a
 * correlate of the property (G28). This asks vitest itself, so the scope IS the property:
 * the value vitest enforces, over the files vitest runs.
 *
 * Fails CLOSED: any error, a root that resolves no project, or a project that resolves
 * no file exits non-zero. A caller must never see "no files" as "no offenders".
 */
import { pathToFileURL } from 'url';
import { join, resolve, relative } from 'path';

const [rootArg] = process.argv.slice(2);
if (!rootArg) {
  process.stderr.write('usage: vitest-effective-scope.mjs <run-root-dir>\n');
  process.exit(2);
}
const runRoot = resolve(rootArg);
const repoRoot = resolve(join(import.meta.dirname, '..', '..'));

// Resolve vitest from the run root, so a workspace with its own install is honoured.
let node;
try {
  const { createRequire } = await import('module');
  const req = createRequire(join(runRoot, 'package.json'));
  node = await import(pathToFileURL(req.resolve('vitest/node')).href);
} catch (err) {
  process.stderr.write(`cannot load vitest/node from ${runRoot}: ${err?.message ?? err}\n`);
  process.exit(2);
}

let vitest;
try {
  vitest = await node.createVitest('test', { root: runRoot, run: true, watch: false, reporters: [] });
  const specs = await vitest.globTestSpecifications();
  const byProject = new Map();
  for (const spec of specs) {
    const name = spec.project.name || '(root)';
    if (!byProject.has(name)) byProject.set(name, { project: spec.project, files: new Set() });
    byProject.get(name).files.add(relative(repoRoot, spec.moduleId));
  }
  const projects = vitest.projects.map((p) => {
    const name = p.name || '(root)';
    const files = [...(byProject.get(name)?.files ?? [])].sort();
    return {
      name,
      root: relative(repoRoot, p.config.root) || '.',
      testTimeout: p.config.testTimeout,
      hookTimeout: p.config.hookTimeout,
      files,
    };
  });
  if (projects.length === 0) throw new Error(`${runRoot} resolved 0 projects`);
  for (const p of projects) {
    if (p.files.length === 0) throw new Error(`project ${p.name} under ${runRoot} resolved 0 test files`);
  }
  process.stdout.write(JSON.stringify({ runRoot: relative(repoRoot, runRoot) || '.', projects }) + '\n');
} catch (err) {
  process.stderr.write(`vitest-effective-scope: ${err?.stack ?? err}\n`);
  process.exitCode = 2;
} finally {
  await vitest?.close();
}
