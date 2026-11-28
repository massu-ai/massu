// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

// @scanner-allow:large-file
// P-M-031 (plan-stage-d-medium-sweep): this file is the central tool registry
// and dispatch hub (~70 tool definitions × ~15 LOC each before handler
// routing). 1195 LOC is structural — every tool needs a definition entry
// plus dispatch wiring. Splitting requires the broader tool registry
// overhaul tracked in master plan §Stage E. Check 21 prevents accidentally
// adding 100 more tool entries; removing this marker requires the structural
// refactor.

import { readFileSync, existsSync } from 'fs';
import { resolve, basename } from 'path';
import { ensureWithinRoot } from './security-utils.ts';
import type Database from 'better-sqlite3';
import { matchRules } from './rules.ts';
import { buildImportIndex } from './import-resolver.ts';
import { buildTrpcIndex } from './trpc-index.ts';
import { buildPageDeps, findAffectedPages } from './page-deps.ts';
import { buildMiddlewareTree, isInMiddlewareTree, getMiddlewareTree } from './middleware-tree.ts';
import { classifyFile, classifyRouter, findCrossDomainImports, getFilesInDomain } from './domains.ts';
import { parsePrismaSchema, detectMismatches, findColumnUsageInRouters } from './schema-mapper.ts';
import { isDataStale, updateBuildTimestamp, isPythonDataStale, updatePythonBuildTimestamp } from './db.ts';
import { buildPythonImportIndex } from './python/import-resolver.ts';
import { buildPythonRouteIndex } from './python/route-indexer.ts';
import { buildPythonModelIndex } from './python/model-indexer.ts';
import { buildPythonMigrationIndex } from './python/migration-indexer.ts';
import { buildPythonCouplingIndex } from './python/coupling-detector.ts';
import { getMemoryToolDefinitions, handleMemoryToolCall } from './memory-tools.ts';
import { getMemoryDb } from './memory-db.ts';
import { getDocsToolDefinitions, handleDocsToolCall } from './docs-tools.ts';
import { getObservabilityToolDefinitions, handleObservabilityToolCall, isObservabilityTool } from './observability-tools.ts';
import { getSentinelToolDefinitions, handleSentinelToolCall } from './sentinel-tools.ts';
import { runFeatureScan } from './sentinel-scanner.ts';
import { getAnalyticsToolDefinitions, isAnalyticsTool, handleAnalyticsToolCall } from './analytics.ts';
import { getCostToolDefinitions, isCostTool, handleCostToolCall } from './cost-tracker.ts';
import { getPromptToolDefinitions, isPromptTool, handlePromptToolCall } from './prompt-analyzer.ts';
import { getAuditToolDefinitions, isAuditTool, handleAuditToolCall } from './audit-trail.ts';
import { getValidationToolDefinitions, isValidationTool, handleValidationToolCall } from './validation-engine.ts';
import { getAdrToolDefinitions, isAdrTool, handleAdrToolCall } from './adr-generator.ts';
import { getSecurityToolDefinitions, isSecurityTool, handleSecurityToolCall } from './security-scorer.ts';
import { getDependencyToolDefinitions, isDependencyTool, handleDependencyToolCall } from './dependency-scorer.ts';
import { getTeamToolDefinitions, isTeamTool, handleTeamToolCall } from './team-knowledge.ts';
import { getRegressionToolDefinitions, isRegressionTool, handleRegressionToolCall } from './regression-detector.ts';
import { getKnowledgeToolDefinitions, isKnowledgeTool, handleKnowledgeToolCall } from './knowledge-tools.ts';
import { getKnowledgeDb } from './knowledge-db.ts';
import { getPythonToolDefinitions, isPythonTool, handlePythonToolCall } from './python-tools.ts';
import { getConfig, getProjectRoot, getResolvedPaths } from './config.ts';
import { supportsRouter, supportsOrm } from './lib/framework-supports.ts';
import { getCurrentTier, getToolTier, isToolAllowed, annotateToolDefinitions, getLicenseToolDefinitions, isLicenseTool, handleLicenseToolCall, isCloudFeatureAvailable } from './license.ts';
import { t } from './lib/sql-table-names.ts';
import { componentsPredicate, pagesPredicate } from './lib/source-layout.ts';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
}

/** Get the configured tool prefix (e.g., 'massu' or 'myapp') */
function prefix(): string {
  return getConfig().toolPrefix;
}

/** Prefix a tool name with the configured prefix */
function p(name: string): string {
  return `${prefix()}_${name}`;
}

/**
 * Strip the configured prefix from a tool name to get the base name.
 * e.g., "massu_sync" -> "sync", "massu_memory_search" -> "memory_search"
 */
function stripPrefix(name: string): string {
  const pfx = prefix() + '_';
  if (name.startsWith(pfx)) {
    return name.slice(pfx.length);
  }
  return name;
}

/**
 * Ensure indexes are built and up-to-date.
 *
 * Lazy initialization: only rebuilds if stale.
 *
 * **Codegraph-optional**: `codegraphDb` is now optional. When omitted, the
 * JS index section (imports, tRPC, pages, middleware — all derived from
 * CodeGraph AST data) is skipped. The Python index section (which only
 * reads Python source files via tree-sitter into Data DB) still runs.
 * This supports the lazy-per-tool-DB design from
 * `plan-1.6.2-server-lazy-db-deps`: Python tools and any tool that needs
 * fresh Python indexes can call `ensureIndexes(dataDb)` without requiring
 * a CodeGraph DB.
 */
