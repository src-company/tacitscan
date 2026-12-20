// Generates src/data/taxis.json: the Taxis runs on mainnet and the Bitcoin transactions in them, from the data file
// of tacit.finance/taxis, so that tacitscan can tell what each of those transactions did.
//   node scripts/gen-taxis.mjs [path or URL of demos.json]     (default https://tacit.finance/taxis/demos.json)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = process.argv[2] || "https://tacit.finance/taxis/demos.json";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "../src/data/taxis.json");
const text = /^https?:\/\//.test(SRC) ? await (await fetch(SRC)).text() : readFileSync(SRC, "utf8");
const d = JSON.parse(text);

const HEX64 = /^[0-9a-f]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const must = (ok, what) => { if (!ok) throw new Error(`demos.json: ${what}`); };

// one step of a run: what it was, and the chain data it points at, if it was read from a chain
function step(s, where) {
  must(typeof s.label === "string" && typeof s.note === "string", `${where}: a step needs a label and a note`);
  must(s.src === "chain" || s.src === "log", `${where}/${s.label}: src is chain or log`);
  const o = { label: s.label, note: s.note, src: s.src };
  if (s.btc) {
    must(HEX64.test(s.btc.tx), `${where}/${s.label}: btc.tx is 64 lowercase hex`);
    must(Number.isInteger(s.btc.block) && s.btc.block > 0, `${where}/${s.label}: btc.block`);
    o.tx = s.btc.tx;
    o.block = s.btc.block;
  }
  if (s.eth) {
    must(Number.isInteger(s.eth.block) && s.eth.block > 0, `${where}/${s.label}: eth.block`);
    must(!s.eth.address || ADDR.test(s.eth.address), `${where}/${s.label}: eth.address`);
    o.ethBlock = s.eth.block;
    if (s.eth.address) o.ethAddress = s.eth.address;
  }
  if (s.at) {
    must(!Number.isNaN(Date.parse(s.at)), `${where}/${s.label}: at is a date`);
    o.at = s.at;
  }
  return o;
}

function story(id, anchor, title, route, summary, headline, steps) {
  must(summary && headline && steps?.length, `${id}: summary, headline and steps`);
  return { id, anchor, title, route, summary, headline, steps: steps.map((s) => step(s, id)) };
}

// the 75 ETH lock is the tracker's result on the page; the others are its three finished demo cards
const r = d.tracker?.result;
must(r?.status === "done", "tracker.result is done");
const stories = [
  story("eth-75", "tk-result", "The 75 ETH lock", "Ethereum to Bitcoin", r.summary, r.headline, r.steps),
  ...d.demos.filter((x) => x.status === "done").map((x) => story(x.id, `demo-${x.id}`, x.title, x.route, x.summary, x.headline, x.steps)),
];

const seen = new Map();
for (const s of stories) for (const t of s.steps) if (t.tx) {
  must(!seen.has(t.tx), `${s.id}: ${t.tx} is also in ${seen.get(t.tx)}`);
  seen.set(t.tx, s.id);
}

writeFileSync(OUT, JSON.stringify({ source: "https://tacit.finance/taxis/", updated: d.updated, stories }, null, 2) + "\n");
console.log(`${OUT}: ${stories.length} runs, ${seen.size} Bitcoin transactions`);
