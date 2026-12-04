use anyhow::{Result, anyhow, bail, ensure};
use k256::{PublicKey, elliptic_curve::sec1::ToEncodedPoint};
use serde_json::{Value, json};

pub struct Cursor<'a> {
    pub data: &'a [u8],
    pub off: usize,
    pub modern: bool,
}
impl<'a> Cursor<'a> {
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .off
            .checked_add(n)
            .ok_or_else(|| anyhow!("length overflow"))?;
        let bytes = self.data.get(self.off..end).ok_or_else(|| {
            if self.modern {
                anyhow!("truncated payload")
            } else {
                anyhow!("eof bytes({n})")
            }
        })?;
        self.off = end;
        Ok(bytes)
    }
    pub fn h(&mut self, n: usize) -> Result<String> {
        Ok(hex::encode(self.bytes(n)?))
    }
    fn number<const N: usize>(&mut self, label: &str) -> Result<[u8; N]> {
        self.bytes(N).map(|v| v.try_into().unwrap()).map_err(|e| {
            if self.modern {
                e
            } else {
                anyhow!("eof {label}")
            }
        })
    }
    pub fn byte(&mut self) -> Result<usize> {
        Ok(self.number::<1>("u8")?[0] as usize)
    }
    pub fn word(&mut self) -> Result<usize> {
        Ok(u16::from_le_bytes(self.number("u16")?) as usize)
    }
    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.number("u32")?))
    }
    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.number("u64")?))
    }
    pub fn u256(&mut self) -> Result<String> {
        let bytes = self.number::<32>("u256")?;
        Ok(num_bigint::BigUint::from_bytes_be(&bytes).to_string())
    }
    pub fn text(&mut self, n: usize, strict: bool) -> Result<String> {
        let bytes = self.bytes(n)?;
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        if strict {
            Ok(std::str::from_utf8(bytes)
                .map_err(|_| anyhow!("The encoded data was not valid for encoding utf-8"))?
                .to_owned())
        } else {
            Ok(String::from_utf8_lossy(bytes).into_owned())
        }
    }
    pub fn proof(&mut self) -> Result<String> {
        let n = self.word()?;
        self.h(n)
    }
    pub fn point(&mut self) -> Result<String> {
        let b = self.bytes(33)?;
        PublicKey::from_sec1_bytes(b).map_err(|_| {
            if !matches!(b[0], 2 | 3) {
                return anyhow!("Point of length 33 was invalid. Expected 33 compressed bytes or 65 uncompressed bytes");
            }
            let x = hex::encode(&b[1..]);
            if b[1..].iter().all(|v| *v == 0) || x.as_str() >= "fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f" {
                anyhow!("Point is not on curve")
            } else {
                anyhow!("Point is not on curve: Cannot find square root")
            }
        })?;
        Ok(hex::encode(b))
    }
}
pub struct Envelope {
    pub opcode: &'static str,
    pub fields: Value,
    pub asset: Option<String>,
    pub commitments: Vec<Value>,
    pub modern: bool,
}
pub fn decode(data: &[u8]) -> Result<Envelope> {
    let (&op, _) = data.split_first().ok_or_else(|| anyhow!("empty payload"))?;
    let mut c = Cursor {
        data,
        off: 1,
        modern: false,
    };
    if let Some(env) = modern(op, &mut c)? {
        return Ok(env);
    }
    let (name, mut fields) = crate::legacy::decode(op, &mut c)?;
    ensure!(
        c.off == data.len(),
        "trailing bytes: consumed {} of {}",
        c.off,
        data.len()
    );
    fields["opcode"] = json!(name);
    let asset = fields["assetId"].as_str().map(str::to_owned);
    let mut commitments = Vec::new();
    if matches!(
        name,
        "CXFER" | "T_CXFER_BPP" | "T_AXFER" | "T_AXFER_VAR" | "T_BURN"
    ) {
        commitments = fields["outputs"].as_array().cloned().unwrap_or_default();
        if name == "T_AXFER_VAR" {
            for (i, o) in commitments.iter_mut().enumerate() {
                o["vout"] = json!(i * 2);
            }
        }
    }
    Ok(Envelope {
        opcode: name,
        fields,
        asset,
        commitments,
        modern: false,
    })
}
fn modern(op: u8, r: &mut Cursor<'_>) -> Result<Option<Envelope>> {
    let name = match op {
        0x2b if r.data.len() == 161 => "T_POOL_BRIDGE_BURN",
        0x39 => "T_CXFER_BOUND",
        0x3c => "T_AXFER_BPP",
        0x3d => "T_AXFER_VAR_BPP",
        0x65 => "T_CROSSOUT_MINT",
        0x66 => "T_CBTC_LOCK",
        0x67 => "T_CBTC_REDEEM",
        0x68 => "T_BTC_CALL",
        0x69 => "T_ETH_CALL",
        0x6c => "T_BTC_SHIELD",
        0x6d => "T_BTC_SPEND",
        0x6e => "T_BTC_AGG",
        _ => return crate::amm::decode(op, r),
    };
    r.modern = true;
    let mut f = json!({});
    let mut outputs = vec![];
    let mut asset = None;
    match op {
        0x39 | 0x3c | 0x3d => {
            if op == 0x39 {
                f["targetChainBinding"] = json!(r.h(32)?);
            }
            asset = Some(r.h(32)?);
            if op != 0x39 {
                let n = r.byte()?;
                f["assetInputCount"] = json!(n);
                ensure!(
                    op != 0x3d || n == 1,
                    "variable trade requires one asset input"
                );
            }
            f["kernelSig"] = json!(r.h(64)?);
            let n = r.byte()?;
            ensure!(op != 0x3d || n == 2, "variable trade requires two outputs");
            ensure!([1, 2, 4, 8].contains(&n), "invalid output count");
            ensure!(
                op == 0x39 || f["assetInputCount"].as_u64() != Some(0),
                "invalid input count"
            );
            for i in 0..n {
                outputs.push(json!({"vout":if op==0x3d{i*2}else{i},"commitmentC":r.point()?,"encryptedAmount":r.h(8)?}));
            }
            f["outputCount"] = json!(n);
            f["rangeproof"] = json!(r.proof()?);
        }
        0x2b => {
            asset = Some(r.h(32)?);
            f = json!({"poolRoot":r.h(32)?,"nullifier":r.h(32)?,"destinationCommitment":r.h(32)?,"targetChainBinding":r.h(32)?});
        }
        0x65 => {
            asset = Some(r.h(32)?);
            f = json!({"claimId":r.h(32)?,"cx":r.h(32)?,"cy":r.h(32)?,"owner":r.h(32)?,"outputCount":1});
            let point = PublicKey::from_sec1_bytes(&hex::decode(format!(
                "04{}{}",
                f["cx"].as_str().unwrap(),
                f["cy"].as_str().unwrap()
            ))?)
            .map_err(|_| {
                let x = f["cx"].as_str().unwrap();
                let y = f["cy"].as_str().unwrap();
                let zero = |s: &str| s.bytes().all(|b| b == b'0');
                let modulus = "fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f";
                if zero(x) && zero(y) {
                    anyhow!("bad point: ZERO")
                } else if x >= modulus || y >= modulus {
                    anyhow!("invalid affine point")
                } else {
                    anyhow!("bad point: equation left != right")
                }
            })?;
            outputs.push(json!({"vout":0,"commitmentC":hex::encode(point.to_encoded_point(true)),"encryptedAmount":null}));
        }
        0x66 => {
            asset = Some(r.h(32)?);
            f = json!({"lockVout":r.u32()?,"cx":r.h(32)?,"cy":r.h(32)?,"sigRx":r.h(32)?,"sigRy":r.h(32)?,"sigZ":r.h(32)?});
        }
        0x67 => {
            f = json!({"lockTxid":r.h(32)?,"lockVout":r.u32()?,"valueSats":r.u64()?.to_string(),"kernelSig":r.h(64)?});
        }
        0x68 => {
            ensure!(r.data.len() == 201, "BTC call must be 201 bytes");
            f = json!({"executor":r.h(20)?,"target":r.h(20)?,"calldataHash":r.h(32)?,"callerPubkey":r.h(32)?,"nonce":r.h(32)?,"signature":r.h(64)?});
        }
        0x69 => {
            f = json!({"messageId":r.h(32)?,"namespace":r.h(32)?,"sender":r.h(20)?,"destChain":u16::from_be_bytes(r.bytes(2)?.try_into()?),"payloadHash":r.h(32)?});
            let n = r.word()?;
            ensure!(n <= 1024, "message too large");
            f["message"] = json!(r.h(n)?);
        }
        0x6e => {
            let wrap = r.byte()?;
            let count = r.byte()?;
            let n = r.word()?;
            ensure!(
                matches!(wrap, 1 | 2) && count > 0 && (1..=4096).contains(&n),
                "invalid aggregate"
            );
            f = json!({"wrap":wrap,"count":count,"proof":r.h(n)?,"acceptance":"unverified-extension"});
        }
        0x6c | 0x6d => {
            asset = Some(r.h(32)?);
            if op == 0x6d {
                f["anchorHeight"] = json!(r.u32()?);
                f["bind"] = json!(r.h(36)?);
            }
            let n = r.byte()?;
            ensure!(
                (1..=if op == 0x6c { 8 } else { 2 }).contains(&n),
                "invalid input count"
            );
            f["inputCount"] = json!(n);
            if op == 0x6d {
                f["nullifiers"] = json!((0..n).map(|_| field(r)).collect::<Result<Vec<_>>>()?);
            }
            let n = r.byte()?;
            ensure!(n <= 3 && (op != 0x6c || n != 0), "invalid output count");
            let mut notes = vec![];
            for _ in 0..n {
                notes.push(
                    json!({"leaf":field(r)?,"ephemeralKey":r.point()?,"encryptedNote":r.h(24)?}),
                );
            }
            f["notes"] = json!(notes);
            if op == 0x6c {
                f["boundary"] = boundary(r)?;
                f["kernelSig"] = json!(r.h(64)?);
            } else {
                let exit = r.byte()?;
                ensure!(exit <= 1, "invalid exit flag");
                if exit == 1 {
                    f["exit"] = json!({"vout":r.u32()?,"destinationScriptHash":r.h(32)?,"boundary":boundary(r)?});
                }
                ensure!(exit != 0 || n != 0, "spend creates no outputs");
                let want = r.byte()?;
                ensure!(want <= 1, "invalid want flag");
                if want == 1 {
                    f["want"] = json!({"vout":r.u32()?,"valueSats":r.u64()?.to_string(),"scriptHash":r.h(32)?});
                }
            }
            let n = r.word()?;
            ensure!(n <= 4096, "proof too large");
            f["proof"] = json!(r.h(n)?);
            f["proofSystem"] = json!("halo2-kzg-bn254");
        }
        _ => unreachable!(),
    }
    ensure!(r.off == r.data.len(), "trailing bytes");
    if let Some(a) = &asset {
        f["assetId"] = json!(a);
    }
    f["outputs"] = json!(&outputs);
    Ok(Some(Envelope {
        opcode: name,
        fields: f,
        asset,
        commitments: outputs,
        modern: true,
    }))
}
fn field(r: &mut Cursor<'_>) -> Result<String> {
    let s = r.h(32)?;
    if s.bytes().all(|b| b == b'0')
        || s.as_str() >= "30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001"
    {
        bail!("invalid field element");
    }
    Ok(s)
}
fn boundary(r: &mut Cursor<'_>) -> Result<Value> {
    Ok(
        json!({"secpCommitment":r.point()?,"bjjCommitment":r.h(32)?,"sigma":r.h(169)?,"rangeproof":r.h(591)?}),
    )
}
