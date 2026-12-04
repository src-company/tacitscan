import type { Config } from "./config.js";

interface TipProvider {
  label: string;
  url: string;
  rpc?: boolean;
  headers?: Record<string, string>;
}

// The walker, readiness checks, mempool and address worker share one upstream quota
// inside the indexer process. Keep authenticated quotas separate from public reads.
const cooldownUntil = new Map<string, number>();
export class EsploraRateLimit extends Error {}

export async function fetchEsplora(base: string, path: string, headers?: Record<string, string>, timeoutMs = 15_000) {
  const endpoint = base.replace(/\/+$/, "");
  const key = JSON.stringify([endpoint, headers?.["api-key"] ?? ""]);
  const now = Date.now();
  const until = cooldownUntil.get(key) ?? 0;
  if (until > now) {
    const seconds = Math.ceil((until - now) / 1000);
    throw new EsploraRateLimit(`${new URL(endpoint).host} cooling down for ${seconds}s on ${path}`);
  }
  if (until) cooldownUntil.delete(key);
  const response = await fetch(endpoint + path, {
    headers: { "user-agent": "tacitscan-indexer/0.1", ...headers }, signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 429) {
    const retry = response.headers.get("retry-after")?.trim() ?? "";
    const at = Date.now();
    const expires = /^\d+$/.test(retry) ? at + Number(retry) * 1000 : Date.parse(retry);
    const deadline = Number.isFinite(expires) && expires > at ? expires : at + 15_000;
    cooldownUntil.set(key, Math.max(cooldownUntil.get(key) ?? 0, deadline));
    await response.body?.cancel();
    throw new EsploraRateLimit(`HTTP 429 from ${new URL(endpoint).host} on ${path}`);
  }
  return response;
}

export function bitcoinTipProviders(cfg: Config): TipProvider[] {
  const providers: TipProvider[] = cfg.rpcUrls.map((url, i) => ({ label: `Bitcoin RPC ${i + 1}`, url, rpc: true }));
  if (cfg.maestroApiKey && (cfg.network === "mainnet" || process.env.MAESTRO_URL)) {
    providers.push({ label: "Maestro", url: cfg.maestroUrl, headers: { "api-key": cfg.maestroApiKey } });
  }
  providers.push({ label: "Esplora", url: cfg.esploraUrl });
  if (cfg.esploraFallback) providers.push({ label: "Esplora fallback", url: cfg.esploraFallback });
  for (const [i, url] of cfg.esploraMirrors.entries()) {
    providers.push({ label: `Esplora mirror ${i + 1}`, url });
  }
  return providers;
}

export async function readProviderTip(provider: TipProvider): Promise<number> {
  const response = provider.rpc ? await fetch(provider.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getblockcount", params: [] }),
    signal: AbortSignal.timeout(6000),
  }) : await fetchEsplora(provider.url, "/blocks/tip/height", provider.headers, 6000);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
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
