// Slice 5 — several real processes export and import at the same time and are killed at the worst
// moments. Whatever happens, every note arrives once, and every withdrawal arrives.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { spawn } from 'child_process';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SRC = join(__dirname, '..');
// argv: <export|import> <database> <home> <where to die, or 'end'>
const WORKER = `
  import { openDatabase } from './db-driver.ts';
  import { initMemorySchema, createSession } from './memory-db.ts';
  import { exportSharedMemories } from './shared-memory-export.ts';
  import { importSharedMemories } from './shared-memory-sync.ts';
  import { LocalFsTransport } from './shared-memory-transport.ts';
  import { readReposRegistry } from './memory-repos-registry.ts';
  const [, , mode, path, home, where] = process.argv;
  const db = openDatabase(path);
  db.pragma('busy_timeout = 10000');
  initMemorySchema(db);
  createSession(db, 'S1');
  const die = () => process.kill(process.pid, 'SIGKILL');
  const tp = new LocalFsTransport(home);
  const at = { staging: 'UPDATE shared_memory_outbound', taking: 'INSERT OR IGNORE INTO shared_memory_pending' }[where];
  if (at) {
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const statement = prepare(sql);
      return sql.trim().startsWith(at) ? { ...statement, run: (...a) => { statement.run(...a); die(); } } : statement;
    };
  }
  const transport = {
    fetchNew: tp.fetchNew.bind(tp),
    publish: async (env) => {
      if (where === 'staged') die();
      await tp.publish(env);
      if (where === 'published') die();
    },
  };
  const opts = { home, nowEpoch: 1752000000 };
  if (mode === 'export') {
    const caps = { maxRecords: 2, maxBytesPerRecord: 16384, maxTotalBytes: 512000 };
    await exportSharedMemories(db, transport, { ...opts, shareEnabled: true, caps });
  } else {
    await importSharedMemories(db, transport, { ...opts, subscribe: readReposRegistry(home).repos.map((r) => r.repo_id) });
  }
`;

describe('exports and imports in real processes', () => {
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'massu-processes-'));
    await build({
      stdin: { contents: WORKER, resolveDir: SRC, loader: 'ts' }, outfile: join(home, 'worker.mjs'),
      bundle: true, platform: 'node', format: 'esm', logLevel: 'error', external: ['better-sqlite3'],
      banner: { js: `import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);` },
    });
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  const work = (mode: string, path: string, where: string): Promise<string> =>
    new Promise((done) => {
      const p = spawn(process.execPath, ['--no-warnings', join(home, 'worker.mjs'), mode, path, home, where], {
        cwd: home, env: { ...process.env, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      p.stderr.on('data', (d) => (err += String(d)));
      p.on('close', (code, signal) => done(signal ?? (code === 0 ? 'ok' : err)));
    });

  it('nothing is lost, repeated or left standing after its withdrawal', async () => {
    const [from, to] = [join(home, 'from.db'), join(home, 'to.db')];
    expect(await work('export', from, 'end')).toBe('ok');
    expect(await work('import', to, 'end')).toBe('ok');
    const db = new Database(from);
    db.pragma('busy_timeout = 10000');
    const add = db.prepare(
      `INSERT INTO observations (session_id, type, title, detail, importance, origin, shareable, created_at, created_at_epoch)
       VALUES ('S1', 'decision', ?, 'body', 3, 'local', 1, 'x', 1)`,
    );
    const endLease = db.prepare(`UPDATE memory_meta SET value = '1:1' WHERE key = 'shared_export_lease'`);
    const all: string[] = [];
    const withdrawn = new Set<string>();
    const deaths: string[] = [];

    for (const where of ['staging', 'staged', 'published', 'taking', 'staged', 'published']) {
      for (let i = 0; i < 5; i++) {
        all.push(`n${String(all.length).padStart(2, '0')}`);
        add.run(all.at(-1));
      }
      withdrawn.add(all[deaths.length * 4]);
      db.prepare(`UPDATE observations SET expired_at = 'x', importance = 5 WHERE title = ?`).run(all[deaths.length * 4]);
      endLease.run();
      const mode = where === 'taking' ? 'import' : 'export';
      if (mode === 'import') await work('export', from, 'end');
      deaths.push(await work(mode, mode === 'import' ? to : from, where));
      endLease.run(); // the lease of the dead process has run out, and two go on at once
      const rest = await Promise.all([work('export', from, 'end'), work('import', to, 'end'), work('export', from, 'end'), work('import', to, 'end')]);
      expect(rest).toEqual(['ok', 'ok', 'ok', 'ok']);
    }
    expect(deaths).toEqual(Array(6).fill('SIGKILL')); // each one did stop where it was meant to
    endLease.run();
    await work('export', from, 'end');
    await work('import', to, 'end');
    db.close();

    const reader = new Database(to);
    const rows = reader.prepare(`SELECT json_extract(record_json, '$.title') AS t, expired_at_epoch AS e FROM shared_memory_pending ORDER BY t LIMIT 1000`)
      .all() as Array<{ t: string; e: number | null }>;
    reader.close();
    expect(rows.map((r) => r.t)).toEqual(all);
    expect(rows.filter((r) => r.e !== null).map((r) => r.t)).toEqual([...withdrawn].sort());
    const outbox = join(home, '.massu', 'shared', 'outbox');
    const numbers = readdirSync(join(outbox, readdirSync(outbox)[0])).map((f) => Number(f.slice(0, 16)));
    expect(new Set(numbers).size).toBe(numbers.length);
  });
});
