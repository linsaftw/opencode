#!/usr/bin/env bash
# Cold-start CPU of a BUILT opencode binary's stdio server with a config tree copied from a real install.
# Usage: scripts/perf/binary-config-cpu.sh <binary> <config-source-dir|empty> <runs=3> <work-dir>
# The point is to separate base boot from user-config cost (MCP servers, plugins, agents, commands),
# which is the dominant part of a cold start on a real machine.
# CPU is /usr/bin/time rusage for the server process itself (WCHAN after the ready line, then TERM),
# so it counts exactly the work done before the server announced itself as ready.
set -euo pipefail
BIN="$(realpath "${1:?binary}")"
SRC="${2:?config source dir or 'empty'}"
RUNS="${3:-3}"
WORK="${4:?work dir}"
mkdir -p "$WORK"
for run in $(seq 1 "$RUNS"); do
  b="$WORK/run-$run-$$"
  mkdir -p "$b"/{data,state,config,cache,home,proj}
  [[ "$SRC" == empty ]] || cp -r "$SRC/." "$b/config/"
  ( cd "$b/proj" && git init -q )
  (
    cd "$b/proj"
    exec /usr/bin/time -f "%U %S %e %M" -o "$b/time.txt" \
      env HOME="$b/home" XDG_DATA_HOME="$b/data" XDG_STATE_HOME="$b/state" \
      XDG_CONFIG_HOME="$b/config" XDG_CACHE_HOME="$b/cache" \
      HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
      "$BIN" serve --stdio --port 0 >"$b/out.log" 2>"$b/err.log"
  ) &
  pid=$!
  ready=""
  for _ in $(seq 1 1200); do
    ready="$(head -1 "$b/out.log" 2>/dev/null || true)"
    [[ -n "$ready" ]] && break
    sleep 0.05
  done
  # Let /usr/bin/time flush its own report only after the server exits.
  pkill -TERM -P "$pid" 2>/dev/null || true
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  echo "run=$run ready=${ready:0:38} rusage=\"$(cat "$b/time.txt" 2>/dev/null | tr '\n' ' ')\""
done
