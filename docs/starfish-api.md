# Starfish public API

Use `GET /api/starfish` for discovery. All routes below are relative to
`/api/starfish`. The default Ethereum mainnet deployment is beta. Pass
`network=alpha` to query alpha. The two deployments have independent histories,
heights, and checkpoints.

```sh
curl 'https://tacitscan.io/api/starfish/health?network=beta'
curl 'https://tacitscan.io/api/starfish/blocks?limit=20'
curl 'https://tacitscan.io/api/starfish/blocks/134'
curl 'https://tacitscan.io/api/starfish/assets/wstETH'
```

## Routes

| Route | Returns | Paged |
| --- | --- | --- |
| `/health` | Checkpoint, coverage, observed lag, freshness, finality | |
| `/stats` | Latest contract snapshot and cumulative totals when caught up | |
| `/blocks` | Block summaries in descending Starfish height order | Yes |
| `/blocks/{height}` | One landing including roots, public flows, per-block checks and cumulative statistics through this height | |
| `/tx/{hash}` | Decoded public events of a 0x-prefixed Ethereum transaction, for this deployment | Yes |
| `/snapshots` | Available historical contract snapshots in descending Ethereum block order | Yes |
| `/assets`, `/assets/{symbol}` | All four pools or one pool, including pending amounts, caps and cumulative flows | |
| `/leaders` | Landing addresses ranked by block count, with gas, spends and tips | Yes |
| `/verifiers` | Current legs and aggregate passed, failed and unknown checks over indexed blocks | |
| `/contracts` | Deployment contract addresses and roles | |
| `/analytics` | Time-series data with a separate response described below | |

Activity lists and CSV exports are unavailable. Use a transaction hash or block height for details.

## Responses and pagination

Except for discovery and analytics, JSON responses include these fields.

- `network` and `deployment` identify the selected deployment and chain contract.
- `index` contains the health fields described below.
- `data` holds the requested object or array.
- `nextCursor` is a string for the next page or `null` at the end.

Paged routes accept `limit` from 1 through 100 (default 25). Supply the previous
response's `nextCursor` as the URL-encoded `cursor` with the same route, deployment,
and filters. Cursors are exclusive. Reorgs can replace unfinalized records. Leader
rankings can also change between requests. Re-read the latest page before
relying on a recent response.

## Coverage and units

`index.scannedThrough` is the Ethereum checkpoint. `ethereumLag` compares that
checkpoint to the last observed `ethereumTip`, not a fresh remote RPC read.
`indexedHeight` and `chainHeight` refer to Starfish. `caughtUp` requires both
pairs of heights to agree. A checkpoint older than 120 seconds is stale.
`/health` returns HTTP 503 while stale or catching up. Data routes still serve
the saved checkpoint and identify partial coverage in `index`. The stats
totals and cumulative asset flows are null during backfill. A healthy checkpoint
does not imply that every independent proof check was available or passed.

Finality on a landing, or transaction event refers to its source Ethereum
block. Values are `finalized`, `safe`, `pending` or `unknown`, based on the
Ethereum heights observed when the worker captured the snapshot. Missing
finality tags cannot establish finality. A null check means unavailable.
Verifier-leg participation and locally replayed proofs are separate checks.

Token quantities are decimal integer strings. Pool, deposited, published
exit, reclaim and leader-tip amounts use 10^-8 token units.
`Withdrawn.amount` and `Exited.amount` use token base units (10^-18).
`Exited.units` uses 10^-8. Asset IDs 1–4 and volume arrays in order represent
ETH, TAC, DAI and wstETH. Other event fields follow the corresponding contract.
Block times are Unix seconds. `updatedAt` is ISO 8601 UTC.

## Analytics

`/analytics` accepts `network` and `range=24h|7d|30d|90d|all` (default 7d).
Its JSON contains units, deployment, range, summary and series. The 24-hour
range uses hourly buckets, longer ranges use UTC days. Token quantities are
signed decimal integer strings, estimated prices and ratios are JSON numbers,
and missing values are null. This route returns 503 while backfilling and
does not use pagination or CSV.

## Errors

Invalid filters, identifiers or cursors return 400. Unknown endpoints, missing
indexed transactions and missing indexed blocks return 404. A missing checkpoint
or unavailable database returns 503. Errors use a JSON `error` field except
for a stale or incomplete health response, which retains its normal fields.

### Verification coverage and valuations

Health includes the number of stored blocks, blocks with a failed public-data
or SP1 check, and blocks without a local SP1 result. A recorded failure or
a block count inconsistent with the checkpoint returns HTTP 503 in addition
to the lag and freshness checks. An unavailable proof is reported separately
from a failed proof. See [verification](starfish-verification.md).

Historical USD estimates use Chainlink ETH/USD and DAI/USD at the snapshot
block. TAC uses the Precision TAC/ETH pool spot price. wstETH uses the Lido
conversion rate assuming stETH trades at ETH parity. These are indicative
marks. ETH quotes older than six hours and DAI quotes older than 26 hours
are omitted. A partial subtotal is distinct from a complete USD total.
