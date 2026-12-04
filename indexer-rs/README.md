# Rust indexer experiment

Baseline commit `34222d586a4a1938ac40c163ca35be2ddfc7c38b`. All commands below run from the repository root. The production services continue to use the existing indexer.

## Reproduce the Bitcoin benchmarks

Build each implementation in sequence.

```sh
(cd indexer && pnpm install --frozen-lockfile && pnpm build)
cargo build --locked --release --jobs 1 --manifest-path indexer-rs/Cargo.toml
node indexer-rs/bench/capture.mjs /tmp/tacit-blocks
python3 indexer-rs/bench/compare.py /tmp/tacit-blocks/btc-*.gz
BENCH_ADMIN_URL=postgresql://localhost/postgres python3 indexer-rs/bench/replay.py /tmp/tacit-blocks/btc-*.gz
```

Use a local disposable Postgres instance with permission to create databases. The replay harness applies the baseline schema once, then creates a fresh database from it for each run. It measures the indexer process from start to exit and compares normalized rows from all 13 touched tables after each run. It ignores write-time timestamps. Database creation, schema migration, verification and cleanup take place outside the timed section. CPU and peak memory cover the client process. Postgres runs in a separate process. The six gzipped blocks and 16 address enrichment responses are read from disk during both replays.

| Five-run median | Node wall | Rust wall | Node CPU | Rust CPU | Node peak RSS | Rust peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Start, decompress, scan, decode and emit observations | 3.32 s | 0.83 s | 3.71 s | 0.83 s | 295 MiB | 58 MiB |
| Start, replay, persist and drain address lookups | 4.26 s | 1.63 s | 4.26 s | 1.03 s | 332 MiB | 63 MiB |

The corpus covers heights 978501–978506, 26,112 Bitcoin transactions, 13 confidential transfers, two bridge burns and one cross-out mint. Each benchmark uses a warm-up and five timed repetitions per implementation with alternating order. The comparison includes runtime initialization, local filesystem decompression and JSON decoding. It does not measure provider latency, sustained tip indexing or the other production workers. Per-run samples, corpus identifiers and output hashes are in [bench/results](bench/results/).

## Native commands

- `decode` reads one hex payload per line and emits the explorer's decoded fields or error.
- `inspect BLOCK.gz ...` reads full Esplora-format blocks, walks Bitcoin witnesses and emits one observation per envelope.
- `migrate indexer/drizzle` applies the shared SQL migrations to `DATABASE_URL`.
- `replay BLOCK.gz ...` writes consecutive blocks to a migrated test database and processes address enrichment from sibling transaction fixtures.
- `walk [STOP_HEIGHT]` follows the configured Bitcoin RPC and Esplora sources, checking the cursor and handling reorgs before advancing. Use a separate experiment database.
