// Live Ethereum reads for the address page. Everything here is public chain
// state; nothing about private (shielded) balances can be read this way.
// Four small JSON-RPC requests per page (eth_blockNumber, eth_getBalance, eth_getCode and one
// Multicall3 eth_call), plus one eth_getLogs and one more eth_call only
// when the address holds Zombi NFTs. Results are cached for 20 seconds.
import { createPublicClient, formatUnits, http, parseAbi, parseAbiItem, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { sql } from "drizzle-orm";
import { cached } from "./cache";
import { TOKENS, ZOMBI, ZOMBI_HYBRID_OFFSET, type TacitContract } from "./contracts";

export const DEFAULT_ETH_RPC_URL = "https://node.tacit.finance/eth";
// Project Zombi's deploy block (found by bisecting eth_getCode on our node; it is not in the docs).
// The node caps eth_getLogs at 50,000 blocks, so logs are read in windows of that size.
const ZOMBI_FROM_BLOCK = BigInt(process.env.ZOMBI_FROM_BLOCK ?? import.meta.env.ZOMBI_FROM_BLOCK ?? 26_521_731);
const LOG_WINDOW = 50_000n;
const MAX_NFT_IDS = 100;

let client: PublicClient | null = null;
function rpc(): PublicClient {
  if (client) return client;
  const url = process.env.ETH_RPC_URL || import.meta.env.ETH_RPC_URL || DEFAULT_ETH_RPC_URL;
  client = createPublicClient({
    chain: mainnet,
    transport: http(url, { timeout: 8000, retryCount: 1 }),
  }) as PublicClient;
  return client;
}

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);
const nft = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function sacrificeOf(uint256) view returns (uint256)",
]);
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");

export interface TokenBalance {
  token: TacitContract;
  raw: bigint;
  decimals: number | null;
  text: string | null;
}
export interface ZombiToken {
  id: number;
  hybrid: boolean;
  /** zOrg id, for a Zorgified hybrid. */
  zorgId?: number;
  /** Zombi sacrificed to make the hybrid. */
  sacrificed?: number;
}
export interface EthSnapshot {
  block: string;
  ethWei: bigint;
  ethText: string;
  isContract: boolean;
  tokens: TokenBalance[];
  zombiCount: number;
  zombis: ZombiToken[];
  /** True when the address holds more Zombi NFTs than were listed. */
  zombiTruncated: boolean;
  /** Set when the NFT id lookup failed (the count above is still right). */
  zombiError: boolean;
}

