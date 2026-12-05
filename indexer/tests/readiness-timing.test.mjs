import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';

test('published timings identify individual calls and preserve readiness failures', async t => {
  process.env.DATABASE_URL = 'postgres://test@127.0.0.1:1/test';
  process.env.BITCOIN_NETWORK = 'signet';
  process.env.BITCOIN_RPC_URL = '';
  process.env.ESPLORA_URL = 'https://bitcoin.invalid';
  process.env.EVM_RPC_URL_1 = 'https://ethereum.invalid/private-provider-key';
  process.env.EVM_RPC_URL_8453 = '';
  process.env.EVM_RPC_URL_4663 = '';
  const { db } = await import('../src/db.ts');
  const { publishReadiness, sampleTargets } = await import('../src/readiness.ts');
  const dialect = new PgDialect();
  let saved;
  let failWrite = false;
  t.mock.method(db, 'execute', async statement => {
    const { sql, params } = dialect.sqlToQuery(statement);
    if (sql.includes('INSERT INTO protocol_snapshots')) {
      if (failWrite) throw new Error('write failed');
      saved = JSON.parse(params[0]);
    }
    if (sql.includes('FROM protocol_cursors')) return [{ height:100, block_hash:'hash', error:null }];
    if (sql.includes('protocol_validation_jobs')) return [{ pending:'1' }];
    return [];
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('https://bitcoin.invalid/')) return new Response(String(url).endsWith('height') ? '1000' : 'hash');
    if (String(url) !== process.env.EVM_RPC_URL_1) throw new Error('Unexpected provider');
    const { method } = JSON.parse(init.body);
    return Response.json({ result: { eth_chainId:'0x1', eth_blockNumber:'0x100', eth_getBlockByNumber:{ hash:'hash' } }[method] });
  });
  const log = t.mock.method(console, 'info', () => {});
  const report = await publishReadiness(1234);
  assert.deepEqual(report, saved);
  assert.equal(report.ready, false);
  assert.ok(report.checks.some(c => c.name === 'pending' && !c.ready));
  assert.equal(report.timings.referenceMs, 1234);
  assert.ok(Number.isInteger(report.timings.evaluationMs));
  const operations = new Map(report.timings.operations.map(timing => [timing.operation, timing]));
  for (const name of ['rpc.bitcoin.tip','rpc.bitcoin.cursorHash','rpc.evm:1.tip.eth_chainId','rpc.evm:1.tip.eth_blockNumber',
    'rpc.evm:1.cursor.eth_getBlockByNumber','db.coverage.evm:1','db.cursor.evm:1','db.snapshot.evm:1.state','db.unresolvedCounts']) {
    assert.equal(operations.get(name)?.failed,false,name);
    assert.ok(operations.get(name).ms >= 0);
  }
  assert.equal(operations.get('rpc.evm:8453.tip.eth_chainId')?.failed,true);
  assert.ok(!JSON.stringify(report.timings).includes('private-provider-key'));
  const targets = await sampleTargets();
  targets.sampledAt -= 600_000;
  const recent = await publishReadiness(600_000,targets);
  assert.equal(recent.checks.find(c => c.name === 'verification targets').ready,true);
  targets.sampledAt -= 301_000;
  const aged = await publishReadiness(901_000,targets);
  assert.equal(aged.checks.find(c => c.name === 'verification targets').ready,false);
  assert.equal(aged.ready,false);
  failWrite = true;
  await assert.rejects(publishReadiness(0), /write failed/);
  const lastLog = JSON.parse(log.mock.calls.at(-1).arguments[1]);
  assert.equal(lastLog.operations.at(-1).operation, 'db.publish');
  assert.equal(lastLog.operations.at(-1).failed, true);
});
