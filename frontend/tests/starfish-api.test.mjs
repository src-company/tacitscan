import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, apiRequest, finality, freshness, json } from "../src/lib/starfish-api.ts";

const parse = (path, query = "") => apiRequest(path, new URLSearchParams(query));

test("Starfish API validates routes, deployments and exact record filters", () => {
  assert.equal(parse("blocks").limit, 25);
  assert.equal(parse("health").network, "beta");
  assert.equal(parse("assets/wstETH", "network=alpha").assetId, "4");
  assert.throws(() => parse("blocks", "format=csv"), ApiError);
  for (const route of ["events","queue","deposits","exits","withdrawals","tips","reclaims","exodus"])
    assert.throws(() => parse(route), { status: 404 });
  assert.equal(parse("tx/0x" + "A".repeat(64)).id, "0x" + "a".repeat(64));
  assert.equal(parse("blocks/123").id, "123");
  for (const [path, query] of [
    ["blocks/123/4"],
    ["assets/BTC"],
    ["tx/123"],
    ["blocks/0"],
    ["blocks/2147483648"],
    ["blocks/7", "limit=2"],
    ["assets", "network=mainnet"],
    ["events", "network=alpha&network=beta"],
    ["deposits", "format=html"],
    ["events", "asset=ETH"],
    ["blocks", "limit=101"],
    ["blocks", "limit=1.5"],
    ["blocks", "limit=0"],
    ["unknown"],
    ["__proto__"],
  ])
    assert.throws(() => parse(path, query), ApiError);
});

test("Starfish API only accepts bounded and resource-specific cursors", () => {
  for (const [path, cursor] of [
    ["tx/0x" + "a".repeat(64), "123-0"],
    ["leaders", "2.0x" + "a".repeat(40)],
    ["snapshots", "2147483647"],
    ["blocks", "1"],
  ])
    assert.equal(parse(path, "cursor=" + cursor).cursor, cursor);
  for (const [path, cursor] of [
    ["tx/0x" + "a".repeat(64), "123-0-4"],
    ["leaders", "2.bad"],
    ["blocks", ""],
    ["blocks", "2147483648"],
    ["snapshots", "0"],
    ["blocks", "-1"],
  ])
    assert.throws(() => parse(path, "cursor=" + cursor), ApiError);
});

test("health separates stale snapshots, backfill and finality", () => {
  const row = {
    snapshot: { tip: 100, height: 4, finalized: 50, safe: 75 },
    scanned: 100,
    indexed: 4,
    hash: "0x00",
    updated: "2026-01-01T00:00:00.000Z",
  };
  const now = Date.parse(row.updated);
  assert.equal(freshness(row, now).healthy, true);
  assert.equal(freshness(row, now + 121000).healthy, false);
  const backfill = freshness({ ...row, scanned: 85, indexed: 3 }, now);
  assert.equal(backfill.ethereumLag, 15);
  assert.equal(backfill.stale, false);
  assert.equal(backfill.healthy, false);
  assert.equal(finality(50, row.snapshot), "finalized");
  assert.equal(finality(75, row.snapshot), "safe");
  assert.equal(finality(76, row.snapshot), "pending");
  assert.equal(finality(10, {}), "unknown");
});

test("JSON preserves exact quantities", () => {
  const big = 2n ** 64n - 1n;
  assert.equal(json({ amount: big }), '{"amount":"18446744073709551615"}');
});

// Opt in against an indexed local beta deployment with at least two blocks.
test(
  "Starfish public HTTP routes, JSON cursors and export restrictions",
  {
    skip: !process.env.STARFISH_TEST_ORIGIN,
  },
  async () => {
    const base = new URL("/api/starfish/", process.env.STARFISH_TEST_ORIGIN);
    const request = (path) => fetch(new URL(path, base));
    const read = async (path) => {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      const page = await response.json();
      assert.equal(page.network, "beta");
      assert.equal(typeof page.index.scannedThrough, "number");
      return page;
    };
    const blocks = await read("blocks?limit=1");
    const overview = await fetch(new URL("/starfish?network=beta", base));
    assert.equal(overview.status, 200);
    const html = await overview.text();
    assert.match(html, /Block statistics/);
    if (!blocks.index.caughtUp) {
      assert.match(html, /Historical figures cover blocks/);
      assert.match(html, /Ethereum blocks scanned since deployment/);
      assert.doesNotMatch(html, /Last landed by/);
    }
    const [latest] = blocks.data;
    assert.equal(blocks.nextCursor, String(latest.height));
    const second = await read("blocks?limit=1&cursor=" + blocks.nextCursor);
    assert.equal(second.data[0].height, latest.height - 1);
    assert.equal((await read("blocks/" + latest.height)).data.tx, latest.tx);
    assert.equal((await read("tx/" + latest.tx)).data[0].tx_hash, latest.tx);
    for (const path of [
      "stats",
      "assets",
      "assets/ETH",
      "contracts",
      "verifiers",
      "snapshots",
      "leaders",
    ])
      await read(path);
    assert.equal((await request("blocks?limit=0")).status, 400);
    assert.equal((await request("blocks?network=other")).status, 400);
    assert.equal((await request("blocks?format=csv")).status, 400);
    assert.equal((await request("events")).status, 404);
    assert.equal("detail" in latest, false);
  },
);

for (const network of ["alpha", "beta"]) {
  test(`${network} all-time analytics reconcile with indexed totals`, {
    skip: !process.env.STARFISH_TEST_ORIGIN,
  }, async (t) => {
    const base = new URL("/api/starfish/", process.env.STARFISH_TEST_ORIGIN);
    const read = async (path) => {
      const url = new URL(path, base);
      url.searchParams.set("network", network);
      const response = await fetch(url);
      assert.equal(response.status, 200, url.href);
      return response.json();
    };
    const stats = await read("stats");
    if (!stats.index.caughtUp) return t.skip("Backfill in progress");
    const history = await read("analytics?range=all");
    if (history.tip !== stats.index.scannedThrough)
      return t.skip("Checkpoint changed between requests");
    const { totals } = stats.data;
    for (const field of ["blocks", "spends", "notes", "deposits", "exits", "forced", "skipped", "gas", "gasBlocks"])
      assert.equal(history.summary[field], totals[field], field);
    for (const [i, asset] of history.summary.assets.entries()) {
      assert.equal(asset.deposited, totals.volume.in[i], asset.symbol);
      assert.equal(asset.exited, totals.volume.out[i], asset.symbol);
      assert.equal(asset.tips, totals.volume.fee[i], asset.symbol);
    }
  });
}