/** Trim a decimal string to at most `max` fraction digits and group the integer part. */
export function prettyAmount(value: string, max = 6): string {
  const [i = "0", f = ""] = value.split(".");
  const frac = f.slice(0, max).replace(/0+$/, "");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

async function readSnapshot(address: `0x${string}`): Promise<EthSnapshot> {
  const c = rpc();
  const calls = [
    ...TOKENS.flatMap((t) => [
      { address: t.address, abi: erc20, functionName: "balanceOf", args: [address] } as const,
      { address: t.address, abi: erc20, functionName: "decimals" } as const,
    ]),
    { address: ZOMBI.address, abi: nft, functionName: "balanceOf", args: [address] } as const,
  ];
  const [block, ethWei, code, results] = await Promise.all([
    c.getBlockNumber(),
    c.getBalance({ address }),
    c.getCode({ address }),
    c.multicall({ contracts: calls, allowFailure: true }),
  ]);
  const tokens: TokenBalance[] = TOKENS.map((token, i) => {
    const bal = results[i * 2];
    const dec = results[i * 2 + 1];
    const raw = bal?.status === "success" ? (bal.result as bigint) : 0n;
    const decimals = dec?.status === "success" ? Number(dec.result) : null;
    return { token, raw, decimals, text: decimals === null ? null : prettyAmount(formatUnits(raw, decimals)) };
  });
  const zr = results[TOKENS.length * 2];
  const zombiCount = zr?.status === "success" ? Number(zr.result as bigint) : 0;

  let zombis: ZombiToken[] = [];
  let zombiError = false;
  if (zombiCount > 0) {
    try {
      const logs: Awaited<ReturnType<typeof c.getLogs<typeof transferEvent>>> = [];
      for (let from = ZOMBI_FROM_BLOCK; from <= block; from += LOG_WINDOW) {
        const to = from + LOG_WINDOW - 1n < block ? from + LOG_WINDOW - 1n : block;
        logs.push(...(await c.getLogs({ address: ZOMBI.address, event: transferEvent, args: { to: address }, fromBlock: from, toBlock: to })));
      }
      const ids = [...new Set(logs.map((l) => l.args.tokenId!))].slice(-MAX_NFT_IDS * 3);
      const owners = await c.multicall({ contracts: ids.map((id) => ({ address: ZOMBI.address, abi: nft, functionName: "ownerOf", args: [id] }) as const), allowFailure: true });
      const held = ids.filter((_, i) => { const r = owners[i]; return r?.status === "success" && (r.result as string).toLowerCase() === address.toLowerCase(); });
      const hybrids = held.filter((id) => id >= BigInt(ZOMBI_HYBRID_OFFSET));
      const sacrifices = hybrids.length
        ? await c.multicall({ contracts: hybrids.map((id) => ({ address: ZOMBI.address, abi: nft, functionName: "sacrificeOf", args: [id] }) as const), allowFailure: true })
        : [];
      const sacrificeOf = new Map(hybrids.map((id, i) => [id, sacrifices[i]?.status === "success" ? Number(sacrifices[i]!.result as bigint) : undefined]));
      zombis = held.map((id) => {
        const hybrid = id >= BigInt(ZOMBI_HYBRID_OFFSET);
        return hybrid
          ? { id: Number(id), hybrid, zorgId: Number(id) - ZOMBI_HYBRID_OFFSET, sacrificed: sacrificeOf.get(id) }
          : { id: Number(id), hybrid };
      }).sort((a, b) => a.id - b.id).slice(0, MAX_NFT_IDS);
      if (zombis.length === 0) zombiError = true;
    } catch {
      zombiError = true;
    }
  }
  return {
    block: block.toString(),
    ethWei,
    ethText: prettyAmount(formatUnits(ethWei, 18)),
    isContract: !!code && code !== "0x",
    tokens,
    zombiCount,
    zombis,
    zombiTruncated: zombiCount > zombis.length && !zombiError,
    zombiError,
  };
}

/** Live public state of an Ethereum address, cached for 20 s. Returns null when the RPC is unreachable. */
export function ethSnapshot(address: `0x${string}`): Promise<EthSnapshot | null> {
  return cached(`eth:${address.toLowerCase()}`, 20_000, () => readSnapshot(address)).catch((e) => {
    console.error("[eth-address]", e instanceof Error ? e.message : "read failed");
    return null;
  });
}

// ---- indexed Ethereum events (protocol_events) ----

export interface EthEventRow {
  txid: string;
  logIndex: number;
  blockHeight: number;
  contract: string;
  eventName: string;
  family: string;
  decoded: Record<string, unknown>;
}

// Argument names that hold an account address in the indexed Tacit events (ERC-20 Transfer, wTAC
// Deposit/Withdraw, airdrop Claimed, escrow helper, pool Transact recipient and relayer, farm funding, ...).
const ACCOUNT_KEYS = ["from", "to", "account", "depositor", "owner", "sender", "recipient", "relayer", "funder", "tipRecipient"];

/**
 * Indexed Tacit events, newest first. With `emitted` false: events that name this address as an
 * account. With `emitted` true: events emitted by the address itself (for a Tacit contract).
 * Uses the GIN index on protocol_events.decoded. Private pool events carry no wallet address, so
 * they can never appear in the first list.
 */
export async function indexedEvents(address: `0x${string}`, emitted: boolean, limit = 50) {
  // Imported lazily so a page without a database still renders the live half.
  const { protocolRead } = await import("./protocol-queries");
  const { db } = await import("../db");
  return protocolRead(async () => {
    const where = emitted
      ? sql`address=${address.toLowerCase()}`
      : sql.join(ACCOUNT_KEYS.map((k) => sql`decoded @> ${JSON.stringify({ [k]: address })}::jsonb`), sql` OR `);
    const rows = await db.execute<Record<string, any>>(sql`
      SELECT txid, log_index, block_height, address, event_name, family, decoded FROM protocol_events
      WHERE chain_id=1 AND event_name NOT IN ('Approval','Unknown') AND (${where})
      ORDER BY block_height DESC, log_index DESC LIMIT ${limit}`);
    return [...rows].map((r): EthEventRow => ({
      txid: r.txid, logIndex: Number(r.log_index), blockHeight: Number(r.block_height),
      contract: r.address, eventName: r.event_name, family: r.family, decoded: r.decoded ?? {},
    }));
  }, [] as EthEventRow[]);
}
