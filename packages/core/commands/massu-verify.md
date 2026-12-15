---
name: massu-verify
description: "When user says 'verify', 'run verification', 'check everything', or needs to run all VR-* verification checks with mandatory proof output before claiming work is complete"
allowed-tools: Bash(*), Read(*), Grep(*), Glob(*)
---
name: massu-verify

> **Shared rules apply.** Read `.claude/commands/_shared-preamble.md` before proceeding. CR-5, CR-12 enforced.

# Massu Verify: Comprehensive Verification Protocol

## Objective

Run ALL applicable VR-* verification checks and produce proof output. This command validates current work against CLAUDE.md patterns and produces verifiable evidence.

---

## NON-NEGOTIABLE RULES

- **Proof > Claims** - Show command output, not summaries
- **ALL checks run** - Do not skip any applicable verification
- **Failing checks block** - Any failing check or test blocks "complete" status; other findings are recorded, not blocking (see the blocking rule in `_shared-preamble.md`)
- **No assumptions** - Query schema AND data, don't guess
- **Plan Coverage** - Verify ALL plan items, not just code quality
- **VR-CONFIG mandatory** - For config-driven features, verify config values match code expectations
- **VR-TEST mandatory** - ALL tests MUST pass, tests are NEVER optional
- **FIX BLOCKING FINDINGS (CR-9)** - A finding blocks only if it is proven by a failing test or planted defect, breaks a property the change states in writing, and lies in code the latest change touched. Fix those immediately and search the codebase for the same pattern (fix all instances of that bug). Every other finding goes under "recorded, not blocking" and lands with the work.

---

## TEST REQUIREMENT (MANDATORY)

**ALL tests MUST pass before verification can be marked complete. Tests are NEVER optional.**

```bash
{{verify.test | default("declare verification.LANG.test in massu.config.yaml")}}
# Expected: Exit 0, ALL tests pass
```

| Test State | Action | Verification Complete? |
|------------|--------|------------------------|
| All tests pass | Proceed | YES |
| Any test fails | Fix the failures | NO |
| Tests not run | Run tests first | NO |
| "Tests not applicable" | INVALID - tests are ALWAYS applicable | NO |

**Why This Is Mandatory:**
- "Tests are optional" escape hatch led to false "complete" claims
- Tests catch regressions other checks miss
- Production-grade means ALL tests pass

---

## BLOCKING-FINDINGS AUDIT LOOP

**This command does NOT complete until a pass finds ZERO BLOCKING findings and the test gate passes on the final bytes.**

### The Rule

```
AUDIT LOOP:
  1. Run ALL verification checks
  2. Count BLOCKING findings (record non-blocking findings separately)
  3. IF blocking > 0:
       - Fix the blocking findings
       - Re-run only what the fix commit changed, plus the test gate on the final bytes
  4. IF blocking == 0:
       - CERTIFIED COMPLETE
```

### Completion Requirement

| Scenario | Action |
|----------|--------|
| Audit finds 3 blocking issues | Fix all 3, re-check what the fix changed |
| Re-check finds 1 blocking issue | Fix it, re-check what that fix changed |
| Re-check finds 0 blocking issues | **NOW** complete |

**Each re-check covers only what the previous fix commit changed. If the same property draws blocking findings in two passes running, stop patching and redesign, starting from an external search.**

---

## DOMAIN-SPECIFIC PATTERN LOADING

Based on verification scope, load relevant pattern files:

| Domain | Pattern File | Load When |
|--------|--------------|-----------|
| Tool modules | `.claude/patterns/tool-patterns.md` | Verifying MCP tools |
| Config | `.claude/patterns/config-patterns.md` | Verifying config changes |
| Hooks | `.claude/patterns/hook-patterns.md` | Verifying hook changes |
| Build issues | `.claude/patterns/build-patterns.md` | Investigating failures |

---

## VR-* VERIFICATION PROTOCOLS

### VR-FILE: File Existence Verification
```bash
# For each file claimed to be created/modified:
ls -la [file_path]
# Expected: File listed with size > 0
# Failure: File not found or size 0
```

### VR-GREP: Code Presence Verification
```bash
# For each code pattern claimed to be added:
grep -n "[pattern]" [file]
# Expected: Match with line number
# Failure: No matches found
```

