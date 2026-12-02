#!/usr/bin/env bash
# Per-turn server CPU of a BUILT opencode binary driving a scripted streamed conversation.
# Usage: scripts/perf/binary-turn-cpu.sh <path-to-binary> <runs=3> <work-dir> [turns=100]
# Starts scripts/perf/fake-openai-server.ts as an OpenAI-compatible provider, boots `opencode serve`
# against it in a fresh XDG tree, then drives N conversations per run and reports the server's own
# utime+stime delta from /proc. Only the server process is measured, so harness cost is excluded.
# No live daemon is contacted, nothing is installed, and proxies are closed.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
BIN="$(realpath "${1:?path to built opencode binary}")"
RUNS="${2:-3}"
WORK="${3:?work dir}"
TURNS="${4:-100}"
[[ -x "$BIN" ]] || { echo "not executable: $BIN" >&2; exit 1; }
mkdir -p "$WORK"
TICKS="$(getconf CLK_TCK)"
cd "$ROOT"

provider_port="${PROVIDER_PORT:-49801}"
server_port="${SERVER_PORT:-49802}"

PORT="$provider_port" bun scripts/perf/fake-openai-server.ts >"$WORK/provider.log" 2>&1 &
PROVIDER_PID=$!
cleanup() {
  [[ -n "${SERVER_PID:-}" ]] && kill "$SERVER_PID" 2>/dev/null || true
  kill "$PROVIDER_PID" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 100); do
  curl -s -o /dev/null -m1 "http://127.0.0.1:$provider_port/v1/models" && break
  sleep 0.05
done

cpu_ticks() { local s; s="$(cut -d' ' -f14,15 "/proc/$1/stat")"; echo $(( ${s% *} + ${s#* } )); }

for run in $(seq 1 "$RUNS"); do
  base="$WORK/run-$run-$$"
  mkdir -p "$base"/{data,state,config,cache,home}
  password="turn-$$-$run"
  HOME="$base/home" XDG_DATA_HOME="$base/data" XDG_STATE_HOME="$base/state" \
  XDG_CONFIG_HOME="$base/config" XDG_CACHE_HOME="$base/cache" \
  HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
  OPENCODE_SERVER_PASSWORD="$password" \
  OPENCODE_CONFIG_CONTENT="{\"provider\":{\"openai\":{\"settings\":{\"baseURL\":\"http://127.0.0.1:$provider_port/v1\",\"apiKey\":\"x\"}}}}" \
    "$BIN" serve --port "$server_port" >"$base/server.log" 2>&1 &
  SERVER_PID=$!
  code=""
  for _ in $(seq 1 600); do
    code="$(curl -s -o /dev/null -m2 -w '%{http_code}' -u "opencode:$password" "http://127.0.0.1:$server_port/api/info" || true)"
    [[ "$code" == 200 ]] && break
    sleep 0.1
  done
  [[ "${code:-}" == 200 ]] || { echo "FAIL server boot" >&2; tail -30 "$base/server.log" >&2; exit 1; }

  OPENCODE_SERVER_PASSWORD="$password" bun scripts/perf/drive-conversations.ts "http://127.0.0.1:$server_port" 10 >"$base/warmup.json"

  before="$(cpu_ticks "$SERVER_PID")"
  wall_start="$(date +%s%N)"
  OPENCODE_SERVER_PASSWORD="$password" bun scripts/perf/drive-conversations.ts "http://127.0.0.1:$server_port" "$TURNS" >"$base/drive.json"
  wall_end="$(date +%s%N)"
  after="$(cpu_ticks "$SERVER_PID")"

  us=$(( (after - before) * 1000000 / TICKS ))
  wall_us=$(( (wall_end - wall_start) / 1000 ))
  echo "run=$run turns=$TURNS server_cpu_ms=$(awk "BEGIN{printf \"%.2f\", $us/1000}") per_turn_ms=$(awk "BEGIN{printf \"%.3f\", $us/1000/$TURNS}") wall_ms=$(awk "BEGIN{printf \"%.0f\", $wall_us/1000}") peak_rss_kb=$(awk '/VmHWM/ {print $2}' "/proc/$SERVER_PID/status")"

  kill -TERM "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
done