function ensureIndexes(dataDb: Database.Database, codegraphDb?: Database.Database, force: boolean = false): string {
  const results: string[] = [];
  const config = getConfig();

  // JS indexes — require CodeGraph DB. Skipped when codegraphDb is undefined
  // (e.g., a Python tool or memory tool triggered ensureIndexes for its
  // own Python-index needs without needing JS indexes).
  if (codegraphDb !== undefined && (force || isDataStale(dataDb, codegraphDb))) {
    const importCount = buildImportIndex(dataDb, codegraphDb);
    results.push(`Import edges: ${importCount}`);

    if (supportsRouter('trpc')) {
      const trpcStats = buildTrpcIndex(dataDb);
      results.push(`tRPC procedures: ${trpcStats.totalProcedures} (${trpcStats.withCallers} with UI, ${trpcStats.withoutCallers} without)`);
    }

    const pageCount = buildPageDeps(dataDb, codegraphDb);
    results.push(`Page deps: ${pageCount} pages`);

    if (config.paths.middleware) {
      const middlewareCount = buildMiddlewareTree(dataDb);
      results.push(`Middleware tree: ${middlewareCount} files`);
    }

    updateBuildTimestamp(dataDb);
  }

  // Python indexes — independent of JS staleness
  if (config.python?.root) {
    const pythonRoot = config.python.root;
    const excludeDirs = config.python.exclude_dirs || ['__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache'];

    if (force || isPythonDataStale(dataDb, resolve(getProjectRoot(), pythonRoot))) {
      const pyImports = buildPythonImportIndex(dataDb, pythonRoot, excludeDirs);
      results.push(`Python imports: ${pyImports}`);

      const pyRoutes = buildPythonRouteIndex(dataDb, pythonRoot, excludeDirs);
      results.push(`Python routes: ${pyRoutes}`);

      const pyModels = buildPythonModelIndex(dataDb, pythonRoot, excludeDirs);
      results.push(`Python models: ${pyModels}`);

      if (config.python.alembic_dir) {
        const pyMigrations = buildPythonMigrationIndex(dataDb, config.python.alembic_dir);
        results.push(`Python migrations: ${pyMigrations}`);
      }

      const pyCoupling = buildPythonCouplingIndex(dataDb);
      results.push(`Python coupling: ${pyCoupling}`);

      updatePythonBuildTimestamp(dataDb);
    }
  }

  if (results.length === 0) return 'Indexes are up-to-date.';
  return `Indexes rebuilt:\n${results.join('\n')}`;
}

/**
 * Get all tool definitions for the MCP server.
 */
export function getToolDefinitions(): ToolDefinition[] {
  const config = getConfig();

  return annotateToolDefinitions([
    // Memory tools
    ...getMemoryToolDefinitions(),
    // Observability tools
    ...getObservabilityToolDefinitions(),
    // Docs tools
    ...getDocsToolDefinitions(),
    // Sentinel tools (feature registry)
    ...getSentinelToolDefinitions(),
    // Analytics layer (quality trends, cost tracking, prompt analysis)
    ...getAnalyticsToolDefinitions(),
    ...getCostToolDefinitions(),
    ...getPromptToolDefinitions(),
    // Governance layer (audit trail, validation, ADR)
    ...getAuditToolDefinitions(),
    ...getValidationToolDefinitions(),
    ...getAdrToolDefinitions(),
    // Security layer (security scoring, dependency risk)
    ...getSecurityToolDefinitions(),
    ...getDependencyToolDefinitions(),
    // Enterprise layer (team knowledge, regression detection)
    // P-A-003: team tools are cloud-gated — only listed when cloud.enabled is true.
    ...(isCloudFeatureAvailable() ? getTeamToolDefinitions() : []),
    ...getRegressionToolDefinitions(),
    // Knowledge layer (indexed .claude/ knowledge — rules, patterns, incidents)
    ...getKnowledgeToolDefinitions(),
    // Python code intelligence tools
    ...getPythonToolDefinitions(),
    // License tools (always available)
    ...getLicenseToolDefinitions(),
    // Core tools
    {
      name: p('sync'),
      description: 'Force rebuild all indexes (import edges, tRPC mappings, page deps, middleware tree). Run this after significant code changes.',
      inputSchema: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
    {
      name: p('context'),
      description: 'Get context for a file: applicable rules, pattern warnings, schema mismatch alerts, and whether the file is in the middleware import tree.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'File path relative to project root' },
        },
        required: ['file'],
      },
    },
    ...(supportsRouter('trpc') ? [
      {
        name: p('trpc_map'),
        description: 'Map tRPC procedures to their UI call sites. Find which components call a router, which procedures have no UI callers, or list all procedures for a router.',
        inputSchema: {
          type: 'object',
          properties: {
            router: { type: 'string', description: 'Router name (e.g., "orders")' },
            procedure: { type: 'string', description: 'Procedure name to search across all routers' },
            uncoupled: { type: 'boolean', description: 'If true, show only procedures with ZERO UI callers' },
          },
          required: [],
        },
      },
      {
        name: p('coupling_check'),
        description: 'Automated coupling check. Finds all procedures with zero UI callers and components not rendered in any page.',
        inputSchema: {
          type: 'object',
          properties: {
            staged_files: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional: only check these specific files',
            },
          },
          required: [],
        },
      },
    ] : []),
    {
      name: p('impact'),
      description: 'Full impact analysis for a file: which pages are affected, which database tables are in the chain, middleware tree membership, domain crossings.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'File path relative to project root' },
        },
        required: ['file'],
      },
    },
    ...(config.domains.length > 0 ? [{
      name: p('domains'),
      description: 'Domain boundary information. Classify a file into its domain, show cross-domain imports, or list all files in a domain.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'File to classify into a domain' },
          crossings: { type: 'boolean', description: 'Show all cross-domain imports (violations highlighted)' },
          domain: { type: 'string', description: 'Domain name to list all files for' },
        },
        required: [],
      },
    }] : []),
    ...(supportsOrm('prisma') ? [{
      name: p('schema'),
      description: 'Prisma schema cross-reference. Show columns for a table, detect mismatches between code and schema, or verify column references in a file.',
      inputSchema: {
        type: 'object',
        properties: {
          table: { type: 'string', description: 'Table/model name to inspect' },
          mismatches: { type: 'boolean', description: 'Show all detected column name mismatches' },
          verify: { type: 'string', description: 'File path to verify column references against schema' },
        },
        required: [],
      },
    }] : []),
  ]);
}

/**
 * Defensive assertion: a routing branch that consumes Data DB requires it
 * to have been resolved by the dispatcher. Should never fire — the manifest
 * declares which tools need Data DB and `server.ts:resolveDbsForTool`
 * resolves accordingly. A throw here indicates a manifest/code drift.
 */
function assertDataDb(dataDb: Database.Database | undefined, toolName: string): Database.Database {
  if (!dataDb) {
    throw new Error(`Internal: tool "${toolName}" routed to a Data-DB branch but dispatcher did not resolve Data DB. Check TOOL_DB_NEEDS manifest entry includes 'data'.`);
  }
  return dataDb;
}

/**
 * Defensive assertion mirror of {@link assertDataDb} for CodeGraph DB.
 */
function assertCodegraphDb(codegraphDb: Database.Database | undefined, toolName: string): Database.Database {
  if (!codegraphDb) {
    throw new Error(`Internal: tool "${toolName}" routed to a CodeGraph branch but dispatcher did not resolve CodeGraph DB. Check TOOL_DB_NEEDS manifest entry includes 'codegraph'.`);
  }
  return codegraphDb;
}

