import test from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, parseAbiParameters, sha256 } from "viem";
import { scanBatch, accumulate, jsonSafe } from "../src/starfish-scan.js";
import { TOPIC, word } from "../src/vendor/starfish.js";

const address = "0x" + "ab".repeat(20);
const hex = (n) => "0x" + word(n);
function fixture(h) {
  const values = "0x" + Array.from({ length: 18 }, (_, i) => word(i === 10 ? h : 0)).join("");
  const lists = [
    hex(1),
    "0x",
    [hex(2)],
    [],
    "0x" + word(1) + word(1) + word(1) + word(500),
    "0x" + word(1) + word(10) + word(33) + word(1) + word(90) + word(44),
    [],
    "0x",
    "0x",
  ];
  const base = {
    address,
    blockHash: hex(h),
    blockNumber: h,
    blockTimestamp: 100 * h,
    transactionHash: hex(h + 10),
  };
  const landing = {
    ...base,
    logIndex: 0,
    topics: [TOPIC.Landed, hex(h), hex(33)],
    data: hex(4) + word(5) + sha256(values).slice(2),
  };
  const published = {
    ...base,
    logIndex: 1,
    topics: [TOPIC.Published, hex(h)],
    data: encodeAbiParameters(
      parseAbiParameters("bytes, (bytes,bytes,bytes32[],bytes32[],bytes,bytes,address[],bytes,bytes)"),
      [values, lists],
    ),
  };
  return {
    landing,
    receipt: { ...base, gasUsed: "0x64", effectiveGasPrice: "0x10000000000001", logs: [published] },
  };
}

function memory() {
  let cursor;
  let rows = [];
  return {
    cursor: () => cursor,
    block: (h) => rows[h - 1],
    snapshotBefore(before, from) {
      return this.snapshots.findLast((s) => s.ethBlock < before && s.ethBlock >= from);
    },
    events: [],
    snapshots: [],
    commit(previous, keep, batch, next, { from, events, snapshots }) {
      this.events = this.events.filter((r) => r.ethBlock < from).concat(events);
      this.snapshots = this.snapshots.filter((r) => r.ethBlock < from).concat(snapshots);
      assert.equal(previous, cursor);
      rows = rows.slice(0, keep).concat(batch);
      cursor = next;
    },
  };
}

function chain(blocks) {
  const requests = [],
    inputs = [];
  async function request(method, [arg] = []) {
    if (method === "eth_blockNumber") return hex(blocks.length);
    if (method === "eth_getBlockByNumber") {
      const b = blocks[Number(arg) - 1].landing;
      return { hash: b.blockHash, number: arg, timestamp: b.blockTimestamp };
    }
    if (method === "eth_getLogs")
      return blocks.slice(Number(arg.fromBlock) - 1, Number(arg.toBlock)).map((b) => b.landing);
    if (method === "eth_call") {
      const values = [
        blocks.length,
        100,
        2,
        1,
        0,
        100,
        600,
        0,
        2,
        3,
        4,
        ...[1, 2, 3, 4].flatMap(() => [500000000, 0, hex(1) + word(1)]),
      ];
      return encodeAbiParameters(parseAbiParameters("(bool,bytes)[]"), [
        values.map((v) => [true, typeof v === "string" ? v : hex(v)]),
      ]);
    }
    if (method === "eth_getTransactionByHash") {
      inputs.push(arg);
      throw new Error("optional input unavailable");
    }
    assert.equal(method, "eth_getTransactionReceipt");
    requests.push(arg);
    return blocks.find((b) => b.receipt.transactionHash === arg).receipt;
  }
  return {
    requests,
    inputs,
    request,
    read: (store, options) => scanBatch(request, { address, start: 1 }, store, options),
  };
}