### VR-NEGATIVE: Removal Verification (CRITICAL)
```bash
# For each pattern claimed to be removed:
grep -rn "[removed_pattern]" {{paths.source}}/ | wc -l
# Expected: 0
# Failure: Any matches found
```

### VR-BUILD: Build Integrity Verification
```bash
{{verify.build | default("(this stack declares no build step)")}}
# Expected: Exit 0, "Build complete" message
# Failure: Exit non-zero or errors
```

### VR-TYPE: Type Safety Verification
```bash
{{verify.type | default("declare verification.LANG.type in massu.config.yaml")}}
# Expected: 0 errors
# Failure: Any type errors
```

### VR-COUNT: Instance Count Verification
```bash
# For verifying all instances updated:
grep -c "[pattern]" [file]
# Expected: Exact count matching plan
```

### VR-CONFIG: Config-Code Alignment Verification (CRITICAL)

**Config existence does not equal correctness. A config key can exist with completely wrong values.**

```bash
# VR-CONFIG-001: Validate config file
node -e "const yaml = require('yaml'); const fs = require('fs'); yaml.parse(fs.readFileSync('massu.config.yaml', 'utf-8'));"

# VR-CONFIG-002: Extract ALL config keys used in code
grep -rn "getConfig()" {{paths.source}}/ | sed 's/.*\(config\.[a-zA-Z_]*\).*/\1/' | sort -u

# VR-CONFIG-003: Verify config values match code expectations
grep -rn "toolPrefix\|config\." {{paths.source}}/ | head -20
```

**VR-CONFIG Alignment Checklist:**
```markdown
| Config Key | Code Expects | Match? | Status |
|------------|--------------|--------|--------|
| toolPrefix | string | YES/NO | PASS/FAIL |
| paths.source | valid path | YES/NO | PASS/FAIL |
```

| When to Run VR-CONFIG | Situation |
|----------------------|-----------|
| ALWAYS | Feature uses config-driven values |
| ALWAYS | Bug fix for "tool not found" or "wrong prefix" |
| ALWAYS | After config changes |
| ALWAYS | Planning/auditing config-driven features |

### VR-TOOL-REG: Tool Registration Verification (CRITICAL)
```bash
# For EACH MCP tool claimed to be "implemented":

# 1. Verify tool module file exists
ls -la packages/core/src/[module].ts

# 2. Verify definitions are exported
grep "export.*getXToolDefinitions" packages/core/src/[module].ts

# 3. CRITICAL: Verify tool is REGISTERED in tools.ts
grep "getXToolDefinitions\|isXTool\|handleXToolCall" packages/core/src/tools.ts
# Expected: Match found for the tool module
# Failure: 0 matches = tool NOT callable (just created)
```

**Why this matters**: Build/type checks pass when code compiles, but don't verify tools are REGISTERED. A tool module that exists but isn't wired into tools.ts is USELESS to users.

### VR-RENDER: Component Render Verification (CRITICAL)
```bash
# For EACH UI component claimed to be "implemented":

# 1. Verify component file exists
ls -la src/components/[feature]/ComponentName.tsx

# 2. Verify component is exported
grep "export.*ComponentName" src/components/[feature]/index.ts

# 3. CRITICAL: Verify component is RENDERED in a page
grep "<ComponentName" src/app/**/page.tsx
# Expected: Match found in at least one page file
# Failure: 0 matches = component NOT implemented (just created)
```

**Why this matters**: Build/type checks pass when code compiles, but don't verify components are USED. A component that exists but isn't rendered in any page is USELESS to users.

### VR-INTEGRATION: Full Integration Verification
```bash
# Module is imported AND registered AND build passes
grep "[ModuleName]" packages/core/src/tools.ts && {{verify.build | default("(this stack declares no build step)")}}
# Expected: Both checks pass
```

### VR-REUSE: Component/Code Reuse Verification
```bash
# BEFORE creating new module, search for existing:
grep -rn "[functionality]" {{paths.source}}/

# Expected: Use existing or document why new needed
```

