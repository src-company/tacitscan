use crate::decode::Cursor;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
pub fn decode(op: u8, c: &mut Cursor) -> Result<(&'static str, Value)> {
    let (name, f) = match op {
        0x21 => ("CETCH", cetch(c)?),
        0x22 => ("T_CXFER_BPP", transfer(c, 34)?),
        0x23 => ("CXFER", transfer(c, 35)?),
        0x24 => {
            let asset_id = c.h(32)?;
            let etch_txid = c.h(32)?;
            let commitment_c = c.h(33)?;
            let amount_ct = c.h(8)?;
            let rp_len = c.word()?;
            let rangeproof = c.h(rp_len)?;
            let issuer_sig = c.h(64)?;
            (
                "T_MINT",
                json!({"assetId":asset_id,"etchTxid":etch_txid,"commitmentC":commitment_c,"amountCt":amount_ct,"rangeproof":rangeproof,"issuerSig":issuer_sig}),
            )
        }
        0x25 => ("T_BURN", transfer(c, 37)?),
        0x26 => ("T_AXFER", transfer(c, 38)?),
        0x27 => ("T_PETCH", t_petch(c)?),
        0x28 => ("T_PMINT", claim(c, true)?),
        0x29 => ("T_DEPOSIT", t_deposit(c)?),
        0x2a => {
            let asset_id = c.h(32)?;
            let denomination = c.u64()?.to_string();
            let merkle_root = c.h(32)?;
            let nullifier_hash = c.h(32)?;
            let recipient_commitment = c.h(33)?;
            let r_leaf = c.h(32)?;
            let bind_hash = c.h(32)?;
            let proof_len = c.word()?;
            let proof = c.h(proof_len)?;
            (
                "T_WITHDRAW",
                json!({"assetId":asset_id,"denomination":denomination,"merkleRoot":merkle_root,"nullifierHash":nullifier_hash,"recipientCommitment":recipient_commitment,"rLeaf":r_leaf,"bindHash":bind_hash,"proof":proof}),
            )
        }
        0x2b => ("T_DROP", t_drop(c)?),
        0x2c => ("T_DCLAIM", claim(c, false)?),
        0x37 => ("T_AXFER_VAR", transfer(c, 55)?),
        0x38 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let issuer_pubkey = c.h(33)?;
            let reserves = c.u64()?.to_string();
            let supply = c.u64()?.to_string();
            let as_of_height = c.u32()?;
            let timestamp = c.u64()?.to_string();
            let attestation_sig = c.h(64)?;
            (
                "T_WRAPPER_ATTEST",
                json!({"networkTag":network_tag,"assetId":asset_id,"issuerPubkey":issuer_pubkey,"reserves":reserves,"supply":supply,"asOfHeight":as_of_height,"timestamp":timestamp,"attestationSig":attestation_sig}),
            )
        }
        0x43 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_sats = c.u64()?.to_string();
            let recipient_commit = c.h(33)?;
            let leaf_hash = c.h(32)?;
            let payment_asset_id = c.h(32)?;
            let payment_amount = c.u64()?.to_string();
            let minter_pubkey = c.h(33)?;
            let minter_sig = c.h(64)?;
            (
                "T_SLOT_MINT",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomSats":denom_sats,"recipientCommit":recipient_commit,"leafHash":leaf_hash,"paymentAssetId":payment_asset_id,"paymentAmount":payment_amount,"minterPubkey":minter_pubkey,"minterSig":minter_sig}),
            )
        }
        0x44 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_sats = c.u64()?.to_string();
            let merkle_root = c.h(32)?;
            let nullifier_hash = c.h(32)?;
            let recipient_commit = c.h(33)?;
            let r_leaf = c.h(32)?;
            let bind_hash = c.h(32)?;
            let proof_len = c.word()?;
            let proof = c.h(proof_len)?;
            (
                "T_SLOT_BURN",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomSats":denom_sats,"merkleRoot":merkle_root,"nullifierHash":nullifier_hash,"recipientCommit":recipient_commit,"rLeaf":r_leaf,"bindHash":bind_hash,"proof":proof}),
            )
        }
        0x45 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_sats = c.u64()?.to_string();
            let old_merkle_root = c.h(32)?;
            let old_nullifier_hash = c.h(32)?;
            let old_recipient_commit = c.h(33)?;
            let old_rleaf = c.h(32)?;
            let old_bind_hash = c.h(32)?;
            let old_proof_len = c.word()?;
            let old_proof = c.h(old_proof_len)?;
            let new_recipient_commit = c.h(33)?;
            let new_leaf_hash = c.h(32)?;
            let payment_asset_id = c.h(32)?;
            let payment_amount = c.u64()?.to_string();
            let old_owner_pubkey = c.h(33)?;
            let old_owner_sig = c.h(64)?;
            (
                "T_SLOT_ROTATE",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomSats":denom_sats,"oldMerkleRoot":old_merkle_root,"oldNullifierHash":old_nullifier_hash,"oldRecipientCommit":old_recipient_commit,"oldRLeaf":old_rleaf,"oldBindHash":old_bind_hash,"oldProof":old_proof,"newRecipientCommit":new_recipient_commit,"newLeafHash":new_leaf_hash,"paymentAssetId":payment_asset_id,"paymentAmount":payment_amount,"oldOwnerPubkey":old_owner_pubkey,"oldOwnerSig":old_owner_sig}),
            )
        }
        0x46 => ("T_SLOT_SPLIT", t_slot_split(c)?),
        0x47 => ("T_SLOT_MERGE", t_slot_merge(c)?),
        0x49 => {
            let network_tag = c.byte()?;
            let target_leaf_hash = c.h(32)?;
            let slot_denom_sats = c.u64()?.to_string();
            let bond_amount_tac = c.u64()?.to_string();
            let bond_source_outpoint = c.h(36)?;
            let bond_commit = c.h(33)?;
            let depositor_recovery_pk = c.h(33)?;
            let mint_amount = c.u64()?.to_string();
            let mint_recipient_commit = c.h(33)?;
            let bind_hash = c.h(32)?;
            let proof_len = c.word()?;
            let proof = c.h(proof_len)?;
            (
                "T_CBTC_TAC_DEPOSIT",
                json!({"networkTag":network_tag,"targetLeafHash":target_leaf_hash,"slotDenomSats":slot_denom_sats,"bondAmountTac":bond_amount_tac,"bondSourceOutpoint":bond_source_outpoint,"bondCommit":bond_commit,"depositorRecoveryPk":depositor_recovery_pk,"mintAmount":mint_amount,"mintRecipientCommit":mint_recipient_commit,"bindHash":bind_hash,"proof":proof}),
            )
        }
        0x4b => {
            let network_tag = c.byte()?;
            let target_leaf_hash = c.h(32)?;
            let liquidator_payout_pk = c.h(33)?;
            let amm_swap_min_btc_out = c.u64()?.to_string();
            let bind_hash = c.h(32)?;
            (
                "T_CBTC_TAC_FORCE_CLOSE",
                json!({"networkTag":network_tag,"targetLeafHash":target_leaf_hash,"liquidatorPayoutPk":liquidator_payout_pk,"ammSwapMinBtcOut":amm_swap_min_btc_out,"bindHash":bind_hash}),
            )
        }
        0x4f => ("T_CTAC_LIEN_SPLIT", t_ctac_lien_split(c)?),
        0x60 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_wei = c.u256()?;
            let eth_root = c.h(32)?;
            let nullifier_hash = c.h(32)?;
            let recipient_commit = c.h(33)?;
            let leaf_hash = c.h(32)?;
            let r_leaf = c.h(32)?;
            let bind_hash = c.h(32)?;
            let proof_len = c.word()?;
            let proof = c.h(proof_len)?;
            (
                "T_BRIDGE_DEPOSIT",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomWei":denom_wei,"ethRoot":eth_root,"nullifierHash":nullifier_hash,"recipientCommit":recipient_commit,"leafHash":leaf_hash,"rLeaf":r_leaf,"bindHash":bind_hash,"proof":proof}),
            )
        }
        0x61 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_wei = c.u256()?;
            let merkle_root = c.h(32)?;
            let nullifier_hash = c.h(32)?;
            let recipient_commit = c.h(33)?;
            let r_leaf = c.h(32)?;
            let eth_recipient = c.h(20)?;
            let burn_nonce = c.h(32)?;
            let bind_hash = c.h(32)?;
            let proof_len = c.word()?;
            let proof = c.h(proof_len)?;
            (
                "T_BRIDGE_BURN",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomWei":denom_wei,"merkleRoot":merkle_root,"nullifierHash":nullifier_hash,"recipientCommit":recipient_commit,"rLeaf":r_leaf,"ethRecipient":eth_recipient,"burnNonce":burn_nonce,"bindHash":bind_hash,"proof":proof}),
            )
        }
        0x62 => {
            let network_tag = c.byte()?;
            let asset_id = c.h(32)?;
            let denom_wei = c.u256()?;
            let merkle_root = c.h(32)?;
            let nullifier_hash = c.h(32)?;
            let old_recipient_commit = c.h(33)?;
            let old_rleaf = c.h(32)?;
            let old_bind_hash = c.h(32)?;
            let old_proof_len = c.word()?;
            let old_proof = c.h(old_proof_len)?;
            let new_recipient_commit = c.h(33)?;
            let new_leaf_hash = c.h(32)?;
            let sender_pubkey = c.h(33)?;
            let sender_sig = c.h(64)?;
            (
                "T_BRIDGE_ROTATE",
                json!({"networkTag":network_tag,"assetId":asset_id,"denomWei":denom_wei,"merkleRoot":merkle_root,"nullifierHash":nullifier_hash,"oldRecipientCommit":old_recipient_commit,"oldRLeaf":old_rleaf,"oldBindHash":old_bind_hash,"oldProof":old_proof,"newRecipientCommit":new_recipient_commit,"newLeafHash":new_leaf_hash,"senderPubkey":sender_pubkey,"senderSig":sender_sig}),
            )
        }
        0x63 => {
            let ephemeral_pubkey = c.h(33)?;
            let ciphertext = c.h(89)?;
            (
                "T_BRIDGE_NOTE",
                json!({"ephemeralPubkey":ephemeral_pubkey,"ciphertext":ciphertext}),
            )
        }
        _ => bail!("unknown opcode 0x{op:x}"),
    };
    Ok((name, f))
}
fn ticker(c: &mut Cursor, strict: bool) -> Result<String> {
    let n = c.byte()?;
    ensure!((1..=16).contains(&n), "bad ticker_len={n}");
    c.text(n, strict)
}
fn decimals(c: &mut Cursor) -> Result<usize> {
    let d = c.byte()?;
    ensure!(d <= 8, "bad decimals={d}");
    Ok(d)
}
fn image(c: &mut Cursor, strict: bool) -> Result<String> {
    let n = c.word()?;
    ensure!(n <= 256, "bad img_len={n}");
    c.text(n, strict)
}
fn cetch(c: &mut Cursor) -> Result<Value> {
    Ok(
        json!({"ticker":ticker(c,false)?,"decimals":decimals(c)?,"commitmentC":c.h(33)?,"amountCt":c.h(8)?,"rangeproof":c.proof()?,"mintAuthority":c.h(32)?,"imageUri":image(c,false)?}),
    )
}
fn t_petch(c: &mut Cursor) -> Result<Value> {
    let ticker = ticker(c, true)?;
    let decimals = decimals(c)?;
    let cap = c.u64()?;
    let limit = c.u64()?;
    ensure!(cap > 0, "cap_amount must be > 0");
    ensure!(limit > 0, "mint_limit must be > 0");
    ensure!(limit <= cap, "mint_limit > cap_amount");
    ensure!(cap % limit == 0, "cap not divisible by mint_limit");
    let start = c.u32()?;
    let end = c.u32()?;
    ensure!(
        start == 0 || end == 0 || end > start,
        "mint_end_height {end} <= mint_start_height {start}"
    );
    Ok(
        json!({"ticker":ticker,"decimals":decimals,"capAmount":cap.to_string(),"mintLimit":limit.to_string(),"mintStartHeight":start,"mintEndHeight":end,"imageUri":image(c,true)?}),
    )
}
fn transfer(c: &mut Cursor, op: u8) -> Result<Value> {
    let mut f = json!({"assetId":c.h(32)?});
    if op == 0x25 {
        f["burnedAmount"] = json!(c.u64()?.to_string());
    }
    if op == 0x26 || op == 0x37 {
        let n = c.byte()?;
        ensure!(
            op != 0x37 || n == 1,
            "T_AXFER_VAR asset_input_count must be 1, got {n}"
        );
        ensure!(n > 0, "bad asset_input_count={n}");
        f["assetInputCount"] = json!(n);
    }
    f["kernelSig"] = json!(c.h(64)?);
    let n = c.byte()?;
    f["n"] = json!(n);
    ensure!(op != 0x37 || n == 2, "T_AXFER_VAR N must be 2, got {n}");
    ensure!(
        [1, 2, 4, 8].contains(&n) || (n == 0 && op == 0x25),
        "bad N={n}"
    );
    let mut outputs = vec![];
    for i in 0..n {
        outputs.push(json!({"vout":i,"commitmentC":c.h(33)?,"encryptedAmount":c.h(8)?}));
    }
    f["outputs"] = json!(outputs);
    f["rangeproof"] = if n > 0 {
        json!(c.proof()?)
    } else {
        Value::Null
    };
    Ok(f)
}
fn claim(c: &mut Cursor, pmint: bool) -> Result<Value> {
    if pmint {
        ensure!(
            c.data.len() == 138,
            "T_PMINT payload length {} != 138",
            c.data.len()
        );
    }
    let mut f = json!({"assetId":c.h(32)?});
    f[if pmint { "etchTxid" } else { "dropRevealTxid" }] = json!(c.h(32)?);
    f["commitmentC"] = json!(c.h(33)?);
    let amount = c.u64()?;
    if pmint {
        ensure!(amount > 0, "T_PMINT amount must be > 0, got {amount}");
    } else {
        ensure!(amount > 0, "T_DCLAIM amount must be > 0");
    }
    f["amount"] = json!(amount.to_string());
    let b = c.h(32)?;
    ensure!(
        b.bytes().any(|x| x != b'0'),
        "{} blinding is all zero",
        if pmint { "T_PMINT" } else { "T_DCLAIM" }
    );
    f["blinding"] = json!(b);
    if !pmint {
        f["witness"] = json!(c.proof()?);
    }
    Ok(f)
}
fn t_deposit(c: &mut Cursor) -> Result<Value> {
    let asset = c.h(32)?;
    let d = c.u64()?;
    if d == 0 {
        let pd = c.u64()?;
        let n = c.byte()?;
        let vk = c.text(n, false)?;
        let n = c.byte()?;
        let cid = c.text(n, false)?;
        Ok(
            json!({"assetId":asset,"denomination":"0","isPoolInit":true,"poolDenom":pd.to_string(),"vkCid":vk,"ceremonyCid":cid,"initSig":c.h(64)?}),
        )
    } else {
        Ok(
            json!({"assetId":asset,"denomination":d.to_string(),"leafCommitment":c.h(32)?,"kernelSig":c.h(64)?,"isPoolInit":false}),
        )
    }
}
fn t_drop(c: &mut Cursor) -> Result<Value> {
    let asset = c.h(32)?;
    let cap = c.u64()?;
    ensure!(cap > 0, "T_DROP cap_amount must be > 0");
    let claim = c.u64()?;
    let mut f = json!({"assetId":asset,"capAmount":cap.to_string(),"perClaim":claim.to_string(),"isReclaim":claim==0});
    if claim == 0 {
        f["reclaimDropId"] = json!(c.h(32)?);
        f["reclaimSig"] = json!(c.h(64)?);
        f["capBlinding"] = json!(c.h(32)?);
    } else {
        ensure!(
            cap % claim == 0,
            "T_DROP cap_amount not divisible by per_claim"
        );
        f["merkleRoot"] = json!(c.h(32)?);
        f["expiryHeight"] = json!(c.u32()?);
        let n = c.byte()?;
        ensure!(n <= 16, "T_DROP bad ticker_len={n}");
        f["ticker"] = json!(c.text(n, true)?);
        let d = c.byte()?;
        ensure!(d <= 8, "T_DROP bad decimals={d}");
        f["decimals"] = json!(d);
        let n = c.byte()?;
        ensure!((1..=16).contains(&n), "T_DROP bad asset_input_count={n}");
        f["assetInputCount"] = json!(n);
        f["kernelSig"] = json!(c.h(64)?);
    }
    Ok(f)
}
fn slot_input(c: &mut Cursor) -> Result<Value> {
    Ok(
        json!({"assetIdOld":c.h(32)?,"denomOld":c.u64()?.to_string(),"oldMerkleRoot":c.h(32)?,"oldNullifierHash":c.h(32)?,"oldRecipientCommit":c.h(33)?,"oldRLeaf":c.h(32)?,"oldBindHash":c.h(32)?,"oldProof":c.proof()?}),
    )
}
fn slot_output(c: &mut Cursor) -> Result<Value> {
    Ok(
        json!({"assetIdNew":c.h(32)?,"denomNew":c.u64()?.to_string(),"newRecipientCommit":c.h(33)?,"newLeafHash":c.h(32)?}),
    )
}
fn t_slot_split(c: &mut Cursor) -> Result<Value> {
    let tag = c.byte()?;
    let mut f = slot_input(c)?;
    f["networkTag"] = json!(tag);
    let n = c.byte()?;
    ensure!((2..=16).contains(&n), "bad n_outputs={n}");
    f["outputs"] = json!((0..n).map(|_| slot_output(c)).collect::<Result<Vec<_>>>()?);
    f["oldOwnerPubkey"] = json!(c.h(33)?);
    f["oldOwnerSig"] = json!(c.h(64)?);
    Ok(f)
}
fn t_slot_merge(c: &mut Cursor) -> Result<Value> {
    let tag = c.byte()?;
    let n = c.byte()?;
    ensure!((2..=16).contains(&n), "bad n_inputs={n}");
    let inputs = (0..n).map(|_| slot_input(c)).collect::<Result<Vec<_>>>()?;
    let mut f = slot_output(c)?;
    f["networkTag"] = json!(tag);
    f["inputs"] = json!(inputs);
    f["newOwnerPubkey"] = json!(c.h(33)?);
    f["newOwnerSig"] = json!(c.h(64)?);
    Ok(f)
}
fn t_ctac_lien_split(c: &mut Cursor) -> Result<Value> {
    let mut f =
        json!({"networkTag":c.byte()?,"positionLeafHash":c.h(32)?,"sourceOutpoint":c.h(36)?});
    let n = c.byte()?;
    ensure!((2..=8).contains(&n), "bad output_count={n}");
    let mut out = vec![];
    for _ in 0..n {
        out.push(json!({"amount":c.u64()?.to_string(),"blinding":c.h(32)?,"commit":c.h(33)?}));
    }
    f["outputs"] = json!(out);
    let i = c.byte()?;
    ensure!(i < n, "lien_inherit_index {i} >= output_count {n}");
    f["lienInheritIndex"] = json!(i);
    f["depositorSig"] = json!(c.h(64)?);
    f["bindHash"] = json!(c.h(32)?);
    Ok(f)
}
