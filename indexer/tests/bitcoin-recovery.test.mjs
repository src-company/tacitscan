// node --import tsx --test --test-concurrency=1 tests/bitcoin-recovery.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.ts';
import { readWalkerTip } from '../src/bitcoin-tips.ts';
import { EsploraClient } from '../src/esplora.ts';
import { poolEsploraOptions } from '../../runtime/pool-esplora.mjs';

test('Render gives the explorer a one-block lag and canonical replay at least three', t => {
  const yaml = readFileSync(new URL('../../render.yaml', import.meta.url), 'utf8');
  const depth = key => yaml.match(new RegExp(`key: ${key}\\s+value: "(\\d+)"`))[1];
  const replay = depth('CONFIRMATION_DEPTH');
  assert.ok(Number(replay) >= 3);
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  process.env.CONFIRMATION_DEPTH = replay;
  process.env.WALKER_CONFIRMATION_DEPTH = depth('WALKER_CONFIRMATION_DEPTH');
  assert.equal(loadConfig().confirmationDepth, 1);
  delete process.env.WALKER_CONFIRMATION_DEPTH;
  assert.equal(loadConfig().confirmationDepth, Number(replay));
});

test('a stale or unavailable RPC cannot hide a later eligible Esplora tip', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('lagging')) return Response.json({ result: 100 });
    if (url.includes('offline')) return new Response('', { status: 503 });
    return new Response('101');
  });
  assert.equal(await readWalkerTip([
    { label: 'lagging', url: 'https://lagging.example', rpc: true },
    { label: 'offline', url: 'https://offline.example', rpc: true },
    { label: 'esplora', url: 'https://esplora.example' },
  ], 101), 101);
});

test('throttled Esplora host yields immediately and stays in cooldown across requests', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return url.includes('first') ? new Response('', { status: 429, headers: { 'Retry-After': '90' } }) : new Response('101');
  });
  const source = new EsploraClient('https://first', 'https://second');
  assert.equal(await source.getTipHeight(), 101);
  assert.equal(await source.getTipHeight(), 101);
  assert.equal(calls.filter(url => url.includes('first')).length, 1);
  const down = new EsploraClient('https://first');
  await assert.rejects(down.getTipHeight(), /429/);
  await assert.rejects(down.getTipHeight(), /cooling/);
});

test('an incomplete transaction page cannot advance the walker', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  await assert.rejects(new EsploraClient('https://example').getAllBlockTxs('hash', 8, 1), /Incomplete/);
});

test('pool retries preserve source identity for quorum and distinguish 404 from provider failure', async () => {
  const calls = [];
  const { bases, options } = poolEsploraOptions('mainnet', {
    BTC_POOL_ESPLORA: 'https://a/api,https://b/api', BTC_POOL_HASH_QUORUM: '2', ESPLORA_MIN_GAP_MS: '0',
  }, async url => {
    calls.push(url);
    return new Response('', { status: url.includes('//a/') ? 429 : 404 });
  });
  assert.deepEqual(bases, ['https://a/api', 'https://b/api']);
  assert.equal(options.hashQuorum, 2);
  await assert.rejects(options.fetchImpl(bases[0]+'/block-height/100'), /unavailable/);
  await assert.rejects(options.fetchImpl(bases[0]+'/block-height/100'), /unavailable/);
  assert.equal((await options.fetchImpl(bases[1]+'/block-height/100')).status, 404);
  assert.deepEqual(calls, bases.map(base => base+'/block-height/100'));
  assert.deepEqual(poolEsploraOptions('signet', {}).bases, ['https://mempool.space/signet/api']);
});

test('a partially fetched block resumes missing pages in order and a new hash starts fresh', async t => {
  const calls = [];
  let incomplete = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const offset = Number(url.split('/').pop());
    calls.push(offset);
    if (offset === 25 && incomplete) return Response.json([]);
    return Response.json(Array.from({ length: offset === 0 ? 25 : 1 }, (_, i) => ({ txid: String(offset+i) })));
  });
  const source = new EsploraClient('https://example');
  await assert.rejects(source.getAllBlockTxs('hashA', 26, 1), /Incomplete/);
  incomplete = false;
  assert.equal((await source.getAllBlockTxs('hashA', 26, 1)).at(-1).txid, '25');
  assert.deepEqual(calls, [0,25,25]);
  await source.getAllBlockTxs('hashB', 26, 1);
  assert.deepEqual(calls.slice(-2), [0,25]);
});
