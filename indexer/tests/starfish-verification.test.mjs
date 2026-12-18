import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import { checkLists, checkPools, verifyLanding } from "../src/starfish-verification.js";
import { verifySp1 } from "../src/starfish-verification-sp1.js";
import { TOPIC, word, blockRow, publicWords } from "../src/vendor/starfish.js";
import fixture from "./fixtures/starfish-sp1.json" with { type: "json" };

const { landing, address, publicValues, proof } = fixture;
test("Praxis verifies Beta #1 against the pinned program, digest and circuit", () => {
  assert.equal(verifySp1(publicValues, proof), true);
  assert.equal(verifySp1("0x" + word(0) + publicValues.slice(66), proof), false);
  assert.equal(verifySp1(publicValues, proof.slice(0, 10) + word(1) + proof.slice(74)), false);
  assert.equal(verifySp1(publicValues, proof.slice(0, -64) + word(0)), false);
});

const emptyLists = () => ({
  leaves: "",
  memos: "",
  nullifiers: [],
  anchors: [],
  deposits: "",
  refunds: [],
  exits: "",
  migrations: "",
  migrationTotals: "",
});
const sha = (s) => createHash("sha256").update(s).digest("hex");
test("seven list commitments include the output memo digest and big-endian count", () => {
  const lists = { ...emptyLists(), leaves: word(4), memos: "ab".repeat(1152) };
  const memo = sha(Buffer.concat([Buffer.from("tacit-v2-memo"), Buffer.from(lists.memos, "hex")]));
  const words = Array(18).fill(0n);
  for (const [i, index] of [4, 5, 6, 7, 8, 15, 16].entries()) {
    const count = i ? 0 : 1;
    const record = i ? "" : lists.leaves + memo;
    words[index] = BigInt(
      "0x" +
        sha(
          Buffer.concat([
            Buffer.from("tacit-v2-list"),
            Buffer.from([i + 1, 0, 0, 0, 0, 0, 0, 0, count]),
            Buffer.from(record, "hex"),
          ]),
        ),
    );
  }
  assert.equal(checkLists(lists, words), true);
  assert.equal(checkLists({ ...lists, memos: "ac" + lists.memos.slice(2) }, words), false);
  assert.equal(checkLists({ ...lists, migrations: "ab".repeat(52) }, words), false);
  assert.equal(checkLists({ ...lists, nullifiers: [word(7)] }, words), false);
});

test("accounting uses pre-block rates, rounds up each deposit and subtracts exits and migrations", () => {
  const pools = [{ pool: "101", shares: "100" }, ...Array(3).fill({ pool: 0n, shares: 0n })];
  const d = word(1) + word(3) + word(9) + word(20);
  const lists = {
    ...emptyLists(),
    deposits: d + d,
    exits: word(1) + word(4) + word(9),
    migrationTotals: word(42) + word(1) + word(5),
  };
  const words = Array(18).fill(0n);
  words[17] = 109n << 192n;
  words[13] = 100n << 192n;
  assert.equal(checkPools(pools, lists, words), true);
  words[13] += 1n << 192n;
  assert.equal(checkPools(pools, lists, words), false);
  words[13] = 100n << 192n;
  words[17] = 108n << 192n;
  assert.equal(checkPools(pools, lists, words), false);
});

test("skipped queue entries are excluded from the processed count", () => {
  const words = Array(18).fill(0n);
  words[10] = 8n;
  words[12] = 2n << 224n;
  const row = blockRow(landing, { publicValues: words.map(word).join(""), lists: emptyLists() }, 3, 10);
  assert.equal(row.skipped, 2);
  assert.equal(row.forced, 3);
});

test("deployment-specific genesis, verifier drops and SP1 availability are distinct checks", async () => {
  const snapshot = {
    legs: [
      { address: "0x0000000000005e0ddc8e5d477bcda62e21b5f1fc", enabled: false },
      { address: "0x000000000000d3a9d3c6ca12d444d32e4e42681b", enabled: true },
    ],
  };
  const receipt = {
    blockHash: "0xabc",
    logs: [{ address, topics: [TOPIC.Landed, "0x" + word(1)], logIndex: "0x02" }],
  };
  const published = { publicValues: publicValues.slice(2), lists: emptyLists() };
  const w = publicWords(publicValues);
  const detail = { done: w.done, skipped: w.skip };
  const check = (drop, tx) =>
    verifyLanding({
      address,
      receipt,
      landing,
      detail,
      published,
      snapshot: { ...snapshot, tip: landing.block },
      request: async (method) =>
        method === "eth_getLogs"
          ? drop
            ? [{ address, data: snapshot.legs[0].address, blockNumber: landing.block, logIndex: drop }]
            : []
          : tx,
    });
  assert.equal((await check(null, null)).verifiers, null);
  const before = await check("0x01", null);
  assert.equal(before.continuity, true);
  assert.equal(before.verifiers.length, 1);
  assert.equal(before.independent, null);
  const input =
    "0x37755a56" +
    encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), [publicValues, ["0x", proof]]).slice(2);
  const after = await check("0x03", { hash: landing.tx, blockHash: receipt.blockHash, to: address, input });
  assert.equal(after.verifiers.length, 2);
  assert.equal(after.independent, true);
  assert.deepEqual(after.errors, ["lists", "accounting"]);
});
