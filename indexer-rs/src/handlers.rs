use crate::store::{Block, bytea, insert};
use anyhow::{Context, Result};
use postgres::Transaction;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn asset_id(txid: &str) -> Result<String> {
    let mut tx = hex::decode(txid)?;
    tx.reverse();
    tx.extend([0; 4]);
    Ok(hex::encode(Sha256::digest(tx)))
}
pub fn save(t: &mut Transaction, b: &Block, tx: &Value, pos: usize, r: &Value) -> Result<()> {
    let d = &r["result"];
    let f = &d["fields"];
    let op = d["opcode"].as_str().unwrap_or("UNKNOWN");
    let id = tx["txid"].as_str().context("txid")?;
    let script = r["rawScript"].as_str().unwrap();
    let modern = d["modern"] == true;
    let mut row = json!({"txid":id,"network":b.network,"opcode":op,"block_height":b.height,"block_hash":b.hash,"block_time":b.time,"tx_index":pos,"input_count":tx["vin"].as_array().unwrap().len(),"output_count":tx["vout"].as_array().unwrap().len(),"fee_sats":tx["fee"],"raw_witness":bytea(&r["rawScript"]),"raw_payload":bytea(&r["rawPayload"]),"status":if d["error"].is_null(){"ok"}else{"malformed"},"decode_error":d["error"],"spending_pubkey":script.get(2..66),"commit_txid":tx["vin"][0]["txid"],"asset_id":d["asset"],"chain_status":"confirmed"});
    let extended = !modern
        && f.as_object().is_some_and(|f| {
            f.iter().any(|(key, v)| {
                matches!(
                    key.as_str(),
                    "amount"
                        | "capAmount"
                        | "mintLimit"
                        | "burnedAmount"
                        | "denomination"
                        | "poolDenom"
                        | "perClaim"
                        | "denomWei"
                        | "reserves"
                        | "supply"
                        | "denomSats"
                        | "paymentAmount"
                        | "denomOld"
                        | "denomNew"
                        | "slotDenomSats"
                        | "mintAmount"
                        | "bondAmountTac"
                        | "timestamp"
                        | "ammSwapMinBtcOut"
                ) && v
                    .as_str()
                    .and_then(|s| s.parse::<num_bigint::BigUint>().ok())
                    .is_some_and(|n| n > (i64::MAX as u64).into())
            })
        });
    let mut commitments = vec![];
    if extended {
        row["status"] = json!("extended");
        row["decode_error"] = json!(
            "Exact amount exceeds legacy signed storage; see protocol details or raw payload."
        );
        row["n"] = f["n"].clone();
    } else if modern {
        row["n"] = if matches!(op, "T_PREAUTH_BID" | "T_PREAUTH_BID_VAR") {
            json!(d["commitments"].as_array().unwrap().len())
        } else {
            f["outputCount"].clone()
        };
    } else {
        project(op, f, &mut row);
        if matches!(op, "CETCH" | "T_PETCH") {
            let asset = asset_id(id)?;
            row["asset_id"] = json!(asset);
            let mut assetrow = json!({"asset_id":asset,"network":b.network,"kind":op.to_ascii_lowercase(),"ticker":f["ticker"],"decimals":f["decimals"],"image_uri":f["imageUri"].as_str().filter(|s|!s.is_empty()),"etch_txid":id,"etch_height":b.height,"etch_block_time":b.time});
            if op == "CETCH" {
                assetrow["mint_authority"] = json!(
                    f["mintAuthority"]
                        .as_str()
                        .filter(|s| s.bytes().any(|c| c != b'0'))
                );
            } else {
                for (col, key) in [
                    ("cap_amount", "capAmount"),
                    ("mint_limit", "mintLimit"),
                    ("mint_start_height", "mintStartHeight"),
                    ("mint_end_height", "mintEndHeight"),
                ] {
                    assetrow[col] = f[key].clone();
                }
                let start = f["mintStartHeight"].as_i64().unwrap();
                let end = f["mintEndHeight"].as_i64().unwrap();
                let min = i64::from(b.height) + 1;
                let effective = if start == 0 { min } else { start };
                if start != 0 && start < min {
                    row["decode_error"] =
                        json!(format!("mint_start_height {start} < etch_height+1 ({min})"));
                } else if end != 0 && end <= effective {
                    row["decode_error"] = json!(format!(
                        "mint_end_height {end} <= effective_start {effective}"
                    ));
                }
            }
            if row["decode_error"].is_null() {
                insert(t, "assets", &assetrow, "DO NOTHING")?;
            } else {
                row["status"] = json!("malformed");
            }
        }
        if matches!(op, "T_MINT" | "T_PMINT")
            && asset_id(f["etchTxid"].as_str().unwrap())? != f["assetId"]
        {
            row["status"] = json!("malformed");
            row["decode_error"] = json!("asset_id != sha256(etch_txid || 0)");
        }
        if matches!(op, "CETCH" | "T_MINT" | "T_PMINT" | "T_WITHDRAW") {
            let mut c = json!({"vout":0,"commitment_c":bytea(if op=="T_WITHDRAW"{&f["recipientCommitment"]}else{&f["commitmentC"]}),"encrypted_amount":bytea(&f["amountCt"])});
            if matches!(op, "T_PMINT" | "T_WITHDRAW") {
                c["is_public_opening"] = json!(true);
                c["public_amount"] = if op == "T_PMINT" {
                    f["amount"].clone()
                } else {
                    f["denomination"].clone()
                };
                c["public_blinding"] = bytea(&f["blinding"]);
            }
            commitments.push(c);
        } else {
            for o in d["commitments"].as_array().into_iter().flatten() {
                commitments.push(json!({"vout":o["vout"],"commitment_c":bytea(&o["commitmentC"]),"encrypted_amount":bytea(&o["encryptedAmount"])}));
            }
        }
    }
    insert(
        t,
        "envelopes",
        &row,
        "(txid) DO UPDATE SET block_height=EXCLUDED.block_height, block_hash=EXCLUDED.block_hash, block_time=EXCLUDED.block_time,tx_index=EXCLUDED.tx_index,chain_status='confirmed',opcode=EXCLUDED.opcode,asset_id=EXCLUDED.asset_id,status=EXCLUDED.status,decode_error=EXCLUDED.decode_error,kernel_sig=EXCLUDED.kernel_sig,issuer_sig=EXCLUDED.issuer_sig,rangeproof=EXCLUDED.rangeproof,n=EXCLUDED.n,public_amount=EXCLUDED.public_amount,burned_amount=EXCLUDED.burned_amount,etch_txid=EXCLUDED.etch_txid,raw_payload=EXCLUDED.raw_payload,raw_witness=EXCLUDED.raw_witness,spending_pubkey=EXCLUDED.spending_pubkey,commit_txid=EXCLUDED.commit_txid,denomination=EXCLUDED.denomination,denom_wei=EXCLUDED.denom_wei,eth_recipient=EXCLUDED.eth_recipient,merkle_root=EXCLUDED.merkle_root,nullifier_hash=EXCLUDED.nullifier_hash,proof_bytes=EXCLUDED.proof_bytes,is_pool_init=EXCLUDED.is_pool_init,asset_input_count=EXCLUDED.asset_input_count",
    )?;
    for mut c in commitments {
        c["network"] = json!(b.network);
        c["txid"] = json!(id);
        c["block_height"] = json!(b.height);
        c["asset_id"] = row["asset_id"].clone();
        insert(t, "commitments", &c, "DO NOTHING")?;
    }
    Ok(())
}

