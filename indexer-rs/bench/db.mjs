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
  } else if (mode === 'dump') {
    for (const table of tables) {
      const rows = await sql.unsafe('SELECT to_jsonb(t) - $1::text[] AS r FROM '+table+' t ORDER BY 1',[volatile]);
      console.log(JSON.stringify({table, rows: rows.map(r => r.r)}));
    }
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
