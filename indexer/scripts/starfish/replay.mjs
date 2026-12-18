import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  sha256,
  toFunctionSelector,
} from "viem";
import pins from "./ziren-pins.json" with { type: "json" };

// Entry, kernel addresses and aggregate kernel hashes are pinned by Tacit
// contracts/starfish/{programs/pins.json,script/create3.json} at fea9b022e
// (alpha) and a956fa4ee (beta). Additionally pin the exact Ethereum runtime
// of each auxiliary module, including the STOP-prefixed kernel address table.
async function pinnedCode(rpc, pin) {
  const code = await rpc("eth_getCode", [pin.address, "latest"]);
  if (keccak256(code) !== pin.hash) throw new Error("Ziren runtime pin mismatch at " + pin.address);
  return code;
}

async function runtimes(rpc, p) {
  const codes = {};
  for (const key of ["entry", "tail", "closing", "cache", "driver", "table"]) {
    const pin = p[key];
    codes[pin.address] = await pinnedCode(rpc, pin);
  }
  const table = codes[p.table.address];
  if (!/^0x00([a-f0-9]{40})+$/.test(table)) throw new Error("Invalid kernel table");
  const kernels = table
    .slice(4)
    .match(/.{40}/g)
    .map((x) => "0x" + x);
  const hashes = [];
  for (let i = 0; i < kernels.length; i += 4) {
    const group = kernels.slice(i, i + 4);
    const batch = await Promise.all(group.map((k) => rpc("eth_getCode", [k, "latest"])));
    for (const [j, address] of group.entries()) {
      const code = batch[j];
      if (code === "0x") throw new Error("Missing kernel");
      hashes.push(encodeAbiParameters(parseAbiParameters("address,bytes32"), [address, keccak256(code)]));
      codes[address] = code;
    }
  }
  if (keccak256(concatHex(hashes)) !== p.kernelsHash) throw new Error("Ziren kernel hash mismatch");
  return codes;
}

const begin = toFunctionSelector("begin(bytes,bytes32,bytes)");
const alphaBegin = toFunctionSelector("begin(bytes,bytes32)");
const step = toFunctionSelector("step(uint256,bytes,bytes)");
const gate = "0x0000000000015049bb296f7709d3994b1ec5cd17";
const abi = parseAbi(["function begin(bytes,bytes32,bytes)", "function step(uint256,bytes,bytes)"]);

// Beta's optional gate checks the landing window and routes the proof to the
// same entry. Replay just the proof, not the leader's eligibility checks.
function entryInput(tx, entry, digest, first) {
  const selector = tx.input.slice(0, 10);
  if (
    tx.to?.toLowerCase() === entry &&
    (first ? selector === begin || selector === alphaBegin : selector === step)
  )
    return tx.input;
  const signature = first ? "begin(address,bytes,bytes,bytes)" : "step(address,bytes,uint256,bytes,bytes)";
  if (tx.to?.toLowerCase() !== gate || selector !== toFunctionSelector(signature))
    throw new Error("Unsupported Ziren transaction envelope");
  const [, publicValues, ...rest] = decodeAbiParameters(
    parseAbiParameters(first ? "address,bytes,bytes,bytes" : "address,bytes,uint256,bytes,bytes"),
    "0x" + tx.input.slice(10),
  );
  if (sha256(publicValues) !== digest) throw new Error("Stream gate digest mismatch");
  return encodeFunctionData({
    abi,
    functionName: first ? "begin" : "step",
    args: first ? [rest[0], digest, rest[1]] : rest,
  });
}

function forge(p, codes, calls, digest) {
  const root = mkdtempSync(join(tmpdir(), "starfish-replay-"));
  try {
    const payload = encodeAbiParameters(
      parseAbiParameters("address,address,address,address[],bytes[],bytes[],bytes32"),
      [
        p.entry.address,
        p.closing.address,
        p.driver.address,
        Object.keys(codes),
        Object.values(codes),
        calls,
        digest,
      ],
    );
    writeFileSync(join(root, "data.bin"), Buffer.from(payload.slice(2), "hex"));
    writeFileSync(
      join(root, "foundry.toml"),
      `[profile.default]
solc_version = "0.8.39"
fs_permissions = [{access = "read", path = "./data.bin"}]
evm_version = "prague"
chain_id = 1
gas_limit = 500000000
`,
    );
    mkdirSync(join(root, "test"));
    copyFileSync(new URL("./Replay.t.sol", import.meta.url), join(root, "test/Replay.t.sol"));
    const run = spawnSync("forge", ["test", "--offline", "--match-test", "testStream"], {
      cwd: root,
      encoding: "utf8",
      timeout: 60000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    if (run.error) throw run.error;
    if (run.status !== 0 || !run.stdout.includes("[PASS]"))
      throw new Error("Ziren replay failed: " + run.stdout.slice(-600) + run.stderr.slice(-350));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function verifyZiren(rpc, network, landing) {
  const p = pins[network];
  const entry = p.entry.address;
  // Stream progress and final settlement both index the public values digest.
  const topics = [
    "0x51110f31df4665be705f9a8fb0974246280261460ac211bc834e18cdfe8e5309",
    "0xba1889d425a72dc035cec0a8cee293a55033622e2644a2291eb14ce802f803fb",
  ];
  const logs = await rpc("eth_getLogs", [
    {
      address: entry,
      topics: [topics, landing.words],
      fromBlock: "0x" + Math.max(0, landing.block - 49999).toString(16),
      toBlock: "0x" + landing.block.toString(16),
    },
  ]);
  if (!logs.length || logs.at(-1).topics[0] !== topics[1])
    throw new Error("No completed stream in the 50,000 Ethereum blocks before landing");
  const hashes = [...new Set(logs.map((l) => l.transactionHash))];
  const calls = [];
  for (const hash of hashes) {
    const tx = await rpc("eth_getTransactionByHash", [hash]);
    if (tx.hash !== hash || tx.blockHash !== logs.find((l) => l.transactionHash === hash).blockHash)
      throw new Error("Stream transaction mismatch");
    calls.push(entryInput(tx, entry, landing.words, !calls.length));
  }
  const code = await runtimes(rpc, p);
  forge(p, code, calls, landing.words);
  return hashes;
}
