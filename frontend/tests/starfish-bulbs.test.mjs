import test from "node:test";
import assert from "node:assert/strict";
import { bulbs } from "../src/lib/starfish-bulbs.ts";

test("deposit art separates assets and exports only quantized lights", () => {
  const deposits = [1, 2, 3, 4].map((id) => ({
    asset: "0x" + String(id).padStart(64, "0"),
    mark: "aa00ff00",
    amount: "100000000",
  }));
  const lights = bulbs(deposits);
  assert.equal(new Set(lights.map(([slot]) => slot)).size, 4);
  assert.deepEqual(lights.map(([, token]) => token).sort(), [0, 1, 2, 3]);
  assert.ok(
    lights.every(
      (light) => light.length === 4 && light.every(Number.isInteger),
    ),
  );
  assert.deepEqual(bulbs(deposits), lights);
});
test("larger deposits of one asset get larger bounded bulbs", () => {
  const sizes = ["1", "10000000", "1000000000000"].map(
    (amount) => bulbs([{ mark: "00000000", asset: "1", amount }])[0][2],
  );
  assert.deepEqual(sizes, [5, 9, 13]);
  assert.deepEqual(bulbs([{ mark: "00000000", asset: "5", amount: "1" }]), []);
});

test("lights decay as indexing advances without deposits", () => {
  const item = { mark: "aa00ff00", asset: "1", amount: "10000000" };
  assert.deepEqual(
    bulbs([item, { ...item, age: 1800 }, { ...item, age: 3600 }]).map(
      (b) => b[3],
    ),
    [8, 4],
  );
});
