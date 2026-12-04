use crate::source::Source;
use anyhow::{Context, Result, ensure};
use k256::{
    ProjectivePoint, PublicKey, Scalar,
    elliptic_curve::PrimeField,
    schnorr::{Signature, VerifyingKey},
};
use postgres::{Client, Row};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

static H: LazyLock<ProjectivePoint> = LazyLock::new(|| {
    let seed = Sha256::digest(b"tacit-generator-H-v1");
    for counter in 0..=255u8 {
        let x = Sha256::new()
            .chain_update(seed)
            .chain_update([counter])
            .finalize();
        let mut point = [2; 33];
        point[1..].copy_from_slice(&x);
        if let Ok(p) = PublicKey::from_sec1_bytes(&point) {
            return p.to_projective();
        }
    }
    unreachable!("pinned NUMS generator")
});
type Decision = (Option<bool>, Option<String>);
fn bad(s: impl Into<String>) -> Decision {
    (Some(false), Some(s.into()))
}
fn pending(s: &str) -> Decision {
    (None, Some(s.into()))
}
fn yes() -> Decision {
    (Some(true), None)
}

fn pmint(r: &Row) -> Decision {
    if r.get::<_, Option<String>>("etch_txid").is_none() {
        return bad("missing etch_txid");
    }
    let Some(amount) = r.get::<_, Option<i64>>("public_amount") else {
        return bad("missing amount");
    };
    let Some(blinding) = r.get::<_, Option<Vec<u8>>>("public_blinding") else {
        return bad("missing blinding");
    };
    let Some(commit) = r.get::<_, Option<Vec<u8>>>("commitment_c") else {
        return bad("missing commitment");
    };
    let Some(kind) = r.get::<_, Option<String>>("kind") else {
        return pending("etch_txid has no T_PETCH ancestor");
    };
    if kind != "t_petch" {
        return bad(format!("parent kind={kind}, expected t_petch"));
    }
    if let Some(limit) = r.get::<_, Option<i64>>("mint_limit")
        && amount != limit
    {
        return bad(format!("amount {amount} != mint_limit {limit}"));
    }
    let h: i32 = r.get("block_height");
    let start = r
        .get::<_, Option<i32>>("mint_start_height")
        .unwrap_or(0)
        .max(r.get::<_, i32>("etch_height").saturating_add(1));
    if h < start {
        return bad(format!("height {h} < effective_start {start}"));
    }
    if let Some(end) = r
        .get::<_, Option<i32>>("mint_end_height")
        .filter(|n| *n != 0)
        && h > end
    {
        return bad(format!("height {h} > mint_end_height {end}"));
    }
    let Ok(scalar) = <[u8; 32]>::try_from(blinding.as_slice()) else {
        return bad("blinding length != 32");
    };
    if commit.len() != 33 {
        return bad("commitment length != 33");
    }
    if amount < 0 {
        return bad("amount negative");
    }
    let Some(s) = Option::<Scalar>::from(Scalar::from_repr(scalar.into()))
        .filter(|s| !bool::from(s.is_zero()))
    else {
        return bad("blinding not in (0, n)");
    };
    let Ok(p) = PublicKey::from_sec1_bytes(&commit) else {
        return bad("commitment not a valid point");
    };
    if *H * Scalar::from(amount as u64) + ProjectivePoint::GENERATOR * s == p.to_projective() {
        yes()
    } else {
        bad("pedersen mismatch")
    }
}
fn mint(r: &Row, source: &Source) -> Result<Decision> {
    let Some(asset) = r.get::<_, Option<String>>("asset_id") else {
        return Ok(bad("missing asset_id"));
    };
    if r.get::<_, Option<String>>("etch_txid").is_none() {
        return Ok(bad("missing etch_txid"));
    }
    let Some(sig) = r
        .get::<_, Option<Vec<u8>>>("issuer_sig")
        .filter(|v| v.len() == 64)
    else {
        return Ok(bad("missing or malformed issuer_sig"));
    };
    let Some(commit) = r
        .get::<_, Option<Vec<u8>>>("commitment_c")
        .filter(|v| v.len() == 33)
    else {
        return Ok(bad("missing commitment"));
    };
    let Some(ct) = r
        .get::<_, Option<Vec<u8>>>("encrypted_amount")
        .filter(|v| v.len() == 8)
    else {
        return Ok(bad("missing amount_ct"));
    };
    let Some(kind) = r.get::<_, Option<String>>("kind") else {
        return Ok(pending("parent CETCH is not indexed yet"));
    };
    if kind != "cetch" {
        return Ok(bad(format!("parent kind={kind}, expected cetch")));
    }
    let Some(authority) = r.get::<_, Option<String>>("mint_authority") else {
        return Ok(bad("parent CETCH is non-mintable (mint_authority = 0)"));
    };
    let vin0 = |id: &str| -> Result<(String, u32)> {
        let tx = source.tx(id)?;
        let v = &tx["vin"][0];
        Ok((
            v["txid"].as_str().context("missing prevout")?.into(),
            u32::try_from(v["vout"].as_u64().context("missing vout")?)?,
        ))
    };
    let Ok((first, _)) = vin0(r.get("txid")) else {
        return Ok(pending("could not fetch reveal_tx.vin[0]"));
    };
    let Ok((id, vout)) = vin0(&first) else {
        return Ok(pending("could not fetch commit_tx.vin[0]"));
    };
    let mut anchor = hex::decode(id)?;
    ensure!(anchor.len() == 32, "invalid anchor");
    anchor.reverse();
    anchor.extend(vout.to_le_bytes());
    let digest = Sha256::new()
        .chain_update(b"tacit-mint-v1")
        .chain_update(hex::decode(asset)?)
        .chain_update(anchor)
        .chain_update(commit)
        .chain_update(ct)
        .finalize();
    let ok = hex::decode(authority)
        .ok()
        .and_then(|a| VerifyingKey::from_bytes(&a).ok())
        .zip(Signature::try_from(sig.as_slice()).ok())
        .is_some_and(|(k, s)| k.verify_raw(&digest, &s).is_ok());
    Ok(if ok {
        yes()
    } else {
        bad("schnorr signature does not verify under mint_authority")
    })
}
pub fn batch(db: &mut Client, source: &Source, issuer: bool) -> Result<usize> {
    let (opcode, status, limit) = if issuer {
        ("T_MINT", "issuer_sig", 50i64)
    } else {
        ("T_PMINT", "commitment", 200)
    };
    let rows=db.query(&format!("SELECT e.txid,e.block_hash,e.block_height,e.etch_txid,e.asset_id,e.public_amount,e.issuer_sig,c.public_blinding,c.commitment_c,c.encrypted_amount,a.kind,a.mint_authority,a.mint_limit,a.etch_height,a.mint_start_height,a.mint_end_height
        FROM envelopes e LEFT JOIN commitments c ON c.txid=e.txid AND c.vout=0 LEFT JOIN assets a ON a.etch_txid=e.etch_txid
        WHERE e.opcode=$1 AND e.network=$2 AND e.status='ok' AND e.chain_status='confirmed' AND e.{status}_valid IS NULL ORDER BY e.{status}_checked_at ASC NULLS FIRST,e.block_height LIMIT $3"),&[&opcode,&source.network,&limit])?;
    for r in &rows {
        let (valid, reason) = if issuer { mint(r, source)? } else { pmint(r) };
        db.execute(&format!("UPDATE envelopes SET {status}_valid=$1,{status}_checked_at=now(),{status}_invalid_reason=$2 WHERE txid=$3 AND block_hash=$4 AND chain_status='confirmed'"),&[&valid,&reason,&r.get::<_,String>("txid"),&r.get::<_,String>("block_hash")])?;
    }
    Ok(rows.len())
}

#[cfg(test)]
mod tests {
    use super::H;
    use k256::elliptic_curve::sec1::ToEncodedPoint;

    #[test]
    fn pedersen_generator_matches_the_protocol_vector() {
        assert_eq!(
            hex::encode(H.to_affine().to_encoded_point(true)),
            "02bd7bf40fb5db2f7e0a1e8660ca13df55bb0d9f904e36e6297361f00376865e56"
        );
    }
}
