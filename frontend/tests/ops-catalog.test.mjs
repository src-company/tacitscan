// Run: pnpm test   (node --test tests/). ops.ts has no imports, so it is transpiled with the repo's own
// TypeScript and loaded from a data: URL; protocol.ts is read as text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const src = (p) => readFileSync(new URL(`../src/lib/${p}`, import.meta.url), 'utf8');
const js = ts.transpileModule(src('ops.ts'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const ops = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

// Names format.ts listed by hand before it was switched to the catalog.
const LEGACY_FORMAT_NAMES = ['CETCH','CXFER','T_MINT','T_BURN','T_AXFER','T_PETCH','T_PMINT','T_DEPOSIT','T_WITHDRAW','T_DROP',
  'T_DCLAIM','T_AXFER_VAR','T_CXFER_BPP','T_WRAPPER_ATTEST','T_SLOT_MINT','T_SLOT_BURN','T_SLOT_ROTATE','T_SLOT_SPLIT',
  'T_SLOT_MERGE','T_CBTC_TAC_DEPOSIT','T_CBTC_TAC_FORCE_CLOSE','T_CTAC_LIEN_SPLIT','T_BRIDGE_DEPOSIT','T_BRIDGE_BURN',
  'T_BRIDGE_ROTATE','T_BRIDGE_NOTE','UNKNOWN','cetch','t_petch','T_POOL_BRIDGE_BURN','T_CETCH','T_CXFER'];

const proto = src('protocol.ts');
const currentOps = [...proto.match(/CURRENT_OPS = \{([\s\S]*?)\} as const/)[1].matchAll(/'(T_[A-Z0-9_]+)'/g)].map((m) => m[1]);
const transferOps = [...proto.match(/TRANSFER_OPS = \[([\s\S]*?)\]/)[1].matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);
const reservedOps = [...proto.match(/RESERVED_OPS = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);

test('parsed the expected name lists', () => {
  assert.ok(currentOps.length >= 24, `CURRENT_OPS parsed as ${currentOps.length}`);
  assert.ok(transferOps.length >= 9 && reservedOps.length === 3);
});

for (const [label, names] of [['CURRENT_OPS', currentOps], ['TRANSFER_OPS', transferOps], ['RESERVED_OPS', reservedOps], ['format.ts legacy names', LEGACY_FORMAT_NAMES]]) {
  test(`every ${label} name has a catalog entry with a real summary`, () => {
    for (const n of names) {
      const e = ops.opInfo(n);
      assert.ok(e, `missing catalog entry: ${n}`);
      assert.ok(e.summary.trim().length > 30, `empty summary: ${n}`);
      assert.ok(e.title.trim().length > 0, `empty title: ${n}`);
      assert.ok(!/decoding alone|current protocol operation/i.test(e.summary), `placeholder wording: ${n}`);
    }
  });
}

test('catalog entries are well formed and unique', () => {
  const families = new Set(ops.OP_FAMILIES.map((f) => f.key));
  const seen = new Set();
  for (const e of ops.OP_CATALOG) {
    assert.ok(!seen.has(e.name), `duplicate ${e.name}`);
    seen.add(e.name);
    assert.ok(families.has(e.family), `bad family ${e.name}`);
    assert.ok(['current', 'legacy', 'reserved'].includes(e.status));
    assert.ok(e.icon, `no icon ${e.name}`);
    assert.ok(e.summary.endsWith('.'), `one sentence ending in a period: ${e.name}`);
    assert.equal((e.summary.match(/\. [A-Z]/g) ?? []).length, 0, `more than one sentence: ${e.name}`);
  }
});

test('stories read from decoded fields', () => {
  const s = ops.opStory('T_BTC_SPEND', { inputCount: 2, notes: [{}, {}], exit: { vout: 1 } });
  assert.match(s.detail, /2 hidden notes/);
  assert.ok(ops.opStory('T_POOL_BRIDGE_BURN', {}));
  assert.ok(ops.opStory('T_CROSSOUT_MINT', {}));
  assert.ok(ops.opStory('T_BTC_SHIELD', { inputCount: 1, notes: [{}] }));
  assert.equal(ops.opStory('CXFER', {}), null);
});
