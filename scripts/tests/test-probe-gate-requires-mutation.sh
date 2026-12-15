#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────────────────
# test-probe-gate-requires-mutation.sh — CR-72 mutation proof for the ADJUDICATOR.
# plan-2026-07-26-anti-vacuity-9-unproven-gates §4 X-1.
#
# WHY THIS EXISTS. scripts/ops/probe-gate-requires.sh writes the `requires[]` source of
# truth that the whole X-1 contract rests on, and it shipped with ZERO tests — because the
# only way to reach its withdrawal loop was a multi-hour real sweep. On 2026-07-28 its first
# --write run hit `mapfile` (a bash-4 builtin absent from macOS /bin/bash 3.2), `set -u`
# aborted THE LOOP rather than the script, all six withdrawal sweeps were skipped, and the
# probe wrote `probed: true, gates_probed: 409` and exited 0. Nothing went red: the
# drift-guard passed 10/10 over the fabrication, because a provenance block claiming a probe
# had happened was the one thing no check verified.
#
# So this plants THE REAL DEFECT — the historical `mapfile` line, restored by sed into a copy
# of the live script — and demands the repaired denominator gate REFUSE to write and exit 2.
#
# NEGATIVE CONTROL (the half most mutation tests omit): the same copy WITHOUT the mutation
# must exit 0 and write. Without it, "the guard refused" and "the harness never ran the
# script at all" look identical — G7 aimed at the test itself.
#
# Usage: bash scripts/tests/test-probe-gate-requires-mutation.sh
# ─────────────────────────────────────────────────────────────────────────────────────────
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || { echo "FATAL: cannot cd to repo root" >&2; exit 2; }

RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; NC=$'\033[0m'
PROBE="scripts/ops/probe-gate-requires.sh"
[ -r "$PROBE" ] || { echo "FATAL: cannot read $PROBE (M2)." >&2; exit 2; }

# A differential harness that mutates real files must refuse under concurrency, not race.
#
# FOREIGN, not merely present. This asked "is ANY sweep alive?" until 2026-07-29 — and the
# anti-vacuity sweep DISCOVERS every tracked scripts/tests/*.sh and runs it as a child, so
# the check matched the sweep that invoked it and this test FATAL'd on every CI run
# (30428800020: `proven can-fail: 412, failures: 1`). An ancestor is not a competitor.
# See scripts/lib/foreign-sweep-guard.sh.
# shellcheck source=scripts/lib/foreign-sweep-guard.sh
. "$REPO_ROOT/scripts/lib/foreign-sweep-guard.sh"
assert_no_foreign_sweep "this test plants into the repo" || exit 2

PASSED=0; FAILED=0
ok()  { echo "  ${GREEN}PASS${NC}  $1"; PASSED=$((PASSED + 1)); }
bad() { echo "  ${RED}FAIL${NC}  $1"; FAILED=$((FAILED + 1)); }

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/probe-mutation.XXXXXX")" || exit 2
# The mutant must live INSIDE the repo: the script derives REPO_ROOT from BASH_SOURCE, so a
# copy anywhere else would resolve a wrong root and fail for a reason unrelated to the plant.
MUTANT="$REPO_ROOT/scripts/ops/.probe-mutant-$$.sh"
FIXDIR="$REPO_ROOT/.probe-fixture-$$"
# shellcheck disable=SC2329  # invoked by the trap below
cleanup() { rm -rf "$SCRATCH" "$MUTANT" "$FIXDIR"; }
trap cleanup EXIT INT TERM

# ── fixtures: two withdrawable requirements, a stub runner, a throwaway ledger ────────────
mkdir -p "$FIXDIR"
echo a > "$FIXDIR/artifact-a"
echo b > "$FIXDIR/artifact-b"

