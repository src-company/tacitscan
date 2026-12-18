import { sql } from "drizzle-orm";
import { db } from "../db";
import { deployments } from "./starfish";

type Network = keyof typeof deployments;
const pageSize = (n: number) => (Number.isInteger(n) ? Math.min(100, Math.max(1, n)) : 25);
function page<T>(records: T[], size: number, key: (row: T) => string) {
  const rows = records.slice(0, size);
  return { rows, next: records.length > size ? key(rows[size - 1]!) : null };
}

export async function protocolHead(network: Network) {
  const [head] = await db.execute<{
    tip: number;
    through: number;
    height: number;
    read: number;
    updated: string;
    frozen: boolean;
    window: number;
  }>(sql`
    SELECT (snapshot->>'tip')::integer AS tip, scanned_through AS through,
           (snapshot->>'height')::integer AS height, height AS read, updated_at AS updated,
           (snapshot->>'frozen')::boolean AS frozen, (snapshot->>'window')::integer AS "window"
    FROM starfish_cursors WHERE deployment = ${deployments[network].address}
  `);
  return head ?? null;
}

export async function queuePage(network: Network, before?: string | null, limit = 25) {
  const deployment = deployments[network].address;
  const size = pageSize(limit);
  const cursor = before && /^\d{1,20}$/.test(before) ? before : null;
  // queueDone is exclusive. The first entries advanced by a block may have
  // been skipped. Processing an entry says nothing about whether it spent.
  const records = await db.execute<{
    index: string;
    by: string;
    tx: string;
    ethBlock: number;
    time: number;
    status: "waiting" | "processed" | "skipped" | "refunded";
    height: number | null;
    resolvedAt: number | null;
    resolutionTx: string | null;
  }>(sql`
    WITH entries AS (
      SELECT args->>'index' AS idx, args->>'by' AS poster, tx_hash, eth_block, block_time
      FROM starfish_events
      WHERE deployment = ${deployment} AND event_name='Forced'
        AND (args->>'index')::numeric < coalesce(${cursor}::numeric, 18446744073709551616)
      ORDER BY (args->>'index')::numeric DESC LIMIT ${size + 1}
    ), ranges AS (
      SELECT height, tx_hash, (landing->>'time')::integer AS t,
        (landing#>>'{detail,done}')::numeric AS stop,
        lag((landing#>>'{detail,done}')::numeric,1,0::numeric) OVER (ORDER BY height) AS start_at,
        (landing#>>'{detail,skipped}')::numeric AS skipped
      FROM starfish_blocks WHERE deployment = ${deployment}
    )
    SELECT e.idx AS "index", e.poster AS "by", e.tx_hash AS tx, e.eth_block AS "ethBlock", e.block_time AS time,
      CASE WHEN f.tx_hash IS NOT NULL THEN 'refunded'
        WHEN r.height IS NULL THEN 'waiting'
        WHEN e.idx::numeric < r.start_at + r.skipped THEN 'skipped'
        ELSE 'processed' END AS status,
      r.height, coalesce(f.block_time, r.t) AS "resolvedAt", coalesce(f.tx_hash, r.tx_hash) AS "resolutionTx"
    FROM entries e
    LEFT JOIN ranges r ON e.idx::numeric >= r.start_at AND e.idx::numeric < r.stop
    LEFT JOIN starfish_events f ON f.deployment = ${deployment} AND f.event_name = 'ForcedRefunded'
      AND f.args->>'index' = e.idx
    ORDER BY e.idx::numeric DESC
  `);
  return page(records, size, (r) => r.index);
}

export async function leaderStats(network: Network, before?: string | null, limit = 100) {
  const cursor = before?.match(/^(\d{1,10})\.(0x[0-9a-f]{40})$/);
  const size = pageSize(limit);
  const records = await db.execute<{
    address: string;
    blocks: number;
    lastHeight: number;
    lastTime: number;
    spends: number;
    gasAverage: number | null;
    tips: Record<"ETH" | "TAC" | "DAI" | "wstETH", string>;
  }>(sql`
    WITH leaders AS (
      SELECT landing->>'by' AS address, count(*)::integer AS blocks,
        max(height) AS "lastHeight", max((landing->>'time')::integer) AS "lastTime",
        sum((landing#>>'{detail,spends}')::bigint)::float8 AS spends,
        round(avg((landing#>>'{detail,gas}')::numeric))::float8 AS "gasAverage",
        jsonb_build_object(
          'ETH', sum((landing#>>'{detail,vol,fee,0}')::numeric)::text,
          'TAC', sum((landing#>>'{detail,vol,fee,1}')::numeric)::text,
          'DAI', sum((landing#>>'{detail,vol,fee,2}')::numeric)::text,
          'wstETH', sum((landing#>>'{detail,vol,fee,3}')::numeric)::text
        ) AS tips
      FROM starfish_blocks WHERE deployment = ${deployments[network].address}
      GROUP BY landing->>'by'
    )
    SELECT * FROM leaders
    ${cursor ? sql`WHERE (blocks,address) < (${cursor[1]}::bigint,${cursor[2]}::text)` : sql``}
    ORDER BY blocks DESC,address DESC LIMIT ${size + 1}
  `);
  return page(records, size, (r) => r.blocks + "." + r.address);
}

