import type { APIRoute } from "astro";
import { getCursor, getIndexerWriter } from "../../lib/queries";
import { getChainTipSample } from "../../lib/tip";

import { bitcoinIndexHealthy, INDEX_RECENT_MS } from "../../lib/status";

export const prerender = false;

const STALE_AFTER_SEC = INDEX_RECENT_MS / 1000;

export const GET: APIRoute = async () => {
  const network = import.meta.env.PUBLIC_NETWORK ?? "mainnet";
  const [cursor, sample, writer] = await Promise.all([
    getCursor(network), getChainTipSample(4000), getIndexerWriter(network),
  ]);
  const tip = sample?.height ?? null;

  if (!cursor) {
    return json(
      {
        healthy: false,
        reason: "no cursor row — indexer never ran against this DB",
        network,
        writer,
      },
      503,
    );
  }

  const updatedMs = new Date(cursor.updatedAt).getTime();
  const lagSeconds = Math.floor((Date.now() - updatedMs) / 1000);
  const blocksBehindTip = tip !== null ? Math.max(0, tip - cursor.lastIndexedHeight) : null;
  const healthy = bitcoinIndexHealthy(cursor.lastIndexedHeight, lagSeconds, tip, Number(process.env.CONFIRMATION_DEPTH ?? 1));

  return json(
    {
      healthy,
      network,
      writer,
      lastIndexedHeight: cursor.lastIndexedHeight,
      lastIndexedBlockHash: cursor.lastIndexedBlockHash,
      cursorUpdatedAt: cursor.updatedAt,
      lagSeconds,
      staleAfterSec: STALE_AFTER_SEC,
      chainTip: tip,
      blocksBehindTip,
    },
    healthy ? 200 : 503,
  );
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}
