use crate::{abi, settlements, store};
use anyhow::{Context, Result, bail, ensure};
use postgres::Client;
use reqwest::blocking::{Client as Http, Response};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    thread,
    time::Duration,
};

pub fn url(chain: i32) -> Result<String> {
    let alias = match chain {
        1 => "RPC_ETH",
        8453 => "RPC_BASE",
        4663 => "RPC_ROBINHOOD",
        _ => bail!("unsupported chain"),
    };
    std::env::var(format!("EVM_RPC_URL_{chain}"))
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var(alias).ok())
        .context("missing EVM RPC URL")
}
pub struct Rpc {
    urls: Vec<String>,
    client: Http,
    at: usize,
}
impl Rpc {
    pub fn new(urls: &str) -> Result<Self> {
        let urls: Vec<_> = urls
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        ensure!(!urls.is_empty(), "RPC URLs required");
        Ok(Self {
            urls,
            client: Http::builder().timeout(Duration::from_secs(20)).build()?,
            at: 0,
        })
    }
    pub fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        for offset in 0..self.urls.len() {
            let i = (self.at + offset) % self.urls.len();
            let resp = self
                .client
                .post(&self.urls[i])
                .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
                .send()
                .and_then(Response::error_for_status)
                .and_then(|r| r.json::<Value>());
            if let Ok(mut body) = resp
                && body["error"].is_null()
                && !body["result"].is_null()
            {
                self.at = i;
                return Ok(body["result"].take());
            }
        }
        bail!("{method}: no RPC answered")
    }
    pub fn block(&mut self, height: i64) -> Result<Value> {
        let b = self.call(
            "eth_getBlockByNumber",
            json!([format!("0x{height:x}"), false]),
        )?;
        ensure!(
            abi::quantity(&b["number"])? == height as u64
                && b["hash"].as_str().is_some_and(|s| s.len() == 66),
            "invalid RPC block"
        );
        Ok(b)
    }
}
fn rewind(
    db: &mut Client,
    rpc: &mut Rpc,
    chain: i32,
    source: &str,
    height: i64,
    previous: &str,
) -> Result<()> {
    for row in db.query("SELECT height,block_hash FROM protocol_blocks WHERE source=$1 AND height<$2 ORDER BY height DESC LIMIT 64",&[&source,&height])?{
        let h:i64=row.get(0);let hash:String=row.get(1);
        if rpc.block(h)?["hash"]!=hash{continue}
        let mut t=db.transaction()?;t.query_one("SELECT pg_advisory_xact_lock($1,81421)",&[&chain])?;
        ensure!(t.execute("UPDATE protocol_cursors SET height=$2,block_hash=$3,updated_at=now() WHERE source=$1 AND height=$4 AND block_hash=$5",&[&source,&h,&hash,&height,&previous])?==1,"EVM cursor changed during rewind");
        for table in ["protocol_assets","protocol_settlements","protocol_events"]{t.execute(&format!("DELETE FROM {table} WHERE chain_id=$1 AND block_height>$2"),&[&chain,&h])?;}
        t.execute("DELETE FROM protocol_scan_windows WHERE source=$1 AND last_height>$2",&[&source,&h])?;t.execute("DELETE FROM protocol_blocks WHERE source=$1 AND height>$2",&[&source,&h])?;t.commit()?;return Ok(())
    }
    bail!("EVM reorg exceeds retained checkpoints")
}
fn token(id: &str) -> bool {
    id.len() == 42 && id.starts_with("0x") && id[2..].bytes().all(|b| b.is_ascii_hexdigit())
}
enum Step {
    Advance,
    Idle,
    Complete,
}
fn step(
    db: &mut Client,
    rpc: &mut Rpc,
    chain: i32,
    source: &str,
    stop: Option<i64>,
    require: bool,
) -> Result<Step> {
    let mut contracts: BTreeMap<String, Value> = abi::DEPLOYMENTS["contracts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["chainId"] == chain)
        .map(|c| (c["address"].as_str().unwrap().to_owned(), c.clone()))
        .collect();
    let first = contracts
        .values()
        .filter_map(|c| c["startBlock"].as_i64())
        .min()
        .context("unsupported chain")?
        - 1;
    let factories: Vec<String> = contracts
        .iter()
        .filter(|(_, c)| c["name"] == "CanonicalAssetFactory")
        .map(|(a, _)| a.clone())
        .collect();
    for row in db.query("SELECT lower(decoded->>'token'),min(block_height) FROM protocol_events WHERE chain_id=$1 AND event_name='Deployed' AND address=ANY($2) GROUP BY 1",&[&chain,&factories])?{
        let Some(id)=row.get::<_,Option<String>>(0)else{continue};if token(&id){contracts.entry(id.clone()).or_insert(json!({"address":id,"name":"ERC20","family":"asset","startBlock":row.get::<_,i64>(1)}));}
    }
    ensure!(
        abi::quantity(&rpc.call("eth_chainId", json!([]))?)? == chain as u64,
        "RPC chain ID mismatch"
    );
    let Some(row) = db.query_opt(
        "SELECT height,block_hash FROM protocol_cursors WHERE source=$1",
        &[&source],
    )?
    else {
        let b = rpc.block(first)?;
        let mut t = db.transaction()?;
        t.query_one("SELECT pg_advisory_xact_lock($1,81421)", &[&chain])?;
        for table in ["protocol_blocks", "protocol_cursors"] {
            t.execute(&format!("INSERT INTO {table}(source,height,block_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING"),&[&source,&first,&b["hash"].as_str()])?;
        }
        t.commit()?;
        return Ok(Step::Advance);
    };
    let h: i64 = row.get(0);
    let prev: String = row.get(1);
    if rpc.block(h)?["hash"] != prev {
        rewind(db, rpc, chain, source, h, &prev)?;
        return Ok(Step::Advance);
    }
    let tip = i64::try_from(abi::quantity(&rpc.call("eth_blockNumber", json!([]))?)?)?;
    let safe = stop.unwrap_or(i64::MAX).min(tip - 12);
    if h >= safe {
        return Ok(if stop.is_some_and(|s| s <= h) {
            Step::Complete
        } else {
            Step::Idle
        });
    }
    let end = safe.min(h + if chain == 1 && require { 8 } else { 128 });
    let anchor = rpc.block(end)?;
    let tag = |n: i64| format!("0x{n:x}");
    let mut read = |ids: Vec<String>| -> Result<Vec<Value>> {
        let rs = rpc.call(
            "eth_getLogs",
            json!([{"fromBlock":tag(h+1),"toBlock":tag(end),"address":ids}]),
        )?;
        Ok(rs.as_array().context("invalid log response")?.clone())
    };
    let mut logs = read(contracts.keys().cloned().collect())?;
    let mut found = BTreeSet::new();
    for l in &logs {
        let addr = address(l)?;
        if !factories.contains(&addr) {
            continue;
        }
        let d = abi::decode_event("CanonicalAssetFactory", l);
        if d["eventName"] == "Deployed" {
            let id = d["args"]["token"]
                .as_str()
                .context("invalid deployed token")?
                .to_ascii_lowercase();
            ensure!(token(&id), "invalid token");
            if !contracts.contains_key(&id) {
                found.insert(id.clone());
                contracts.insert(id.clone(),json!({"address":id,"name":"ERC20","family":"asset","startBlock":abi::quantity(&l["blockNumber"])?}));
            }
        }
    }
    if !found.is_empty() {
        logs.extend(read(found.into_iter().collect())?);
    }
    let mut hashes = BTreeMap::new();
    for l in &logs {
        let n = i64::try_from(abi::quantity(&l["blockNumber"])?)?;
        ensure!(
            l["removed"] != true && n > h && n <= end && contracts.contains_key(&address(l)?),
            "noncanonical log response"
        );
        if let std::collections::btree_map::Entry::Vacant(e) = hashes.entry(n) {
            e.insert(rpc.block(n)?["hash"].clone());
        }
        ensure!(hashes[&n] == l["blockHash"], "log block hash mismatch");
        abi::quantity(&l["logIndex"])?;
    }
    let by_name = |name: &str| {
        contracts
            .iter()
            .find(|(_, c)| c["name"] == name)
            .map(|(a, _)| a.as_str())
    };
    let pool = by_name("ConfidentialPool");
    let records = if let Some(pool) = pool {
        settlements::scan(
            rpc,
            h + 1..=end,
            (
                &prev,
                anchor["hash"].as_str().context("missing window end hash")?,
            ),
            pool,
            by_name("TacitPublicAmm"),
            &logs,
            require,
        )?
    } else {
        vec![]
    };
    ensure!(
        rpc.block(end)?["hash"] == anchor["hash"] && rpc.block(h)?["hash"] == prev,
        "chain changed during log scan"
    );
    logs.sort_by_key(|l| {
        (
            abi::quantity(&l["blockNumber"]).unwrap(),
            abi::quantity(&l["logIndex"]).unwrap(),
        )
    });
    let mut t = db.transaction()?;
    t.query_one("SELECT pg_advisory_xact_lock($1,81421)", &[&chain])?;
    let cur = t.query_one(
        "SELECT height,block_hash FROM protocol_cursors WHERE source=$1 FOR UPDATE",
        &[&source],
    )?;
    ensure!(
        cur.get::<_, i64>(0) == h && cur.get::<_, String>(1) == prev,
        "EVM cursor changed during scan"
    );
    for l in logs {
        let addr = address(&l)?;
        let c = &contracts[&addr];
        let n = abi::quantity(&l["blockNumber"])?;
        if n < c["startBlock"].as_u64().unwrap() {
            continue;
        }
        let d = abi::decode_event(c["name"].as_str().unwrap(), &l);
        let a = &d["args"];
        let id = l["transactionHash"]
            .as_str()
            .context("transaction hash")?
            .to_ascii_lowercase();
        let row = json!({"chain_id":chain,"address":addr,"txid":id,"log_index":abi::quantity(&l["logIndex"])?,"block_height":n,"block_hash":l["blockHash"],"family":c["family"],"event_name":d["eventName"],"decoded":a,"raw_log":l});
        store::insert(
            &mut t,
            "protocol_events",
            &row,
            "(chain_id,txid,log_index) DO UPDATE SET block_height=EXCLUDED.block_height,block_hash=EXCLUDED.block_hash,decoded=EXCLUDED.decoded,event_name=EXCLUDED.event_name,raw_log=EXCLUDED.raw_log",
        )?;
        if d["eventName"] == "AssetRegistered" {
            let row = json!({"chain_id":chain,"deployment":addr,"asset_id":a["assetId"],"origin":"evm-registration","token_address":a["underlying"],"symbol":a["symbol"],"name":a["name"],"decimals":a["decimals"],"unit_scale":a["unitScale"],"block_height":n,"metadata":a});
            store::insert(
                &mut t,
                "protocol_assets",
                &row,
                "(chain_id,deployment,asset_id) DO UPDATE SET token_address=EXCLUDED.token_address,symbol=EXCLUDED.symbol,name=EXCLUDED.name,decimals=EXCLUDED.decimals,unit_scale=EXCLUDED.unit_scale,block_height=EXCLUDED.block_height,metadata=EXCLUDED.metadata",
            )?;
        }
    }
    for record in records {
        let id = record["id"].as_str().unwrap();
        t.execute(
            "DELETE FROM protocol_settlements WHERE chain_id=$1 AND txid=$2",
            &[&chain, &id],
        )?;
        for call in record["calls"].as_array().unwrap() {
            let row = json!({"chain_id":chain,"deployment":pool,"txid":id,"call_index":call["callIndex"],"block_height":record["height"],"block_hash":record["hash"],"authority":call["authority"],"public_values":call["publicValues"],"memos":call["memos"],"calldata":call["calldata"],"decode_error":call["error"]});
            store::insert(&mut t, "protocol_settlements", &row, "DO NOTHING")?;
        }
    }
    let hash = anchor["hash"].as_str().unwrap();
    let traced = pool.is_none() || require;
    t.execute("INSERT INTO protocol_scan_windows(source,first_height,last_height,block_hash,revision,decoder_version,traced) VALUES($1,$2,$3,$4,'7a917a8ec4dad72210351d80bcbf269073ac790d',2,$5) ON CONFLICT(source,first_height,last_height) DO UPDATE SET block_hash=EXCLUDED.block_hash,revision=EXCLUDED.revision,decoder_version=EXCLUDED.decoder_version,traced=EXCLUDED.traced,completed_at=now()",&[&source,&(h+1),&end,&hash,&traced])?;
    t.execute("INSERT INTO protocol_blocks(source,height,block_hash) VALUES($1,$2,$3) ON CONFLICT(source,height) DO UPDATE SET block_hash=EXCLUDED.block_hash",&[&source,&end,&hash])?;
    t.execute("UPDATE protocol_cursors SET height=$2,block_hash=$3,updated_at=now(),error=NULL WHERE source=$1",&[&source,&end,&hash])?;
    t.commit()?;
    Ok(Step::Advance)
}
fn address(v: &Value) -> Result<String> {
    Ok(v["address"]
        .as_str()
        .context("event address")?
        .to_ascii_lowercase())
}
pub fn run(chain: i32, stop: Option<i64>) -> Result<()> {
    let mut db = store::connect()?;
    let mut rpc = Rpc::new(&url(chain)?)?;
    let source = format!("evm:{chain}");
    let require = std::env::var("EVM_REQUIRE_CALL_TRACES").as_deref() == Ok("true");
    loop {
        match step(&mut db, &mut rpc, chain, &source, stop, require) {
            Ok(Step::Advance) => continue,
            Ok(Step::Complete) => return Ok(()),
            Ok(Step::Idle) => thread::sleep(Duration::from_secs(15)),
            Err(e) => {
                let s = format!("{e:#}");
                eprintln!("[{source}] {s}");
                let _ = db.execute(
                    "UPDATE protocol_cursors SET error=$2 WHERE source=$1",
                    &[&source, &s],
                );
                if stop.is_some() {
                    return Err(e);
                }
                thread::sleep(Duration::from_secs(30));
                if db.is_closed() {
                    db = store::connect()?;
                }
            }
        }
    }
}
