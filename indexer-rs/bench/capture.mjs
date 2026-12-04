// Capture a frozen mainnet corpus with the same RPC normalization as the Node walker.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { BitcoinRpcClient } from '../../indexer/dist/rpc.js';
import { EsploraClient } from '../../indexer/dist/esplora.js';
import corpus from './results/corpus.json' with { type: 'json' };

const dir = process.argv[2];
if (!dir) throw Error('Usage: node capture.mjs DIRECTORY');
const rpc = new BitcoinRpcClient((process.env.BITCOIN_RPC_URL || 'https://bitcoin-rpc.publicnode.com').split(','));
const esplora = new EsploraClient(process.env.ESPLORA_URL || 'https://blockstream.info/api', process.env.ESPLORA_FALLBACK_URL);
await fs.mkdir(dir, { recursive: true });
async function capture(file, expected, fetch) {
  let bytes;
  try { bytes = gunzipSync(await fs.readFile(path.join(dir,file))); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    bytes = Buffer.from(JSON.stringify(await fetch()));
    await fs.writeFile(path.join(dir,file),gzipSync(bytes),{flag:'wx'});
  }
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest !== expected) throw Error(file+' differs from the recorded corpus; inspect provider serialization before comparing results');
}
for (const {height,hash,sha256} of corpus.blocks) {
  await capture('btc-'+height+'.gz',sha256,async()=>{
    const block=await rpc.fetchBlock(height);
    if (block.hash!==hash) throw Error('block hash mismatch at '+height);
    return block;
  });
}
for (const [id,sha] of Object.entries(corpus.transactions)) await capture(id+'.gz',sha,()=>esplora.fetchTx(id));
