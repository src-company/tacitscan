// Read-only. Run from indexer/ with Node 24, Foundry and local solc 0.8.39.
// node scripts/verify-starfish.mjs beta 1
import { decodeAbiParameters, sha256 } from "viem";
import { TOPIC, word, decodeLanded, decodePublished, publicWords } from "../src/vendor/starfish.js";
import { deployments } from "../src/starfish-scan.js";
import { checkLists } from "../src/starfish-verification.js";
import { verifySp1 } from "../src/starfish-verification-sp1.js";
import { verifyZiren } from "./starfish/replay.mjs";
import { setTimeout as delay } from "node:timers/promises";

const url = (process.env.EVM_RPC_URL_1 || process.env.RPC_ETH || "https://node.tacit.finance/eth")
  .split(",")[0]
  .trim();
let id = 0;
async function rpc(method, params) {
  for (let i = 0; i < 4; i++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(30000),
    });
    const data = response.ok ? await response.json() : null;
    if (data?.result != null) return data.result;
    if (response.status !== 429 && !/rate limit/i.test(data?.error?.message || "")) break;
    await delay(1250 * (i + 1));
  }
  throw new Error(method + " failed");
}

const network = process.argv[2],
  height = Number(process.argv[3]);
if (!["alpha", "beta"].includes(network) || !Number.isSafeInteger(height) || height < 1)
  throw new Error("Usage: node scripts/verify-starfish.mjs <alpha|beta> <height>");
const { address, start } = deployments[network];
if (BigInt(await rpc("eth_chainId", [])) !== 1n) throw new Error("Ethereum mainnet required");
const tip = Number(await rpc("eth_blockNumber", []));
let log;
for (let to = tip; to >= start && !log; to -= 50000) {
  [log] = await rpc("eth_getLogs", [
    {
      address,
      topics: [TOPIC.Landed, "0x" + word(height)],
      fromBlock: "0x" + Math.max(start, to - 49999).toString(16),
      toBlock: "0x" + to.toString(16),
    },
  ]);
}
if (
  !log ||
  log.removed ||
  log.address.toLowerCase() !== address ||
  log.topics[0] !== TOPIC.Landed ||
  BigInt(log.topics[1]) !== BigInt(height)
)
  throw new Error("No landing at that height");
const landing = decodeLanded(log);
const receipt = await rpc("eth_getTransactionReceipt", [landing.tx]);
const tx = await rpc("eth_getTransactionByHash", [landing.tx]);
if (
  tx.hash !== landing.tx ||
  receipt.transactionHash !== landing.tx ||
  BigInt(receipt.status) !== 1n ||
  tx.blockHash !== log.blockHash ||
  receipt.blockHash !== log.blockHash ||
  tx.to?.toLowerCase() !== address ||
  tx.input.slice(0, 10) !== "0x37755a56"
)
  throw new Error("Expected a direct canonical land() call");
const pub = receipt.logs.find(
  (l) =>
    l.address.toLowerCase() === address && l.topics[0] === TOPIC.Published && l.topics[1] === log.topics[1],
);
if (!pub) throw new Error("Publication missing");
const { lists, publicValues } = decodePublished(pub);
const [values, proofs] = decodeAbiParameters(
  [{ type: "bytes" }, { type: "bytes[]" }],
  "0x" + tx.input.slice(10),
);
if (
  values !== "0x" + publicValues ||
  landing.state !== "0x" + publicValues.slice(64, 128) ||
  landing.noteRoot !== "0x" + publicValues.slice(192, 256) ||
  sha256(values) !== landing.words ||
  !checkLists(lists, publicWords(publicValues).words)
)
  throw new Error("Commitment mismatch");
if (!verifySp1(values, proofs[1])) throw new Error("SP1 proof did not verify");
const stream = await verifyZiren(rpc, network, landing);
const canonical = await rpc("eth_getBlockByNumber", [log.blockNumber, false]);
if (canonical.hash !== log.blockHash) throw new Error("Reorg during verification");
console.log(
  JSON.stringify(
    {
      network,
      height,
      landing: landing.tx,
      publicValuesHash: landing.words,
      lists: true,
      sp1: true,
      ziren: true,
      stream,
    },
    null,
    2,
  ),
);
