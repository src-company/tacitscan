// Explicit RPC lists retain round-robin failover; signet has no default RPC.
const DEFAULT_MAINNET_RPC_URLS = [
  "https://bitcoin-rpc.publicnode.com",
];

export interface Config {
  network: string;
  // One or more Bitcoin JSON-RPC endpoints, tried round-robin. Defaults to
  // the public provider above on mainnet; override (single or comma-
  // separated) via BITCOIN_RPC_URL.
  rpcUrls: string[];
  esploraUrl: string;
  esploraFallback?: string;
  esploraMirrors: string[];
  // Maestro (gomaestro.org) is Esplora-compatible at the URL level but
  // requires an `api-key` header. When MAESTRO_API_KEY is set we slot
  // it between dRPC and mempool.space in the fallback chain — gives us
  // 10 req/s headroom for the tx-fetch heavy paths (mempool poller,
  // address harvester) without burning the free mempool.space allowance.
  maestroUrl: string;
  maestroApiKey?: string;
  startHeight: number;
  confirmationDepth: number;
  tipPollSec: number;
  backfillBatch: number;
  maxReorgDepth: number;
}

export function loadConfig(): Config {
  const network = process.env.BITCOIN_NETWORK ?? "mainnet";
  if (!["mainnet","signet"].includes(network)) throw new Error("Unsupported BITCOIN_NETWORK");
  const rpcUrls = resolveRpcUrls(network);
  const esploraUrl = process.env.ESPLORA_URL ?? (network === "signet" ? "https://mempool.space/signet/api" : "https://mempool.space/api");
  const esploraFallback = process.env.ESPLORA_FALLBACK_URL || undefined;
  const publicMainnet = network === "mainnet" && esploraUrl.replace(/\/+$/, "") === "https://mempool.space/api"
    && (!esploraFallback || esploraFallback.replace(/\/+$/, "") === "https://blockstream.info/api");
  const mirrors = process.env.ESPLORA_MIRROR_URLS ?? (publicMainnet ? "https://mempool.emzy.de/api,https://mempool.bitaroo.net/api" : "");
  const esploraMirrors = mirrors.split(",").map(url => url.trim()).filter(Boolean);
  const maestroUrl = process.env.MAESTRO_URL ?? "https://xbt-mainnet.gomaestro-api.org/v0";
  const maestroApiKey = process.env.MAESTRO_API_KEY || undefined;
  const startHeight = Number(process.env.START_HEIGHT ?? 860000);
  // Default 1: indexer stays exactly one block behind tip. Reorgs are
  // rare on Bitcoin (≥2 ~once/year, ≥3 effectively never since 2013)
  // and the walk-back code handles them — paying 3-block lag for an
  // event that happens once a year isn't worth it for an explorer.
  const confirmationDepth = Number(process.env.WALKER_CONFIRMATION_DEPTH ?? process.env.CONFIRMATION_DEPTH ?? 1);
  const tipPollSec = Number(process.env.TIP_POLL_INTERVAL ?? 30);
  const backfillBatch = Number(process.env.BACKFILL_BATCH_SIZE ?? 10);
  // Walk-back hard cap. Deeper than this and we bail rather than silently
  // re-process huge ranges; Bitcoin hasn't seen a >5-block reorg since
  // 2013, so 20 is comfortably generous.
  const maxReorgDepth = Number(process.env.MAX_REORG_DEPTH ?? 20);
  for (const [name,value] of Object.entries({startHeight,confirmationDepth,tipPollSec,backfillBatch,maxReorgDepth})) {
    if(!Number.isSafeInteger(value) || value < (name==='startHeight'?0:1)) throw new Error(`Invalid indexer setting ${name}`);
  }
  return {
    network,
    rpcUrls,
    esploraUrl,
    esploraFallback,
    esploraMirrors,
    maestroUrl,
    maestroApiKey,
    startHeight,
    confirmationDepth,
    tipPollSec,
    backfillBatch,
    maxReorgDepth,
  };
}

function resolveRpcUrls(network: string): string[] {
  // Explicit override wins — comma-separated for multiple endpoints.
  const raw = (process.env.BITCOIN_RPC_URL ?? "").trim();
  // "none" turns the public defaults off: the indexer then reads Bitcoin from
  // ESPLORA_URL first (an operator's own node), with the fallbacks after it.
  if (/^(none|off)$/i.test(raw)) return [];
  const explicit = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (explicit.length) return explicit;
  // No override: default mainnet to the free public nodes; leave signet
  // (and any other network) on Esplora unless BITCOIN_RPC_URL is set.
  return network === "mainnet" ? DEFAULT_MAINNET_RPC_URLS : [];
}
