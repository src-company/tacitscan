import test from "node:test";
import assert from "node:assert/strict";
import { contracts } from "../src/lib/starfish-contracts.ts";
import { deployments } from "../src/lib/starfish.ts";
import { describeEvent, utcTime } from "../src/lib/starfish-timeline.ts";

test("Starfish registries distinguish the deployments and include both verifier pairs", () => {
  for (const [network, rows] of Object.entries(contracts)) {
    assert.equal(rows.find((c) => c.name === "Chain").addr, deployments[network].address);
    assert.equal(new Set(rows.map((c) => c.addr)).size, rows.length);
    for (const c of rows) assert.match(c.addr, /^0x[0-9a-f]{40}$/);
    for (const name of ["SP1 leg", "SP1 verifier", "Ziren leg", "Ziren verifier"]) {
      assert.ok(rows.some((c) => c.name === name));
    }
  }
});

test("cap events keep Solidity asset order, 8-digit units and the uint64 uncapped sentinel", () => {
  const caps =
    "0x" +
    [100000000n, 3500123456789n, 0n, (1n << 64n) - 1n].map((x) => x.toString(16).padStart(16, "0")).join("");
  assert.equal(describeEvent("CapsSet", { caps }), "ETH 1 · TAC 35001.23456789 · DAI 0 · wstETH uncapped");
});

test("a forced refund is denominated in wei, a migration in Starfish value units", () => {
  const to = "0x" + "a".repeat(40);
  assert.match(
    describeEvent("ForcedRefunded", { index: "0", amount: "1", to }),
    /^Entry #0 · 0\.000000000000000001 ETH /,
  );
  assert.match(describeEvent("Migrated", { assetId: "4", value: "1", to }), /^0\.00000001 wstETH /);
  assert.match(describeEvent("Exited", { assetId: "2", amount: "1000000000000000000" }), /1 TAC$/);
});

test("timeline handles delayed changes and endpoint announcements without exposing URLs", () => {
  assert.equal(utcTime(0), "1970-01-01 00:00:00");
  assert.equal(
    describeEvent("DropScheduled", { index: "1", when: "60" }),
    "Verifier #1 · eligible from 1970-01-01 00:01:00 UTC",
  );
  assert.doesNotMatch(
    describeEvent("Endpoint", { who: "0x" + "a".repeat(40), url: "https://example.com" }),
    /https:/,
  );
});