FIX_SOT="$SCRATCH/gate-requires.json"
python3 - "$FIX_SOT" "$FIXDIR" <<'PY'
import json, os, sys
out, fixdir = sys.argv[1], sys.argv[2]
rel = os.path.relpath(fixdir)
json.dump({
    "version": 1, "_doc": "test fixture",
    "vocabulary": {
        "fixture-a": {"probe": f"test -f {rel}/artifact-a", "remedy": "touch it",
                      "withdraw": [f"{rel}/artifact-a"], "why": "fixture"},
        "fixture-b": {"probe": f"test -f {rel}/artifact-b", "remedy": "touch it",
                      "withdraw": [f"{rel}/artifact-b"], "why": "fixture"},
    },
    "requires": {},
    "provenance": {"probed": False, "probed_at_head": None, "probed_at_utc": None,
                   "registry_gates_at_probe": 0, "gates_probed": 0, "probe_version": 1},
}, open(out, "w"), indent=2)
PY

FIX_REG="$SCRATCH/gate-registry.json"
printf '{"gates":[{"id":"stub-gate-1"},{"id":"stub-gate-2"}]}\n' > "$FIX_REG"

STUB="$SCRATCH/stub-runner.sh"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
# Emits the verdict shape sweep_verdicts() parses. Identical output every run, so any
# adjudication difference is attributable to the withdrawal, never to runner noise.
#
# It ALSO announces its preflight scope, exactly as the real runner does, because the probe
# now asserts that line as a POSITIVE CONTROL that its neutralized ledger reached the runner
# (see run_sweep in probe-gate-requires.sh). A stub that omits behaviour the caller depends
# on is a harness more permissive than production — which is how a check that cannot run at
# all still passes (M3). The count is read from the SoT the probe actually handed us, so
# PLANT 3 below can make it non-zero and prove the control fires.
_sot="${MASSU_REQUIRES_SOT:-}"
if [ -n "$_sot" ] && [ -r "$_sot" ]; then
  _n="$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1])).get("requires",{})))' "$_sot" 2>/dev/null || echo 0)"
else
  _n=0
fi
echo "  preflight       : ${_n} requirement(s) over 2 selected gate(s)"
echo "ok - stub-gate-1"
echo "ok - stub-gate-2"
exit 0
EOF
chmod +x "$STUB"

run_probe() {   # $1 = script path; echoes exit code; output to $SCRATCH/out
  MASSU_PROBE_SOT="$FIX_SOT" MASSU_PROBE_REGISTRY="$FIX_REG" MASSU_PROBE_RUNNER="$STUB" \
    /bin/bash "$1" --write > "$SCRATCH/out" 2>&1
  echo $?
}
sot_probed() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["provenance"]["probed"])' "$FIX_SOT"; }
reset_sot()  { python3 - "$FIX_SOT" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d["requires"] = {}
d["provenance"] = {"probed": False, "probed_at_head": None, "probed_at_utc": None,
                   "registry_gates_at_probe": 0, "gates_probed": 0, "probe_version": 1}
json.dump(d, open(p, "w"), indent=2)
PY
}

echo "══ probe-gate-requires mutation proof ══"
echo "  bash            : ${BASH_VERSION}"
echo "  fixtures        : 2 requirements / 2 stub gates"
echo

# ── NEGATIVE CONTROL: unmutated copy must SUCCEED and WRITE ──────────────────────────────
# Runs first: if the harness cannot make a clean run pass, every later RED is meaningless.
echo "── CONTROL (unmutated) — must adjudicate 2 of 2, write, exit 0 ──"
cp "$PROBE" "$MUTANT"
reset_sot
rc="$(run_probe "$MUTANT")"
if [ "$rc" -eq 0 ]; then ok "clean run exits 0"; else
  bad "clean run exited $rc (expected 0)"; sed -n '1,40p' "$SCRATCH/out"; fi
if grep -q 'requirements adjudicated : 2 of 2' "$SCRATCH/out"; then
  ok "reports its denominator: $(grep -o 'requirements adjudicated : .*' "$SCRATCH/out")"
else bad "no 'requirements adjudicated : 2 of 2' line — the denominator is not reported (M1)"; fi
if [ "$(sot_probed)" = "True" ]; then ok "clean run WROTE the ledger (probed=true)"; else
  bad "clean run did not write the ledger — the harness cannot prove a refusal"; fi
echo

