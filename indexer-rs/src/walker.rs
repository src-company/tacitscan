use crate::{
    source::{Source, setting},
    store,
};
use anyhow::{Result, bail, ensure};
use postgres::Client;
use std::{thread, time::Duration};
fn rewind(
    db: &mut Client,
    source: &mut Source,
    network: &str,
    old: (i32, &str),
    depth: i32,
) -> Result<()> {
    let rows=db.query("SELECT height,block_hash FROM blocks WHERE network=$1 AND height BETWEEN $2 AND $3 ORDER BY height DESC",&[&network,&old.0.saturating_sub(depth),&old.0])?;
    for row in rows {
        let h: i32 = row.get(0);
        let hash: String = row.get(1);
        if source.hash(h)? != hash {
            continue;
        }
        let mut t = db.transaction()?;
        t.query_one(
            "SELECT pg_advisory_xact_lock(hashtext($1),81420)",
            &[&network],
        )?;
        let count=t.execute("UPDATE cursor SET last_indexed_height=$2,last_indexed_block_hash=$3,updated_at=now() WHERE network=$1 AND last_indexed_height=$4 AND last_indexed_block_hash=$5",&[&network,&h,&hash,&old.0,&old.1])?;
        ensure!(count == 1, "cursor changed while finding common ancestor");
        t.execute("UPDATE envelopes SET chain_status='orphaned',commitment_valid=NULL,commitment_checked_at=NULL,issuer_sig_valid=NULL,issuer_sig_checked_at=NULL WHERE network=$1 AND block_height>$2",&[&network,&h])?;
        t.execute("DELETE FROM tx_addresses WHERE network=$1 AND txid IN (SELECT txid FROM envelopes WHERE network=$1 AND chain_status='orphaned')",&[&network])?;
        for (table, col) in [
            ("address_enrichment_jobs", "block_height"),
            ("commitments", "block_height"),
            ("assets", "etch_height"),
            ("protocol_validation_jobs", "block_height"),
            ("protocol_outputs", "block_height"),
            ("protocol_spends", "block_height"),
            ("blocks", "height"),
        ] {
            t.execute(
                &format!("DELETE FROM {table} WHERE network=$1 AND {col}>$2"),
                &[&network, &h],
            )?;
        }
        t.execute("UPDATE protocol_envelopes SET chain_status='orphaned',validation_status='unchecked',validation_evidence=NULL WHERE network=$1 AND block_height>$2",&[&network,&h])?;
        let src = format!("bitcoin:{network}");
        let n = i64::from(h);
        t.execute(
            "DELETE FROM protocol_scan_windows WHERE source=$1 AND last_height>$2",
            &[&src, &n],
        )?;
        t.execute(
            "UPDATE protocol_cursors SET height=$2,block_hash=$3,updated_at=now() WHERE source=$1",
            &[&src, &n, &hash],
        )?;
        t.commit()?;
        return Ok(());
    }
    bail!("no common ancestor in {depth} blocks")
}
pub fn walk(stop: Option<i32>) -> Result<()> {
    let mut source = Source::new()?;
    let network = source.network.clone();
    let mut db = store::connect()?;
    let depth = setting(
        "WALKER_CONFIRMATION_DEPTH",
        setting("CONFIRMATION_DEPTH", 1, 1)?,
        1,
    )?;
    let poll = Duration::from_secs(setting("TIP_POLL_INTERVAL", 30, 1)? as u64);
    let batch = setting("BACKFILL_BATCH_SIZE", 10, 1)?;
    let reorg = setting("MAX_REORG_DEPTH", 20, 1)?;
    let parity = std::env::var("PARITY_INDEXING_ENABLED").as_deref() == Ok("true");
    let start = setting("START_HEIGHT", 860000, 0)?;
    db.execute("INSERT INTO cursor(network,last_indexed_height,last_indexed_block_hash) VALUES($1,$2,'') ON CONFLICT DO NOTHING",&[&network,&(start-1)])?;
    loop {
        let step = (|| -> Result<(bool, bool)> {
            let row = db.query_one(
                "SELECT last_indexed_height,last_indexed_block_hash FROM cursor WHERE network=$1",
                &[&network],
            )?;
            let h: i32 = row.get(0);
            let mut prev: String = row.get(1);
            if stop.is_some_and(|end| h >= end) {
                return Ok((true, false));
            }
            let tip = source.tip(h.saturating_add(depth).saturating_add(1))?;
            let end = stop
                .unwrap_or(i32::MAX)
                .min(tip - depth)
                .min(h.saturating_add(batch));
            for next in h + 1..=end {
                let block = source.fetch_block(next)?;
                if !prev.is_empty() && block["previousblockhash"] != prev {
                    rewind(&mut db, &mut source, &network, (next - 1, &prev), reorg)?;
                    return Ok((false, false));
                }
                store::block(&mut db, &network, &block, parity)?;
                prev = block["hash"].as_str().unwrap().into();
                eprintln!("[{network}] committed {next}");
            }
            Ok((false, end <= h))
        })();
        match step {
            Ok((true, _)) => return Ok(()),
            Ok((false, false)) => continue,
            Ok((false, true)) => {}
            Err(e) => {
                eprintln!("[{network}] {e:#}");
                if db.is_closed() {
                    db = store::connect()?;
                }
            }
        }
        thread::sleep(poll);
    }
}
