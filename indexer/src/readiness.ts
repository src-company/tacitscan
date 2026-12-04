import { sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { PROTOCOL_REVISION, DECODER_VERSION } from './protocol.js';
import { buildSource, loadConfig } from './indexer.js';
import { makeRpc } from './evm.js';
import deployments from './vendor/deployments.json' with {type:'json'};

type Timing = { operation: string; ms: number; failed: boolean };

async function timed<T>(timings: Timing[], operation: string, run: () => PromiseLike<T>): Promise<T> {
  const start = performance.now();
  let failed = true;
  try {
    const value = await run();
    failed = false;
    return value;
  } finally {
    timings.push({ operation, ms: Math.round(performance.now() - start), failed });
  }
}

// Cache only the contiguous prefix for this process. The generation and tail
// are read in one SQL snapshot so a concurrent rewind invalidates the proof.
const prefixes = new Map<string, { generation: string; height: number }>();
export async function reviewedCoverage(source: string, start: number, target: number): Promise<number | null> {
  if (target < start) return null;
  const key = JSON.stringify([source, start, PROTOCOL_REVISION, DECODER_VERSION]);
  const prefix = prefixes.get(key);
  const rows = await db.execute<{ generation: string; covered: string }>(sql`
    WITH boundary AS (
      SELECT generation, CASE WHEN generation=${prefix?.generation??'-1'}::bigint
        THEN least(${target}::bigint,${prefix?.height??start-1}::bigint) ELSE ${start-1}::bigint END AS verified
      FROM protocol_coverage_generation WHERE singleton
    )
    SELECT generation::text,(CASE WHEN verified>=${target} THEN verified ELSE coalesce((
      SELECT upper(piece)-1 FROM unnest((
        SELECT range_agg(int8range(greatest(first_height,verified+1),least(last_height,${target}::bigint),'[]'))
        FROM protocol_scan_windows WHERE source=${source} AND revision=${PROTOCOL_REVISION} AND decoder_version=${DECODER_VERSION}
        AND (${source.startsWith('bitcoin:')} OR traced) AND last_height>verified AND first_height<=${target}
      )) piece WHERE piece @> (verified+1)
    ),verified) END)::text AS covered FROM boundary`);
  if (!rows[0]) return null;
  const height = Number(rows[0].covered);
  prefixes.set(key, { generation: rows[0].generation, height });
  return height >= start ? height : null;
}

function evmRpc(timings: Timing[], chain: string | number, purpose: string) {
  const rpc = makeRpc(process.env[`EVM_RPC_URL_${chain}`] ?? '');
  return <T>(method: string, params: unknown[] = []) =>
    timed(timings, `rpc.evm:${chain}.${purpose}.${method}`, () => rpc<T>(method, params));
}

// A verification cycle has one set of finalized targets. Capture these before
// refreshing the snapshots, including on chains which mine every few seconds.
export async function sampleTargets(timings: Timing[] = []) {
  const cfg=loadConfig(), sampledAt=Date.now();
  const errors:{name:string;ready:boolean;detail:string}[]=[];
  const targets:Record<string,number>={};
  try {targets[`bitcoin:${cfg.network}`]=await timed(timings, 'rpc.bitcoin.tip', () => buildSource(cfg).getTipHeight())-Math.max(3,cfg.confirmationDepth);}
  catch {errors.push({name:'Bitcoin tip',ready:false,detail:'Canonical tip unavailable'});}
  for(const chain of [1,8453,4663]) {
    try {
      const rpc=evmRpc(timings, chain, 'tip');
      if(Number(BigInt(await rpc<string>('eth_chainId')))!==chain) throw new Error('chain mismatch');
      targets[`evm:${chain}`]=Number(BigInt(await rpc<string>('eth_blockNumber')))-12;
    } catch {errors.push({name:`EVM ${chain} tip`,ready:false,detail:'Configured canonical RPC unavailable'});}
  }
  return {targets,errors,sampledAt,timings};
}
type TargetSample=Awaited<ReturnType<typeof sampleTargets>>;
export async function evaluateReadiness(timings: Timing[] = [], sample?:TargetSample) {
  const targetSample=sample??await sampleTargets(timings);
  const query = <T extends Record<string, unknown>>(name: string, statement: SQL) =>
    timed(timings, 'db.' + name, () => db.execute<T>(statement));
  const cfg=loadConfig(),checks:{name:string;ready:boolean;detail:string}[]=[];
  const check=(name:string,ready:boolean,detail:string)=>checks.push({name,ready,detail});
  for(const flag of ['PARITY_INDEXING_ENABLED','EVM_INDEXING_ENABLED','REFERENCE_INDEXING_ENABLED','ACCEPTED_STATE_ENABLED','EVM_REQUIRE_CALL_TRACES']) check(flag,process.env[flag]==='true','Required for complete state indexing');
  check('Bitcoin historical start',cfg.network!=='mainnet'||cfg.startHeight<=948241,'Mainnet replay must include the earliest supported deployment');
  const {targets}=targetSample;
  checks.push(...targetSample.errors);
  for(const [source,target] of Object.entries(targets)) {
    const bitcoin=source.startsWith('bitcoin:');
    const start=bitcoin?cfg.startHeight:Math.min(...deployments.contracts.filter(c=>`evm:${c.chainId}`===source).map(c=>c.startBlock));
    const covered=await timed(timings, 'db.coverage.'+source, () => reviewedCoverage(source,start,target));
    const cursor=await query<{height:string;block_hash:string;error:string|null}>(`cursor.${source}`, sql`SELECT height,block_hash,error FROM protocol_cursors WHERE source=${source}`);
    let canonicalCursor=false;
    if(cursor[0]) try {
      const height = Number(cursor[0].height);
      const hash = bitcoin
        ? await timed(timings, 'rpc.bitcoin.cursorHash', () => buildSource(cfg).getBlockHashByHeight(height))
        : (await evmRpc(timings, source.split(':')[1]!, 'cursor')<{hash:string}>('eth_getBlockByNumber',['0x'+height.toString(16),false])).hash;
      canonicalCursor=hash===cursor[0].block_hash;
    } catch {canonicalCursor=false;}
    check(`${source} replay`,canonicalCursor&&Number(cursor[0]?.height??-1)>=target&&target>=start&&(covered??-1)>=target&&!cursor[0]?.error,`${start}..${target}; continuous reviewed coverage through ${covered??'missing/gapped'}; cursor ${canonicalCursor?'canonical':'unmatched'}${cursor[0]?.error?'; '+cursor[0].error:''}`);
  }
  for(const [source,resource] of [[`tacit:${cfg.network}`,'accepted-state'],[`btc-pool:${cfg.network}`,'accepted-records'],...([1,8453,4663].map(c=>[`evm:${c}`,'state']))]) {
    const rows=await query<{body:Record<string,any>;error:string|null;fresh:boolean}>(`snapshot.${source}.${resource}`, sql`SELECT body,error,fetched_at>now()-interval '15 minutes' AS fresh FROM protocol_snapshots WHERE source=${source!} AND resource=${resource!}`);
    const s=rows[0],evm=source!.startsWith('evm:');
    const target=targets[evm?source!:`bitcoin:${cfg.network}`];
    let canonical=false;
    if(s&&!evm) {
      const b=await query(`anchor.${source}.${resource}`, sql`SELECT 1 FROM blocks WHERE network=${cfg.network} AND height=${s.body.height??-1} AND block_hash=${s.body.hash??s.body.blockHash??''}`);canonical=b.length===1;
    } else if(s&&evm) {
      try {const rpc=evmRpc(timings, source!.split(':')[1]!, 'snapshot');const b=await rpc<{hash:string}>('eth_getBlockByNumber',['0x'+Number(s.body.height).toString(16),false]);canonical=b.hash===s.body.blockHash;} catch {canonical=false;}
    }
    if(s&&!evm&&s.body.height!=null) check(`${source} replay start`,Number(s.body.start??s.body.startHeight)<=cfg.startHeight,`Replay starts at ${s.body.start??s.body.startHeight??'unknown'}`);
    const current=!!s&&s.fresh&&!s.error&&canonical&&target!==undefined&&s.body.height>=target&&(evm||s.body.sourceRevision===PROTOCOL_REVISION);
    check(`${source} ${resource}`,current,s?.error??(!s?'No published state':`Checkpoint ${s.body.height}, target ${target??'unknown'}, ${s.fresh?'recent':'stale'}, ${canonical?'canonical':'unmatched anchor'}`));
    if(evm&&s) for(const [address,state] of Object.entries(s.body.contracts??{}) as [string,Record<string,any>][]) {
      const successor=state['successor()'];
      if(successor&&BigInt(successor)!==0n) check(`${address} generation`,false,`Successor ${successor}: review and index the new deployment before upgrading`);
    }
    if(evm&&s) check(`${source} supply`,s.body.supply?.every((t:any)=>t.matches)===true,'Opening supply plus canonical mint/burn events must match totalSupply');
    if(evm&&s) check(`${source} trees`,s.body.trees?.every((t:any)=>t.matches)===true,'Public event leaves must reconcile to on-chain roots/counts');
  }
  for(const resource of ['reflection','farm-program','farm-health']) {
    const rows=await query<{fresh:boolean;error:string|null}>(`reference.${resource}`, sql`SELECT (fetched_at>now()-interval '15 minutes' AND coalesce(body->>'stale','false')<>'true') AS fresh,error FROM protocol_snapshots WHERE source=${resource==='reflection'?'evm:1':'tacit:'+cfg.network} AND resource=${resource}`);
    check(resource,!!rows[0]?.fresh&&!rows[0]?.error,rows[0]?.error??(rows[0]?.fresh?'Recent reference state':'Reference state unavailable or stale'));
  }
  const counts=await query<{pending:string;unavailable:string;unsupported:string;evm_unknown:string;settlements:string}>('unresolvedCounts', sql`SELECT
    (SELECT count(*)::text FROM protocol_validation_jobs WHERE network=${cfg.network} AND status='pending') AS pending,
    (SELECT count(*)::text FROM protocol_validation_jobs WHERE network=${cfg.network} AND last_error IS NOT NULL) AS unavailable,
    (SELECT count(*)::text FROM protocol_envelopes WHERE network=${cfg.network} AND chain_status='confirmed' AND (support='unverified-extension' OR opcode='UNKNOWN')) AS unsupported,
    (SELECT count(*)::text FROM protocol_events WHERE event_name='Unknown') AS evm_unknown,
    (SELECT count(*)::text FROM protocol_settlements WHERE decode_error IS NOT NULL OR authority='unconfirmed-calldata') AS settlements`);
  for(const [name,count] of Object.entries(counts[0]??{})) check(name,count==='0',`${count} unresolved records`);
  const age=Date.now()-targetSample.sampledAt;
  check('verification targets',age>=0 && age<180_000,`Finalized tips sampled at ${new Date(targetSample.sampledAt).toISOString()}`);
  return {ready:checks.every(c=>c.ready),sourceRevision:PROTOCOL_REVISION,decoderVersion:DECODER_VERSION,checkedAt:new Date().toISOString(),targets,checks};
}
export async function publishReadiness(referenceMs: number, sample?:TargetSample) {
  const operations: Timing[] = sample ? [...sample.timings] : [];
  const start = performance.now();
  try {
    const result = await evaluateReadiness(operations,sample);
    const timings = { referenceMs, evaluationMs: Math.round(performance.now() - start), operations: [...operations] };
    const body = { ...result, timings };
    await timed(operations, 'db.publish', () => db.execute(sql`INSERT INTO protocol_snapshots(source,resource,body)
      VALUES('tacitscan','readiness',${JSON.stringify(body)}::jsonb)
      ON CONFLICT(source,resource) DO UPDATE SET body=EXCLUDED.body,fetched_at=now(),error=NULL`));
    return body;
  } finally {
    // Failed evaluations have no new snapshot. Keep the completed and failed operations in the worker log too.
    console.info('[readiness] timings', JSON.stringify({ referenceMs, elapsedMs: Math.round(performance.now() - start), operations }));
  }
}