fn project(op: &str, f: &Value, row: &mut Value) {
    let mappings: &[(&str, &str)] = match op {
        "CETCH" => &[("rangeproof", "rangeproof")],
        "T_MINT" => &[
            ("etch_txid", "etchTxid"),
            ("rangeproof", "rangeproof"),
            ("issuer_sig", "issuerSig"),
        ],
        "T_PMINT" => &[("etch_txid", "etchTxid"), ("public_amount", "amount")],
        "CXFER" | "T_CXFER_BPP" | "T_AXFER_VAR" => &[
            ("kernel_sig", "kernelSig"),
            ("rangeproof", "rangeproof"),
            ("n", "n"),
        ],
        "T_AXFER" => &[
            ("kernel_sig", "kernelSig"),
            ("rangeproof", "rangeproof"),
            ("n", "n"),
            ("asset_input_count", "assetInputCount"),
        ],
        "T_BURN" => &[
            ("kernel_sig", "kernelSig"),
            ("rangeproof", "rangeproof"),
            ("n", "n"),
            ("burned_amount", "burnedAmount"),
            ("public_amount", "burnedAmount"),
        ],
        "T_DEPOSIT" if f["isPoolInit"] == true => &[
            ("denomination", "poolDenom"),
            ("issuer_sig", "initSig"),
            ("is_pool_init", "isPoolInit"),
        ],
        "T_DEPOSIT" => &[
            ("denomination", "denomination"),
            ("kernel_sig", "kernelSig"),
        ],
        "T_WITHDRAW" => &[
            ("denomination", "denomination"),
            ("public_amount", "denomination"),
            ("merkle_root", "merkleRoot"),
            ("nullifier_hash", "nullifierHash"),
            ("proof_bytes", "proof"),
        ],
        "T_DROP" if f["isReclaim"] == true => &[
            ("public_amount", "capAmount"),
            ("burned_amount", "perClaim"),
            ("etch_txid", "reclaimDropId"),
        ],
        "T_DROP" => &[
            ("public_amount", "capAmount"),
            ("burned_amount", "perClaim"),
            ("merkle_root", "merkleRoot"),
            ("asset_input_count", "assetInputCount"),
            ("kernel_sig", "kernelSig"),
        ],
        "T_DCLAIM" => &[("etch_txid", "dropRevealTxid"), ("public_amount", "amount")],
        "T_WRAPPER_ATTEST" => &[("issuer_sig", "attestationSig")],
        "T_SLOT_MINT" => &[
            ("denomination", "denomSats"),
            ("public_amount", "paymentAmount"),
        ],
        "T_SLOT_BURN" => &[
            ("denomination", "denomSats"),
            ("merkle_root", "merkleRoot"),
            ("nullifier_hash", "nullifierHash"),
            ("proof_bytes", "proof"),
        ],
        "T_SLOT_ROTATE" => &[
            ("denomination", "denomSats"),
            ("merkle_root", "oldMerkleRoot"),
            ("nullifier_hash", "oldNullifierHash"),
            ("proof_bytes", "oldProof"),
            ("public_amount", "paymentAmount"),
        ],
        "T_SLOT_SPLIT" => &[
            ("asset_id", "assetIdOld"),
            ("denomination", "denomOld"),
            ("merkle_root", "oldMerkleRoot"),
            ("nullifier_hash", "oldNullifierHash"),
            ("proof_bytes", "oldProof"),
        ],
        "T_SLOT_MERGE" => &[("asset_id", "assetIdNew"), ("denomination", "denomNew")],
        "T_CBTC_TAC_DEPOSIT" => &[
            ("merkle_root", "targetLeafHash"),
            ("denomination", "slotDenomSats"),
            ("public_amount", "mintAmount"),
            ("proof_bytes", "proof"),
        ],
        "T_CBTC_TAC_FORCE_CLOSE" => &[("merkle_root", "targetLeafHash")],
        "T_CTAC_LIEN_SPLIT" => &[("merkle_root", "positionLeafHash")],
        "T_BRIDGE_DEPOSIT" => &[
            ("denom_wei", "denomWei"),
            ("merkle_root", "ethRoot"),
            ("nullifier_hash", "nullifierHash"),
            ("proof_bytes", "proof"),
        ],
        "T_BRIDGE_BURN" => &[
            ("denom_wei", "denomWei"),
            ("merkle_root", "merkleRoot"),
            ("nullifier_hash", "nullifierHash"),
            ("proof_bytes", "proof"),
            ("eth_recipient", "ethRecipient"),
        ],
        "T_BRIDGE_ROTATE" => &[
            ("denom_wei", "denomWei"),
            ("merkle_root", "merkleRoot"),
            ("nullifier_hash", "nullifierHash"),
            ("proof_bytes", "oldProof"),
        ],
        _ => &[],
    };
    for &(col, field) in mappings {
        row[col] = if matches!(
            col,
            "kernel_sig" | "issuer_sig" | "rangeproof" | "proof_bytes"
        ) {
            bytea(&f[field])
        } else {
            f[field].clone()
        };
    }
    if matches!(
        op,
        "CETCH"
            | "T_MINT"
            | "T_PMINT"
            | "T_WITHDRAW"
            | "T_DCLAIM"
            | "T_SLOT_MINT"
            | "T_SLOT_ROTATE"
            | "T_SLOT_MERGE"
            | "T_CBTC_TAC_DEPOSIT"
            | "T_BRIDGE_DEPOSIT"
            | "T_BRIDGE_ROTATE"
    ) {
        row["n"] = json!(1);
    }
    if matches!(op, "T_SLOT_SPLIT" | "T_CTAC_LIEN_SPLIT") {
        row["n"] = json!(f["outputs"].as_array().unwrap().len());
    }
    if op == "T_SLOT_MERGE" {
        row["asset_input_count"] = json!(f["inputs"].as_array().unwrap().len());
    }
}

