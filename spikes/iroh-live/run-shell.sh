#!/usr/bin/env bash
# Throwaway. Runs one frame transport test in a shell app and prints its result
# line and the CPU of the app's processes.
# Usage: run-shell.sh <test name> <command...>     (inside nix develop .#irohLiveSpike)
set -u
TEST=$1; shift
OUT=$(mktemp)
ILTEST=$TEST "$@" > $OUT 2>&1 & APP=$!
descendants() { local p; for p in $(cat /proc/$1/task/*/children 2>/dev/null); do echo $p; descendants $p; done; }
case $TEST in *hidden)
  # Proof that the window is minimized during the hidden window.
  sleep 22; echo "  window state at 22 s: $(env -u LD_LIBRARY_PATH xprop -name 'ilspike frame transport' _NET_WM_STATE 2>&1 | head -1)" ;;
*)
  sleep 10
  PIDS=$(echo $APP $(descendants $APP) | tr ' ' ',')
  pidstat -u -p $PIDS 1 12 | awk '/^Average/ && $3 ~ /^[0-9]+$/ { printf "  cpu %-22s %6.1f\n", $NF, $8; sum += $8 } END { printf "  cpu total (100 = one core) %.1f\n", sum }'
esac
wait $APP
grep -a -E "^(ws )?(out|in|enc|host|failed)" $OUT || tail -5 $OUT
