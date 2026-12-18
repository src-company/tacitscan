// Resume to a pinned Ethereum head. --replay replaces the selected deployment
// starting at its creation block. Stop its concurrent worker for a full replay.
import "../src/rpc-config.js";
import { db } from "../src/db.js";
import { starfishRpc } from "../src/starfish-rpc.js";
import { deployments, scanBatch } from "../src/starfish-scan.js";
import { starfishStore } from "../src/starfish-store.js";
import { parseArgs } from "node:util";

async function main() {
  const { values } = parseArgs({
    options: {
      network: { type: "string" },
      to: { type: "string" },
      replay: { type: "boolean" },
      apply: { type: "boolean" },
    },
  });
  const name = values.network;
  if (name !== "alpha" && name !== "beta") throw new Error("Specify --network alpha or --network beta");
  if (!process.env.EVM_RPC_URL_1) throw new Error("Set EVM_RPC_URL_1 or RPC_ETH");
  const deployment = deployments[name];
  const rpc = starfishRpc(process.env.EVM_RPC_URL_1);
  if (BigInt(await rpc<string>("eth_chainId")) !== 1n) throw new Error("Expected Ethereum mainnet");
  const head = Number(await rpc<string>("eth_blockNumber"));
  const target = values.to === undefined ? head : Number(values.to);
  if (!Number.isSafeInteger(target) || target < deployment.start || target > head)
    throw new Error("Expected --to between deployment and the Ethereum head");
  const tip = "0x" + target.toString(16);
  const request = (method: string, params: unknown[]) =>
    method === "eth_blockNumber" ? Promise.resolve(tip) : rpc(method, params);
  const store = starfishStore(db, deployment.address);
  const current = await store.cursor();
  if (!values.replay && current && target < current.scannedThrough)
    throw new Error("Target precedes the checkpoint. Use a separate database for historical replay.");
  const from =
    values.replay || !current || (current.snapshot as { schemaVersion?: number }).schemaVersion !== 2
      ? deployment.start
      : current.scannedThrough + 1;
  console.log(name, values.replay ? "replay" : "resume", from, "through", Number(tip));
  if (!values.apply) return console.log("Dry run. Pass --apply to commit each checked range.");
  let replay = !!values.replay;
  for (;;) {
    const behind = await scanBatch(request, deployment, store, { replay });
    replay = false;
    const saved = await store.cursor();
    console.log(name, "Ethereum", saved?.scannedThrough, "Starfish", saved?.height);
    if (!behind) break;
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : "Starfish scan failed");
    process.exit(1);
  },
);
