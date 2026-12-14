# iroh-live spikes

Throwaway programs for Stage 0 of `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`. Nothing here ships. The results are in `RESULTS.md`.

Run every command from the repository root, inside the spike shell:

```bash
nix develop .#irohLiveSpike
cargo build --release --manifest-path spikes/iroh-live/node/Cargo.toml
spikes/iroh-live/node/target/release/ilspike publish          # prints a ticket
spikes/iroh-live/node/target/release/ilspike watch <ticket>   # prints 100 frame lines
```

`ilspike --help` lists the other subcommands. Each section of `RESULTS.md` names the command that produced its numbers.
