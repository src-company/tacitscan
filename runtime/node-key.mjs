// Our node lifts its per-client limit for a caller that sends its key in a header. This adds that header to requests under
// ESPLORA_URL and to nothing else, so ESPLORA_URL itself holds no secret and can be written in render.yaml. The key is
// ESPLORA_KEY, or else the one RPC_ETH already carries for the same host (…/k/<key>/eth). worker-supervisor.mjs loads this
// into every worker process with --import. With no key, or no https node, it does nothing.

export function nodeKey(env = process.env) {
  let node;
  try { node = new URL(env.ESPLORA_URL); } catch { return null; }
  if (node.protocol !== 'https:' || node.pathname.startsWith('/k/')) return null;
  let key = env.ESPLORA_KEY?.trim();
  for (const entry of key ? [] : String(env.RPC_ETH || env.EVM_RPC_URL_1 || '').split(',')) {
    let url;
    try { url = new URL(entry.trim()); } catch { continue; }
    const found = url.origin === node.origin && url.pathname.match(/^\/k\/([^/]+)\//);
    if (found) { key = found[1]; break; }
  }
  return key ? { prefix: node.href.replace(/\/+$/, '') + '/', host: node.host, key } : null;
}

export function withNodeKey(fetchImpl, { prefix, key }) {
  return (input, init) => {
    let url = '';
    try { url = new URL(input instanceof Request ? input.url : input).href; } catch { /* fetch reports a bad URL itself */ }
    if (!url.startsWith(prefix)) return fetchImpl(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('x-tacit-key', key);
    // A followed redirect would take the header with it.
    return fetchImpl(input, { ...init, headers, redirect: 'error' });
  };
}

const node = nodeKey();
if (node) {
  globalThis.fetch = withNodeKey(globalThis.fetch, node);
  console.log(`[node-key] sending the node key to ${node.host}`);
}