### VR-FLOW: User Flow Verification
```bash
# For each button/action, trace complete path:
# 1. Button onClick handler exists
grep "onClick={" [component]

# 2. Handler calls API
grep "api\.[router]\.[procedure]" [component]

# 3. Response handled
grep "onSuccess\|onError\|toast\." [component]

# 4. UI updates
grep "refetch\|invalidate\|set" [component]
```

### VR-STATES: State Completeness Verification
```bash
# For data fetching components, verify all states:
# Loading state
grep "isLoading\|isPending" [file]

# Error state
grep "isError\|error\s*&&" [file]

# Empty state
grep "length === 0\|EmptyState" [file]

# Expected: All states handled
```

### VR-PROPS: Interface Chain Verification (CRITICAL)

**Trace EVERY interface/type through the module hierarchy to verify it reaches its destination.**

```bash
# Step 1: Find where type is defined
grep "interface.*Props" [parent_component] | grep "[propName]"

# Step 2: Verify type is exported
grep "export.*TypeName" [source_file]

# Step 3: Verify type is imported where needed
grep "import.*TypeName" [consumer_file]

# Step 4: Verify type is used correctly
grep "TypeName" [consumer_file] | grep -v "import"
```

```markdown
### VR-PROPS Chain Trace
| Type | Source | Consumer 1 | Consumer 2 | Used? | Status |
|------|--------|------------|------------|-------|--------|
| ToolResult | tools.ts | module.ts | handler | YES/NO | PASS/FAIL |
```

### VR-HANDLER: Tool/Button Handler Verification (CRITICAL)

**For EVERY tool or button, verify the handler exists AND does something.**

```bash
# Step 1: Find all tool definitions or buttons with onClick
grep -rn "name:.*_tool_\|onClick={" [component_or_module]

# Step 2: For each, find the handler
grep "case.*tool_name\|const [handlerName] = " [file]

# Step 3: Verify handler does something (not empty)
grep -A 10 "case.*tool_name\|const [handlerName] = " [file] | grep "return\|api\.\|toast\.\|set\|router"
```

**Common failures:**
- `onClick={handleSomething}` but `handleSomething` not defined
- `onClick={() => {}}` - empty handler
- `onClick={handleSomething}` but `handleSomething` only logs to console

```markdown
### VR-HANDLER Verification
| Tool/Action | Handler | Defined? | Does Something? | Status |
|-------------|---------|----------|-----------------|--------|
| tool_action | handleAction | YES | Returns result | PASS |
| Delete button | handleDelete | YES | Empty function | FAIL |
```

### VR-API-CONTRACT: Frontend-Backend Contract Verification (CRITICAL)

**Verify frontend calls EXACTLY match backend procedure definitions.**

```bash
# Step 1: Find frontend API calls
grep -rn "api\.[router]\.[procedure]" src/components/ src/app/

# Step 2: Verify procedure exists in router
grep "[procedure]:" src/server/api/routers/[router].ts

# Step 3: Verify input schema matches
# Frontend call:
grep -A 5 "api\.[router]\.[procedure]" [component] | grep "mutate\|useQuery"

# Backend expects:
grep -A 10 "[procedure]:" src/server/api/routers/[router].ts | grep "input"
```

**Common failures:**
- Frontend calls `api.users.getUser` but backend has `api.users.getUserById`
- Frontend sends `{ id }` but backend expects `{ userId }`
- Frontend expects return type that backend doesn't return

```markdown
### VR-API-CONTRACT Matrix
| Frontend Call | Backend Procedure | Exists? | Input Matches? | Status |
|---------------|-------------------|---------|----------------|--------|
| api.users.getById | users.getById | YES | YES | PASS |
| api.products.create | products.create | YES | NO (missing field) | FAIL |
```

### VR-ENV: Environment Variable Parity

**Verify all required environment variables exist across all deployment environments.**

```bash
# Step 1: Find all env var usage
grep -rn "process.env\." {{paths.source}}/ src/ | sed 's/.*\(process\.env\.[a-zA-Z_]*\).*/\1/' | sort -u

# Step 2: Compare to .env.example
cat .env.example | grep -v "^#" | cut -d= -f1 | sort

# Step 3: Verify each env var is documented
```

```markdown
### VR-ENV Matrix
| Variable | .env.example | CI/CD | Status |
|----------|--------------|-------|--------|
| DATABASE_URL | YES | YES | PASS |
| API_KEY | YES | NO | FAIL |
```

