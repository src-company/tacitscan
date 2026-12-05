// Exercise both reference importers through their normal entry points and compare persisted checkpoints.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import postgres from '../../indexer/node_modules/postgres/src/index.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const rust = root+'indexer-rs/target/release/tacitscan-indexer';
const admin = new URL(process.env.BENCH_ADMIN_URL);
assert.ok(['localhost','127.0.0.1','[::1]'].includes(admin.hostname));
const name = 'tacitbench_'+randomBytes(6).toString('hex')+'_run';
const url = new URL('/'+name,admin);
const revision = '7a917a8ec4dad72210351d80bcbf269073ac790d';
let mode, status, offsets;
const server = createServer((req,res)=>{
  const {pathname,searchParams} = new URL(req.url,'http://localhost');
  let body;
  if (pathname==='/tacitscan/status') body=status;
  else if (pathname==='/tacitscan/changes') {
    const after=Number(searchParams.get('after'));
    offsets.push(after);
    if (after===1000 && mode==='retry') res.setHeader('x-tacitscan-replay','retrying');
    const last=Math.min(Number(status.lastSeq),after+1000);
    const rows=Array.from({length:last-after},(_,i)=>{
      const seq=String(after+i+1);
      return {seq,kind:'fixture',record_key:seq,body:{seq},deleted:false};
    });
    if (after===1000 && mode==='invalid') rows.reverse();
    body={epoch:status.epoch,sourceRevision:revision,rows};
  } else if (pathname==='/amm/pools') body={pools:[]};
  else if (pathname==='/farms') body={farms:[]};
  else body={};
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(body));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const env={PATH:process.env.PATH,DATABASE_URL:url.href,BITCOIN_NETWORK:'signet',
  ACCEPTED_STATE_ENABLED:'true',TACIT_REFERENCE_URL:base};
const dbCommand=mode=>run(process.execPath,[root+'indexer-rs/bench/db.mjs',mode,name],{env:{...env,DATABASE_URL:admin.href}});
try {
  for (const lang of ['node','rust']) {
    await dbCommand('create');
    const sql=postgres(url.href,{max:1});
    try {
      await run(rust,['migrate',root+'indexer/drizzle'],{env});
      await sql`INSERT INTO blocks(network,height,block_hash,block_time) VALUES('signet',100,'canonical',now())`;
      const refresh=()=>lang==='rust' ? run(rust,['references'],{env}) :
        run(process.execPath,['--input-type=module','-e',"import {refreshReferences} from './indexer/dist/reference.js'; await refreshReferences(); process.exit();"],{env,cwd:root});
      const checkpoint=async()=> (await sql`SELECT body,error FROM protocol_snapshots WHERE source='tacit:signet' AND resource='accepted-state'`)[0];
      const staged=async()=> (await sql`SELECT count(*)::int AS n FROM protocol_state_changes`)[0].n;
      status={network:'signet',sourceRevision:revision,epoch:'first',height:100,hash:'canonical',lastSeq:'1002'};
      offsets=[];
      for (const [failure,message] of [['retry','Canonical replay is retrying'],['invalid','Invalid state sequence']]) {
        mode=failure;
        await refresh();
        assert.deepEqual(await checkpoint(),{body:{},error:message});
        assert.equal(await staged(),1000);
      }
      mode='ok';
      status.hash='wrong';
      await refresh();
      assert.deepEqual(await checkpoint(),{body:{},error:'Canonical state checkpoint differs from local chain'});
      assert.equal(await staged(),1002);
      status.hash='canonical';
      await refresh();
      const published=await checkpoint();
      assert.deepEqual(published,{body:{...status,source:base,provenance:'pinned-upstream-replay'},error:null});
      status.lastSeq='999';
      await refresh();
      assert.deepEqual(await checkpoint(),published);
      assert.deepEqual(offsets,[0,1000,1000,1000]);
      status.epoch='second';
      status.lastSeq='1';
      await refresh();
      assert.equal((await checkpoint()).body.epoch,'second');
      assert.equal(await staged(),1);
    } finally { await sql.end(); await dbCommand('drop'); }
  }
  console.log('Node and Rust resumed staged pages, rejected invalid sequences and anchors, preserved a newer publication and replaced the old epoch.');
} finally { server.close(); }