test("receipt failure cannot advance a checkpoint; restarts only read new landings", async () => {
  const store = memory();
  const blocks = [fixture(1)];
  const { read, requests, inputs } = chain(blocks);
  await read(store);
  const original = store.cursor();
  assert.equal(original.snapshot.pools[0].inChain, "500000000");
  blocks.push(fixture(2));
  blocks[1].landing.data = hex(4) + word(5) + word(0);
  await assert.rejects(read(store), /Published values mismatch/);
  assert.equal(store.cursor(), original);
  assert.equal(store.block(2), undefined);
  blocks[1] = fixture(2);
  await read(store);
  await read(store);
  assert.deepEqual(requests, [hex(11), hex(12), hex(12)]);
  assert.deepEqual(inputs, requests);
  assert.equal(store.block(2).landing.detail.feeWei, String(100n * 0x10000000000001n));
  const s = store.block(2).cumulative;
  assert.deepEqual([s.spends, s.notes, s.deposits, s.exits, s.fees, s.forced], [2, 2, 2, 2, 2, 2]);
  assert.deepEqual([s.volume.in[0], s.volume.out[0], s.volume.fee[0]], ["1000", "180", "20"]);
  assert.equal(s.gasAvg, 100);
  assert.equal(s.gapMedian, 100);
});

test("0017 cursor and explicit replay each rebuild the deployment exactly once", async () => {
  const store = memory();
  const { read, requests } = chain([fixture(1), fixture(2)]);
  await read(store);
  delete store.cursor().snapshot.schemaVersion;
  await read(store);
  assert.equal(store.cursor().snapshot.schemaVersion, 2);
  await read(store);
  assert.equal(requests.length, 4);
  await read(store, { replay: true });
  assert.equal(requests.length, 6);
  assert.equal(store.events.length, 4);
  assert.equal(store.snapshots.length, 2);
  assert.equal(store.block(2).cumulative.blocks, 2);
});

test("a changed parent replaces only the orphaned suffix and restores prefix totals", async () => {
  const blocks = [fixture(1), fixture(2)];
  const store = memory();
  const { read, requests } = chain(blocks);
  await read(store);
  blocks[1].landing.blockHash = blocks[1].receipt.blockHash = hex(999);
  blocks[1].receipt.logs[0].blockHash = hex(999);
  blocks[1].receipt.gasUsed = "0xc8";
  await read(store);
  assert.deepEqual(requests, [hex(11), hex(12), hex(12)]);
  assert.equal(store.block(2).blockHash, hex(999));
  assert.equal(store.block(2).cumulative.gasAvg, 150);
  assert.equal(store.block(2).cumulative.blocks, 2);
});

test("JSONB round trips preserve integer precision and the last five intervals", () => {
  let s;
  const volume = [2n ** 64n - 1n];
  for (const [i, time] of [0, 100, 101, 103, 106, 110, 115].entries()) {
    s = jsonSafe(
      accumulate(s, {
        height: i + 1,
        time,
        spends: 1,
        notes: 1,
        deposits: 0,
        exits: 0,
        fees: 0,
        forced: 0,
        vol: { in: volume, out: volume, fee: volume },
      }),
    );
  }
  assert.equal(s.volume.in[0], String(7n * volume[0]));
  assert.equal(s.gapMedian, 3);
  assert.equal(s.gasPerSpend, null);
});

