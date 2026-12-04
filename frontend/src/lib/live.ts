// Live Tacit state, read from the protocol's own indexer (api.tacit.finance) and Tacit's Bitcoin node.
// The protocol pages show this first, labelled with where it came from and how recent it is. The explorer's
// own replay keeps running beside it and is listed under "Source details".
import { cached } from "./cache";
import { nodeTipHeight } from "./amm-view";
import { sql } from "drizzle-orm";
import { db } from "../db";

const API = () => (process.env.TACIT_API_URL || "https://api.tacit.finance").replace(/\/$/, "");

async function getJson(path: string): Promise<any | null> {
  const r = await fetch(`${API()}${path}`, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "tacitscan-frontend/0.1" } });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

export const strip0x = (s: string | null | undefined) => (s ?? "").replace(/^0x/i, "").toLowerCase();

export interface LivePool {
  poolId: string;
  assetA: string;
  assetB: string;
  reserveA: bigint;
  reserveB: bigint;
  lpShares: bigint;
  feeBps: number;
  validation: string;
  initTxid: string | null;
  initHeight: number | null;
  lastSwapTxid: string | null;
  lastSwapHeight: number | null;
  lastSwapAt: Date | null;
}

export interface LiveFarmPool {
  pid: number;
  pair: string;
  poolId: string;
  assetA: string;
  assetB: string;
  reserveA: bigint;
  reserveB: bigint;
  sharePct: string;
  tacPerDay: string;
  feeBps: number;
  idle: boolean;
  lockSeconds: number;
  swapsDay: number | null;
  lastMoveAt: Date | null;
}

export interface LiveFarm {
  manager: string;
  active: boolean;
  tacPerDay: string;
  periodFinish: Date | null;
  remainingSeconds: number;
  runwaySeconds: number;
  treasuryTac: string;
  owedTac: string;
  pools: LiveFarmPool[];
  health: { status: string; checks: { name: string; status: string; detail: string }[] } | null;
}

export interface Live<T> { data: T | null; fetchedAt: Date; error: string | null }

const big = (v: unknown) => { try { return BigInt(String(v ?? "0")); } catch { return 0n; } };
const date = (sec: unknown) => (Number.isFinite(Number(sec)) && Number(sec) > 0 ? new Date(Number(sec) * 1000) : null);

async function live<T>(key: string, load: () => Promise<T>): Promise<Live<T>> {
  try {
    return await cached(key, 30_000, async () => ({ data: await load(), fetchedAt: new Date(), error: null }));
  } catch (e) {
    return { data: null, fetchedAt: new Date(), error: e instanceof Error ? e.message : "unavailable" };
  }
}

export function liveBitcoinPools(network: string): Promise<Live<LivePool[]>> {
  return live(`live:pools:${network}`, async () => {
    const j = await getJson(`/amm/pools?network=${network}`);
    return (j?.pools ?? []).map((p: any): LivePool => ({
      poolId: p.pool_id,
      assetA: strip0x(p.asset_a),
      assetB: strip0x(p.asset_b),
      reserveA: big(p.reserve_a),
      reserveB: big(p.reserve_b),
      lpShares: big(p.lp_total_shares),
      feeBps: Number(p.fee_bps) || 0,
      validation: String(p.validation ?? "unknown"),
      initTxid: p.init_txid ?? null,
      initHeight: p.init_height ?? null,
      lastSwapTxid: p.last_swap_txid ?? null,
      lastSwapHeight: p.last_swap_height ?? null,
      lastSwapAt: date(p.last_swap_at),
    }));
  });
}

export function liveFarm(network: string): Promise<Live<LiveFarm>> {
  return live(`live:farm:${network}`, async () => {
    const [program, health] = await Promise.all([
      getJson(`/farm/program?network=${network}`),
      getJson(`/farm/health?network=${network}`).catch(() => null),
    ]);
    const e = program?.epoch ?? {};
    return {
      manager: String(program?.manager ?? ""),
      active: e.active === true,
      tacPerDay: String(e.ratePerDayTac ?? "0"),
      periodFinish: date(e.periodFinish),
      remainingSeconds: Number(e.remainingSeconds) || 0,
      runwaySeconds: Number(e.fundedRunwaySeconds) || 0,
      treasuryTac: String(e.treasuryTac ?? "0"),
      owedTac: String(e.outstandingTac ?? "0"),
      pools: (program?.pools ?? []).map((p: any): LiveFarmPool => ({
        pid: Number(p.pid),
        pair: String(p.pair ?? ""),
        poolId: strip0x(p.poolId),
        assetA: strip0x(p.reserves?.assetA),
        assetB: strip0x(p.reserves?.assetB),
        reserveA: big(p.reserves?.reserveA),
        reserveB: big(p.reserves?.reserveB),
        sharePct: String(p.sharePct ?? "0"),
        tacPerDay: String(p.tacPerDayForPool ?? "0"),
        feeBps: Number(p.feeBps) || 0,
        idle: p.idle === true,
        lockSeconds: Number(p.lockSeconds) || 0,
        swapsDay: Number.isFinite(Number(p.activity?.day)) ? Number(p.activity.day) : null,
        lastMoveAt: Number(p.activity?.lastMoveAt) > 0 ? new Date(Number(p.activity.lastMoveAt)) : null,
      })),
      health: health && Array.isArray(health.checks) ? { status: String(health.status), checks: health.checks } : null,
    };
  });
}

// The chain tip as Tacit's own Bitcoin node sees it (public hosts as fallback), cached briefly.
export function liveTip(): Promise<number | null> {
  return cached("live:tip", 15_000, async () => {
    const n = await nodeTipHeight();
    if (n === null) throw new Error("tip unavailable");
    return n;
  }).catch(() => null);
}

export function duration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0m";
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function tacNumber(s: string, digits = 0): string {
  const n = Number(s);
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: digits }) : s;
}

// Ethereum-side names and unit decimals, from the AssetRegistered events the explorer's EVM indexer stores. Pool
// reserves are in Tacit units: the token's decimals less the digits of its unitScale (native ETH: 18 - 10 = 8).
export interface EvmAsset { symbol: string; unitDecimals: number }
export function evmAssets(ids: string[]): Promise<Record<string, EvmAsset>> {
  const want = [...new Set(ids.map(strip0x).filter((x) => /^[0-9a-f]{64}$/.test(x)))].sort();
  if (!want.length) return Promise.resolve({});
  return cached(`evm-assets:${want.join(",")}`, 600_000, async () => {
    const rows = await db.execute<{ id: string; symbol: string | null; decimals: number | null; unit_scale: string | null }>(sql`
      SELECT DISTINCT ON (id) lower(regexp_replace(asset_id, '^0x', '')) AS id, symbol, decimals, unit_scale
      FROM protocol_assets
      WHERE chain_id = 1 AND lower(regexp_replace(asset_id, '^0x', '')) IN (${sql.join(want.map((w) => sql`${w}`), sql`, `)})
      ORDER BY id, block_height DESC`);
    const out: Record<string, EvmAsset> = {};
    for (const r of rows) {
      const scale = r.unit_scale ?? "1";
      if (r.decimals == null || !/^10*$/.test(scale)) continue;
      const unitDecimals = r.decimals - (scale.length - 1);
      if (unitDecimals < 0) continue;
      out[r.id] = { symbol: r.symbol ?? "", unitDecimals };
    }
    return out;
  }).catch(() => ({}));
}
