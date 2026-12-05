// Differential test for cryptographic validators, upstream acceptance and epoch invalidation.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from '../../indexer/node_modules/postgres/src/index.js';
import { schnorr, secp256k1 } from '../../indexer/node_modules/@noble/curves/esm/secp256k1.js';
import { getH } from '../../indexer/dist/pedersen.js';

const admin = new URL(process.env.BENCH_ADMIN_URL);
assert.ok(['127.0.0.1','localhost','[::1]'].includes(admin.hostname));
const name = 'tacitbench_'+randomBytes(6).toString('hex')+'_run';
const url = new URL('/'+name,admin);
const root = fileURLToPath(new URL('../../',import.meta.url));
const rust = root+'indexer-rs/target/release/tacitscan-indexer';
const hash = input => createHash('sha256').update(input).digest();
const id = text => hash(text).toString('hex');
const asset = id('asset');
const block = id('block');
const pub = Buffer.from(schnorr.getPublicKey(Buffer.alloc(32,7))).toString('hex');
const G = secp256k1.ProjectivePoint.BASE;
const pubNote = {asset,cx:G.x.toString(16).padStart(64,'0'),cy:G.y.toString(16).padStart(64,'0'),authKey:id('auth')};
let epoch = 'initial';

const server = createServer((req,res)=>{
  const path = req.url.split('/');
  let body;
  if (path[1]==='tx') {
    body = {txid:path[2],vin:[{txid:path[2]===id('commit')?id('anchor'):id('commit'),vout:2}]};
  } else if (path[2]==='status') {
    body={network:'mainnet',sourceRevision:'7a917a8ec4dad72210351d80bcbf269073ac790d',epoch,height:1000};
  } else if (path[2]==='output') {
    const vout=Number(path[4]);
    const accepted=(vout===0)===(epoch==='initial');
    body={network:'mainnet',sourceRevision:'7a917a8ec4dad72210351d80bcbf269073ac790d',epoch,txid:path[3],
          vout,blockHash:block,decision:accepted?'accepted':'rejected',...(accepted?{note:pubNote}:{})};
  } else {
    res.writeHead(404);res.end();return;
  }
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const env={...process.env,DATABASE_URL:url.href,ESPLORA_URL:origin,ESPLORA_FALLBACK_URL:'',ESPLORA_MIRROR_URLS:'',
  BITCOIN_RPC_URL:'none',MAESTRO_API_KEY:'',BITCOIN_NETWORK:'mainnet',TACIT_REFERENCE_URL:origin,BTC_POOL_REFERENCE_URL:origin};

async function adminCommand(mode) {
  const child=spawn(process.execPath,[root+'indexer-rs/bench/db.mjs', mode, name],{env:{...env,DATABASE_URL:admin.href}});
  const [code]=await once(child,'exit');assert.equal(code,0);
}
async function seed(sql) {
  const blinding=Buffer.alloc(32);blinding[31]=7;
  const ct=Buffer.alloc(8,2);
  const expected=Buffer.from(getH().multiply(3n).add(G.multiply(7n)).toRawBytes(true));
  const anchor=Buffer.concat([Buffer.from(id('anchor'),'hex').reverse(),Buffer.from([2,0,0,0])]);
  const message=hash(Buffer.concat([Buffer.from('tacit-mint-v1'),Buffer.from(asset,'hex'),anchor,expected,ct]));
  const sig=Buffer.from(schnorr.sign(message,Buffer.alloc(32,7),Buffer.alloc(32)));
  for(const [kind,op] of [['cetch','T_MINT'],['t_petch','T_PMINT']]){
    await sql`INSERT INTO assets(asset_id,network,kind,ticker,decimals,mint_authority,mint_limit,etch_height,etch_txid,etch_block_time)
      VALUES(${kind==='cetch'?asset:id('asset2')},'mainnet',${kind},'T',0,${pub},3,900,${id(kind)},now())`;
    for(const valid of [true,false]){
      const tx=id(kind+valid);
      const signature=Buffer.from(sig);
      if(!valid) signature[63]^=1;
      const commitment=op==='T_PMINT'&&!valid ? Buffer.from(G.toRawBytes(true)):expected;
      await sql`INSERT INTO envelopes(txid,network,opcode,asset_id,block_height,block_hash,block_time,tx_index,input_count,output_count,raw_witness,raw_payload,etch_txid,issuer_sig,public_amount)
        VALUES(${tx},'mainnet',${op},${asset},1000,${block},now(),0,1,1,${Buffer.alloc(0)},${Buffer.alloc(0)},${id(kind)},${signature},3)`;
      await sql`INSERT INTO commitments(txid,vout,network,asset_id,commitment_c,encrypted_amount,public_blinding,block_height)
        VALUES(${tx},0,'mainnet',${asset},${commitment},${ct},${blinding},1000)`;
    }
  }
  for(const vout of [0,1]) await sql`INSERT INTO protocol_validation_jobs(network,txid,vout,block_height,block_hash)
    VALUES('mainnet',${id('verdict')},${vout},1000,${block})`;
}

async function drive(lang,name,sql,done){
  const native=name==='accepted'?['accepted']:['jobs',name,'--once'];
  const [file,func]={
    validator:['validator','runValidator'], 'mint-validator':['mint-validator','runMintValidator'],
    accepted:['accepted-state','runAcceptedState']
  }[name];
  const cmd=lang==='rust'?rust:process.execPath;
  const args=lang==='rust'?native:['--input-type=module','-e',`import { ${func} } from './indexer/dist/${file}.js'; await ${func}();`];
  const p=spawn(cmd,args,{env,cwd:root,stdio:['ignore','ignore','pipe']});
  let log='';p.stderr.on('data',b=>{log=(log+b).slice(-1500)});
  const exit=once(p,'exit');
  try {
    const deadline=Date.now()+15000;
    while(!(await done(sql))){
      if(p.exitCode!==null || Date.now()>deadline) throw Error(lang+' '+name+' failed '+log);
      await sleep(50);
    }
  } finally {
    if(lang==='node' && p.exitCode===null) p.kill('SIGTERM');
    const [code]=await exit;
    if(lang==='rust') assert.equal(code,0,log);
  }
}
async function checked(sql,col) {
  const [r]=await sql.unsafe('SELECT count(*)::int AS count FROM envelopes WHERE '+col+' IS NOT NULL');
  return r.count===2;
}
async function verdicts(sql) {
  return sql`SELECT vout,status,evidence-'checkedAt' AS evidence FROM protocol_validation_jobs ORDER BY vout`;
}
let oracle;
try{
  for(const lang of ['node','rust']){
    await adminCommand('create');
    const sql=postgres(url.href,{max:1});
    try{
      const migrate=spawn(rust,['migrate',root+'indexer/drizzle'],{env});
      assert.equal((await once(migrate,'exit'))[0],0);
      await seed(sql);
      await drive(lang,'validator',sql,s=>checked(s,'commitment_valid'));
      await drive(lang,'mint-validator',sql,s=>checked(s,'issuer_sig_valid'));
      const decisions=await sql`SELECT txid,commitment_valid,commitment_invalid_reason,issuer_sig_valid,issuer_sig_invalid_reason FROM envelopes ORDER BY txid`;
      for(const kind of ['t_petch','cetch']) for(const valid of [true,false]){
        const row=decisions.find(r=>r.txid===id(kind+valid));
        assert.equal(row[kind==='cetch'?'issuer_sig_valid':'commitment_valid'],valid);
      }
      const checkpoints=[];
      for(epoch of ['initial','replacement']){
        await drive(lang,'accepted',sql,async s=>(await verdicts(s)).every(r=>r.evidence?.epoch===epoch));
        const jobs=await verdicts(sql);
        const [schedule]=await sql`SELECT bool_and(next_attempt_at=checked_at+interval '1 day') AS deferred FROM protocol_validation_jobs`;
        assert.ok(schedule.deferred);
        assert.deepEqual(jobs.map(r=>r.status),epoch==='initial'?['accepted','rejected']:['rejected','accepted']);
        assert.ok(jobs.find(r=>r.status==='accepted').evidence.publicNoteNullifier);
        const outputs=await sql`SELECT txid,vout,commitment,validation_status FROM protocol_outputs ORDER BY vout`;
        checkpoints.push({jobs,outputs});
      }
      const result=JSON.parse(JSON.stringify({decisions,checkpoints}));
      if(oracle) assert.deepEqual(result,oracle); else oracle=result;
    } finally {await sql.end();await adminCommand('drop');}
  }
  console.log('Matched valid and invalid Pedersen openings, Schnorr signatures, accepted and rejected outputs, nullifiers and epoch replacement.');
} finally {server.close();}
