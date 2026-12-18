# Starfish verification

The indexer checks public Ethereum data for each Starfish landing. The checks
in `landing.detail.verification` have distinct meanings.

| Field | What a positive result establishes |
| --- | --- |
| `publishedHash` | SHA-256 of the 18 published words matches the digest in the landing event. A mismatch stops the scan before the checkpoint advances. |
| `lists` | All seven list commitments match, including the ordered output leaves and their memo digests. |
| `continuity` | The prior state and note root match the previous landing or deployment-specific genesis. The new state and note root match the landing. The queue cursor covers the skipped entries. |
| `accounting` | All four recorded pool balances reconcile with the previous pools, deposit share costs rounded up at the pre-block rate, exits including tips, and migration totals. |
| `verifiers` | The contract accepted the landing with these enabled legs. The indexer derives participation from the pinned verifier order and irreversible drop events. |
| `independent` | The local SP1 Praxis Groth16 verifier accepted the proof from a direct landing transaction against the pinned program key and public values. |

A null result means unavailable. This includes a missing transaction input or
indirect landing for the automatic SP1 check. The indexer stores diagnostic
failures in `errors`. Queue counts exclude skipped entries. The count measures
entries the block processed, including entries that did not produce a spend.

## Recheck both proofs

Use Node 24 with the indexer dependencies installed, Foundry's `forge` on
PATH, and Solidity 0.8.39 installed locally for Forge. Run from `indexer/`.

```sh
node scripts/verify-starfish.mjs beta 134
node scripts/verify-starfish.mjs alpha 1
```

The CLI reads Ethereum mainnet using the first URL in `EVM_RPC_URL_1` or
`RPC_ETH`, defaulting to the public Tacit node. It needs transaction, receipt,
block, code and log reads. It does not need a wallet or database. It prints a
JSON report with transaction hashes and exits nonzero if either proof cannot
be checked. It leaves the explorer's recorded checks unchanged.

The SP1 check runs locally using the BN254 pairing implementation in
`@noble/curves`. The public key is extracted from Tacit's
`contracts/starfish/src/sp1-praxis/Groth16Verifier.sol`. The alpha and beta
deployments use the same SP1 program key and Praxis verifier.

The Ziren check finds the settlement transactions by the landing digest in
the preceding 50,000 Ethereum blocks. The CLI downloads the verifier runtimes,
checks their hashes, and loads them into an empty local Forge EVM. Only the
closing module's constructor-created driver address is initialized. The proof
cache starts empty. The harness replays the stream and requires the verifier
to accept the landing digest. It supports direct stream transactions and the
beta stream gate. Its temporary files are deleted after the run.

The entry code and kernel list commitments are pinned to Tacit's
`contracts/starfish/programs/pins.json` at revisions `fea9b022e` (alpha)
and `a956fa4ee` (beta). Auxiliary module runtime hashes are additionally
pinned in `indexer/scripts/starfish/ziren-pins.json`. This checks the proofs
under those verifier implementations. It relies on the selected Ethereum
provider for chain data and does not independently establish consensus,
program correctness, leader eligibility or the safety of the proof systems.
