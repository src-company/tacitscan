// Run against a migrated, disposable Postgres database, using TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import postgres from 'postgres';

test('an address lookup survives throttling and re-inclusion during the fetch', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { enrichNextAddressJob } = await import('../src/address-enrichment.ts');
  const network = 'test-' + randomUUID();
  const sql = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  t.after(async () => {
    await sql`DELETE FROM address_enrichment_jobs WHERE network=${network}`;
    await sql`DELETE FROM tx_addresses WHERE network=${network}`;
    await sql.end();
  });
  const txid = 'a'.repeat(64), blockHash = 'b'.repeat(64), replacement = 'c'.repeat(64);
  const out = { scriptpubkey_type: 'v1_p2tr', scriptpubkey_address: 'test-address' };
  const tx = { txid, status: { confirmed: true, block_hash: blockHash }, vin: [{ prevout: out }], vout: [out, out] };
  await sql`INSERT INTO address_enrichment_jobs(network,txid,block_hash,block_height)
    VALUES (${network},${txid},${blockHash},100)`;
  await assert.rejects(enrichNextAddressJob(network, { fetchTx: async () => { throw Error('429'); } }), /429/);
  assert.equal(await enrichNextAddressJob(network, { fetchTx: () => assert.fail('retried too early') }), false);
  await sql`UPDATE address_enrichment_jobs SET next_attempt_at=now() WHERE network=${network}`;
  await enrichNextAddressJob(network, { fetchTx: async () => {
    await sql`UPDATE address_enrichment_jobs SET block_hash=${replacement} WHERE network=${network}`;
    return tx;
  }});
  assert.equal((await sql`SELECT 1 FROM tx_addresses WHERE network=${network}`).length, 0);
  await enrichNextAddressJob(network, { fetchTx: async () => ({ ...tx, status: { confirmed: true, block_hash: replacement } }) });
  assert.deepEqual((await sql`SELECT role FROM tx_addresses WHERE network=${network} ORDER BY role`).map(r=>r.role), ['input','output']);
  assert.equal((await sql`SELECT 1 FROM address_enrichment_jobs WHERE network=${network}`).length, 0);
});
