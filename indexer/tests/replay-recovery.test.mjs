import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createTransactionalDriver } from '../../runtime/postgres-kv.mjs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import postgres from 'postgres';

// Supply an administrative test URL to exercise the real migrations and queries.
// Each run owns a new database and never modifies tables in the supplied one.
test('resumable, atomic journal publication in PostgreSQL', {
  skip: !process.env.TEST_POSTGRES_URL,
}, async t => {
  const url=new URL(process.env.TEST_POSTGRES_URL);
  const name='replay_test_'+randomUUID().replaceAll('-','');
  const admin=postgres(url.href,{max:1});
  await admin`CREATE DATABASE ${admin(name)}`;
  url.pathname='/'+name;
  process.env.DATABASE_URL=url.href;
  const client=postgres(url.href,{max:1});
  let db;
  try {
    execFileSync(process.execPath,['--import','tsx','src/migrate.ts'],{env:process.env});
    ({db}=await import('../src/db.ts'));
    const { PROTOCOL_REVISION:rev }=await import('../src/protocol.ts');
    const {refreshCanonicalRecords}=await import('../src/reference-records.ts');
    // Exercise the production journal SQL using the indexer's existing
    // Postgres client in place of the pg.Pool interface used in the image.
    class TestPool extends EventEmitter {
      async query(statement,params=[]) { return {rows:await client.unsafe(statement,params)}; }
    }
    await client`SET search_path TO tacitscan_canonical`;
    const driver=await createTransactionalDriver({Pool:TestPool},url.href);
    await client`INSERT INTO upstream_changes(epoch,kind,record_key,body)
      SELECT 'epoch','assets','asset:'||i,jsonb_build_object('i',i) FROM generate_series(1,1002) i`;
    await client`SET search_path TO public,tacitscan_canonical`;
    const base=new URL('http://state.invalid');
    const status={epoch:'epoch',sourceRevision:rev,height:100,hash:'canonical',network:'signet',lastSeq:'1002'};
    const offsets=[];
    let fail=true;
    t.mock.method(globalThis,'fetch',async input=>{
      const url=new URL(input);
      if(url.pathname==='/tacitscan/status') return Response.json(status);
      const start=Number(url.searchParams.get('after'));
      offsets.push(start);
      if(start===1000 && fail) return new Response(null,{status:503});
      const rows=await driver.changes(status.epoch,String(start),status.lastSeq);
      return Response.json({...status,rows});
    });
    await client`INSERT INTO blocks(network,height,block_hash,block_time) VALUES('signet',100,'canonical',now())`;
    await assert.rejects(refreshCanonicalRecords(base,'signet'),/503/);
    assert.equal((await client`SELECT count(*)::int AS n FROM protocol_state_changes`)[0].n,1000);
    assert.equal((await client`SELECT count(*)::int AS n FROM protocol_snapshots`)[0].n,0);
    fail=false;status.hash='wrong';
    await assert.rejects(refreshCanonicalRecords(base,'signet'),/checkpoint differs/);
    status.hash='canonical';
    await refreshCanonicalRecords(base,'signet');
    assert.deepEqual(offsets,[0,1000,1000]);
    assert.equal((await client`SELECT body FROM protocol_snapshots WHERE resource='accepted-state'`)[0].body.lastSeq,'1002');
    assert.equal((await client`SELECT count(*)::int AS n FROM protocol_state_changes`)[0].n,1002);
  } finally {
    await db?.$client.end();
    await client.end();
    await admin`DROP DATABASE ${admin(name)}`;
    await admin.end();
  }
});