# ── PLANT 1: the ABORTED ADJUDICATION LOOP — the real 2026-07-28 defect's OBSERVABLE state ─
#
# ⚠ THIS PLANT USED TO BE PLATFORM-DEPENDENT, AND WAS THEREFORE DEAD IN CI (run 30493858521).
# It re-introduced the historical vehicle verbatim — `mapfile -t paths < <(…)`, a bash-4
# builtin — which is only a defect where `mapfile` does not exist. macOS /bin/bash is 3.2.57
# so it failed there; the CI runner is bash 5.2.21 where `mapfile` works perfectly, so the
# "planted defect" was correct code and the mutant did exactly what CONTROL does:
#
#     FAIL  mutant exited 0 — expected 2
#     FAIL  no 'adjudicated 0 of 2' — the gate did not report what it counted
#     FAIL  MUTANT WROTE THE LEDGER — the refusal did not hold
#
# All three read as guard defects. The guard was fine; the PLANT could not fire. The test even
# printed `bash : 5.2.21(1)-release` and never asserted anything about it (G9 — the two
# execution paths differ, and only one of them was ever proven).
#
# THE FIX IS TO PLANT THE PROPERTY, NOT THE VEHICLE. What the 2026-07-28 crash actually did
# was reach the WRITE phase having adjudicated ZERO requirements: `mapfile: command not found`
# left `paths` unbound, `set -u` terminated the enclosing LOOP (not the script), all six
# withdrawal sweeps were skipped, and the probe wrote `probed: true, gates_probed: 409` and
# exited 0. `continue` reproduces that observable state exactly — zero adjudications arriving
# at the write phase — and does so identically under bash 3.2 and bash 5.x.
echo "── PLANT 1 (adjudication loop skipped — the real 2026-07-28 defect) — must REFUSE, exit 2 ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]
src = open(p).read()
# Anchored on the withdrawal loop specifically: `for name in $VOCAB_NAMES` appears three
# times in this script and the other two are unrelated passes.
anchor = 'for name in $VOCAB_NAMES; do\n  echo "── withdrawing: $name ──"\n'
if anchor not in src:
    sys.exit("PLANT-ANCHOR-MISSING: the withdrawal loop header has changed shape")
src = src.replace(anchor, anchor + '  continue  # AV-PLANT: adjudicate nothing\n', 1)
open(p, "w").write(src)
PY
PLANT1_RC=$?
if [ "$PLANT1_RC" -ne 0 ]; then bad "plant program FAILED — the anchor has drifted"; fi
# Prove the plant is REAL before trusting the RED it produces. Text presence alone is the G2
# defect (a comment satisfies a grep), so the behavioural assertions below carry the proof:
# CONTROL reports `adjudicated : 2 of 2` and the mutant must report 0 of 2. A plant that
# cannot change that number is vacuous however present its text is.
if grep -q 'AV-PLANT: adjudicate nothing' "$MUTANT"; then ok "plant applied (loop body skips)"; else
  bad "plant NOT applied — a RED below would be unattributable"; fi
reset_sot
rc="$(run_probe "$MUTANT")"
if [ "$rc" -eq 2 ]; then ok "mutant exits 2 (was: exit 0 with a fabricated ledger)"; else
  bad "mutant exited $rc — expected 2"; fi
if grep -q 'adjudicated 0 of 2' "$SCRATCH/out"; then
  ok "names the shortfall: $(grep -o 'adjudicated 0 of 2.*' "$SCRATCH/out" | head -1)"
else bad "no 'adjudicated 0 of 2' — the gate did not report what it counted"; fi
if [ "$(sot_probed)" = "False" ]; then ok "ledger NOT written (probed still false)"; else
  bad "MUTANT WROTE THE LEDGER — the refusal did not hold"; fi
echo

# ── PLANT 2: a crashed withdraw-path extractor must not read as 'no paths' ───────────────
echo "── PLANT 2 (extractor crashes) — must exit 2, not record UNPROBEABLE ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]
src = open(p).read()
start = src.index('  paths_raw="$(python3 -c')
end = src.index('")" || {', start)
src = src[:start] + '  paths_raw="$(python3 -c \'import sys; sys.exit(3)\'' + src[end:]
open(p, "w").write(src)
PY
if grep -q 'sys.exit(3)' "$MUTANT"; then ok "plant applied (extractor forced to exit 3)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
rc="$(run_probe "$MUTANT")"
if [ "$rc" -eq 2 ]; then ok "mutant exits 2 on a dead extractor"; else
  bad "mutant exited $rc — expected 2"; fi
