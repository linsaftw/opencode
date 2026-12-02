#!/usr/bin/env bash
# Cold boot CPU of a BUILT opencode binary's `serve --stdio --port 0`, measured from /proc (utime+stime).
# Usage: scripts/perf/binary-boot-cpu.sh <path-to-binary> <runs=5> <fresh|shared-cache> <work-dir>
# Mirrors serve-boot-cpu.sh but runs the artifact instead of `bun src/index.ts`, so the number excludes
# Bun's TypeScript transpile (64% of the source-run boot cost) and is the figure production actually pays.
# Every run gets fresh XDG data/state/config; `shared-cache` reuses one XDG_CACHE_HOME across runs.
# Blocks on the stdio ready line ({"url"}) instead of polling, then stops only its own pid.
set -euo pipefail
BIN="${1:?path to built opencode binary}"
RUNS="${2:-5}"
MODE="${3:-fresh}"
WORK="${4:?work dir}"
[[ -x "$BIN" ]] || { echo "not executable: $BIN" >&2; exit 1; }
mkdir -p "$WORK"
SHARED_CACHE="$WORK/cache-shared"
TICKS="$(getconf CLK_TCK)"
PROJ="$WORK/project"
mkdir -p "$PROJ"
[[ -d "$PROJ/.git" ]] || git -C "$PROJ" init -q
cd "$PROJ"
for run in $(seq 1 "$RUNS"); do
  base="$WORK/run-$run-$$"
  cache="$base/cache"
  [[ "$MODE" == shared-cache ]] && cache="$SHARED_CACHE"
  mkdir -p "$base/data" "$base/state" "$base/config" "$cache" "$base/home"
  coproc SRV {
    exec env HOME="$base/home" XDG_DATA_HOME="$base/data" XDG_STATE_HOME="$base/state" \
      XDG_CONFIG_HOME="$base/config" XDG_CACHE_HOME="$cache" \
      HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
      "$BIN" serve --stdio --port 0 2>"$base/stderr.log"
  }
  read -r -u "${SRV[0]}" ready
  stat=$(cut -d' ' -f14,15 "/proc/$SRV_PID/stat")
  ticks=$(( ${stat% *} + ${stat#* } ))
  rss=$(awk '/VmHWM/ {print $2}' "/proc/$SRV_PID/status" 2>/dev/null || echo 0)
  echo "run=$run ready=$ready cpu_s=$(echo "scale=2; $ticks / $TICKS" | bc) peak_rss_kb=$rss"
  kill -TERM "$SRV_PID" 2>/dev/null || true
  wait "$SRV_PID" 2>/dev/null || true
done
