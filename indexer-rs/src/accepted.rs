use crate::{
    abi::{hash, hex0},
    reference::{Feed, REV, stamp, truth},
};
use anyhow::{Context, Result, ensure};
use k256::{PublicKey, elliptic_curve::sec1::ToEncodedPoint};
use postgres::Client;
use serde_json::{Value, json};

fn field(v: &Value, size: usize) -> Result<Vec<u8>> {
    let s = v.as_str().context("missing field")?;
    let b = hex::decode(s.strip_prefix("0x").unwrap_or(s))?;
    ensure!(b.len() == size, "invalid field length");
    Ok(b)
}
fn digest(fields: &[&[u8]]) -> [u8; 32] {
    hash(&fields.concat())
}
fn note(asset: &[u8], x: &[u8], y: &[u8], key: &[u8], binding: Option<&[u8]>) -> [u8; 32] {
    if let Some(b) = binding {
        digest(&[asset, x, y, key, b, b"tacit-btc-note-bound"])
    } else {
        digest(&[asset, x, y, key, b"tacit-btc-note-v1"])
    }
}
fn bridge(db: &mut Client, n: &str) -> Result<()> {
    let rows=db.query("SELECT e.txid,e.input_index,e.block_hash,e.decoded,e.asset_id,j.txid,j.vout,j.evidence,o.commitment FROM protocol_envelopes e JOIN protocol_validation_jobs j ON j.network=e.network AND j.txid=e.carrier->'vin'->1->>'txid' AND j.vout=(e.carrier->'vin'->1->>'vout')::integer JOIN protocol_outputs o ON o.network=j.network AND o.txid=j.txid AND o.vout=j.vout WHERE e.network=$1 AND e.chain_status='confirmed' AND e.opcode='T_POOL_BRIDGE_BURN' AND j.status='accepted' AND j.evidence->'note'->>'authKey' IS NOT NULL AND e.decoded->'bridgeBurnIds' IS NULL LIMIT 100",&[&n])?;
    for r in rows {
        let d: Value = r.get(3);
        let evidence: Value = r.get(7);
        let out = &evidence["note"];
        if out["asset"] != r.get::<_, String>(4) {
            continue;
        }
        let asset = field(&out["asset"], 32)?;
        let auth = field(&out["authKey"], 32)?;
        let target = field(&d["targetChainBinding"], 32)?;
        let nul = field(&d["nullifier"], 32)?;
        let pk =
            PublicKey::from_sec1_bytes(&hex::decode(r.get::<_, &str>(8))?)?.to_encoded_point(false);
        let x = pk.x().context("point x")?;
        let y = pk.y().context("point y")?;
        let mut id = hex::decode(r.get::<_, &str>(5))?;
        id.reverse();
        let ix = u32::try_from(r.get::<_, i32>(6))?;
        let src = note(
            &asset,
            x,
            y,
            &auth,
            truth(&out["bound"]).then_some(target.as_slice()),
        );
        let deposit = digest(&[&asset, x, y, &digest(&[&id, &ix.to_le_bytes()])]);
        let mut ids = vec![];
        for (kind, leaf) in [(1, src), (2, deposit)] {
            if digest(&[&leaf, b"spent"]).as_slice() == nul {
                ids.push(hex0(&digest(&[
                    b"tacit-bridge-burn-source-v1",
                    &[kind],
                    &id,
                    &ix.to_be_bytes(),
                    &leaf,
                    &target,
                ])));
            }
        }
        if !ids.is_empty() {
            let v = json!({"bridgeBurnIds":ids,"burnIdentitySource":"validated-source-outpoint","sourceValidationAt":evidence["checkedAt"]});
            db.execute("UPDATE protocol_envelopes SET decoded=decoded||$1::jsonb WHERE network=$2 AND txid=$3 AND input_index=$4 AND block_hash=$5",&[&v,&n,&r.get::<_,&str>(0),&r.get::<_,i32>(1),&r.get::<_,&str>(2)])?;
        }
    }
    Ok(())
}
pub fn batch(
    db: &mut Client,
    n: &str,
    state: &Feed,
    pool: &Feed,
    validated_epoch: &mut Option<String>,
) -> Result<usize> {
    let status = state.get("/tacitscan/status", &[])?;
    ensure!(
        status["network"] == n && status["sourceRevision"] == REV,
        "canonical state identity mismatch"
    );
    let epoch = status["epoch"].as_str().context("canonical state epoch")?;
    let h = i32::try_from(status["height"].as_i64().context("state height")?)?;
    if validated_epoch.as_deref() != Some(epoch) {
        let mut t = db.transaction()?;
        t.execute("UPDATE protocol_outputs SET validation_status='unchecked' WHERE network=$1 AND EXISTS(SELECT 1 FROM protocol_validation_jobs j WHERE j.network=protocol_outputs.network AND j.txid=protocol_outputs.txid AND j.vout=protocol_outputs.vout AND j.evidence->>'epoch'<>$2)",&[&n,&epoch])?;
        t.execute("UPDATE protocol_validation_jobs SET status='pending',evidence=NULL,next_attempt_at=now() WHERE network=$1 AND evidence->>'epoch'<>$2",&[&n,&epoch])?;
        t.commit()?;
        *validated_epoch = Some(epoch.to_owned());
    }
    let rows=db.query("SELECT txid,vout,block_height,block_hash FROM protocol_validation_jobs WHERE network=$1 AND (status='pending' OR checked_at<now()-interval '1 day') AND next_attempt_at<=now() AND block_height<=$2 ORDER BY next_attempt_at,block_height,txid,vout LIMIT 50",&[&n,&h])?;
    for r in &rows {
        let id: &str = r.get(0);
        let ix: i32 = r.get(1);
        let height: i32 = r.get(2);
        let bh: &str = r.get(3);
        let result = (|| -> Result<()> {
            let mut v = pool.get(&format!("/tacitscan/output/{id}/{ix}"), &[])?;
            ensure!(
                v["network"] == n
                    && v["sourceRevision"] == REV
                    && v["txid"] == id
                    && v["vout"] == ix
                    && v["blockHash"] == bh
                    && v["epoch"] == epoch,
                "verdict identity/checkpoint mismatch"
            );
            let accept = match v["decision"].as_str() {
                Some("accepted") => true,
                Some("rejected") => false,
                _ => anyhow::bail!("Acceptance undecided"),
            };
            let mut nf = None;
            let mut commitment = None;
            if accept {
                let out = &v["note"];
                let a = field(&out["asset"], 32)?;
                let x = field(&out["cx"], 32)?;
                let y = field(&out["cy"], 32)?;
                let point = [&[4][..], &x, &y].concat();
                commitment = Some(hex::encode(
                    PublicKey::from_sec1_bytes(&point)?.to_encoded_point(true),
                ));
                if truth(&out["authKey"]) {
                    let auth = field(&out["authKey"], 32)?;
                    let mut binding = None;
                    if truth(&out["bound"]) {
                        let b=db.query_one("SELECT decoded->>'targetChainBinding' FROM protocol_envelopes WHERE network=$1 AND txid=$2 AND input_index=0 AND block_hash=$3",&[&n,&id,&bh])?;
                        binding = Some(field(&json!(b.get::<_, Option<String>>(0)), 32)?);
                    }
                    nf = Some(hex0(&digest(&[
                        &note(&a, &x, &y, &auth, binding.as_deref()),
                        b"spent",
                    ])));
                }
            }
            v["publicNoteNullifier"] = json!(nf);
            v["source"] = json!(pool.origin);
            v["provenance"] = json!("pinned-upstream-validator");
            v["stateHeight"] = json!(h);
            v["checkedAt"] = json!(stamp(db)?);
            let mut t = db.transaction()?;
            if t.execute("UPDATE protocol_validation_jobs SET status=$1,evidence=$2,checked_at=now(),next_attempt_at=now()+interval '1 day',last_error=NULL WHERE network=$3 AND txid=$4 AND vout=$5 AND block_hash=$6",&[&v["decision"].as_str(),&v,&n,&id,&ix,&bh])?>0{
                if let Some(c)=commitment{t.execute("INSERT INTO protocol_outputs(network,txid,vout,asset_id,commitment,block_height,block_hash,validation_status) VALUES($1,$2,$3,$4,$5,$6,$7,'accepted') ON CONFLICT(network,txid,vout) DO UPDATE SET asset_id=EXCLUDED.asset_id,commitment=EXCLUDED.commitment,block_height=EXCLUDED.block_height,block_hash=EXCLUDED.block_hash,validation_status='accepted'",&[&n,&id,&ix,&v["note"]["asset"].as_str(),&c,&height,&bh])?;}
                else{t.execute("UPDATE protocol_outputs SET validation_status='rejected' WHERE network=$1 AND txid=$2 AND vout=$3 AND block_hash=$4",&[&n,&id,&ix,&bh])?;}
            }
            t.commit()?;
            Ok(())
        })();
        if let Err(e) = result {
            db.execute("UPDATE protocol_validation_jobs SET next_attempt_at=now()+interval '60 seconds',last_error=$1 WHERE network=$2 AND txid=$3 AND vout=$4 AND block_hash=$5",&[&e.to_string().chars().take(300).collect::<String>(),&n,&id,&ix,&bh])?;
        }
    }
    bridge(db, n)?;
    Ok(rows.len())
}
