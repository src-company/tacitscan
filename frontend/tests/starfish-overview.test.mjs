import test from "node:test";
import assert from "node:assert/strict";
import { valuation } from "../src/lib/starfish-overview.ts";
const pools = [
  { symbol: "ETH", inChain: "125000000" },
  { symbol: "DAI", inChain: "200000000" },
];
test("TVL uses pool units and excludes unpriced balances from the subtotal", () => {
  assert.deepEqual(valuation(pools, { ETH: 2000, DAI: 1 }), {
    values: [2500, 2],
    complete: true,
    total: 2502,
  });
  assert.deepEqual(valuation(pools, { DAI: 1 }), {
    values: [null, 2],
    complete: false,
    total: 2,
  });
  assert.equal(valuation(pools).total, null);
});
test("empty pools need no quote and invalid quotes cannot produce TVL", () => {
  assert.equal(valuation([{ symbol: "ETH", inChain: "0" }]).complete, true);
  for (const ETH of [0, -1, Infinity, NaN])
    assert.equal(valuation(pools, { ETH, DAI: 1 }).complete, false);
});
