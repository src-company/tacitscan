// Pool operations: what the transaction asks (from its payload) and what the pool did (from its record). Values are mainnet's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve('astro/package.json'))('esbuild');
const out = path.join(mkdtempSync(path.join(tmpdir(), 'amm-')), 'amm.mjs');
writeFileSync(out, esbuild.buildSync({ entryPoints: [new URL('../src/lib/amm.ts', import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node' }).outputFiles[0].text);
const { parseAmm, ammView, chainOf } = await import(out);

const TETH = '3cba71e1114af183cdeacc6b8457a474d17529fd28704480ca799d0d03126f34';
const TAC = 'f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b';
const POOL = 'aa3eab26215844c32ba27ed51413c48f881b4c605a233a5ccd169517bf33eb79';
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const h = (x) => Buffer.from(x, 'hex');
const expiry = Buffer.alloc(4); expiry.writeUInt32LE(978518);
const swapPayload = Buffer.concat([Buffer.from([0x32]), h(POOL), Buffer.from([0]), u64(1), u64(2), u64(2000), u64(2000), u64(2000), u64(228618), u64(226331), u64(0), Buffer.from([0]), expiry]);
const removePayload = Buffer.concat([Buffer.from([0x2e]), h(TETH), h(TAC), u64(536128), u64(49999), u64(5796804)]);
const addPayload = Buffer.concat([Buffer.from([0x2d, 0]), h(TETH), h(TAC), u64(200000), u64(353030791), u64(8358216)]);
const pool = { poolId: POOL, assetA: TETH, assetB: TAC, feeBps: 30 };
const confirmed = { status: 'confirmed', blockHeight: 978462 };

test('a swap payload gives its public terms', () => {
  const x = parseAmm('T_SWAP_VAR', swapPayload);
  assert.deepEqual([x.poolId, x.direction, x.amountIn, x.quotedOut, x.minOut, x.expiryHeight], [POOL, 0, 2000n, 228618n, 226331n, 978518]);
  assert.equal(parseAmm('T_SWAP_VAR', swapPayload.subarray(0, 60)), null);
  assert.equal(parseAmm('CXFER', swapPayload), null);
});

test('a pending swap shows the quote as expected, never as paid', () => {
  const v = ammView(parseAmm('T_SWAP_VAR', swapPayload), { status: 'mempool', blockHeight: null }, null, pool);
  assert.equal(v.status.label, 'Waiting for a Bitcoin block');
  assert.deepEqual([v.got[0].assetId, v.got[0].amount, v.got[0].approx], [TAC, 228618n, true]);
});

test('a filled swap shows the pool record amount; a returned one shows the refund and why', () => {
  const filled = ammView(parseAmm('T_SWAP_VAR', swapPayload), confirmed, { accepted: true, outcome: 'execute', delta_out_actual: '228000' }, pool);
  assert.deepEqual([filled.status.label, filled.got[0].amount, filled.got[0].approx], ['Filled', 228000n, false]);
  const back = ammView(parseAmm('T_SWAP_VAR', swapPayload), confirmed, { accepted: true, outcome: 'passthrough', refund_amount: '2000', pass_reason: 'slippage: delta_out_actual < max(1, min_out)' }, pool);
  assert.deepEqual([back.status.label, back.got[0].assetId, back.got[0].amount], ['Returned', TETH, 2000n]);
  assert.match(back.status.detail, /price moved/);
});

test('no record is never read as filled', () => {
  const i = parseAmm('T_SWAP_VAR', swapPayload);
  assert.equal(ammView(i, confirmed, null, pool).status.tone, 'unknown');
  assert.equal(ammView(i, confirmed, { accepted: false, scanned_height: 978461 }, pool).status.tone, 'waiting');
  assert.equal(ammView(i, confirmed, { accepted: false, scanned_height: 978470 }, pool).status.tone, 'unknown');
});

test('a remove shows what the record paid; a returned add and a handed-back share say so', () => {
  const r = ammView(parseAmm('T_LP_REMOVE', removePayload), confirmed, { accepted: true, pool_id: POOL, outputs: [{ asset_id: TETH, amount: '49999' }, { asset_id: TAC, amount: '5796800' }] }, pool);
  assert.deepEqual([r.status.label, r.got[0].amount, r.got[1].amount, r.shares], ['Removed', 49999n, 5796800n, 536128n]);
  const handed = ammView(parseAmm('T_LP_REMOVE', removePayload), confirmed, { accepted: true, pool_id: POOL, outputs: [{ asset_id: 'ab'.repeat(32), amount: '1' }] }, pool);
  assert.equal(handed.status.label, 'Returned');
  const back = ammView(parseAmm('T_LP_ADD', addPayload), confirmed, { accepted: false, refund: { outputs: [] }, scanned_height: 978470 }, null);
  assert.deepEqual([back.status.label, back.got.length], ['Returned', 2]);
});

const specOut = path.join(path.dirname(out), 'spec.mjs');
writeFileSync(specOut, esbuild.buildSync({ entryPoints: [new URL('../src/lib/spec.ts', import.meta.url).pathname], bundle: true, format: 'esm', write: false }).outputFiles[0].text);
const { specRef } = await import(specOut);

test('each operation cites its own part of §3, never the Ethereum pool section', () => {
  for (const op of ['T_SWAP_VAR', 'T_LP_ADD', 'T_LP_REMOVE', 'T_SWAP_ROUTE', 'T_SWAP_BATCH', 'T_PROTOCOL_FEE_CLAIM', 'T_FARM_INIT'])
    assert.match(specRef(op).url, /#35-trading-amm-and-farms$/, op);
  assert.match(specRef('CXFER').url, /#34-core-ops$/);
  assert.match(specRef('T_CBTC_LOCK').url, /#36-cbtc-locks$/);
  assert.match(specRef('T_CROSSOUT_MINT').url, /#37-bridge-and-cross-chain-ops$/);
  assert.match(specRef('T_DEPOSIT').url, /#38-legacy-ops$/);
  assert.match(specRef('T_BTC_SPEND').url, /#310-/);
  assert.match(specRef('UNKNOWN').url, /#3-the-bitcoin-metaprotocol$/);
  for (const op of ['T_SWAP_VAR', 'UNKNOWN']) assert.doesNotMatch(specRef(op).label, /§5/);
});

test('a row the indexer still holds as unconfirmed takes the node\'s block; nothing else is turned', () => {
  const mined = { confirmed: true, blockHeight: 978483, blockTime: new Date(1796221668000) };
  const row = { status: 'mempool', blockHeight: null, blockTime: null };
  assert.deepEqual(chainOf(row, mined), { status: 'confirmed', blockHeight: 978483, blockTime: mined.blockTime });
  assert.equal(chainOf(row, { confirmed: false, blockHeight: null, blockTime: null }), row);
  assert.equal(chainOf(row, null), row);
  const gone = { status: 'orphaned', blockHeight: 1, blockTime: null };
  assert.equal(chainOf(gone, mined), gone);
});
