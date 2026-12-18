export type SfNetwork = "alpha" | "beta";
export type SfKind = "deposits" | "reclaims" | "exits" | "withdrawals" | "exodus" | "tips";
export const sfSymbols = ["ETH", "TAC", "DAI", "wstETH"] as const;
export const sfSymbol = (id?: string) => sfSymbols[Number(id) - 1] ?? "Unknown asset";
export const sfUtc = (time: number) => new Date(time * 1000).toISOString().slice(0, 19).replace("T", " ");
export function sfHeight(value?: string | null) {
  if (!value || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647) return null;
  return Number(value);
}
export function parseSfCursor(value: string | null): [number, number, number] | null {
  if (!value || !/^[1-9]\d{0,9}(?:-(?:0|[1-9]\d{0,9})){2}$/.test(value)) return null;
  const [b, l, r] = value.split("-").map(Number);
  return Math.max(b!, l!, r!) <= 2147483647 ? [b!, l!, r!] : null;
}
export function sfQuery(q: string) {
  const match = /^(?:sf|starfish)(?=\s|#)\s*(?:(alpha|beta)\s*)?(?:block\s*)?#?([1-9]\d{0,9})$/i.exec(
    q.trim(),
  );
  const height = sfHeight(match?.[2]);
  if (!height) return null;
  return { height, network: match?.[1]?.toLowerCase() === "alpha" ? ("alpha" as const) : ("beta" as const) };
}
export const sfUrl = (network: SfNetwork, path: string) => `/starfish/${path}?network=${network}`;
export function sfValue(value?: string, base = false) {
  if (!value || !/^\d+$/.test(value)) return "—";
  const dp = base ? 18 : 8;
  const digits = value.padStart(dp + 1, "0");
  const fraction = digits.slice(-dp).replace(/0+$/, "");
  return digits.slice(0, -dp) + (fraction ? "." + fraction : "");
}
export function sfFinality(block: number, snapshot: { safe?: number | null; finalized?: number | null }) {
  if (snapshot.finalized != null && block <= snapshot.finalized) return "Finalized";
  if (snapshot.safe != null && block <= snapshot.safe) return "Safe";
  return snapshot.safe == null ? "Indexed" : "Unfinalized";
}

export function sfSearchLinks(q: string) {
  const block = sfQuery(q);
  if (block)
    return [
      {
        href: sfUrl(block.network, "block/" + block.height),
        name: `Starfish ${block.network} block #${block.height}`,
      },
    ];
  if (q.trim().toLowerCase() === "starfish")
    return [
      { href: "/starfish", name: "Starfish explorer" },
      { href: "/starfish/blocks", name: "Browse Starfish blocks" },
    ];
  return [];
}
