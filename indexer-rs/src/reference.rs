use anyhow::{Context, Result, bail, ensure};
use postgres::{Client, GenericClient};
use reqwest::{Url, blocking::Client as Http};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    io::Read,
    time::{Duration, Instant},
};
pub const REV: &str = "7a917a8ec4dad72210351d80bcbf269073ac790d";
pub fn enabled(key: &str) -> bool {
    std::env::var(key).as_deref() == Ok("true")
}
pub struct Feed {
    base: Url,
    client: Http,
    pub origin: String,
}
impl Feed {
    pub fn new(url: &str) -> Result<Self> {
        let base = Url::parse(url)?;
        let origin = base.origin().ascii_serialization();
        Ok(Self {
            base,
            origin,
            client: Http::builder().timeout(Duration::from_secs(15)).build()?,
        })
    }
    pub fn get(&self, path: &str, params: &[(&str, &str)]) -> Result<Value> {
        let mut url = self.base.join(path)?;
        if !params.is_empty() {
            url.query_pairs_mut().extend_pairs(params.iter().copied());
        }
        let host = self
            .origin
            .split_once("://")
            .map_or(self.origin.as_str(), |(_, host)| host);
        let mut req = self.client.get(url).header("accept", "application/json");
        if path.starts_with("/tacitscan/output/") {
            req = req.timeout(Duration::from_secs(120));
        }
        let mut response = req.send().map_err(|e| {
            let reason = if e.is_timeout() {
                "timeout"
            } else if e.is_connect() {
                "connection failed"
            } else {
                "network error"
            };
            anyhow::anyhow!("Reference {host} unavailable ({reason})")
        })?;
        ensure!(
            response.status().is_success(),
            "reference HTTP {}",
            response.status().as_u16()
        );
        ensure!(
            !response
                .headers()
                .get("x-tacitscan-replay")
                .is_some_and(|v| v == "retrying"),
            "Canonical replay is retrying"
        );
        let mut bytes = vec![];
        response.by_ref().take(8_000_001).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 8_000_000, "reference response too large");
        let body: Value = serde_json::from_slice(&bytes)?;
        ensure!(body.is_object(), "invalid reference response");
        ensure!(
            !truth(&body["error"]),
            "Reference {host} reported an error on {path}"
        );
        Ok(body)
    }
}
pub fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(x) => *x,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_i64() != Some(0),
        _ => true,
    }
}
pub fn stamp(db: &mut impl GenericClient) -> Result<String> {
    Ok(db.query_one("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",&[])?.get(0))
}
pub fn publish(db: &mut impl GenericClient, src: &str, key: &str, body: &Value) -> Result<()> {
    db.execute("INSERT INTO protocol_snapshots(source,resource,body) VALUES($1,$2,$3) ON CONFLICT(source,resource) DO UPDATE SET body=EXCLUDED.body,fetched_at=now(),error=NULL",&[&src,&key,body])?;
    Ok(())
}
pub fn snapshot(db: &mut Client, src: &str, key: &str, work: Result<Value>) -> Result<()> {
    match work {
        Ok(v) => publish(db, src, key, &v)?,
        Err(e) => {
            db.execute("INSERT INTO protocol_snapshots(source,resource,body,error) VALUES($1,$2,'{}',$3) ON CONFLICT(source,resource) DO UPDATE SET error=EXCLUDED.error",&[&src,&key,&e.to_string()])?;
        }
    }
    Ok(())
}
fn chain(
    db: &mut impl GenericClient,
    network: &str,
    h: i32,
    hash: &str,
    mismatch: &str,
) -> Result<()> {
    ensure!(
        db.query_opt(
            "SELECT 1 FROM blocks WHERE network=$1 AND height=$2 AND block_hash=$3",
            &[&network, &h, &hash]
        )?
        .is_some(),
        "{mismatch}"
    );
    Ok(())
}
fn prior(db: &mut Client, src: &str, key: &str) -> Result<Value> {
    Ok(db
        .query_opt(
            "SELECT body FROM protocol_snapshots WHERE source=$1 AND resource=$2",
            &[&src, &key],
        )?
        .map(|r| r.get(0))
        .unwrap_or(Value::Null))
}
fn journal_sequence(value: &Value) -> Result<i64> {
    if let Some(n) = value.as_u64() {
        return Ok(i64::try_from(n)?);
    }
    let text = value.as_str().context("Invalid state sequence")?;
    ensure!(
        !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()),
        "Invalid state sequence"
    );
    Ok(text.parse()?)
}

