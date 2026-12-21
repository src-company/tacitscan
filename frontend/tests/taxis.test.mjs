// The Taxis transaction page: which demo a transaction belongs to, what its witness shows, and the figures shown for it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { taxisHits, witnessNote, whenUtc, sats, satPerVb, vbytes, shortAddr, confirmations, taxisDemoUrl } from "../src/lib/taxis.ts";

const DATA = JSON.parse(readFileSync(new URL("../src/data/taxis.json", import.meta.url), "utf8"));
const PAGE = readFileSync(new URL("../src/pages/taxis/tx/[txid].astro", import.meta.url), "utf8");
const TX_PAGE = readFileSync(new URL("../src/pages/tx/[txid].astro", import.meta.url), "utf8");

// the twelve Bitcoin transactions of the five finished demos: public on the chain and on tacit.finance/taxis
const TXS = {
  "eth-75": ["4ccff1752f3689260ff479dc5dc0b31dfd8cd2952892a3b746f615dfdd329682", "e20db2a3e5c119a6a4bc6b12ad8be7017eb9bde36fbecc64e5be99ccee55b513"],
  "eth-canary": ["b1e7e497a20180d269fe8312b7c4a399aa6212415d0cdd2e2f41a5f0b50af44f", "b23b3f6ce0b87d5ab373c2ec05a320c75f9cd748cc72393b17126ac6b13a4cea"],
  vending: ["915b3c597866513af42a954f9e91f8d2c939b5928c0e33a66d980521482c3664", "d421981ea953297c79c5fe11b4a960c492bea21e236567dadf21f1977abd6899", "97a8239f9f32a3faae970305ed8a793e814d14e16d3ea9829c5490bfc6a1d175"],
  tripwire: ["ec94eb663d7658deae341d67c03d2570a109a1d925f32fe6afb9ea6120ab97ef", "892cfaba1d5634c27e151218ded11389bee71dc3d532e733f0bdf09b83228da4", "90a3666cd5084c87d5bb7f023b2892cee02cc762d92909b633828e7a1ba7c6e7"],
  "claimant-bound": ["6a540eca197dac790b8429453c209a54db8c20b5b4301d34ba447ba8819a913d", "e10f2b490d5adfad27b056af8aaf2a32e8f850306706f6602c50617180a9fc28"],
};

test("the data file holds the five finished demos with a plain sentence, an anchor on the demo page, a kind, and six steps each (four for the claimant-bound output)", () => {
  assert.deepEqual(DATA.stories.map((s) => s.id), ["eth-75", "eth-canary", "vending", "tripwire", "claimant-bound"]);
  assert.deepEqual(DATA.stories.map((s) => s.kind), ["balance", "balance", "vending", "tripwire", "bound"]);
  for (const s of DATA.stories) {
    assert.equal(s.anchor, `demo-${s.id}`);
    assert.match(s.plain, /^[A-Z].*\.$/, `${s.id}: a plain sentence`);
    assert.ok(s.title && s.route && s.summary && s.headline);
    assert.equal(s.steps.length, s.id === "claimant-bound" ? 4 : 6, s.id);
    for (const t of s.steps) assert.ok(t.label && t.note && ["chain", "log"].includes(t.src), `${s.id}/${t.label}`);
  }
});

test("every Bitcoin transaction in the data is 64 lowercase hex, in one demo only, and the twelve that are public are all there", () => {
  const seen = new Map();
  for (const s of DATA.stories) for (const t of s.steps) if (t.tx) {
    assert.match(t.tx, /^[0-9a-f]{64}$/);
    assert.equal(seen.has(t.tx), false, `${t.tx} is in two demos`);
    seen.set(t.tx, s.id);
    assert.ok(Number.isInteger(t.block) && t.block > 980_000, `${s.id}/${t.label}: a block`);
  }
  assert.deepEqual([...seen.keys()].sort(), Object.values(TXS).flat().sort());
  for (const [id, list] of Object.entries(TXS)) for (const tx of list) assert.equal(seen.get(tx), id);
});

test("a transaction is found in its demo at its step, whatever the case; anything else finds nothing", () => {
  for (const [id, list] of Object.entries(TXS)) for (const tx of list) {
    for (const q of [tx, tx.toUpperCase()]) {
      const hits = taxisHits(DATA, q);
      assert.equal(hits.length, 1, `${id} ${q.slice(0, 8)}`);
      assert.equal(hits[0].run.id, id); assert.equal(hits[0].step.tx, tx); assert.equal(hits[0].run.steps[hits[0].index], hits[0].step);
    }
  }
  const sweep = taxisHits(DATA, TXS["eth-75"][1])[0];
  assert.equal(sweep.step.label, "Spent on Bitcoin"); assert.equal(sweep.step.block, 980938);
  assert.equal(taxisHits(DATA, TXS["eth-75"][0])[0].step.label, "Bitcoin output funded");
  assert.equal(taxisHits(DATA, TXS.tripwire[1])[0].step.label, "Trigger coin spent");
  const [bf, bs] = TXS["claimant-bound"].map((t) => taxisHits(DATA, t)[0]);
  assert.deepEqual([bf.step.label, bf.step.block, bf.index, bf.run.title], ["Bitcoin output funded", 981052, 1, "Claimant-bound output"]);
  assert.deepEqual([bs.step.label, bs.step.block, bs.index], ["Spent with both keys", 981053, 3]);
  assert.deepEqual(bf.run.steps.filter((s) => s.src === "log").map((s) => s.label), ["Output made", "Each key tried alone"], "the two steps with no transaction are marked as read from our log");
  for (const bad of ["", "abc", "0".repeat(64), "g".repeat(64), `${TXS.vending[0]}00`, null, undefined, 5]) assert.deepEqual(taxisHits(DATA, bad), [], String(bad));
});

