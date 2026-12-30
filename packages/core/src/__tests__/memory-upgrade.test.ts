// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * The upgrade copies the whole memory database, so it must never run inside a hook, which is
 * stopped after 5 to 15 seconds. These run the COMPILED hook the way Claude Code does.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import { resetConfig } from '../config.ts';
import { backupFolderName } from '../lib/backup-folder.ts';
import { createSession, getMemoryDb, initMemorySchema, MEMORY_SCHEMA_VERSION } from '../memory-db.ts';

const CLI = resolve(__dirname, '../../dist/cli.js');
let project: string;
let backups: string;
let dbPath: string;

function read<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const version = () => read((db) => db.pragma('user_version', { simple: true }) as number);
const copies = () => {
  const dir = join(backups, backupFolderName(project));
  return existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('.') && f !== 'project.json') : [];
};

const failureLog = () => join(project, 'failures.jsonl');
const failures = () => (existsSync(failureLog()) ? readFileSync(failureLog(), 'utf-8').trim().split('\n') : []);

function run(args: string[], input = '', env: Record<string, string> = {}): ReturnType<typeof spawnSync> {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: project,
    input,
    encoding: 'utf-8',
    // Ends a command that never finishes. It has to be SIGKILL: proper-lockfile loads signal-exit,
    // which catches SIGTERM and SIGXCPU (`ulimit -t`), and a busy process never gets to its handler.
    // The upgrade a hook starts is detached, so this does not reach that one.
    timeout: 120_000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      HOME: join(project, 'home'),
      MASSU_DB_BACKUPS_DIR: backups,
      MASSU_HOOK_FAILURE_LOG: failureLog(),
      ...env,
    },
  });
  if (result.error) throw result.error; // a command that had to be stopped is never a pass
  return result;
}
const toolUse = JSON.stringify({
  session_id: 'upgrade', transcript_path: '', cwd: '', hook_event_name: 'PostToolUse',
  tool_name: 'Read', tool_input: { file_path: 'a.ts' }, tool_response: 'ok',
});