pub fn canonical(db: &mut Client, feed: &Feed, n: &str) -> Result<()> {
    let status = feed.get("/tacitscan/status", &[])?;
    ensure!(
        status["network"] == n && status["sourceRevision"] == REV,
        "Canonical replay unavailable"
    );
    let epoch = status["epoch"]
        .as_str()
        .context("Missing canonical epoch")?;
    let target = journal_sequence(&status["lastSeq"])?;
    let height = i32::try_from(status["height"].as_i64().context("Invalid state height")?)?;
    let src = format!("tacit:{n}");
    let staged = db.query_one(
        "SELECT coalesce(max(seq),0),
                (SELECT body->>'epoch' FROM protocol_snapshots WHERE source=$1 AND resource='accepted-state')
         FROM protocol_state_changes WHERE source=$1 AND epoch=$2 AND seq<=$3",
        &[&src,&epoch,&target])?;
    let mut after: i64 = staged.get(0);
    let initial_epoch: Option<String> = staged.get(1);
    let deadline = Instant::now() + Duration::from_secs(10);
    while after < target {
        let page = feed.get(
            "/tacitscan/changes",
            &[
                ("epoch", epoch),
                ("after", &after.to_string()),
                ("at", &target.to_string()),
            ],
        )?;
        let rows = page["rows"]
            .as_array()
            .context("Invalid canonical journal page")?;
        ensure!(
            page["epoch"] == epoch && page["sourceRevision"] == REV && rows.len() <= 1000,
            "Invalid canonical journal page"
        );
        ensure!(!rows.is_empty(), "State pagination stalled");
        for row in rows {
            let next = journal_sequence(&row["seq"])?;
            ensure!(next > after && next <= target, "Invalid state sequence");
            after = next;
        }
        db.execute(
            "INSERT INTO protocol_state_changes(source,epoch,seq,kind,record_key,body,deleted)
             SELECT $1,$2,r.seq,r.kind,r.record_key,r.body,r.deleted FROM jsonb_to_recordset($3::jsonb)
             AS r(seq bigint,kind text,record_key text,body jsonb,deleted boolean) ON CONFLICT DO NOTHING",
            &[&src,&epoch,&page["rows"]])?;
        ensure!(
            after == target || Instant::now() < deadline,
            "Importing canonical state: journal sequence {after} of {target}"
        );
    }
    ensure!(
        feed.get("/tacitscan/status", &[])?["epoch"] == epoch,
        "State reorganized during import"
    );
    let mut t = db.transaction()?;
    t.query_one("SELECT pg_advisory_xact_lock(hashtext($1),81420)", &[&n])?;
    chain(
        &mut t,
        n,
        height,
        status["hash"].as_str().context("Missing checkpoint hash")?,
        "Canonical state checkpoint differs from local chain",
    )?;
    let current = t.query_opt(
        "SELECT body->>'epoch', (body->>'lastSeq')::bigint, (body->>'height')::int
         FROM protocol_snapshots WHERE source=$1 AND resource='accepted-state'",
        &[&src],
    )?;
    let previous = current.as_ref().and_then(|r| r.get::<_, Option<String>>(0));
    if previous.as_deref() == Some(epoch) {
        let row = current.context("Missing current checkpoint")?;
        if row.get::<_, Option<i64>>(1).is_some_and(|s| s > target)
            || row.get::<_, Option<i32>>(2).is_some_and(|h| h > height)
        {
            return Ok(());
        }
    } else {
        ensure!(
            previous == initial_epoch,
            "Another epoch was published during import"
        );
    }
    let mut evidence = status;
    evidence["source"] = json!(feed.origin);
    evidence["provenance"] = json!("pinned-upstream-replay");
    publish(&mut t, &src, "accepted-state", &evidence)?;
    if let Some(old) = previous.filter(|old| Some(old.as_str()) != evidence["epoch"].as_str()) {
        t.execute(
            "DELETE FROM protocol_state_changes WHERE source=$1 AND epoch=$2",
            &[&src, &old],
        )?;
    }
    t.commit()?;
    Ok(())
}
pub fn pool(db: &mut Client, feed: &Feed, n: &str) -> Result<()> {
    let s = feed.get("/tacitscan/status", &[])?;
    ensure!(
        s["network"] == n
            && s["sourceRevision"] == REV
            && s["verifierEnabled"] == true
            && !truth(&s["halted"])
            && !truth(&s["lastError"]),
        "Verified pool state unavailable"
    );
    let height = i32::try_from(s["height"].as_i64().context("pool height")?)?;
    let path = format!("/btc-pool/root/{height}");
    let anchor = feed.get(&path, &[])?;
    let hash = anchor["blockHash"].as_str().context("pool checkpoint")?;
    chain(
        db,
        n,
        height,
        hash,
        "Pool checkpoint is not on the locally indexed chain",
    )?;
    let src = format!("btc-pool:{n}");
    if prior(db, &src, "accepted-records")?["blockHash"] == hash {
        db.execute("UPDATE protocol_snapshots SET fetched_at=now(),error=NULL WHERE source=$1 AND resource='accepted-records'",&[&src])?;
        return Ok(());
    }
    let generation: String = db.query_one("SELECT gen_random_uuid()::text", &[])?.get(0);
    let result = (|| -> Result<()> {
        let mut counts = json!({});
        for kind in ["notes", "nullifiers", "exits", "envelopes"] {
            let mut after = -1i64;
            let mut count = 0;
            loop {
                let page = feed.get(
                    "/tacitscan/records",
                    &[
                        ("kind", kind),
                        ("at", &height.to_string()),
                        ("after", &after.to_string()),
                    ],
                )?;
                let rows = page["rows"].as_array().context("records array")?;
                ensure!(
                    page["network"] == n
                        && page["sourceRevision"] == REV
                        && page["blockHash"] == hash
                        && rows.len() <= 1000,
                    "pool page checkpoint mismatch"
                );
                let mut t = db.transaction()?;
                for r in rows {
                    let id = r["rid"].as_i64().context("rid")?;
                    let h = r["height"].as_i64().context("record height")?;
                    ensure!(id > after && h <= i64::from(height), "invalid pool record");
                    t.execute("INSERT INTO protocol_reference_records(source,generation,kind,record_key,body,block_height) VALUES($1,$2,$3,$4,$5,$6)",&[&src,&generation,&kind,&id.to_string(),r,&h])?;
                }
                t.commit()?;
                count += rows.len();
                if page["complete"] == true {
                    break;
                }
                let next = page["next"].as_i64().context("pool cursor")?;
                ensure!(next > after, "pool pagination stalled");
                after = next;
            }
            counts[kind] = json!(count);
        }
        ensure!(
            counts["notes"] == s["leafCount"],
            "pool leaf count mismatch"
        );
        let end = feed.get(&path, &[])?;
        ensure!(
            end["blockHash"] == hash && end["root"] == anchor["root"],
            "pool reorganized during import"
        );
        let evidence = json!({"generation":generation,"network":n,"height":height,"blockHash":hash,"root":anchor["root"],"counts":counts,"startHeight":s["startHeight"],"confirmations":s["confirmations"],"source":feed.origin,"sourceRevision":REV,"proofSystem":s["proofSystem"],"vkHash":s["vkHash"],"provenance":"pinned-upstream-replay"});
        let mut t = db.transaction()?;
        t.query_one("SELECT pg_advisory_xact_lock(hashtext($1),81420)", &[&n])?;
        chain(&mut t, n, height, hash, "Local chain changed during import")?;
        publish(&mut t, &src, "accepted-records", &evidence)?;
        t.execute("UPDATE protocol_envelopes e SET validation_status=CASE WHEN (r.body->>'accepted')::integer=1 THEN 'pool-accepted' ELSE 'pool-rejected' END,validation_evidence=$3::jsonb||jsonb_build_object('reason',r.body->'reason') FROM protocol_reference_records r WHERE r.source=$1 AND r.generation=$2 AND r.kind='envelopes' AND e.network=$4 AND e.txid=r.body->>'txid' AND e.input_index=(r.body->>'vin')::integer AND e.block_height=r.block_height AND e.block_hash=r.body->>'block_hash' AND e.chain_status='confirmed'",&[&src,&generation,&evidence,&n])?;
        t.execute(
            "DELETE FROM protocol_reference_records WHERE source=$1 AND generation<>$2",
            &[&src, &generation],
        )?;
        t.commit()?;
        Ok(())
    })();
    if result.is_err() {
        db.execute(
            "DELETE FROM protocol_reference_records WHERE source=$1 AND generation=$2",
            &[&src, &generation],
        )?;
    }
    result
}
fn pages(feed: &Feed, path: &str, key: &str, n: &str) -> Result<Value> {
    let mut seen = BTreeSet::new();
    let mut cursor = String::new();
    let mut all = vec![];
    for _ in 0..100 {
        let mut params = vec![("network", n), ("limit", "100")];
        if !cursor.is_empty() {
            params.push(("cursor", &cursor));
        }
        let data = feed.get(path, &params)?;
        all.extend(
            data[key]
                .as_array()
                .context("missing reference rows")?
                .iter()
                .cloned(),
        );
        if !truth(&data["cursor"]) {
            let mut body = json!({"network":n,"complete":true,"source":feed.origin,"provenance":"reference-indexer"});
            body[key] = json!(all);
            return Ok(body);
        }
        cursor = data["cursor"]
            .as_str()
            .context("invalid pagination")?
            .into();
        ensure!(seen.insert(cursor.clone()), "reference pagination stalled");
    }
    bail!("reference pagination limit exceeded")
}
fn swaps(db: &mut Client, feed: &Feed, n: &str) -> Result<()> {
    for r in db.query("SELECT txid,input_index,block_height,block_hash FROM protocol_envelopes WHERE network=$1 AND chain_status='confirmed' AND decode_status='decoded' AND opcode IN ('T_SWAP_VAR','T_SWAP_ROUTE') ORDER BY validation_evidence->>'fetchedAt' ASC NULLS FIRST LIMIT 20",&[&n])?{
        let id:&str=r.get(0);let ix:i32=r.get(1);let h:i32=r.get(2);let hash:&str=r.get(3);
        let Ok(mut v)=feed.get("/amm/swap-accepted",&[("network",n),("txid",id)])else{continue};if v["txid"]!=id||v["network"]!=n||!v["accepted"].is_boolean(){continue}
        let status=if v["scanned_height"].as_i64().unwrap_or(-1)<i64::from(h){"reference-pending"}else if v["accepted"]==false{"reference-not-accepted"}else if v["height"]==h{"reference-accepted"}else{"reference-height-mismatch"};
        v["source"]=json!(feed.origin);v["provenance"]=json!("reference-indexer");v["fetchedAt"]=json!(stamp(db)?);v["localBlockHash"]=json!(hash);
        db.execute("UPDATE protocol_envelopes SET validation_status=$1,validation_evidence=$2 WHERE network=$3 AND txid=$4 AND input_index=$5 AND block_hash=$6 AND chain_status='confirmed'",&[&status,&v,&n,&id,&ix,&hash])?;
    }
    Ok(())
}
pub fn references(db: &mut Client, n: &str) -> Result<()> {
    for (var, is_pool) in [
        ("TACIT_REFERENCE_URL", false),
        ("BTC_POOL_REFERENCE_URL", true),
    ] {
        let Ok(url) = std::env::var(var).or_else(|_| {
            std::env::var(var.replace("_URL", "_HOSTPORT")).map(|s| format!("http://{s}"))
        }) else {
            continue;
        };
        let feed = Feed::new(&url)?;
        let src = format!("{}:{n}", if is_pool { "btc-pool" } else { "tacit" });
        if enabled("ACCEPTED_STATE_ENABLED") {
            let (key, result) = if is_pool {
                ("accepted-records", pool(db, &feed, n))
            } else {
                ("accepted-state", canonical(db, &feed, n))
            };
            if let Err(e) = result {
                snapshot(db, &src, key, Err(e))?;
            }
        }
        if is_pool {
            for key in ["status", "roots"] {
                let work = (|| {
                    let status = feed.get("/btc-pool/status", &[])?;
                    ensure!(status["network"] == n, "shielded-pool network mismatch");
                    let mut v = if key == "status" {
                        status
                    } else {
                        feed.get("/btc-pool/roots", &[])?
                    };
                    v["source"] = json!(feed.origin);
                    v["provenance"] = json!("reference-indexer");
                    Ok(v)
                })();
                snapshot(db, &src, key, work)?;
            }
        } else {
            if enabled("PARITY_INDEXING_ENABLED") {
                swaps(db, &feed, n)?;
            }
            for (path, key) in [("/amm/pools", "pools"), ("/farms", "farms")] {
                snapshot(db, &src, key, pages(&feed, path, key, n))?;
            }
            for (path, key) in [
                ("/farm/program", "farm-program"),
                ("/farm/health", "farm-health"),
            ] {
                let work = feed.get(path, &[("network", n)]).map(|mut v| {
                    v["source"] = json!(feed.origin);
                    v["provenance"] = json!("reference-indexer");
                    v["coverage"] = json!("reference snapshot");
                    v
                });
                snapshot(db, &src, key, work)?;
            }
        }
    }
    for chain in [1, 8453, 4663] {
        if let Ok(url) = crate::evm::url(chain) {
            let result = crate::gauges::refresh(db, n, chain, &url);
            snapshot(db, &format!("evm:{chain}"), "state", result)?;
        }
    }
    Ok(())
}
