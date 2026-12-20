// What the pages need to show a pool operation: the tokens' names, and the one-line form the lists use.
import { getAsset } from "./queries";
import { cached } from "./cache";
import { formatAmount } from "./format";
import { BRAND_LOGOS, parseAmm, poolInfo, isAmmOpcode } from "./amm";

export interface AmmToken { assetId: string; ticker: string; decimals: number; imageUri: string | null; resolvedImageUrl: string | null }

export async function ammTokens(ids: (string | null | undefined)[]): Promise<Record<string, AmmToken>> {
  const out: Record<string, AmmToken> = {};
  await Promise.all([...new Set(ids.filter((x): x is string => !!x))].map(async (id) => {
    try {
      const a = await cached(`amm-token:${id}`, 600_000, async () => {
        const row = await getAsset(id);
        if (!row) throw new Error("no asset");
        return { assetId: id, ticker: row.ticker, decimals: row.decimals, imageUri: row.imageUri, resolvedImageUrl: row.resolvedImageUrl };
      });
      out[id] = a;
    } catch { /* unnamed here: the page shows the id */ }
  }));
  return out;
}

export type AmmPart = { text: string } | { token: string; text: string; logo: string | null };
export interface AmmLine { title: string; parts: AmmPart[] }

const part = (t: AmmToken | undefined, assetId: string, amount: bigint | null): AmmPart => ({
  token: assetId,
  logo: BRAND_LOGOS[assetId] ?? null,
  text: `${amount == null || !t ? "" : `${formatAmount(amount, t.decimals)} `}${t?.ticker ?? assetId.slice(0, 6)}`,
});

// The list line says what the transaction asked for, from its own public fields. It says nothing about whether the pool took it: the
// transaction page does that, from the pool's record.
export async function ammLine(opcode: string, payload: Uint8Array | null | undefined, network: string): Promise<AmmLine | null> {
  if (!isAmmOpcode(opcode)) return null;
  const x = parseAmm(opcode, payload);
  if (!x) return null;
  if (x.kind === "swap") {
    const pool = await poolInfo(x.poolId, network);
    if (!pool) return { title: "Swap", parts: [] };
    const [inId, outId] = x.direction === 0 ? [pool.assetA, pool.assetB] : [pool.assetB, pool.assetA];
    const t = await ammTokens([inId, outId]);
    return { title: "Swap", parts: [part(t[inId], inId, x.amountIn), { text: "for" }, part(t[outId], outId, null)] };
  }
  const t = await ammTokens([x.assetA, x.assetB]);
  if (x.kind === "add") return { title: "Add liquidity", parts: [part(t[x.assetA], x.assetA, x.amountA), { text: "+" }, part(t[x.assetB], x.assetB, x.amountB)] };
  return { title: "Remove liquidity", parts: [{ text: `${x.shares.toLocaleString("en-US")} shares of` }, part(t[x.assetA], x.assetA, null), { text: "/" }, part(t[x.assetB], x.assetB, null)] };
}

export async function withAmmLines<T extends { opcode: string; payload?: Uint8Array | null }>(rows: T[], network: string) {
  return Promise.all(rows.map(async (r) => {
    const { payload, ...rest } = r;
    return { ...rest, amm: await ammLine(r.opcode, payload, network).catch(() => null) };
  }));
}

// ── the Bitcoin side of one transaction ──────────────────────────────────────

export interface BtcTx { fee: number | null; vsize: number | null; from: string | null; confirmed: boolean; blockHeight: number | null; blockTime: Date | null }

// Our own Bitcoin node first, the public hosts after it.
export const NODE_API = () => (process.env.TACIT_NODE_API || "https://tacit-node-gw.onrender.com/btc/api").replace(/\/$/, "");

export async function nodeTipHeight(): Promise<number | null> {
  for (const base of [NODE_API(), "https://mempool.space/api"]) {
    try {
      const r = await fetch(`${base}/blocks/tip/height`, { signal: AbortSignal.timeout(3000), headers: { "user-agent": "tacitscan-frontend/0.1" } });
      const n = r.ok ? Number((await r.text()).trim()) : NaN;
      if (Number.isInteger(n) && n > 0) return n;
    } catch { /* the other host */ }
  }
  return null;
}

export async function btcTx(txid: string): Promise<BtcTx | null> {
  for (const base of [NODE_API(), "https://mempool.space/api", "https://blockstream.info/api"]) {
    try {
      const r = await fetch(`${base}/tx/${txid}`, { signal: AbortSignal.timeout(3000), headers: { "user-agent": "tacitscan-frontend/0.1" } });
      if (!r.ok) continue;
      const j = (await r.json()) as { fee?: number; weight?: number; vin?: { prevout?: { scriptpubkey_address?: string } }[]; status?: { confirmed?: boolean; block_height?: number; block_time?: number } };
      return {
        fee: typeof j.fee === "number" ? j.fee : null,
        vsize: typeof j.weight === "number" ? Math.ceil(j.weight / 4) : null,
        from: j.vin?.[0]?.prevout?.scriptpubkey_address ?? null,
        confirmed: j.status?.confirmed === true && Number.isInteger(j.status.block_height),
        blockHeight: j.status?.confirmed && Number.isInteger(j.status.block_height) ? j.status.block_height! : null,
        blockTime: j.status?.confirmed && Number.isInteger(j.status.block_time) ? new Date(j.status.block_time! * 1000) : null,
      };
    } catch { /* the other host */ }
  }
  return null;
}
