// Adapted from z0r0z/tacit a956fa4ee dapp/starfish/tracker-core.js. See LICENSE.tacit.
// STARFISH tracker, pure parts: decode the chain's events into the block strip and totals, and the status words the page shows.
// No DOM, no network: dapp/starfish/tracker.js reads and draws, tests/starfish-tracker.test.mjs runs this under node.
// Names and layouts follow contracts/starfish/src/TacitBlocksV2.sol (events Landed and Published, the 18 public words, the
// deposit record of 128 bytes and the exit record of 96).

export const UNIT = 10n ** 10n;                 // one value unit, in base units (TacitBlocksV2.UNIT)
export const ASSETS = ['ETH', 'TAC', 'DAI', 'wstETH'];   // asset ids 1..4 (ETH_ASSET .. WSTETH_ASSET)
export const VIRTUAL = [10n ** 5n, 10n ** 8n, 10n ** 8n, 10n ** 5n];   // TacitBlocksV2._virtual, in units
const DEPOSIT_LEN = 128, EXIT_LEN = 96, LEAF_LEN = 32;
const U64_MAX = (1n << 64n) - 1n;

// event topics and selectors (keccak256 of the signatures in TacitBlocksV2.sol; the test recomputes them from the source)
export const TOPIC = {
  Landed: '0x6b81a6ace4698ebd504b19c51c29db008487debb3ffbbd02be075388d6289742',
  Published: '0x48e8ae899223da1e5ce9475cb52ee864ebe68cc2f92e86ed0c97fe7af17be6e4',
  Skipped: '0x45b5167e85d98e24c674fe17a32d517f5e4bc2199748fa529e050a4e739792a9',
  ExodusBegun: '0xa55aa185aa91a70206a729e4ba97d5b1f99b89278fc48efe28105510050413bd',
};
export const SIG = {
  height: '0x0ef26743', lastLanded: '0x2fb9bbfd', queued: '0x16049ddf', queueDone: '0x67e41467', disabled: '0xee070805', frozen: '0x054f7d9c',
  successor: '0x6ff968c3', caps: '0x18e22d98', pools: '0xb5217bb4', inChain: '0x72245946', WINDOW: '0xa53e5412', VERIFIER_COUNT: '0x38076f61',
  verifierAt: '0x09a743c3', pendingIn: '0x8e9f8087', balanceOf: '0x70a08231', tacToken: '0x60a0d00d', dropping: '0xdf938324', dropAt: '0x60218c1f', FORCE_DELAY: '0xfbdc9a29',
};

// ---- hex and ABI helpers
const strip = (h) => String(h).replace(/^0x/, '');
export const word = (n) => BigInt(n).toString(16).padStart(64, '0');
export const callData = (sig, ...args) => sig + args.map((a) => (typeof a === 'string' ? strip(a).padStart(64, '0') : word(a))).join('');
const num = (hex) => BigInt('0x' + (strip(hex) || '0'));
const wordAt = (hex, i) => strip(hex).slice(i * 64, i * 64 + 64);
export const asNumber = (n) => { if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('number too large'); return Number(n); };
// a log's blockNumber is a hex string from a node (a number in a test): always a number here, so it can be asked for again (`eth_getBlockByNumber`) and used as a key
const blockNum = (b) => asNumber(BigInt(b));

function readBytes(hex, at) {          // `at` in bytes, from the start of `hex`: length word then the bytes
  const s = strip(hex), len = asNumber(BigInt('0x' + s.slice(at * 2, at * 2 + 64)));
  if (at * 2 + 64 + len * 2 > s.length) throw new Error('abi: bytes out of range');
  return s.slice(at * 2 + 64, at * 2 + 64 + len * 2);
}
function readWords(hex, at) {          // bytes32[] / address[] at `at`
  const s = strip(hex), n = asNumber(BigInt('0x' + s.slice(at * 2, at * 2 + 64))), out = [];
  if (at * 2 + 64 + n * 64 > s.length) throw new Error('abi: array out of range');
  for (let i = 0; i < n; i++) out.push(s.slice(at * 2 + 64 + i * 64, at * 2 + 128 + i * 64));
  return out;
}

// Published(uint256 indexed height, bytes publicValues, Lists lists): data = head(2 offsets) then both dynamic values.
export function decodePublished(log) {
  const d = strip(log.data), height = asNumber(num(log.topics[1]));
  const pvAt = asNumber(num(wordAt(d, 0))), listsAt = asNumber(num(wordAt(d, 1)));
  const publicValues = readBytes(d, pvAt);
  const off = (i) => listsAt + asNumber(num(wordAt(d.slice(listsAt * 2), i)));
  const lists = {
    leaves: readBytes(d, off(0)), memos: readBytes(d, off(1)), nullifiers: readWords(d, off(2)), anchors: readWords(d, off(3)),
    deposits: readBytes(d, off(4)), exits: readBytes(d, off(5)), refunds: readWords(d, off(6)),
    migrations: readBytes(d, off(7)), migrationTotals: readBytes(d, off(8)),
  };
  return { height, publicValues, lists, counts: countsOf(lists), volume: volumeOf(lists), outs: exitsOf(lists), tx: log.transactionHash, block: blockNum(log.blockNumber) };
}

