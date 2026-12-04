use crate::{
    source::{Source, setting},
    store, validate,
};
use anyhow::{Context, Result, bail, ensure};
use postgres::Client;
use reqwest::{Url, blocking::Client as Http};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io::Read,
    thread,
    time::{Duration, Instant},
};

fn ipfs(uri: &str) -> Option<String> {
    let s = uri.trim();
    let path = if let Some(s) = s.strip_prefix("ipfs://") {
        s.strip_prefix("ipfs/").unwrap_or(s).to_owned()
    } else if s.to_ascii_lowercase().starts_with("http://")
        || s.to_ascii_lowercase().starts_with("https://")
    {
        let url = Url::parse(s).ok()?;
        if !matches!(
            url.host_str()?,
            "content.wrappr.wtf"
                | "ipfs.filebase.io"
                | "ipfs.io"
                | "w3s.link"
                | "dweb.link"
                | "gateway.pinata.cloud"
        ) {
            return None;
        }
        url.path().strip_prefix("/ipfs/")?.to_owned()
    } else {
        s.into()
    };
    let mut parts = path.split('/');
    let cid = parts.next()?;
    let valid = cid.strip_prefix("Qm").is_some_and(|s| {
        s.len() == 44
            && s.bytes()
                .all(|b| b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".contains(&b))
    }) || cid.strip_prefix('b').is_some_and(|s| {
        (20..=100).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
    });
    if !valid {
        return None;
    }
    for s in parts {
        let b = s.as_bytes();
        if b.iter().enumerate().any(|(i, c)| {
            *c == b'%'
                && !b
                    .get(i + 1..i + 3)
                    .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit))
        }) {
            return None;
        }
        let decoded = percent_encoding::percent_decode_str(s).decode_utf8().ok()?;
        if matches!(&*decoded, "" | "." | "..")
            || decoded
                .bytes()
                .any(|b| b < 32 || matches!(b, b'/' | b'\\' | b'?' | b'#'))
        {
            return None;
        }
    }
    Some(path)
}
fn media(client: &Http, uri: &str) -> Result<String> {
    let p = ipfs(uri).context("Server metadata lookup requires an IPFS URI")?;
    for base in [
        "https://ipfs.filebase.io/ipfs/",
        "https://ipfs.io/ipfs/",
        "https://dweb.link/ipfs/",
    ] {
        let url = format!("{base}{p}");
        let Ok(r) = client.get(&url).send().and_then(|r| r.error_for_status()) else {
            continue;
        };
        if r.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().starts_with("image/"))
        {
            return Ok(url);
        }
        let mut body = vec![];
        if r.take(65537).read_to_end(&mut body).is_err() || body.len() > 65536 {
            continue;
        }
        if let Ok(v) = serde_json::from_slice::<Value>(&body)
            && v.is_object()
        {
            return v["image"]
                .as_str()
                .and_then(ipfs)
                .map(|i| format!("{base}{i}"))
                .context("Metadata has no supported IPFS image");
        }
    }
    bail!("IPFS metadata unavailable; retry later")
}
fn resolve(db: &mut Client, http: &Http) -> Result<usize> {
    let rows=db.query("SELECT asset_id,image_uri FROM assets WHERE image_uri IS NOT NULL AND (image_resolved_at IS NULL OR (image_resolve_error IS NOT NULL AND image_resolved_at<now()-interval '1 hour') OR (resolved_image_url LIKE 'https://content.wrappr.wtf/ipfs/%' AND image_resolve_error IS NULL)) LIMIT 20",&[])?;
    for row in &rows {
        let id: &str = row.get(0);
        let uri: &str = row.get(1);
        match media(http, uri) {
            Ok(image) => {
                db.execute("UPDATE assets SET resolved_image_url=$3,image_resolved_at=now(),image_resolve_error=NULL WHERE asset_id=$1 AND image_uri=$2",&[&id,&uri,&image])?;
            }
            Err(e) => {
                db.execute("UPDATE assets SET image_resolved_at=now(),image_resolve_error=$3 WHERE asset_id=$1 AND image_uri=$2",&[&id,&uri,&e.to_string()])?;
            }
        }
    }
    Ok(rows.len())
}
fn mempool(
    db: &mut Client,
    src: &mut Source,
    seen: &mut HashSet<String>,
    quota: usize,
) -> Result<usize> {
    let ids = src.mempool()?;
    let live: HashSet<&String> = ids.iter().collect();
    if seen.len() > ids.len() * 3 / 2 {
        seen.retain(|id| live.contains(id));
    }
    let network = src.network.clone();
    let parity = std::env::var("PARITY_INDEXING_ENABLED").as_deref() == Ok("true");
    let fresh: Vec<_> = ids.into_iter().filter(|id| !seen.contains(id)).collect();
    // Each fetched transaction is marked seen only after its observations commit.
    for chunk in fresh.chunks(quota) {
        let results = thread::scope(|scope| {
            let mut children = vec![];
            for id in chunk {
                let mut src = src.clone();
                children.push(scope.spawn(move || src.mempool_tx(id)));
            }
            children
                .into_iter()
                .map(|j| {
                    j.join()
                        .map_err(|_| anyhow::anyhow!("mempool lookup failed"))?
                })
                .collect::<Vec<_>>()
        });
        for (id, result) in chunk.iter().zip(results) {
            let tx = match result {
                Ok(v) => v,
                Err(e) if e.to_string().contains("429") || e.to_string().contains("cooling") => {
                    return Ok(seen.len());
                }
                Err(_) => continue,
            };
            let rows = crate::inspect(&tx)?;
            if !rows.is_empty() {
                let mut t = db.transaction()?;
                if parity {
                    store::observations(
                        &mut t,
                        &store::Block {
                            network: &network,
                            height: 0,
                            hash: "",
                            time: String::new(),
                        },
                        &tx,
                        0,
                        &rows,
                        true,
                    )?;
                }
                if let Some(r) = rows.first().filter(|r| r["input"] == 0) {
                    let d = &r["result"];
                    let f = &d["fields"];
                    let op = d["opcode"].as_str().unwrap_or("UNKNOWN");
                    let n = f
                        .get("n")
                        .or_else(|| f.get("outputCount"))
                        .cloned()
                        .or_else(|| {
                            matches!(op, "T_PREAUTH_BID" | "T_PREAUTH_BID_VAR")
                                .then(|| json!(d["commitments"].as_array().map_or(0, Vec::len)))
                        })
                        .or_else(|| {
                            matches!(op, "CETCH" | "T_MINT" | "T_PMINT" | "T_WITHDRAW")
                                .then(|| json!(1))
                        });
                    let row = json!({"txid":id,"network":network,"opcode":op,"asset_id":d["asset"],"input_count":tx["vin"].as_array().context("inputs")?.len(),"output_count":tx["vout"].as_array().context("outputs")?.len(),"fee_sats":tx["fee"],"raw_witness":store::bytea(&r["rawScript"]),"raw_payload":store::bytea(&r["rawPayload"]),"status":if d["error"].is_null(){"ok"}else{"malformed"},"decode_error":d["error"],"chain_status":"mempool","etch_txid":f["etchTxid"],"public_amount":if op=="T_PMINT"{&f["amount"]}else if op=="T_BURN"{&f["burnedAmount"]}else{&Value::Null},"burned_amount":f["burnedAmount"],"n":n,"asset_input_count":if op=="T_AXFER"{&f["assetInputCount"]}else{&Value::Null},"denomination":if matches!(op,"T_DEPOSIT"|"T_WITHDRAW"){if f["isPoolInit"]==true{&f["poolDenom"]}else{&f["denomination"]}}else{&Value::Null},"is_pool_init":f["isPoolInit"]==true});
                    store::insert(&mut t, "envelopes", &row, "DO NOTHING")?;
                }
                t.commit()?;
            }
            seen.insert(id.clone());
        }
    }
    Ok(fresh.len())
}
pub fn run(name: &str, once: bool) -> Result<()> {
    let mut db = store::connect()?;
    let mut src = Source::new()?;
    if name == "mempool" {
        src = src.for_mempool();
    }
    let http = Http::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut seen = HashSet::new();
    let mut sweep = Instant::now();
    let quota = usize::try_from(setting("MEMPOOL_TX_CONCURRENCY", 8, 1)?)?;
    ensure!(quota <= 256, "unreasonable mempool concurrency");
    loop {
        let result = match name {
            "addresses" => store::enrich(&mut db, &src.network, |id| src.tx(id)).map(usize::from),
            "validator" | "mint-validator" => {
                validate::batch(&mut db, &src, name == "mint-validator")
            }
            "resolver" => resolve(&mut db, &http),
            "mempool" => {
                if sweep.elapsed() >= Duration::from_secs(3600) {
                    for table in ["envelopes", "protocol_envelopes"] {
                        if table == "protocol_envelopes"
                            && !crate::reference::enabled("PARITY_INDEXING_ENABLED")
                        {
                            continue;
                        }
                        db.execute(&format!("DELETE FROM {table} WHERE network=$1 AND chain_status='mempool' AND first_seen_at<now()-interval '14 days'"),&[&src.network])?;
                    }
                    sweep = Instant::now();
                }
                mempool(&mut db, &mut src, &mut seen, quota)
            }
            _ => bail!("unknown job {name}"),
        };
        if once {
            return result.map(|_| ());
        }
        let n = result.unwrap_or_else(|e| {
            eprintln!("[{name}] {e:#}");
            0
        });
        let delay = match name {
            "mempool" => setting("MEMPOOL_POLL_SEC", 5, 1)?,
            "addresses" if n > 0 => 0,
            "addresses" => 5,
            "mint-validator" if n == 0 => 60,
            "validator" if n == 0 => 30,
            "resolver" if n == 0 => 30,
            _ => 1,
        };
        thread::sleep(Duration::from_secs(delay as u64));
        if db.is_closed() {
            db = store::connect()?;
        }
    }
}
