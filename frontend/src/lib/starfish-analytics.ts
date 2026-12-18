// All token quantities stay in 10^-8 value units until rendered.
// Only derived chart coordinates, prices, percentages and USD estimates use floats.
export const symbols = ["ETH", "TAC", "DAI", "wstETH"] as const;
export type SymbolName = (typeof symbols)[number];
export const ranges = { "24h": 86400, "7d": 604800, "30d": 2592000, "90d": 7776000, all: 0 };
export type Period = keyof typeof ranges;
export function period(value: string | null): Period {
  return value && Object.hasOwn(ranges, value) ? (value as Period) : "7d";
}
export function symbolName(value?: string) {
  return symbols.find((s) => s.toLowerCase() === value?.toLowerCase());
}
export interface Quote {
  source: string;
  prices: Partial<Record<SymbolName, number>>;
}
interface State {
  symbol: string;
  pool: string;
  shares: string;
  inChain: string;
  pending: string | null;
  cap: string | null;
}
export interface Sample {
  time: number;
  pools: State[];
  usd?: Quote;
}
interface Activity {
  bucket: number | null;
  blocks: number;
  notes: number;
  spends: number;
  deposits: number;
  exits: number;
  forced: number;
  skipped: number;
  gas: number | null;
  gasBlocks: number;
  feeWei: string | null;
  feeBlocks: number;
  gasSpends: number;
  medianGap: number | null;
  p95Gap: number | null;
  inflow: string[];
  outflow: string[];
  tips: string[];
}
interface Transit {
  bucket: number | null;
  asset: number;
  migrated: string;
  toPeer: string;
  matched: number;
  medianWait: number | null;
  p95Wait: number | null;
}
export type History = {
  start: number;
  finish: number;
  step: number;
  activity: Activity[];
  transits: Transit[];
  samples: Sample[];
};
const virtual = [100000n, 100000000n, 100000000n, 100000n];
const unlimited = String(2n ** 64n - 1n);

function assetState(pool: State | undefined, i: number) {
  const v = virtual[i]!;
  const price =
    pool && BigInt(pool.shares) > 0n
      ? Number(((BigInt(pool.pool) + v) * 1000000000n) / (BigInt(pool.shares) + v)) / 1e9
      : null;
  const cap = pool?.cap ?? null;
  const utilization =
    pool && cap && cap !== unlimited && BigInt(cap) > 0n
      ? Number((BigInt(pool.inChain) * 10000n) / BigInt(cap)) / 100
      : null;
  return {
    held: pool?.inChain ?? null,
    pending: pool?.pending ?? null,
    cap,
    unlimited: cap === unlimited,
    utilization,
    sharePrice: price,
    earnedPct: price == null ? null : Number(((price - 1) * 100).toFixed(7)),
  };
}

// The caller passes the actual time of the last sampled state, not the
// bucket boundary. Never price an old pool with a more recent quote.
export function seriesFor(input: History) {
  const { start, finish, step } = input;
  const bucketOf = (t: number) => Math.floor(t / step) * step;
  const activity = new Map(input.activity.map((a) => [a.bucket, a]));
  const transit = new Map(input.transits.map((t) => [t.bucket + "-" + t.asset, t]));
  const snapshots = new Map(input.samples.map((s) => [bucketOf(s.time), s]));
  function point(bucket: number | null, sample: Sample | undefined) {
    const a = activity.get(bucket);
    const quote = sample?.usd;
    const blocks = a?.blocks ?? 0;
    const assets = symbols.map((symbol, i) => {
      const t = transit.get(bucket + "-" + (i + 1));
      const state = assetState(
        sample?.pools.find((p) => p.symbol === symbol),
        i,
      );
      const deposited = a?.inflow[i] ?? "0",
        exited = a?.outflow[i] ?? "0";
      const price = quote?.prices?.[symbol];
      const usdPrice = price && price > 0 && Number.isFinite(price) ? price : null;
      return {
        symbol,
        ...state,
        deposited,
        exited,
        net: String(BigInt(deposited) - BigInt(exited)),
        tips: a?.tips[i] ?? "0",
        migrated: t?.migrated ?? "0",
        toPeer: t?.toPeer ?? "0",
        matched: t?.matched ?? 0,
        medianWait: t?.medianWait ?? null,
        p95Wait: t?.p95Wait ?? null,
        usdPrice,
        usd: usdPrice != null && state.held != null ? (Number(state.held) / 1e8) * usdPrice : null,
      };
    });
    const held = assets.filter((p) => p.held != null && p.held !== "0");
    const priced = held.filter((p) => p.usd != null);
    const complete = assets.every((p) => p.held != null) && held.length === priced.length;
    const subtotal = priced.reduce((s, p) => s + p.usd!, 0);
    return {
      from: bucket == null ? start : Math.max(start, bucket),
      to: bucket == null ? finish : Math.min(finish, bucket + step - 1),
      sampleTime: sample?.time ?? null,
      blocks,
      spends: a?.spends ?? 0,
      notes: a?.notes ?? 0,
      deposits: a?.deposits ?? 0,
      exits: a?.exits ?? 0,
      forced: a?.forced ?? 0,
      skipped: a?.skipped ?? 0,
      medianGap: a?.medianGap ?? null,
      p95Gap: a?.p95Gap ?? null,
      spendsPerBlock: blocks ? a!.spends / blocks : null,
      gas: a?.gas ?? null,
      gasBlocks: a?.gasBlocks ?? 0,
      feeWei: a?.feeWei ?? null,
      feeBlocks: a?.feeBlocks ?? 0,
      gasPerSpend: a?.gasSpends && a.gas ? a.gas / a.gasSpends : null,
      assets,
      tvlUsd: complete ? subtotal : null,
      pricedSubtotalUsd: priced.length ? subtotal : null,
      quoteSource: quote?.source ?? null,
    };
  }
  const series = [];
  for (let bucket = bucketOf(start); bucket <= finish; bucket += step) {
    series.push(point(bucket, snapshots.get(bucket)));
  }
  return {
    from: start,
    to: finish,
    intervalSeconds: step,
    summary: point(null, input.samples.at(-1)),
    series,
  };
}

export function units(value: string | null, decimals = 8) {
  if (value == null) return "—";
  const digits = value.replace(/^-/, "").padStart(decimals + 1, "0");
  const whole = BigInt(digits.slice(0, -decimals)).toLocaleString("en-US");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return (value.startsWith("-") ? "−" : "") + whole + (fraction ? "." + fraction : "");
}
