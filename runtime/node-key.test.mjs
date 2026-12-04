import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodeKey, withNodeKey } from './node-key.mjs';

const ESPLORA_URL = 'https://node.example/btc/api';
const RPC_ETH = 'https://node.example/k/abc123/eth,https://public.example';

test('takes the key the Ethereum setting carries for the same host, and prefers ESPLORA_KEY', () => {
  assert.deepEqual(nodeKey({ ESPLORA_URL, RPC_ETH }), { prefix: 'https://node.example/btc/api/', host: 'node.example', key: 'abc123' });
  assert.equal(nodeKey({ ESPLORA_URL, RPC_ETH, ESPLORA_KEY: 'own' }).key, 'own');
  assert.equal(nodeKey({ ESPLORA_URL: `${ESPLORA_URL}/`, EVM_RPC_URL_1: RPC_ETH }).prefix, 'https://node.example/btc/api/');
});

test('finds no key for another host, a public host, a plain-text node or a keyed URL', () => {
  assert.equal(nodeKey({ ESPLORA_URL: 'https://mempool.space/api', RPC_ETH }), null);
  assert.equal(nodeKey({ ESPLORA_URL: 'http://node.example/btc/api', ESPLORA_KEY: 'own' }), null);
  assert.equal(nodeKey({ ESPLORA_URL: 'https://node.example/k/abc123/btc/api', RPC_ETH }), null);
  assert.equal(nodeKey({ ESPLORA_URL, RPC_ETH: 'https://public.example' }), null);
  assert.equal(nodeKey({ RPC_ETH }), null);
});

test('sends the header under ESPLORA_URL only', async () => {
  const seen = [];
  const send = withNodeKey(async (input, init) => { seen.push(init); return new Response('ok'); }, nodeKey({ ESPLORA_URL, RPC_ETH }));
  await send(`${ESPLORA_URL}/blocks/tip/height`, { headers: { 'user-agent': 'x' } });
  assert.equal(seen[0].headers.get('x-tacit-key'), 'abc123');
  assert.equal(seen[0].headers.get('user-agent'), 'x');
  assert.equal(seen[0].redirect, 'error');
  await send(new URL(`${ESPLORA_URL}/tx/00`));
  assert.equal(seen[1].headers.get('x-tacit-key'), 'abc123');
  for (const other of [
    'https://mempool.space/api/blocks/tip/height',
    'https://node.example.evil.example/btc/api/blocks/tip/height',
    'https://node.example/btc/apix/blocks/tip/height',
    'https://node.example/btc/api/../../eth',
  ]) {
    await send(other, { headers: { 'user-agent': 'x' } });
    assert.deepEqual(seen.at(-1), { headers: { 'user-agent': 'x' } }, other);
  }
});

test('the worker image carries every module the supervisor and the services load', () => {
  const copied = readFileSync(new URL('./Dockerfile.worker', import.meta.url), 'utf8');
  for (const file of ['node-key.mjs', 'esplora-mirrors.mjs', 'pool-esplora.mjs', 'postgres-kv.mjs']) {
    assert.match(copied, new RegExp(`runtime/${file.replace('.', '\\.')}(\\s|$)`, 'm'), file);
  }
});
