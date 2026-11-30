// Registry checks. Run: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { getAddress, isAddress } from "viem";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../src/lib/contracts.ts"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "contracts-test-"));
const out = join(dir, "contracts.mjs");
writeFileSync(out, ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
const m = await import(pathToFileURL(out).href);
const { CONTRACTS, labelAddress, addressText, ICON_SRC, FAMILY_LABEL, TOKENS } = m;

test("every address is valid and EIP-55 checksummed", () => {
  for (const c of CONTRACTS) {
    assert.ok(isAddress(c.address, { strict: false }), `${c.key} is not an address`);
    assert.equal(c.address, getAddress(c.address), `${c.key} is not checksummed`);
    assert.equal(c.etherscan, `https://etherscan.io/address/${c.address}`);
  }
});

test("no duplicate addresses, keys or names", () => {
  for (const f of ["address", "key", "name"]) {
    const seen = new Set();
    for (const c of CONTRACTS) {
      const v = f === "address" ? c.address.toLowerCase() : c[f];
      assert.ok(!seen.has(v), `duplicate ${f}: ${v}`);
      seen.add(v);
    }
  }
});

test("every entry has a role sentence, a known family and a real icon file", () => {
  for (const c of CONTRACTS) {
    assert.match(c.role, /^[A-Z].*[.]$/, `${c.key} role should be one sentence`);
    assert.ok(c.role.length >= 30 && c.role.length < 330, `${c.key} role length`);
    assert.ok(c.name.length > 0 && c.name.length <= 40, `${c.key} name`);
    assert.ok(FAMILY_LABEL[c.family], `${c.key} family`);
    assert.ok(c.source, `${c.key} source`);
    assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(c.name + c.role), `${c.key} has an emoji`);
    if (c.icon) {
      assert.ok(ICON_SRC[c.icon], `${c.key} icon key`);
      assert.ok(existsSync(join(here, "../public", ICON_SRC[c.icon])), `${c.key} icon file`);
    }
  }
});

test("the headline contracts are present", () => {
  for (const k of ["ConfidentialPool", "TacitBlocks", "TAC", "tacBTC", "tacUSD", "wTAC", "TACD", "TACE", "FarmManager", "PrecisionFarm", "TacAirdrop", "TacBuyback", "ProjectZombi", "OpsMultisig"]) {
    assert.ok(CONTRACTS.some((c) => c.key === k), k);
  }
  assert.deepEqual(TOKENS.map((t) => t.symbol).sort(), ["TAC", "TACD", "TACE", "tacBTC", "tacUSD", "wTAC"]);
});

test("labelAddress is case-insensitive and null for strangers", () => {
  const tac = CONTRACTS.find((c) => c.key === "TAC");
  assert.equal(labelAddress(tac.address).key, "TAC");
  assert.equal(labelAddress(tac.address.toLowerCase()).key, "TAC");
  assert.equal(labelAddress(tac.address.toUpperCase().replace("0X", "0x")).key, "TAC");
  assert.equal(labelAddress("0x0000000000000000000000000000000000000001"), null);
  assert.equal(labelAddress(""), null);
  assert.equal(labelAddress(null), null);
  assert.equal(addressText(tac.address.toLowerCase()), "TAC");
  assert.match(addressText("0x0000000000000000000000000000000000000001"), /^0x000000…000001$/);
});
