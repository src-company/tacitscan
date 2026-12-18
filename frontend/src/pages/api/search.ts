import { sfTxMatches } from "../../lib/starfish-explorer";
import { sfSearchLinks, sfUrl } from "../../lib/starfish-explorer-format";
import { contracts as starfishContracts } from "../../lib/starfish-contracts";
import type { APIRoute } from "astro";
import { search, getDuplicateTickers } from "../../lib/queries";
import { displayAssetName } from "../../lib/format";
import { identiconSvg } from "../../lib/identicon";
import { CONTRACTS, FAMILY_LABEL } from "../../lib/contracts";
import { getAddress, isAddress } from "viem";

export const prerender = false;

// Registry contracts matching an address or a name, symbol or family word. In memory, no database.
function contractMatches(q: string) {
  const n = q.toLowerCase();
  if (n.length < 2) return [];
  return CONTRACTS.filter((c) =>
    c.address.toLowerCase() === n || c.name.toLowerCase().includes(n) || c.key.toLowerCase().includes(n) ||
    (c.symbol ?? "").toLowerCase() === n || FAMILY_LABEL[c.family].toLowerCase() === n,
  )
    .slice(0, 6)
    .map((c) => ({ address: c.address, name: c.name, family: FAMILY_LABEL[c.family], icon: c.icon ?? null }));
}

export const GET: APIRoute = async ({ url }) => {
  const q = url.searchParams.get("q") ?? "";
  const headers = { "content-type": "application/json", "cache-control": "public, max-age=10, s-maxage=10" };
  if (!q || q.length < 2) {
    return new Response(JSON.stringify({ txids: [], assets: [] }), { headers });
  }
  // Ethereum: a 0x address goes to its address page, a 0x transaction hash to the protocol view of that tx.
  const trimmed = q.trim();
  const matches = sfSearchLinks(trimmed);
  if (matches.length) {
    return new Response(JSON.stringify({ txids: [], assets: [], starfish:matches }), { headers });
  }
  if (isAddress(trimmed, { strict: false })) {
    const address = getAddress(trimmed);
    const starfish = (["beta","alpha"] as const).flatMap(network =>
      starfishContracts[network].filter(c => c.addr.toLowerCase()===address.toLowerCase()).map(c => ({
        href:sfUrl(network,"contracts"),name:"Starfish "+network+" · "+c.name,
      })));
    return new Response(JSON.stringify({ txids: [], assets: [], starfish, ethAddress: address, contracts: contractMatches(address) }), { headers });
  }
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    const starfish = await sfTxMatches(trimmed.toLowerCase()).catch(()=>[]);
    return new Response(JSON.stringify({ txids: [], assets: [], starfish, ethTx: trimmed.toLowerCase() }), { headers });
  }
  const contracts = contractMatches(trimmed);
  const network = import.meta.env.PUBLIC_NETWORK ?? "mainnet";
  const [data, duplicates] = await Promise.all([search(q), getDuplicateTickers(network)]);
  const decorated = {
    contracts,
    txids: data.txids,
    assets: data.assets.map((a) => ({
      ...a,
      displayName: displayAssetName(a.ticker, a.assetId, duplicates.has(a.ticker)),
      identicon: identiconSvg(a.assetId, 14),
    })),
  };
  return new Response(JSON.stringify(decorated), { headers });
};
