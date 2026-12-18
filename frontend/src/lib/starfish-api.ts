// Pure request and response helpers for the public Starfish endpoints.
export const routes = [
  "health",
  "stats",
  "blocks",
  "assets",
  "tx",
  "snapshots",
  "leaders",
  "verifiers",
  "contracts",
] as const;
const symbols = ["ETH", "TAC", "DAI", "wstETH"];
type Resource = (typeof routes)[number];
export interface ApiRequest {
  resource: Resource;
  network: "alpha" | "beta";
  id?: string;
  assetId?: string;
  cursor: string | null;
  limit: number;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function assetId(symbol: string) {
  const i = symbols.findIndex((s) => s.toLowerCase() === symbol.toLowerCase());
  if (i < 0) throw new ApiError("Unknown Starfish asset");
  return String(i + 1);
}

function int(value: string) {
  return /^(0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 2147483647;
}

function validCursor(resource: Resource, cursor: string) {
  if (cursor.length > 64) return false;
  if (resource === "leaders")
    return (
      /^[1-9]\d{0,9}\.0x[0-9a-f]{40}$/.test(cursor) &&
      int(cursor.split(".")[0]!)
    );
  if (resource === "blocks" || resource === "snapshots")
    return int(cursor) && cursor !== "0";
  const parts = cursor.split("-");
  return parts.length === 2 && parts[0] !== "0" && parts.every(int);
}

export function apiRequest(path: string, params: URLSearchParams): ApiRequest {
  const [name, id, ...rest] = path.split("/");
  const resource = routes.find((r) => r === name);
  if (
    !resource ||
    rest.length ||
    (id !== undefined && !["blocks", "tx", "assets"].includes(resource))
  ) {
    throw new ApiError("Unknown Starfish endpoint", 404);
  }
  const network = params.get("network") ?? "beta";
  const format = params.get("format") ?? "json";
  if (network !== "alpha" && network !== "beta")
    throw new ApiError("Expected network=alpha or beta");
  if (format !== "json") throw new ApiError("Expected format=json");
  if (resource === "tx" && (!id || !/^0x[0-9a-fA-F]{64}$/.test(id)))
    throw new ApiError("Expected an Ethereum transaction hash");
  if (resource === "blocks" && id !== undefined && (!int(id) || id === "0"))
    throw new ApiError("Invalid Starfish height");
  const paged =
    ["tx", "snapshots", "leaders"].includes(resource) ||
    (resource === "blocks" && !id);
  const allowed = ["network", "format", ...(paged ? ["limit", "cursor"] : [])];
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1)
      throw new ApiError("Unsupported or repeated parameter");
  }
  const limit = params.get("limit") ?? "25";
  if (!int(limit) || Number(limit) < 1 || Number(limit) > 100)
    throw new ApiError("Expected limit between 1 and 100");
  const cursor = params.get("cursor");
  if (cursor !== null && !validCursor(resource, cursor))
    throw new ApiError("Invalid cursor");
  const symbol = resource === "assets" ? id : undefined;
  return {
    resource,
    id: id?.toLowerCase(),
    network,
    cursor,
    limit: Number(limit),
    assetId: symbol == null ? undefined : assetId(symbol),
  };
}

export interface Head {
  height: number;
  tip: number;
  safe?: number | null;
  finalized?: number | null;
  pools: {
    symbol: string;
    inChain: string;
    pending: string;
    cap: string;
    shares: string;
    pool: string;
  }[];
}
export type Checkpoint = {
  snapshot: Head;
  scanned: number;
  indexed: number;
  hash: string;
  updated: string;
};

export function finality(block: number, snapshot: Head) {
  if (snapshot.finalized != null && block <= snapshot.finalized)
    return "finalized";
  if (snapshot.safe == null) return "unknown";
  return block <= snapshot.safe ? "safe" : "pending";
}

export function freshness(row: Checkpoint, now = Date.now()) {
  const updated = new Date(row.updated);
  const ageSeconds = Math.max(0, Math.floor((now - updated.getTime()) / 1000));
  const { height, tip, safe, finalized } = row.snapshot;
  const caughtUp = row.scanned === tip && row.indexed === height;
  const stale = ageSeconds > 120;
  return {
    healthy: caughtUp && !stale,
    caughtUp,
    stale,
    ageSeconds,
    updatedAt: updated.toISOString(),
    indexedHeight: row.indexed,
    chainHeight: height,
    scannedThrough: row.scanned,
    scannedHash: row.hash,
    ethereumTip: tip,
    ethereumLag: Math.max(0, tip - row.scanned),
    safe: safe ?? null,
    finalized: finalized ?? null,
    checkpointFinality: finality(row.scanned, row.snapshot),
  };
}

export const json = (data: unknown) =>
  JSON.stringify(data, (_, value) =>
    typeof value === "bigint" ? String(value) : value,
  );
