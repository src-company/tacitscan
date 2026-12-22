import assert from 'node:assert/strict';
import test from 'node:test';

test('pending outputs retry without a checkpoint and final verdicts require one', async () => {
  process.env.DATABASE_URL ??= 'postgresql://localhost/unused';
  const { checkOutputVerdict } = await import('../src/accepted-state.ts');
  const { PROTOCOL_REVISION } = await import('../src/protocol.ts');
  const job = { txid: 'a'.repeat(64), vout: 1, block_hash: 'b'.repeat(64) };
  const identity = { network: 'mainnet', sourceRevision: PROTOCOL_REVISION, txid: job.txid, vout: 1 };
  const check = fields => checkOutputVerdict({ ...identity, ...fields }, 'mainnet', 'epoch', job);
  assert.throws(() => check({ decision: 'pending' }), /Acceptance undecided/);
  assert.throws(() => check({ decision: 'pending', vout: 0 }), /identity\/checkpoint mismatch/);
  for (const decision of ['accepted', 'rejected']) {
    assert.throws(() => check({ decision }), /identity\/checkpoint mismatch/);
    assert.throws(() => check({ decision, blockHash: job.block_hash, epoch: 'old' }), /identity\/checkpoint mismatch/);
    check({ decision, blockHash: job.block_hash, epoch: 'epoch' });
  }
});
