import test from 'node:test';
import assert from 'node:assert/strict';
import { bitcoinStatus, checkpointStatus, reportPublisher } from '../src/lib/status.ts';
import { readChainTip } from '../src/lib/tip.ts';

const now = Date.UTC(2026, 11, 4, 5, 30);
const old = new Date(now - 110 * 60_000);
const recent = new Date(now - 30_000);

test('a delayed Bitcoin index, a moving backlog and a quiet chain have different states', () => {
  assert.equal(bitcoinStatus(978509, old, 978710, now).text, 'Bitcoin indexing is delayed');
  assert.equal(bitcoinStatus(978509, recent, 978710, now).text, 'Bitcoin index is catching up');
  assert.equal(bitcoinStatus(978709, old, 978710, now).tone, 'ok');
});

test('an unavailable tip or cursor never produces a synced status', () => {
  assert.equal(bitcoinStatus(978509, old, null, now).text, 'No recent Bitcoin index update');
  assert.equal(bitcoinStatus(978509, recent, null, now).tone, 'unknown');
  assert.equal(bitcoinStatus(978509, recent, 978508, now).tone, 'unknown');
  assert.equal(bitcoinStatus(null, null, 978710, now).tone, 'unknown');
});

test('source reports retain their own age and errors after the page is refreshed', () => {
  const pool = { resource: 'status', reported_at: old, failed: false, limited: true };
  assert.equal(checkpointStatus(pool, now, false).text, 'Stale report');
  assert.equal(checkpointStatus({ ...pool, reported_at: recent }, now, false).text, 'Rate limited');
  assert.equal(checkpointStatus({ ...pool, failed: true }, now, false).text, 'Refresh failed');
  assert.equal(checkpointStatus(undefined, now, false).text, 'No report yet');
  assert.equal(checkpointStatus(undefined, now, true).text, 'Unavailable');
});

test('a throttled tip provider falls back on the configured Bitcoin network', async () => {
  const calls = [];
  const tip = await readChainTip('signet', async url => {
    calls.push(url);
    return calls.length === 1 ? new Response(null, { status: 429 }) : new Response('304001\n');
  });
  assert.equal(tip, 304001);
  assert.deepEqual(calls, [
    'https://mempool.space/signet/api/blocks/tip/height',
    'https://blockstream.info/signet/api/blocks/tip/height',
  ]);
  const fromMirror = await readChainTip('mainnet', async url => url.startsWith('https://mempool.emzy.de/')
    ? new Response('978710')
    : new Response(null, { status: 429 }));
  assert.equal(fromMirror, 978710);
  assert.equal(await readChainTip('mainnet', async () => new Response(' ')), null);
});

test('report publication gets a full 15 minutes independently of verification freshness', () => {
  for (const age of [0, 3 * 60000, 7 * 60000, 15 * 60000 - 1]) {
    const published = new Date(now - age).toISOString();
    assert.deepEqual(reportPublisher(published, now), { status: 'current', lastPublishedAt: published });
  }
  const expired = new Date(now - 15 * 60000);
  assert.deepEqual(reportPublisher(expired, now), { status: 'overdue', lastPublishedAt: expired.toISOString() });
  assert.equal(reportPublisher(null, now).status, 'waiting');
  assert.equal(reportPublisher('invalid', now).status, 'unavailable');
  assert.equal(reportPublisher(new Date(now + 120000), now).status, 'unavailable');
});

test('an idle Bitcoin walker stays healthy only at a known confirmation target', async () => {
  const { bitcoinIndexHealthy } = await import('../src/lib/status.ts');
  assert.equal(bitcoinIndexHealthy(100, 900, 101, 1), true);
  assert.equal(bitcoinIndexHealthy(100, 900, 103, 3), true);
  assert.equal(bitcoinIndexHealthy(100, 300, 102, 1), false);
  assert.equal(bitcoinIndexHealthy(100, 15, 120, 1), true);
  assert.equal(bitcoinIndexHealthy(100, 301, null, 1), false);
  assert.equal(bitcoinIndexHealthy(100, 301, 99, 1), false);
});