// What a block's lists count, so the lists themselves (memos, openings) can be dropped once read.
export const countsOf = (lists) => ({ spends: spendsOf(lists), notes: lists.leaves.length / 2 / LEAF_LEN, deposits: lists.deposits.length / 2 / DEPOSIT_LEN, exits: lists.exits.length / 2 / EXIT_LEN });
export const compact = (p) => ({ height: p.height, publicValues: p.publicValues, counts: p.counts || countsOf(p.lists), volume: p.volume || volumeOf(p.lists), outs: p.outs || (p.lists ? exitsOf(p.lists) : null), tx: p.tx, block: p.block });

// A block's exit records, each with its recipient: [{ asset (0..3), amount (value units), to (lowercase address) }]. The leader that lands a block takes its
// fee as an exit record paid to its own landing address (Landed.by), so blockRow tells those apart from the exits users make.
export function exitsOf(lists) {
  const s = strip(lists.exits || ''), out = [];
  for (let i = 0; (i + 1) * EXIT_LEN * 2 <= s.length; i++) {
    const at = i * EXIT_LEN * 2, asset = BigInt('0x' + s.slice(at, at + 64)) - 1n;
    if (asset >= 0n && asset < BigInt(ASSETS.length)) out.push({ asset: Number(asset), amount: BigInt('0x' + s.slice(at + 64, at + 128)), to: '0x' + s.slice(at + 128 + 24, at + 192).toLowerCase() });
  }
  return out;
}

// What a block's deposit records (asset, shares, body, amount: 32 bytes each) and exit records (asset, amount, address) carry, per asset, in value units
// (bigint, ETH TAC DAI wstETH in ASSETS order). A record that names an asset outside 1..4 is left out, as the chain would not hold it.
export function volumeOf(lists) {
  const v = { in: ASSETS.map(() => 0n), out: ASSETS.map(() => 0n) };
  const add = (hex, len, amountAt, into) => {
    const s = strip(hex || '');
    for (let i = 0; (i + 1) * len * 2 <= s.length; i++) {
      const at = i * len * 2, asset = BigInt('0x' + s.slice(at, at + 64)) - 1n;
      if (asset >= 0n && asset < BigInt(ASSETS.length)) into[Number(asset)] += BigInt('0x' + s.slice(at + amountAt * 2, at + amountAt * 2 + 64));
    }
  };
  add(lists.deposits, DEPOSIT_LEN, 96, v.in); add(lists.exits, EXIT_LEN, 32, v.out);
  return v;
}

// Landed(uint256 indexed height, bytes32 state, bytes32 noteRoot, address indexed by, bytes32 words)
export function decodeLanded(log) {
  const d = strip(log.data);
  return { height: asNumber(num(log.topics[1])), state: '0x' + wordAt(d, 0), noteRoot: '0x' + wordAt(d, 1), by: '0x' + wordAt(log.topics[2], 0).slice(24), words: '0x' + wordAt(d, 2), tx: log.transactionHash, block: blockNum(log.blockNumber) };
}

// The block program's 18 public words (publicValues): done (10), time and skip (12), pools (13, 14).
export function publicWords(publicValues) {
  const s = strip(publicValues);
  if (s.length !== 18 * 64) throw new Error('public values are not 18 words');
  const w = Array.from({ length: 18 }, (_, i) => BigInt('0x' + s.slice(i * 64, i * 64 + 64)));
  return { done: asNumber(w[10]), time: Number(w[12] & U64_MAX), skip: Number(w[12] >> 224n), words: w };
}

// What the page counts as a spend: one nullifier a block publishes is one note a spend consumed. The chain does not publish a spend count
// of its own (a spend's size varies), so this is the unit; change it here if the block program fixes one.
export const spendsOf = (lists) => lists.nullifiers.length;

