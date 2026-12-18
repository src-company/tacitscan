import test from "node:test";
import assert from "node:assert/strict";
import { seriesFor, symbols, symbolName, period, units } from "../src/lib/starfish-analytics.ts";

const pools = symbols.map((symbol) => ({
  symbol,
  inChain: "100000000",
  cap: "400000000",
  pending: "50000000",
  pool: "300000",
  shares: "100000",
}));
const activity = {
  blocks: 2,
  notes: 14,
  spends: 8,
  deposits: 3,
  exits: 2,
  gas: 120,
  gasBlocks: 1,
  gasSpends: 4,
  medianGap: 120,
  p95Gap: 222,
  forced: 3,
  skipped: 1,
  inflow: ["10", "99999999999999999999", "0", "0"],
  outflow: ["12", "1", "0", "0"],
  tips: ["5", "0", "0", "0"],
};
const source = {
  start: 50,
  finish: 7201,
  step: 3600,
  activity: [
    { ...activity, bucket: 0 },
    { ...activity, bucket: null },
  ],
  transits: [
    { bucket: null, asset: 1, migrated: "12", toPeer: "11", matched: 2, medianWait: 11, p95Wait: 20 },
  ],
  samples: [
    { time: 2600, pools, usd: { source: "fixture", prices: { ETH: 1500 } } },
    { time: 7201, pools, usd: { source: "fixture", prices: { ETH: 2000, TAC: 0.25, DAI: 1, wstETH: 2450 } } },
  ],
};

test("per-bucket quotes never cross a missing sample and partial valuations stay explicit", () => {
  const { series, summary } = seriesFor(source);
  assert.equal(series.length, 3);
  assert.equal(series[0].from, 50);
  assert.equal(series[0].tvlUsd, null);
  assert.equal(series[0].pricedSubtotalUsd, 1500);
  assert.equal(series[1].sampleTime, null);
  assert.equal(series[1].assets[0].held, null);
  assert.equal(series[1].blocks, 0);
  assert.equal(series[1].medianGap, null);
  assert.equal(series[1].tvlUsd, null);
  assert.equal(series[2].to, 7201);
  assert.equal(summary.tvlUsd, 4451.25);
  assert.equal(summary.assets[0].utilization, 25);
  assert.equal(summary.assets[0].sharePrice, 2);
  assert.equal(summary.assets[0].earnedPct, 100);
});

test("signed net deposits exclude tips and migrations, amounts retain precision and gas uses covered spends", () => {
  const { summary } = seriesFor(source);
  assert.equal(summary.assets[0].net, "-2");
  assert.equal(summary.assets[0].tips, "5");
  assert.equal(summary.assets[0].toPeer, "11");
  assert.equal(summary.assets[0].medianWait, 11);
  assert.equal(summary.assets[1].net, "99999999999999999998");
  assert.equal(units(summary.assets[1].net), "999,999,999,999.99999998");
  assert.equal(units("-2"), "−0.00000002");
  assert.equal(units("1000000000000000001", 18), "1.000000000000000001");
  assert.equal(summary.gasPerSpend, 30);
  assert.equal(summary.spendsPerBlock, 4);
});

test("empty pool and unbounded cap have no share price or utilization", () => {
  const { summary } = seriesFor({
    ...source,
    samples: [{ time: 7201, pools: [{ ...pools[0], shares: "0", cap: String(2n ** 64n - 1n) }] }],
  });
  assert.equal(summary.assets[0].sharePrice, null);
  assert.equal(summary.assets[0].unlimited, true);
  assert.equal(summary.assets[0].utilization, null);
  assert.equal(summary.assets[1].held, null);
  assert.equal(summary.tvlUsd, null);
  assert.equal(symbolName("WSTETH"), "wstETH");
  assert.equal(symbolName("BTC"), undefined);
  assert.equal(period("constructor"), "7d");
  assert.equal(period("24h"), "24h");
});
