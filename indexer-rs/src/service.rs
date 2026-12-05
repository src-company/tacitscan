use crate::{
    accepted, evm, readiness,
    reference::{self, Feed, enabled},
    source::{Source, setting},
    store, walker, workers,
};
use anyhow::{Context, Result, ensure};
use postgres::Client;
use serde_json::{Value, json};
use std::{
    env,
    path::Path,
    thread,
    time::{Duration, Instant},
};

pub fn bitcoin_repair(
    db: &mut Client,
    source: &mut Source,
    from: i32,
    to: i32,
    apply: bool,
) -> Result<()> {
    ensure!(from >= 0 && to >= from, "invalid Bitcoin repair range");
    eprintln!("Replay {} {from}..{to}", source.network);
    if !apply {
        return Ok(());
    }
    ensure!(
        enabled("PARITY_INDEXING_ENABLED"),
        "enable protocol indexing for repair"
    );
    let n = source.network.clone();
    let cursor = db
        .query_one(
            "SELECT last_indexed_height FROM cursor WHERE network=$1",
            &[&n],
        )?
        .get::<_, i32>(0);
    ensure!(to <= cursor, "repair exceeds Bitcoin cursor");
    let key = format!("bitcoin-replay:{n}:v2:{from}:{to}");
    let prior = db.query_opt(
        "SELECT height,block_hash FROM protocol_cursors WHERE source=$1",
        &[&key],
    )?;
    let (next, mut prev) = if let Some(r) = prior {
        let h = i32::try_from(r.get::<_, i64>(0))?;
        let hash: String = r.get(1);
        ensure!(source.hash(h)? == hash, "replay checkpoint reorganized");
        (h + 1, hash)
    } else {
        (
            from,
            if from > 0 {
                source.hash(from - 1)?
            } else {
                String::new()
            },
        )
    };
    for h in next..=to {
        let block = source.fetch_block(h)?;
        store::write_block(db, &n, &block, true, Some((&key, &prev)))?;
        prev = block["hash"].as_str().context("Bitcoin block hash")?.into();
    }
    Ok(())
}
pub fn evm_repair(chain: i32, mut from: i64, apply: bool) -> Result<()> {
    let min = crate::abi::DEPLOYMENTS["contracts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["chainId"] == chain)
        .filter_map(|c| c["startBlock"].as_i64())
        .min()
        .context("unsupported chain")?;
    ensure!(from >= min, "repair starts before deployment");
    let mut db = store::connect()?;
    let source = format!("evm:{chain}");
    if let Some(row)=db.query_opt("SELECT first_height FROM protocol_scan_windows WHERE source=$1 AND first_height<=$2 AND last_height>=$2 ORDER BY first_height LIMIT 1",&[&source,&from])?{from=row.get(0);}
    let cur = db.query_one(
        "SELECT height,block_hash FROM protocol_cursors WHERE source=$1",
        &[&source],
    )?;
    let target: i64 = cur.get(0);
    let prev: String = cur.get(1);
    ensure!(from <= target, "no existing tail to repair");
    eprintln!("Replay {source} from {from} through {target}");
    if !apply {
        return Ok(());
    }
    ensure!(
        chain != 1 || enabled("EVM_REQUIRE_CALL_TRACES"),
        "Ethereum repair requires traces"
    );
    let mut rpc = evm::Rpc::new(&evm::url(chain)?)?;
    ensure!(
        crate::abi::quantity(&rpc.call("eth_chainId", json!([]))?)? == chain as u64,
        "wrong chain"
    );
    let anchor = rpc.block(from - 1)?;
    let mut t = db.transaction()?;
    t.query_one("SELECT pg_advisory_xact_lock($1,81421)", &[&chain])?;
    ensure!(t.execute("UPDATE protocol_cursors SET height=$4,block_hash=$5,error=NULL,updated_at=now() WHERE source=$1 AND height=$2 AND block_hash=$3",&[&source,&target,&prev,&(from-1),&anchor["hash"].as_str()])?==1,"checkpoint changed");
    for table in ["protocol_events", "protocol_settlements", "protocol_assets"] {
        t.execute(
            &format!("DELETE FROM {table} WHERE chain_id=$1 AND block_height>=$2"),
            &[&chain, &from],
        )?;
    }
    t.execute(
        "DELETE FROM protocol_scan_windows WHERE source=$1 AND last_height>=$2",
        &[&source, &from],
    )?;
    t.execute(
        "DELETE FROM protocol_blocks WHERE source=$1 AND height>=$2",
        &[&source, &from],
    )?;
    t.execute("INSERT INTO protocol_blocks(source,height,block_hash) VALUES($1,$2,$3) ON CONFLICT(source,height) DO UPDATE SET block_hash=EXCLUDED.block_hash",&[&source,&(from-1),&anchor["hash"].as_str()])?;
    t.execute("UPDATE protocol_snapshots SET error='EVM replay in progress' WHERE source=$1 OR (source='tacitscan' AND resource='readiness')",&[&source])?;
    t.commit()?;
    evm::run(chain, Some(target))
}
fn run_retry(name: &'static str, mut work: impl FnMut() -> Result<()> + Send + 'static) {
    thread::spawn(move || {
        loop {
            if let Err(e) = work() {
                eprintln!("[{name}] {e:#}");
            }
            thread::sleep(Duration::from_secs(15));
        }
    });
}
fn feed(prefix: &str) -> Result<Feed> {
    let url = env::var(format!("{prefix}_URL"))
        .or_else(|_| env::var(format!("{prefix}_HOSTPORT")).map(|s| format!("http://{s}")))?;
    Feed::new(&url)
}
fn backfill(db: &mut Client, source: &mut Source) -> Result<()> {
    if enabled("LEGACY_REDECODE_ENABLED") {
        crate::handlers::redecode(db)?;
    }
    // Search for a 32-byte data push followed by CHECKSIG throughout the script.
    let mut last = String::new();
    loop {
        let rows=db.query("SELECT txid,raw_witness FROM envelopes WHERE spending_pubkey IS NULL AND txid>$1 ORDER BY txid LIMIT 500",&[&last])?;
        for r in &rows {
            last = r.get(0);
            let raw: Vec<u8> = r.get(1);
            let key = crate::witness::signer(&raw).unwrap_or_else(|| "-".into());
            db.execute(
                "UPDATE envelopes SET spending_pubkey=$2 WHERE txid=$1 AND spending_pubkey IS NULL",
                &[&last, &key],
            )?;
        }
        if rows.len() < 500 {
            break;
        }
    }
    let mut last = String::new();
    loop {
        let rows=db.query("SELECT txid FROM envelopes WHERE commit_txid IS NULL AND txid>$1 ORDER BY txid LIMIT 200",&[&last])?;
        for r in &rows {
            last = r.get(0);
            if let Ok(tx) = source.mempool_tx(&last) {
                let parent = tx["vin"][0]["txid"]
                    .as_str()
                    .filter(|s| s.len() == 64)
                    .unwrap_or("-");
                db.execute(
                    "UPDATE envelopes SET commit_txid=$2 WHERE txid=$1 AND commit_txid IS NULL",
                    &[&last, &parent],
                )?;
            }
        }
        if rows.len() < 200 {
            break;
        }
    }
    Ok(())
}
pub fn run(dir: &Path) -> Result<()> {
    let mut source = Source::new()?;
    let n = source.network.clone();
    let mut db = store::connect()?;
    let mut lease = store::connect()?;
    let revision = env::var("RENDER_GIT_COMMIT").unwrap_or_default();
    let application = if revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit()) {
        format!("tacitscan/rust/{}", revision.to_ascii_lowercase())
    } else {
        "tacitscan/rust".to_owned()
    };
    lease.query_one(
        "SELECT set_config('application_name', $1, false)",
        &[&application],
    )?;
    let row = lease.query_one(
        "SELECT pg_try_advisory_lock(hashtext($1),81429),pg_backend_pid()",
        &[&n],
    )?;
    ensure!(
        row.get::<_, bool>(0),
        "another deployment holds writer lease"
    );
    let pid: i32 = row.get(1);
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(5));
            if !lease
                .query_one("SELECT pg_backend_pid()", &[])
                .is_ok_and(|r| r.get::<_, i32>(0) == pid)
            {
                eprintln!("writer lease lost");
                std::process::exit(1);
            }
        }
    });
    let auto = enabled("AUTO_PROTOCOL_REPLAY");
    let accepted = enabled("ACCEPTED_STATE_ENABLED");
    if accepted || auto {
        feed("TACIT_REFERENCE")?;
        feed("BTC_POOL_REFERENCE")?;
        ensure!(
            enabled("PARITY_INDEXING_ENABLED"),
            "protocol indexing required"
        );
    }
    if accepted {
        ensure!(
            enabled("REFERENCE_INDEXING_ENABLED"),
            "reference indexing required for accepted state"
        );
    }
    if auto {
        for id in [1, 8453, 4663] {
            evm::url(id)?;
        }
    }
    store::migrate(&mut db, dir)?;
    if auto {
        let from = setting("START_HEIGHT", 948241, 0)?;
        let key = format!("bootstrap:{n}:{}:v2:{from}", reference::REV);
        db.execute("INSERT INTO protocol_cursors(source,height,block_hash) SELECT $1,last_indexed_height,last_indexed_block_hash FROM cursor WHERE network=$2 ON CONFLICT DO NOTHING",&[&key,&n])?;
        if let Some(r) = db.query_opt(
            "SELECT height FROM protocol_cursors WHERE source=$1",
            &[&key],
        )? {
            let end = i32::try_from(r.get::<_, i64>(0))?;
            if end >= from {
                loop {
                    match bitcoin_repair(&mut db, &mut source, from, end, true) {
                        Ok(()) => break,
                        Err(e) => {
                            eprintln!("[bootstrap] {e:#}");
                            thread::sleep(Duration::from_secs(30));
                            if db.is_closed() {
                                db = store::connect()?;
                            }
                        }
                    }
                }
            }
        }
    }
    thread::spawn(|| {
        if let Err(e) = (|| backfill(&mut store::connect()?, &mut Source::new()?))() {
            eprintln!("[backfill] {e:#}");
        }
    });
    for name in [
        "addresses",
        "mempool",
        "resolver",
        "validator",
        "mint-validator",
    ] {
        run_retry(name, move || workers::run(name, false));
    }
    if enabled("EVM_INDEXING_ENABLED") {
        for id in [1, 8453, 4663] {
            if evm::url(id).is_ok() {
                run_retry("evm", move || evm::run(id, None));
            }
        }
    }
    if accepted {
        let n = n.clone();
        run_retry("accepted-state", move || {
            let mut db = store::connect()?;
            let state = feed("TACIT_REFERENCE")?;
            let pool = feed("BTC_POOL_REFERENCE")?;
            let mut validated_epoch = None;
            loop {
                let count = accepted::batch(&mut db, &n, &state, &pool, &mut validated_epoch)?;
                thread::sleep(Duration::from_millis(if count == 0 { 15000 } else { 500 }));
            }
        });
    }
    if enabled("REFERENCE_INDEXING_ENABLED") {
        let n = n.clone();
        run_retry("reference", move || {
            let mut db = store::connect()?;
            let mut source = Source::new()?;
            loop {
                let start = Instant::now();
                if let Err(e) = (|| -> Result<Value> {
                    let sample = readiness::sample_targets(&mut source)?;
                    reference::references(&mut db, &n)?;
                    readiness::report(
                        &mut db,
                        &mut source,
                        sample,
                        start.elapsed().as_millis() as u64,
                        true,
                    )
                })() {
                    db.execute("UPDATE protocol_snapshots SET error=$1 WHERE source='tacitscan' AND resource='readiness'",&[&e.to_string()])?;
                    eprintln!("[reference] {e:#}");
                }
                thread::sleep(Duration::from_secs(60));
            }
        });
    }
    walker::walk(None)
}
