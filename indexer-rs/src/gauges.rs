use crate::{
    abi::{self, hash, hex0, unhex},
    evm::Rpc,
    reference,
};
use anyhow::{Context, Result, ensure};
use num_bigint::{BigInt, BigUint};
use postgres::Client;
use serde_json::{Value, json};
use std::collections::BTreeMap;
fn call(r: &mut Rpc, address: &str, sig: &str, args: &[u8], h: i64) -> Result<String> {
    let mut data = hash(sig.as_bytes())[..4].to_vec();
    data.extend(args);
    Ok(r.call(
        "eth_call",
        json!([{"to":address,"data":hex0(&data)},format!("0x{h:x}")]),
    )?
    .as_str()
    .context("invalid call result")?
    .into())
}
fn number(s: &str) -> Result<String> {
    Ok(BigUint::from_bytes_be(&unhex(s)?).to_string())
}
fn pair(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let mut pre = [0; 64];
    pre[..32].copy_from_slice(a);
    pre[32..].copy_from_slice(b);
    hash(&pre)
}
fn tree(db: &mut Client, chain: i32, addr: &str, name: &str, h: i64) -> Result<(String, u64)> {
    let mut zeros = [[0u8; 32]; 33];
    for i in 1..33 {
        zeros[i] = pair(&zeros[i - 1], &zeros[i - 1]);
    }
    let mut root = zeros[32];
    let mut frontier = [[0u8; 32]; 32];
    let mut count = 0u64;
    loop {
        let rows=db.query("SELECT leaf_index::text,leaf FROM protocol_note_entries WHERE chain_id=$1 AND deployment=$2 AND tree=$3 AND block_height<=$4 AND leaf_index>=$5::text::numeric ORDER BY leaf_index::numeric LIMIT 1000",&[&chain,&addr,&name,&h,&count.to_string()])?;
        for r in &rows {
            let mut i = count;
            ensure!(
                r.get::<_, String>(0) == count.to_string(),
                "incomplete {name} leaf sequence"
            );
            let stored: Value = r.try_get(1)?;
            let mut leaf: [u8; 32] = unhex(
                stored
                    .as_str()
                    .context("expected a hex string in the tree leaf")?,
            )?
            .try_into()
            .map_err(|_| anyhow::anyhow!("invalid leaf"))?;
            for level in 0..32 {
                if i & 1 == 0 {
                    frontier[level] = leaf;
                    leaf = pair(&leaf, &zeros[level])
                } else {
                    leaf = pair(&frontier[level], &leaf)
                }
                i >>= 1;
            }
            root = leaf;
            count += 1;
        }
        if rows.len() < 1000 {
            break;
        }
    }
    Ok((hex0(&root), count))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a PostgreSQL DATABASE_URL"]
    fn reads_populated_jsonb_tree_and_reports_malformed_leaves() -> Result<()> {
        let mut db = crate::store::connect()?;
        db.batch_execute(
            "CREATE TEMP TABLE protocol_note_entries (
            chain_id integer, deployment text, tree text, block_height bigint,
            leaf_index numeric, leaf jsonb
        )",
        )?;
        let leaf = json!(format!("0x{:064x}", 1));
        db.execute(
            "INSERT INTO pg_temp.protocol_note_entries VALUES (1,'pool','note',1,0,$1)",
            &[&leaf],
        )?;
        let (root, count) = tree(&mut db, 1, "pool", "note", 1)?;
        assert_eq!(count, 1);
        assert_eq!(
            root,
            "0x21db8421fb719c4d28af3cda6aeee3388f75e2cc467bfc7b950d32a425f7d355"
        );
        db.batch_execute("UPDATE pg_temp.protocol_note_entries SET leaf='null'::jsonb")?;
        assert!(tree(&mut db, 1, "pool", "note", 1).is_err());
        Ok(())
    }
}
fn trees(
    db: &mut Client,
    r: &mut Rpc,
    chain: i32,
    a: &str,
    kind: &str,
    h: i64,
) -> Result<Vec<Value>> {
    if kind == "TacitEvmPool" {
        let root = call(r, a, "root()", &[], h)?;
        let size = number(&call(r, a, "rootSize(bytes32)", &unhex(&root)?, h)?)?;
        let prev=db.query_opt("SELECT decoded->>'newRoot',((decoded->>'firstIndex')::numeric+CASE WHEN decoded->>'outLeaf0'<>$4 OR decoded->>'outLeaf1'<>$4 THEN 2 ELSE 0 END)::text FROM protocol_events WHERE chain_id=$1 AND address=$2 AND event_name='Transact' AND block_height<=$3 ORDER BY block_height DESC,log_index DESC LIMIT 1",&[&chain,&a,&h,&hex0(&[0;32])])?;
        let n:i64=db.query_one("SELECT count(*) FROM protocol_note_entries WHERE chain_id=$1 AND deployment=$2 AND tree='evm-pool' AND block_height<=$3",&[&chain,&a,&h])?.get(0);
        let matches = n.to_string() == size
            && prev.map_or(size == "0", |p| {
                p.get::<_, Option<String>>(0).as_deref() == Some(&root)
                    && p.get::<_, Option<String>>(1).as_deref() == Some(&size)
            });
        return Ok(vec![
            json!({"deployment":a,"tree":"evm-pool","root":root,"count":size,"matches":matches,"method":"Groth16-accepted event root and insertion count"}),
        ]);
    }
    let mut out = vec![];
    for (name, slots) in [
        ("note", None),
        ("lock", Some((84, 85))),
        ("cdp", Some((128, 129))),
    ] {
        let (root, count) = tree(db, chain, a, name, h)?;
        let (n, actual) = if let Some((cs, rs)) = slots {
            let mut slot = |s| -> Result<String> {
                Ok(r.call(
                    "eth_getStorageAt",
                    json!([a, format!("0x{s:x}"), format!("0x{h:x}")]),
                )?
                .as_str()
                .context("storage result")?
                .into())
            };
            (number(&slot(cs)?)?, slot(rs)?)
        } else {
            (
                number(&call(r, a, "nextLeafIndex()", &[], h)?)?,
                call(r, a, "currentRoot()", &[], h)?,
            )
        };
        out.push(json!({"deployment":a,"tree":name,"root":root,"count":count.to_string(),"contractRoot":actual,"contractCount":n,"matches":actual==root&&n==count.to_string(),"method":"Keccak replay against pinned contract state"}));
    }
    Ok(out)
}
fn reserves(db: &mut Client, r: &mut Rpc, chain: i32, a: &str, h: i64) -> Result<Value> {
    let rows=db.query("SELECT DISTINCT body->>'poolId' FROM protocol_effects WHERE chain_id=$1 AND deployment=$2 AND block_height<=$3 AND body ? 'poolId'",&[&chain,&a,&h])?;
    let spec = [
        "bool", "bytes32", "bytes32", "uint256", "uint256", "uint32", "uint256",
    ]
    .map(|ty| json!({"type":ty}));
    let mut pools = json!({});
    for row in rows {
        let Some(id) = row.get::<_, Option<String>>(0) else {
            continue;
        };
        let Ok(mut bytes) = unhex(&id) else { continue };
        if bytes.len() != 32 {
            continue;
        }
        let v = abi::parameters(&spec, &unhex(&call(r, a, "pools(bytes32)", &bytes, h)?)?)?;
        bytes.extend(b"lp");
        pools[id] = json!({"initialized":v[0],"assetA":v[1],"assetB":v[2],"reserveA":v[3],"reserveB":v[4],"feeBps":v[5],"totalShares":v[6],"lpAssetId":hex0(&hash(&bytes))});
    }
    Ok(pools)
}
pub fn refresh(db: &mut Client, n: &str, chain: i32, url: &str) -> Result<Value> {
    let mut r = Rpc::new(url)?;
    ensure!(
        abi::quantity(&r.call("eth_chainId", json!([]))?)? == chain as u64,
        "RPC chain ID mismatch"
    );
    let h = i64::try_from(abi::quantity(&r.call("eth_blockNumber", json!([]))?)?)? - 12;
    let before = r.block(h)?;
    let mut values = json!({});
    let mut all_trees = vec![];
    let mut pools = json!({});
    let mut starts = BTreeMap::new();
    let mut pool = None;
    for c in abi::DEPLOYMENTS["contracts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["chainId"] == chain && c["startBlock"].as_i64().unwrap() <= h)
    {
        let a = c["address"].as_str().unwrap();
        let kind = c["name"].as_str().unwrap();
        starts.insert(a.to_owned(), c["startBlock"].as_i64().unwrap());
        if matches!(kind, "ConfidentialPool" | "TacitEvmPool") {
            all_trees.extend(trees(db, &mut r, chain, a, kind, h)?);
        }
        if kind == "ConfidentialPool" {
            pools = reserves(db, &mut r, chain, a, h)?;
            pool = Some(a);
        }
        let methods: &[&str] = match kind {
            "ConfidentialPool" => &[
                "nextLeafIndex()",
                "currentRoot()",
                "cbtcBackingSats()",
                "successor()",
                "attestedReflectionDigest()",
                "attestedReflectionTip()",
                "attestedBitcoinConsumedCount()",
                "attestedCrossOutCount()",
            ],
            "CollateralEngine" => &[
                "outstandingCusd()",
                "normalizedDebtRay()",
                "rate()",
                "stabilityFeePerSecond()",
                "lastDrip()",
                "feeBudgetCusd()",
                "feesAccruedCusd()",
                "surplusFeeCusd()",
                "savingsRps()",
                "totalSavingsShares()",
                "totalSavingsRewardDebt()",
                "escrowRatioBps()",
                "cdpRatioBps()",
                "liqRatioBps()",
            ],
            "TacitEvmPool" => &["root()"],
            "ERC20" | "WrappedTac" => &["totalSupply()"],
            _ => &[],
        };
        for &m in methods {
            let v = call(&mut r, a, m, &[], h)?;
            ensure!(unhex(&v)?.len() == 32, "invalid {m} result");
            values[a][m] = json!(if m.contains("Root")
                || matches!(
                    m,
                    "root()"
                        | "successor()"
                        | "attestedReflectionDigest()"
                        | "attestedReflectionTip()"
                ) {
                v
            } else {
                number(&v)?
            });
        }
    }
    for row in db.query("SELECT lower(decoded->>'token'),min(block_height) FROM protocol_events WHERE chain_id=$1 AND event_name='Deployed' AND block_height<=$2 GROUP BY 1",&[&chain,&h])?{
        let Some(a)=row.get::<_,Option<String>>(0)else{continue};if !unhex(&a).is_ok_and(|b|b.len()==20)||!values[&a].is_null(){continue}starts.insert(a.clone(),row.get::<_,i64>(1));values[&a]["totalSupply()"]=json!(number(&call(&mut r,&a,"totalSupply()",&[],h)?)?);
    }
    let mut supply = vec![];
    for (a, v) in values.as_object().unwrap() {
        if let Some(total) = v["totalSupply()"].as_str() {
            let start = starts[a];
            let opening = number(&call(&mut r, a, "totalSupply()", &[], start - 1)?)?;
            let zero = hex0(&[0; 20]);
            let net:String=db.query_one("SELECT (coalesce(sum((decoded->>'value')::numeric) FILTER(WHERE decoded->>'from'=$5),0)-coalesce(sum((decoded->>'value')::numeric) FILTER(WHERE decoded->>'to'=$5),0))::text FROM protocol_events WHERE chain_id=$1 AND address=$2 AND event_name='Transfer' AND block_height BETWEEN $3 AND $4",&[&chain,&a,&start,&h,&zero])?.get(0);
            supply.push(json!({"address":a,"fromHeight":start,"openingSupply":opening,"eventNetIssued":net,"totalSupply":total,"matches":opening.parse::<BigInt>()?+net.parse::<BigInt>()?==total.parse::<BigInt>()?}));
        }
    }
    ensure!(
        r.block(h)?["hash"] == before["hash"],
        "chain changed during state read"
    );
    if chain == 1
        && let Some(a) = pool
    {
        let v = &values[a];
        let mut rev = unhex(
            v["attestedReflectionTip()"]
                .as_str()
                .context("reflection tip")?,
        )?;
        rev.reverse();
        let bh = hex::encode(rev);
        let height = db
            .query_opt(
                "SELECT height FROM blocks WHERE network=$1 AND block_hash=$2",
                &[&n, &bh],
            )?
            .map(|v| v.get::<_, i32>(0));
        reference::publish(
            db,
            "evm:1",
            "reflection",
            &json!({"pool":a,"network":n,"ethereumHeight":h,"ethereumBlockHash":before["hash"],"attestedHeight":height,"bitcoinBlockHash":bh,"digest":v["attestedReflectionDigest()"],"bitcoinConsumedCount":v["attestedBitcoinConsumedCount()"],"crossOutCount":v["attestedCrossOutCount()"],"confirmations":24,"provenance":"rpc-contract-state"}),
        )?;
    }
    Ok(
        json!({"chainId":chain,"height":h,"blockHash":before["hash"],"provenance":"rpc-contract-state","contracts":values,"trees":all_trees,"pools":pools,"supply":supply}),
    )
}
