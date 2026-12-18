import { createHash } from "node:crypto";
import {
  ASSETS as assets,
  SIG,
  MULTICALL3,
  encodeAggregate3,
  decodeAggregate3,
  callData,
  capsFrom,
  asNumber,
  TOPIC,
  decodeLanded,
  decodePublished,
  checkLanding,
  blockRow,
} from "./vendor/starfish.js";

import { satellites, eventTopics, eventRecord, publicEvent, publicationFields } from "./starfish-events.js";
import { verifyLanding } from "./starfish-verification.js";
import { readUsd } from "./starfish-usd.js";

export const deployments = {
  beta: {
    address: "0x000000000000001a8f86d612db457d7c0252a282",
    start: 26645808,
    satellites: satellites.beta,
  },
  alpha: {
    address: "0x0000000000000c9e1d42cbd694a1dd3715e22d83",
    start: 26599069,
    satellites: satellites.alpha,
  },
};
const tagOf = (n) => "0x" + n.toString(16);
const digest = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");

const verifierNames = {
  "0x000000000001a487b4bf52ac31f5f678f6375644": "Ziren",
  "0x0000000000014948b52365a4bf3456aa6cd4a5a1": "SP1",
  "0x0000000000005e0ddc8e5d477bcda62e21b5f1fc": "Ziren",
  "0x000000000000d3a9d3c6ca12d444d32e4e42681b": "SP1",
};

export async function readSnapshot(request, address, tip) {
  const tag = tagOf(tip);
  const calls = [
    SIG.height,
    SIG.lastLanded,
    SIG.queued,
    SIG.queueDone,
    SIG.frozen,
    SIG.caps,
    SIG.WINDOW,
    SIG.disabled,
    SIG.VERIFIER_COUNT,
    callData(SIG.verifierAt, 0),
    callData(SIG.verifierAt, 1),
    ...assets.flatMap((_, i) => [SIG.inChain, SIG.pendingIn, SIG.pools].map((sig) => callData(sig, i + 1))),
  ].map((data) => ({ to: address, data }));
  const result = await request("eth_call", [{ to: MULTICALL3, data: encodeAggregate3(calls) }, tag]);
  const values = decodeAggregate3(result, calls.length);
  const get = (i) => {
    const v = values[i];
    if (!v?.ok || v.data.length < 66) throw new Error("Missing Starfish contract result");
    return v.data;
  };
  const number = (i) => asNumber(BigInt(get(i)));
  const height = number(0);
  const caps = capsFrom(get(5));
  const pools = assets.map((symbol, i) => {
    const pos = 11 + i * 3;
    const inChain = BigInt(get(pos)),
      pending = BigInt(get(pos + 1)),
      pair = get(pos + 2);
    return {
      symbol,
      inChain,
      pending,
      pool: BigInt(pair.slice(0, 66)),
      shares: BigInt("0x" + pair.slice(66)),
      cap: caps[i],
    };
  });
  if (number(8) !== 2) throw new Error("Unexpected Starfish verifier count");
  const legs = [9, 10].map((pos, i) => {
    const address = "0x" + get(pos).slice(-40);
    return { address, name: verifierNames[address] ?? "Verifier " + i, enabled: !(number(7) & (1 << i)) };
  });
  return {
    height,
    tip,
    last: number(1),
    queued: number(2),
    queueDone: number(3),
    outstanding: number(2) - number(3),
    frozen: !!number(4),
    window: number(6),
    legs,
    pools,
  };
}

// Money is serialized as decimal strings in JSONB, including intermediate sums.
export const jsonSafe = (value) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v)));

