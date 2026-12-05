use crate::{inspect, load};
use anyhow::{Context, Result, bail, ensure};
use postgres::{
    Client, Config, Transaction,
    config::{Host, SslMode},
};
use serde_json::{Value, json};
use std::path::Path;
use tiny_keccak::{Hasher, Keccak};

pub fn connect() -> Result<Client> {
    let mut config: Config = std::env::var("DATABASE_URL")?.parse()?;
    // Match the existing Node worker on Render's private, single-label DB host.
    // Its optional TLS uses a self-signed certificate. Public hosts and explicit
    // TLS requirements keep their configured verification.
    if std::env::var("RENDER").as_deref() == Ok("true")
        && config.get_ssl_mode() == SslMode::Prefer
        && matches!(config.get_hosts(), [Host::Tcp(host)] if host.starts_with("dpg-") && !host.contains('.'))
    {
        config.ssl_mode(SslMode::Disable);
    }
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls = tokio_postgres_rustls::MakeRustlsConnect::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    Ok(config.connect(tls)?)
}
pub fn migrate(db: &mut Client, dir: &Path) -> Result<()> {
    db.batch_execute("CREATE TABLE IF NOT EXISTS _migrations(filename text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())")?;
    let mut paths = std::fs::read_dir(dir)?
        .map(|v| v.map(|p| p.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    paths.sort();
    for path in paths
        .iter()
        .filter(|p| p.extension().is_some_and(|x| x == "sql"))
    {
        let name = path
            .file_name()
            .unwrap()
            .to_str()
            .context("migration filename")?;
        let mut t = db.transaction()?;
        t.batch_execute("SET LOCAL lock_timeout='5s'; SELECT pg_advisory_xact_lock(81419)")?;
        if t.query_opt("SELECT 1 FROM _migrations WHERE filename=$1", &[&name])?
            .is_none()
        {
            t.batch_execute(&std::fs::read_to_string(path)?)
                .with_context(|| name.to_owned())?;
            t.execute("INSERT INTO _migrations(filename) VALUES($1)", &[&name])?;
        }
        t.commit()?;
    }
    if crate::reference::enabled("LEGACY_ASSET_ID_REPAIR_ENABLED") {
        for r in db.query("SELECT asset_id,etch_txid FROM assets", &[])? {
            let old: String = r.get(0);
            let new = crate::handlers::asset_id(r.get(1))?;
            if old == new {
                continue;
            }
            let mut t = db.transaction()?;
            t.execute(
                "UPDATE commitments SET asset_id=$2 WHERE asset_id=$1",
                &[&old, &new],
            )?;
            t.execute("UPDATE envelopes SET asset_id=$2 WHERE asset_id=$1 AND opcode IN ('CETCH','T_PETCH')",&[&old,&new])?;
            t.execute(
                "UPDATE assets SET asset_id=$2 WHERE asset_id=$1",
                &[&old, &new],
            )?;
            t.commit()?;
        }
    }
    Ok(())
}
// Table names, column names and conflict actions are supplied by the writer.
// All values from the chain are bound as one JSONB parameter.
pub fn insert(t: &mut Transaction, table: &str, row: &Value, conflict: &str) -> Result<()> {
    let cols = row
        .as_object()
        .context("row object")?
        .keys()
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    t.execute(&format!("INSERT INTO {table} ({cols}) SELECT {cols} FROM jsonb_populate_record(NULL::{table},$1) ON CONFLICT {conflict}"),&[row]).with_context(||format!("writing {table}"))?;
    Ok(())
}
pub fn bytea(v: &Value) -> Value {
    v.as_str()
        .map(|s| json!(format!("\\x{s}")))
        .unwrap_or(Value::Null)
}
pub fn addresses(t: &mut Transaction, network: &str, tx: &Value) -> Result<()> {
    for (role, outputs) in [("output", &tx["vout"]), ("input", &tx["vin"])] {
        for item in outputs.as_array().context("invalid tx")? {
            let out = if role == "input" {
                &item["prevout"]
            } else {
                item
            };
            if out["scriptpubkey_type"] == "v1_p2tr"
                && let Some(addr) = out["scriptpubkey_address"]
                    .as_str()
                    .filter(|v| !v.is_empty())
            {
                t.execute("INSERT INTO tx_addresses(network,txid,address,role) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",&[&network,&tx["txid"].as_str(),&addr,&role])?;
            }
        }
    }
    Ok(())
}
fn missing(tx: &Value) -> bool {
    tx["vin"].as_array().is_some_and(|v| {
        v.iter()
            .any(|i| i["is_coinbase"] != true && i["prevout"].is_null())
    })
}
pub fn enrich(
    db: &mut Client,
    network: &str,
    fetch: impl Fn(&str) -> Result<Value>,
) -> Result<bool> {
    let Some(job)=db.query_opt("SELECT txid,block_hash FROM address_enrichment_jobs WHERE network=$1 AND next_attempt_at<=now() ORDER BY next_attempt_at,block_height LIMIT 1",&[&network])? else{return Ok(false)};
    let id: String = job.get(0);
    let hash: String = job.get(1);
    let work = (|| -> Result<()> {
        let tx = fetch(&id)?;
        ensure!(
            tx["txid"] == id
                && tx["status"]["confirmed"] == true
                && tx["status"]["block_hash"] == hash
                && !missing(&tx),
            "incomplete or mismatched confirmed transaction"
        );
        let mut t = db.transaction()?;
        lock(&mut t, network)?;
        if t.execute(
            "DELETE FROM address_enrichment_jobs WHERE network=$1 AND txid=$2 AND block_hash=$3",
            &[&network, &id, &hash],
        )? > 0
        {
            addresses(&mut t, network, &tx)?;
        }
        t.commit()?;
        Ok(())
    })();
    if let Err(e) = work {
        db.execute("UPDATE address_enrichment_jobs SET next_attempt_at=now()+interval '1 minute' WHERE network=$1 AND txid=$2 AND block_hash=$3",&[&network,&id,&hash])?;
        return Err(e);
    }
    Ok(true)
}
fn lock(t: &mut Transaction, network: &str) -> Result<()> {
    t.query_one(
        "SELECT pg_advisory_xact_lock(hashtext($1),81420)",
        &[&network],
    )?;
    Ok(())
}

fn classification(op: &str) -> (&'static str, &'static str) {
    let reserved = matches!(
        op,
        "T_CBTC_TAC_DEPOSIT" | "T_CBTC_TAC_FORCE_CLOSE" | "T_CTAC_LIEN_SPLIT"
    );
    let family = if op.starts_with("T_BTC_S") || op == "T_BTC_AGG" {
        "bitcoin-pool"
    } else if op.starts_with("T_SWAP_")
        || matches!(op, "T_LP_ADD" | "T_LP_REMOVE" | "T_PROTOCOL_FEE_CLAIM")
    {
        "amm"
    } else if op.starts_with("T_LP_") || op.starts_with("T_FARM_") {
        "farm"
    } else if matches!(op, "T_CBTC_LOCK" | "T_CBTC_REDEEM") {
        "collateral"
    } else if matches!(
        op,
        "T_POOL_BRIDGE_BURN" | "T_CROSSOUT_MINT" | "T_BTC_CALL" | "T_ETH_CALL" | "T_CXFER_BOUND"
    ) {
        "bridge"
    } else if reserved
        || [
            "T_SLOT_",
            "T_BRIDGE_",
            "T_DROP",
            "T_DCLAIM",
            "T_WRAPPER",
            "T_DEPOSIT",
            "T_WITHDRAW",
        ]
        .iter()
        .any(|s| op.starts_with(s))
    {
        "legacy"
    } else {
        "bitcoin"
    };
    (
        family,
        if reserved {
            "reserved"
        } else if op == "T_BTC_AGG" {
            "unverified-extension"
        } else if family == "bitcoin-pool" {
            "experimental"
        } else if family == "legacy" || matches!(op, "T_AXFER_VAR" | "T_AXFER_VAR_BPP") {
            "legacy"
        } else {
            "current"
        },
    )
}
fn keccak(bytes: &[u8]) -> String {
    let mut hash = [0; 32];
    let mut k = Keccak::v256();
    k.update(bytes);
    k.finalize(&mut hash);
    format!("0x{}", hex::encode(hash))
}
pub struct Block<'a> {
    pub network: &'a str,
    pub height: i32,
    pub hash: &'a str,
    pub time: String,
}
pub fn observations(
    t: &mut Transaction,
    b: &Block,
    tx: &Value,
    pos: usize,
    rows: &[Value],
    mempool: bool,
) -> Result<()> {
    let first_shield = rows
        .iter()
        .any(|r| r["input"] == 0 && r["result"]["opcode"] == "T_BTC_SHIELD");
    for r in rows {
        let d = &r["result"];
        let op = d["opcode"].as_str().unwrap_or("UNKNOWN");
        let (family, support) = classification(op);
        let i = r["input"].as_u64().unwrap();
        let rejected = i > 0 && (first_shield || op == "T_BTC_SHIELD");
        let validation = if rejected {
            "rejected-placement"
        } else if matches!(support, "reserved" | "unverified-extension") {
            support
        } else {
            "unchecked"
        };
        let mut fields = d.get("fields").cloned().unwrap_or(json!({}));
        if op == "T_BTC_CALL" {
            fields["callId"] = json!(keccak(&hex::decode(format!(
                "{}{}",
                fields["callerPubkey"].as_str().unwrap(),
                fields["nonce"].as_str().unwrap()
            ))?));
        }
        if matches!(op, "T_CBTC_LOCK" | "T_CBTC_REDEEM") {
            let mut id = if op == "T_CBTC_LOCK" {
                let mut x = hex::decode(tx["txid"].as_str().unwrap())?;
                x.reverse();
                x
            } else {
                hex::decode(fields["lockTxid"].as_str().unwrap())?
            };
            id.extend((fields["lockVout"].as_u64().unwrap() as u32).to_le_bytes());
            fields["outpoint"] = json!(keccak(&id));
        }
        let raw = r["rawPayload"].as_str().unwrap();
        let mut row = json!({"network":b.network,"txid":tx["txid"],"input_index":i,"opcode":op,"opcode_byte":raw.get(..2).map(|v|i32::from_str_radix(v,16).unwrap()).unwrap_or(-1),"family":family,"support":support,"asset_id":d["asset"],"block_height":b.height,"block_hash":b.hash,"tx_index":pos,"chain_status":"confirmed","decoded":fields,"raw_payload":bytea(&r["rawPayload"]),"raw_script":bytea(&r["rawScript"]),"carrier":tx,"decode_status":if d["error"].is_null(){"decoded"}else{"malformed"},"decode_error":d["error"],"validation_status":validation,"validation_evidence":null,"decoder_version":2});
        if mempool {
            row["chain_status"] = json!("mempool");
            for k in ["block_height", "block_hash", "tx_index"] {
                row[k] = Value::Null;
            }
        }
        upsert(
            t,
            "protocol_envelopes",
            &row,
            &["network", "txid", "input_index"],
        )?;
        if mempool || rejected || !d["error"].is_null() {
            continue;
        }
        let vouts = tx["vout"].as_array().context("missing vout")?;
        if (i == 0 || op == "T_BTC_SPEND")
            && !matches!(support, "reserved" | "unverified-extension")
        {
            t.execute("INSERT INTO protocol_validation_jobs(network,txid,vout,block_height,block_hash) SELECT $1,$2,n,$3,$4 FROM generate_series(0,$5::integer-1) n ON CONFLICT(network,txid,vout) DO UPDATE SET block_height=EXCLUDED.block_height,block_hash=EXCLUDED.block_hash,status='pending',evidence=NULL,next_attempt_at=now()",&[&b.network,&tx["txid"].as_str(),&b.height,&b.hash,&(vouts.len() as i32)])?;
        }
        if !d["asset"].is_null() {
            for o in d["commitments"].as_array().into_iter().flatten() {
                if o["vout"].as_u64().unwrap() >= vouts.len() as u64 {
                    continue;
                }
                let row = json!({"network":b.network,"txid":tx["txid"],"vout":o["vout"],"asset_id":d["asset"],"commitment":o["commitmentC"],"encrypted_amount":o["encryptedAmount"],"block_height":b.height,"block_hash":b.hash,"validation_status":"unchecked"});
                upsert(t, "protocol_outputs", &row, &["network", "txid", "vout"])?;
            }
        }
    }
    Ok(())
}
fn upsert(t: &mut Transaction, table: &str, row: &Value, keys: &[&str]) -> Result<()> {
    let set = row
        .as_object()
        .unwrap()
        .keys()
        .filter(|c| !keys.contains(&c.as_str()))
        .map(|c| format!("{c}=EXCLUDED.{c}"))
        .collect::<Vec<_>>()
        .join(",");
    let guard = if table == "protocol_envelopes" {
        " WHERE EXCLUDED.chain_status='confirmed' OR protocol_envelopes.chain_status<>'confirmed'"
    } else {
        ""
    };
    insert(
        t,
        table,
        row,
        &format!("({}) DO UPDATE SET {set}{guard}", keys.join(",")),
    )
}
pub fn block(db: &mut Client, network: &str, block: &Value, parity: bool) -> Result<()> {
    write_block(db, network, block, parity, None)
}
pub fn write_block(
    db: &mut Client,
    network: &str,
    block: &Value,
    parity: bool,
    repair: Option<(&str, &str)>,
) -> Result<()> {
    let h = i32::try_from(block["height"].as_i64().context("block height")?)?;
    let hash = block["hash"].as_str().context("block hash")?;
    let prev = if h == 0 && block["previousblockhash"].is_null() {
        ""
    } else {
        block["previousblockhash"]
            .as_str()
            .context("previous hash")?
    };
    let mut t = db.transaction()?;
    lock(&mut t, network)?;
    if let Some((key, expected_parent)) = repair {
        ensure!(prev == expected_parent, "repair block changed at {h}");
        let other = t.query_opt(
            "SELECT height,block_hash FROM protocol_cursors WHERE source=$1",
            &[&key],
        )?;
        if let Some(o) = other {
            ensure!(
                o.get::<_, i64>(0) == i64::from(h) - 1 && o.get::<_, String>(1) == prev,
                "repair checkpoint changed"
            );
        }
    } else {
        let current = t.query_one(
            "SELECT last_indexed_height,last_indexed_block_hash FROM cursor WHERE network=$1",
            &[&network],
        )?;
        ensure!(
            current.get::<_, i32>(0) == h - 1
                && (current.get::<_, String>(1).is_empty() || current.get::<_, String>(1) == prev),
            "block does not extend cursor at {h}"
        );
    }
    let time: String = t
        .query_one(
            "SELECT to_timestamp($1)::text",
            &[&(block["timestamp"].as_i64().context("block time")? as f64)],
        )?
        .get(0);
    let b = Block {
        network,
        height: h,
        hash,
        time,
    };
    let mut inputs = vec![];
    for (pos, tx) in block["txs"]
        .as_array()
        .context("missing transactions")?
        .iter()
        .enumerate()
    {
        let rows = inspect(tx)?;
        if parity {
            observations(&mut t, &b, tx, pos, &rows, false)?;
            for v in tx["vin"].as_array().unwrap() {
                if v["is_coinbase"] != true {
                    inputs.push(json!({"txid":v["txid"],"vout":v["vout"],"spending":tx["txid"]}));
                }
            }
        }
        if let Some(r) = rows.first().filter(|r| r["input"] == 0) {
            t.execute(
                "DELETE FROM commitments WHERE network=$1 AND txid=$2",
                &[&network, &tx["txid"].as_str()],
            )?;
            crate::handlers::save(&mut t, &b, tx, pos, r)?;
            if missing(tx) {
                t.execute("INSERT INTO address_enrichment_jobs(network,txid,block_height,block_hash) VALUES($1,$2,$3,$4) ON CONFLICT(network,txid) DO UPDATE SET block_height=EXCLUDED.block_height,block_hash=EXCLUDED.block_hash,next_attempt_at=now()",&[&network,&tx["txid"].as_str(),&h,&hash])?;
            } else {
                addresses(&mut t, network, tx)?;
            }
        }
    }
    if parity {
        for chunk in inputs.chunks(2000) {
            t.execute("INSERT INTO protocol_spends(network,source_txid,source_vout,spending_txid,block_height,block_hash)
             SELECT $1,i.txid,i.vout,i.spending,$2,$3 FROM jsonb_to_recordset($4) AS i(txid text,vout integer,spending text)
             WHERE EXISTS(SELECT 1 FROM commitments c WHERE c.network=$1 AND c.txid=i.txid AND c.vout=i.vout)
             OR EXISTS(SELECT 1 FROM protocol_outputs o WHERE o.network=$1 AND o.txid=i.txid AND o.vout=i.vout)
             OR EXISTS(SELECT 1 FROM protocol_validation_jobs j WHERE j.network=$1 AND j.txid=i.txid AND j.vout=i.vout)
             ON CONFLICT(network,source_txid,source_vout) DO UPDATE SET spending_txid=EXCLUDED.spending_txid,block_height=EXCLUDED.block_height,block_hash=EXCLUDED.block_hash",&[&network,&h,&hash,&json!(chunk)])?;
        }
        let src = format!("bitcoin:{network}");
        t.execute("INSERT INTO protocol_scan_windows(source,first_height,last_height,block_hash,revision,decoder_version) VALUES($1,$2,$2,$3,'7a917a8ec4dad72210351d80bcbf269073ac790d',2) ON CONFLICT(source,first_height,last_height) DO UPDATE SET block_hash=EXCLUDED.block_hash,revision=EXCLUDED.revision,decoder_version=EXCLUDED.decoder_version,completed_at=now()",&[&src,&i64::from(h),&hash])?;
        let cursor_source = repair.map(|(key, _)| key).unwrap_or(&src);
        t.execute("INSERT INTO protocol_cursors(source,height,block_hash) VALUES($1,$2,$3) ON CONFLICT(source) DO UPDATE SET height=EXCLUDED.height,block_hash=EXCLUDED.block_hash,updated_at=now(),error=NULL",&[&cursor_source,&i64::from(h),&hash])?;
    }
    t.execute("INSERT INTO blocks(network,height,block_hash,block_time) VALUES($1,$2,$3,to_timestamp($4)) ON CONFLICT(network,height) DO UPDATE SET block_hash=EXCLUDED.block_hash,block_time=EXCLUDED.block_time,processed_at=now()",&[&network,&h,&hash,&(block["timestamp"].as_i64().unwrap() as f64)])?;
    if repair.is_none() {
        t.execute("UPDATE cursor SET last_indexed_height=$2,last_indexed_block_hash=$3,updated_at=now() WHERE network=$1",&[&network,&h,&hash])?;
    }
    t.commit()?;
    Ok(())
}
pub fn replay(paths: &[String]) -> Result<()> {
    let network = std::env::var("BITCOIN_NETWORK").unwrap_or_else(|_| "mainnet".into());
    let Some(first) = paths.first() else {
        bail!("expected block paths")
    };
    let dir = Path::new(first).parent().context("block directory")?;
    let mut db = connect()?;
    for (i, path) in paths.iter().enumerate() {
        let data = load(Path::new(path))?;
        if i == 0 {
            db.execute("INSERT INTO cursor(network,last_indexed_height,last_indexed_block_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",&[&network,&(i32::try_from(data["height"].as_i64().context("height")?)?-1),&data["previousblockhash"].as_str()])?;
        }
        block(&mut db, &network, &data, true)?;
    }
    while enrich(&mut db, &network, |txid| {
        ensure!(
            txid.len() == 64 && txid.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid txid"
        );
        load(&dir.join(format!("{txid}.gz")))
    })? {}
    Ok(())
}
