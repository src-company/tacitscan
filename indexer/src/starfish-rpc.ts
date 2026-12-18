import { http } from "viem";
import { setTimeout as sleep } from "node:timers/promises";

// Both deployments share the same transports. Group concurrent requests, and
// keep credentials in configured URLs out of provider error messages.
export function starfishRpc(urls: string) {
  const endpoints = urls
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((url) => http(url, { batch: { batchSize: 8, wait: 8 }, retryCount: 0, timeout: 20000 })({}));
  if (!endpoints.length) throw new Error("Missing Starfish Ethereum endpoint");
  let preferred = 0;
  return async function request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    for (let round = 0; round < 5; round++) {
      const start = preferred;
      let throttled = false;
      for (let i = 0; i < endpoints.length; i++) {
        const index = (start + i) % endpoints.length;
        try {
          const result = await endpoints[index]!.request({ method, params });
          if (result != null) {
            preferred = index;
            return result as T;
          }
        } catch (err) {
          const error = err as { status?: number; code?: number; cause?: { status?: number } };
          throttled ||= error.status === 429 || error.cause?.status === 429 || error.code === -32005;
        }
      }
      if (!throttled || round === 4) break;
      await sleep(2000 * 2 ** round);
    }
    throw new Error(`${method}: no Ethereum provider returned a result`);
  };
}