const categories = {
  queue: ["ForcedPaid", "ForcedRefunded", "Skipped"],
  leaders: ["Joined", "Left", "Claimed", "HouseRetired", "HouseProposed", "HouseChanged", "Endpoint"],
  verifiers: ["DropScheduled", "DropCancelled", "VerifierDropped"],
  contracts: [
    "Retired",
    "TacSwitched",
    "CapsSet",
    "Migrated",
    "ExodusBegun",
    "Exited",
    "BoxCompleted",
    "BoxReclaimed",
    "Revoked",
    "Announced",
    "Executed",
    "Refunded",
  ],
};
export type ProtocolCategory = keyof typeof categories;
export async function protocolTimeline(network: Network, category: ProtocolCategory, before?: string | null) {
  const cursor = before?.match(/^(\d{1,10})\.(\d{1,10})$/);
  const records = await db.execute<{
    name: string;
    tx: string;
    time: number;
    block: number;
    log: number;
    contract: string;
    args: Record<string, string>;
  }>(sql`
    SELECT event_name AS name, tx_hash AS tx, block_time AS time, eth_block AS block, log_index AS log, contract, args
    FROM starfish_events WHERE deployment = ${deployments[network].address}
      AND event_name IN (${sql.join(
        categories[category].map((name) => sql`${name}`),
        sql`, `,
      )})
      ${cursor ? sql`AND (eth_block,log_index) < (${cursor[1]}::bigint,${cursor[2]}::bigint)` : sql``}
    ORDER BY eth_block DESC,log_index DESC LIMIT 21
  `);
  return page(records, 20, (r) => r.block + "." + r.log);
}

export async function verificationStats(network: Network) {
  const address = deployments[network].address;
  const [result] = await db.execute<{
    blocks: number;
    checks: { key: string; passed: number; failed: number; unknown: number }[];
    legs: { address: string; name: string; enabled: boolean; accepted: number; rejected: number }[];
  }>(sql`
    WITH proofs AS (
      SELECT landing#>'{detail,verification}' AS v
      FROM starfish_blocks WHERE deployment=${address}
    ), checks AS (
      SELECT k.key, count(*) FILTER (WHERE v->>k.key='true') AS passed,
        count(*) FILTER (WHERE v->>k.key='false') AS failed, count(*) FILTER (WHERE v->>k.key IS NULL) AS unknown
      FROM proofs CROSS JOIN (VALUES ('publishedHash'), ('lists'), ('continuity'), ('accounting'), ('independent')) k(key)
      GROUP BY k.key
    ), observed AS (
      SELECT lower(leg->>'address') AS address,
        count(*) FILTER (WHERE leg->>'accepted'='true') AS accepted,
        count(*) FILTER (WHERE leg->>'accepted'='false') AS rejected
      FROM proofs CROSS JOIN LATERAL jsonb_array_elements(nullif(v->'verifiers','null'::jsonb)) leg
      GROUP BY lower(leg->>'address')
    ), legs AS (
      SELECT (l->>'address') AS address, l->>'name' AS name, (l->>'enabled')::boolean AS enabled,
        coalesce(o.accepted,0) AS accepted, coalesce(o.rejected,0) AS rejected, pos
      FROM starfish_cursors c CROSS JOIN LATERAL jsonb_array_elements(c.snapshot->'legs') WITH ORDINALITY AS a(l,pos)
      LEFT JOIN observed o ON lower(l->>'address') = o.address
      WHERE c.deployment = ${address}
    )
    SELECT (SELECT count(*)::integer FROM proofs) AS blocks,
      coalesce((SELECT jsonb_agg(checks ORDER BY key) FROM checks),'[]'::jsonb) AS checks,
      coalesce((SELECT jsonb_agg(to_jsonb(legs)-'pos' ORDER BY pos) FROM legs),'[]'::jsonb) AS legs
  `);
  return result!;
}

// Joining and leaving alter the next epoch's draw. A move changes the seat
// number of the last holder without changing that holder's balance.
export async function seatHolders(network: Network, before?: string | null) {
  const cursor = before && /^0x[0-9a-f]{40}$/.test(before) ? before : null;
  const records = await db.execute<{ address: string; seats: number; epoch: number }>(sql`
    SELECT args->>'who' AS address,
      sum(CASE WHEN event_name='Joined' THEN 1 ELSE -1 END)::integer AS seats,
      max((args->>'epoch')::integer) AS epoch
    FROM starfish_events
    WHERE deployment=${deployments[network].address}
      AND event_name IN ('Joined','Left') AND args->>'who' > coalesce(${cursor}::text,'')
    GROUP BY args->>'who' HAVING sum(CASE WHEN event_name='Joined' THEN 1 ELSE -1 END)>0
    ORDER BY address LIMIT 21
  `);
  return page(records, 20, (r) => r.address);
}

export async function queueTotals(network: Network) {
  const address = deployments[network].address;
  const [totals] = await db.execute<{
    submitted: number;
    processed: number;
    skipped: number;
    refunded: number;
    waiting: number;
  }>(sql`
    WITH events AS (
      SELECT count(*) FILTER (WHERE event_name='Forced') AS submitted,
        count(*) FILTER (WHERE event_name='ForcedRefunded') AS refunded
      FROM starfish_events WHERE deployment=${address} AND event_name IN ('Forced','ForcedRefunded')
    ), latest AS (
      SELECT cumulative FROM starfish_blocks WHERE deployment=${address} ORDER BY height DESC LIMIT 1
    ), progress AS (
      SELECT submitted, refunded, coalesce((cumulative->>'done')::integer,0) AS done,
        coalesce((cumulative->>'skipped')::integer,0) AS skipped
      FROM events LEFT JOIN latest ON true
    )
    SELECT submitted::integer, (done-skipped) AS processed, skipped, refunded::integer,
           (submitted-done-refunded)::integer AS waiting
    FROM progress
  `);
  return totals!;
}
