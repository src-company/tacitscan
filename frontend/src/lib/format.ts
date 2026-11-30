import { OP_CATALOG, opTooltip } from "./ops";
// Disambiguates assets with the same ticker (per SPEC §4: ticker is NOT
// unique, multiple T_PETCHes can share the same human-readable name).
// `unique` ticker → just the ticker. Collision → `TICKER#<8-hex>` of the
// asset_id. 8 hex chars = 32 bits of fingerprint — meaningfully more
// expensive to prefix-mine than a 4-char version, still readable.
export function displayAssetName(
  ticker: string,
  assetId: string,
  hasCollision: boolean,
): string {
  if (!hasCollision) return ticker;
  return `${ticker}#${assetId.slice(0, 8)}`;
}

export function shortHex(s: string | null | undefined, head = 6, tail = 4): string {
  if (!s) return "—";
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export function bytesToHex(b: Uint8Array | null | undefined): string {
  if (!b) return "";
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function formatAmount(units: bigint | null | undefined, decimals: number | null | undefined): string {
  if (units === null || units === undefined) return "—";
  const d = decimals ?? 0;
  if (d === 0) return units.toString();
  const s = units.toString().padStart(d + 1, "0");
  const head = s.slice(0, -d);
  const tail = s.slice(-d).replace(/0+$/, "");
  return tail ? `${head}.${tail}` : head;
}

export function relativeTime(t: Date | string | null | undefined): string {
  if (t == null) return "—";
  const ms = (typeof t === "string" ? new Date(t) : t).getTime();
  if (!Number.isFinite(ms)) return "—";
  const diff = Date.now() - ms;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

// Filebase mirrors Tacit's IPFS pins; normalize old stored gateway URLs too.
export { normalizeMediaUri as resolveImageUri } from './asset-media';

// Every description now comes from the operation catalog in ops.ts ("Title. One plain sentence.").
export const OPCODE_DESCRIPTIONS: Record<string, string> = {};
for (const e of OP_CATALOG) {
  for (const n of [e.name, ...(e.aliases ?? [])]) OPCODE_DESCRIPTIONS[n] = opTooltip(e.name);
}

export function describeBadge(label: string | null | undefined): string {
  if (!label) return "";
  return OPCODE_DESCRIPTIONS[label] ?? opTooltip(label);
}

// Split the "UNKNOWN" bucket into the two cases users actually care about:
//   1. Forward-compat — wrapper parsed fine, but the opcode byte is outside
//      the v1 spec. Per SPEC §5 the indexer treats it as a no-op. Not an
//      error: future-spec opcodes look exactly like this to a v1 indexer.
//   2. Malformed — wrapper didn't decode (empty payload, trailing bytes,
//      sub-decoder threw). This IS a real malformation.
//
// The persisted `decode_error` string carries the discriminator: matches
// /^unknown opcode 0x[0-9a-f]+$/ for case 1, anything else for case 2.
export function describeUnknownEnvelope(decodeError: string | null | undefined): {
  label: string;
  detail: string;
  isForwardCompat: boolean;
} {
  const m = decodeError?.match(/^unknown opcode (0x[0-9a-f]+)$/i);
  if (m) {
    return {
      label: `Unknown opcode ${m[1]}`,
      detail:
        "This explorer could not decode this opcode. Its presence alone does not establish protocol acceptance or rejection.",
      isForwardCompat: true,
    };
  }
  return {
    label: "Malformed envelope",
    detail: decodeError
      ? `Witness bytes didn't decode as a Tacit envelope: ${decodeError}.`
      : "Witness bytes didn't decode as a Tacit envelope.",
    isForwardCompat: false,
  };
}
