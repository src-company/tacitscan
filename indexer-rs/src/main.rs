mod abi;
mod amm;
mod decode;
mod evm;
mod handlers;
mod legacy;
mod settlements;
mod source;
mod store;
mod validate;
mod walker;
mod witness;
mod workers;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, BufRead, Read},
    path::Path,
};

fn load(path: &Path) -> Result<Value> {
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(File::open(path)?).read_to_end(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}
fn decoded(data: &[u8]) -> Value {
    match decode::decode(data) {
        Ok(e) => {
            json!({"opcode":e.opcode,"fields":e.fields,"asset":e.asset,"commitments":e.commitments,"modern":e.modern})
        }
        Err(e) => json!({"error":e.to_string()}),
    }
}
fn inspect(tx: &Value) -> Result<Vec<Value>> {
    let mut rows = vec![];
    for (i, v) in tx["vin"]
        .as_array()
        .context("missing vin")?
        .iter()
        .enumerate()
    {
        if v["is_coinbase"] == true {
            continue;
        }
        let Some(s) = v["witness"][1].as_str() else {
            continue;
        };
        let Ok(script) = hex::decode(s) else { continue };
        let Some(payload) = witness::payload(&script) else {
            continue;
        };
        if i > 0 && !matches!(payload.first(), Some(0x6c..=0x6e)) {
            continue;
        }
        rows.push(json!({"txid":tx["txid"],"input":i,"rawScript":s,"rawPayload":hex::encode(&payload),"result":decoded(&payload)}));
    }
    Ok(rows)
}
fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("jobs") => workers::run(
            &args.next().context("job name required")?,
            args.next().as_deref() == Some("--once"),
        )?,
        Some("event") => {
            for line in io::stdin().lock().lines() {
                let item: Value = serde_json::from_str(&line?)?;
                println!(
                    "{}",
                    abi::decode_event(
                        item["contract"].as_str().context("contract name")?,
                        &item["log"]
                    )
                );
            }
        }
        Some("evm") => evm::run(
            args.next().context("chain ID required")?.parse()?,
            args.next().map(|s| s.parse()).transpose()?,
        )?,
        Some("walk") => walker::walk(args.next().map(|v| v.parse()).transpose()?)?,
        Some("replay") => store::replay(&args.collect::<Vec<_>>())?,
        Some("migrate") => store::migrate(
            &mut store::connect()?,
            Path::new(&args.next().context("migration directory required")?),
        )?,
        Some("decode") => {
            for line in io::stdin().lock().lines() {
                println!("{}", decoded(&hex::decode(line?)?));
            }
        }
        Some("inspect") => {
            for path in args {
                let b = load(Path::new(&path))?;
                for tx in b["txs"].as_array().context("missing txs")? {
                    for row in inspect(tx)? {
                        println!("{row}");
                    }
                }
            }
        }
        _ => bail!("expected decode (hex lines on stdin) or inspect BLOCK.gz ..."),
    }
    Ok(())
}