/** The background process is not ours to await, so wait for what it produces. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 50));
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), 'massu-upgrade-')));
  backups = join(project, 'backups');
  dbPath = join(project, '.massu', 'memory.db');
  mkdirSync(join(project, '.massu'));
  mkdirSync(join(project, 'home'));
  writeFileSync(
    join(project, 'massu.config.yaml'),
    'project:\n  name: upgrade\nframework:\n  type: typescript\n  router: none\n  orm: none\n  ui: none\n' +
      'paths:\n  source: src\ntoolPrefix: massu\ndomains: []\nrules: []\n',
  );
  read((db) => {
    db.pragma('journal_mode = WAL');
    initMemorySchema(db);
    createSession(db, 'before');
    db.exec('DROP TABLE session_cost_days');
    db.pragma('user_version = 2');
  });
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

describe('a process that is marked as a hook', () => {
  it('leaves the copy and the upgrade alone, and says so when nobody else can do them', () => {
    // Run from source there is no cli.js to hand the work to, so whatever happens here was done
    // by this process. (Through the bundle, a finished upgrade could be either process's work.)
    const cwd = process.cwd();
    const saved = { ...process.env };
    const log = join(project, 'failures.jsonl');
    process.chdir(project);
    process.env.MASSU_DB_BACKUPS_DIR = backups;
    process.env.MASSU_HOOK_FAILURE_LOG = log;
    process.env.MASSU_HOOK_RUNTIME = '1';
    resetConfig();
    try {
      getMemoryDb().close();
      expect(version()).toBe(2);
      expect(copies()).toEqual([]);
      expect(readFileSync(log, 'utf-8')).toContain('memory-upgrade:spawn');

      delete process.env.MASSU_HOOK_RUNTIME; // control: any other process does upgrade
      getMemoryDb().close();
      expect(version()).toBe(MEMORY_SCHEMA_VERSION);
      expect(copies()).toHaveLength(1);
    } finally {
      process.env = saved;
      process.chdir(cwd);
      resetConfig();
    }
  });
});

// `dist` is absent from the public mirror by design, as in memory-recall-hook.test.ts.
describe.skipIf(!existsSync(CLI))('memory database upgrade', () => {
  it.each([
    ['this version', () => backupFolderName(project)],
    ['a version before 2.8.1', () => basename(project)],
  ])('a hook makes no copy itself: while %s holds the lock it still records, and nothing is copied', (_, folder) => {
    mkdirSync(join(backups, folder()), { recursive: true });
    const holder = new Database(join(backups, folder(), '.memory.lock'));
    holder.exec('BEGIN IMMEDIATE');
    try {
      expect(run(['hook-runner', 'post-tool-use'], toolUse).status).toBe(0);
      expect(version()).toBe(2);
      expect(copies()).toEqual([]);
      expect(read((db) => db.prepare("SELECT 1 FROM sessions WHERE session_id = 'upgrade'").get())).toBeDefined();
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
  });

  it('a hook hands the upgrade to a separate process, which copies first and then upgrades', async () => {
    expect(run(['hook-runner', 'post-tool-use'], toolUse).status).toBe(0);
    await until(() => version() === MEMORY_SCHEMA_VERSION);
    expect(copies()).toHaveLength(1);
    const copy = new Database(join(backups, backupFolderName(project), copies()[0]), { readonly: true });
    try {
      expect(copy.pragma('user_version', { simple: true })).toBe(2);
      expect(copy.prepare("SELECT 1 FROM sessions WHERE session_id = 'before'").get()).toBeDefined();
    } finally {
      copy.close();
    }
  });

  it('`massu db migrate` does it on request, and does nothing the second time', () => {
    expect(run(['db', 'migrate']).stdout).toContain('up to date');
    expect(version()).toBe(MEMORY_SCHEMA_VERSION);
    expect(copies()).toHaveLength(1);
    run(['db', 'migrate']);
    expect(copies()).toHaveLength(1);
  });

  it('when no copy can be made it says so once per problem, and still upgrades', () => {
    // Recording a failure used to open the database, find the old layout and start over.
    writeFileSync(join(project, 'blocked'), 'a file where the backup folder should go');
    run(['db', 'migrate'], '', { MASSU_DB_BACKUPS_DIR: join(project, 'blocked', 'backups') });
    expect(version()).toBe(MEMORY_SCHEMA_VERSION);
    expect(failures().map((l) => (JSON.parse(l) as { hook: string }).hook)).toEqual([
      'memory-db:upgrade-lock',
      'memory-db:pre-ddl-backup',
    ]);
    // Positive control: the third channel, the one that opens the database, did run.
    expect(read((db) => db.prepare('SELECT COUNT(*) AS n FROM hook_health').get())).toEqual({ n: 2 });
  });

  it('a database from a newer massu is used as it is: not copied, not stamped, not changed', () => {
    const layout = () => read((db) => db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all());
    read((db) => db.pragma(`user_version = ${MEMORY_SCHEMA_VERSION + 1}`));
    const before = layout(); // it lacks a table this version would create
    expect(run(['db', 'migrate']).status).toBe(0);
    expect(run(['hook-runner', 'post-tool-use'], toolUse).status).toBe(0);
    expect(read((db) => db.prepare("SELECT 1 FROM sessions WHERE session_id = 'upgrade'").get())).toBeDefined();
    expect(layout()).toEqual(before);

    // Even a layout this version cannot work with: the hook fails, and recording that changes nothing.
    read((db) => db.exec('ALTER TABLE sessions RENAME TO sessions_newer'));
    const renamed = layout();
    expect(run(['hook-runner', 'post-tool-use'], toolUse).status).toBe(0);
    expect(failures().length).toBeGreaterThan(0);
    expect(read((db) => db.prepare('SELECT COUNT(*) AS n FROM hook_health').get())).toEqual({ n: failures().length });
    expect(layout()).toEqual(renamed);
    expect(version()).toBe(MEMORY_SCHEMA_VERSION + 1);
    expect(copies()).toEqual([]);
  });
});
