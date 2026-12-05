// Harness for disposable Postgres databases. Use the production walker and
// address job consumer from the baseline build, with archived network responses.
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import postgres from '../../indexer/node_modules/postgres/src/index.js';

const [mode, ...args] = process.argv.slice(2);
const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const name = args[0];
function dbName(s) {
  if (!/^tacitbench_[0-9a-f]{12}_(template|run)$/.test(s)) throw Error('unexpected benchmark DB name');
  return sql(s);
}
const tables = ['blocks','cursor','assets','envelopes','commitments','tx_addresses','address_enrichment_jobs',
  'protocol_envelopes','protocol_scan_windows','protocol_cursors','protocol_validation_jobs','protocol_outputs','protocol_spends'];
const volatile = ['first_seen_at','processed_at','updated_at','created_at','completed_at','next_attempt_at','fetched_at','indexed_at'];

try {
  if (mode === 'create') {
    if (args[1]) await sql`CREATE DATABASE ${dbName(name)} TEMPLATE ${dbName(args[1])}`;
    else await sql`CREATE DATABASE ${dbName(name)}`;
  } else if (mode === 'drop') {
    await sql`DROP DATABASE ${dbName(name)}`;
  } else if (mode === 'dump' || mode === 'dump-evm') {
    if (mode === 'dump-evm') tables.push('protocol_blocks','protocol_events','protocol_settlements','protocol_assets');
    for (const table of tables) {
      const rows = await sql.unsafe('SELECT to_jsonb(t) - $1::text[] AS r FROM '+table+' t ORDER BY 1',[volatile]);
      console.log(JSON.stringify({table, rows: rows.map(r => r.r)}));
    }
  } else if (mode === 'mempool') {
    const { pollOnce } = await import('../../indexer/dist/mempool.js');
    const { buildSource, loadConfig } = await import('../../indexer/dist/indexer.js');
    await pollOnce(buildSource(loadConfig(), 'mempool'), 'mainnet', new Set(), 1);
  } else if (mode === 'walker') {
    const { runIndexer } = await import('../../indexer/dist/indexer.js');
    await runIndexer();
  } else if (mode === 'seed-bitcoin') {
    const [height,hash,time] = args;
    await sql`INSERT INTO cursor(network,last_indexed_height,last_indexed_block_hash) VALUES('mainnet',${height},${hash})`;
    await sql`INSERT INTO blocks(network,height,block_hash,block_time) VALUES('mainnet',${height},${hash},to_timestamp(${time}))`;
  } else if (mode === 'progress') {
    const [s]=await sql`SELECT last_indexed_height AS height,
      (SELECT count(*)::int FROM address_enrichment_jobs) AS jobs,
      (SELECT count(*)::int FROM protocol_snapshots WHERE source='tacitscan' AND resource='readiness' AND body ? 'checks') AS reports
      FROM cursor WHERE network='mainnet'`;
    console.log(JSON.stringify(s));
  } else if (mode === 'age-farm-snapshots') {
    await sql`UPDATE protocol_snapshots SET fetched_at=now()-CASE resource
      WHEN 'farm-health' THEN interval '10 minutes' ELSE interval '16 minutes' END
      WHERE source='tacit:mainnet' AND resource IN ('farm-health','farm-program')`;
  } else if (mode === 'snapshot-dump') {
    const rows=await sql`SELECT source,resource,body,error FROM protocol_snapshots ORDER BY source,resource`;
    console.log(JSON.stringify(rows));
  } else if (mode === 'seed-evm') {
    const [chain,height,hash,anchor]=args;
    await sql`INSERT INTO protocol_cursors(source,height,block_hash) VALUES(${'evm:'+chain},${height},${hash})`;
    if (anchor === '--anchor') await sql`INSERT INTO protocol_blocks(source,height,block_hash) VALUES(${'evm:'+chain},${height},${hash})`;
  } else if (mode === 'evm') {
    const { runEvmIndexer } = await import('../../indexer/dist/evm.js');
    const [chain,height]=args;
    await runEvmIndexer(Number(chain),process.env['EVM_RPC_URL_'+chain],Number(height));
  } else if (mode === 'replay') {
    const { processBlock } = await import('../../indexer/dist/indexer.js');
    const { enrichNextAddressJob } = await import('../../indexer/dist/address-enrichment.js');
    const read = file => JSON.parse(gunzipSync(fs.readFileSync(file)));
    let initial = read(args[0]);
    let parent = initial.previousblockhash;
    await sql`INSERT INTO cursor(network,last_indexed_height,last_indexed_block_hash) VALUES('mainnet',${initial.height-1},${parent})`;
    for (const file of args) {
      const block = initial ?? read(file);
      initial = null;
      const result = await processBlock({ fetchBlock: async () => block }, 'mainnet', block.height, parent);
      if (result.reorg) throw Error('fixture reorg');
      parent = result.blockHash;
    }
    const source = { fetchTx: async id => read(path.join(path.dirname(args[0]), id+'.gz')) };
    while (await enrichNextAddressJob('mainnet', source)) {}
  } else throw Error('unknown mode');
} finally {
  await sql.end();
}
process.exit(0);
