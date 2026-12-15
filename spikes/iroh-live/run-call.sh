#!/usr/bin/env bash
# Throwaway. A whole call: the call-tauri app sends one stream to three watchers
# and shows three remote streams. Prints the app's CPU (all its processes).
# Usage: run-call.sh <w>x<h> <fps> <page|native> [app binary]   (inside nix develop .#irohLiveSpike)
set -u
SIZE=$1; FPS=$2; MODE=$3
D=$(cd "$(dirname "$0")" && pwd)
APPBIN=${4:-$D/call-tauri/src-tauri/target/release/ilspike-call-tauri}
B=$D/node/target/release/ilspike
T=$(mktemp -d)
W=${SIZE%x*}; H=${SIZE#*x}
PEERS=; PIDS=
for i in 1 2 3; do
  $B push --width $W --height $H --fps $FPS --i420 --no-audio --seconds 75 > $T/peer$i.out 2> $T/peer$i.err & PIDS="$PIDS $!"
done
for i in 1 2 3; do
  for _ in $(seq 1 60); do [ -s $T/peer$i.out ] && break; sleep 0.25; done
  PEERS="$PEERS,$(head -1 $T/peer$i.out)"
done
ILCALL=$SIZE:$FPS:$MODE ILPEERS=${PEERS#,} timeout 80 $APPBIN > $T/app.out 2> $T/app.err & APP=$!
for _ in $(seq 1 80); do grep -q "^ticket " $T/app.out && break; sleep 0.25; done
TK=$(grep "^ticket " $T/app.out | head -1 | cut -d' ' -f2)
for i in 1 2 3; do
  $B watch "$TK" --frames $((FPS * 30)) --no-stamp > $T/watch$i.out 2> $T/watch$i.err & PIDS="$PIDS $!"
done
descendants() { local p; for p in $(cat /proc/$1/task/*/children 2>/dev/null); do echo $p; descendants $p; done; }
sleep 15
ALL=$(echo $APP $(descendants $APP) | tr ' ' ',')
pidstat -u -p $ALL 1 20 | awk '/^Average/ && $3 ~ /^[0-9]+$/ && $8 > 0.5 { printf "  cpu %-18s %6.1f\n", $NF, $8 } /^Average/ && $3 ~ /^[0-9]+$/ { sum += $8 } END { printf "  cpu total (100 = one core) %.1f\n", sum }'
wait $APP
grep -a -E "^(call|failed)" $T/app.out || tail -5 $T/app.err
for i in 1 2 3; do grep -a summary $T/watch$i.out | sed -E 's/delay.*decoder/decoder/' || echo "watcher $i: no summary"; done
kill $PIDS 2>/dev/null; wait 2>/dev/null
echo "logs: $T"