// Each height keeps its prefix totals. A reorg can resume from a surviving row,
// without subtracting rounded averages or replaying the whole deployment.
export function accumulate(prev, row) {
  const sum = (key) => (prev?.[key] ?? 0) + row[key];
  const add = (key) => row.vol[key].map((x, i) => BigInt(prev?.volume[key][i] ?? 0) + BigInt(x));
  const gaps = prev ? [...prev.gaps, row.time - prev.time].slice(-5) : [];
  const sorted = [...gaps].sort((a, b) => a - b);
  const n = gaps.length;
  const gas = (prev?.gas ?? 0) + (row.gas ?? 0);
  const gasBlocks = (prev?.gasBlocks ?? 0) + (row.gas ? 1 : 0);
  const gasSpends = (prev?.gasSpends ?? 0) + (row.gas ? row.spends : 0);
  return {
    blocks: row.height,
    time: row.time,
    done: row.done,
    spends: sum("spends"),
    notes: sum("notes"),
    deposits: sum("deposits"),
    exits: sum("exits"),
    forced: sum("forced"),
    skipped: (prev?.skipped ?? 0) + (row.skipped ?? 0),
    proofs: (prev?.proofs ?? 0) + (row.verification?.verifiers?.filter((v) => v.accepted).length ?? 0),
    proofBlocks: (prev?.proofBlocks ?? 0) + (row.verification?.verifiers ? 1 : 0),
    fees: sum("fees"),
    volume: { in: add("in"), out: add("out"), fee: add("fee") },
    gas,
    gasBlocks,
    gasSpends,
    gasAvg: gasBlocks ? gas / gasBlocks : null,
    gasPerSpend: gasSpends ? gas / gasSpends : null,
    spendsAvg: sum("spends") / row.height,
    gaps,
    gapWindow: n,
    gapMedian: n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null,
  };
}

async function header(request, number) {
  const b = await request("eth_getBlockByNumber", [tagOf(number), false]);
  if (!b?.hash || BigInt(b.number) !== BigInt(number)) throw new Error("Invalid Starfish Ethereum header");
  return b;
}

// A node may not implement the safe/finalized tags. Never infer either from age.
async function finality(request, tag, tip) {
  try {
    const b = await request("eth_getBlockByNumber", [tag, false]);
    const n = asNumber(BigInt(b.number));
    return b.hash && n <= tip ? n : null;
  } catch {
    return null;
  }
}

async function historicalSnapshot(request, address, block, time, detail) {
  const state = await readSnapshot(request, address, block).catch(() => null);
  if (!state && !detail) return null;
  // Non-archive providers can still reconstruct balances from the public
  // words of the last landing in this Ethereum block.
  const snapshot = state ?? {
    height: detail.height,
    tip: block,
    last: time,
    source: "published",
    pools: detail.pools.map(({ pool, shares }, i) => ({
      symbol: assets[i],
      pool,
      shares,
      inChain: pool,
      cap: null,
      pending: null,
    })),
  };
  snapshot.usd = await readUsd(request, block, time);
  return snapshot;
}

async function receiptInfo(log, receipt) {
  const l = decodeLanded(log);
  if (
    !receipt ||
    receipt.blockHash !== log.blockHash ||
    receipt.transactionHash !== l.tx ||
    BigInt(receipt.blockNumber) !== BigInt(l.block)
  )
    throw new Error("Starfish receipt mismatch");
  const publication = receipt.logs.find(
    (r) =>
      r.address.toLowerCase() === log.address.toLowerCase() &&
      r.topics[0] === TOPIC.Published &&
      BigInt(r.topics[1]) === BigInt(l.height),
  );
  if (
    !publication ||
    publication.transactionHash !== l.tx ||
    publication.blockHash !== log.blockHash ||
    BigInt(publication.blockNumber) !== BigInt(l.block) ||
    publication.removed
  )
    throw new Error("Missing Starfish publication");
  const published = decodePublished(publication);
  if (!(await checkLanding(l, published, digest))) throw new Error("Published values mismatch");
  return {
    l,
    receipt,
    published,
    publication,
    gas: receipt.gasUsed ? asNumber(BigInt(receipt.gasUsed)) : null,
  };
}

