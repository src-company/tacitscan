// One Bitcoin transaction as the Esplora API shows it: from our own node first, the public hosts after it.
import { NODE_API } from "./amm-view";
import type { EsploraTx } from "./taxis";

export async function fetchTaxisTx(txid: string): Promise<EsploraTx | null> {
  for (const base of [NODE_API(), "https://mempool.space/api", "https://blockstream.info/api"]) {
    try {
      const r = await fetch(`${base}/tx/${txid}`, { signal: AbortSignal.timeout(3000), headers: { "user-agent": "tacitscan-frontend/0.1" } });
      if (!r.ok) continue;
      const j = (await r.json()) as EsploraTx;
      if (j && j.txid === txid && Array.isArray(j.vin) && Array.isArray(j.vout)) return j;
    } catch { /* the next host */ }
  }
  return null;
}
