#!/usr/bin/env bash
# Throwaway. Makes the copy of iroh-live that with-holochain/Cargo.toml points at:
# the pinned revision with its serde floor lowered from 1.0.229 to 1.0.228.
# holochain_serialized_bytes 0.0.57 pins serde to exactly 1.0.228.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf .iroh-live-relaxed
git clone https://github.com/n0-computer/iroh-live .iroh-live-relaxed
git -C .iroh-live-relaxed checkout 87e698e4270fb387bc92ee43e0bab2c2857b1104
sed -i 's/1\.0\.229/1.0.228/' .iroh-live-relaxed/*/Cargo.toml
rm -rf .iroh-live-relaxed/.git .iroh-live-relaxed/Cargo.lock
