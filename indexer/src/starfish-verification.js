// TacitBlocksV2._admit, _checkOutputs, _listHash and the asset ledger in land.
// Inputs are decoded only in memory. Persist checks and counts, never memos or proofs.
import { createHash } from "node:crypto";
import { decodeAbiParameters, toEventSelector, toFunctionSelector } from "viem";
import {
  TOPIC,
  VIRTUAL,
  decodePublished,
  publicWords,
  word,
  poolsFromWords,
  capsFrom,
} from "./vendor/starfish.js";
import { verifySp1 } from "./starfish-verification-sp1.js";

const bytes = (s) => Buffer.from(s.replace(/^0x/, ""), "hex");
function hash(...parts) {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}
const asHex = (n) => "0x" + word(n);
const value = (s, offset) => BigInt("0x" + s.slice(offset, offset + 64));
const emptyRoot = "0x22b9a0ca0ab64bc716cc0d725d4a01805724e64e08c28ee65c1bd5364be067fd";
const nfRoot = "0xf17b0f821760732c27b2f8e967a3e18c976a57e176de5164378fdaf3e1796f0c";
// Ethereum mainnet alpha and beta use the same empty tree and SP1 program.
// The deployment addresses and immutable verifier order are pinned independently.
const configs = {
  "0x0000000000000c9e1d42cbd694a1dd3715e22d83": [
    26599069,
    "0x000000000001a487b4bf52ac31f5f678f6375644",
    "0x0000000000014948b52365a4bf3456aa6cd4a5a1",
  ],
  "0x000000000000001a8f86d612db457d7c0252a282": [
    26645808,
    "0x0000000000005e0ddc8e5d477bcda62e21b5f1fc",
    "0x000000000000d3a9d3c6ca12d444d32e4e42681b",
  ],
};
const dropped = toEventSelector("VerifierDropped(uint8,address)");
const land = toFunctionSelector(
  "land(bytes,bytes[],(bytes,bytes,bytes32[],bytes32[],bytes,bytes,address[],bytes,bytes))",
);

function genesis(address) {
  const chain = hash("tacit-v2-chain", bytes(word(1)), bytes(address));
  const state = hash(
    "tacit-v2-state",
    bytes(emptyRoot),
    Buffer.alloc(8 + 32 * 32),
    bytes(nfRoot),
    bytes("0000000000000001"),
    Buffer.alloc(32 * 31),
    bytes(emptyRoot),
    chain,
    Buffer.alloc(8 + 32 + 16 * 4),
  );
  return {
    height: 0,
    state: "0x" + state.toString("hex"),
    noteRoot: emptyRoot,
    detail: { done: 0, pools: VIRTUAL.map(() => ({ pool: 0n, shares: 0n })) },
  };
}

export function checkLists(lists, words) {
  const leaves = bytes(lists.leaves);
  const memos = bytes(lists.memos);
  const n = leaves.length / 32;
  if (
    !Number.isInteger(n) ||
    memos.length !== n * 1152 ||
    lists.refunds.length * 256 !== lists.deposits.length
  )
    return false;
  const outputs = Buffer.alloc(n * 64);
  for (let i = 0; i < n; i++) {
    leaves.copy(outputs, 64 * i, i * 32, (i + 1) * 32);
    hash("tacit-v2-memo", memos.subarray(1152 * i, 1152 * (i + 1))).copy(outputs, 64 * i + 32);
  }
  const records = [
    [outputs, 64, 4],
    [bytes(lists.nullifiers.join("")), 32, 5],
    [bytes(lists.anchors.join("")), 32, 6],
    [bytes(lists.deposits), 128, 7],
    [bytes(lists.exits), 96, 8],
    [bytes(lists.migrations), 52, 15],
    [bytes(lists.migrationTotals), 96, 16],
  ];
  return records.every(([data, width, index], i) => {
    if (data.length % width) return false;
    const prefix = Buffer.alloc(9);
    prefix[0] = i + 1;
    prefix.writeBigUInt64BE(BigInt(data.length / width), 1);
    return hash("tacit-v2-list", prefix, data).toString("hex") === word(words[index]);
  });
}

// Deposits add only the rounded-up cost of their shares at the pre-block rate.
// Refunds, user exits, leader tips and outgoing migrations must not be double-counted.
export function checkPools(before, lists, words) {
  const held = before.map((p) => BigInt(p.pool));
  const caps = capsFrom(word(words[17]));
  if (lists.deposits.length % 256 || lists.exits.length % 192 || lists.migrationTotals.length % 192)
    return false;
  for (let i = 0; i < lists.deposits.length; i += 256) {
    const a = Number(value(lists.deposits, i)) - 1;
    if (!before[a]) return false;
    const shares = value(lists.deposits, i + 64),
      paid = value(lists.deposits, i + 192);
    const v = VIRTUAL[a],
      divisor = BigInt(before[a].shares) + v;
    const cost = (shares * (BigInt(before[a].pool) + v) + divisor - 1n) / divisor;
    held[a] += cost;
    if (cost > paid || held[a] > caps[a]) return false;
  }
  for (const [data, offset] of [
    [lists.exits, 0],
    [lists.migrationTotals, 64],
  ]) {
    for (let i = 0; i < data.length; i += 192) {
      const a = Number(value(data, i + offset)) - 1;
      if (!before[a]) return false;
      held[a] -= value(data, i + offset + 64);
      if (held[a] < 0n) return false;
    }
  }
  return poolsFromWords(words).every((p, i) => p.pool === held[i]);
}