if grep -q 'UNPROBEABLE' "$SCRATCH/out"; then
  bad "recorded UNPROBEABLE — an extractor failure was laundered into a finding"
else ok "did NOT record UNPROBEABLE (the failure stayed a failure)"; fi
if [ "$(sot_probed)" = "False" ]; then ok "ledger NOT written"; else
  bad "MUTANT WROTE THE LEDGER on a dead extractor"; fi
echo

# ── PLANT 3: the neutralization must actually reach the runner ───────────────────────────
# The probe measures which gates require which artifacts by WITHDRAWING one. The runner's
# preflight reads the ledger the probe WRITES and FATALs when a declared-required artifact is
# absent — precisely the state each withdrawal creates. So sweeps must run against a
# neutralized ledger, and a neutralization that silently fails to apply looks exactly like a
# healthy run until the first withdrawal aborts with zero verdicts.
#
# Measured 2026-07-28: that is not hypothetical. The probe succeeded once against an empty
# ledger (dc29151b), and the first re-run after its own output landed died on withdrawal 1.
# This plant hands the runner the UN-neutralized SoT; the probe must refuse.
echo "── PLANT 3 (neutralization defeated) — must REFUSE before withdrawing anything ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]
src = open(p).read()
old = 'export MASSU_REQUIRES_SOT="$NEUTRAL_SOT"'
assert src.count(old) == 1, f"expected 1 export site, found {src.count(old)}"
# Point the runner back at the populated ledger — the exact defect, minus the crash.
src = src.replace(old, 'export MASSU_REQUIRES_SOT="$SOT"  # PLANT: neutralization defeated', 1)
old2 = '  MASSU_REQUIRES_SOT="$NEUTRAL_SOT" ${_sbx[@]+"${_sbx[@]}"} bash "$RUNNER" "$@" 2>&1'
assert src.count(old2) == 1, f"expected 1 chokepoint, found {src.count(old2)}"
src = src.replace(old2, '  MASSU_REQUIRES_SOT="$SOT" ${_sbx[@]+"${_sbx[@]}"} bash "$RUNNER" "$@" 2>&1', 1)
open(p, "w").write(src)
PY
if grep -q 'neutralization defeated' "$MUTANT"; then ok "plant applied (runner handed the populated ledger)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
# The fixture SoT must actually DECLARE something, or the plant is vacuous: handing over an
# empty ledger is indistinguishable from a neutralized one.
python3 - "$FIX_SOT" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["requires"] = {"stub-gate-1": ["artifact-a"]}
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
if [ "$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1]))["requires"]))' "$FIX_SOT")" -gt 0 ]; then
  ok "fixture ledger is non-empty (the plant is not vacuous)"
else bad "fixture ledger empty — PLANT 3 proves nothing"; fi
rc="$(run_probe "$MUTANT")"
if [ "$rc" -eq 2 ]; then ok "mutant exits 2 when the neutralization does not reach the runner"; else
  bad "mutant exited $rc — expected 2"; fi
if grep -q 'did not reach the runner' "$SCRATCH/out"; then
  ok "names the evidence (the preflight positive control fired)"
else bad "refused without naming WHY — an unactionable refusal (M1)"; fi
if [ "$(sot_probed)" = "False" ]; then ok "ledger NOT written"; else
  bad "MUTANT WROTE THE LEDGER despite measuring against its own conclusions"; fi
reset_sot
echo

# ── the tree must be exactly as we found it ──────────────────────────────────────────────
# ── PLANT 4: a gate that REBUILDS a withdrawn artifact — the 2026-11-30 defect ─────────────
# A full probe withdrew .bundle-shasums.json and a real-tree guard ran `npm run build`, which
# put it back mid-sweep: every later gate saw the artifact, the withdrawal measured nothing,
# and the run died at restore unable to name the gate. The probe now runs withdrawn sweeps
# under a write-deny. This stub rebuilds artifact-a whenever it is missing, as such a gate
# does. CONTROL: the rebuild is denied, the gate is named REBUILDS, the ledger does not call
# it REQUIRED, the run exits 0. PLANT: delete the deny — the rebuild lands and the run must
# NOT come back clean.
REBUILD_STUB="$SCRATCH/rebuild-runner.sh"
cat > "$REBUILD_STUB" <<'EOF'
#!/usr/bin/env bash
echo "  preflight       : 0 requirement(s) over 2 selected gate(s)"
if [ ! -e "$STUB_REBUILD" ]; then
  if ( echo a > "$STUB_REBUILD" ) 2>/dev/null; then echo "ok - stub-gate-1"
  else echo "rebuild of $STUB_REBUILD: Operation not permitted"; echo "not ok - stub-gate-1"; fi