### VR-RUNTIME: Runtime Behavior Verification

**After ALL other VR-* checks pass, verify feature actually WORKS at runtime.**

```markdown
### VR-RUNTIME Manual Verification Checklist

For each feature/change:
1. [ ] Start dev server or run the tool
2. [ ] Navigate to affected page or invoke affected command
3. [ ] Perform the action being implemented
4. [ ] Verify expected result occurs
5. [ ] Check for errors in output/console
6. [ ] Verify data persisted (if applicable)

### Runtime Test Results
| Feature | Action Taken | Expected Result | Actual Result | Status |
|---------|--------------|-----------------|---------------|--------|
| [feature] | [action] | [expected] | [actual] | PASS/FAIL |
```

**Why this is last**: All other VR-* verifications check that code EXISTS and COMPILES. VR-RUNTIME verifies it actually WORKS.

### VR-DEFAULTS: Default Value Alignment

**Verify default values in code match default values in config.**

```bash
# Find code defaults
grep -rn "default:" {{paths.source}}/
grep -rn "?? '" {{paths.source}}/ | grep -v node_modules
```

```markdown
### VR-DEFAULTS Matrix
| Field | Config Default | Code Default | Match? | Status |
|-------|---------------|--------------|--------|--------|
| toolPrefix | 'massu' | 'massu' | YES | PASS |
| priority | 'normal' | 'high' | NO | FAIL |
```

### VR-PLAN-COVERAGE: Plan Item Coverage Verification (CRITICAL)
```markdown
## Plan Coverage Verification

### Step 1: Extract Plan Items
Read the plan document and extract ALL deliverables:

| Item # | Type | Description | Expected Location | Verification | Status |
|--------|------|-------------|-------------------|--------------|--------|
| P-001 | FILE | module.ts | {{paths.source}}/ | ls -la | PENDING |
| P-002 | TOOL | tool_action | tools.ts | grep | PENDING |
| P-003 | REMOVAL | old_pattern | all files | grep = 0 | PENDING |

### Step 2: Verify EACH Item
For each plan item, run appropriate VR-* check:
- FILE items: VR-FILE (ls -la)
- TOOL items: VR-GREP + VR-TOOL-REG
- MODULE items: VR-GREP
- REMOVAL items: VR-NEGATIVE
- CONFIG items: VR-CONFIG

### Step 3: Calculate Coverage
Coverage = (Verified Items / Total Items) * 100

| Metric | Value |
|--------|-------|
| Total Plan Items | [N] |
| Verified | [X] |
| Coverage | [X/N]% |

### Step 4: Gate Check
- Coverage 100%: PASS
- Coverage < 100%: FAIL (list missing items)
```

**Why this matters**: Code quality verification proves code is CORRECT. Plan coverage verification proves code is COMPLETE. Both are required.

---

## PATTERN COMPLIANCE CHECKS

### Mandatory Pattern Scanner
```bash
bash scripts/massu-pattern-scanner.sh
# Exit 0 = PASS
# Non-zero = FAIL (show violations)
```

---

## SECURITY VERIFICATION

### No Secrets Staged
```bash
git diff --cached --name-only | grep -E '\.(env|pem|key|secret)' && echo "FAIL: Secrets staged" || echo "PASS: No secrets staged"
```

### No Credentials in Code
```bash
grep -rn "sk-\|password.*=.*['\"]" --include="*.ts" --include="*.tsx" {{paths.source}}/ src/ | grep -v "process.env" | wc -l
# Expected: 0
```

---

## VERIFICATION REPORT FORMAT

