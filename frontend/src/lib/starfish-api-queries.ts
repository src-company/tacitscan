import { sql } from "drizzle-orm";
import { db } from "../db";
import { deployments } from "./starfish";
import {
  ApiError,
  finality,
  freshness,
  type ApiRequest,
  type Checkpoint,
} from "./starfish-api";
import { contracts } from "./starfish-contracts";
import { type Landing } from "./starfish-explorer";
import { leaderStats, verificationStats } from "./starfish-protocol";

type Summary = {
  volume: Record<"in" | "out" | "fee", string[]>;
  [key: string]: unknown;
};
type HeadRow = Checkpoint & { version: string; summary: Summary | null };
type Result = { data: unknown; next?: string | null };

async function checkpoint(address: string) {
  const [row] = await db.execute<HeadRow>(sql`
    SELECT c.snapshot, c.height AS indexed, c.scanned_through AS scanned, c.updated_at AS updated,
      c.block_hash AS hash, c.xmin::text AS version, b.cumulative AS summary
    FROM starfish_cursors c
    LEFT JOIN starfish_blocks b ON b.deployment=c.deployment AND b.height=c.height
    WHERE c.deployment=${address}
  `);
  if (!row || (row.indexed > 0 && !row.summary))
    throw new ApiError("Starfish index unavailable", 503);
  return row;
}

async function readPage(
  query: ApiRequest,
  head: HeadRow,
  status: ReturnType<typeof freshness>,
): Promise<Result> {
  const { network, resource, cursor, id, limit, assetId } = query;
  const address = deployments[network].address;
  const { snapshot } = head;
  const totals = status.caughtUp ? head.summary : null;
  const at = (block: number) => finality(block, snapshot);

  switch (resource) {
    case "health": {
      const [checks] = await db.execute<{
        failures: number;
        unchecked: number;
        stored: number;
      }>(sql`
        SELECT count(*)::integer AS stored,
          count(*) FILTER (WHERE jsonb_array_length(landing#>'{detail,verification,errors}') > 0)::integer AS failures,
          count(*) FILTER (WHERE landing#>>'{detail,verification,independent}' IS NULL)::integer AS unchecked
        FROM starfish_blocks WHERE deployment = ${address}
      `);
      if (!checks) throw new ApiError("Verification coverage unavailable", 503);
      status.healthy =
        status.healthy &&
        checks.stored === head.indexed &&
        checks.failures === 0;
      return {
        data: {
          ...status,
          storedBlocks: checks.stored,
          failedBlocks: checks.failures,
          sp1Unavailable: checks.unchecked,
        },
      };
    }
    case "stats":
      return { data: { snapshot, totals } };
    case "contracts":
      return { data: contracts[network] };
    case "assets": {
      const rows = snapshot.pools.map((pool, i) => ({
        ...pool,
        assetId: String(i + 1),
        decimals: 8,
        deposited: totals?.volume.in[i] ?? null,
        exited: totals?.volume.out[i] ?? null,
        leaderTips: totals?.volume.fee[i] ?? null,
      }));
      return { data: assetId ? rows[Number(assetId) - 1] : rows };
    }
    case "blocks": {
      const rows = await db.execute<{
        landing: Landing;
        block_hash: string;
        cumulative?: Summary;
      }>(sql`
        SELECT landing,block_hash${id ? sql`,cumulative` : sql``} FROM starfish_blocks
        WHERE deployment=${address}
          ${id ? sql`AND height=${Number(id)}` : cursor ? sql`AND height<${Number(cursor)}` : sql``}
        ORDER BY height DESC LIMIT ${limit + 1}
      `);
      if (id && !rows.length) throw new ApiError("Block not indexed", 404);
      const data = rows
        .slice(0, limit)
        .map(({ landing, block_hash, cumulative }) => ({
          ...(id
            ? landing
            : {
                height: landing.height,
                time: landing.time,
                block: landing.block,
                tx: landing.tx,
              }),
          blockHash: block_hash,
          finality: at(landing.block),
          cumulative,
        }));
      return {
        data: id ? data[0] : data,
        next: rows.length > limit ? String(data[limit - 1]!.height) : null,
      };
    }
    case "snapshots": {
      const rows = await db.execute<{
        eth_block: number;
        block_hash: string;
        block_time: number;
        snapshot: unknown;
      }>(sql`
        SELECT eth_block,block_hash,block_time,snapshot FROM starfish_snapshots
        WHERE deployment=${address} ${cursor ? sql`AND eth_block<${Number(cursor)}` : sql``}
        ORDER BY eth_block DESC LIMIT ${limit + 1}
      `);
      return {
        data: rows
          .slice(0, limit)
          .map((r) => ({ ...r, finality: at(r.eth_block) })),
        next: rows.length > limit ? String(rows[limit - 1]!.eth_block) : null,
      };
    }
    case "tx": {
      const pos = cursor?.split("-").map(Number);
      const rows = await db.execute<{
        eth_block: number;
        log_index: number;
      }>(sql`
        SELECT eth_block,block_hash,block_time,tx_hash,log_index,event_name,contract,args FROM starfish_events
        WHERE deployment=${address} AND tx_hash=${id}
          ${pos ? sql`AND (eth_block,log_index)<(${pos[0]},${pos[1]})` : sql``}
        ORDER BY eth_block DESC,log_index DESC LIMIT ${limit + 1}
      `);
      if (id && !cursor && !rows.length)
        throw new ApiError("Transaction not indexed", 404);
      const tail = rows[limit - 1];
      return {
        data: rows
          .slice(0, limit)
          .map((r) => ({ ...r, finality: at(r.eth_block) })),
        next:
          rows.length > limit && tail
            ? tail.eth_block + "-" + tail.log_index
            : null,
      };
    }
    case "leaders": {
      const { rows, next } = await leaderStats(network, cursor, limit);
      return { data: rows, next };
    }
    case "verifiers":
      return { data: await verificationStats(network) };
  }
}

export async function queryStarfishApi(query: ApiRequest) {
  const address = deployments[query.network].address;
  // The worker updates the cursor with every atomic range. Retry once if an
  // intervening commit changed the head while reading a page through a shared helper.
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await checkpoint(address);
    const status = freshness(head);
    const page = await readPage(query, head, status);
    if (!["stats", "assets", "contracts"].includes(query.resource)) {
      const current = await db.execute(
        sql`SELECT 1 FROM starfish_cursors WHERE deployment=${address} AND xmin::text=${head.version}`,
      );
      if (!current.length) continue;
    }
    return {
      network: query.network,
      deployment: address,
      index: status,
      data: page.data,
      nextCursor: page.next ?? null,
    };
  }
  throw new ApiError("Starfish index is updating. Retry shortly.", 503);
}
