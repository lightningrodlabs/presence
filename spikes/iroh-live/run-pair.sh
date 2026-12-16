#!/usr/bin/env bash
# Throwaway. Runs `ilspike push` with one `ilspike watch` and prints CPU and delay.
# Usage: run-pair.sh "<global args>" "<push args>" "<watch args>" [bin]
# Run inside `nix develop .#irohLiveSpike`.
set -u
G=${1:-}; PUSH=${2:-}; WATCH=${3:-}
B=${4:-$(dirname "$0")/node/target/release/ilspike}
T=$(mktemp -d)
$B $G push --seconds 40 $PUSH > $T/pub.out 2> $T/pub.err & P=$!
for _ in $(seq 1 60); do [ -s $T/pub.out ] && break; sleep 0.5; done
TK=$(head -1 $T/pub.out)
$B $G watch "$TK" --frames 900 $WATCH > $T/watch.out 2> $T/watch.err & W=$!
sleep 5
pidstat -u -p $P 1 20 | tail -1 | awk '{print "push cpu% (20 s mean, 100 = one core): " $8}'  &
pidstat -u -p $W 1 20 | tail -1 | awk '{print "watch cpu% (20 s mean, 100 = one core): " $8}' &
wait $W; echo "watch exit=$?"
wait $P 2>/dev/null
wait
grep summary $T/watch.out || tail -3 $T/watch.err
grep -E "pushed|status" $T/pub.err | tail -4 | cut -c1-600
echo "logs: $T"
