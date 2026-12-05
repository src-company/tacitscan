use crate::{
    abi,
    evm::{self, Rpc},
    reference::{self, REV, enabled, truth},
    source::{Source, setting},
};
use anyhow::{Context, Result, ensure};
use postgres::Client;
use serde_json::{Value, json};
use std::time::{Duration, Instant, SystemTime};

struct Report {
    checks: Vec<Value>,
    timings: Vec<Value>,
}
impl Report {
    fn check(&mut self, name: &str, ready: bool, detail: impl Into<String>) {
        self.checks
            .push(json!({"name":name,"ready":ready,"detail":detail.into()}));
    }
    fn timed<T>(&mut self, operation: &str, work: impl FnOnce() -> Result<T>) -> Result<T> {
        let start = Instant::now();
        let v = work();
        self.timings.push(json!({"operation":operation,"ms":start.elapsed().as_millis() as u64,"failed":v.is_err()}));
        v
    }
}
pub struct TargetSample {
    sampled_at: SystemTime,
    report: Report,
    targets: Value,
    ordered: Vec<(String, i32, i64, i64)>,
}
pub fn sample_targets(source: &mut Source) -> Result<TargetSample> {
    let sampled_at = SystemTime::now();
    let mut r = Report {
        checks: vec![],
        timings: vec![],
    };
    let network = source.network.clone();
    let btc = format!("bitcoin:{network}");
    let mut targets = json!({});
    let mut ordered = vec![];
    for flag in [
        "PARITY_INDEXING_ENABLED",
        "EVM_INDEXING_ENABLED",
        "REFERENCE_INDEXING_ENABLED",
        "ACCEPTED_STATE_ENABLED",
        "EVM_REQUIRE_CALL_TRACES",
    ] {
        r.check(flag, enabled(flag), "Required for complete state indexing");
    }
    let start = setting("START_HEIGHT", 860000, 0)?;
    r.check(
        "Bitcoin historical start",
        network != "mainnet" || start <= 948241,
        "Mainnet replay must include the earliest supported deployment",
    );
    let depth = setting("CONFIRMATION_DEPTH", 1, 1)?.max(3);
    match r.timed("rpc.bitcoin.tip", || source.tip(0)) {
        Ok(h) => {
            targets[&btc] = json!(h - depth);
            ordered.push((btc.clone(), 0, i64::from(start), i64::from(h - depth)));
        }
        Err(_) => r.check("Bitcoin tip", false, "Canonical tip unavailable"),
    }
    for chain in [1, 8453, 4663] {
        let src = format!("evm:{chain}");
        let load = (|| -> Result<i64> {
            let mut rpc = Rpc::new(&evm::url(chain)?)?;
            let id = r.timed(&format!("rpc.{src}.tip.eth_chainId"), || {
                rpc.call("eth_chainId", json!([]))
            })?;
            ensure!(abi::quantity(&id)? == chain as u64, "chain mismatch");
            Ok(i64::try_from(abi::quantity(
                &r.timed(&format!("rpc.{src}.tip.eth_blockNumber"), || {
                    rpc.call("eth_blockNumber", json!([]))
                })?,
            )?)? - 12)
        })();
        match load {
            Ok(h) => {
                targets[&src] = json!(h);
                let from = abi::DEPLOYMENTS["contracts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|c| c["chainId"] == chain)
                    .filter_map(|c| c["startBlock"].as_i64())
                    .min()
                    .unwrap();
                ordered.push((src, chain, from, h));
            }
            Err(_) => r.check(
                &format!("EVM {chain} tip"),
                false,
                "Configured canonical RPC unavailable",
            ),
        }
    }
    Ok(TargetSample {
        sampled_at,
        report: r,
        targets,
        ordered,
    })
}

pub fn report(
    db: &mut Client,
    source: &mut Source,
    sample: TargetSample,
    reference_ms: u64,
    publish: bool,
) -> Result<Value> {
    let start_time = Instant::now();
    let TargetSample {
        sampled_at,
        report: mut r,
        targets,
        ordered,
    } = sample;
    let network = source.network.clone();
    let btc = format!("bitcoin:{network}");
    let start = setting("START_HEIGHT", 860000, 0)?;
    for (src, chain, from, target) in ordered {
        let covered=r.timed(&format!("db.coverage.{src}"),||Ok(db.query_one("WITH windows AS (SELECT greatest(first_height,$1) AS lo,least(last_height,$2) AS hi FROM protocol_scan_windows WHERE source=$3 AND revision=$4 AND decoder_version=2 AND ($5 OR traced) AND last_height>=$1 AND first_height<=$2), boundaries AS (SELECT lo,hi,max(hi) OVER(ORDER BY lo,hi ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous FROM windows) SELECT CASE WHEN count(*)=0 OR min(lo)>$1 OR bool_or(lo>coalesce(previous,$1-1)+1) THEN NULL ELSE max(hi) END FROM boundaries",&[&from,&target,&src,&REV,&(chain==0)])?.get::<_,Option<i64>>(0)))?;
        let cursor = r.timed(&format!("db.cursor.{src}"), || {
            Ok(db.query_opt(
                "SELECT height,block_hash,error FROM protocol_cursors WHERE source=$1",
                &[&src],
            )?)
        })?;
        let mut canonical = false;
        let mut h = -1;
        let mut err = None;
        if let Some(row) = cursor {
            h = row.get(0);
            let hash: String = row.get(1);
            err = row.get::<_, Option<String>>(2);
            let value = if chain == 0 {
                r.timed("rpc.bitcoin.cursorHash", || source.hash(i32::try_from(h)?))
            } else {
                r.timed(&format!("rpc.{src}.cursor.eth_getBlockByNumber"), || {
                    Ok(Rpc::new(&evm::url(chain)?)?.block(h)?["hash"]
                        .as_str()
                        .unwrap()
                        .to_owned())
                })
            };
            canonical = value.is_ok_and(|v| v == hash);
        }
        let ok = canonical
            && h >= target
            && target >= from
            && covered.unwrap_or(-1) >= target
            && err.is_none();
        r.check(
            &format!("{src} replay"),
            ok,
            format!(
                "{from}..{target}; continuous reviewed coverage through {}; cursor {}{}",
                covered
                    .map(|h| h.to_string())
                    .unwrap_or("missing/gapped".into()),
                if canonical { "canonical" } else { "unmatched" },
                err.map(|e| format!("; {e}")).unwrap_or_default()
            ),
        );
    }
    for (src, resource, chain) in [
        (format!("tacit:{network}"), "accepted-state", 0),
        (format!("btc-pool:{network}"), "accepted-records", 0),
        ("evm:1".into(), "state", 1),
        ("evm:8453".into(), "state", 8453),
        ("evm:4663".into(), "state", 4663),
    ] {
        let row=r.timed(&format!("db.snapshot.{src}.{resource}"),||Ok(db.query_opt("SELECT body,error,fetched_at>now()-interval '15 minutes' FROM protocol_snapshots WHERE source=$1 AND resource=$2",&[&src,&resource])?))?;
        let Some(row) = row else {
            r.check(&format!("{src} {resource}"), false, "No published state");
            continue;
        };
        let body: Value = row.get(0);
        let err: Option<String> = row.get(1);
        let fresh: bool = row.get(2);
        let h = body["height"].as_i64().unwrap_or(-1);
        let target = targets[if chain == 0 { &btc } else { &src }].as_i64();
        let canonical = if chain == 0 {
            let hash = body["hash"]
                .as_str()
                .or(body["blockHash"].as_str())
                .unwrap_or("");
            let height = i32::try_from(h).unwrap_or(-1);
            r.timed(&format!("db.anchor.{src}.{resource}"), || {
                Ok(db
                    .query_opt(
                        "SELECT 1 FROM blocks WHERE network=$1 AND height=$2 AND block_hash=$3",
                        &[&network, &height, &hash],
                    )?
                    .is_some())
            })?
        } else {
            r.timed(&format!("rpc.{src}.snapshot.eth_getBlockByNumber"), || {
                Ok(Rpc::new(&evm::url(chain)?)?.block(h)?["hash"] == body["blockHash"])
            })
            .unwrap_or(false)
        };
        if chain == 0 && !body["height"].is_null() {
            let first = body["start"].as_i64().or(body["startHeight"].as_i64());
            r.check(
                &format!("{src} replay start"),
                first.is_some_and(|f| f <= i64::from(start)),
                format!(
                    "Replay starts at {}",
                    first.map(|x| x.to_string()).unwrap_or("unknown".into())
                ),
            );
        }
        r.check(
            &format!("{src} {resource}"),
            fresh
                && err.is_none()
                && canonical
                && target.is_some_and(|v| h >= v)
                && (chain != 0 || body["sourceRevision"] == REV),
            err.unwrap_or_else(|| {
                format!(
                    "Checkpoint {h}, target {}, {}, {}",
                    target.map(|v| v.to_string()).unwrap_or("unknown".into()),
                    if fresh { "recent" } else { "stale" },
                    if canonical {
                        "canonical"
                    } else {
                        "unmatched anchor"
                    }
                )
            }),
        );
        if chain != 0 {
            if let Some(contracts) = body["contracts"].as_object() {
                for (a, state) in contracts {
                    if let Some(s) = state["successor()"].as_str()
                        && abi::unhex(s).is_ok_and(|v| v.iter().any(|b| *b != 0))
                    {
                        r.check(&format!("{a} generation"),false,format!("Successor {s}: review and index the new deployment before upgrading"));
                    }
                }
            }
            for (key, detail) in [
                (
                    "supply",
                    "Opening supply plus canonical mint/burn events must match totalSupply",
                ),
                (
                    "trees",
                    "Public event leaves must reconcile to on-chain roots/counts",
                ),
            ] {
                r.check(
                    &format!("{src} {key}"),
                    body[key]
                        .as_array()
                        .is_some_and(|a| a.iter().all(|v| truth(&v["matches"]))),
                    detail,
                );
            }
        }
    }
    for resource in ["reflection", "farm-program", "farm-health"] {
        let src = if resource == "reflection" {
            "evm:1".into()
        } else {
            format!("tacit:{network}")
        };
        let row=r.timed(&format!("db.reference.{resource}"),||Ok(db.query_opt("SELECT (fetched_at>now()-interval '15 minutes' AND coalesce(body->>'stale','false')<>'true'),error FROM protocol_snapshots WHERE source=$1 AND resource=$2",&[&src,&resource])?))?;
        let fresh = row.as_ref().is_some_and(|r| r.get(0));
        let err = row.and_then(|r| r.get::<_, Option<String>>(1));
        r.check(
            resource,
            fresh && err.is_none(),
            err.unwrap_or_else(|| {
                if fresh {
                    "Recent reference state"
                } else {
                    "Reference state unavailable or stale"
                }
                .into()
            }),
        );
    }
    let row=r.timed("db.unresolvedCounts",||Ok(db.query_one("SELECT (SELECT count(*) FROM protocol_validation_jobs WHERE network=$1 AND status='pending'),(SELECT count(*) FROM protocol_validation_jobs WHERE network=$1 AND last_error IS NOT NULL),(SELECT count(*) FROM protocol_envelopes WHERE network=$1 AND chain_status='confirmed' AND (support='unverified-extension' OR opcode='UNKNOWN')),(SELECT count(*) FROM protocol_events WHERE event_name='Unknown'),(SELECT count(*) FROM protocol_settlements WHERE decode_error IS NOT NULL OR authority='unconfirmed-calldata')",&[&network])?))?;
    for (i, name) in [
        "pending",
        "unavailable",
        "unsupported",
        "evm_unknown",
        "settlements",
    ]
    .iter()
    .enumerate()
    {
        let n: i64 = row.get(i);
        r.check(name, n == 0, format!("{n} unresolved records"));
    }
    let sampled_iso: String = db
        .query_one(
            r#"SELECT to_char($1::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
            &[&sampled_at],
        )?
        .get(0);
    r.check(
        "verification targets",
        sampled_at
            .elapsed()
            .is_ok_and(|d| d < Duration::from_secs(900)),
        format!("Finalized tips sampled at {sampled_iso}"),
    );
    let mut body = json!({"ready":r.checks.iter().all(|v|v["ready"]==true),"sourceRevision":REV,"decoderVersion":2,"checkedAt":reference::stamp(db)?,"targets":targets,"checks":r.checks});
    if publish {
        body["timings"] = json!({"referenceMs":reference_ms,"evaluationMs":start_time.elapsed().as_millis() as u64,"operations":r.timings});
        reference::publish(db, "tacitscan", "readiness", &body).context("publish readiness")?;
    }
    Ok(body)
}
