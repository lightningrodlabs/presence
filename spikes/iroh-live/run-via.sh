#!/usr/bin/env bash
# Usage: run-via.sh <path to iroh-live-relay>
# Publishes, then watches the broadcast two ways at once: through a local media relay and direct.
RB=$1; cd "$(dirname "$0")/node"; B=target/release/ilspike; T=$(mktemp -d)
IROH_LIVE_RELAY_DATA=$T/relaydata NO_COLOR=1 "$RB" --auth-open --open-pulls --bind 127.0.0.1:0 > $T/relay.out 2>&1 & R=$!
sleep 4
RID=$(sed 's/\x1b\[[0-9;]*m//g' $T/relay.out | grep -a 'iroh endpoint:' | grep -o -E '[0-9a-f]{64}' | head -1)
$B push --seconds 60 > $T/pub.out 2> $T/pub.err & P=$!
for _ in $(seq 1 40); do [ -s $T/pub.out ] && break; sleep 0.5; done; TK=$(head -1 $T/pub.out)
timeout 70 $B --via $RID watch $TK --frames 900 > $T/via.out 2> $T/via.err & W=$!
timeout 70 $B watch $TK --frames 900 > $T/direct.out 2> $T/direct.err & D=$!
sleep 8; pidstat -u -p $R 1 20 | tail -1 | awk '{print "relay cpu%: " $8}'
wait $W; echo "via exit=$? $(grep summary $T/via.out)"
wait $D; echo "direct exit=$? $(grep summary $T/direct.out)"
sed 's/\x1b\[[0-9;]*m//g' $T/via.err | tail -3 | cut -c1-250
sed 's/\x1b\[[0-9;]*m//g' $T/relay.out | grep -a -i -E 'pull|error' | tail -6 | cut -c1-250
kill $P $R 2>/dev/null; wait 2>/dev/null; echo logs $T