// The store is read before RPC calls. Its commit compares the original cursor
// under a transaction lock, so no database connection waits on Ethereum.
export async function scanBatch(request, deployment, store, { replay = false } = {}) {
  const { address, start } = deployment;
  const cursor = await store.cursor();
  // 0017 captured landing summaries only. Replace this deployment atomically
  // with the first v2 batch, then resume normal incremental backfill.
  const resume = !replay && cursor?.snapshot?.schemaVersion === 2 ? cursor : null;
  const tip = asNumber(BigInt(await request("eth_blockNumber", [])));
  if (tip < (resume?.scannedThrough ?? start)) throw new Error("Starfish node behind checkpoint");
  const head = await header(request, tip);
  if (resume?.scannedThrough === tip && resume.blockHash === head.hash) return false;
  let from = resume ? resume.scannedThrough + 1 : start;
  let height = resume?.height ?? 0;
  let last = height ? await store.block(height) : null;
  if (height && !last) throw new Error("Missing Starfish checkpoint row");
  if (resume && (await header(request, resume.scannedThrough)).hash !== resume.blockHash) {
    // A fork may replace auxiliary events without orphaning a landing.
    // Find the last canonical landing, then refine the boundary using any
    // more recent snapshots so an idle deployment retains its hourly history.
    while (last && (await header(request, last.ethBlock)).hash !== last.blockHash) {
      last = --height ? await store.block(height) : null;
      if (height && !last) throw new Error("Missing Starfish ancestor");
    }
    from = last ? last.ethBlock + 1 : start;
    let before = resume.scannedThrough;
    while (before > from) {
      const anchor = await store.snapshotBefore(before, from);
      if (!anchor) break;
      if ((await header(request, anchor.ethBlock)).hash === anchor.blockHash) {
        from = anchor.ethBlock + 1;
        break;
      }
      before = anchor.ethBlock;
    }
  }
  const keep = height;
  const through = Math.min(tip, from + 1999);
  const boundary = through === tip ? head : await header(request, through);
  const headTime = asNumber(BigInt(head.timestamp));
  const [state, safe, finalized, usd, raw] = await Promise.all([
    readSnapshot(request, address, tip),
    finality(request, "safe", tip),
    finality(request, "finalized", tip),
    deployment.satellites ? readUsd(request, tip, headTime) : null,
    request("eth_getLogs", [
      {
        address: [address, ...Object.values(deployment.satellites ?? {})],
        topics: [eventTopics],
        fromBlock: tagOf(from),
        toBlock: tagOf(through),
      },
    ]),
  ]);
  const snapshot = { ...state, schemaVersion: 2, safe, finalized, usd, blockTime: headTime };
  const all = raw.sort(
    (a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex),
  );
  const logs = all.filter((log) => log.topics[0] === TOPIC.Landed);
  const counts = new Map();
  for (const l of logs) counts.set(l.transactionHash, (counts.get(l.transactionHash) ?? 0) + 1);
  const blocks = [],
    events = [],
    snapshots = [];
  // Input is optional (e.g. a relayed claim or a node without transaction
  // lookup). Cache the in-flight request even on failure, never the raw data
  // in the database. This also shares a lookup across a multi-landing tx.
  const inputs = new Map();
  const withInputs = (method, params) => {
    if (method !== "eth_getTransactionByHash") return request(method, params);
    const [tx] = params;
    if (!inputs.has(tx))
      inputs.set(
        tx,
        request(method, params).catch(() => null),
      );
    return inputs.get(tx);
  };
  const headers = new Map([
    [tip, Promise.resolve(head)],
    [through, Promise.resolve(boundary)],
  ]);
  for (let i = 0; i < all.length; i += 8) {
    const records = await Promise.all(
      all.slice(i, i + 8).map(async (log) => {
        const n = asNumber(BigInt(log.blockNumber));
        if (log.removed || n < from || n > through) throw new Error("Unexpected Starfish log");
        if (!headers.has(n)) headers.set(n, header(request, n));
        const b = await headers.get(n);
        if (b.hash !== log.blockHash) throw new Error("Noncanonical Starfish log");
        return publicEvent(withInputs, deployment, log, asNumber(BigInt(b.timestamp)));
      }),
    );
    events.push(...records);
  }
  let cumulative = last?.cumulative,
    previous = last?.landing ?? null;
  const receipts = new Map();
  // Four receipt/input pairs fit the eight-request RPC batch. Verify rows
  // sequentially because continuity and accounting use the previous landing.
  for (let i = 0; i < logs.length; i += 4) {
    const decoded = await Promise.all(
      logs.slice(i, i + 4).map(async (log) => {
        const tx = log.transactionHash;
        if (!receipts.has(tx)) receipts.set(tx, request("eth_getTransactionReceipt", [tx]));
        const [receipt] = await Promise.all([receipts.get(tx), withInputs("eth_getTransactionByHash", [tx])]);
        return receiptInfo(log, receipt);
      }),
    );
    for (const { l, receipt, published, publication, gas } of decoded) {
      if (l.height !== ++height) throw new Error("Noncontiguous Starfish history");
      const b = await headers.get(l.block);
      const time = asNumber(BigInt(b.timestamp));
      const detail = blockRow(l, published, cumulative?.done ?? 0, time, counts.get(l.tx) === 1 ? gas : null);
      detail.feeWei =
        detail.gas != null && receipt.effectiveGasPrice != null
          ? String(BigInt(detail.gas) * BigInt(receipt.effectiveGasPrice))
          : null;
      detail.verification = await verifyLanding({
        request: withInputs,
        address,
        landing: l,
        receipt,
        previous,
        detail,
        published,
        snapshot,
      });
      cumulative = accumulate(cumulative, detail);
      previous = { ...l, time, detail };
      blocks.push(
        jsonSafe({
          deployment: address,
          height,
          ethBlock: l.block,
          blockHash: b.hash,
          txHash: l.tx,
          landing: previous,
          cumulative,
        }),
      );
      events.push(eventRecord(address, publication, time, "Published", publicationFields(published)));
      if (logs[l.height - keep]?.transactionHash !== l.tx) {
        receipts.delete(l.tx);
        inputs.delete(l.tx);
      }
    }
  }
  // Sample each landing and changes to pool configuration. Keep one live
  // head per hour while idle, including the latest head for current charts.
  const samples = new Map();
  for (const e of events) {
    if (
      ["CapsSet", "Retired", "ExodusBegun", "Exited", "TacSwitched", "VerifierDropped"].includes(e.eventName)
    )
      samples.set(e.ethBlock, { ethBlock: e.ethBlock, blockHash: e.blockHash, blockTime: e.blockTime });
  }
  for (const { ethBlock, blockHash, landing } of blocks)
    samples.set(ethBlock, { ethBlock, blockHash, blockTime: landing.time, detail: landing.detail });
  const historical = [...samples.values()].filter((s) => s.ethBlock !== tip);
  for (let i = 0; i < historical.length; i += 4) {
    const batch = await Promise.all(
      historical.slice(i, i + 4).map(async ({ ethBlock, blockHash, blockTime, detail }) => {
        const historicalState = await historicalSnapshot(request, address, ethBlock, blockTime, detail);
        if (!historicalState) return null;
        return { deployment: address, ethBlock, blockHash, blockTime, snapshot: historicalState };
      }),
    );
    snapshots.push(...batch.filter(Boolean));
  }
  // Never write a snapshot beyond the committed range during initial backfill.
  if (through === tip)
    snapshots.push({
      deployment: address,
      ethBlock: tip,
      blockHash: head.hash,
      blockTime: headTime,
      snapshot: { ...snapshot, sample: samples.has(tip) ? "event" : "head" },
    });
  if (
    height > snapshot.height ||
    (through === tip && height !== snapshot.height) ||
    (await header(request, through)).hash !== boundary.hash ||
    (through !== tip && (await header(request, tip)).hash !== head.hash)
  )
    throw new Error("Inconsistent Starfish range");
  await store.commit(
    cursor,
    keep,
    blocks,
    jsonSafe({
      deployment: address,
      scannedThrough: through,
      blockHash: boundary.hash,
      height,
      snapshot,
    }),
    { from, events, snapshots: jsonSafe(snapshots) },
  );
  return through < tip;
}
