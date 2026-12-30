// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * `massu doctor` — Installation health check.
 *
 * Verifies all components of a Massu AI installation are working:
 * 1. massu.config.yaml exists and parses correctly
 * 2. .mcp.json has massu entry
 * 3. .claude/settings.json OR settings.local.json has hooks config (Claude Code reads both)
 * 4. All compiled hook files exist (count sourced from lib/hook-registry.ts SoT)
 * 5. Knowledge DB exists (.massu/memory.db)
 * 6. Memory directory exists (~/.claude/projects/.../memory/)
 * 7. Shell hooks wired in settings.json or settings.local.json
 * 8. better-sqlite3 native module loads
 * 9. Node.js version >= 18
 * 10. Git repository detected
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml } from 'yaml';
import { getConfig, getResolvedPaths, getResolvedApiKeySource } from '../config.ts';
import { getCurrentTier, getLicenseInfo, type ToolTier, type LicenseValidationOutcome } from '../license.ts';
import { apiKeySourceLabel, type ApiKeySource } from '../credentials.ts';
import { readSettingsAtPath } from '../lib/settings-local.ts';
import { getExpectedHookFiles } from '../lib/hook-registry.ts';
import { probeMemoryDbUsable, resolveDbEngine, NATIVE_DB_REMEDY } from '../db-driver.ts';
import { checkNodeVersion as checkNodeFloor, MIN_NODE_MAJOR, MIN_NODE_MINOR } from '../preflight.ts';
import { resolveHookFile } from './hook-runner.ts';
import { formatInspection, runMemoryRepair, type RepairIo } from './memory-repair-cli.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ============================================================
// Types
// ============================================================

interface CheckResult {
  name: string;
  status: 'pass' | 'fail' | 'warn';
  detail: string;
}

// ============================================================
// Hook Files
// ============================================================

// P-H001 (plan-stage-c-high-batch): drift-fix. EXPECTED_HOOKS now consumes
// the lib/hook-registry.ts SoT; the registry-parity drift-guard test asserts
// this list matches `src/hooks/*.ts` AND `buildHooksConfig()`. Previously
// a hand-maintained list of 11 entries silently drifted from the 16 hooks
// actually registered by installHooks(), letting hook files go missing
// without doctor noticing.
const EXPECTED_HOOKS: readonly string[] = getExpectedHookFiles();

// ============================================================
// Individual Checks
// ============================================================