// Cache the unique historical drop per RPC snapshot, so replaying an entire
// batch doesn't rescan every prior Ethereum block for each landing.
const drops = new WeakMap();
async function findDrop(request, address, snapshot, index) {
  const tag = (n) => "0x" + n.toString(16);
  for (let from = configs[address][0]; from <= snapshot.tip; from += 50000) {
    const logs = await request("eth_getLogs", [
      {
        address,
        topics: [dropped, asHex(index)],
        fromBlock: tag(from),
        toBlock: tag(Math.min(from + 49999, snapshot.tip)),
      },
    ]);
    if (logs.length !== 0) {
      const [log] = logs;
      if (
        logs.length !== 1 ||
        log.removed ||
        log.address.toLowerCase() !== address ||
        log.data.toLowerCase().slice(-40) !== snapshot.legs[index].address.slice(2)
      )
        return null;
      return log;
    }
  }
  return null;
}

async function activeLegs(request, address, landing, receipt, snapshot) {
  const config = configs[address];
  if (
    !config ||
    snapshot?.legs?.length !== 2 ||
    snapshot.tip < landing.block ||
    snapshot.legs.some((leg, i) => leg.address !== config[i + 1])
  )
    return null;
  // Dropping is irreversible. For historical blocks use event order, not the current mask.
  const active = [];
  for (const [index, leg] of snapshot.legs.entries()) {
    if (!leg.enabled) {
      const landed = receipt.logs.find(
        (l) =>
          l.address.toLowerCase() === address &&
          l.topics[0] === TOPIC.Landed &&
          BigInt(l.topics[1]) === BigInt(landing.height),
      );
      if (!landed) return null;
      if (!drops.has(snapshot)) drops.set(snapshot, new Map());
      const cache = drops.get(snapshot);
      if (!cache.has(index)) cache.set(index, findDrop(request, address, snapshot, index));
      const event = await cache.get(index);
      if (!event) return null;
      const at = Number(BigInt(event.blockNumber));
      if (at < landing.block || (at === landing.block && BigInt(event.logIndex) < BigInt(landed.logIndex)))
        continue;
    }
    // A successful land() requires true from each enabled verifier.
    active.push({ address: leg.address, accepted: true });
  }
  return active.length ? active : null;
}

async function independentSp1(request, address, landing, receipt, published) {
  const tx = await request("eth_getTransactionByHash", [landing.tx]);
  if (
    tx?.hash !== landing.tx ||
    tx.blockHash !== receipt.blockHash ||
    tx.to?.toLowerCase() !== address ||
    tx.input?.slice(0, 10) !== land
  )
    return null;
  const [values, proofs] = decodeAbiParameters(
    [{ type: "bytes" }, { type: "bytes[]" }],
    "0x" + tx.input.slice(10),
  );
  if (values !== "0x" + published.publicValues || proofs.length !== 2) return false;
  return verifySp1(values, proofs[1]);
}

export async function verifyLanding({
  request,
  address,
  landing,
  receipt,
  previous,
  detail,
  snapshot,
  published,
}) {
  const errors = [];
  const result = {
    publishedHash: true,
    lists: null,
    continuity: null,
    accounting: null,
    verifiers: null,
    independent: null,
    errors,
  };
  if (!published?.lists) {
    const log = receipt.logs.find(
      (l) =>
        l.address.toLowerCase() === address &&
        l.topics[0] === TOPIC.Published &&
        BigInt(l.topics[1]) === BigInt(landing.height),
    );
    published = decodePublished(log);
  }
  const { words } = publicWords(published.publicValues);
  result.publishedHash = hash(bytes(published.publicValues)).toString("hex") === landing.words.slice(2);
  result.lists = checkLists(published.lists, words);
  const parent = landing.height === 1 ? genesis(address) : previous;
  if (parent) {
    result.continuity =
      parent.height + 1 === landing.height &&
      parent.state === asHex(words[0]) &&
      parent.noteRoot === asHex(words[2]) &&
      landing.state === asHex(words[1]) &&
      landing.noteRoot === asHex(words[3]) &&
      detail.done >= parent.detail.done + detail.skipped;
    result.accounting = checkPools(parent.detail.pools, published.lists, words);
  }
  result.verifiers = await activeLegs(request, address, landing, receipt, snapshot).catch(() => null);
  if (result.verifiers?.some((v) => v.address === configs[address][2])) {
    result.independent = await independentSp1(request, address, landing, receipt, published).catch(
      () => null,
    );
  }
  for (const key of ["publishedHash", "lists", "continuity", "accounting", "independent"])
    if (result[key] === false) errors.push(key);
  return result;
}