/**
 * Handle a tool call and return the result.
 *
 * **Pre-dispatch ordering invariant (P-A-002c, plan-1.6.2-server-lazy-db-deps)**:
 *   1. Tier gate (`isToolAllowed`) — checked BEFORE any DB access so
 *      free-tier users cannot provoke DB errors on paid tools.
 *   2. Per-family routing (memory/observability/sentinel/knowledge/...) —
 *      each family opens ONLY the DB connections its handler needs.
 *   3. Code-intel families (Python, core JS) invoke `ensureIndexes` at
 *      the top of their branch with the DBs they have. ensureIndexes is
 *      NEVER called unconditionally for memory/audit/knowledge/etc.
 *
 * **DB params**: `dataDb` and `codegraphDb` are OPTIONAL — the dispatcher
 * (`server.ts:resolveDbsForTool`) resolves them based on the tool's entry
 * in `TOOL_DB_NEEDS`. Memory/Knowledge DBs are opened per-call inside
 * their routing branches (existing pattern, unchanged).
 *
 * **Defensive checks**: branches that require a DB call `assertDataDb`
 * or `assertCodegraphDb` first. These should never fire — `TOOL_DB_NEEDS`
 * guarantees the dispatcher resolved the right DBs — but the runtime
 * check catches manifest/code drift loudly instead of silently passing
 * `undefined` into handlers.
 */
