// The event and call layouts are shared with the production indexer so updating
// a deployment or its ABI does not require maintaining a second contract list.
use anyhow::{Context, Result, bail, ensure};
use ethabi::{
    ParamType, Token,
    ethereum_types::{H160, U256},
};
use serde_json::{Value, json};
use std::sync::LazyLock;
use tiny_keccak::{Hasher, Keccak};

pub static EVENTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../indexer/src/vendor/evm-events.json")).unwrap()
});
pub static DEPLOYMENTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../indexer/src/vendor/deployments.json")).unwrap()
});
pub static POOL: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../indexer/src/vendor/public-pool.json")).unwrap()
});
pub static AMM: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../indexer/src/vendor/public-amm.json")).unwrap()
});
pub static PUBLIC_VALUES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../indexer/src/vendor/public-values.json")).unwrap()
});
pub fn hash(bytes: &[u8]) -> [u8; 32] {
    let mut k = Keccak::v256();
    k.update(bytes);
    let mut out = [0; 32];
    k.finalize(&mut out);
    out
}
pub fn hex0(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}
pub fn unhex(s: &str) -> Result<Vec<u8>> {
    Ok(hex::decode(
        s.strip_prefix("0x").context("expected hex prefix")?,
    )?)
}
pub fn quantity(s: &Value) -> Result<u64> {
    Ok(u64::from_str_radix(
        s.as_str()
            .context("missing hex quantity")?
            .strip_prefix("0x")
            .context("invalid quantity")?,
        16,
    )?)
}
fn checksum(address: H160) -> String {
    let lower = hex::encode(address.as_bytes());
    let digest = hash(lower.as_bytes());
    let mut out = "0x".to_owned();
    for (i, c) in lower.char_indices() {
        let n = if i % 2 == 0 {
            digest[i / 2] >> 4
        } else {
            digest[i / 2] & 15
        };
        out.push(if n >= 8 { c.to_ascii_uppercase() } else { c })
    }
    out
}
fn param(v: &Value) -> Result<ParamType> {
    let ty = v["type"].as_str().context("ABI type")?;
    if let Some(i) = ty.rfind('[') {
        let mut inner = v.clone();
        inner["type"] = json!(&ty[..i]);
        let base = Box::new(param(&inner)?);
        let count = ty[i + 1..].strip_suffix(']').context("array type")?;
        return Ok(if count.is_empty() {
            ParamType::Array(base)
        } else {
            ParamType::FixedArray(base, count.parse()?)
        });
    }
    if ty == "tuple" {
        return Ok(ParamType::Tuple(
            v["components"]
                .as_array()
                .context("tuple components")?
                .iter()
                .map(param)
                .collect::<Result<_>>()?,
        ));
    }
    Ok(ethabi::param_type::Reader::read(ty)?)
}
pub fn signature(v: &Value) -> Result<[u8; 32]> {
    let args = v["inputs"]
        .as_array()
        .context("ABI inputs")?
        .iter()
        .map(|v| Ok(param(v)?.to_string()))
        .collect::<Result<Vec<_>>>()?;
    Ok(hash(
        format!(
            "{}({})",
            v["name"].as_str().context("ABI name")?,
            args.join(",")
        )
        .as_bytes(),
    ))
}
fn value(token: Token, abi: &Value) -> Result<Value> {
    let ty = abi["type"].as_str().context("ABI type")?;
    Ok(match token {
        Token::Address(v) => json!(checksum(v)),
        Token::Bytes(v) | Token::FixedBytes(v) => json!(hex0(&v)),
        Token::String(v) => json!(v),
        Token::Bool(v) => json!(v),
        Token::Array(v) | Token::FixedArray(v) => {
            let mut elem = abi.clone();
            elem["type"] = json!(ty.split_at(ty.rfind('[').context("ABI array")?).0);
            json!(
                v.into_iter()
                    .map(|x| value(x, &elem))
                    .collect::<Result<Vec<_>>>()?
            )
        }
        Token::Tuple(v) => named(abi["components"].as_array().context("tuple")?, v)?,
        Token::Int(v) | Token::Uint(v) => {
            let signed = ty.starts_with("int");
            let bits = ty
                .trim_start_matches(['u', 'i', 'n', 't'])
                .parse::<usize>()
                .unwrap_or(256);
            let negative = signed && v.bit(bits - 1);
            let magnitude = if negative {
                let mask = if bits == 256 {
                    U256::MAX
                } else {
                    (U256::one() << bits) - 1
                };
                ((!v) & mask) + 1
            } else {
                v
            };
            if bits <= 48 {
                let n = magnitude.low_u64() as i64;
                json!(if negative { -n } else { n })
            } else {
                json!(format!("{}{}", if negative { "-" } else { "" }, magnitude))
            }
        }
    })
}
fn named(abi: &[Value], tokens: Vec<Token>) -> Result<Value> {
    ensure!(abi.len() == tokens.len(), "ABI arity");
    let items = abi
        .iter()
        .zip(tokens)
        .map(|(a, t)| value(t, a))
        .collect::<Result<Vec<_>>>()?;
    if abi
        .iter()
        .any(|p| p["name"].as_str().unwrap_or("").is_empty())
    {
        Ok(json!(items))
    } else {
        Ok(Value::Object(
            abi.iter()
                .zip(items)
                .map(|(a, v)| (a["name"].as_str().unwrap().into(), v))
                .collect(),
        ))
    }
}
pub fn parameters(abi: &[Value], wire: &[u8]) -> Result<Vec<Value>> {
    let types = abi.iter().map(param).collect::<Result<Vec<_>>>()?;
    ethabi::decode(&types, wire)?
        .into_iter()
        .zip(abi)
        .map(|(v, a)| value(v, a))
        .collect()
}
pub fn method<'a>(abi: &'a Value, wire: &[u8]) -> Result<(&'a Value, Value)> {
    for f in abi.as_array().context("function ABI")? {
        if wire.starts_with(&signature(f)?[..4]) {
            let args = f["inputs"].as_array().unwrap();
            let types = args.iter().map(param).collect::<Result<Vec<_>>>()?;
            return Ok((f, named(args, ethabi::decode(&types, &wire[4..])?)?));
        }
    }
    bail!("unknown method")
}
fn event(name: &str, log: &Value) -> Result<Value> {
    let topics = log["topics"].as_array().context("log topics")?;
    let data = unhex(log["data"].as_str().context("event data")?)?;
    for e in EVENTS[name].as_array().context("unknown deployment")? {
        if topics.first() != Some(&json!(hex0(&signature(e)?))) {
            continue;
        }
        let inputs = e["inputs"].as_array().unwrap();
        let unindexed = inputs
            .iter()
            .filter(|a| a["indexed"] != true)
            .cloned()
            .collect::<Vec<_>>();
        let mut decoded = parameters(&unindexed, &data)?.into_iter();
        let mut indexed = topics.iter().skip(1);
        let mut args = vec![];
        for a in inputs {
            if a["indexed"] == true {
                let raw = unhex(
                    indexed
                        .next()
                        .and_then(Value::as_str)
                        .context("missing indexed topic")?,
                )?;
                ensure!(raw.len() == 32, "invalid indexed topic");
                args.push(match param(a)? {
                    ParamType::String
                    | ParamType::Bytes
                    | ParamType::Array(_)
                    | ParamType::FixedArray(_, _)
                    | ParamType::Tuple(_) => json!(hex0(&raw)),
                    _ => parameters(std::slice::from_ref(a), &raw)?.remove(0),
                });
            } else {
                args.push(decoded.next().context("missing event value")?);
            }
        }
        let fields: Value = if inputs
            .iter()
            .any(|a| a["name"].as_str().unwrap_or("").is_empty())
        {
            Value::Array(args)
        } else {
            Value::Object(
                inputs
                    .iter()
                    .zip(args)
                    .map(|(a, v)| (a["name"].as_str().unwrap().into(), v))
                    .collect(),
            )
        };
        return Ok(json!({"eventName":e["name"],"args":fields}));
    }
    bail!("unknown topic")
}
fn json_safe(v: &mut Value) {
    match v {
        Value::Object(o) => {
            o.remove("payload");
            for x in o.values_mut() {
                json_safe(x)
            }
        }
        Value::Array(a) => {
            for x in a {
                json_safe(x)
            }
        }
        _ => {}
    }
}
pub fn decode_event(name: &str, log: &Value) -> Value {
    event(name, log)
        .map(|mut result| {
            json_safe(&mut result["args"]);
            result
        })
        .unwrap_or_else(
            |_| json!({"eventName":"Unknown","args":{"topics":log["topics"],"data":log["data"]}}),
        )
}
