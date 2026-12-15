# Phase 2.5: Gap & Enhancement Analyzer Loop

> **Verification laws apply.** Read `.claude/commands/_verification-laws.md` — CR-64 (a gate must prove it can fail), CR-65 (broken and empty may never render identically), and: an audit that does not run commands is not an audit.

> Reference doc for `/massu-golden-path`. Return to main file for overview.

```
[GOLDEN PATH -- PHASE 2.5: GAP & ENHANCEMENT ANALYSIS]
```

## Purpose

After implementation (Phase 2) completes successfully, run a continuous gap and enhancement analysis loop. This phase catches everything implementation missed: incomplete features, missing edge cases, UX gaps, untested paths, accessibility issues, and enhancement opportunities.

**This phase loops until a pass has zero BLOCKING findings (see the blocking rule in `_shared-preamble.md`). Each re-pass covers only what the previous fix commit changed.**

---

## LOOP CONTROLLER

```
iteration = 0
MAX_ITERATIONS = 10

WHILE iteration < MAX_ITERATIONS:
  iteration += 1

  result = Task(subagent_type="gap-analyzer", prompt="
    Gap & Enhancement Analysis -- Iteration {iteration}

    CONTEXT:
    - Plan file: {PLAN_PATH}
    - Implementation is COMPLETE (Phase 2 passed)
    - Your job: find gaps and enhancements the implementation missed

    INSTRUCTIONS:
    1. Read the plan from disk
    2. Read CLAUDE.md and relevant patterns
    3. Review ALL files changed in this session: git diff origin/main --name-only
    4. Run the analysis categories below
    5. For each gap/enhancement found: FIX IT immediately
    6. Report GAPS_DISCOVERED as total found (even if fixed)

    ANALYSIS CATEGORIES:

    A. FUNCTIONAL GAPS
    - Missing error handling (try/catch, error boundaries, toast notifications)
    - Missing loading states (Skeleton, Spinner, disabled buttons during submit)
    - Missing empty states ('No items found' messaging)
    - Missing null guards on nullable fields
    - Missing form validation (required fields, format validation)
    - Incomplete CRUD (create exists but no edit/delete, or vice versa)

    B. UX GAPS
    - Missing success feedback after mutations (toast.success)
    - Missing confirmation for destructive actions (AlertDialog)
    - Missing keyboard navigation (tabIndex, onKeyDown for Enter)
    - Missing responsive behavior (sm:/md:/lg: breakpoints)
    - Inconsistent spacing (layout classes, gap values)
    - Missing breadcrumbs or navigation context

    C. DATA INTEGRITY GAPS
    - Optimistic updates without rollback
    - Missing query invalidation after mutations
    - Stale data after navigation (missing refetch)
    - Missing pagination for large datasets
    - Unhandled serialization edge cases

    D. SECURITY GAPS
    - Missing input validation on handler inputs
    - Exposed sensitive data in responses
    - Missing access controls on new endpoints

    E. PATTERN COMPLIANCE
    - Run bash scripts/massu-pattern-scanner.sh on changed files
    - Check for ESM compliance (.ts extensions, no require())
    - Check for config-driven patterns (no hardcoded project-specific values)
    - Check for TypeScript strict mode compliance

    F. ENHANCEMENT OPPORTUNITIES
    - Type safety improvements (replace 'any' with proper types)
    - Code deduplication (extract shared logic)
    - Performance (unnecessary re-renders, missing caching)
    - Accessibility (aria-labels, alt text, focus management)

    FOR EACH FINDING:
    1. Classify: GAP or ENHANCEMENT
    2. Severity: P0 (broken) / P1 (incorrect) / P2 (polish)
    3. BLOCKING (proven by a failing test or planted defect, breaks a property the change states in writing, lies in code the latest change touched): fix it and verify the fix
    4. Otherwise: record it under 'recorded, not blocking'; do not send it back as more work

    RETURN STRUCTURED RESULT:
    ```
    GAPS_DISCOVERED: [N]   (count of BLOCKING findings)
    ENHANCEMENTS_APPLIED: [N]
    ITEMS_FIXED: [N]

    | # | Type | Severity | Description | File | Fixed |
    |---|------|----------|-------------|------|-------|
    | 1 | GAP | P0 | Missing error boundary | src/... | YES |
    ```
  ")

  gaps = parse GAPS_DISCOVERED from result

  IF gaps == 0:
    Output: "Gap analysis clean in iteration {iteration} -- zero BLOCKING findings"
    BREAK
  ELSE:
    Output: "Iteration {iteration}: {gaps} blocking findings found and fixed, re-analyzing the fix commit's changes..."
    CONTINUE

IF iteration == MAX_ITERATIONS AND gaps > 0:
  Output: "WARNING: Gap analyzer did not converge after {MAX_ITERATIONS} iterations. {gaps} blocking findings remain."
```

---

## RULES

| Rule | Meaning |
|------|---------|
| **Fix during analysis** | The analyzer fixes gaps as it finds them, not just reports |
| **Re-pass required** | After fixes, a pass over what the fix commit changed must find zero BLOCKING findings to exit |
| **P0 gaps block** | Any P0 gap that can't be fixed stops the golden path |
| **Non-blocking enhancements are recorded** | Enhancements that are not BLOCKING are listed under "recorded, not blocking" and land with the work |
| **Pattern scanner gates** | `bash scripts/massu-pattern-scanner.sh` must exit 0 after each iteration |
| **No new files without reason** | Don't create helper files that aren't needed |

---

## WHEN TO SKIP

This phase can be skipped ONLY if:
- The implementation was documentation-only (no source files changed)
- User explicitly says "skip gap analysis"

Otherwise, it runs automatically as part of the golden path.
