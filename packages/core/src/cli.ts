// Copyright (c) 2026 Massu. All rights reserved.
// Licensed under BSL 1.1 - see LICENSE file for details.

/**
 * Massu CLI Entry Point
 *
 * Routes subcommands to handlers, falls through to MCP server mode
 * when no subcommand is provided (backward compatible).
 *
 * Usage:
 *   npx massu init            - Full project setup
 *   npx massu doctor          - Health check
 *   npx massu install-hooks   - Install hooks only
 *   npx massu validate-config - Validate configuration
 *   npx @massu/core           - MCP server mode (no args)
 */

import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { bootstrapNodeOrExit } from './lib/node-bootstrap.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const args = process.argv.slice(2);
const subcommand = args[0];

async function main(): Promise<void> {
  // CHOKEPOINT (Layer 2, CR-70 / plan-2026-07-22-zero-onus-hook-node-bootstrap): the FIRST
  // statement in main(), ABOVE the dispatch switch. Because it sits above the switch it
  // covers BOTH the `hook-runner` path AND the no-subcommand MCP-server path of the one bin
  // — a hook can never launch under a Node the server would reject. At/above the Node floor
  // this is a single version compare (fast path); below floor it re-execs under a compatible
  // Node discovered from a strict absolute-path allowlist, or fails LOUD with a copy-paste
  // remedy. Never a silent hook crash (incident 2026-07-22-native-abi-hooks-bare-node-launch).
  bootstrapNodeOrExit(process.argv.slice(2));

  switch (subcommand) {
    case 'init': {
      const { runInit } = await import('./commands/init.ts');
      await runInit();
      break;
    }
    case 'doctor': {
      const { runDoctor } = await import('./commands/doctor.ts');
      await runDoctor(args.slice(1));
      break;
    }
    case 'login': {
      const { runLogin } = await import('./commands/login.ts');
      await runLogin(args.slice(1));
      break;
    }
    case 'heal': {
      // P5-001 (plan-massu-resilience-layer1): rebuild the native better-sqlite3
      // binding for the running Node. `--check` is non-mutating (exit 1 on mismatch).
      const { runHeal } = await import('./commands/heal.ts');
      const result = await runHeal(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'logout': {
      const { runLogout } = await import('./commands/login.ts');
      await runLogout();
      break;
    }
    case 'install-hooks': {
      const { runInstallHooks } = await import('./commands/install-hooks.ts');
      await runInstallHooks();
      break;
    }
    case 'hook-runner': {
      // Dynamic hook dispatcher — invoked by Claude Code's hook command lines
      // (settings.json -> `npx -y @massu/core@<version> hook-runner <name>`).
      // Closes P-003 by resolving the hook file at fire-time instead of baking
      // an absolute npx-cache path at install-time.
      const { runHookRunner } = await import('./commands/hook-runner.ts');
      const result = await runHookRunner(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'install-commands': {
      const { runInstallCommands } = await import('./commands/install-commands.ts');
      await runInstallCommands();
      break;
    }
    case 'permissions': {
      const { handlePermissionsSubcommand } = await import('./commands/permissions.ts');
      const result = await handlePermissionsSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'db': {
      // Incident 2026-07-13: one schema change corrupted the live 135 MB memory.db,
      // and recovery depended on a snapshot that existed BY LUCK. This makes recovery
      // a control instead of a coincidence.
      const { handleDbSubcommand } = await import('./commands/db.ts');
      const result = await handleDbSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'license': {
      const { handleLicenseSubcommand } = await import('./commands/license.ts');
      const result = await handleLicenseSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'changelog': {
      const { handleChangelogSubcommand } = await import('./commands/changelog.ts');
      const result = await handleChangelogSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'memory': {
      // `massu memory embed-backfill` — vector-backfill the memory + knowledge
      // corpus (distinct from the md-file massu_memory_backfill MCP tool).
      const sub = args[1];
      if (sub === 'embed-backfill') {
        const { runMemoryEmbedBackfill } = await import('./commands/memory-embed-backfill.ts');
        const result = await runMemoryEmbedBackfill(args.slice(2));
        process.exit(result.exitCode);
        return;
      }
      // 4B (B-13). These four are CLI-ONLY and there is deliberately NO MCP tool for
      // them: each one writes to (or authorises writing to) the operator's irreplaceable
      // memory, and an MCP tool is MODEL-CALLABLE — the model being precisely the actor
      // this slice exists to constrain. A drift-guard asserts these names never appear in
      // tools.ts.
      if (sub === 'render' || sub === 'restore' || sub === 'adopt' || sub === 'unrender' || sub === 'prune-noise') {
        const { runMemoryRenderCli } = await import('./commands/memory-render-cli-entry.ts');
        const result = await runMemoryRenderCli(sub, args.slice(2));
        process.stdout.write(`${result.output}\n`);
        process.exit(result.exitCode);
        return;
      }
      // Slice 5 (B-06). CLI-ONLY, like the 4B commands above: accept/refuse admit a
      // foreign trust domain's bytes into this repo's memory — an MCP tool would put
      // that in the MODEL's reach (the actor this slice constrains). No MCP tool maps
      // to these; a drift-guard asserts it.
      if (sub === 'review' || sub === 'accept' || sub === 'refuse' || sub === 'share' || sub === 'trust' || sub === 'purge') {
        const { runMemoryShareCli } = await import('./commands/memory-share-cli.ts');
        const result = await runMemoryShareCli(sub, args.slice(2));
        process.stdout.write(`${result.output}\n`);
        process.exit(result.exitCode);
        return;
      }
      // P8-007/P8-008. CLI-ONLY like the commands above: `repair` rewrites the database
      // file, so it must never be model-callable. memory-repair-cli.test.ts asserts it.
      if (sub === 'inspect' || sub === 'repair') {
        const { runMemoryRepairCli } = await import('./commands/memory-repair-cli.ts');
        const result = await runMemoryRepairCli(sub, args.slice(2));
        process.stdout.write(`${result.output}\n`);
        process.exit(result.exitCode);
        return;
      }
      process.stderr.write(
        `Unknown memory subcommand: ${sub ?? '(none)'}\n` +
          `Usage: massu memory <embed-backfill | render --dry-run | restore [--from <stamp>] | ` +
          `adopt [--dry-run] | unrender [--all | --file <rel>] [--dry-run] | ` +
          `review | accept <hash> | refuse <hash> | share <id> | trust <repo> --fingerprint <hex> | purge --shared | ` +
          `inspect [--db <path>] | repair [--db <path>] [--dry-run] [--yes]>\n`
      );
      process.exit(1);
      return;
    }
    case 'rule': {
      const { handleRuleSubcommand } = await import('./commands/rule.ts');
      const result = await handleRuleSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'sync': {
      const { runSyncCommand } = await import('./commands/sync.ts');
      process.exit((await runSyncCommand(args.slice(1))).exitCode);
      return;
    }
    case 'replay': {
      const { runReplayCommand } = await import('./commands/replay.ts');
      process.exit((await runReplayCommand(args.slice(1))).exitCode);
      return;
    }
    case 'consolidate': {
      const { runConsolidateCommand } = await import('./commands/consolidate.ts');
      const result = await runConsolidateCommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'show-template': {
      const { runShowTemplate } = await import('./commands/show-template.ts');
      await runShowTemplate(args.slice(1));
      break;
    }
    case 'watch': {
      const { runWatch } = await import('./commands/watch.ts');
      const result = await runWatch(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'refresh-log': {
      const { runRefreshLog } = await import('./commands/refresh-log.ts');
      const result = await runRefreshLog(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case 'validate-config': {
      const { runValidateConfig } = await import('./commands/doctor.ts');
      await runValidateConfig();
      break;
    }
    case 'config': {
      await handleConfigSubcommand(args.slice(1));
      break;
    }
    case 'adapters': {
      const { handleAdaptersSubcommand } = await import('./commands/adapters.ts');
      const result = await handleAdaptersSubcommand(args.slice(1));
      process.exit(result.exitCode);
      return;
    }
    case '--help':
    case '-h': {
      printHelp();
      break;
    }
    case '--version':
    case '-v': {
      printVersion();
      break;
    }
    default: {
      // P-E-027 (plan-stage-e-low-info-sweep): differentiate "no
      // subcommand" (legitimate MCP-server entry) from "unknown
      // subcommand" (customer typo). Previously both fell through
      // silently to MCP stdio mode, which made `npx @massu/core foo`
      // hang the terminal with no error message — customer thinks
      // they invoked something; actually their terminal is now an
      // MCP server waiting for JSON-RPC on stdin.
      if (subcommand && !subcommand.startsWith('-')) {
        process.stderr.write(
          `Error: Unknown subcommand '${subcommand}'.\n` +
            `Run \`npx @massu/core --help\` for the list of available subcommands.\n` +
            `To start the MCP server, run without a subcommand (e.g. \`npx @massu/core\`).\n`
        );
        process.exit(2);
      }
      // No subcommand: fall through to MCP server mode (backward
      // compatible with `npx @massu/core` and `npx @massu/core --stdio`).
      await import('./server.ts');
    }
  }
}

async function handleConfigSubcommand(configArgs: string[]): Promise<void> {
  const sub = configArgs[0];
  const flags = new Set(configArgs.slice(1));
  switch (sub) {
    case 'refresh': {
      const { runConfigRefresh } = await import('./commands/config-refresh.ts');
      const result = await runConfigRefresh({
        dryRun: flags.has('--dry-run'),
        skipCommands: flags.has('--skip-commands'),
        autoYes: flags.has('--yes') || flags.has('-y'),
      });
      process.exit(result.exitCode);
      return;
    }
    case 'validate': {
      const { runValidateConfig } = await import('./commands/doctor.ts');
      await runValidateConfig();
      return;
    }
    case 'upgrade': {
      const { runConfigUpgrade } = await import('./commands/config-upgrade.ts');
      const result = await runConfigUpgrade({
        rollback: flags.has('--rollback'),
        ci: flags.has('--ci') || flags.has('--yes'),
      });
      process.exit(result.exitCode);
      return;
    }
    case 'doctor': {
      // Same flags as top-level `massu doctor` (P8-008): two dispatch sites, one parser.
      const { runDoctor } = await import('./commands/doctor.ts');
      await runDoctor(configArgs.slice(1));
      return;
    }
    case 'check-drift': {
      const { runConfigCheckDrift } = await import('./commands/config-check-drift.ts');
      const result = await runConfigCheckDrift({ verbose: flags.has('--verbose') });
      process.exit(result.exitCode);
      return;
    }
    case '--help':
    case '-h':
    case undefined: {
      printConfigHelp();
      return;
    }
    default: {
      process.stderr.write(`massu: unknown config subcommand: ${sub}\n`);
      printConfigHelp();
      process.exit(1);
      return;
    }
  }
}

function printHelp(): void {
  console.log(`
Massu AI - Engineering Governance Platform

Usage:
  massu <command>

Commands:
  init              Set up Massu AI in your project (one command, full setup)
  doctor            Check installation health
  login             Store your API key user-level in ~/.massu/credentials (git-safe).
                    Interactive: hidden prompt. Non-interactive (CI/agent): set
                    MASSU_API_KEY (recommended), or pipe (echo "$KEY" | massu login);
                    --key <k> works but exposes the key to shell history. Never hangs
                    without a TTY. Use --no-verify to skip the online check.
  logout            Remove the stored user-level API key
  install-hooks     Install/update Claude Code hooks
  install-commands  Install/update slash commands (use --skip-permissions to opt out of MCP allowlist seeding)
  show-template     Print the resolved variant of a bundled template (e.g. for diffs)
  watch             Run the file-watcher daemon (auto-refresh on stack changes)
  refresh-log [N]   Show the last N watcher auto-refresh events
  validate-config   Validate massu.config.yaml (alias: config validate)
  config <sub>      Config lifecycle: refresh | validate | upgrade | doctor | check-drift
  permissions <sub> MCP permission lifecycle: install | verify | check-drift
  license <sub>     License/tier gate: check --min <free|pro|team|enterprise>
  changelog <sub>   CHANGELOG generation / verification: generate | verify
  adapters <sub>    Third-party adapter registry: list | refresh | search | add-local | remove-local | install | resign
  rule <sub>        Auto-learning rule-candidate side-effects: record-shown <prompt_hash>
  consolidate       Run the memory consolidation pass (--dry-run, --json, --budget-ms N)
  sync --history    Upload this project's past sessions to the dashboard (--dry-run to count only)
  replay <sub>      Upload this project's conversations for Session Replay, off by default: on | off | status | delete

Options:
  --help, -h        Show this help message
  --version, -v     Show version

Getting started:
  npx massu init              # Full setup in one command
  npx massu init --help       # Show all init options (--ci, --force, --template)
  npx massu config --help     # Show config subcommands

Documentation: https://massu.ai/docs
`);
}

function printConfigHelp(): void {
  console.log(`
massu config <subcommand>

Subcommands:
  refresh       Re-run detection and apply changes to massu.config.yaml.
                  --dry-run        Print diff and exit without writing.
                  --skip-commands  Don't re-template .claude/commands/.
                  --yes, -y        Auto-apply without prompting (CI / scripts).
  validate      Validate massu.config.yaml (alias of \`massu validate-config\`).
  upgrade       Migrate a v1 config to schema_version=2.
                  --rollback   Restore from .bak file.
                  --ci, --yes  Non-interactive mode (no prompts).
  doctor        Run the full health check (alias of \`massu doctor\`).
  check-drift   CI-safe drift gate; exits 1 on drift.
                  --verbose    Print detailed changes to stdout.

Examples:
  npx massu config refresh --dry-run
  npx massu config upgrade --ci
  npx massu config check-drift --verbose
`);
}

function printVersion(): void {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8'));
    console.log(`massu v${pkg.version}`);
  } catch {
    console.log('massu v0.1.0');
  }
}

main().catch((err) => {
  console.error(`massu: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