else echo "ok - stub-gate-1"; fi
echo "ok - stub-gate-2"
exit 0
EOF
chmod +x "$REBUILD_STUB"
run_rebuild_probe() {
  STUB_REBUILD="$FIXDIR/artifact-a" MASSU_PROBE_SOT="$FIX_SOT" MASSU_PROBE_REGISTRY="$FIX_REG" \
    MASSU_PROBE_RUNNER="$REBUILD_STUB" /bin/bash "$1" --write > "$SCRATCH/out" 2>&1
  echo $?
}
fixture_a_requires_gate1() { python3 -c 'import json,sys
r=json.load(open(sys.argv[1]))["requires"]; print("yes" if "fixture-a" in r.get("stub-gate-1",[]) else "no")' "$FIX_SOT"; }

echo "── PLANT 4 CONTROL (write-deny in force) — the rebuilder is named REBUILDS, not REQUIRED ──"
cp "$PROBE" "$MUTANT"; reset_sot
rc="$(run_rebuild_probe "$MUTANT")"
if [ "$rc" -eq 0 ]; then ok "run with a rebuilding gate exits 0"; else
  bad "run with a rebuilding gate exited $rc (expected 0)"; sed -n '1,60p' "$SCRATCH/out"; fi
if grep -q 'REBUILDS  stub-gate-1' "$SCRATCH/out"; then ok "the rebuilding gate is NAMED"; else
  bad "no 'REBUILDS  stub-gate-1' line — the rebuild was not attributed"; fi
if [ "$(fixture_a_requires_gate1)" = "no" ]; then ok "the rebuilder is not recorded as REQUIRING the artifact"; else
  bad "the ledger records stub-gate-1 as requiring fixture-a — a denied write read as a requirement"; fi
echo

echo "── PLANT 4 (write-deny removed) — the rebuild lands; the run must not come back clean ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]; src = open(p).read()
old = '  _sbx=(sandbox-exec -f "$SBX_PROFILE")\n'
assert src.count(old) == 1, f"expected 1 deny site, found {src.count(old)}"
open(p, "w").write(src.replace(old, '  : # AV-PLANT: write-deny removed\n', 1))
PY
if grep -q 'AV-PLANT: write-deny removed' "$MUTANT"; then ok "plant applied (deny removed)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
rc="$(run_rebuild_probe "$MUTANT")"
if [ "$rc" -ne 0 ] && ! grep -q 'REBUILDS  stub-gate-1' "$SCRATCH/out"; then
  ok "without the deny the run fails (exit $rc) and no rebuild is attributed — the deny is load-bearing"
else bad "without the deny the run still exited $rc / attributed a rebuild — the deny is decoration"; fi
# The plant's rebuild recreated artifact-a and the restore refused to nest the stash; put the
# fixture back so the restoration assertions below judge the probe, not this plant.
echo a > "$FIXDIR/artifact-a"
echo

# ── PLANT 5: a one-requirement write must not erase the other requirements ───────────────
# Until 2026-11-30 the writer replaced each measured gate's WHOLE requirement list, so
# `--requirement X --write` erased every other column and had to be refused (incident
# 2026-11-29) — which made adding ONE vocabulary entry cost a full baseline-plus-every-sweep
# run. The writer now replaces only the (gate, requirement) cells it measured. This stub
# makes gate-1 need artifact-a and gate-2 need artifact-b, so both columns carry a finding.
# CONTROL: a full write records both; a fixture-a-only write keeps gate-2's fixture-b and
# records per-requirement coverage. PLANT: reinstate the whole-row write — fixture-b MUST vanish.
CELL_STUB="$SCRATCH/cell-runner.sh"
cat > "$CELL_STUB" <<'STUB'
#!/usr/bin/env bash
echo "  preflight       : 0 requirement(s) over 2 selected gate(s)"
if [ -e "$CELL_A" ]; then echo "ok - stub-gate-1"; else echo "not ok - stub-gate-1"; fi
if [ -e "$CELL_B" ]; then echo "ok - stub-gate-2"; else echo "not ok - stub-gate-2"; fi
exit 0
STUB
chmod +x "$CELL_STUB"
run_cell_probe() {   # $1 = script path, rest = extra probe args; echoes exit code
  local _s="$1"; shift
  CELL_A="$FIXDIR/artifact-a" CELL_B="$FIXDIR/artifact-b" MASSU_PROBE_SOT="$FIX_SOT" \
    MASSU_PROBE_REGISTRY="$FIX_REG" MASSU_PROBE_RUNNER="$CELL_STUB" \
    /bin/bash "$_s" "$@" --write > "$SCRATCH/out" 2>&1
  echo $?
}
cell() { python3 -c 'import json,sys
d=json.load(open(sys.argv[1])); print(",".join(d["requires"].get(sys.argv[2],[])) or "-")' "$FIX_SOT" "$1"; }
ra_names() { python3 -c 'import json,sys
d=json.load(open(sys.argv[1])); print(",".join(sorted((d["provenance"].get("requirement_adjudication") or {}).keys())) or "-")' "$FIX_SOT"; }

echo "── PLANT 5 CONTROL — a fixture-a-only write keeps gate-2's fixture-b ──"
cp "$PROBE" "$MUTANT"; reset_sot
rc="$(run_cell_probe "$MUTANT")"
if [ "$rc" -eq 0 ] && [ "$(cell stub-gate-1)" = "fixture-a" ] && [ "$(cell stub-gate-2)" = "fixture-b" ]; then
  ok "full write records one finding per column (gate-1: fixture-a, gate-2: fixture-b)"
else bad "full write exited $rc with gate-1='$(cell stub-gate-1)' gate-2='$(cell stub-gate-2)' — the fixture cannot prove a merge"; sed -n '1,40p' "$SCRATCH/out"; fi
if [ "$(ra_names)" = "fixture-a,fixture-b" ]; then ok "per-requirement coverage recorded for both requirements"; else
  bad "requirement_adjudication names '$(ra_names)', expected fixture-a,fixture-b"; fi
rc="$(run_cell_probe "$MUTANT" --requirement fixture-a)"
if [ "$rc" -eq 0 ]; then ok "--requirement fixture-a --write is accepted (exit 0)"; else
  bad "--requirement fixture-a --write exited $rc"; sed -n '1,40p' "$SCRATCH/out"; fi
if [ "$(cell stub-gate-2)" = "fixture-b" ] && [ "$(cell stub-gate-1)" = "fixture-a" ]; then
  ok "the unmeasured column survived (gate-2 still requires fixture-b)"
else bad "a one-requirement write changed other cells: gate-1='$(cell stub-gate-1)' gate-2='$(cell stub-gate-2)'"; fi
echo

echo "── PLANT 5 (whole-row write reinstated) — the other column must be ERASED, proving the cell rule is load-bearing ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]; src = open(p).read()
old = "    kept = [n for n in prior_requires.get(gid, []) if not (gid in measured and n in replace_cols)]\n"
assert src.count(old) == 1, f"expected 1 cell-merge site, found {src.count(old)}"
open(p, "w").write(src.replace(old, "    kept = [] if gid in measured else list(prior_requires.get(gid, []))  # AV-PLANT: whole-row write\n", 1))
PY
if grep -q 'AV-PLANT: whole-row write' "$MUTANT"; then ok "plant applied (whole-row write)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
rc="$(run_cell_probe "$MUTANT")"
rc2="$(run_cell_probe "$MUTANT" --requirement fixture-a)"
if [ "$rc" -eq 0 ] && [ "$rc2" -eq 0 ] && [ "$(cell stub-gate-2)" = "-" ]; then
  ok "with the whole-row write, gate-2's fixture-b is erased — the cell rule is what keeps it"
else bad "plant did not erase the other column (rc=$rc/$rc2, gate-2='$(cell stub-gate-2)') — the cell rule is decoration"; fi
echo

# ── PLANT 6: the baseline must run under the SAME sandbox as a withdrawal ─────────────────
# Measured 2026-11-30: being under sandbox-exec at all fails 5 of command-exec.test.ts's 27
# tests with every artifact present (ps is refused, exit 126). While only the withdrawn arm
# was sandboxed, such a gate flipped OK -> FAIL and was recorded REQUIRED for an artifact it
# never reads. This stub's gate-1 fails exactly when sandboxed and reads no artifact.
# CONTROL: the baseline is sandboxed too, gate-1 fails it, and nothing is recorded.
# PLANT: sandbox only when something is withdrawn — gate-1 MUST be mis-recorded.
SBX_STUB="$SCRATCH/sandbox-sensitive-runner.sh"
cat > "$SBX_STUB" <<'STUB'
#!/usr/bin/env bash
echo "  preflight       : 0 requirement(s) over 2 selected gate(s)"
if ps -o rss= -p $$ >/dev/null 2>&1; then echo "ok - stub-gate-1"; else echo "not ok - stub-gate-1"; fi
echo "ok - stub-gate-2"
exit 0
STUB
chmod +x "$SBX_STUB"
run_sbx_probe() {   # $1 = script path; echoes exit code
  MASSU_PROBE_SOT="$FIX_SOT" MASSU_PROBE_REGISTRY="$FIX_REG" MASSU_PROBE_RUNNER="$SBX_STUB" \
    /bin/bash "$1" --requirement fixture-a --write > "$SCRATCH/out" 2>&1
  echo $?
}

echo "── PLANT 6 CONTROL — a gate that only fails when sandboxed is NOT recorded as requiring anything ──"
if ps -o rss= -p $$ >/dev/null 2>&1; then ok "precondition: ps works outside a sandbox (the stub can tell the two states apart)"; else
  bad "precondition: ps fails outside a sandbox — PLANT 6 cannot distinguish the arms"; fi
cp "$PROBE" "$MUTANT"; reset_sot
rc="$(run_sbx_probe "$MUTANT")"
if [ "$rc" -eq 0 ] && [ "$(cell stub-gate-1)" = "-" ]; then
  ok "the sandbox-sensitive gate fails its baseline too and is not annotated"
else bad "exit $rc, gate-1='$(cell stub-gate-1)' — the baseline and the withdrawal differ in more than the withdrawal"; sed -n '1,40p' "$SCRATCH/out"; fi
echo

echo "── PLANT 6 (baseline unsandboxed) — the gate must be MIS-RECORDED, proving the shared sandbox is load-bearing ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]; src = open(p).read()
old = '  write_deny_profile || return 2\n  _sbx=(sandbox-exec -f "$SBX_PROFILE")\n'
assert src.count(old) == 1, f"expected 1 sandbox site, found {src.count(old)}"
new = ('  if [ -s "$MANIFEST" ]; then  # AV-PLANT: baseline unsandboxed\n'
       '    write_deny_profile || return 2\n    _sbx=(sandbox-exec -f "$SBX_PROFILE")\n  fi\n')
open(p, "w").write(src.replace(old, new, 1))
PY
if grep -q 'AV-PLANT: baseline unsandboxed' "$MUTANT"; then ok "plant applied (baseline unsandboxed)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
rc="$(run_sbx_probe "$MUTANT")"
if [ "$rc" -eq 0 ] && [ "$(cell stub-gate-1)" = "fixture-a" ]; then
  ok "with an unsandboxed baseline, gate-1 is recorded as requiring fixture-a it never reads — the shared sandbox is what prevents it"
else bad "plant did not mis-record gate-1 (rc=$rc, gate-1='$(cell stub-gate-1)') — the shared sandbox is decoration"; sed -n '1,40p' "$SCRATCH/out"; fi
echo

# ── PLANT 7: the probe reads the runner's per-gate result line, for EVERY gate kind ───────
# Until 2026-12-02 the parser read `OK [id]` / `── id` lines. A scanner gate prints neither:
# its header carries a title after the id and its verdicts are indented and keyed by DEFECT
# name. So all 140 scanner gates were unmeasurable. This stub prints exactly that layout,
# with the standard `ok - <id>` / `not ok - <id>` line as the only per-gate verdict.
# CONTROL: gate-1's line flips when fixture-a is withdrawn, so it is recorded REQUIRED.
# PLANT: restore the old parser — the scanner layout yields no verdict and nothing is recorded.
SCAN_STUB="$SCRATCH/scanner-layout-runner.sh"
cat > "$SCAN_STUB" <<'STUB'
#!/usr/bin/env bash
echo "  preflight       : 0 requirement(s) over 2 selected gate(s)"
echo "── stub-gate-1 — Check 1: a scanner check"
echo "   OK    [some-defect-name] went RED. This is a gate."
if [ -e "$SCAN_A" ]; then echo "ok - stub-gate-1"; else echo "not ok - stub-gate-1"; fi
echo "── stub-gate-2 — Check 2: another scanner check"
echo "   OK    [other-defect-name] went RED. This is a gate."
echo "ok - stub-gate-2"
exit 0
STUB
chmod +x "$SCAN_STUB"
run_scan_probe() {   # $1 = script path; echoes exit code
  SCAN_A="$FIXDIR/artifact-a" MASSU_PROBE_SOT="$FIX_SOT" MASSU_PROBE_REGISTRY="$FIX_REG" \
    MASSU_PROBE_RUNNER="$SCAN_STUB" /bin/bash "$1" --requirement fixture-a --write > "$SCRATCH/out" 2>&1
  echo $?
}

echo "── PLANT 7 CONTROL — a scanner-layout gate is measured through its result line ──"
cp "$PROBE" "$MUTANT"; reset_sot
rc="$(run_scan_probe "$MUTANT")"
if [ "$rc" -eq 0 ] && [ "$(cell stub-gate-1)" = "fixture-a" ] && [ "$(cell stub-gate-2)" = "-" ]; then
  ok "scanner-layout gate-1 recorded as requiring fixture-a; gate-2 not"
else bad "exit $rc, gate-1='$(cell stub-gate-1)' gate-2='$(cell stub-gate-2)' — the result line was not read"; sed -n '1,40p' "$SCRATCH/out"; fi
echo

echo "── PLANT 7 (old parser restored) — scanner-layout gates must yield NO measurement ──"
cp "$PROBE" "$MUTANT"
python3 - "$MUTANT" <<'PY'
import sys
p = sys.argv[1]; src = open(p).read()
old = 'for m in re.finditer(r"^(ok|not ok) - (\\S+)$", text, re.M):\n'
assert src.count(old) == 1, f"expected 1 result-line parser, found {src.count(old)}"
new = ('for m in re.finditer(r"^(OK|FAIL)\\s+\\[([^\\]]+)\\]", text, re.M):  # AV-PLANT: old parser\n'
       '    rows[m.group(2)] = m.group(1)\n'
       'for m in re.finditer(r"^(?!)(ok|not ok) - (\\S+)$", text, re.M):\n')
open(p, "w").write(src.replace(old, new, 1))
PY
if grep -q 'AV-PLANT: old parser' "$MUTANT"; then ok "plant applied (old parser)"; else
  bad "plant NOT applied — RED below unattributable"; fi
reset_sot
rc="$(run_scan_probe "$MUTANT")"
if [ "$(cell stub-gate-1)" = "-" ] && [ "$rc" -ne 0 ]; then
  ok "with the old parser the scanner-layout gate is not measured (exit $rc) — the result line is load-bearing"
else bad "plant did not lose the measurement (rc=$rc, gate-1='$(cell stub-gate-1)') — the result-line parser is decoration"; fi
echo

echo "── restoration ──"
for f in artifact-a artifact-b; do
  if [ -f "$FIXDIR/$f" ]; then ok "fixture $f restored"; else bad "fixture $f NOT restored — a withdrawal leaked"; fi
done

echo
echo "══ paths proven RED : $PASSED   paths UNPROVEN : $FAILED ══"
[ "$FAILED" -eq 0 ] || exit 1
exit 0
