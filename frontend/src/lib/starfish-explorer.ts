import { sql } from "drizzle-orm";
import { db } from "../db";
import { deployments } from "./starfish";
import { parseSfCursor, sfUrl, type SfNetwork, type SfKind } from "./starfish-explorer-format";

type Position = {
  eth_block: number;
  tx_hash: string;
  log_index: number;
  block_time: number;
  event_name: string;
};
export type Activity = Position & {
  record: number;
  args: Record<string, string>;
  outcome: "Landed" | "Reclaimed" | "Unresolved" | null;
  outcome_tx: string | null;
  outcome_time: number | null;
  height: number | null;
};
type Verification = {
  publishedHash: boolean;
  lists: boolean | null;
  continuity: boolean | null;
  accounting: boolean | null;
  verifiers: null | { address: string; accepted: boolean }[];
  independent: null | boolean;
  errors: string[];
};
export type Landing = {
  height: number;
  time: number;
  by: string;
  block: number;
  tx: string;
  state: string;
  noteRoot: string;
  words: string;
  detail: {
    spends: number;
    notes: number;
    deposits: number;
    fees: number;
    exits: number;
    forced: number;
    skipped: number;
    gas: number | null;
    feeWei?: string | null;
    vol: Record<"in" | "out" | "fee", string[]>;
    verification?: Verification;
  };
};
type Head = { safe: number | null; finalized: number | null; tip: number; height: number };
type Block = { landing: Landing; block_hash: string; head: Head; latest: number };
type Event = Position & { contract: string; block_hash: string; args: Record<string, unknown> };

export async function sfBlocks(network: SfNetwork, before: number | null, height?: number) {
  return db.execute<Block>(sql`
    SELECT b.landing,b.block_hash,c.snapshot AS head,c.height AS latest
    FROM starfish_blocks b JOIN starfish_cursors c USING (deployment)
    WHERE b.deployment=${deployments[network].address}
    ${height ? sql`AND b.height=${height}` : before ? sql`AND b.height < ${before}` : sql``}
    ORDER BY b.height DESC LIMIT 25
  `);
}

export async function sfTransaction(network: SfNetwork, hash: string) {
  const [row] = await db.execute<{ events: Event[]; landings: Landing[]; head: Head }>(sql`
    SELECT c.snapshot AS head,
      COALESCE((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.log_index)
                FROM starfish_events e WHERE e.deployment=c.deployment AND e.tx_hash=${hash}), '[]') AS events,
      COALESCE((SELECT jsonb_agg(b.landing ORDER BY b.height)
                FROM starfish_blocks b WHERE b.deployment=c.deployment AND b.tx_hash=${hash}), '[]') AS landings
    FROM starfish_cursors c WHERE c.deployment=${deployments[network].address}
  `);
  return row;
}

// Both deployments can appear in one transaction (migrations). Only offer indexed matches.
export async function sfTxMatches(hash: string) {
  const found = await db.execute<{ deployment: string }>(sql`
    SELECT deployment FROM starfish_events WHERE tx_hash=${hash}
    UNION SELECT deployment FROM starfish_blocks WHERE tx_hash=${hash}
  `);
  return (["beta", "alpha"] as const)
    .filter((n) => found.some((r) => r.deployment === deployments[n].address))
    .map((n) => ({ href: sfUrl(n, "tx/" + hash), name: "Starfish " + n + " transaction" }));
}

// A refunded deposit key can be reused. Stop at the next exact-key event, including
// a new deposit. Never guess an outcome using a similar amount, recipient or timestamp.
export async function sfActivity(
  network: SfNetwork,
  kind: SfKind,
  cursor: string | null,
  limit = 25,
  assetId?: string,
) {
  const pos = parseSfCursor(cursor);
  if (
    (cursor !== null && !pos) ||
    (assetId !== undefined && !/^[1-4]$/.test(assetId)) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new RangeError("Invalid Starfish activity filters");
  const address = deployments[network].address;
  const published = kind === "exits" || kind === "tips";
  const name = published
    ? "Published"
    : ({ deposits: "Deposited", reclaims: "Reclaimed", withdrawals: "Withdrawn", exodus: "Exited" } as const)[
        kind
      ];
  const args = published ? sql`x.item` : sql`e.args`;
  const ordinal = published ? sql`x.ord::int` : sql`0::int`;
  const rows = await db.execute<Activity>(sql`
    WITH page AS MATERIALIZED (
      SELECT e.eth_block,e.tx_hash,e.log_index,e.block_time,e.event_name,${ordinal} AS record,${args} AS args,
        ${published ? sql`b.height` : sql`NULL::int`} AS height
      FROM starfish_events e
      ${
        published
          ? sql`
        JOIN starfish_blocks b ON b.deployment=e.deployment AND b.tx_hash=e.tx_hash AND b.height=(e.args->>'height')::int
        CROSS JOIN LATERAL jsonb_array_elements(e.args->'exits') WITH ORDINALITY AS x(item,ord)
      `
          : sql``
      }
      WHERE e.deployment=${address} AND e.event_name=${name}
        ${assetId ? sql`AND ${args}->>'assetId'=${assetId}` : sql``}
        ${published ? sql`AND (x.item->>'to' = b.landing->>'by')=${kind === "tips"}` : sql``}
        ${pos ? sql`AND (e.eth_block,e.log_index,${ordinal}) < (${pos[0]},${pos[1]},${pos[2]})` : sql``}
      ORDER BY e.eth_block DESC,e.log_index DESC,record DESC LIMIT ${limit + 1}
    )
    SELECT p.eth_block,p.tx_hash,p.log_index,p.block_time,p.event_name,p.record,p.args,
      ${
        kind === "deposits"
          ? sql`
        CASE o.event_name WHEN 'Published' THEN 'Landed' WHEN 'Reclaimed' THEN 'Reclaimed' ELSE 'Unresolved' END AS outcome,
        CASE WHEN o.event_name <> 'Deposited' THEN o.tx_hash END AS outcome_tx,
        CASE WHEN o.event_name <> 'Deposited' THEN o.block_time END AS outcome_time,
        CASE WHEN o.event_name='Published' THEN (o.args->>'height')::int END AS height
      `
          : sql`NULL AS outcome,NULL AS outcome_tx,NULL AS outcome_time,p.height`
      }
    FROM page p
    ${
      kind === "deposits"
        ? sql`
      LEFT JOIN LATERAL (
        SELECT v.event_name,v.tx_hash,v.block_time,v.args FROM starfish_events v
        WHERE v.deployment=${address} AND (v.eth_block,v.log_index)>(p.eth_block,p.log_index)
          AND p.args->>'depositKey' IS NOT NULL AND (
            (v.event_name IN ('Reclaimed','Deposited') AND v.args->>'depositKey'=p.args->>'depositKey')
            OR (v.event_name='Published' AND v.args->'deposits' @> jsonb_build_array(jsonb_build_object('depositKey',p.args->>'depositKey')))
          )
        ORDER BY v.eth_block,v.log_index LIMIT 1
      ) o ON true
    `
        : sql``
    }
    ORDER BY p.eth_block DESC,p.log_index DESC,p.record DESC
  `);
  const tail = rows[limit - 1];
  return {
    rows: rows.slice(0, limit),
    next: rows.length > limit && tail ? `${tail.eth_block}-${tail.log_index}-${tail.record}` : null,
  };
}