```markdown
## MASSU VERIFY REPORT

### Timestamp
[Date/Time]

### Work Being Verified
[Description of work/changes]

---

## VR-FILE Verification
| File | Status | Proof |
|------|--------|-------|
| [path] | PASS/FAIL | [ls -la output] |

---

## VR-GREP Verification
| Pattern | File | Status | Proof |
|---------|------|--------|-------|
| [pattern] | [file] | PASS/FAIL | Line N: [match] |

---

## VR-NEGATIVE Verification
| Removed Pattern | Status | Count | Proof |
|-----------------|--------|-------|-------|
| [pattern] | PASS/FAIL | 0/N | [grep output] |

---

## VR-BUILD Verification
```bash
{{verify.build | default("(this stack declares no build step)")}}
```
**Status**: PASS/FAIL
**Output**: [build output summary]

---

## VR-TYPE Verification
```bash
{{verify.type | default("declare verification.LANG.type in massu.config.yaml")}}
```
**Status**: PASS/FAIL
**Errors**: 0/N

---

## VR-CONFIG Verification (Config Changes Only)

### Config-Code Alignment Analysis
**Config File**: massu.config.yaml

#### Config Keys (Actual)
**Result**: `[list of keys found]`

#### Code Expected Keys
**Result**: `[list of keys code expects]`

#### Alignment Matrix
| Config Key | Code Expects | Match? | Status |
|------------|--------------|--------|--------|
| [key1] | [expected1] | YES/NO | PASS/FAIL |

**VR-CONFIG Status**: PASS (100% alignment) / FAIL (X mismatches)

---

## Pattern Compliance
| Check | Command | Result | Status |
|-------|---------|--------|--------|
| Pattern Scanner | bash scripts/massu-pattern-scanner.sh | Exit 0/N | PASS/FAIL |

---

## Security Checks
| Check | Status | Proof |
|-------|--------|-------|
| Secrets staged | PASS/FAIL | [output] |
| Credentials in code | PASS/FAIL | 0/N matches |

---

## SUMMARY

### Pass/Fail Counts

**Code Quality Gate:**
- VR-FILE: X/X PASS
- VR-GREP: X/X PASS
- VR-NEGATIVE: X/X PASS
- VR-BUILD: PASS/FAIL
- VR-TYPE: PASS/FAIL
- VR-CONFIG: X/X PASS (config-code alignment verified)
- VR-TOOL-REG: X/X PASS (tools registered)
- Patterns: X/X PASS
- Security: X/X PASS

**Plan Coverage Gate:**
- Total Plan Items: [N]
- Verified: [X]
- Coverage: [X/N]% (MUST be 100%)
- Plan Coverage: PASS/FAIL

### Overall Status
**DUAL VERIFICATION: PASSED / FAILED**

| Gate | Status |
|------|--------|
| Code Quality | PASS/FAIL |
| Plan Coverage | PASS/FAIL ([X]/[N] = [X]%) |

**BOTH gates must PASS for verification to be complete.**

### Gaps Found (If Any)
| # | Type | Issue | Required Fix |
|---|------|-------|--------------|
| 1 | [type] | [description] | [fix needed] |
```

---

## PARALLEL VERIFICATION WITH AGENTS

For faster verification, use **Task agents** to run independent checks simultaneously.

### Agent-Based Parallel Verification (RECOMMENDED)

```markdown
### Launch Parallel Verification Agents (single message, all at once)
- Agent 1: "Run pattern scanner" -> bash scripts/massu-pattern-scanner.sh
- Agent 2: "Run TypeScript check" -> {{verify.type | default("declare verification.LANG.type in massu.config.yaml")}}
- Agent 3: "Run unit tests" -> {{verify.test | default("declare verification.LANG.test in massu.config.yaml")}}
```

### Benefits

| Approach | Time | Notes |
|----------|------|-------|
| Sequential | 5-10 min | Each check waits for previous |
| **Agent Parallel** | **2-4 min** | All checks run simultaneously |

---

## QUICK VERIFICATION (Minimal)

For quick checks without full report:

```bash
# Run all critical checks
bash scripts/massu-pattern-scanner.sh && \
{{verify.type | default("declare verification.LANG.type in massu.config.yaml")}} && \
{{verify.build | default("(this stack declares no build step)")}} && \
echo "QUICK VERIFY: PASS"
```

---

## SESSION STATE UPDATE

After verification, update `session-state/CURRENT.md`:

```markdown
## MASSU VERIFY SESSION

### Verification Run
- **Date**: [timestamp]
- **Work Verified**: [description]
- **Result**: VERIFIED / FAILED

### Verification Summary
| Category | Checks | Passed | Failed |
|----------|--------|--------|--------|
| VR-FILE | N | N | 0 |
| VR-GREP | N | N | 0 |
| VR-NEGATIVE | N | N | 0 |
| VR-BUILD | 1 | 1 | 0 |
| VR-TYPE | 1 | 1 | 0 |
| VR-CONFIG | N | N | 0 |
| Patterns | N | N | 0 |
| Security | N | N | 0 |

### Gaps Found (If Any)
[List of issues requiring fixes]

### Next Action
[What needs to happen next]
```

