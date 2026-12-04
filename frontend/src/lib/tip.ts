// Share a short-lived tip sample across the home page, health API and status page.
type TipSample = { height: number; sampledAt: number };
let sample: TipSample | null = null;
let checkedAt = 0;
let pending: Promise<void> | undefined;

export async function readChainTip(network: string, request: typeof fetch = fetch): Promise<number | null> {
  if (network !== "mainnet" && network !== "signet") return null;
  const path = network === "signet" ? "/signet/api" : "/api";
  const hosts = ["mempool.space", "blockstream.info"];
  if (network === "mainnet") hosts.push("mempool.emzy.de", "mempool.bitaroo.net");
  for (const host of hosts) {
    try {
      const response = await request(`https://${host}${path}/blocks/tip/height`, {
        signal: AbortSignal.timeout(3000),
        headers: { "user-agent": "tacitscan-frontend/0.1" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const text = (await response.text()).trim();
      const height = Number(text);
      if (/^\d+$/.test(text) && Number.isSafeInteger(height)) return height;
    } catch {
      // Try the next provider when this one times out or refuses the request.
    }
  }
  return null;
}

function recentSample() {
  return sample && Date.now() - sample.sampledAt < 300_000 ? sample : null;
}

export async function getChainTipSample(waitMs: number): Promise<TipSample | null> {
  if (Date.now() - checkedAt < 60_000) return recentSample();
  if (!pending) {
    pending = readChainTip(import.meta.env.PUBLIC_NETWORK ?? "mainnet").then(height => {
      checkedAt = Date.now();
      if (height !== null) sample = { height, sampledAt: checkedAt };
    }).finally(() => { pending = undefined; });
  }
  const cached = recentSample();
  if (cached) return cached;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
    return recentSample();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchChainTip(): Promise<number | null> {
  return (await getChainTipSample(200))?.height ?? null;
}

// Bitcoin's expected ~10 min/block. Lag in blocks → human time.
export function lagToHuman(blocks: number): string {
  const min = blocks * 10;
  if (min < 60) return `~${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `~${hr}h`;
  const day = (min / 1440).toFixed(1);
  return `~${day}d`;
}
