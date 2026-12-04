// node --import tsx --test --test-concurrency=1 tests/bitcoin-recovery.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { bitcoinTipProviders, readWalkerTip } from '../src/bitcoin-providers.ts';
import { EsploraClient } from '../src/esplora.ts';
import { poolEsploraOptions } from '../../runtime/pool-esplora.mjs';

test('Render gives the explorer a one-block lag and canonical replay at least three', t => {
  const yaml = readFileSync(new URL('../../render.yaml', import.meta.url), 'utf8');
  const renderDepth = yaml.match(/key: CONFIRMATION_DEPTH\s+value: "(\d+)"/)?.[1];
  assert.equal(renderDepth, '1');
  const probe = fileURLToPath(new URL('./fixtures/supervisor-depths.mjs', import.meta.url));
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  for (const [workerDepth, replayDepth] of [[renderDepth, '3'], ['3', '3'], ['6', '6']]) {
    const stdout = execFileSync(process.execPath, [probe], { encoding: 'utf8', env: {
      DATABASE_URL: 'fixture', BTC_POOL_CHECKPOINT: 'fixture',
      RPC_ETH: 'fixture', RPC_BASE: 'fixture', RPC_ROBINHOOD: 'fixture',
      CONFIRMATION_DEPTH: workerDepth,
    } });
    const children = JSON.parse(stdout.trimEnd().split('\n').at(-1));
    assert.equal(children['/app/state-service.mjs'], replayDepth);
    assert.equal(children['/app/pool-service.mjs'], replayDepth);
    assert.equal(children['/app/indexer/dist/rollout.js'], workerDepth);
    process.env.CONFIRMATION_DEPTH = children['/app/indexer/dist/rollout.js'];
    assert.equal(loadConfig().confirmationDepth, Number(workerDepth));
  }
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
  await assert.rejects(down.getTipHeight(), /cooling/);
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

async function loadMempoolWorker(t) {
  // Importing the worker initialises a lazy database client. Our fixtures have no envelopes to persist.
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL ??= 'postgres://localhost/unused';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });
  return import('../src/mempool.ts');
}

test('mempool 429s leave unscanned transactions eligible and the walker can fetch block 978510', async t => {
  const { pollOnce } = await loadMempoolWorker(t);
  const { buildSource } = await import('../src/indexer.ts');
  const primary = 'https://quota-primary.example/api';
  const fallback = 'https://quota-fallback.example/api';
  const mirror = 'https://block-history.example/api';
  const cfg = { ...loadConfig(), rpcUrls: [], maestroApiKey: undefined,
    esploraUrl: primary, esploraFallback: fallback, esploraMirrors: [mirror] };
  const mempool = buildSource({ ...cfg, maestroApiKey: 'fixture', maestroUrl: 'https://maestro.example' }, 'mempool');
  const walker = buildSource(cfg);
  const hash = '0'.repeat(63)+'1';
  const txids = ['one', 'two', 'three'];
  let quotaAvailable = false;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.endsWith('/mempool/txids')) return Response.json(txids);
    if (url.startsWith(mirror)) {
      if (url.endsWith('/blocks/tip/height')) return new Response('978512');
      if (url.endsWith('/block-height/978510')) return new Response(hash);
      if (url.endsWith('/txs/0')) return Response.json([{txid:'confirmed'}]);
      if (url.endsWith('/block/'+hash)) return Response.json({id:hash,height:978510,tx_count:1});
      assert.fail('unexpected request to block mirror');
    }
    if (!quotaAvailable) {
      return new Response('', {status:429,headers:{'Retry-After':'30'}});
    }
    return Response.json({txid:url.split('/').pop(),vin:[],vout:[]});
  });
  const seen = new Set();
  assert.deepEqual(await pollOnce(mempool, cfg.network, seen, 1), {scanned:1,found:0});
  assert.equal(seen.size, 0);
  assert.deepEqual(calls, [primary+'/mempool/txids',primary+'/tx/one',fallback+'/tx/one']);
  assert.equal(await readWalkerTip(bitcoinTipProviders(cfg),978511), 978512);
  assert.equal((await walker.fetchBlock(978510)).txs[0].txid, 'confirmed');
  assert.ok(calls.slice(3).every(url => url.startsWith(mirror+'/')));
  now += 30_001;
  quotaAvailable = true;
  assert.deepEqual(await pollOnce(mempool,cfg.network,seen,1), {scanned:3,found:0});
  assert.deepEqual([...seen], txids);
});

test('a missing mempool transaction on a reachable host does not pause the batch', async t => {
  const primary = 'https://reachable.example/api';
  const fallback = 'https://limited.example/api';
  const liveTx = { txid: 'live', vin: [], vout: [] };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url === primary+'/mempool/txids') return Response.json(['evicted', 'live']);
    if (url === primary+'/tx/evicted') return new Response(null, { status: 404 });
    if (url === fallback+'/tx/evicted') return new Response(null, { status: 429 });
    assert.equal(url, primary+'/tx/live');
    return Response.json(liveTx);
  });
  const { pollOnce } = await loadMempoolWorker(t);
  const seen = new Set();
  const result = await pollOnce(new EsploraClient(primary, fallback), 'mainnet', seen, 1);
  assert.deepEqual(result, { scanned: 2, found: 0 });
  assert.deepEqual([...seen], ['live']);
  assert.equal(calls.length, 4);
});

test('private and signet configurations only use additional mirrors when explicitly configured', t => {
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  delete process.env.ESPLORA_MIRROR_URLS;
  delete process.env.ESPLORA_FALLBACK_URL;
  delete process.env.ESPLORA_URL;
  process.env.BITCOIN_NETWORK = 'mainnet';
  assert.equal(loadConfig().esploraMirrors.length, 2);
  process.env.ESPLORA_URL = 'https://internal.invalid/api';
  assert.deepEqual(loadConfig().esploraMirrors, []);
  delete process.env.ESPLORA_URL;
  process.env.BITCOIN_NETWORK = 'signet';
  assert.deepEqual(loadConfig().esploraMirrors, []);
  process.env.ESPLORA_MIRROR_URLS = 'https://signet-mirror.example/api, ';
  assert.deepEqual(loadConfig().esploraMirrors, ['https://signet-mirror.example/api']);
});
