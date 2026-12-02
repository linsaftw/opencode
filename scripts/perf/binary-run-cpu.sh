#!/usr/bin/env bash
# Process-tree CPU of a BUILT opencode binary running one short standalone turn.
# Usage: scripts/perf/binary-run-cpu.sh <path-to-binary> <runs=3> <work-dir>
# Mirrors run-standalone-cpu.sh but runs the artifact, so the figure excludes Bun's TypeScript transpile.
# /usr/bin/time reports the waited-for tree (CLI parent + its serve child) user+sys, so short-lived
# children are included. Every run gets a fresh XDG tree and an empty config. No real model is used
# (--model none/none) and proxies are closed to keep network work out of the measurement.
set -euo pipefail
BIN="${1:?path to built opencode binary}"
RUNS="${2:-3}"
WORK="${3:?work dir}"
[[ -x "$BIN" ]] || { echo "not executable: $BIN" >&2; exit 1; }
PROJ="$WORK/project"
mkdir -p "$PROJ"
[[ -d "$PROJ/.git" ]] || git -C "$PROJ" init -q
for run in $(seq 1 "$RUNS"); do
  base="$WORK/run-$run-$$"
  mkdir -p "$base/data" "$base/state" "$base/config" "$base/cache" "$base/home"
  ( cd "$PROJ" && /usr/bin/time -f "tree_user=%U tree_sys=%S wall=%e maxrss_kb=%M" -o "$base/time.txt" \
      env HOME="$base/home" XDG_DATA_HOME="$base/data" XDG_STATE_HOME="$base/state" \
      XDG_CONFIG_HOME="$base/config" XDG_CACHE_HOME="$base/cache" \
      HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
      "$BIN" run --standalone --format json --model none/none "reply OK" \
      >"$base/out.jsonl" 2>"$base/stderr.log" ) || true
  echo "run=$run mode=run $(tail -1 "$base/time.txt")"
done
