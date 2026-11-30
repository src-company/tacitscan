// Generates src/lib/contracts.ts. Addresses are never typed: each entry names the
// doc line it comes from and the address is read from that line and checksummed.
//   node scripts/gen-contracts.mjs <tacit-repo-root> <zombi-nft-repo-root>
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";

const [tacit, zombi] = process.argv.slice(2);
if (!tacit || !zombi) throw new Error("usage: gen-contracts.mjs <tacit-root> <zombi-nft-root>");
const D = "docs/DEPLOYMENTS.md", E = "docs/EVM-POOL.md", T = "docs/TAC.md", V = "docs/TAC-VAULTS-DEPLOY.md";

// [key, name, kind, family, icon, origin, role, file, line regex, nth address on the line, extra]
const S = [];
const add = (key, name, kind, family, icon, role, file, re, nth = 0, extra = {}) =>
  S.push({ key, name, kind, family, icon, role, file, re, nth, ...extra });

// Pool, engine, router
add("ConfidentialPool", "Confidential Pool", "contract", "core", "mark", "The immutable pool that holds the escrow behind every confidential Tacit note on Ethereum: wraps, unwraps, swaps, cBTC and cUSD all settle here.", D, /^\| ConfidentialPool \|/);
add("CollateralEngine", "Collateral Engine", "contract", "core", "mark", "Governed engine that checks escrow for each cBTC mint and prices every cUSD position (open, top up, close, liquidate); its owner is the ops multisig.", D, /^\| CollateralEngine \|/);
add("CanonicalAssetFactory", "Canonical Asset Factory", "contract", "core", "mark", "Deploys the public ERC-20 form of a pool asset (TAC, tacBTC, tacUSD); each token it creates can be minted only by the pool.", D, /^\| CanonicalAssetFactory \|/);
add("TacitPublicAmm", "Tacit Public AMM", "contract", "core", "mark", "The pool's public-liquidity swap market: liquidity providers who choose to be public trade here, and the pool escrows their reserves.", D, /^\| TacitPublicAmm \|/);
add("ConfidentialRouter", "Confidential Router", "contract", "core", "mark", "Entry point that routes wraps, swaps and exits into the Confidential Pool in a single transaction.", D, /^\| ConfidentialRouter \|/);
add("TacitRelayer", "Tacit Relayer", "contract", "core", "mark", "Submits proven pool transactions on a user's behalf and pays the relay fee, so a private spend needs no ETH from the user.", D, /^\| TacitRelayer \|/);
add("WstEthUsdFeed", "wstETH Price Feed", "contract", "core", "mark", "Price feed the Collateral Engine reads for the BTC value of wstETH escrow.", D, /^\| WstEthUsdFeed /);
add("CbtcEscrowHelper", "cBTC Escrow Helper", "contract", "core", "mark", "Lets a user post the wstETH escrow behind a cBTC lock in one transaction, starting from ETH.", D, /^\| CbtcEscrowHelper \(one-transaction/);
add("CbtcEscrowHelperTipForwarder", "cBTC Escrow Tip Forwarder", "contract", "core", "mark", "Splits a prover tip off a self-proved escrow-and-settle call and forwards the rest to the escrow helper.", D, /^\| CbtcEscrowHelperTipForwarder \(splits/);
add("CbtcEscrowHelperOld", "cBTC Escrow Helper (retired)", "contract", "core", "mark", "An earlier escrow helper. It stays reachable so escrow already posted through it can be reclaimed, but it should not be used for new deposits.", D, /^An earlier CbtcEscrowHelper \(/);
add("CbtcEscrowHelperTipForwarderOld", "cBTC Escrow Tip Forwarder (retired)", "contract", "core", "mark", "An earlier tip forwarder for the old escrow helper. Do not use it: it credits its own address rather than the real depositor, so new escrow posted through it is unreachable.", D, /^CbtcEscrowHelperTipForwarder pointed at it/);
add("TacitAmmRoute", "Tacit AMM Route", "contract", "core", "mark", "Last step of a swap from any token into tacUSD or tacBTC: unwraps the WETH it is handed and swaps the ETH through the Tacit Public AMM. No owner, holds nothing.", D, /^\| TacitAmmRoute /);

// Bitcoin link
add("BtcCallExecutor", "Bitcoin Call Executor", "contract", "bridge", "mark", "Executes Ethereum calls that a Bitcoin-side Tacit transaction has proven it authorised.", D, /^\| BtcCallExecutor \|/);
add("EthCallOutbox", "Ethereum Call Outbox", "contract", "bridge", "mark", "Outbox for Ethereum-to-Bitcoin messages; the Bitcoin reflection program pins this address.", D, /^\| EthCallOutbox /);
add("BitcoinLightRelay", "Bitcoin Light Relay", "contract", "bridge", "mark", "Header relay that follows the Bitcoin chain with full proof-of-work checks, so the pool can verify Bitcoin facts.", D, /^\| BitcoinLightRelay /);

// Forwarders and points
add("WrapTipForwarder", "Wrap Tip Forwarder", "contract", "forwarder", "mark", "Sends a wrap and its relay tip in one transaction.", D, /^\| WrapTipForwarder /);
add("WrapTokenTipForwarder", "Wrap Token Tip Forwarder", "contract", "forwarder", "mark", "The same for a token wrap, permit included.", D, /^\| WrapTokenTipForwarder /);
add("SettleTipForwarder", "Settle Tip Forwarder", "contract", "forwarder", "mark", "Sends a self-settle plus a tip for whoever proved it.", D, /^\| SettleTipForwarder /);
add("PointsDistributor", "Points Distributor", "contract", "airdrop", "mark", "Pays out claims for the Tacit points program.", D, /^\| PointsDistributor /);

// Tokens
add("TAC", "TAC", "token", "token", "tac", "The Tacit coin: 21,000,000 fixed supply, issued on Bitcoin. This is its public Ethereum ERC-20, minted only by the pool from TAC proven to have left Bitcoin.", D, /^\| TAC \| \[/, 0, { symbol: "TAC" });
add("tacBTC", "tacBTC", "token", "token", "cbtc", "Public ERC-20 form of cBTC, the Bitcoin-backed token minted against real Bitcoin locks. Its total supply is only the part held in public.", D, /^\| tacBTC \(cBTC\) \|/, 0, { symbol: "tacBTC" });
add("tacUSD", "tacUSD", "token", "token", "cusd", "Public ERC-20 form of cUSD, the dollar token minted as debt against cBTC collateral. Its total supply is only the part held in public.", D, /^\| tacUSD \(cUSD\) \|/, 0, { symbol: "tacUSD" });
add("wTAC", "wTAC", "token", "farm", "tac", "A 1:1 wrapper of the TAC ERC-20, registered in the pool as an escrow asset; the launch farms pay their rewards in it.", D, /^\| WrappedTac \(wTAC/, 0, { symbol: "wTAC" });
add("TACD", "TACD", "token", "vault", "tacd", "Dollar token borrowed from the TAC dollar vault against TAC collateral. Exists only as debt.", D, /^\| TACD \(TacSynth\)/, 0, { symbol: "TACD" });
add("TACE", "TACE", "token", "vault", "tace", "Ether token borrowed from the TAC ether vault against TAC collateral. Exists only as debt.", D, /^\| TACE \(TacSynth\)/, 0, { symbol: "TACE" });

// Farms
add("FarmManager", "Farm Manager", "contract", "farm", "mark", "Runs the TAC launch farms: users bond pool liquidity shares for rewards paid in wTAC. The pool calls it during a settle.", D, /^\| FarmManager \(CREATE3/);
add("TacFarmFunder", "TAC Farm Funder", "contract", "farm", "mark", "Wraps TAC to wTAC and escrows it into the pool in one transaction, to fund a farm.", D, /^\| TacFarmFunder /);
add("PrecisionPool", "Precision TAC/ETH Pool", "contract", "farm", "mark", "The public TAC/ETH market; its liquidity-provider token is the pool's own ERC-20.", D, /^\| Precision TAC\/ETH pool /);
add("PrecisionFarm", "Precision Farm", "contract", "farm", "mark", "Stakes the Precision TAC/ETH liquidity token and streams TAC to stakers.", D, /^\| PrecisionFarm /);
add("PrecisionLens", "Precision Lens", "contract", "farm", "mark", "Read-only helper that previews deposits into the Precision pool.", D, /^\| Precision lens /);

// Vaults
add("TacVaultDollar", "TAC Dollar Vault", "contract", "vault", "mark", "Borrow TACD against TAC: no interest and a one-time borrow fee that goes to the ops multisig.", D, /^\| Dollar vault /);
add("TacVaultEther", "TAC Ether Vault", "contract", "vault", "mark", "Borrow TACE against TAC: no interest and a one-time borrow fee that goes to the ops multisig.", D, /^\| Ether vault /);
add("TacVaultRouter", "TAC Vault Router", "contract", "vault", "mark", "Shared router for both vaults: records oracle prices, moves TAC in with a permit and borrows on a signature in one transaction. No owner or settings.", D, /^\| TacVaultRouter /);
add("TacdUsdcPeg", "TACD / USDC Peg Pool", "contract", "vault", "tacd", "Precision pool where TACD trades against USDC in a tight band around one dollar (0.05% fee); this is where its price is made.", V, /^\| TACD \/ USDC peg /);
add("TacdUsdcBackstop", "TACD / USDC Backstop Pool", "contract", "vault", "tacd", "Wide-band Precision pool for TACD against USDC (0.3% fee) that still trades if the peg breaks.", V, /^\| TACD \/ USDC backstop /);
add("TaceEthPeg", "TACE / ETH Peg Pool", "contract", "vault", "tace", "Precision pool where TACE trades against ETH in a tight band around one ether (0.05% fee); this is where its price is made.", V, /^\| TACE \/ ETH peg /);
add("TaceEthBackstop", "TACE / ETH Backstop Pool", "contract", "vault", "tace", "Wide-band Precision pool for TACE against ETH (0.3% fee) that still trades if the peg breaks.", V, /^\| TACE \/ ETH backstop /);

// Gas and proofs, buyback, airdrop
add("TacitGasRelay", "Tacit Gas Relay", "contract", "gas", "mark", "A signed order pays a solver in TAC (or the token being spent) to run a transaction, so a wallet can act with no ETH.", D, /^\| TacitGasRelay /);
add("ProofMarket", "Proof Market", "contract", "gas", "mark", "A signed TAC order pays the prover whose proof the pool accepts.", D, /^\| ProofMarket /);
add("TacBuyback", "TAC Buyback", "contract", "token", "mark", "Immutable contract that spends ETH sent to it buying TAC on the public TAC/ETH market, and sends the TAC straight to the reserve.", T, /^\| TacBuyback \|/);
add("TacBuybackKeeper", "TAC Buyback Keeper", "wallet", "token", null, "Account that triggers the buyback contract's buys.", T, /^\| TacBuyback keeper /);
add("TacAirdrop", "TAC Airdrop", "contract", "airdrop", "mark", "Merkle distributor for the TAC airdrop (999,999 TAC to 8,652 recipients); unclaimed TAC can be swept after the deadline.", D, /^\| `TacAirdrop` \|/);

// Tacit chain
add("TacitBlocks", "Tacit Blocks", "contract", "chain", "mark", "Lands the Tacit chain's blocks after checking one SP1 proof per block, and holds the chain's TAC. No owner, upgrade path or pause.", D, /^\| TacitBlocks /);
add("TacitSeats", "Tacit Seats", "contract", "chain", "mark", "Decides whose turn it is to land a block: seat holders stake 1,000 TAC per seat.", D, /^\| TacitSeats /);
add("TacitBootstrapLeader", "Tacit Chain Bootstrap Leader", "wallet", "chain", null, "Account that leads the Tacit chain while no seat is held.", D, /^\| Bootstrap leader /);

// Verification
add("SP1Verifier", "SP1 Groth16 Verifier", "contract", "infra", "mark", "The immutable Groth16 verifier that the pool and Tacit Blocks use to check SP1 proofs.", D, /^\| SP1 verifier \(immutable/);

// EVM pool
add("TacitEvmPool", "Tacit EVM Pool", "contract", "evmpool", "mark", "The smaller private pool: one fixed Groth16 circuit proved on the user's own device. Native ETH here, plus ERC-20 pools for TAC, TACD, TACE, USDC and USDT. Its notes are separate from the Confidential Pool.", E, /^\| Pool \(`TacitEvmPool`/);
add("TacitEvmPoolRouter", "Tacit EVM Pool Router", "contract", "evmpool", "mark", "Router for the EVM pool: deposit and receive boxes, wrap boxes, and the calls a note can make when it spends.", E, /^\| Router \(`TacitEvmPoolRouter`\)/);
add("TacitEvmPoolVerifier", "EVM Pool Verifier", "contract", "evmpool", "mark", "Groth16 verifier (TransactVerifier) for the EVM pool's spend circuit.", E, /^\| Groth16 verifier /);
add("PoseidonT5", "Poseidon T5 Hasher", "contract", "evmpool", "mark", "Poseidon hash library the EVM pool uses for its note tree.", E, /^\| PoseidonT5 /);
add("TacitEvmPoolZap", "Tacit EVM Pool Zap", "contract", "evmpool", "mark", "Shields a token into the EVM pool in one transaction: takes the token, swaps it to ETH and deposits.", E, /^\| Zap /);
add("TacitEvmPoolCheckpoints", "EVM Pool Checkpoints", "contract", "evmpool", "mark", "Catch-up registry that lets a new device sync the EVM pool quickly.", E, /^\| Catch-up registry /);
add("TacitEvmPoolHub", "EVM Pool Hub", "contract", "evmpool", "mark", "Hub for the catch-up registry, used by the EVM pool wallet to find checkpoints.", E, /^\| Catch-up registry /, 1);
add("RelayRegistry", "Relay Registry", "contract", "evmpool", "mark", "Registry where relays list themselves by staking a bond. Its owner is the Z DAO, which can set the minimum bond within fixed bounds.", E, /^\| RelayRegistry \|/);
add("TacitPayRegistry", "Tacit Pay Registry", "contract", "evmpool", "mark", "On-chain list of the nodes, relays, bundlers and gateways the Tacit pay page reads; owned by the ops multisig.", E, /^\| TacitPayRegistry \|/);
add("TacitPay8244", "tacit.wei Page (generation 1)", "contract", "evmpool", "mark", "First version of the on-chain page served at tacit.wei. Immutable, and still serves its own page.", E, /^\| tacit\.wei page /);
add("TacitPayGen2", "tacit.wei Page (generation 2)", "contract", "evmpool", "mark", "Current version of the on-chain page served at tacit.wei, deployed 2026-11-22 as the successor of generation 1.", E, /^\| Wrapper \| `0x0000000066c/);
add("TokenList", "Token List (token.list.wei)", "contract", "infra", "mark", "On-chain token list the Tacit pages read for token names and logos.", E, /^\| Token list /, 0, { origin: "integration" });
add("ZRouter", "zRouter", "contract", "infra", null, "Swap aggregator the Tacit zaps call to swap tokens. Not a Tacit contract.", E, /^\| zRouter /, 0, { origin: "integration" });
add("ZQuoter", "zQuoter", "contract", "infra", null, "Quoter for zRouter. Not a Tacit contract.", E, /^\| zRouter /, 1, { origin: "integration" });
add("Permit2", "Permit2", "contract", "infra", null, "Uniswap's shared token-approval contract, used for signature-based approvals. Not a Tacit contract.", E, /^\| Permit2 /, 0, { origin: "integration" });
add("CreateX", "CreateX", "contract", "infra", null, "Public CREATE2/CREATE3 factory the Tacit contracts were deployed through; it is why the addresses start with zeros. Not a Tacit contract.", V, /^Each contract goes through CreateX/, 0, { origin: "integration" });

// Ops
add("OpsMultisig", "Tacit Ops Multisig", "wallet", "ops", "mark", "The project's operations multisig: owns the Collateral Engine, is the pool's lineage steward, the farm governor, the airdrop guardian and the reserve that receives fees.", D, /^\| Ops multisig /);
add("ZDao", "Z DAO", "wallet", "ops", null, "The Z DAO, which owns the Relay Registry.", E, /^\| RelayRegistry \(`owner\(\)`\)/, 0);

// Zombi
add("ProjectZombi", "Project Zombi", "nft", "zombi", "mark", "ERC-721 supporter card with fully on-chain art: one free Zombi per account. Holding a Zombi and a zOrg lets you transmute them into a Zorgified hybrid (token id 1,000,000 plus the zOrg id).", "dapp/zombi/index.html", /rc-contract/);
add("Zorgz", "zOrgz", "nft", "zombi", null, "The zOrgz collection (10,000 on-chain NFTs), which Project Zombi reads to let a holder fuse a zOrg with a Zombi. Not a Tacit contract.", "@zombi/contracts/zombi-nft/src/ProjectZombi.sol", /address public constant ZORGZ/, 0, { origin: "integration" });

const out = [];
const missing = [];
for (const s of S) {
  const root = s.file.startsWith("@zombi/") ? zombi : tacit;
  const rel = s.file.replace("@zombi/", "");
  const lines = readFileSync(join(root, rel), "utf8").split("\n");
  const line = lines.find((l) => s.re.test(l));
  const hits = line ? [...line.matchAll(/0x[0-9a-fA-F]{40}\b/g)].map((m) => m[0]) : [];
  if (!hits[s.nth]) { missing.push(`${s.key}: no address on ${rel} ${s.re}`); continue; }
  out.push({ ...s, address: getAddress(hits[s.nth]), source: rel });
}
if (missing.length) { console.error(missing.join("\n")); process.exit(1); }

const q = (v) => JSON.stringify(v);
const rows = out.map((s) => `  {
    key: ${q(s.key)},
    address: ${q(s.address)},
    name: ${q(s.name)},
    kind: ${q(s.kind)},
    family: ${q(s.family)},
    origin: ${q(s.origin ?? "tacit")},${s.icon ? `\n    icon: ${q(s.icon)},` : ""}${s.symbol ? `\n    symbol: ${q(s.symbol)},` : ""}
    role: ${q(s.role)},
    etherscan: ${q("https://etherscan.io/address/" + s.address)},
    source: ${q(s.source)},
  },`).join("\n");

const header = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "contracts.head.ts"), "utf8");
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/lib/contracts.ts"),
  `${header}\nexport const CONTRACTS: readonly TacitContract[] = [\n${rows}\n];\n\n${readFileSync(join(dirname(fileURLToPath(import.meta.url)), "contracts.tail.ts"), "utf8")}`);
console.log(`wrote ${out.length} entries`);