---

## MANDATORY: PLAN DOCUMENT UPDATE (If Verifying Plan Work)

**If verification was for work from a plan document, the plan MUST be updated.**

### Plan Document Update (Add to TOP of plan)

```markdown
# IMPLEMENTATION STATUS

**Plan**: [Plan Name]
**Status**: VERIFIED COMPLETE / VERIFIED PARTIAL
**Last Updated**: [YYYY-MM-DD HH:MM]
**Verified By**: Claude Code (Massu Verify)

## Verification Summary

| # | Task/Item | Status | VR-* Proof | Date |
|---|-----------|--------|------------|------|
| 1 | [Task] | VERIFIED | VR-BUILD: Pass | [date] |
| 2 | [Task] | VERIFIED | VR-GREP: Found | [date] |

## Verification Evidence

### All VR-* Checks
- VR-FILE: [N] files verified
- VR-GREP: [N] patterns found
- VR-BUILD: Exit 0
- VR-TYPE: 0 errors
- VR-CONFIG: Config-code alignment confirmed
- Pattern Scanner: Exit 0
```

### VR-PLAN-STATUS Verification

```bash
grep "IMPLEMENTATION STATUS" [plan_file]
grep "VERIFIED\|COMPLETE" [plan_file]
# Expected: Matches found
```

---

## VR-PLAN: VERIFICATION PLANNING STEP

**Before executing ANY verification checks, ENUMERATE all applicable VR-* checks first.**

Complete this enumeration before running any commands:

```markdown
### VR-PLAN: Verification Strategy

**Work being verified**: [description]
**Domains touched**: [tools / config / hooks / build / tests]

| # | VR-* Check | Target | Why Applicable | Status |
|---|------------|--------|----------------|--------|
| 1 | VR-BUILD | Full project | Always required | PENDING |
| 2 | VR-TYPE | Full project | Always required | PENDING |
| 3 | VR-TEST | Full project | Always required | PENDING |
| ... | ... | ... | ... | ... |

**Total checks planned**: [N]
```

### Always Include These

| Check | Condition |
|-------|-----------|
| VR-BUILD, VR-TYPE, VR-TEST | ALWAYS |
| VR-FILE, VR-GREP | Files created/modified |
| VR-NEGATIVE | Code removed |
| VR-CONFIG | Config changes |
| VR-TOOL-REG | New MCP tools |
| VR-HANDLER, VR-API-CONTRACT | Tool handlers, frontend-backend calls |
| VR-PLAN-COVERAGE | Implementing a plan |
| VR-RUNTIME | After all other checks pass |

---

## AUTO-LEARNING PROTOCOL (MANDATORY after every fix/finding)

**After EVERY fix or finding, the system MUST automatically learn. This is NOT optional.**

### Step 1: Record Correct vs Incorrect Pattern
Update session state with the WRONG vs CORRECT pattern discovered.

### Step 2: Add to Pattern Scanner (if grep-able)
If the bad pattern is detectable by grep, add check to `scripts/massu-pattern-scanner.sh`.

### Step 3: Search Codebase-Wide (CR-9)
`grep -rn "[bad_pattern]" {{paths.source}}/` - fix ALL instances of the same issue.

---

## START NOW

1. Identify work to verify
2. **Self-review**: Before running any automated checks, review your own changes and challenge your assumptions. Ask: "What did I assume about the schema, imports, or edge cases? What could break?" This catches cheap errors before the heavy machinery runs.
3. **Run VR-PLAN: Enumerate ALL applicable VR-* checks with targets**
4. Load relevant domain patterns
5. Run pattern scanner first
6. Execute all VR-* checks **from VR-PLAN enumeration** in dependency order
7. Run security checks
8. Produce verification report
9. Update session state
10. If any BLOCKING findings: list fixes needed; list the rest as "recorded, not blocking"
11. If ZERO BLOCKING findings and the test gate passes: report VERIFIED

**Remember: Show the actual command output, not summaries.**
