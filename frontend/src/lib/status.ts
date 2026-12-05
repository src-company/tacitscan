export const INDEX_RECENT_MS = 5 * 60_000;
// A full reference cycle (refresh, then readiness) takes several minutes; a shorter window marks every report stale.
export const REPORT_RECENT_MS = 15 * 60_000;

const PUBLICATION_INTERVAL_LIMIT_MS = 15 * 60_000;

export type ReportPublisher = {
  status: 'current' | 'overdue' | 'waiting' | 'unavailable';
  lastPublishedAt: string | null;
};

export function reportPublisher(publishedAt: string | Date | null, now = Date.now()): ReportPublisher {
  if (publishedAt === null) return { status: 'waiting', lastPublishedAt: null };
  const timestamp = new Date(publishedAt).getTime();
  if (!Number.isFinite(timestamp) || timestamp > now + 60_000) return { status: 'unavailable', lastPublishedAt: null };
  return {
    status: now - timestamp >= PUBLICATION_INTERVAL_LIMIT_MS ? 'overdue' : 'current',
    lastPublishedAt: new Date(timestamp).toISOString(),
  };
}

export type StatusLabel = { text: string; tone: "ok" | "warning" | "unknown" };
export type Checkpoint = {
  source: string;
  resource: string;
  height: string | null;
  reported_at: string | Date | null;
  failed: boolean;
  limited: boolean;
};

export function bitcoinIndexHealthy(height: number, lagSeconds: number, tip: number | null, depth: number): boolean {
  const atTarget = tip !== null && tip >= height && Number.isSafeInteger(depth) && depth >= 0 && tip - height <= depth;
  return atTarget || lagSeconds * 1000 < INDEX_RECENT_MS;
}

export function bitcoinStatus(height: number | null, updatedAt: Date | null, tip: number | null, now: number): StatusLabel {
  if (height === null || !updatedAt) return { text: "Bitcoin index unavailable", tone: "unknown" };
  const recent = now - updatedAt.getTime() < INDEX_RECENT_MS;
  if (tip === null || tip < height) {
    return recent
      ? { text: "Chain tip unavailable", tone: "unknown" }
      : { text: "No recent Bitcoin index update", tone: "warning" };
  }
  // Use the same five-block near-tip range as the explorer home page. Bitcoin
  // can go several minutes between blocks even when the walker is caught up.
  if (tip - height <= 5) return { text: "Bitcoin index is near the chain tip", tone: "ok" };
  return recent
    ? { text: "Bitcoin index is catching up", tone: "warning" }
    : { text: "Bitcoin indexing is delayed", tone: "warning" };
}

export function checkpointStatus(row: Checkpoint | undefined, now: number, unavailable: boolean): StatusLabel {
  if (unavailable) return { text: "Unavailable", tone: "unknown" };
  if (!row) return { text: "No report yet", tone: "unknown" };
  if (row.failed) return { text: row.resource === "index" ? "Indexing error" : "Refresh failed", tone: "warning" };
  if (!row.reported_at) return { text: "No report yet", tone: "unknown" };
  const index = row.resource === "index";
  const age = now - new Date(row.reported_at).getTime();
  if (age >= (index ? INDEX_RECENT_MS : REPORT_RECENT_MS)) {
    return { text: index ? "No recent progress" : "Stale report", tone: "warning" };
  }
  if (row.limited) return { text: "Rate limited", tone: "warning" };
  return { text: index ? "Recent progress" : "Recent report", tone: "ok" };
}