test("a spend with one 64 or 65 byte witness item is called a key-path spend; no other shape is", () => {
  const sig = (bytes) => "ab".repeat(bytes);
  for (const bytes of [64, 65]) assert.match(witnessNote([{ witness: [sig(bytes)] }]), new RegExp(`^One ${bytes}-byte signature: a Taproot key-path spend\\.`));
  assert.match(witnessNote([{ witness: [sig(64)] }]), /looks like any other payment; the proof stays off chain\.$/);
  assert.equal(witnessNote([{ witness: [sig(64)] }], "balance"), witnessNote([{ witness: [sig(64)] }]), "a run that opens a lock says the proof stays off chain");
  assert.equal(witnessNote([{ witness: [sig(64)] }], "bound"), "One 64-byte signature: a Taproot key-path spend. On chain it looks like any other payment.", "the claimant-bound output has no proof in it, and does not mention one");
  assert.equal(witnessNote([{ witness: [sig(72), sig(33)] }]), null, "a wallet spend with a signature and a key");
  assert.equal(witnessNote([{ witness: [sig(63)] }]), null);
  assert.equal(witnessNote([{ witness: [sig(66)] }]), null);
  assert.equal(witnessNote([{ witness: [sig(64)] }, { witness: [sig(64)] }]), null, "two inputs");
  assert.equal(witnessNote([{ witness: ["zz".repeat(64)] }]), null, "not hex");
  for (const none of [undefined, [], [{}], [{ witness: [] }], [{ witness: "x" }]]) assert.equal(witnessNote(none), null);
});

test("figures are written the way the rest of the explorer writes them", () => {
  assert.equal(whenUtc("2026-12-20T14:27:38Z"), "20 Dec 2026 14:27 UTC");
  assert.equal(whenUtc("2026-12-20T00:05:00Z"), "20 Dec 2026 00:05 UTC", "midnight is 00, not 24");
  assert.equal(whenUtc(Date.UTC(2026, 11, 19, 15, 6, 45)), "19 Dec 2026 15:06 UTC");
  assert.equal(whenUtc("not a date"), "");
  assert.equal(sats(6850), "6,850 sats"); assert.equal(sats(700), "700 sats");
  assert.equal(satPerVb(150, 396), "1.52 sat/vB"); assert.equal(vbytes(396), "99 vB"); assert.equal(vbytes(397), "100 vB");
  assert.equal(satPerVb(undefined, 396), null); assert.equal(satPerVb(150, 0), null); assert.equal(vbytes(undefined), null);
  assert.equal(shortAddr("bc1qgg04h9wcnfrwmn0lppcmym553hn6avjqzcvy9u"), "bc1qgg04h9\u2026zcvy9u"); assert.equal(shortAddr("bc1qshort"), "bc1qshort");
  assert.equal(confirmations(980938, 980940), 3); assert.equal(confirmations(980938, 980938), 1);
  assert.equal(confirmations(980938, 980937), null); assert.equal(confirmations(980938, null), null); assert.equal(confirmations(undefined, 980940), null);
  assert.equal(taxisDemoUrl(DATA.stories[0]), "https://tacit.finance/taxis/#demo-eth-75");
});

test("the page reads the node, tells when it cannot, answers 400 for a bad id and 404 for a transaction that is in no demo", () => {
  assert.match(PAGE, /fetchTaxisTx\(txid\)/); assert.match(PAGE, /nodeTipHeight\(\)/); assert.match(PAGE, /witnessNote\(tx\.vin, run\.kind\)/);
  assert.match(PAGE, /Our Bitcoin node could not be reached just now/);
  assert.match(PAGE, /status: 400/); assert.match(PAGE, /status: 404/);
  assert.doesNotMatch(PAGE, /set:html/, "the page writes text, not markup");
});

test("/tx/<txid> hands a Taxis transaction to the page, after the Tacit lookups and before it answers 404", () => {
  const rewrite = TX_PAGE.indexOf("Astro.rewrite(`/taxis/tx/");
  assert.ok(rewrite > 0, "the hook is there");
  assert.ok(rewrite > TX_PAGE.indexOf("getEnvelopeByCommitTxid(txid)"), "after the commit lookup");
  assert.ok(rewrite < TX_PAGE.indexOf("No Tacit envelope at txid"), "before the 404");
  assert.match(TX_PAGE, /if \(!row && taxisHits\(taxisData as unknown as TaxisData, txid\)\.length\) return Astro\.rewrite/);
});
