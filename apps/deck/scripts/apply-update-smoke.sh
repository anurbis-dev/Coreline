#!/usr/bin/env bash
# The mandatory update of an installed Coreline Deck, end to end, in CI (ADR-0056). The installed (old) app is started
# with --smoke-apply-update: it serves the newer build's files from a stub server that requires that version, runs the
# same start check as a real start, downloads and verifies the update, installs it, and restarts. The restarted app
# writes result.json with its own version. Passes when that version is the newer one.
#
#   apply-update-smoke.sh <old app executable> <folder with the newer build's files> <work folder> [app switches...]
#
# APPLY_TIMEOUT (seconds, default 300) bounds the wait for the restarted app.

set -u
app=$1
updates=$2
work=$3
shift 3

rm -rf "$work"
mkdir -p "$work/feed"
for f in "$updates"/latest*.yml "$updates"/*.exe "$updates"/*.zip "$updates"/*.AppImage "$updates"/*.blockmap; do
  [ -f "$f" ] && cp "$f" "$work/feed/"
done
echo "feed:"
ls -l "$work/feed"

code=0
"$app" "$@" --smoke-apply-update "$work" >"$work/old.log" 2>&1 || code=$?
echo "the old version exited with $code"
tail -n 60 "$work/old.log"

restarted() { [ -f "$work/result.json" ] && grep -q '"phase": "restarted"' "$work/result.json"; }
failed() { [ -f "$work/result.json" ] && grep -q '^  "error": "' "$work/result.json"; }
for _ in $(seq 1 "${APPLY_TIMEOUT:-300}"); do
  if restarted || failed; then break; fi
  sleep 1
done

echo "result:"
cat "$work/result.json" 2>/dev/null || echo "no result written"
restarted && grep -q '"ok": true' "$work/result.json"