pub fn redecode(db: &mut postgres::Client) -> Result<()> {
    let mut last = String::new();
    loop {
        let rows=db.query("SELECT txid,raw_payload FROM envelopes WHERE opcode='UNKNOWN' AND decode_error LIKE 'unknown opcode 0x%' AND txid>$1 ORDER BY txid LIMIT 200",&[&last])?;
        for r in &rows {
            last = r.get(0);
            let wire: Vec<u8> = r.get(1);
            let e = match crate::decode::decode(&wire) {
                Ok(v) => v,
                Err(e) => {
                    db.execute(
                        "UPDATE envelopes SET decode_error=$2 WHERE txid=$1 AND opcode='UNKNOWN'",
                        &[&last, &e.to_string()],
                    )?;
                    continue;
                }
            };
            if !matches!(
                e.opcode,
                "T_DROP"
                    | "T_DCLAIM"
                    | "T_AXFER_VAR"
                    | "T_CXFER_BPP"
                    | "T_WRAPPER_ATTEST"
                    | "T_SLOT_MINT"
                    | "T_SLOT_BURN"
                    | "T_SLOT_ROTATE"
                    | "T_SLOT_SPLIT"
                    | "T_SLOT_MERGE"
                    | "T_CBTC_TAC_DEPOSIT"
                    | "T_CBTC_TAC_FORCE_CLOSE"
                    | "T_CTAC_LIEN_SPLIT"
                    | "T_BRIDGE_DEPOSIT"
                    | "T_BRIDGE_BURN"
                    | "T_BRIDGE_ROTATE"
                    | "T_BRIDGE_NOTE"
            ) {
                continue;
            }
            let mut row = json!({"opcode":e.opcode,"status":"ok","decode_error":null});
            if let Some(a) = e.asset {
                row["asset_id"] = json!(a);
            }
            project(e.opcode, &e.fields, &mut row);
            if e.opcode == "T_AXFER_VAR" {
                row["asset_input_count"] = e.fields["assetInputCount"].clone();
            }
            let cols = row
                .as_object()
                .unwrap()
                .keys()
                .map(|k| format!("{k}=r.{k}"))
                .collect::<Vec<_>>()
                .join(",");
            db.execute(&format!("UPDATE envelopes e SET {cols} FROM jsonb_populate_record(NULL::envelopes,$2) r WHERE e.txid=$1 AND e.opcode='UNKNOWN'"),&[&last,&row])?;
        }
        if rows.len() < 200 {
            return Ok(());
        }
    }
}
