export function valuation(
  pools: { symbol: string; inChain: string }[],
  prices?: Record<string, number>,
) {
  const values = pools.map(({ symbol, inChain }) => {
    if (inChain === "0") return 0;
    const price = prices?.[symbol];
    return price && price > 0 && Number.isFinite(price)
      ? (Number(inChain) / 1e8) * price
      : null;
  });
  const priced = values.filter((v): v is number => v !== null);
  return {
    values,
    complete: priced.length === pools.length,
    total: priced.length ? priced.reduce((a, b) => a + b, 0) : null,
  };
}

export type ReplayPoint = {
  height: number;
  time: number;
  balances: (string | null)[];
  counts: number[];
};
