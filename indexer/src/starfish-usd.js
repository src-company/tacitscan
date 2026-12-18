// Indicative marks at the snapshot block. ETH and DAI use mainnet Chainlink
// latestRoundData (8 decimals). TAC follows dapp/trade/app.js, wstETH follows
// dapp/cbtc/read.js and assumes parity between stETH and ETH.
import { MULTICALL3, encodeAggregate3, decodeAggregate3, word } from "./vendor/starfish.js";

const calls = [
  { to: "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419", data: "0xfeaf968c" },
  { to: "0xaed0c38402a5d19df6e4c03f4e2dced6e29c1ee9", data: "0xfeaf968c" },
  { to: "0x0155358241411db868ba714ae7c83a27087e3d6e", data: "0x2af1f249" },
  { to: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", data: "0xbb2952fc" + word(10n ** 18n) },
];

export function marks(results, time) {
  const value = (i, offset = 0) => {
    const result = results[i];
    const raw = result?.data?.slice(2 + offset * 64, 66 + offset * 64);
    if (!result?.ok || raw?.length !== 64) return 0;
    const n = BigInt("0x" + raw);
    return n < 1n << 255n ? Number(n) : 0;
  };
  const prices = {};
  for (const [i, name, expiry] of [
    [0, "ETH", 6 * 3600],
    [1, "DAI", 26 * 3600],
  ]) {
    const age = time - value(i, 3);
    const price = value(i, 1) / 1e8;
    if (price > 0 && age >= 0 && age <= expiry) prices[name] = price;
  }
  const root = value(2) / 1e18,
    stEth = value(3) / 1e18;
  if (prices.ETH && root > 0) prices.TAC = prices.ETH / (root * root);
  if (prices.ETH && stEth > 0) prices.wstETH = prices.ETH * stEth;
  return Object.keys(prices).length
    ? {
        source:
          "Chainlink ETH/USD and DAI/USD, Precision TAC/ETH spot, Lido wstETH conversion assuming stETH at ETH parity",
        prices,
      }
    : null;
}

export async function readUsd(request, ethBlock, blockTime) {
  try {
    const data = await request("eth_call", [
      { to: MULTICALL3, data: encodeAggregate3(calls) },
      "0x" + BigInt(ethBlock).toString(16),
    ]);
    return marks(decodeAggregate3(data, calls.length), Number(blockTime));
  } catch {
    // An unavailable historical price must never stall the block walker.
    return null;
  }
}