export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  dataDb?: Database.Database,
  codegraphDb?: Database.Database,
  /**
   * plan-stage-d-medium-sweep P-M-010: when the dispatcher provides a cached
   * memory.db handle, the handler reuses it; tests calling handleToolCall
   * without this argument fall back to per-call open + close (preserving
   * test isolation).
   */
  memoryDbCache?: Database.Database,
  /** plan-stage-d-medium-sweep P-M-010: same pattern for knowledge.db. */
  knowledgeDbCache?: Database.Database
): Promise<ToolResult> {
  // P3-017: Tier gate — check before any routing (ordering invariant step 1)
  const userTier = await getCurrentTier();
  const requiredTier = getToolTier(name);
  if (!isToolAllowed(name, userTier)) {
    return text(`This tool requires ${requiredTier} tier. Current tier: ${userTier}. Upgrade at https://massu.ai/pricing`);
  }

  const pfx = prefix();

  // plan-stage-d-medium-sweep P-M-010 helper: reuse the dispatcher's cached
  // handle when available; otherwise fall back to the per-call open + close
  // pattern. The fallback path preserves the existing test behavior.
  async function withMemDb<T>(fn: (db: Database.Database) => T | Promise<T>): Promise<T> {
    if (memoryDbCache) return fn(memoryDbCache);
    const db = getMemoryDb();
    try { return await fn(db); } finally { db.close(); }
  }
  async function withKnowledgeDb<T>(fn: (db: Database.Database) => T | Promise<T>): Promise<T> {
    if (knowledgeDbCache) return fn(knowledgeDbCache);
    const db = getKnowledgeDb();
    try { return await fn(db); } finally { db.close(); }
  }

  try {
    // Route memory tools to memory handler
    if (name.startsWith(pfx + '_memory_')) {
      return withMemDb((memDb) => handleMemoryToolCall(name, args, memDb));
    }

    // Route observability tools to observability handler
    if (isObservabilityTool(name)) {
      return withMemDb((memDb) => handleObservabilityToolCall(name, args, memDb));
    }

    // Route docs tools to docs handler
    if (name.startsWith(pfx + '_docs_')) {
      return handleDocsToolCall(name, args);
    }

    // Route sentinel tools to sentinel handler
    if (name.startsWith(pfx + '_sentinel_')) {
      return handleSentinelToolCall(name, args, assertDataDb(dataDb, name));
    }

    // Route analytics layer tools
    if (isAnalyticsTool(name)) {
      return withMemDb((memDb) => handleAnalyticsToolCall(name, args, memDb));
    }
    if (isCostTool(name)) {
      return withMemDb((memDb) => handleCostToolCall(name, args, memDb));
    }
    if (isPromptTool(name)) {
      return withMemDb((memDb) => handlePromptToolCall(name, args, memDb));
    }

    // Route governance layer tools
    if (isAuditTool(name)) {
      return withMemDb((memDb) => handleAuditToolCall(name, args, memDb));
    }
    if (isValidationTool(name)) {
      return withMemDb((memDb) => handleValidationToolCall(name, args, memDb));
    }
    if (isAdrTool(name)) {
      return withMemDb((memDb) => handleAdrToolCall(name, args, memDb));
    }

    // Route security layer tools
    if (isSecurityTool(name)) {
      return withMemDb((memDb) => handleSecurityToolCall(name, args, memDb));
    }
    if (isDependencyTool(name)) {
      return withMemDb((memDb) => handleDependencyToolCall(name, args, memDb));
    }

    // Route enterprise layer tools
    // P-A-003: team-tool dispatch gated on cloud availability; if a stale client
    // still has the tool name cached, fall through to the unknown-tool branch.
    if (isTeamTool(name) && isCloudFeatureAvailable()) {
      return withMemDb((memDb) => handleTeamToolCall(name, args, memDb));
    }
    if (isRegressionTool(name)) {
      return withMemDb((memDb) => handleRegressionToolCall(name, args, memDb));
    }

    // Route knowledge layer tools
    if (isKnowledgeTool(name)) {
      return withKnowledgeDb((kdb) => handleKnowledgeToolCall(name, args, kdb, 'ensure-fresh'));
    }

    // Route Python tools (uses dataDb only; codegraphDb not required).
    // ensureIndexes runs WITHOUT codegraphDb — only the Python-index section
    // rebuilds (against dataDb). JS-index section is skipped (no codegraph).
    if (isPythonTool(name)) {
      const pyDataDb = assertDataDb(dataDb, name);
      ensureIndexes(pyDataDb);
      return handlePythonToolCall(name, args, pyDataDb);
    }

    // Route license tools
    if (isLicenseTool(name)) {
      return withMemDb((memDb) => handleLicenseToolCall(name, args, memDb));
    }

    // Match core tools by base name. Each codegraph-dependent core tool
    // asserts both DBs and runs ensureIndexes (full JS + Python rebuild
    // when stale).
    const baseName = stripPrefix(name);
    switch (baseName) {
      case 'sync': {
        const d = assertDataDb(dataDb, name);
        const c = assertCodegraphDb(codegraphDb, name);
        return handleSync(d, c);
      }
      case 'context': {
        const d = assertDataDb(dataDb, name);
        const c = assertCodegraphDb(codegraphDb, name);
        ensureIndexes(d, c);
        return handleContext(args.file as string, d, c);
      }
      case 'trpc_map': {
        const d = assertDataDb(dataDb, name);
        // trpc_map needs the tRPC index in Data DB. The index is built by
        // ensureIndexes' JS section, which requires CodeGraph DB. If
        // codegraphDb is provided (manifest declares 'codegraph'), rebuild
        // the index; otherwise read whatever stale index exists.
        ensureIndexes(d, codegraphDb);
        return handleTrpcMap(args, d);
      }
      case 'coupling_check': {
        const d = assertDataDb(dataDb, name);
        const c = assertCodegraphDb(codegraphDb, name);
        ensureIndexes(d, c);
        return handleCouplingCheck(args, d, c);
      }
      case 'impact': {
        const d = assertDataDb(dataDb, name);
        const c = assertCodegraphDb(codegraphDb, name);
        ensureIndexes(d, c);
        return handleImpact(args.file as string, d, c);
      }
      case 'domains': {
        const d = assertDataDb(dataDb, name);
        const c = assertCodegraphDb(codegraphDb, name);
        ensureIndexes(d, c);
        return handleDomains(args, d, c);
      }
      case 'schema':
        // Filesystem-only; no DB access.
        return handleSchema(args);
      default:
        return text(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // Strip file paths and stack traces from error messages exposed to clients
    const safeMsg = msg.split('\n')[0].replace(/\/(Users|home|var|tmp)\/[^\s:]+/g, '<path>');
    return text(`Error in ${name}: ${safeMsg}`);
  }
}

function text(content: string): ToolResult {
  return { content: [{ type: 'text', text: content }] };
}

// === Tool Handlers ===

function handleSync(dataDb: Database.Database, codegraphDb: Database.Database): ToolResult {
  const result = ensureIndexes(dataDb, codegraphDb, true);

  // Run feature auto-discovery after index rebuild
  try {
    const scanResult = runFeatureScan(dataDb);
    return text(`${result}\n\nFeature scan: ${scanResult.registered} features registered (${scanResult.fromProcedures} from procedures, ${scanResult.fromPages} from pages, ${scanResult.fromComponents} from components)`);
  } catch (error) {
    return text(`${result}\n\nFeature scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function handleContext(file: string, dataDb: Database.Database, codegraphDb: Database.Database): ToolResult {
  const lines: string[] = [];

  // 1. CodeGraph context. LIMIT 10000 caps node count per file (P-DG-001) —
  // realistic single-file node count is hundreds.
  const nodes = codegraphDb.prepare(
    "SELECT name, kind, start_line, end_line FROM nodes WHERE file_path = ? ORDER BY start_line LIMIT 10000"
  ).all(file) as { name: string; kind: string; start_line: number; end_line: number }[];

  if (nodes.length > 0) {
    lines.push('## CodeGraph Nodes');
    for (const node of nodes.slice(0, 30)) {
      lines.push(`- ${node.kind}: ${node.name} (L${node.start_line}-${node.end_line})`);
    }
    if (nodes.length > 30) {
      lines.push(`... and ${nodes.length - 30} more`);
    }
    lines.push('');
  }

  // 2. Applicable rules
  const rules = matchRules(file);
  if (rules.length > 0) {
    lines.push('## Applicable Rules');
    for (const rule of rules) {
      const severity = rule.severity ? `[${rule.severity}]` : '';
      for (const r of rule.rules) {
        lines.push(`- ${severity} ${r}`);
      }
      if (rule.patternFile) {
        lines.push(`  See: .claude/${rule.patternFile}`);
      }
    }
    lines.push('');
  }

  // 3. Middleware tree check
  if (isInMiddlewareTree(dataDb, file)) {
    lines.push('## WARNING: Middleware Import Tree');
    lines.push('This file is imported (directly or transitively) by the middleware entry point.');
    lines.push('NO Node.js dependencies allowed (pino, winston, fs, crypto, path, child_process).');
    lines.push('');
  }

  // 4. Domain classification
  const domain = classifyFile(file);
  lines.push(`## Domain: ${domain}`);
  lines.push('');

  // 5. Import edges
  const imports = dataDb.prepare(
    `SELECT target_file, imported_names FROM ${t('imports')} WHERE source_file = ? LIMIT 20`
  ).all(file) as { target_file: string; imported_names: string }[];

  if (imports.length > 0) {
    lines.push('## Imports (from this file)');
    for (const imp of imports) {
      const names = JSON.parse(imp.imported_names);
      lines.push(`- ${imp.target_file}${names.length > 0 ? ': ' + names.join(', ') : ''}`);
    }
    lines.push('');
  }

  // 6. Imported BY
  const importedBy = dataDb.prepare(
    `SELECT source_file FROM ${t('imports')} WHERE target_file = ? LIMIT 20`
  ).all(file) as { source_file: string }[];

  if (importedBy.length > 0) {
    lines.push('## Imported By');
    for (const imp of importedBy) {
      lines.push(`- ${imp.source_file}`);
    }
    lines.push('');
  }

  // 7. Knowledge context (relevant CRs, schema warnings, incidents, corrections)
  try {
    const knowledgeDb = getKnowledgeDb();
    try {
      const docCount = (knowledgeDb.prepare('SELECT COUNT(*) as cnt FROM knowledge_documents').get() as { cnt: number })?.cnt ?? 0;
      if (docCount > 0) {
        // Schema mismatch warnings: check if file references any known-mismatch tables
        // eslint-disable-next-line massu/no-unbounded-sql-all -- the known schema mismatches declared in config, a short fixed list
        const mismatches = knowledgeDb.prepare('SELECT table_name, wrong_column, correct_column FROM knowledge_schema_mismatches').all() as {
          table_name: string; wrong_column: string; correct_column: string;
        }[];

        if (mismatches.length > 0) {
          if (file.includes('router') || file.includes('server/api')) {
            lines.push('## Schema Mismatch Warnings');
            lines.push('Known column name traps (from CLAUDE.md):');
            for (const m of mismatches.slice(0, 5)) {
              lines.push(`- \`${m.table_name}.${m.wrong_column}\` → use \`${m.correct_column}\` instead`);
            }
            lines.push('');
          }
        }

        // Dynamic rule matching — combine file-type defaults with content-based FTS
        const fileType = file.includes('router') || file.includes('server/api') ? 'router'
          : file.includes('components') || file.includes('app/') ? 'component'
          : file.includes('middleware') ? 'middleware'
          : file.includes('migration') ? 'migration'
          : 'other';

        const domainDefaultCRs: Record<string, string[]> = {
          router: ['CR-2', 'CR-6'],
          component: ['CR-8', 'CR-12'],
          middleware: ['CR-16', 'CR-19'],
          migration: ['CR-2', 'CR-36'],
        };

        const defaultCRs = domainDefaultCRs[fileType] || [];

        // Extract keywords from file content for FTS matching
        let ftsRuleIds: string[] = [];
        try {
          const resolvedPaths = getResolvedPaths();
          const root = getProjectRoot();
          const absFilePath = ensureWithinRoot(resolve(resolvedPaths.srcDir, '..', file), root);
          if (existsSync(absFilePath)) {
            const fileContent = readFileSync(absFilePath, 'utf-8').slice(0, 3000);
            const keywords: string[] = [];
            if (fileContent.includes('ctx.db')) keywords.push('database', 'schema');
            if (fileContent.includes('BigInt') || fileContent.includes('Decimal')) keywords.push('BigInt', 'serialization');
            if (fileContent.includes('protectedProcedure') || fileContent.includes('publicProcedure')) keywords.push('procedure', 'mutation');
            if (fileContent.includes('Select') || fileContent.includes('value=')) keywords.push('Select', 'value');
            if (fileContent.includes('include:')) keywords.push('include', 'relation');
            if (fileContent.includes('migration') || fileContent.includes('ALTER TABLE')) keywords.push('migration', 'schema');
            if (fileContent.includes('RLS') || fileContent.includes('policy')) keywords.push('RLS', 'policy');
            if (fileContent.includes('onPointerDown') || fileContent.includes('onClick')) keywords.push('stylus', 'pointer');

            if (keywords.length > 0) {
              const ftsQuery = keywords.slice(0, 5).map(k => `"${k}"`).join(' OR ');
              try {
                const ftsResults = knowledgeDb.prepare(`
                  SELECT DISTINCT kc.heading as rule_id
                  FROM knowledge_fts kf
                  JOIN knowledge_chunks kc ON kc.id = kf.rowid
                  WHERE kf.content MATCH ? AND kc.chunk_type = 'rule'
                  LIMIT 8
                `).all(ftsQuery) as { rule_id: string }[];
                ftsRuleIds = ftsResults.map(r => r.rule_id).filter(id => id.startsWith('CR-'));
              } catch { /* FTS syntax error — fall back to defaults */ }
            }
          }
        } catch { /* File read error — fall back to defaults */ }

        // Combine: defaults + FTS-discovered, deduplicated
        const relevantCRs = [...new Set([...defaultCRs, ...ftsRuleIds])].slice(0, 10);

        if (relevantCRs.length > 0) {
          const placeholders = relevantCRs.map(() => '?').join(',');
          // LIMIT 10000 caps CR lookup count (P-DG-001) — the IN clause has
          // ≤10 entries (slice(0,10) above); 10000 is many orders beyond.
          const crRules = knowledgeDb.prepare(
            `SELECT rule_id, rule_text, vr_type FROM knowledge_rules WHERE rule_id IN (${placeholders}) LIMIT 10000`
          ).all(...relevantCRs) as { rule_id: string; rule_text: string; vr_type: string }[];

          if (crRules.length > 0) {
            lines.push('## Relevant Canonical Rules');
            for (const cr of crRules) {
              lines.push(`- **${cr.rule_id}**: ${cr.rule_text} (${cr.vr_type})`);
            }
            lines.push('');
          }
        }

        // Relevant incidents based on file type
        const domainKeywords: Record<string, string[]> = {
          router: ['Schema', 'Migration', 'Database', 'API'],
          component: ['UI', 'Render', 'Component', 'UX'],
          middleware: ['Auth', 'Edge', 'Build'],
          migration: ['Schema', 'Migration', 'Database'],
        };
        const incidentKeywords = domainKeywords[fileType] || [];
        if (incidentKeywords.length > 0) {
          const kwPlaceholders = incidentKeywords.map(() => '?').join(' OR type LIKE ');
          const kwParams = incidentKeywords.map(k => `%${k}%`);
          const incidents = knowledgeDb.prepare(
            `SELECT incident_num, date, type, gap_found, prevention FROM knowledge_incidents WHERE type LIKE ${kwPlaceholders} ORDER BY incident_num DESC LIMIT 5`
          ).all(...kwParams) as { incident_num: number; date: string; type: string; gap_found: string; prevention: string }[];

          if (incidents.length > 0) {
            lines.push('## Related Incidents');
            for (const inc of incidents) {
              lines.push(`- **#${inc.incident_num}** (${inc.type}): ${inc.gap_found}`);
            }
            lines.push('');
          }
        }

        // Active corrections (behavioral learning)
        try {
          const corrections = knowledgeDb.prepare(`
            SELECT heading, content FROM knowledge_chunks
            WHERE metadata LIKE '%"is_correction":true%'
            ORDER BY CAST(json_extract(metadata, '$.date') AS TEXT) DESC
            LIMIT 3
          `).all() as { heading: string; content: string }[];

          if (corrections.length > 0) {
            lines.push('## Active Corrections');
            for (const c of corrections) {
              const ruleLine = c.content.split('\n').find(l => l.startsWith('Rule:')) || c.content.split('\n')[0];
              lines.push(`- ${c.heading}: ${ruleLine}`);
            }
            lines.push('');
          }
        } catch { /* corrections query failed — graceful degradation */ }
      }
    } finally {
      knowledgeDb.close();
    }
  } catch {
    // Knowledge DB not available — graceful degradation
  }

  // 8. Memory context — past bugs/fixes for this file
  let memDb: Database.Database | null = null;
  try {
    memDb = getMemoryDb();
    const fileObservations = memDb.prepare(`
      SELECT o.type, o.title, o.cr_rule, o.importance, o.created_at
      FROM observations o
      WHERE o.files_involved LIKE ?
      ORDER BY o.importance DESC, o.created_at_epoch DESC
      LIMIT 5
    `).all(`%${basename(file)}%`) as { type: string; title: string; cr_rule: string | null; importance: number; created_at: string }[];

    if (fileObservations.length > 0) {
      lines.push('## Past Observations (This File)');
      for (const obs of fileObservations) {
        const crTag = obs.cr_rule ? ` [${obs.cr_rule}]` : '';
        const impTag = obs.importance >= 4 ? ' **HIGH**' : '';
        lines.push(`- [${obs.type}] ${obs.title}${crTag}${impTag} (${obs.created_at})`);
      }
      lines.push('');
    }

    // Also check for failed attempts on this file
    const failures = memDb.prepare(`
      SELECT title, detail
      FROM observations
      WHERE type = 'failed_attempt' AND files_involved LIKE ?
      ORDER BY recurrence_count DESC
      LIMIT 3
    `).all(`%${basename(file)}%`) as { title: string; detail: string }[];

    if (failures.length > 0) {
      lines.push('## Failed Attempts (DO NOT RETRY)');
      for (const f of failures) {
        lines.push(`- ${f.title}`);
      }
      lines.push('');
    }
  } catch { /* Memory DB not available — graceful degradation */ }
  finally { memDb?.close(); }

  return text(lines.join('\n') || 'No context available for this file.');
}

function handleTrpcMap(args: Record<string, unknown>, dataDb: Database.Database): ToolResult {
  const lines: string[] = [];

  if (args.uncoupled) {
    // LIMIT 10000 caps the uncoupled-procedure listing (P-DG-001) — total
    // tRPC procedure count is in the hundreds.
    const uncoupled = dataDb.prepare(
      `SELECT router_name, procedure_name, procedure_type, router_file FROM ${t('trpc_procedures')} WHERE has_ui_caller = 0 ORDER BY router_name, procedure_name LIMIT 10000`
    ).all() as { router_name: string; procedure_name: string; procedure_type: string; router_file: string }[];

    lines.push(`## Uncoupled Procedures (${uncoupled.length} total)`);
    lines.push('These procedures have ZERO UI callers.');
    lines.push('');

    let currentRouter = '';
    for (const proc of uncoupled) {
      if (proc.router_name !== currentRouter) {
        currentRouter = proc.router_name;
        lines.push(`### ${currentRouter} (${proc.router_file})`);
      }
      lines.push(`- ${proc.procedure_name} (${proc.procedure_type})`);
    }
  } else if (args.router) {
    // LIMIT 10000 caps procedures per router (P-DG-001) — single router has dozens.
    const procs = dataDb.prepare(
      `SELECT id, procedure_name, procedure_type, has_ui_caller FROM ${t('trpc_procedures')} WHERE router_name = ? ORDER BY procedure_name LIMIT 10000`
    ).all(args.router as string) as { id: number; procedure_name: string; procedure_type: string; has_ui_caller: number }[];

    lines.push(`## Router: ${args.router} (${procs.length} procedures)`);
    lines.push('');

    for (const proc of procs) {
      const status = proc.has_ui_caller ? '' : ' [NO UI CALLERS]';
      lines.push(`### ${args.router}.${proc.procedure_name} (${proc.procedure_type})${status}`);

      // LIMIT 10000 caps call sites per procedure (P-DG-001).
      const callSites = dataDb.prepare(
        `SELECT file, line, call_pattern FROM ${t('trpc_call_sites')} WHERE procedure_id = ? LIMIT 10000`
      ).all(proc.id) as { file: string; line: number; call_pattern: string }[];

      if (callSites.length > 0) {
        lines.push('UI Call Sites:');
        for (const site of callSites) {
          lines.push(`  - ${site.file}:${site.line} -> ${site.call_pattern}`);
        }
      } else {
        lines.push('UI Call Sites: NONE');
      }
      lines.push('');
    }
  } else if (args.procedure) {
    // LIMIT 10000 caps cross-router occurrences of a single procedure name (P-DG-001).
    const procs = dataDb.prepare(
      `SELECT id, router_name, router_file, procedure_type, has_ui_caller FROM ${t('trpc_procedures')} WHERE procedure_name = ? ORDER BY router_name LIMIT 10000`
    ).all(args.procedure as string) as { id: number; router_name: string; router_file: string; procedure_type: string; has_ui_caller: number }[];

    lines.push(`## Procedure "${args.procedure}" found in ${procs.length} routers`);
    lines.push('');

    for (const proc of procs) {
      lines.push(`### ${proc.router_name}.${args.procedure} (${proc.procedure_type})`);
      lines.push(`File: ${proc.router_file}`);

      // LIMIT 10000 caps call sites per procedure (P-DG-001).
      const callSites = dataDb.prepare(
        `SELECT file, line, call_pattern FROM ${t('trpc_call_sites')} WHERE procedure_id = ? LIMIT 10000`
      ).all(proc.id) as { file: string; line: number; call_pattern: string }[];

      if (callSites.length > 0) {
        lines.push('UI Call Sites:');
        for (const site of callSites) {
          lines.push(`  - ${site.file}:${site.line} -> ${site.call_pattern}`);
        }
      } else {
        lines.push('UI Call Sites: NONE');
      }
      lines.push('');
    }
  } else {
    const total = dataDb.prepare(`SELECT COUNT(*) as count FROM ${t('trpc_procedures')}`).get() as { count: number };
    const coupled = dataDb.prepare(`SELECT COUNT(*) as count FROM ${t('trpc_procedures')} WHERE has_ui_caller = 1`).get() as { count: number };
    const uncoupled = total.count - coupled.count;

    // P-H009 (plan-stage-c-high-batch): when the index is empty, return an
    // actionable remedy hint instead of bare "0" — previously fresh installs
    // saw "Total procedures: 0" and assumed the flagship tool was broken.
    if (total.count === 0) {
      lines.push('## tRPC Index Empty');
      lines.push('');
      lines.push('No tRPC procedures indexed yet. Either this repo has no tRPC');
      lines.push('routers, or the CodeGraph index has not been built. To rebuild:');
      lines.push('');
      lines.push('  npx massu sync');
      lines.push('');
      lines.push('If `massu sync` completes successfully but `trpc_map` still');
      lines.push('returns 0, the repo likely has no tRPC procedures (this is');
      lines.push('expected for non-tRPC stacks — try `schema` or `domains` tools).');
    } else {
      lines.push('## tRPC Procedure Summary');
      lines.push(`- Total procedures: ${total.count}`);
      lines.push(`- With UI callers: ${coupled.count}`);
      lines.push(`- Without UI callers: ${uncoupled}`);
      lines.push('');
      lines.push('Use { router: "name" } to see details for a specific router.');
      lines.push('Use { uncoupled: true } to see all procedures without UI callers.');
    }
  }

  return text(lines.join('\n'));
}

function handleCouplingCheck(args: Record<string, unknown>, dataDb: Database.Database, codegraphDb: Database.Database): ToolResult {
  const lines: string[] = [];
  const stagedFiles = args.staged_files as string[] | undefined;

  let uncoupledProcs;
  if (stagedFiles) {
    // LIMIT 10000 caps result set (P-DG-001) — staged-file count is dozens; uncoupled subset smaller.
    uncoupledProcs = dataDb.prepare(
      `SELECT router_name, procedure_name, procedure_type, router_file FROM ${t('trpc_procedures')} WHERE has_ui_caller = 0 AND router_file IN (${stagedFiles.map(() => '?').join(',')}) LIMIT 10000`
    ).all(...stagedFiles) as { router_name: string; procedure_name: string; procedure_type: string; router_file: string }[];
  } else {
    // LIMIT 10000 caps full-codebase uncoupled-procedure scan (P-DG-001).
    uncoupledProcs = dataDb.prepare(
      `SELECT router_name, procedure_name, procedure_type, router_file FROM ${t('trpc_procedures')} WHERE has_ui_caller = 0 LIMIT 10000`
    ).all() as { router_name: string; procedure_name: string; procedure_type: string; router_file: string }[];
  }

  lines.push('## Coupling Check Results');
  lines.push('');

  if (uncoupledProcs.length > 0) {
    lines.push(`### Uncoupled Procedures: ${uncoupledProcs.length}`);
    for (const proc of uncoupledProcs) {
      lines.push(`- ${proc.router_name}.${proc.procedure_name} (${proc.procedure_type}) in ${proc.router_file}`);
    }
    lines.push('');
  } else {
    lines.push('### Uncoupled Procedures: 0 (PASS)');
    lines.push('');
  }

  // LIMIT 10000 caps page-file scan (P-DG-001) — Next.js app-router page
  // count realistically caps in the hundreds. The predicate itself comes from
  // `lib/source-layout.ts`: this was a verbatim second copy of the one in
  // page-deps.ts:160, so the layout had two authoring sites and one of them
  // would eventually be fixed alone.
  const pagesPred = pagesPredicate();
  const allPages = codegraphDb.prepare(
    `SELECT path FROM files WHERE ${pagesPred.sql} LIMIT 10000`
  ).all(...pagesPred.params) as { path: string }[];

  const pageImports = new Set<string>();
  for (const page of allPages) {
    // LIMIT 10000 caps imports per page (P-DG-001) — realistic per-page import count is dozens.
    const imports = dataDb.prepare(
      `SELECT target_file FROM ${t('imports')} WHERE source_file = ? LIMIT 10000`
    ).all(page.path) as { target_file: string }[];
    for (const imp of imports) {
      pageImports.add(imp.target_file);
    }
  }

  let componentFiles: { path: string }[];
  if (stagedFiles) {
    const placeholders = stagedFiles.map(() => '?').join(',');
    // LIMIT 10000 caps staged-file intersection (P-DG-001). Components dir is
    // declared (`paths.components`, falling back to `<paths.source>/components`)
    // rather than compiled in.
    const componentsPred = componentsPredicate();
    componentFiles = codegraphDb.prepare(
      `SELECT path FROM files WHERE ${componentsPred.sql} AND path IN (${placeholders}) LIMIT 10000`
    ).all(...componentsPred.params, ...stagedFiles) as { path: string }[];
  } else {
    componentFiles = [];
  }

  const orphanComponents = componentFiles.filter(f => !pageImports.has(f.path));
  if (orphanComponents.length > 0) {
    lines.push(`### Orphan Components: ${orphanComponents.length}`);
    for (const comp of orphanComponents) {
      lines.push(`- ${comp.path} (not imported by any page.tsx)`);
    }
    lines.push('');
  }

  const totalIssues = uncoupledProcs.length + orphanComponents.length;
  lines.push(`### RESULT: ${totalIssues === 0 ? 'PASS' : `FAIL (${totalIssues} issues)`}`);

  return text(lines.join('\n'));
}

function handleImpact(file: string, dataDb: Database.Database, codegraphDb: Database.Database): ToolResult {
  const lines: string[] = [];

  lines.push(`## Impact Analysis: ${file}`);
  lines.push('');

  const affectedPages = findAffectedPages(dataDb, file);

  if (affectedPages.length > 0) {
    const portals = [...new Set(affectedPages.map(p => p.portal))];
    const allTables = [...new Set(affectedPages.flatMap(p => p.tables))];
    const allRouters = [...new Set(affectedPages.flatMap(p => p.routers))];

    lines.push(`### Pages Affected: ${affectedPages.length}`);
    for (const page of affectedPages) {
      lines.push(`- ${page.route} (${page.portal})`);
    }
    lines.push('');

    lines.push(`### Scopes Affected: ${portals.join(', ')}`);
    lines.push('');

    if (allRouters.length > 0) {
      lines.push(`### Routers Called (via hooks/components):`);
      for (const router of allRouters) {
        lines.push(`- ${router}`);
      }
      lines.push('');
    }

    if (allTables.length > 0) {
      lines.push(`### Database Tables:`);
      for (const table of allTables) {
        lines.push(`- ${table}`);
      }
      lines.push('');
    }
  } else {
    lines.push('No pages affected (file may not be in any page dependency chain).');
    lines.push('');
  }

  const inMiddleware = isInMiddlewareTree(dataDb, file);
  if (inMiddleware) {
    lines.push('### WARNING: In Middleware Import Tree');
    lines.push('Changes to this file affect Edge Runtime. No Node.js deps allowed.');
  } else {
    lines.push('### Middleware: NOT in middleware import tree (safe)');
  }
  lines.push('');

  const fileDomain = classifyFile(file);
  lines.push(`### Domain: ${fileDomain}`);

  // LIMIT 10000 caps imports per file (P-DG-001).
  const imports = dataDb.prepare(
    `SELECT target_file FROM ${t('imports')} WHERE source_file = ? LIMIT 10000`
  ).all(file) as { target_file: string }[];

  const crossings: string[] = [];
  for (const imp of imports) {
    const targetDomain = classifyFile(imp.target_file);
    if (targetDomain !== fileDomain && targetDomain !== 'Unknown') {
      crossings.push(`${imp.target_file} (${targetDomain})`);
    }
  }

  if (crossings.length > 0) {
    lines.push(`### Domain Crossings: ${crossings.length}`);
    for (const crossing of crossings) {
      lines.push(`- -> ${crossing}`);
    }
  }

  return text(lines.join('\n'));
}

function handleDomains(args: Record<string, unknown>, dataDb: Database.Database, codegraphDb: Database.Database): ToolResult {
  const lines: string[] = [];
  const domains = getConfig().domains;

  if (args.file) {
    const file = args.file as string;
    const domain = classifyFile(file);
    lines.push(`## ${file}`);
    lines.push(`Domain: ${domain}`);

    const domainConfig = domains.find(d => d.name === domain);
    if (domainConfig) {
      lines.push(`Allowed imports from: ${domainConfig.allowedImportsFrom.join(', ') || 'any domain (system)'}`);
    }
  } else if (args.crossings) {
    const crossings = findCrossDomainImports(dataDb);
    const violations = crossings.filter(c => !c.allowed);
    const allowed = crossings.filter(c => c.allowed);

    lines.push(`## Cross-Domain Import Analysis`);
    lines.push(`Total crossings: ${crossings.length}`);
    lines.push(`Violations: ${violations.length}`);
    lines.push(`Allowed: ${allowed.length}`);
    lines.push('');

    if (violations.length > 0) {
      lines.push('### Violations (Disallowed Cross-Domain Imports)');
      for (const v of violations.slice(0, 50)) {
        lines.push(`- ${v.source} (${v.sourceDomain}) -> ${v.target} (${v.targetDomain})`);
      }
      if (violations.length > 50) {
        lines.push(`... and ${violations.length - 50} more`);
      }
    }
  } else if (args.domain) {
    const domainName = args.domain as string;
    const files = getFilesInDomain(dataDb, codegraphDb, domainName);
    const config = domains.find(d => d.name === domainName);

    lines.push(`## Domain: ${domainName}`);
    if (config) {
      lines.push(`Allowed imports from: ${config.allowedImportsFrom.join(', ') || 'any domain (system)'}`);
    }
    lines.push('');

    lines.push(`### Routers (${files.routers.length})`);
    for (const r of files.routers) lines.push(`- ${r}`);
    lines.push('');

    lines.push(`### Pages (${files.pages.length})`);
    for (const p of files.pages) lines.push(`- ${p}`);
    lines.push('');

    lines.push(`### Components (${files.components.length})`);
    for (const c of files.components.slice(0, 30)) lines.push(`- ${c}`);
    if (files.components.length > 30) lines.push(`... and ${files.components.length - 30} more`);
  } else {
    lines.push('## Domain Summary');
    for (const domain of domains) {
      lines.push(`- **${domain.name}**: ${domain.routers.length} router patterns, imports from: ${domain.allowedImportsFrom.join(', ') || 'any'}`);
    }
  }

  return text(lines.join('\n'));
}

function handleSchema(args: Record<string, unknown>): ToolResult {
  const lines: string[] = [];
  const models = parsePrismaSchema();

  if (args.mismatches) {
    const mismatches = detectMismatches(models);

    lines.push(`## Schema Mismatches Detected: ${mismatches.length}`);
    lines.push('');

    for (const m of mismatches) {
      lines.push(`### ${m.table}.${m.codeColumn} [${m.severity}]`);
      lines.push(`Code uses "${m.codeColumn}" but this column does NOT exist in the schema.`);
      lines.push(`Files affected:`);
      for (const f of m.files) {
        lines.push(`  - ${f}`);
      }
      lines.push('');
    }

    if (mismatches.length === 0) {
      lines.push('No known mismatches detected in code.');
    }
  } else if (args.table) {
    const tableName = args.table as string;
    const model = models.find(m => m.tableName === tableName || m.name === tableName);

    if (!model) {
      return text(`Model/table "${tableName}" not found in Prisma schema.`);
    }

    lines.push(`## ${model.name} (table: ${model.tableName})`);
    lines.push('');
    lines.push('### Fields');
    for (const field of model.fields) {
      const nullable = field.nullable ? '?' : '';
      const relation = field.isRelation ? ' [RELATION]' : '';
      lines.push(`- ${field.name}: ${field.type}${nullable}${relation}`);
    }
    lines.push('');

    const usage = findColumnUsageInRouters(model.tableName);
    if (usage.size > 0) {
      lines.push('### Column Usage in Routers');
      for (const [col, usages] of usage) {
        const validField = model.fields.find(f => f.name === col);
        const status = validField ? '' : ' [NOT IN SCHEMA]';
        lines.push(`- ${col}${status}: ${usages.length} references`);
      }
    }
  } else if (args.verify) {
    const file = args.verify as string;
    lines.push(`## Schema Verification: ${file}`);
    lines.push('Checking all column references against Prisma schema...');
    lines.push('');

    const projectRoot = getProjectRoot();
    const absPath = ensureWithinRoot(resolve(projectRoot, file), projectRoot);

    if (!existsSync(absPath)) {
      return text(`File not found: ${file}`);
    }

    const source = readFileSync(absPath, 'utf-8');

    // Use configurable db access pattern
    const config = getConfig();
    const dbPattern = config.dbAccessPattern ?? 'ctx.db.{table}';
    const regexStr = dbPattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace('\\{table\\}', '(\\w+)');
    const tableRegex = new RegExp(regexStr + '\\.', 'g');
    const tableRefs = new Set<string>();
    let match;
    while ((match = tableRegex.exec(source)) !== null) {
      tableRefs.add(match[1]);
    }

    for (const table of tableRefs) {
      const model = models.find(m => m.tableName === table || m.name.toLowerCase() === table);
      if (!model) {
        lines.push(`### ${table}: MODEL NOT FOUND IN SCHEMA`);
        continue;
      }

      lines.push(`### ${table} (model: ${model.name})`);
      const fieldNames = new Set(model.fields.map(f => f.name));
      lines.push(`Schema has ${fieldNames.size} fields.`);
      lines.push('');
    }
  } else {
    lines.push(`## Prisma Schema Summary`);
    lines.push(`Models: ${models.length}`);
    lines.push('');

    const mismatches = detectMismatches(models);
    if (mismatches.length > 0) {
      lines.push(`### Active Mismatches: ${mismatches.length}`);
      for (const m of mismatches) {
        lines.push(`- ${m.table}.${m.codeColumn} [${m.severity}]`);
      }
    }
  }

  return text(lines.join('\n'));
}