// One block's row. `prevDone` is the previous block's `done` (queue entries read so far): skipped entries did not get processed.
export function blockRow(landed, published, prevDone, timestamp, gas = null) {
  const w = publicWords(published.publicValues), c = published.counts || countsOf(published.lists);
  if (!Number.isInteger(c.deposits) || !Number.isInteger(c.exits) || !Number.isInteger(c.notes)) throw new Error('lists are not whole records');
  const v = published.volume || volumeOf(published.lists), outs = published.outs || (published.lists ? exitsOf(published.lists) : null);
  // exit records paid to the block's own lander are its fee, not a user's exit; a record of an asset outside 1..4 stays a user exit, as before
  let exits = c.exits, fees = 0, vol = { in: v.in, out: v.out, fee: ASSETS.map(() => 0n) };
  if (Array.isArray(outs) && landed.by) {
    const by = String(landed.by).toLowerCase(), out = ASSETS.map(() => 0n), fee = ASSETS.map(() => 0n);
    for (const o of outs) { if (o.to === by) { fees++; fee[o.asset] += BigInt(o.amount); } else out[o.asset] += BigInt(o.amount); }
    exits = c.exits - fees; vol = { in: v.in, out, fee };
  }
  return {
    height: landed.height, tx: landed.tx, ethBlock: landed.block, time: timestamp, by: landed.by,
    spends: c.spends, notes: c.notes, deposits: c.deposits, exits, fees, forced: Math.max(0, w.done - prevDone - w.skip), skipped: w.skip,
    done: w.done, pools: poolsFromWords(w.words), checked: true, gas, vol,
  };
}

// The chain commits sha256(publicValues) in Landed.words: a Published log whose values do not hash to it is not that block.
export async function checkLanding(landed, published, sha256hex) {
  return landed.height === published.height && '0x' + (await sha256hex(published.publicValues)) === landed.words;
}

// A log's own block time, when the node carries `blockTimestamp` on logs (our node does), so the block's header need not be asked for; null when absent.
export const logTime = (log) => (log && log.blockTimestamp != null ? asNumber(BigInt(log.blockTimestamp)) : null);

// A block read from its landing receipt. The chain emits Landed and Published in the landing transaction, so the one receipt carries the lists, the gas the
// landing used and (on our node) the time; a Published log read and a block header read beside it would bring the same bytes again. → { published, gas, time }
// for the block at `height` of `chain`, or null when the receipt holds no Published log of it (the caller reads the Published log then).
export function fromReceipt(receipt, chain, height) {
  if (!receipt || !Array.isArray(receipt.logs)) return null;
  const at = String(chain).toLowerCase(), want = '0x' + word(height);
  const log = receipt.logs.find((l) => String(l.address).toLowerCase() === at && String(l.topics?.[0]).toLowerCase() === TOPIC.Published && String(l.topics?.[1]).toLowerCase() === want);
  if (!log) return null;
  return { published: compact(decodePublished(log)), gas: receipt.gasUsed ? asNumber(BigInt(receipt.gasUsed)) : null, time: logTime(log) };
}

// Multicall3 (the same address on every chain): the chain's whole state at the pinned block is one eth_call, not one call per value.
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
// aggregate3((address target, bool allowFailure, bytes callData)[]), every call allowed to fail, so the caller decides what a failed one means.
export function encodeAggregate3(calls) {
  const bodies = calls.map(({ to, data }) => { const d = strip(data); return strip(to).toLowerCase().padStart(64, '0') + word(1) + word(0x60) + word(d.length / 2) + d.padEnd(Math.ceil(d.length / 64) * 64, '0'); });
  let off = calls.length * 32;
  const heads = bodies.map((b) => { const o = word(off); off += b.length / 2; return o; });
  return '0x82ad56cb' + word(0x20) + word(calls.length) + heads.join('') + bodies.join('');
}
// (bool success, bytes returnData)[] → [{ ok, data: '0x…' }], one for each of the `n` calls asked
export function decodeAggregate3(result, n) {
  const s = strip(result), at = (i) => asNumber(num(wordAt(s, i)));
  const arr = at(0) / 32;
  if (at(arr) !== n) throw new Error('multicall: answer count');
  return Array.from({ length: n }, (_, i) => {
    const e = arr + 1 + at(arr + 1 + i) / 32, b = e + at(e + 1) / 32, len = at(b);
    if (s.length < (b + 1) * 64 + len * 2) throw new Error('multicall: answer out of range');
    return { ok: at(e) === 1, data: '0x' + s.slice((b + 1) * 64, (b + 1) * 64 + len * 2) };
  });
}

export function poolsFromWords(w) {      // words 13 and 14: two assets a word, pool and shares u64 each, the first asset in the top half
  const out = [];
  for (let a = 0; a < 4; a++) {
    const v = w[13 + (a >> 1)] >> (a % 2 === 0 ? 128n : 0n);
    out.push({ pool: (v >> 64n) & U64_MAX, shares: v & U64_MAX });
  }
  return out;
}

export function capsFrom(word32) {                      // caps(): ETH, TAC, DAI, wstETH, u64 each from the top
  const v = num(word32);
  return [0, 1, 2, 3].map((a) => (v >> BigInt(64 * (3 - a))) & U64_MAX);
}
