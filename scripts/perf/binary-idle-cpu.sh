#!/usr/bin/env bash
# TRUE IDLE CPU, context switches and RSS of a BUILT opencode binary's `serve --stdio --port 0`.
# Usage: scripts/perf/binary-idle-cpu.sh <path-to-binary> <seconds=180> <runs=3> <work-dir>
# Boots the server under a fresh isolated HOME/XDG tree with closed proxies, blocks on the stdio ready
# line, then samples /proc/<pid>/stat (utime+stime) and /proc/<pid>/status (RSS, context switches) every
# 5 s with NO client attached and no request of any kind. CPU is reported per 30 s bucket, so post-boot
# settling is visible separately from the steady state a long-lived server actually pays.
# Only its own pid is stopped.
set -euo pipefail
BIN="$(realpath "${1:?path to built opencode binary}")"
SECONDS_IDLE="${2:-180}"
RUNS="${3:-3}"
WORK="${4:?work dir}"
[[ -x "$BIN" ]] || { echo "not executable: $BIN" >&2; exit 1; }
mkdir -p "$WORK"
TICKS="$(getconf CLK_TCK)"
PROJ="$WORK/project"
mkdir -p "$PROJ"
[[ -d "$PROJ/.git" ]] || git -C "$PROJ" init -q

cpu_ticks() { local s; s=$(cut -d' ' -f14,15 "/proc/$1/stat"); echo $(( ${s% *} + ${s#* } )); }
status_field() { awk -v k="$2:" '$1 == k { print $2 }' "/proc/$1/status" 2>/dev/null || echo 0; }

for run in $(seq 1 "$RUNS"); do
  base="$WORK/idle-$run-$$"
  mkdir -p "$base"/{data,state,config,cache,home}
  coproc SRV {
    cd "$PROJ" && exec env HOME="$base/home" XDG_DATA_HOME="$base/data" XDG_STATE_HOME="$base/state" \
      XDG_CONFIG_HOME="$base/config" XDG_CACHE_HOME="$base/cache" \
      HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
      "$BIN" serve --stdio --port 0 2>"$base/stderr.log"
  }
  read -r -u "${SRV[0]}" ready
  pid="$SRV_PID"

  start=$(date +%s)
  tick0=$(cpu_ticks "$pid")
  vol0=$(status_field "$pid" voluntary_ctxt_switches)
  invol0=$(status_field "$pid" nonvoluntary_ctxt_switches)
  rss0=$(status_field "$pid" VmRSS)
  samples=("0:0:$rss0")
  while :; do
    sleep 5
    now=$(( $(date +%s) - start ))
    samples+=("$now:$(( $(cpu_ticks "$pid") - tick0 )):$(status_field "$pid" VmRSS)")
    (( now >= SECONDS_IDLE )) && break
  done
  vol1=$(status_field "$pid" voluntary_ctxt_switches)
  invol1=$(status_field "$pid" nonvoluntary_ctxt_switches)

  echo "run=$run ready=${ready:0:32} idle_s=$SECONDS_IDLE vcsw=$(( vol1 - vol0 )) ivcsw=$(( invol1 - invol0 ))" \
    "rss_start_kb=$rss0 rss_end_kb=$(status_field "$pid" VmRSS) hwm_kb=$(status_field "$pid" VmHWM)"
  echo "  series(t:cum_cpu_s:rss_kb)=${samples[*]// /,}"
  windows=""
  for (( i = 0; i + 6 < ${#samples[@]}; i++ )); do
    a="${samples[i]%%:*}"
    b="${samples[i + 6]%%:*}"
    ca="${samples[i]#*:}"; ca="${ca%%:*}"
    cb="${samples[i + 6]#*:}"; cb="${cb%%:*}"
    windows+="$(awk -v a="$a" -v b="$b" -v ca="$ca" -v cb="$cb" -v ticks="$TICKS" \
      'BEGIN { s = (cb - ca) / ticks; printf "%.0f-%.0fs=%.3fs(%.2f%%) ", a, b, s, 100 * s / (b - a) }')"
  done
  echo "  windows(30s)=$windows"

  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
done
