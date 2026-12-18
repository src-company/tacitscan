import { and, desc, eq, gt, gte, lt, sql } from "drizzle-orm";
import type { DB } from "./db.js";
import {
  starfishBlocks as blocks,
  starfishCursors as cursors,
  starfishEvents,
  starfishSnapshots,
} from "./schema.js";

type Cursor = Pick<typeof cursors.$inferSelect, "height" | "blockHash" | "scannedThrough">;

export function starfishStore(db: DB, address: string) {
  const deployment = eq(cursors.deployment, address);
  return {
    async cursor() {
      return (await db.select().from(cursors).where(deployment))[0];
    },
    async block(height: number) {
      return (
        await db
          .select()
          .from(blocks)
          .where(and(eq(blocks.deployment, address), eq(blocks.height, height)))
      )[0];
    },
    async snapshotBefore(before: number, from: number) {
      const s = starfishSnapshots;
      const [row] = await db
        .select({ ethBlock: s.ethBlock, blockHash: s.blockHash })
        .from(s)
        .where(and(eq(s.deployment, address), gte(s.ethBlock, from), lt(s.ethBlock, before)))
        .orderBy(desc(s.ethBlock))
        .limit(1);
      return row;
    },
    async commit(
      previous: Cursor | undefined,
      keep: number,
      rows: (typeof blocks.$inferInsert)[],
      next: typeof cursors.$inferInsert,
      batch: {
        from: number;
        events: (typeof starfishEvents.$inferInsert)[];
        snapshots: (typeof starfishSnapshots.$inferInsert)[];
      },
    ) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(81431, hashtext(${address}))`);
        const [current] = await tx.select().from(cursors).where(deployment);
        if (
          current?.blockHash !== previous?.blockHash ||
          current?.height !== previous?.height ||
          current?.scannedThrough !== previous?.scannedThrough
        )
          throw new Error("Starfish cursor changed");
        if (keep < (current?.height ?? 0)) {
          await tx.delete(blocks).where(and(eq(blocks.deployment, address), gt(blocks.height, keep)));
        }
        for (let i = 0; i < rows.length; i += 100) {
          await tx.insert(blocks).values(rows.slice(i, i + 100));
        }
        // A reorg can replace deposits or queue events even if the last
        // Starfish landing did not change. Trim both histories by ETH height.
        if (current && batch.from <= current.scannedThrough) {
          await tx
            .delete(starfishEvents)
            .where(and(eq(starfishEvents.deployment, address), gte(starfishEvents.ethBlock, batch.from)));
          await tx
            .delete(starfishSnapshots)
            .where(
              and(eq(starfishSnapshots.deployment, address), gte(starfishSnapshots.ethBlock, batch.from)),
            );
        }
        // Compact only the previous transient head. An event sample or the
        // final sample of an earlier UTC hour always remains available.
        const nextHead = batch.snapshots.at(-1);
        if (
          current &&
          nextHead &&
          nextHead.ethBlock === next.scannedThrough &&
          current.scannedThrough < batch.from
        ) {
          const hour = Math.floor(nextHead.blockTime / 3600) * 3600;
          await tx
            .delete(starfishSnapshots)
            .where(
              and(
                eq(starfishSnapshots.deployment, address),
                eq(starfishSnapshots.ethBlock, current.scannedThrough),
                gte(starfishSnapshots.blockTime, hour),
                sql`${starfishSnapshots.snapshot}->>'sample' = 'head'`,
              ),
            );
        }
        for (let i = 0; i < batch.events.length; i += 100) {
          await tx.insert(starfishEvents).values(batch.events.slice(i, i + 100));
        }
        for (let i = 0; i < batch.snapshots.length; i += 100) {
          await tx.insert(starfishSnapshots).values(batch.snapshots.slice(i, i + 100));
        }
        await tx
          .insert(cursors)
          .values(next)
          .onConflictDoUpdate({
            target: cursors.deployment,
            set: { ...next, updatedAt: sql`now()` },
          });
      });
    },
  };
}
