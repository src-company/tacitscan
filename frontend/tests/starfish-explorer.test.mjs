import test from "node:test";
import assert from "node:assert/strict";
import {
  sfSearchLinks,
  sfQuery,
  sfHeight,
  sfUrl,
  sfFinality,
  sfValue,
  parseSfCursor,
} from "../src/lib/starfish-explorer-format.ts";

test("Starfish search explicitly selects the deployment without hijacking numeric Bitcoin searches", () => {
  assert.equal(sfSearchLinks("Starfish")[0].href, "/starfish");
  assert.deepEqual(sfSearchLinks("SF123"), []);
  assert.deepEqual(sfQuery("sf #134"), { network: "beta", height: 134 });
  assert.deepEqual(sfQuery("Starfish Alpha block 12"), { network: "alpha", height: 12 });
  assert.equal(sfUrl("alpha", "block/12"), "/starfish/block/12?network=alpha");
  for (const q of ["134", "0x" + "1".repeat(64), "SF 0", "sf -1", "sf #1/beta", "sf 2147483648"])
    assert.equal(sfQuery(q), null);
  for (const v of [null, "0", "001", "1.0", "1e3", "2147483648"]) assert.equal(sfHeight(v), null);
});

test("activity cursors include the ordinal of exits sharing one published log", () => {
  assert.deepEqual(parseSfCursor("26647748-133-2"), [26647748, 133, 2]);
  assert.deepEqual(parseSfCursor("1-0-0"), [1, 0, 0]);
  for (const v of [null, "", "1-0", "2-1-0-0", "1-1- 0", "1-1-2147483648", "0-1-1"])
    assert.equal(parseSfCursor(v), null);
});

test("published and withdrawal amounts retain distinct precisions", () => {
  assert.equal(sfValue("1667"), "0.00001667");
  assert.equal(sfValue("16670000000000", true), "0.00001667");
  assert.equal(sfValue("1", true), "0.000000000000000001");
  assert.equal(sfValue("18446744073709551615"), "184467440737.09551615");
  assert.equal(sfValue("0"), "0");
});

test("finality uses explicit Ethereum tags, including boundary blocks", () => {
  const head = { safe: 100, finalized: 95 };
  assert.equal(sfFinality(95, head), "Finalized");
  assert.equal(sfFinality(100, head), "Safe");
  assert.equal(sfFinality(101, head), "Unfinalized");
  assert.equal(sfFinality(5, {}), "Indexed");
});
