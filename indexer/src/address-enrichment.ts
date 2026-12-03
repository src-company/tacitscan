import { sql } from 'drizzle-orm';
import { db, schema, type DB } from './db.js';
import type { EsploraTx } from './esplora.js';
import type { BitcoinDataSource } from './source.js';

export const needsPrevouts = (tx: EsploraTx) => tx.vin.some(input => !input.is_coinbase && !input.prevout);

export async function saveAddresses(writer: DB, network: string, tx: EsploraTx) {
  const rows: (typeof schema.txAddresses.$inferInsert)[] = [];
  for (const [role, outputs] of [['output', tx.vout], ['input', tx.vin.map(v => v.prevout)]] as const) {
    const seen = new Set<string>();
    for (const output of outputs) {
      const address = output?.scriptpubkey_address;
      if (output?.scriptpubkey_type !== 'v1_p2tr' || !address || seen.has(address)) continue;
      seen.add(address);
      rows.push({ network, txid: tx.txid, address, role });
    }
  }
  if (rows.length) await writer.insert(schema.txAddresses).values(rows).onConflictDoNothing();
}

export async function enrichNextAddressJob(network: string, source: BitcoinDataSource) {
  const [job] = await db.execute<{txid: string; block_hash: string}>(sql`
    SELECT txid, block_hash FROM address_enrichment_jobs WHERE network=${network} AND next_attempt_at<=now()
    ORDER BY next_attempt_at, block_height LIMIT 1`);
  if (!job) return false;
  try {
    const tx = await source.fetchTx(job.txid);
    if (tx.txid !== job.txid || tx.status.block_hash !== job.block_hash || !tx.status.confirmed || needsPrevouts(tx)) {
      throw new Error('Incomplete or mismatched confirmed transaction');
    }
    await db.transaction(async t => {
      // Serialise with rewind and re-inclusion. A removed job may have been replaced under a new hash.
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${network}),81420)`);
      const removed = await t.execute(sql`DELETE FROM address_enrichment_jobs WHERE network=${network}
        AND txid=${job.txid} AND block_hash=${job.block_hash} RETURNING txid`);
      if (removed.length) await saveAddresses(t as unknown as DB, network, tx);
    });
  } catch (error) {
    await db.execute(sql`UPDATE address_enrichment_jobs SET next_attempt_at=now()+interval '1 minute'
      WHERE network=${network} AND txid=${job.txid} AND block_hash=${job.block_hash}`);
    throw error;
  }
  return true;
}

export async function runAddressEnrichment(network: string, source: BitcoinDataSource) {
  for (;;) {
    try {
      if (await enrichNextAddressJob(network, source)) continue;
    } catch (error) {
      console.warn('[addresses] retrying deferred lookup', error instanceof Error ? error.message : 'lookup failed');
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}
