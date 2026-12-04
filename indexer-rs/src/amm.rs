// Wire formats follow the pinned decoder in indexer/src/vendor/bitcoin-decoders.ts.
use crate::decode::{Cursor, Envelope};
use anyhow::{Result, anyhow, ensure};
use serde_json::{Value, json};
fn amount(r: &mut Cursor) -> Result<String> {
    Ok(r.u64()?.to_string())
}
fn wide(r: &mut Cursor) -> Result<String> {
    Ok(u128::from_le_bytes(r.bytes(16)?.try_into()?).to_string())
}
fn sentinel(r: &mut Cursor) -> Result<String> {
    let b = r.bytes(33)?;
    if b.iter().any(|&v| v != 0) {
        k256::PublicKey::from_sec1_bytes(b)?;
    }
    Ok(hex::encode(b))
}
fn bit(r: &mut Cursor) -> Result<usize> {
    let v = r.byte()?;
    ensure!(v <= 1, "flag");
    Ok(v)
}
fn fee(r: &mut Cursor) -> Result<usize> {
    let v = r.word()?;
    ensure!(v <= 1000, "fee");
    Ok(v)
}
fn uri(r: &mut Cursor, min: usize, max: usize) -> Result<String> {
    let n = r.byte()?;
    ensure!((min..=max).contains(&n), "length");
    r.text(n, false)
}
fn proof(r: &mut Cursor) -> Result<String> {
    let proof = r.proof()?;
    ensure!(!proof.is_empty(), "empty proof");
    Ok(proof)
}
fn signed(r: &mut Cursor) -> Result<String> {
    let sign = bit(r)?;
    let v = r.u64()? as i128;
    Ok((if sign == 1 { -v } else { v }).to_string())
}
pub fn decode(op: u8, r: &mut Cursor) -> Result<Option<Envelope>> {
    let name = match op {
        0x2d => "T_LP_ADD",
        0x2e => "T_LP_REMOVE",
        0x2f => "T_SWAP_BATCH",
        0x31 => "T_PROTOCOL_FEE_CLAIM",
        0x32 => "T_SWAP_VAR",
        0x33 => "T_SWAP_ROUTE",
        0x34 => "T_FARM_INIT",
        0x35 => "T_LP_BOND",
        0x36 => "T_LP_UNBOND",
        0x3b => "T_LP_HARVEST",
        0x3e => "T_FARM_REFUND",
        0x5b => "T_PREAUTH_BID",
        0x5c => "T_PREAUTH_BID_VAR",
        _ => return Ok(None),
    };
    let value = fields(op, r)
        .ok()
        .filter(|_| r.off == r.data.len())
        .ok_or_else(|| anyhow!("malformed {name}"))?;
    let mut commitments = Vec::new();
    if matches!(op, 0x5b | 0x5c) {
        let partial = op == 0x5c
            && value["fill_amount"].as_str().unwrap().parse::<u64>()?
                < value["max_fill"].as_str().unwrap().parse::<u64>()?;
        for (i, out) in value["outputs"].as_array().unwrap().iter().enumerate() {
            commitments.push(json!({"vout":if i==0{0}else if partial{4}else{3},"commitmentC":out["commitment"],"encryptedAmount":null}));
        }
    }
    Ok(Some(Envelope {
        opcode: name,
        asset: value["asset_id"].as_str().map(str::to_owned),
        fields: value,
        commitments,
        modern: true,
    }))
}
fn fields(op: u8, r: &mut Cursor) -> Result<Value> {
    let mut f = json!({});
    match op {
        0x2d => {
            f["kind"] = json!("lp_add");
            f["variant"] = json!(bit(r)?);
            f["asset_a"] = json!(r.h(32)?);
            f["asset_b"] = json!(r.h(32)?);
            f["delta_a"] = json!(amount(r)?);
            f["delta_b"] = json!(amount(r)?);
            f["share_amount"] = json!(amount(r)?);
            f["share_c_secp"] = json!(r.point()?);
            f["share_c_bjj"] = json!(r.h(32)?);
            f["share_xcurve_sigma"] = json!(r.h(169)?);
            f["kernel_sig_a"] = json!(r.h(64)?);
            f["kernel_sig_b"] = json!(r.h(64)?);
            f["share_r"] = json!(r.h(32)?);
            if f["variant"] == 1 {
                f["fee_bps"] = json!(fee(r)?);
                f["vk_cid"] = json!(uri(r, 1, 64)?);
                f["ceremony_cid"] = json!(uri(r, 1, 64)?);
                let n = r.byte()?;
                let m = r.byte()?;
                ensure!(n <= 16 && m <= n && (n == 0 || m > 0), "threshold");
                f["arbiter_threshold_m"] = json!(m);
                f["arbiter_pubkeys"] =
                    json!((0..n).map(|_| r.point()).collect::<Result<Vec<_>>>()?);
                let n = r.byte()?;
                ensure!(n <= 2, "signatures");
                f["launcher_sigs"] = json!((0..n).map(|_| r.h(64)).collect::<Result<Vec<_>>>()?);
                f["protocol_fee_address"] = json!(sentinel(r)?);
                f["protocol_fee_bps"] = json!(fee(r)?);
                f["pool_meta_uri"] = json!(uri(r, 0, 255)?);
                f["pool_capability_flags"] = json!(r.byte()?);
                ensure!(
                    (f["protocol_fee_bps"] == 0)
                        == f["protocol_fee_address"]
                            .as_str()
                            .unwrap()
                            .bytes()
                            .all(|x| x == b'0')
                        && f["pool_capability_flags"].as_u64().unwrap() & 4 == 0,
                    "pool flags"
                );
            }
            f["expiry_height"] = json!(r.u32()?);
            f["refund_a_blinding"] = json!(r.h(32)?);
            f["refund_b_blinding"] = json!(r.h(32)?);
        }
        0x2e => {
            f["kind"] = json!("lp_remove");
            f["asset_a"] = json!(r.h(32)?);
            f["asset_b"] = json!(r.h(32)?);
            f["share_amount"] = json!(amount(r)?);
            f["delta_a"] = json!(amount(r)?);
            f["delta_b"] = json!(amount(r)?);
            f["recv_a_c_secp"] = json!(r.point()?);
            f["recv_a_c_bjj"] = json!(r.h(32)?);
            f["recv_a_xcurve_sigma"] = json!(r.h(169)?);
            f["recv_b_c_secp"] = json!(r.point()?);
            f["recv_b_c_bjj"] = json!(r.h(32)?);
            f["recv_b_xcurve_sigma"] = json!(r.h(169)?);
            f["kernel_sig_lp"] = json!(r.h(64)?);
            f["r_recv_a"] = json!(r.h(32)?);
            f["r_recv_b"] = json!(r.h(32)?);
            f["proof"] = json!(proof(r)?);
        }
        0x2f => {
            f["kind"] = json!("swap_batch");
            f["opcode"] = json!(op);
            f["assetA"] = json!(r.h(32)?);
            f["assetB"] = json!(r.h(32)?);
            f["nIntents"] = json!(r.byte()?);
            let n = f["nIntents"].as_u64().unwrap();
            ensure!((1..=16).contains(&n), "intent count");
            f["deltaANetSigned"] = json!(signed(r)?);
            f["deltaBNetSigned"] = json!(signed(r)?);
            f["rNetA"] = json!(r.h(32)?);
            f["rNetB"] = json!(r.h(32)?);
            f["feeBpsAtSettle"] = json!(fee(r)?);
            f["tipAAmount"] = json!(amount(r)?);
            f["tipBAmount"] = json!(amount(r)?);
            f["tipACSecp"] = json!(r.h(33)?);
            f["tipBCSecp"] = json!(r.h(33)?);
            f["rTipA"] = json!(r.h(32)?);
            f["rTipB"] = json!(r.h(32)?);
            f["arbiterBlock"] = Value::Null;
            let mut intents = vec![];
            for _ in 0..n {
                let mut item = json!({});
                item["direction"] = json!(bit(r)?);
                item["traderPubkey"] = json!(r.point()?);
                item["cInSecp"] = json!(r.point()?);
                item["cInBjj"] = json!(r.h(32)?);
                item["inXcurveSigma"] = json!(r.h(169)?);
                item["minOut"] = json!(amount(r)?);
                item["tipAmount"] = json!(amount(r)?);
                item["expiryHeight"] = json!(r.u32()?);
                item["intentSig"] = json!(r.h(64)?);
                intents.push(item);
            }
            f["intents"] = json!(intents);
            let mut receipts = vec![];
            for _ in 0..n {
                let mut item = json!({});
                item["cOutSecp"] = json!(r.point()?);
                item["cOutBjj"] = json!(r.h(32)?);
                item["outXcurveSigma"] = json!(r.h(169)?);
                item["rangeProof"] = json!(r.proof()?);
                receipts.push(item);
            }
            f["receipts"] = json!(receipts);
            f["proof"] = json!(r.proof()?);
            f["settlerMetaUri"] = json!(uri(r, 0, 255)?);
        }
        0x31 => {
            f["kind"] = json!("protocol_fee_claim");
            f["opcode"] = json!(op);
            f["pool_id"] = json!(r.h(32)?);
            f["claimer_pubkey"] = json!(r.point()?);
            f["fee_bps"] = json!(r.u32()?);
            f["claim_amount"] = json!(amount(r)?);
            f["claim_c_secp"] = json!(r.point()?);
            f["claim_blinding"] = json!(r.h(32)?);
            f["claim_sig"] = json!(r.h(64)?);
            f["pool_id_bytes"] = f["pool_id"].clone();
            f["claimer_pubkey_bytes"] = f["claimer_pubkey"].clone();
            f["claim_c_secp_bytes"] = f["claim_c_secp"].clone();
            f["claim_blinding_bytes"] = f["claim_blinding"].clone();
            f["claim_sig_bytes"] = f["claim_sig"].clone();
            f["claimer_x_only_bytes"] = json!(&f["claimer_pubkey"].as_str().unwrap()[2..]);
            f["claim_amount_bigint"] = f["claim_amount"].clone();
        }
        0x32 => {
            f["kind"] = json!("swap_var");
            f["opcode"] = json!(op);
            f["pool_id"] = json!(r.h(32)?);
            f["direction"] = json!(bit(r)?);
            f["R_A_pre"] = json!(amount(r)?);
            f["R_B_pre"] = json!(amount(r)?);
            f["delta_in"] = json!(amount(r)?);
            f["delta_in_min"] = json!(amount(r)?);
            f["delta_in_max"] = json!(amount(r)?);
            f["delta_out"] = json!(amount(r)?);
            f["min_out"] = json!(amount(r)?);
            f["tip_amount"] = json!(amount(r)?);
            f["tip_asset"] = json!(bit(r)?);
            f["expiry_height"] = json!(r.u32()?);
            f["trader_pubkey"] = json!(r.point()?);
            f["c_in_secp"] = json!(r.point()?);
            f["c_change_or_sentinel"] = json!(sentinel(r)?);
            f["c_receipt_secp"] = json!(r.point()?);
            f["r_receipt"] = json!(r.h(32)?);
            f["range_proof"] = json!(proof(r)?);
            f["kernel_sig"] = json!(r.h(64)?);
            f["intent_sig"] = json!(r.h(64)?);
        }
        0x33 => {
            f["kind"] = json!("swap_route");
            f["opcode"] = json!(op);
            f["n_hops"] = json!(r.byte()?);
            f["trader_input_asset_id"] = json!(r.h(32)?);
            f["trader_output_asset_id"] = json!(r.h(32)?);
            f["min_out"] = json!(amount(r)?);
            f["expiry_height"] = json!(r.u32()?);
            f["trader_pubkey"] = json!(r.point()?);
            let n = f["n_hops"].as_u64().unwrap();
            ensure!(
                (2..=4).contains(&n) && f["trader_input_asset_id"] != f["trader_output_asset_id"],
                "route"
            );
            let mut hops = vec![];
            for _ in 0..n {
                let mut item = json!({});
                item["pool_id"] = json!(r.h(32)?);
                item["direction"] = json!(bit(r)?);
                item["fee_bps"] = json!(fee(r)?);
                item["R_A_pre"] = json!(amount(r)?);
                item["R_B_pre"] = json!(amount(r)?);
                item["delta_a_net_mag"] = json!(amount(r)?);
                item["delta_b_net_mag"] = json!(amount(r)?);
                hops.push(item);
            }
            f["hops"] = json!(hops);
            f["trader_input_txid_be"] = json!(r.h(32)?);
            f["trader_input_vout"] = json!(r.u32()?);
            f["c_in_secp"] = json!(r.point()?);
            f["c_receipt_secp"] = json!(r.point()?);
            f["r_receipt"] = json!(r.h(32)?);
            f["range_proof"] = json!(proof(r)?);
            f["kernel_sig"] = json!(r.h(64)?);
            f["intent_sig"] = json!(r.h(64)?);
        }
        0x34 => {
            f["kind"] = json!("farm_init");
            f["opcode"] = json!(op);
            f["pool_id"] = json!(r.h(32)?);
            f["farm_nonce"] = json!(r.h(32)?);
            f["launcher_pubkey"] = json!(r.point()?);
            f["reward_asset_id"] = json!(r.h(32)?);
            f["reward_total"] = json!(amount(r)?);
            f["reward_per_block"] = json!(amount(r)?);
            f["start_height"] = json!(r.u32()?);
            f["end_height"] = json!(r.u32()?);
            f["c_change_or_sentinel"] = json!(sentinel(r)?);
            f["range_proof"] = json!(r.proof()?);
            f["kernel_sig"] = json!(r.h(64)?);
            f["launcher_sig"] = json!(r.h(64)?);
            f["refund_expiry"] = json!(r.u32()?);
            f["refund_dest_xonly"] = json!(r.h(32)?);
            f["refund_blinding"] = json!(r.h(32)?);
        }
        0x35 => {
            f["kind"] = json!("lp_bond");
            f["opcode"] = json!(op);
            f["farm_id"] = json!(r.h(32)?);
            f["bonder_pubkey"] = json!(r.point()?);
            f["bond_amount"] = json!(amount(r)?);
            f["entry_acc_per_share"] = json!(wide(r)?);
            f["bond_view_height"] = json!(r.u32()?);
            f["owner_commit"] = json!(r.h(32)?);
            f["receipt_nonce"] = json!(r.h(32)?);
            f["c_change_or_sentinel"] = json!(sentinel(r)?);
            f["range_proof"] = json!(r.proof()?);
            f["kernel_sig"] = json!(r.h(64)?);
            f["bonder_sig"] = json!(r.h(64)?);
            f["refund_expiry"] = json!(r.u32()?);
            f["refund_dest_xonly"] = json!(r.h(32)?);
            f["refund_blinding"] = json!(r.h(32)?);
        }
        0x36 => {
            f["kind"] = json!("lp_unbond");
            f["opcode"] = json!(op);
            f["farm_id"] = json!(r.h(32)?);
            f["owner_commit"] = json!(r.h(32)?);
            f["receipt_nonce"] = json!(r.h(32)?);
            f["shares"] = json!(amount(r)?);
            f["rps_entry"] = json!(wide(r)?);
            f["lp_return_r"] = json!(r.h(32)?);
            f["unbonder_sig"] = json!(r.h(64)?);
        }
        0x3b => {
            f["kind"] = json!("lp_harvest");
            f["opcode"] = json!(op);
            f["farm_id"] = json!(r.h(32)?);
            f["bond_id"] = json!(r.h(36)?);
            f["harvester_pubkey"] = json!(r.point()?);
            f["exit_acc_per_share"] = json!(wide(r)?);
            f["exit_view_height"] = json!(r.u32()?);
            f["reward_amount"] = json!(amount(r)?);
            f["reward_r"] = json!(r.h(32)?);
            f["owner_commit"] = json!(r.h(32)?);
            f["old_nonce"] = json!(r.h(32)?);
            f["new_nonce"] = json!(r.h(32)?);
            f["shares"] = json!(amount(r)?);
            f["rps_entry"] = json!(wide(r)?);
            f["harvester_sig"] = json!(r.h(64)?);
        }
        0x3e => {
            f["kind"] = json!("farm_refund");
            f["opcode"] = json!(op);
            f["farm_id"] = json!(r.h(32)?);
            f["launcher_pubkey"] = json!(r.point()?);
            f["refund_amount"] = json!(amount(r)?);
            f["refund_view_height"] = json!(r.u32()?);
            f["refund_r"] = json!(r.h(32)?);
            f["launcher_sig"] = json!(r.h(64)?);
        }
        0x5b | 0x5c => {
            f["asset_id"] = json!(r.h(32)?);
            f["asset_input_count"] = json!(r.byte()?);
            f["bid_id"] = json!(r.h(16)?);
            f["recipient_pubkey"] = json!(r.h(33)?);
            ensure!(f["asset_input_count"] != 0, "inputs");
            if op == 0x5b {
                f["amount"] = json!(amount(r)?);
                f["blinding"] = json!(r.h(32)?);
                f["price_sats"] = json!(amount(r)?);
            } else {
                f["price_per_unit"] = json!(amount(r)?);
                f["max_fill"] = json!(amount(r)?);
                f["fill_increment"] = json!(amount(r)?);
                f["fill_amount"] = json!(amount(r)?);
                f["recipient_blinding"] = json!(r.h(32)?);
                f["refund_script_hash"] = json!(r.h(20)?);
                f["decimals_scale"] = json!(r.byte()?);
                let fill = f["fill_amount"].as_str().unwrap().parse::<u64>()?;
                ensure!(
                    f["decimals_scale"].as_u64().unwrap() <= 32
                        && fill > 0
                        && fill <= f["max_fill"].as_str().unwrap().parse::<u64>()?,
                    "fill"
                );
            }
            r.bytes(64)?;
            let n = r.byte()?;
            ensure!((1..=2).contains(&n), "outputs");
            f["n"] = json!(n);
            let mut outputs = vec![json!({"commitment":r.h(33)?})];
            if n == 2 {
                outputs.push(json!({"commitment":r.h(33)?}));
                r.bytes(8)?;
            }
            f["outputs"] = json!(outputs);
            r.proof()?;
        }
        _ => unreachable!(),
    };
    Ok(f)
}
