// Bitcoin pool operations (swap, add liquidity, remove liquidity) as a reader sees them.
//
// What a transaction asks for is public in its own payload and decoded here. Whether the pool took it, and what it paid, is the pool
// indexer's record (the Tacit API), shown as that record and never inferred: no record, no claim.
import { cached } from "./cache";
import { formatAmount } from "./format";

export type AmmIntent =
  | { kind: "swap"; poolId: string; direction: 0 | 1; amountIn: bigint; quotedOut: bigint; minOut: bigint; expiryHeight: number }
  | { kind: "add"; assetA: string; assetB: string; amountA: bigint; amountB: bigint; shares: bigint }
  | { kind: "remove"; assetA: string; assetB: string; amountA: bigint; amountB: bigint; shares: bigint };

export const AMM_OPCODES = ["T_SWAP_VAR", "T_LP_ADD", "T_LP_REMOVE"] as const;
export const isAmmOpcode = (op: string): boolean => (AMM_OPCODES as readonly string[]).includes(op);

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const u64 = (b: Uint8Array, at: number) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i]!); return v; };

// The public header fields only. Layouts: opcode, then (swap) pool id, direction, two reserves, amount in, its bounds, quoted out, floor,
// tip, tip asset, expiry; (add) variant, the two asset ids, the two amounts, the shares; (remove) the two asset ids, shares, amounts.
export function parseAmm(opcode: string, payload: Uint8Array | null | undefined): AmmIntent | null {
  if (!payload || payload.length < 2) return null;
  const b = new Uint8Array(payload);
  if (opcode === "T_SWAP_VAR" && b[0] === 0x32 && b.length >= 103) {
    const direction = b[33]!;
    if (direction !== 0 && direction !== 1) return null;
    return {
      kind: "swap", poolId: hex(b.slice(1, 33)), direction,
      amountIn: u64(b, 50), quotedOut: u64(b, 74), minOut: u64(b, 82),
      expiryHeight: (b[99]! | (b[100]! << 8) | (b[101]! << 16) | (b[102]! << 24)) >>> 0,
    };
  }
  if (opcode === "T_LP_ADD" && b[0] === 0x2d && b.length >= 90) {
    return { kind: "add", assetA: hex(b.slice(2, 34)), assetB: hex(b.slice(34, 66)), amountA: u64(b, 66), amountB: u64(b, 74), shares: u64(b, 82) };
  }
  if (opcode === "T_LP_REMOVE" && b[0] === 0x2e && b.length >= 89) {
    return { kind: "remove", assetA: hex(b.slice(1, 33)), assetB: hex(b.slice(33, 65)), shares: u64(b, 65), amountA: u64(b, 73), amountB: u64(b, 81) };
  }
  return null;
}

// ── the pool indexer's record ────────────────────────────────────────────────

const API = () => (process.env.TACIT_API_URL || "https://api.tacit.finance").replace(/\/$/, "");

