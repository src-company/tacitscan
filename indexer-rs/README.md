# Rust indexer experiment

This branch implements the TacitScan indexer in Rust against the TypeScript baseline at `638a9e94536cc5ec990c92f9f4ed9f25f2c7a351`. The native process owns the writer lease, migrations, Bitcoin walker and mempool, EVM indexing and tracing, address enrichment, IPFS resolver, mint validators, accepted-state import, reference snapshots, readiness publication and historical repair. It uses the existing Postgres schema and pinned contract ABIs. The independent Tacit protocol state and shielded-pool services still run their pinned upstream implementations.

## Measured results

Linux x86-64, Node 24.22.1, Rust 1.92.0 release build and PostgreSQL 16.16. Each implementation ran separately on the same machine with a warm-up, fresh process per sample and alternating order. Database benchmarks use a new copy of the same migrated database for every run.

| Median wall time | Node | Rust | Node time ÷ Rust time | Node peak memory | Rust peak memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scan six archived Bitcoin blocks, 5 runs | 3.12 s | 0.79 s | 3.96× | 295 MiB | 60 MiB |
| Replay those blocks into Postgres and enrich addresses, 5 runs | 5.02 s | 2.05 s | 2.46× | 332 MiB | 65 MiB |
| Start the full indexer, catch up and publish readiness, 3 runs | 9.96 s | 5.45 s | 1.83× | 329 MiB | 162 MiB |

The corpus is mainnet heights 978501–978506. It contains 26,112 transactions, 13 confidential transfers, two bridge burns and one cross-out mint. The timed scan includes decompression, parsing, decoding and output. The database replay also reads 16 archived address-enrichment responses and writes 139 rows across the 13 compared tables. Its timer excludes database creation, verification and cleanup. Peak RSS and CPU measurements cover the indexer client. Median client CPU for Node and Rust was 3.52 s and 0.78 s for scanning and 5.00 s and 1.26 s for the database replay.

The full-worker test launches the production Node rollout entry point or the native Rust service with Bitcoin, three EVM networks, reference indexing and accepted-state indexing enabled. It stops the timer when Bitcoin reaches height 978506, address jobs drain and a readiness report exists. A local HTTP server serves the Bitcoin RPC data and synthetic private reference responses. The EVM cursors start at their safe tips and the mempool starts empty. The report can still identify pending checks. After catch-up the test compares persisted rows, reference snapshot bodies and independently reevaluated readiness flags, targets and check details. It also checks that the worker sampled finalized tips before refreshing the reference snapshots. Database write timestamps, random generation IDs and elapsed times vary between runs.

The full-worker memory figure is sampled peak proportional set size (PSS) across the rollout process and its descendants. It excludes Postgres, the recording server, the two independent upstream services and the container supervisor. The scan and database-replay memory figures are process peak RSS. These measurements cover a short catch-up on local responses. A production shadow run would measure sustained memory, database load, provider quotas, latency and long-run cursor agreement. The observed speedups do not predict a recovery time during upstream throttling.

Separate cold-process EVM benchmarks replay two synthetic blocks per chain, with a warm-up and three timed trials. Ethereum persisted 88 events and eight traced settlements in 1.86 s in Node and 0.10 s in Rust. Base and Robinhood Chain each persisted eight events. Node took 1.97 s and 2.27 s respectively. Rust took 0.042 s and 0.046 s. Runtime startup is a large part of these short scans.

Raw samples and input hashes are in [bench/results](bench/results/).

## Correctness checks

- The payload differential covers 1,285 inputs and all 51 decoded Bitcoin operation names, including truncated frames, invalid curve points and the shared legacy/modern tag. A separate six-block synthetic replay compares every stored row, including malformed transactions, assets, commitments, validation jobs, spends and addresses.
- The same-database handoff runs Node, then Rust, then Node again. It compares 17 tables with a Node-only control after each two-block advance, including the replay cursors.
- The recovery test submits 53 synthetic transactions through both real mempool workers, confirms a subset, returns a 429 on a block page, switches the canonical fork and restarts the walkers. It checks that successful pages are reused, the old branch becomes orphaned, its outputs and jobs are removed and a second restart is idempotent.
- The cryptographic fixture checks valid and invalid Pedersen openings and BIP-340 signatures against the Node workers. It checks both upstream output verdicts, the persisted public nullifier and the decisions after an upstream epoch change.
- The canonical journal fixture interrupts a two-page import with a retry header, checks that a malformed second page writes no rows, and resumes from the staged offset. It tests local block-hash validation, out-of-order publication and cleanup after an epoch change.
- The readiness fixture checks a 10-minute-old snapshot and a 16-minute-old snapshot against the 15-minute freshness window.
- The EVM suite generates vectors for 83 event definitions across 17 pinned ABIs. It compares database rows for separate Ethereum, Base and Robinhood Chain scans, including valid and unsupported public values, pool and AMM calls, skipped reverted calls, and removal of records after a reorg on each chain. A mismatched parent hash in the Ethereum trace window must leave the cursor and event tables at the previous checkpoint.

## Reproduce

Run from the repository root. The benchmark drivers use Python's standard library and the baseline indexer's existing Node packages. `BENCH_ADMIN_URL` must point to a disposable local Postgres instance with permission to create databases. Each harness creates and drops its own uniquely named databases. Run commands sequentially.

```sh
(cd indexer && pnpm install --frozen-lockfile && pnpm build)
cargo build --locked --release --jobs 1 --manifest-path indexer-rs/Cargo.toml
export BENCH_ADMIN_URL=postgresql://localhost/postgres

node indexer-rs/bench/capture.mjs /tmp/tacit-blocks
python3 indexer-rs/bench/compare.py /tmp/tacit-blocks/btc-*.gz
python3 indexer-rs/bench/replay.py /tmp/tacit-blocks/btc-*.gz
python3 indexer-rs/bench/service.py /tmp/tacit-blocks/btc-*.gz
python3 indexer-rs/bench/service.py --handoff /tmp/tacit-blocks/btc-*.gz

python3 indexer-rs/bench/decode.py
python3 indexer-rs/bench/synthetic.py /tmp/tacit-synthetic
python3 indexer-rs/bench/replay.py --runs 1 /tmp/tacit-synthetic/btc-*.gz
python3 indexer-rs/bench/recovery.py
node indexer-rs/bench/validation.mjs
node indexer-rs/bench/journal.mjs
python3 indexer-rs/bench/events.py
python3 indexer-rs/bench/evm_replay.py --runs 3
```

## Run the native indexer

With a separate experiment database and the usual worker environment, run the release binary from the repository root.

```sh
export DATABASE_URL=postgresql://localhost/tacitscan_shadow
indexer-rs/target/release/tacitscan-indexer run indexer/drizzle
```

`walk [STOP_HEIGHT]` and `evm CHAIN_ID [STOP_HEIGHT]` run the individual walkers. `jobs NAME --once` runs a background job batch, `references` refreshes snapshots, `accepted` processes an output-verdict batch, and `readiness` prints the report and exits nonzero when a check is pending. `repair-bitcoin FROM TO` and `repair-evm CHAIN_ID FROM` preview historical repairs and accept an explicit trailing `--apply`. `decode`, `inspect`, `replay` and `migrate` are also used by the reproduction commands.

An optional Docker target packages the native binary alongside the existing reference services. Building `runtime/Dockerfile.worker` without a target selects the existing Node worker. The native executable and service entry point were run directly on Linux. The container build has not been verified on this machine.

```sh
docker build --target rust-worker -f runtime/Dockerfile.worker -t tacitscan-worker:rust .
```