function checkConfig(projectRoot: string): CheckResult {
  const configPath = resolve(projectRoot, 'massu.config.yaml');
  if (!existsSync(configPath)) {
    return { name: 'Configuration', status: 'fail', detail: 'massu.config.yaml not found. Run: npx massu init' };
  }

  try {
    const content = readFileSync(configPath, 'utf-8');
    // pattern-scanner-allow: yaml-parse — reason: `massu doctor` config-integrity diagnostic; runs BEFORE getConfig() to verify the file is well-formed YAML so the user sees a parse error here, not a Zod-validation surprise downstream.
    const parsed = parseYaml(content);
    if (!parsed || typeof parsed !== 'object') {
      return { name: 'Configuration', status: 'fail', detail: 'massu.config.yaml is empty or invalid YAML' };
    }
    return { name: 'Configuration', status: 'pass', detail: 'massu.config.yaml found and valid' };
  } catch (err) {
    return { name: 'Configuration', status: 'fail', detail: `massu.config.yaml parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function checkMcpServer(projectRoot: string): CheckResult {
  const mcpPath = getResolvedPaths().mcpJsonPath;
  if (!existsSync(mcpPath)) {
    return { name: 'MCP Server', status: 'fail', detail: '.mcp.json not found. Run: npx massu init' };
  }

  try {
    const content = JSON.parse(readFileSync(mcpPath, 'utf-8'));
    const servers = content.mcpServers ?? {};
    if (!servers.massu) {
      return { name: 'MCP Server', status: 'fail', detail: 'massu not registered in .mcp.json. Run: npx massu init' };
    }
    return { name: 'MCP Server', status: 'pass', detail: 'Registered in .mcp.json' };
  } catch (err) {
    return { name: 'MCP Server', status: 'fail', detail: `.mcp.json parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// Hooks may live in the COMMITTED `.claude/settings.json` (project, version-controlled)
// OR the local `.claude/settings.local.json` — Claude Code reads/merges BOTH. doctor must
// recognize either, else a repo that commits its hooks in settings.json (the norm for a
// governance config) falsely reads as "no hooks configured". Returns the existing sources
// with their parsed `hooks` object (throws propagate to the caller's try/catch).
function readHookSources(): Array<{ label: string; hooks: Record<string, unknown> | undefined }> {
  const { settingsPath, settingsLocalPath } = getResolvedPaths();
  const out: Array<{ label: string; hooks: Record<string, unknown> | undefined }> = [];
  for (const [label, p] of [['settings.json', settingsPath], ['settings.local.json', settingsLocalPath]] as const) {
    if (!existsSync(p)) continue;
    const content = readSettingsAtPath(p);
    out.push({ label, hooks: content.hooks as Record<string, unknown> | undefined });
  }
  return out;
}

export function checkHooksConfig(_projectRoot: string): CheckResult {
  const sources = readHookSources();
  if (sources.length === 0) {
    return { name: 'Hooks Config', status: 'fail', detail: '.claude/settings.json or settings.local.json not found. Run: npx massu init' };
  }

  try {
    // Count configured hooks across BOTH settings files (union — Claude Code merges them).
    let hookCount = 0;
    const from: string[] = [];
    for (const { label, hooks } of sources) {
      if (!hooks) continue;
      let n = 0;
      for (const groups of Object.values(hooks)) {
        if (Array.isArray(groups)) {
          for (const group of groups) {
            const g = group as { hooks?: unknown[] };
            if (Array.isArray(g.hooks)) n += g.hooks.length;
          }
        }
      }
      if (n > 0) { hookCount += n; from.push(label); }
    }

    if (hookCount === 0) {
      return { name: 'Hooks Config', status: 'fail', detail: 'No hooks configured. Run: npx massu install-hooks' };
    }

    return { name: 'Hooks Config', status: 'pass', detail: `${hookCount} hooks configured (${from.join(' + ')})` };
  } catch (err) {
    return { name: 'Hooks Config', status: 'fail', detail: `settings parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function checkHookFiles(projectRoot: string): CheckResult {
  // Check node_modules path first
  const nodeModulesHooksDir = resolve(projectRoot, 'node_modules/@massu/core/dist/hooks');
  let hooksDir = nodeModulesHooksDir;

  if (!existsSync(nodeModulesHooksDir)) {
    // Check relative to this file (development mode)
    const devHooksDir = resolve(__dirname, '../../dist/hooks');
    if (existsSync(devHooksDir)) {
      hooksDir = devHooksDir;
    } else {
      return { name: 'Hook Files', status: 'fail', detail: 'Compiled hooks not found. Run: npm install @massu/core' };
    }
  }

  const missing: string[] = [];
  for (const hookFile of EXPECTED_HOOKS) {
    if (!existsSync(resolve(hooksDir, hookFile))) {
      missing.push(hookFile);
    }
  }

  if (missing.length > 0) {
    return { name: 'Hook Files', status: 'fail', detail: `Missing hooks: ${missing.join(', ')}` };
  }

  return { name: 'Hook Files', status: 'pass', detail: `${EXPECTED_HOOKS.length}/${EXPECTED_HOOKS.length} compiled hooks present` };
}

/**
 * L4 (CR-70) — TRUTHFUL HOOK HEALTH. `checkHooksConfig` / `checkHookFiles` only prove hooks
 * are CONFIGURED and their files EXIST; neither proves a hook can EXECUTE (gap G-3, incident
 * 2026-07-22-native-abi-hooks-bare-node-launch — a hook that crashes at load with
 * ERR_DLOPEN_FAILED read as green). This runs a real canary hook end-to-end under the current
 * Node and reports RED on any RUNTIME failure — extending CR-65's truthful-doctor from
 * DB-construct (probeMemoryDbUsable) to hook execution.
 *
 * R-4 (no side effects on real memory): the canary runs in a throwaway temp cwd with the real
 * massu.config.yaml copied in (so config resolves and any writes derive under the temp root),
 * MASSU_HOOK_RUNTIME=1 (so the SSOT loader never self-heals here), and a benign SessionStart
 * event on stdin.
 *
 * Testable seam: `opts.hookFile` / `opts.node` let the drift-guard force a broken (non-zero)
 * or healthy (exit 0) canary without depending on the real hooks.
 */
export async function checkHookExecution(
  projectRoot: string,
  opts: { hookFile?: string; node?: string; timeoutMs?: number; event?: string } = {},
): Promise<CheckResult> {
  const { spawnSync } = await import('child_process');
  const { mkdtempSync, copyFileSync, rmSync } = await import('fs');
  const { tmpdir } = await import('os');

  const node = opts.node ?? process.execPath;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const event =
    opts.event ?? JSON.stringify({ hook_event_name: 'SessionStart', source: 'massu-doctor-canary' });

  let hookFile: string;
  try {
    hookFile = opts.hookFile ?? resolveHookFile('session-start');
  } catch (err) {
    return {
      name: 'Hook Runtime',
      status: 'fail',
      detail: `Canary hook file unresolved: ${err instanceof Error ? err.message : String(err)}. Re-run: npx -y @massu/core init`,
    };
  }

  const tmpCwd = mkdtempSync(resolve(tmpdir(), 'massu-hook-canary-'));
  try {
    const realConfig = resolve(projectRoot, 'massu.config.yaml');
    if (existsSync(realConfig)) {
      try {
        copyFileSync(realConfig, resolve(tmpCwd, 'massu.config.yaml'));
      } catch {
        // SWALLOW-OK: config copy is best-effort isolation; a resilient hook exits 0 without it.
      }
    }

    const res = spawnSync(node, [hookFile], {
      input: event,
      cwd: tmpCwd,
      timeout: timeoutMs,
      encoding: 'utf-8',
      env: { ...process.env, MASSU_HOOK_RUNTIME: '1' },
    });

    if (res.error) {
      const killed = (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? ' (timed out)' : '';
      return {
        name: 'Hook Runtime',
        status: 'fail',
        detail: `Canary hook did not run under Node ${process.version}${killed}: ${res.error.message}. Hooks would crash at runtime — upgrade Node to >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0.`,
      };
    }
    if (res.status !== 0) {
      const tail = (res.stderr || '').trim().split('\n').slice(-2).join(' ');
      return {
        name: 'Hook Runtime',
        status: 'fail',
        detail: `Canary hook exited ${res.status ?? 'null'} under Node ${process.version} — a configured hook FAILS at runtime.${tail ? ` ${tail}` : ''}`,
      };
    }
    return {
      name: 'Hook Runtime',
      status: 'pass',
      detail: `Canary hook executes (exit 0) under Node ${process.version}`,
    };
  } finally {
    try {
      rmSync(tmpCwd, { recursive: true, force: true });
    } catch {
      // SWALLOW-OK: temp-dir cleanup; the OS reclaims tmpdir regardless.
    }
  }
}

export async function checkNativeModules(): Promise<CheckResult> {
  // TRUTHFUL DOCTOR (bug #2, incident 2026-07-12): the old check merely imported the
  // engine module, which loads only the JS wrapper — the native dlopen is LAZY (fires
  // inside the Database constructor), so it reported "loads correctly" while a real DB
  // touch died. The shared probe actually CONSTRUCTS a DB and runs `SELECT 1`, the same
  // probe `server.ts` startup uses, so a green doctor can never again coexist with a
  // dead `consolidate`. Report-only (selfHeal:false) — a health check tells the truth,
  // it does not rebuild.
  //
  // LAYER 2 (CR-69): the default engine is Node's built-in `node:sqlite` — native-free,
  // no ABI to mismatch. `better-sqlite3` is only the opt-in fallback. Report the ACTIVE
  // engine truthfully (never claim "better-sqlite3" when node:sqlite is live).
  const engine = resolveDbEngine();
  const engineLabel =
    engine === 'better-sqlite3'
      ? 'better-sqlite3 (native fallback)'
      : 'node:sqlite (native-free, Node built-in)';
  const memoryDbPath = getResolvedPaths().memoryDbPath;
  const verdict = probeMemoryDbUsable({ dbPath: memoryDbPath, selfHeal: false });
  if (verdict.ok) {
    return { name: 'Database Engine', status: 'pass', detail: `${engineLabel} constructs a DB and SELECT 1 succeeds` };
  }
  const because = verdict.detail ? ` (${verdict.detail})` : '';
  return {
    name: 'Database Engine',
    status: 'fail',
    detail: `${engineLabel} unusable — ${verdict.reason}${because}. ${verdict.remedy ?? NATIVE_DB_REMEDY}`,
  };
}

function checkNodeVersion(): CheckResult {
  // Layer 2 floor (CR-69): node:sqlite becomes FTS5-capable + isTransaction-capable only
  // from v22.16.0 (the true product floor — see lib/node-floor.ts for the full capability
  // rationale, and docs/plans/2026-07-23-node-sqlite-fts5-floor-correction.md).
  // The floor is a SINGLE SoT in preflight.ts (MIN_NODE_MAJOR/MINOR + checkNodeVersion);
  // reuse it here — a second hardcoded copy is exactly the CR-59 one-SoT drift class.
  const version = process.versions.node;
  const floor = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;

  if (checkNodeFloor().ok) {
    return { name: 'Node.js', status: 'pass', detail: `v${version} (>= ${floor} required for node:sqlite)` };
  }

  return { name: 'Node.js', status: 'fail', detail: `v${version} — Node.js >= ${floor} is required (node:sqlite engine)` };
}

async function checkGitRepo(projectRoot: string): Promise<CheckResult> {
  const gitDir = resolve(projectRoot, '.git');
  if (!existsSync(gitDir)) {
    return { name: 'Git Repository', status: 'warn', detail: 'Not a git repository (optional but recommended)' };
  }

  try {
    const { spawnSync } = await import('child_process');
    const result = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf-8',
      timeout: 5000,
      cwd: projectRoot,
    });
    const branch = result.stdout?.trim() ?? 'unknown';
    return { name: 'Git Repository', status: 'pass', detail: `Detected (branch: ${branch})` };
  } catch {
    return { name: 'Git Repository', status: 'pass', detail: 'Detected' };
  }
}

function checkKnowledgeDb(projectRoot: string): CheckResult {
  // Knowledge DB is the memory DB
  const knowledgeDbPath = getResolvedPaths().memoryDbPath;
  if (!existsSync(knowledgeDbPath)) {
    return {
      name: 'Knowledge DB',
      status: 'warn',
      detail: '.massu/memory.db not found (will auto-create on first session)',
    };
  }
  return { name: 'Knowledge DB', status: 'pass', detail: '.massu/memory.db exists' };
}

/**
 * P8-008: whether the memory database would benefit from `massu doctor --fix` — free pages
 * it is holding, the old auto_vacuum mode, or duplicate session summaries. Read-only, and a
 * WARN at most: a database that needs repair still works.
 */
export function checkMemoryDatabase(memoryDbPath: string = getResolvedPaths().memoryDbPath): CheckResult {
  const name = 'Memory database';
  if (!existsSync(memoryDbPath)) return { name, status: 'pass', detail: 'not created yet (nothing to repair)' };
  const r = formatInspection(memoryDbPath);
  if (!r.ok) return { name, status: 'warn', detail: r.text };
  return r.needsRepair
    ? { name, status: 'warn', detail: `${r.text.replace(' — repair available: massu memory repair', '')} — run: massu doctor --fix` }
    : { name, status: 'pass', detail: r.text };
}

function checkMemoryDir(_projectRoot: string): CheckResult {
  // Memory dir: ~/.claude/projects/-<encoded-root>/memory/ (resolved via config)
  const memoryDir = getResolvedPaths().memoryDir;
  if (!existsSync(memoryDir)) {
    return {
      name: 'Memory Directory',
      status: 'warn',
      detail: 'Memory directory not found. Run: npx massu init',
    };
  }
  return { name: 'Memory Directory', status: 'pass', detail: `Memory directory exists` };
}

export function checkShellHooksWired(_projectRoot: string): CheckResult {
  // Lifecycle hooks (SessionStart / PreToolUse) may be wired in the committed settings.json
  // OR settings.local.json — Claude Code reads both. Recognize either (see readHookSources).
  const sources = readHookSources();
  if (sources.length === 0) {
    return {
      name: 'Shell Hooks',
      status: 'fail',
      detail: 'settings.json / settings.local.json not found. Run: npx massu install-hooks',
    };
  }

  try {
    let hasSessionStart = false;
    let hasPreToolUse = false;
    for (const { hooks } of sources) {
      const h = (hooks ?? {}) as Record<string, unknown>;
      if (Array.isArray(h.SessionStart) && h.SessionStart.length > 0) hasSessionStart = true;
      if (Array.isArray(h.PreToolUse) && h.PreToolUse.length > 0) hasPreToolUse = true;
    }
    if (!hasSessionStart && !hasPreToolUse) {
      return {
        name: 'Shell Hooks',
        status: 'fail',
        detail: 'No lifecycle hooks wired. Run: npx massu install-hooks',
      };
    }
    return { name: 'Shell Hooks', status: 'pass', detail: 'Lifecycle hooks wired (settings.json / settings.local.json)' };
  } catch (err) {
    return {
      name: 'Shell Hooks',
      status: 'fail',
      detail: `settings parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Pure formatter for the License check line (CR-59). Reports the resolved tier
 * AND the key source, and — critically — distinguishes "no key anywhere" from
 * "a key IS present but did not validate to a paid tier". The pre-CR-59 code
 * printed the same Free/no-key line in BOTH cases, hiding the fact that a key
 * was set (the reproduced dogfooding bug). Exported for unit testing all four
 * branches without a live license server.
 */
export function formatLicenseCheck(input: {
  source: ApiKeySource;
  tier: ToolTier;
  validUntil: string;
  outcome?: LicenseValidationOutcome;
}): CheckResult {
  const { source, tier, validUntil, outcome } = input;

  // No key anywhere → genuinely Free.
  if (source === 'none') {
    return { name: 'License', status: 'pass', detail: 'Free (no API key configured)' };
  }

  const label = apiKeySourceLabel(source);

  // Key present AND resolved to a paid tier → report tier + source.
  if (tier !== 'free') {
    const cap = tier.charAt(0).toUpperCase() + tier.slice(1);
    const until = validUntil ? `, valid until ${validUntil}` : '';
    return { name: 'License', status: 'pass', detail: `${cap} (via ${label}${until})` };
  }

  // Key present but Free. P2-003: a server error / unreachable server is NOT a
  // Free determination — the tier is UNKNOWN. Never report it as Free.
  if (outcome === 'key_refused') {
    return {
      name: 'License',
      status: 'fail',
      detail: `The Massu cloud refused this API key (key present via ${label}): it was cancelled, expired or mistyped. Nothing is uploaded until you replace it: create a key at https://massu.ai/dashboard/settings, then run: massu login`,
    };
  }
  if (outcome === 'server_error') {
    return {
      name: 'License',
      status: 'warn',
      detail: `Could not validate — license server error (tier UNKNOWN; key present via ${label}). Not a Free downgrade; retries automatically.`,
    };
  }
  if (outcome === 'network_error' || outcome === 'no_endpoint') {
    return {
      name: 'License',
      status: 'warn',
      detail: `Could not reach license server (tier UNKNOWN; key present via ${label}). Not a Free downgrade; retries automatically.`,
    };
  }

  // Key present and authoritatively resolved to Free (validated/rejected/cache)
  // → WARN (do not pretend no key is set; the key may be wrong or unsubscribed).
  return {
    name: 'License',
    status: 'warn',
    detail: `Free — key present via ${label} but validated to Free (check key / subscription)`,
  };
}

async function checkLicenseStatus(): Promise<CheckResult> {
  try {
    const source = getResolvedApiKeySource();
    const tier = await getCurrentTier();
    const info = await getLicenseInfo();
    return formatLicenseCheck({ source, tier, validUntil: info.validUntil, outcome: info.outcome });
  } catch (err) {
    return {
      name: 'License',
      status: 'warn',
      detail: `Could not check license: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Secrets-hygiene check (CR-59): warn when the API key was resolved from an
 * explicit `cloud.apiKey` literal in massu.config.yaml AND that file is
 * git-TRACKED (i.e. the secret is committed). Steers customers toward the
 * git-safe env / `massu login` paths. Returns `null` (no row) when the key
 * came from a non-committed source or the tracked-status probe is inconclusive.
 *
 * Tracked-status test: `git ls-files --error-unmatch massu.config.yaml`
 * (exit 0 ⇒ tracked). NOT `git check-ignore`, which tests IGNORE status, not
 * TRACKED status.
 */
async function checkApiKeyHygiene(projectRoot: string): Promise<CheckResult | null> {
  if (getResolvedApiKeySource() !== 'config') return null;
  try {
    const { spawnSync } = await import('child_process');
    const res = spawnSync('git', ['ls-files', '--error-unmatch', 'massu.config.yaml'], {
      cwd: projectRoot,
      timeout: 5000,
      encoding: 'utf-8',
    });
    if (res.status === 0) {
      return {
        name: 'API Key Hygiene',
        status: 'warn',
        detail:
          "API key is committed in massu.config.yaml — move it to the MASSU_API_KEY env var or 'massu login' (~/.massu/credentials)",
      };
    }
  } catch {
    /* non-git / probe error → no false alarm */
  }
  return null;
}

function checkPythonHealth(projectRoot: string): CheckResult | null {
  const config = getConfig();
  if (!config.python?.root) return null;

  const pythonRoot = resolve(projectRoot, config.python.root);
  if (!existsSync(pythonRoot)) {
    return {
      name: 'Python',
      status: 'fail',
      detail: `Python root directory not found: ${config.python.root}`,
    };
  }

  // Count .py files recursively (shallow scan for performance)
  let pyFileCount = 0;
  let routeCount = 0;
  let modelCount = 0;
  const initPyMissing: string[] = [];

  function scanDir(dir: string, depth: number): void {
    if (depth > 5) return;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const excludeDirs = config.python?.exclude_dirs || ['__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache'];
          if (!excludeDirs.includes(entry.name)) {
            const subdir = resolve(dir, entry.name);
            // Check for __init__.py in package directories
            if (depth <= 2 && !existsSync(resolve(subdir, '__init__.py'))) {
              // Only flag directories that contain .py files
              try {
                const subEntries = readdirSync(subdir);
                if (subEntries.some(f => f.endsWith('.py') && f !== '__init__.py')) {
                  initPyMissing.push(entry.name);
                }
              } catch { /* skip */ }
            }
            scanDir(subdir, depth + 1);
          }
        } else if (entry.name.endsWith('.py')) {
          pyFileCount++;
          // Rough heuristic for routes and models
          if (entry.name === 'routes.py' || entry.name === 'router.py' || entry.name === 'endpoints.py') {
            routeCount++;
          }
          if (entry.name === 'models.py' || entry.name === 'model.py' || entry.name === 'schemas.py') {
            modelCount++;
          }
        }
      }
    } catch { /* skip unreadable dirs */ }
  }

  scanDir(pythonRoot, 0);

  if (pyFileCount === 0) {
    return {
      name: 'Python',
      status: 'warn',
      detail: `Python root ${config.python.root} exists but no .py files found`,
    };
  }

  const parts: string[] = [`${pyFileCount} .py files`];
  if (routeCount > 0) parts.push(`${routeCount} route files`);
  if (modelCount > 0) parts.push(`${modelCount} model files`);
  if (initPyMissing.length > 0) {
    parts.push(`missing __init__.py: ${initPyMissing.slice(0, 3).join(', ')}${initPyMissing.length > 3 ? '...' : ''}`);
    return {
      name: 'Python',
      status: 'warn',
      detail: parts.join(', '),
    };
  }

  return {
    name: 'Python',
    status: 'pass',
    detail: parts.join(', '),
  };
}

// ============================================================
// Main Doctor Flow
// ============================================================

export interface DoctorFlags {
  fix: boolean;
  yes: boolean;
  dryRun: boolean;
}

/** Parse `massu doctor` flags. Unknown flags are an error, so a typo cannot silently skip --fix. */
export function parseDoctorArgs(argv: string[]): DoctorFlags | { error: string } {
  const f: DoctorFlags = { fix: false, yes: false, dryRun: false };
  for (const a of argv) {
    if (a === '--fix') f.fix = true;
    else if (a === '--yes') f.yes = true;
    else if (a === '--dry-run') f.dryRun = true;
    else return { error: `unknown argument: ${a}` };
  }
  if ((f.yes || f.dryRun) && !f.fix) return { error: '--yes and --dry-run apply to --fix only' };
  return f;
}

export async function runDoctor(argv: string[] = [], io: RepairIo = {}): Promise<void> {
  const parsed = parseDoctorArgs(argv);
  if ('error' in parsed) {
    console.error(`massu doctor: ${parsed.error}\nUsage: massu doctor [--fix [--dry-run] [--yes]]`);
    process.exit(2);
    return;
  }
  const projectRoot = process.cwd();

  console.log('');
  console.log('Massu AI Health Check');
  console.log('=====================');
  console.log('');

  const checks: CheckResult[] = [
    checkConfig(projectRoot),
    checkMcpServer(projectRoot),
    checkHooksConfig(projectRoot),
    checkHookFiles(projectRoot),
    await checkHookExecution(projectRoot),
    checkKnowledgeDb(projectRoot),
    checkMemoryDir(projectRoot),
    checkMemoryDatabase(),
    checkShellHooksWired(projectRoot),
    await checkNativeModules(),
    checkNodeVersion(),
    await checkGitRepo(projectRoot),
    await checkLicenseStatus(),
  ];

  // Add Python health check if configured
  const pythonCheck = checkPythonHealth(projectRoot);
  if (pythonCheck) checks.push(pythonCheck);

  // Secrets-hygiene warning if a plaintext key sits in committed config (CR-59)
  const hygieneCheck = await checkApiKeyHygiene(projectRoot);
  if (hygieneCheck) checks.push(hygieneCheck);

  let passed = 0;
  let failed = 0;
  let warned = 0;

  for (const check of checks) {
    const icon = check.status === 'pass' ? '\u2713' : check.status === 'warn' ? '!' : '\u2717';
    const pad = check.name.padEnd(20);
    console.log(`  ${icon} ${pad} ${check.detail}`);

    if (check.status === 'pass') passed++;
    else if (check.status === 'fail') failed++;
    else warned++;
  }

  console.log('');

  if (failed === 0) {
    const total = passed + warned;
    console.log(`Status: HEALTHY (${passed}/${total} checks passed${warned > 0 ? `, ${warned} warnings` : ''})`);
  } else {
    console.log(`Status: UNHEALTHY (${failed} check${failed > 1 ? 's' : ''} failed)`);
    console.log('');
    console.log('Fix issues above, then run: npx massu doctor');
  }
  console.log('');

  // --fix (P8-008): the only repair doctor makes, and the same flow as `massu memory
  // repair` — confirmation on a terminal, --yes otherwise, a kept backup. Plain doctor
  // never writes.
  let fixExit = 0;
  if (parsed.fix) {
    const memoryDbPath = getResolvedPaths().memoryDbPath;
    const mem = checkMemoryDatabase(memoryDbPath);
    if (mem.status === 'pass') {
      console.log('--fix: the memory database needs no repair.');
    } else {
      console.log('--fix: memory database');
      const r = await runMemoryRepair(memoryDbPath, { dryRun: parsed.dryRun, yes: parsed.yes }, io);
      console.log(r.output);
      fixExit = r.exitCode;
    }
    console.log('');
  }

  process.exit(failed > 0 || fixExit !== 0 ? 1 : 0);
}

// ============================================================
// Validate Config Command
// ============================================================

export async function runValidateConfig(): Promise<void> {
  const projectRoot = process.cwd();
  const configPath = resolve(projectRoot, 'massu.config.yaml');

  if (!existsSync(configPath)) {
    console.error('Error: massu.config.yaml not found in current directory');
    console.error('Run: npx massu init');
    process.exit(1);
    return;
  }

  try {
    const content = readFileSync(configPath, 'utf-8');
    // pattern-scanner-allow: yaml-parse — reason: `massu doctor` deep-validation pass; same diagnostic-mode reasoning as the upper checkConfig() — surfaces YAML errors with operator-friendly stderr before any getConfig() call.
    const parsed = parseYaml(content);

    if (!parsed || typeof parsed !== 'object') {
      console.error('Error: massu.config.yaml is empty or not a valid YAML object');
      process.exit(1);
      return;
    }

    // Check required fields
    const warnings: string[] = [];

    if (!parsed.project?.name) {
      warnings.push('Missing project.name (will default to "my-project")');
    }
    if (!parsed.toolPrefix) {
      warnings.push('Missing toolPrefix (will default to "massu")');
    }
    if (!parsed.framework?.type) {
      warnings.push('Missing framework.type (will default to "typescript")');
    }
    if (parsed.team?.privacy) {
      warnings.push('team.privacy has no effect and can be removed. To keep sessions, observations and rules from being uploaded, set cloud.sync.memory: false');
    }

    console.log('');
    if (warnings.length === 0) {
      console.log('massu.config.yaml is valid');
    } else {
      console.log('massu.config.yaml parsed successfully with warnings:');
      for (const w of warnings) {
        console.log(`  ! ${w}`);
      }
    }
    console.log('');
  } catch (err) {
    console.error(`Error parsing massu.config.yaml: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
