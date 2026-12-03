import type { Config } from "./config.js";

interface TipProvider {
  label: string;
  url: string;
  rpc?: boolean;
  headers?: Record<string, string>;
}

export function bitcoinTipProviders(cfg: Config): TipProvider[] {
  const providers: TipProvider[] = cfg.rpcUrls.map((url, i) => ({ label: `Bitcoin RPC ${i + 1}`, url, rpc: true }));
  if (cfg.maestroApiKey && (cfg.network === "mainnet" || process.env.MAESTRO_URL)) {
    providers.push({ label: "Maestro", url: cfg.maestroUrl, headers: { "api-key": cfg.maestroApiKey } });
  }
  providers.push({ label: "Esplora", url: cfg.esploraUrl });
  if (cfg.esploraFallback) providers.push({ label: "Esplora fallback", url: cfg.esploraFallback });
  return providers;
}

export async function readProviderTip(provider: TipProvider): Promise<number> {
  const url = provider.rpc ? provider.url : provider.url.replace(/\/$/, "") + "/blocks/tip/height";
  const response = await fetch(url, {
    method: provider.rpc ? "POST" : "GET",
    headers: provider.rpc ? { "content-type": "application/json" } : provider.headers,
    body: provider.rpc ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getblockcount", params: [] }) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  let height: unknown;
  if (provider.rpc) {
    const payload = await response.json();
    if (!payload || typeof payload !== "object" || !("result" in payload) || ("error" in payload && payload.error)) {
      throw new Error("invalid getblockcount response");
    }
    height = payload.result;
  } else {
    const value = (await response.text()).trim();
    if (/^\d+$/.test(value)) height = Number(value);
  }
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) throw new Error("invalid tip");
  return height;
}

// A successful response from a lagging node must not prevent checking the next source.
export async function readWalkerTip(providers: TipProvider[], needed: number): Promise<number> {
  let best = -1;
  const failures: string[] = [];
  for (const provider of providers) {
    try {
      const height = await readProviderTip(provider);
      if (height >= needed) return height;
      best = Math.max(best, height);
    } catch (error) {
      failures.push(`${provider.label}: ${error instanceof Error ? error.message : "request failed"}`);
    }
  }
  if (best >= 0) return best;
  throw new Error(`No Bitcoin tip available (${failures.join(", ")})`);
}
