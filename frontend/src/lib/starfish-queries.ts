import { bulbs } from "./starfish-bulbs";
import { cached } from "./cache";

import { overviewReader } from "./starfish-recovery";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { deployments } from "./starfish";
import { capPct, fmtCap, yieldTiles } from "./vendor/starfish.js";

interface Pool {
  symbol: string;
  inChain: string;
  pending: string;
  pool: string;
  shares: string;
  cap: string;
}
interface Snapshot {
  tip: number;
  safe?: number | null;
  finalized?: number | null;
  usd?: { source: string; prices: Record<string, number> } | null;
  height: number;
  last: number;
  outstanding: number;
  frozen: boolean;
  window: number;
  pools: Pool[];
  legs: { address: string; name: string; enabled: boolean }[];
}
interface Counts {
  spends: number;
  notes: number;
  deposits: number;
  exits: number;
  forced: number;
  fees: number;
}
type Flow = Record<"in" | "out" | "fee", string[]>;
interface Landing {
  height: number;
  time: number;
  by: string;
  block: number;
  tx: string;
  state: string;
  noteRoot: string;
  words: string;
  detail: Counts & { skipped: number; gas: number | null; vol: Flow };
}
interface Summary extends Counts {
  blocks: number;
  skipped?: number;
  proofs?: number;
  proofBlocks?: number;
  volume: Flow;
  gapWindow: number;
  gapMedian: number | null;
  gasAvg: number | null;
  gasBlocks: number;
  gasPerSpend: number | null;
  spendsAvg: number;
}

// One statement gives pagination, totals and contract state the same MVCC snapshot.
async function readOverview(network: keyof typeof deployments, before: number) {
  const address = deployments[network].address;
  const cursor =
    Number.isSafeInteger(before) && before > 1 && before <= 2147483647
      ? before
      : null;
  type Row = {
    snapshot: Snapshot;
    read: number;
    latest: string | null;
    summary: Summary | null;
    checks: Record<string, boolean | null> | null;
    rows: Landing[];
    updated: string;
    scanned: number;
  };
  let historyUnavailable = false;
  const [row] = await db
    .execute<Row>(
      sql`
    SELECT c.snapshot, c.height AS read, c.scanned_through AS scanned, c.updated_at AS updated,
           last_block.landing->>'by' AS latest, last_block.cumulative AS summary,
           last_block.landing#>'{detail,verification}' AS checks,
           COALESCE((
             SELECT jsonb_agg(p.landing ORDER BY p.height DESC)
             FROM (
               SELECT b.height, b.landing FROM starfish_blocks b
               WHERE b.deployment = c.deployment
                 AND b.height < COALESCE(${cursor}::integer, 2147483647)
               ORDER BY b.height DESC LIMIT 20
             ) p
           ), '[]'::jsonb) AS rows
    FROM starfish_cursors c
    LEFT JOIN starfish_blocks last_block
      ON last_block.deployment = c.deployment AND last_block.height = c.height
    WHERE c.deployment = ${address}
  `,
    )
    .catch(() => {
      // A history query failure must not hide a readable contract snapshot.
      historyUnavailable = true;
      return db.execute<Row>(sql`
      SELECT snapshot, height AS read, scanned_through AS scanned, updated_at AS updated,
             NULL AS checks, NULL AS latest, NULL AS summary, '[]'::jsonb AS rows
      FROM starfish_cursors WHERE deployment = ${address}
    `);
    });
  if (!row) return null;
  const snapshot = row.snapshot;
  const yields = yieldTiles(snapshot.pools);
  const pools = snapshot.pools.map((p, i) => ({
    ...p,
    cap: fmtCap(p.cap),
    percent: capPct(p.inChain, p.cap),
    earned: yields[i]!,
  }));
  const ready = row.read === snapshot.height && row.scanned === snapshot.tip;
  return {
    ...snapshot,
    historyUnavailable,
    pools,
    updated: new Date(row.updated),
    checks: row.checks,
    latest: ready ? row.latest : null,
    history: {
      read: row.read,
      rows: row.rows,
      through: row.scanned,
      summary: row.summary,
      ready,
    },
  };
}

const loadOverview =
  overviewReader<NonNullable<Awaited<ReturnType<typeof readOverview>>>>();

export function starfish(network: keyof typeof deployments, before: number) {
  return loadOverview(network, !before, () => readOverview(network, before));
}

export function depositArt(network: keyof typeof deployments) {
  return cached("sf-art:" + network, 9000, async () => {
    const rows = await db.execute<{
      asset: string;
      amount: string;
      mark: string;
      age: number;
    }>(sql`
      SELECT args->>'asset' AS asset, args->>'amount' AS amount,
             md5(tx_hash || ':' || log_index::text) AS mark,
             greatest(0, c.scanned_through - e.eth_block) AS age
      FROM starfish_events e JOIN starfish_cursors c USING (deployment) WHERE deployment = ${deployments[network].address}
        AND event_name='Deposited'
      ORDER BY eth_block DESC, log_index DESC LIMIT 120
    `);
    return bulbs(rows);
  });
}