test(
  "PostgreSQL persists a restart, rejects a stale writer and rolls back an invalid replacement",
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async (t) => {
    const { default: postgres } = await import("postgres");
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { readFile } = await import("node:fs/promises");
    const { starfishStore } = await import("../src/starfish-store.ts");
    const client = postgres(process.env.TEST_DATABASE_URL, { max: 1, prepare: false, idle_timeout: 0 });
    t.after(async () => {
      try {
        await client.unsafe(
          "DROP TABLE IF EXISTS pg_temp.starfish_events, pg_temp.starfish_snapshots, pg_temp.starfish_blocks, pg_temp.starfish_cursors",
        );
      } finally {
        await client.end();
      }
    });
    // Temporary tables shadow any permanent tables and disappear on disconnect.
    for (const file of ["0017_starfish.sql", "0018_starfish_events.sql"]) {
      const migration = await readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
      await client.unsafe(migration.replaceAll("CREATE TABLE ", "CREATE TEMP TABLE ")).simple();
    }
    const db = drizzle(client);
    const store = starfishStore(db, address);
    const blocks = [fixture(1)];
    const { read, requests } = chain(blocks);
    await read(store);
    const first = await store.cursor();
    blocks.push(fixture(2));
    const restarted = starfishStore(db, address);
    await read(restarted);
    assert.deepEqual(requests, [hex(11), hex(12)]);
    const second = await restarted.cursor();
    const row = await restarted.block(2);
    assert.equal(row.cumulative.volume.in[0], "1000");
    await assert.rejects(
      store.commit(first, 1, [], first, { from: 2, events: [], snapshots: [] }),
      /cursor changed/,
    );
    await assert.rejects(store.commit(second, 1, [row, row], first, { from: 2, events: [], snapshots: [] }));
    assert.deepEqual(await restarted.cursor(), second);
    assert.deepEqual(await restarted.block(2), row);
    blocks[1].landing.blockHash = blocks[1].receipt.blockHash = hex(999);
    blocks[1].receipt.logs[0].blockHash = hex(999);
    await read(restarted);
    assert.equal((await restarted.block(2)).blockHash, hex(999));
    const events = await client`SELECT block_hash FROM starfish_events WHERE eth_block=2`;
    assert.deepEqual(
      events.map((e) => e.block_hash),
      [hex(999), hex(999)],
    );
    const [snap] = await client`SELECT block_hash FROM starfish_snapshots WHERE eth_block=2`;
    assert.equal(snap.block_hash, hex(999));
    // A quiet suffix contains an event but no landings. It must also be
    // replaced on a reorg. Compaction retains the landing and latest live head.
    const save = async (n, hash, from, events) => {
      const previous = await store.cursor();
      const entry = {
        deployment: address,
        ethBlock: n,
        blockHash: hash,
        blockTime: n * 100,
        snapshot: { sample: "head" },
      };
      await store.commit(
        previous,
        2,
        [],
        { ...previous, scannedThrough: n, blockHash: hash },
        { from, events, snapshots: [entry] },
      );
    };
    await save(3, hex(3), 3, [
      {
        deployment: address,
        ethBlock: 3,
        blockHash: hex(3),
        txHash: hex(15),
        logIndex: 0,
        blockTime: 300,
        eventName: "Forced",
        contract: address,
        args: { index: "0" },
      },
    ]);
    await save(4, hex(4), 4, []);
    assert.equal((await store.snapshotBefore(4, 1)).ethBlock, 2);
    assert.deepEqual(
      (await client`SELECT eth_block FROM starfish_snapshots ORDER BY eth_block`).map((r) => r.eth_block),
      [1, 2, 4],
    );
    await save(4, hex(444), 3, []);
    assert.equal((await client`SELECT * FROM starfish_events WHERE eth_block>=3`).length, 0);
    assert.equal((await store.cursor()).blockHash, hex(444));
  },
);

test("five landings sharing a transaction fetch the input and receipt only once across RPC batches", async () => {
  const blocks = Array.from({ length: 5 }, (_, i) => fixture(i + 1));
  const first = blocks[0].receipt;
  const published = blocks.map((block, i) => {
    const info = { blockNumber: 1, blockHash: first.blockHash, transactionHash: first.transactionHash };
    Object.assign(block.landing, info, { logIndex: i * 2 });
    return { ...block.receipt.logs[0], ...info, logIndex: i * 2 + 1 };
  });
  first.logs = published;
  const { read, inputs, requests } = chain(blocks);
  const store = memory();
  await read(store);
  assert.deepEqual(inputs, [first.transactionHash]);
  assert.deepEqual(requests, [first.transactionHash]);
  assert.equal(store.events.length, 10);
  assert.equal(store.block(5).cumulative.gasBlocks, 0);
  assert.equal(store.block(5).landing.detail.feeWei, null);
});

test("an idle chain rewinds only to its latest canonical snapshot", async () => {
  const store = memory();
  const { read, request } = chain([fixture(1)]);
  await read(store);
  let tip = 2;
  let salt = 0;
  const ranges = [];
  const rpc = async (method, params) => {
    if (method === "eth_blockNumber") return hex(tip);
    if (method === "eth_getBlockByNumber" && Number(params[0]) > 1) {
      const n = Number(params[0]);
      return { number: params[0], hash: hex(n + (n === 3 ? salt : 0)), timestamp: n * 3600 };
    }
    if (method === "eth_getLogs") {
      ranges.push(Number(params[0].fromBlock));
      return [];
    }
    return request(method, params);
  };
  const advance = () => scanBatch(rpc, { address, start: 1 }, store);
  await advance();
  tip = 3;
  await advance();
  salt = 100;
  await advance();
  assert.deepEqual(ranges, [2, 3, 3]);
  assert.deepEqual(
    store.snapshots.map((s) => s.blockHash),
    [hex(1), hex(2), hex(103)],
  );
});
