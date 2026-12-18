import test from "node:test";
import assert from "node:assert/strict";
import { fmtAmt, yieldTiles, capPct } from "../src/lib/vendor/starfish.js";
import { amount } from "../src/lib/starfish.ts";

test("Starfish value units retain all eight decimals even above safe integer range", () => {
  assert.equal(amount(0n), "0");
  assert.equal(amount(1n), "0.00000001");
  assert.equal(amount(100000000n), "1");
  assert.equal(amount(125000000n), "1.25");
  assert.equal(amount(2n ** 64n - 1n), "184467440737.09551615");
});

test("tracker truncation, cap use, and virtual shares", () => {
  assert.equal(fmtAmt(5878578823n), "58.78");
  assert.equal(fmtAmt(31026014484822n), "310,260");
  assert.equal(capPct(3n, 4n), 75);
  assert.equal(yieldTiles([{ pool: 300000n, shares: 100000n }])[0].price, 2);
});
