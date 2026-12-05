use crate::{
    abi::{self, hash, hex0, unhex},
    evm::Rpc,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
const SETTLE: [u8; 4] = [0x71, 0x7f, 0xd7, 0xf2];

fn interpret(
    values: &Value,
    memos: &Value,
    calldata: &str,
    authority: &str,
    index: usize,
) -> Value {
    let decoded = values
        .as_str()
        .and_then(|s| unhex(s).ok())
        .and_then(|w| abi::parameters(abi::PUBLIC_VALUES.as_array().unwrap(), &w).ok())
        .and_then(|v| v.into_iter().next());
    let error = if decoded.is_none() {
        Some("Unsupported public-values encoding")
    } else {
        None
    };
    json!({"callIndex":index,"authority":authority,"calldata":calldata,"publicValues":decoded.unwrap_or_else(||json!({"raw":values})),"memos":memos,"error":error})
}
fn tuple(w: &[u8]) -> Result<Vec<Value>> {
    abi::parameters(
        &[
            json!({"type":"bytes"}),
            json!({"type":"bytes"}),
            json!({"type":"bytes[]"}),
        ],
        w,
    )
}
fn word_uint(v: &Value) -> Result<[u8; 32]> {
    let s = v
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string());
    let n = ethabi::Uint::from_dec_str(&s)?;
    let mut out = [0u8; 32];
    n.to_big_endian(&mut out);
    Ok(out)
}
fn parse_call(
    input: &str,
    output: Option<&str>,
    pool: bool,
    index: usize,
    authority: &str,
) -> Result<Option<Value>> {
    let data = unhex(input)?;
    if pool && data.starts_with(&SETTLE) {
        let vals = tuple(&data[4..])?;
        return Ok(Some(interpret(&vals[0], &vals[2], input, authority, index)));
    }
    let Ok((method, mut args)) = abi::method(if pool { &abi::POOL } else { &abi::AMM }, &data)
    else {
        return Ok(None);
    };
    let name = &method["name"];
    let a = args["assetA"]
        .as_str()
        .or_else(|| args["assetIn"].as_str())
        .context("asset A")?;
    let b = args["assetB"]
        .as_str()
        .or_else(|| args["assetOut"].as_str())
        .context("asset B")?;
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    let mut pre = unhex(lo)?;
    pre.extend(unhex(hi)?);
    pre.extend(word_uint(&args["feeBps"])?);
    if pool && !args["protocolFeeBps"].is_null() && word_uint(&args["protocolFeeBps"])? != [0; 32] {
        pre.push(word_uint(&args["rcptPrefix"])?[31]);
        pre.extend(unhex(args["rcptX"].as_str().context("rcptX")?)?);
        pre.extend(word_uint(&args["protocolFeeBps"])?);
    }
    let mut record = if name == "createPairAndSettle" {
        interpret(
            &args["publicValues"],
            &args["memos"],
            input,
            authority,
            index,
        )
    } else {
        json!({"callIndex":index,"authority":authority,"calldata":input,"publicValues":{},"memos":[],"error":null})
    };
    let result = if pool {
        json!(output)
    } else if let Some(s) = output.filter(|s| *s != "0x") {
        let mut p = abi::parameters(method["outputs"].as_array().context("outputs")?, &unhex(s)?)?;
        if p.len() == 1 {
            p.pop().unwrap()
        } else {
            json!(p)
        }
    } else {
        Value::Null
    };
    if pool {
        for k in ["publicValues", "proofBytes", "memos"] {
            args.as_object_mut().unwrap().remove(k);
        }
    }
    record["publicValues"]["publicAmm"] =
        json!([{"functionName":name,"poolId":hex0(&hash(&pre)),"args":args,"result":result}]);
    Ok(Some(record))
}
fn target(v: &Value) -> String {
    v["to"].as_str().unwrap_or("").to_ascii_lowercase()
}
fn inspect(
    trace: &Value,
    pool: &str,
    amm: Option<&str>,
    mut visit: impl FnMut(&Value, bool) -> Result<()>,
) -> Result<bool> {
    let mut stack = vec![(trace, 0)];
    let mut found = false;
    while let Some((item, depth)) = stack.pop() {
        ensure!(depth <= 1024, "trace exceeds EVM depth");
        if item["error"].as_str().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        let to = target(item);
        if item["type"] == "CALL" && (to == pool || Some(to.as_str()) == amm) {
            found = true;
            visit(item, to == pool)?;
        }
        if let Some(calls) = item["calls"].as_array() {
            stack.extend(calls.iter().rev().map(|c| (c, depth + 1)));
        }
    }
    Ok(found)
}
fn candidates(input: &str) -> Result<Vec<(Value, Value)>> {
    let bytes = unhex(input)?;
    let mut list = vec![];
    if bytes.starts_with(&[0xfc, 0xcc, 0xb8, 0x33]) || bytes.starts_with(&[0xe2, 0xb2, 0x87, 0x25])
    {
        let seeded = bytes.starts_with(&[0xe2, 0xb2, 0x87, 0x25]);
        let w = &bytes[4..];
        let ix = if seeded { 32 } else { 0 };
        let off = ethabi::Uint::from_big_endian(w.get(ix..ix + 32).context("relay offset")?);
        ensure!(off <= w.len().into(), "relay offset");
        let mut head = vec![0; 32];
        head[31] = 32;
        head.extend_from_slice(&w[off.as_usize()..]);
        let spec = json!({"type":"tuple[]","components":[{"type":"bytes"},{"type":"bytes"},{"type":"bytes[]"}]});
        for entry in abi::parameters(&[spec], &head)?[0]
            .as_array()
            .context("relay calls")?
        {
            list.push((entry[0].clone(), entry[2].clone()));
        }
    } else {
        for (i, v) in bytes.windows(4).enumerate() {
            if v == SETTLE
                && let Ok(items) = tuple(&bytes[i + 4..])
            {
                list.push((items[0].clone(), items[2].clone()));
            }
        }
    }
    Ok(list)
}
pub fn scan(
    rpc: &mut Rpc,
    range: std::ops::RangeInclusive<i64>,
    bounds: (&str, &str),
    pool: &str,
    amm: Option<&str>,
    logs: &[Value],
    require: bool,
) -> Result<Vec<Value>> {
    let mut anchors = BTreeMap::new();
    let mut traces: BTreeMap<String, Value> = BTreeMap::new();
    let mut ids = BTreeSet::new();
    for l in logs {
        let id = l["transactionHash"].as_str().context("tx hash")?.to_owned();
        ids.insert(id.clone());
        anchors.insert(
            id,
            (
                abi::quantity(&l["blockNumber"])? as i64,
                l["blockHash"].clone(),
            ),
        );
    }
    if require {
        let end = *range.end();
        let mut parent = bounds.0.to_owned();
        for h in range {
            let block = rpc.block(h)?;
            ensure!(
                block["parentHash"] == parent && (h != end || block["hash"] == bounds.1),
                "Block changed during trace discovery"
            );
            parent = block["hash"]
                .as_str()
                .context("missing block hash")?
                .to_owned();
            let txs = block["transactions"]
                .as_array()
                .context("block transactions")?;
            let result = rpc.call(
                "debug_traceBlockByNumber",
                json!([format!("0x{h:x}"),{"tracer":"callTracer","timeout":"15s"}]),
            )?;
            let rows = result.as_array().context("block trace array")?;
            ensure!(rows.len() == txs.len(), "incomplete block trace");
            for (tx, item) in txs.iter().zip(rows) {
                let id = tx.as_str().context("invalid txid")?;
                let trace = &item["result"];
                ensure!(
                    item["error"].is_null()
                        && matches!(trace["type"].as_str(), Some("CALL" | "CREATE" | "CREATE2"))
                        && (item["txHash"].is_null() || item["txHash"] == *tx),
                    "invalid block trace"
                );
                if ids.contains(id) || inspect(trace, pool, amm, |_, _| Ok(()))? {
                    ids.insert(id.into());
                    anchors.insert(id.into(), (h, block["hash"].clone()));
                    traces.insert(id.into(), trace.clone());
                }
            }
        }
    }
    let mut out = vec![];
    for id in ids {
        let (h, bh) = &anchors[&id];
        let tx = rpc.call("eth_getTransactionByHash", json!([id]))?;
        ensure!(tx["blockHash"] == *bh, "settlement tx changed block");
        let to = target(&tx);
        let direct = to == pool;
        let mut records = vec![];
        let mut traced = false;
        if require || !direct {
            let res = (|| -> Result<()> {
                let trace = if let Some(trace) = traces.remove(&id) {
                    trace
                } else {
                    rpc.call(
                        "debug_traceTransaction",
                        json!([id,{"tracer":"callTracer","timeout":"15s"}]),
                    )?
                };
                ensure!(
                    trace["input"] == tx["input"]
                        && if tx["to"].is_null() {
                            matches!(trace["type"].as_str(), Some("CREATE" | "CREATE2"))
                        } else {
                            target(&trace) == to && trace["type"] == "CALL"
                        },
                    "invalid trace root"
                );
                inspect(&trace, pool, amm, |c, is_pool| {
                    if let Some(input) = c["input"].as_str()
                        && let Some(v) = parse_call(
                            input,
                            c["output"].as_str(),
                            is_pool,
                            records.len(),
                            "successful-call-trace",
                        )?
                    {
                        records.push(v);
                    }
                    Ok(())
                })?;
                Ok(())
            })();
            if res.is_ok() {
                traced = true;
            } else {
                records.clear();
                if require {
                    bail!("required protocol call trace unavailable")
                }
            }
        }
        if !traced {
            let input = tx["input"].as_str().context("transaction input")?;
            if direct || Some(to.as_str()) == amm {
                if let Some(c) = parse_call(input, None, direct, 0, "direct-pool-call")? {
                    records.push(c);
                }
            } else {
                for (v, m) in candidates(input).unwrap_or_default() {
                    records.push(interpret(
                        &v,
                        &m,
                        input,
                        "unconfirmed-calldata",
                        records.len(),
                    ));
                }
            }
        }
        if !records.is_empty() {
            out.push(json!({"id":id,"height":h,"hash":bh,"calls":records}));
        }
    }
    Ok(out)
}
