import { setTimeout as sleep } from "node:timers/promises";
import { db } from "./db.js";
import { starfishRpc } from "./starfish-rpc.js";
import { deployments, scanBatch } from "./starfish-scan.js";
import { starfishStore } from "./starfish-store.js";

export async function runStarfish(url: string) {
  const request = starfishRpc(url);
  await Promise.all(
    Object.entries(deployments).map(async ([name, deployment]) => {
      const store = starfishStore(db, deployment.address);
      for (;;) {
        try {
          const behind = await scanBatch(request, deployment, store);
          await sleep(behind ? 250 : 12_000);
        } catch (error) {
          console.error(
            `[starfish:${name}] retrying in 15s`,
            error instanceof Error ? error.message : "scan failed",
          );
          await sleep(15_000);
        }
      }
    }),
  );
}
