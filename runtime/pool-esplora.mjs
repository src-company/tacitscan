import { makeMirrors } from './esplora-mirrors.mjs';

// The upstream verifier owns failover, 404 handling, and hash quorum. Pace each
// named host separately so two quorum votes can never come from the same mirror.
export function poolEsploraOptions(network, env = process.env, fetchImpl = fetch) {
  const mainnet = network === 'mainnet';
  const defaults = [
    env.ESPLORA_URL || (mainnet ? 'https://mempool.space/api' : 'https://mempool.space/signet/api'),
    env.ESPLORA_FALLBACK_URL || (mainnet ? 'https://blockstream.info/api' : ''),
    ...(env.ESPLORA_MIRROR_URLS ?? (mainnet ? 'https://mempool.emzy.de/api,https://mempool.bitaroo.net/api' : '')).split(','),
  ];
  const urls = env.BTC_POOL_ESPLORA ? env.BTC_POOL_ESPLORA.split(',') : defaults;
  const mirrors = makeMirrors({ urls, fetchImpl, gapMs: Number(env.ESPLORA_MIN_GAP_MS || 120), attemptTimeoutMs: 20_000 });
  const longestFirst = [...mirrors.bases].sort((a, b) => b.length - a.length);
  return {
    bases: mirrors.bases,
    options: {
      hashQuorum: Number(env.BTC_POOL_HASH_QUORUM || 1),
      async fetchImpl(url, init) {
        const base = longestFirst.find(b => url.startsWith(b + '/'));
        if (!base) throw new Error('Unconfigured pool Esplora host');
        const response = await mirrors.askOne(base, url.slice(base.length), init);
        if (!response) throw new Error(`Pool provider unavailable (${mirrors.describe()})`);
        return response;
      },
    },
  };
}