async function getJson(path: string): Promise<any | null> {
  try {
    const r = await fetch(`${API()}${path}`, { signal: AbortSignal.timeout(3500), headers: { "user-agent": "tacitscan-frontend/0.1" } });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export interface PoolInfo { poolId: string; assetA: string; assetB: string; feeBps: number }

export async function poolInfo(poolId: string, network: string): Promise<PoolInfo | null> {
  if (!/^[0-9a-f]{64}$/.test(poolId)) return null;
  try {
    return await cached(`pool:${network}:${poolId}`, 600_000, async () => {
      const p = await getJson(`/amm/pool/${poolId}?network=${network}`);
      if (!p || !/^[0-9a-f]{64}$/.test(p.asset_a) || !/^[0-9a-f]{64}$/.test(p.asset_b)) throw new Error("no pool");
      return { poolId, assetA: p.asset_a, assetB: p.asset_b, feeBps: Number(p.fee_bps) };
    });
  } catch {
    return null;
  }
}

// null: the record could not be read just now.
export async function poolRecord(kind: AmmIntent["kind"], txid: string, network: string): Promise<any | null> {
  const path = `/amm/${kind === "swap" ? "swap" : "op"}-accepted?network=${network}&txid=${txid}`;
  const r = await getJson(path);
  return r && r.txid === txid && typeof r.accepted === "boolean" ? r : null;
}

// ── what to say ──────────────────────────────────────────────────────────────

export type Tone = "done" | "waiting" | "returned" | "unknown";
export interface AmmStatus { tone: Tone; label: string; detail: string | null }
export interface AmmLeg { assetId: string; amount: bigint | null; approx: boolean }
export interface AmmView {
  intent: AmmIntent;
  status: AmmStatus;
  title: "Swap" | "Add liquidity" | "Remove liquidity";
  paid: AmmLeg[];      // from the trader into the pool
  got: AmmLeg[];       // from the pool (or back to the trader)
  shares: bigint | null;
  poolId: string | null;
  feeBps: number | null;
  assetA: string | null;
  assetB: string | null;
}

export function returnReason(reason: string | null | undefined): string {
  const r = String(reason ?? "");
  if (/^slippage/i.test(r)) return "The price moved past the lowest amount the trader would accept.";
  if (/^expired/i.test(r)) return "It reached its expiry block before the pool could settle it.";
  if (!r) return "The pool did not fill it.";
  return `The pool did not fill it (${r}).`;
}

// Where the transaction is. The indexer stays a few blocks behind the tip, so a row it still holds as unconfirmed may be mined: the node's answer
// stands then. It never turns a confirmed or reorganised row back.
export function chainOf(
  row: { status: string; blockHeight: number | null; blockTime: Date | string | null },
  node: { confirmed: boolean; blockHeight: number | null; blockTime: Date | null } | null,
): { status: string; blockHeight: number | null; blockTime: Date | string | null } {
  if (row.status === "mempool" && node?.confirmed && node.blockHeight != null) return { status: "confirmed", blockHeight: node.blockHeight, blockTime: node.blockTime };
  return row;
}

export function ammStatus(
  kind: AmmIntent["kind"],
  chain: { status: string; blockHeight: number | null },
  record: any | null,
): AmmStatus {
  if (chain.status === "orphaned") return { tone: "unknown", label: "Reorganised out", detail: "The block that held this transaction is no longer part of the chain." };
  if (chain.status === "mempool" || chain.blockHeight == null)
    return { tone: "waiting", label: "Waiting for a Bitcoin block", detail: "Nothing has moved in the pool yet." };
  if (!record) return { tone: "unknown", label: "Confirmed on Bitcoin", detail: "The pool's result could not be read just now. Reload in a moment." };
  // a returned add is recorded as not accepted, with what went back
  if (kind !== "swap" && record.refund) return { tone: "returned", label: "Returned", detail: "The pool gave the tokens back: it had moved before this could settle." };
  if (record.accepted) {
    if (kind === "swap") {
      if (record.outcome === "passthrough") return { tone: "returned", label: "Returned", detail: returnReason(record.pass_reason) };
      return { tone: "done", label: "Filled", detail: null };
    }
    return { tone: "done", label: kind === "add" ? "Added" : "Removed", detail: null };
  }
  if (Number.isInteger(record.scanned_height) && record.scanned_height < chain.blockHeight)
    return { tone: "waiting", label: "Confirmed, waiting for the pool", detail: "The pool's index has not read this block yet." };
  return { tone: "unknown", label: "Confirmed on Bitcoin", detail: "The pool's index has no result for this transaction." };
}

const big = (v: unknown): bigint | null => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : null);

export function ammView(
  intent: AmmIntent,
  chain: { status: string; blockHeight: number | null },
  record: any | null,
  pool: PoolInfo | null,
): AmmView {
  let status = ammStatus(intent.kind, chain, record);
  const outputs: any[] = Array.isArray(record?.outputs) ? record.outputs : [];
  // a remove too small to pay both tokens hands the share back: the record holds neither of the pair
  if (intent.kind === "remove" && status.tone === "done" && outputs.length && !outputs.some((o) => o?.asset_id === intent.assetA || o?.asset_id === intent.assetB))
    status = { tone: "returned", label: "Returned", detail: "The share was too small to pay out both tokens, so it was handed back." };
  if (intent.kind === "swap") {
    const inId = pool ? (intent.direction === 0 ? pool.assetA : pool.assetB) : null;
    const outId = pool ? (intent.direction === 0 ? pool.assetB : pool.assetA) : null;
    const paid: AmmLeg[] = inId ? [{ assetId: inId, amount: intent.amountIn, approx: false }] : [];
    let got: AmmLeg[] = [];
    if (outId && inId) {
      if (status.tone === "returned") got = [{ assetId: inId, amount: big(record?.refund_amount), approx: false }];
      else if (status.tone === "done") {
        const actual = big(record?.delta_out_actual);
        got = [{ assetId: outId, amount: actual, approx: false }];
      } else got = [{ assetId: outId, amount: intent.quotedOut, approx: true }];
    }
    return { intent, status, title: "Swap", paid, got, shares: null, poolId: intent.poolId, feeBps: pool?.feeBps ?? null, assetA: pool?.assetA ?? null, assetB: pool?.assetB ?? null };
  }
  const poolId: string | null = typeof record?.pool_id === "string" ? record.pool_id : null;
  // an add mints what the pool computes, which the record states and the transaction only declared
  const minted = intent.kind === "add" && status.tone === "done" && outputs.length === 1 ? big(outputs[0]?.amount) : null;
  const common = { intent, status, shares: minted ?? intent.shares, poolId, feeBps: pool?.feeBps ?? null, assetA: intent.assetA, assetB: intent.assetB };
  if (intent.kind === "add") {
    const both: AmmLeg[] = [{ assetId: intent.assetA, amount: intent.amountA, approx: false }, { assetId: intent.assetB, amount: intent.amountB, approx: false }];
    return { ...common, title: "Add liquidity", paid: both, got: status.tone === "returned" ? both : [] };
  }
  // A remove is paid from the pool as it stands when it settles, so the amounts are the indexer's outputs; before that, what the remover expected.
  const paidOut = (assetId: string, expected: bigint): AmmLeg => {
    const o = outputs.find((x) => x?.asset_id === assetId);
    return o && big(o.amount) != null ? { assetId, amount: big(o.amount), approx: false } : { assetId, amount: status.tone === "done" ? null : expected, approx: status.tone !== "done" };
  };
  return {
    ...common, title: "Remove liquidity", paid: [],
    got: status.tone === "returned" ? [] : [paidOut(intent.assetA, intent.amountA), paidOut(intent.assetB, intent.amountB)],
  };
}

export interface TokenMeta { assetId: string; ticker: string; decimals: number }
export const amountText = (leg: AmmLeg, t: TokenMeta | undefined): string =>
  leg.amount == null ? (t?.ticker ?? "tokens") : `${leg.approx ? "about " : ""}${formatAmount(leg.amount, t?.decimals ?? 0)} ${t?.ticker ?? ""}`.trim();

// The tETH and TAC marks the Tacit app draws, kept in public/brand.
export const BRAND_LOGOS: Record<string, string> = {
  f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b: "/brand/tk-tac.svg",
  "3cba71e1114af183cdeacc6b8457a474d17529fd28704480ca799d0d03126f34": "/brand/tk-teth.svg",
};
