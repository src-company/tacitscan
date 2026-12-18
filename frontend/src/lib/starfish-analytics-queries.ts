import { sql } from "drizzle-orm";
import { db } from "../db";
import { cached } from "./cache";
import { deployments } from "./starfish";
import { ranges, seriesFor, symbols, type History, type Period } from "./starfish-analytics";

// PostgreSQL sums numeric values before turning them back into strings. Do
// not send the full landing/event history or private deposit records to JS.
const flow = (kind: "in" | "out" | "fee") =>
  sql`jsonb_build_array(${sql.join(
    symbols.map((_, i) => sql`coalesce(sum((d->'vol'->${kind}::text->>${i}::integer)::numeric),0)::text`),
    sql`,`,
  )})`;

export async function analytics(network: keyof typeof deployments, range: Period) {
  return cached("sf-analytics:" + network + ":" + range, 30000, async () => {
    const address = deployments[network].address;
    const peer = deployments[network === "beta" ? "alpha" : "beta"].address;
    const step = range === "24h" ? 3600 : 86400;
    const seconds = ranges[range];
    // One statement gives activity, public events and sampled state the
    // same chain view. A grouping set also produces exact range percentiles.
    const [history] = await db.execute<
      History & { tip: number; height: number; updated: string; target_tip: number; target_height: number }
    >(sql`
      WITH bounds AS (
        SELECT c.scanned_through AS tip, c.height, c.updated_at AS updated,
          (c.snapshot->>'tip')::integer AS target_tip,(c.snapshot->>'height')::integer AS target_height,
          ${step}::integer AS step, h.finish,
          GREATEST(CASE WHEN ${seconds}::integer=0 THEN 0 ELSE h.finish-${seconds}::integer+1 END,
            LEAST((SELECT min(block_time) FROM starfish_snapshots WHERE deployment=c.deployment),
                  (SELECT min(block_time) FROM starfish_events WHERE deployment=c.deployment),
                  (SELECT min((landing->>'time')::integer) FROM starfish_blocks WHERE deployment=c.deployment))) AS first_time
        FROM starfish_cursors c
        CROSS JOIN LATERAL (SELECT max(block_time) finish FROM starfish_snapshots
          WHERE deployment=c.deployment AND eth_block<=c.scanned_through) h
        WHERE c.deployment=${address} AND h.finish IS NOT NULL
      ), intervals AS (
        SELECT (landing->>'time')::integer AS at_time, landing->'detail' d,
          (landing->>'time')::integer-lag((landing->>'time')::integer) OVER (ORDER BY height) AS gap
        FROM starfish_blocks WHERE deployment=${address}
      ), activity AS (
        SELECT bucket,count(*) blocks,sum((d->>'notes')::bigint) notes,sum((d->>'spends')::bigint) spends,
          sum((d->>'deposits')::bigint) deposits,sum((d->>'exits')::bigint) exits,
          sum((d->>'forced')::bigint) forced,sum((d->>'skipped')::bigint) skipped,
          sum((d->>'gas')::bigint) gas, count(d->>'gas') "gasBlocks",
          sum((d->>'feeWei')::numeric)::text "feeWei", count(d->>'feeWei') "feeBlocks",
          sum((d->>'spends')::bigint) FILTER(WHERE d->>'gas' IS NOT NULL) "gasSpends",
          percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) "medianGap",
          percentile_cont(0.95) WITHIN GROUP (ORDER BY gap) "p95Gap",
          ${flow("in")} inflow,${flow("out")} outflow,${flow("fee")} tips
        FROM (SELECT at_time/step*step AS bucket,d,gap FROM intervals,bounds WHERE at_time BETWEEN first_time AND finish) a
        GROUP BY GROUPING SETS ((bucket),())
      ), records AS (
        SELECT e.block_time/step*step bucket, (e.args->>'assetId')::integer asset,
          (e.args->>'value')::numeric migrated, lower(e.args->>'to')=${peer} AS peer, NULL::integer AS wait
        FROM starfish_events e,bounds
        WHERE e.deployment=${address} AND e.event_name='Migrated' AND e.block_time BETWEEN first_time AND finish
        UNION ALL
        SELECT e.block_time/step*step, (dep->>'assetId')::integer, 0, false, e.block_time-posted.block_time
        FROM starfish_events e CROSS JOIN bounds
        CROSS JOIN LATERAL jsonb_array_elements(e.args->'deposits') dep
        JOIN LATERAL (
          SELECT d.block_time FROM starfish_events d
          WHERE d.deployment=e.deployment AND d.event_name='Deposited' AND d.args->>'depositKey'=dep->>'depositKey'
            AND (d.eth_block,d.log_index)<(e.eth_block,e.log_index)
          ORDER BY d.eth_block DESC,d.log_index DESC LIMIT 1
        ) posted ON true
        WHERE e.deployment=${address} AND e.event_name='Published' AND e.block_time BETWEEN first_time AND finish
      ), transits AS (
        SELECT bucket, asset, sum(migrated)::text migrated,
          coalesce(sum(migrated) FILTER(WHERE peer),0)::text "toPeer", count(wait) matched,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY wait) "medianWait",
          percentile_cont(0.95) WITHIN GROUP (ORDER BY wait) "p95Wait"
        FROM records GROUP BY GROUPING SETS ((bucket,asset),(asset))
      ), samples AS (
        SELECT DISTINCT ON (s.block_time/step) s.block_time AS time,s.snapshot->'pools' pools, s.snapshot->'usd' usd
        FROM starfish_snapshots s,bounds WHERE s.deployment=${address}
          AND s.block_time BETWEEN first_time AND finish AND s.eth_block<=tip
        ORDER BY s.block_time/step,s.eth_block DESC
      )
      SELECT first_time AS start,finish,step,tip,height,updated,target_tip,target_height,
        (SELECT jsonb_agg(a) FROM activity a) AS activity,
        coalesce((SELECT jsonb_agg(t) FROM transits t),'[]'::jsonb) AS transits,
        (SELECT jsonb_agg(s ORDER BY time) FROM samples s) AS samples
      FROM bounds
    `);
    if (!history?.samples?.length) return null;
    return {
      network,
      range,
      tip: history.tip,
      height: history.height,
      updated: history.updated,
      targetTip: history.target_tip,
      targetHeight: history.target_height,
      caughtUp: history.target_tip === history.tip && history.target_height === history.height,
      ...seriesFor(history),
    };
  });
}
