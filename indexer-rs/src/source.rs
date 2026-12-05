use crate::node_key::NodeKey;
use anyhow::{Context, Result, anyhow, bail, ensure};
use reqwest::{
    Url,
    blocking::{Client, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

pub fn setting(name: &str, default: i32, min: i32) -> Result<i32> {
    let v = env::var(name).map_or(Ok(default), |s| s.parse())?;
    ensure!(v >= min, "invalid {name}");
    Ok(v)
}
fn urls(s: String) -> Vec<String> {
    s.split(',')
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}
type Quotas = Arc<Mutex<HashMap<(String, Option<String>), Instant>>>;
#[derive(Clone)]
pub struct Source {
    pub network: String,
    client: Client,
    node: Option<(NodeKey, Client)>,
    rpcs: Vec<String>,
    esploras: Vec<(String, Option<String>)>,
    quotas: Quotas,
    turn: Arc<std::sync::atomic::AtomicUsize>,
    pages: Option<(String, usize, Vec<Option<Vec<Value>>>)>,
}
impl Source {
    pub fn new() -> Result<Self> {
        let network = env::var("BITCOIN_NETWORK").unwrap_or("mainnet".into());
        ensure!(
            matches!(network.as_str(), "mainnet" | "signet"),
            "invalid Bitcoin network"
        );
        let main = network == "mainnet";
        let primary = env::var("ESPLORA_URL").unwrap_or_else(|_| {
            if main {
                "https://mempool.space/api".into()
            } else {
                "https://mempool.space/signet/api".into()
            }
        });
        let fallback = env::var("ESPLORA_FALLBACK_URL").unwrap_or_default();
        let public = main
            && primary.trim_end_matches('/') == "https://mempool.space/api"
            && matches!(
                fallback.trim_end_matches('/'),
                "" | "https://blockstream.info/api"
            );
        let mirrors = env::var("ESPLORA_MIRROR_URLS").unwrap_or(
            if public {
                "https://mempool.emzy.de/api,https://mempool.bitaroo.net/api"
            } else {
                ""
            }
            .into(),
        );
        let raw = env::var("BITCOIN_RPC_URL").unwrap_or_default();
        let rpcs = if matches!(raw.trim().to_ascii_lowercase().as_str(), "none" | "off") {
            vec![]
        } else if raw.trim().is_empty() && main {
            vec!["https://bitcoin-rpc.publicnode.com".into()]
        } else {
            urls(raw)
        };
        let mut esploras = vec![];
        if let Ok(key) = env::var("MAESTRO_API_KEY")
            && !key.is_empty()
            && (main || env::var_os("MAESTRO_URL").is_some())
        {
            esploras.push((
                env::var("MAESTRO_URL")
                    .unwrap_or("https://xbt-mainnet.gomaestro-api.org/v0".into()),
                Some(key),
            ));
        }
        for url in urls(format!("{primary},{fallback},{mirrors}")) {
            if !esploras.iter().any(|(s, _)| s == &url) {
                esploras.push((url, None));
            }
        }
        let ethereum = env::var("RPC_ETH")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| env::var("EVM_RPC_URL_1").ok())
            .unwrap_or_default();
        let node_key = NodeKey::configured(
            env::var("ESPLORA_URL").ok().as_deref(),
            env::var("ESPLORA_KEY").ok().as_deref(),
            &ethereum,
        )?;
        let client = || {
            Client::builder()
                .user_agent("tacitscan-indexer/0.1")
                .timeout(Duration::from_secs(20))
        };
        let node = match node_key {
            Some(key) => Some((
                key,
                client()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()?,
            )),
            None => None,
        };
        Ok(Self {
            network,
            client: client().build()?,
            node,
            rpcs,
            esploras,
            quotas: {
                static SHARED: std::sync::LazyLock<Quotas> =
                    std::sync::LazyLock::new(Default::default);
                SHARED.clone()
            },
            turn: Default::default(),
            pages: None,
        })
    }
    fn get(&self, endpoint: &(String, Option<String>), path: &str) -> Result<Response> {
        ensure!(
            !self
                .quotas
                .lock()
                .unwrap()
                .get(endpoint)
                .is_some_and(|t| *t > Instant::now()),
            "upstream cooling down"
        );
        let url =
            Url::parse(&format!("{}{path}", endpoint.0)).context("Invalid Esplora endpoint")?;
        let keyed = self
            .node
            .as_ref()
            .and_then(|(key, client)| key.header(&url).map(|header| (client, header)));
        let mut req = match keyed {
            Some((client, key)) => client.get(url).header("x-tacit-key", key),
            None => self.client.get(url),
        };
        if let Some(key) = &endpoint.1 {
            req = req.header("api-key", key);
        }
        let resp = req.send().map_err(|e| e.without_url())?;
        ensure!(!resp.status().is_redirection(), "Esplora redirect refused");
        if resp.status().as_u16() == 429 {
            let wait = resp
                .headers()
                .get("retry-after")
                .and_then(|h| h.to_str().ok())
                .and_then(|v| {
                    v.parse().ok().map(Duration::from_secs).or_else(|| {
                        httpdate::parse_http_date(v)
                            .ok()?
                            .duration_since(SystemTime::now())
                            .ok()
                    })
                })
                .filter(|d| !d.is_zero())
                .unwrap_or(Duration::from_secs(15));
            let until = Instant::now() + wait.min(Duration::from_secs(86400));
            let mut m = self.quotas.lock().unwrap();
            let e = m.entry(endpoint.clone()).or_insert(until);
            *e = (*e).max(until);
            bail!("HTTP 429");
        }
        Ok(resp.error_for_status().map_err(|e| e.without_url())?)
    }
    fn get_value<T>(&self, path: &str, read: impl Fn(Response) -> Result<T>) -> Result<T> {
        let mut last = anyhow!("no Esplora endpoints");
        for u in &self.esploras {
            match self.get(u, path).and_then(&read) {
                Ok(x) => return Ok(x),
                Err(e) => last = e,
            }
        }
        Err(last)
    }
    fn rpc_at(&self, url: &str, method: &str, params: &Value) -> Result<Value> {
        let result: Value = self
            .client
            .post(url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
            .send()
            .and_then(Response::error_for_status)
            .map_err(|e| e.without_url())?
            .json()?;
        ensure!(
            result["error"].is_null() && !result["result"].is_null(),
            "{method} unavailable"
        );
        Ok(result["result"].clone())
    }
    fn rpc(&mut self, method: &str, params: Value) -> Result<Value> {
        let start = self.turn.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        for i in 0..self.rpcs.len() {
            if let Ok(v) = self.rpc_at(&self.rpcs[(start + i) % self.rpcs.len()], method, &params) {
                return Ok(v);
            }
        }
        bail!("{method} unavailable")
    }
    pub fn tip(&self, needed: i32) -> Result<i32> {
        let mut best = None;
        for result in self
            .rpcs
            .iter()
            .map(|url| {
                self.rpc_at(url, "getblockcount", &json!([]))
                    .ok()?
                    .as_i64()?
                    .try_into()
                    .ok()
            })
            .chain(self.esploras.iter().map(|u| {
                self.get(u, "/blocks/tip/height")
                    .ok()?
                    .text()
                    .ok()?
                    .trim()
                    .parse::<i32>()
                    .ok()
            }))
        {
            if let Some(h) = result.filter(|h| *h >= 0) {
                if h >= needed {
                    return Ok(h);
                }
                best = Some(best.unwrap_or(0).max(h));
            }
        }
        best.context("no valid Bitcoin tip")
    }
    pub fn hash(&mut self, height: i32) -> Result<String> {
        if let Ok(v) = self.rpc("getblockhash", json!([height]))
            && let Some(s) = v.as_str().filter(|s| valid_id(s))
        {
            return Ok(s.into());
        }
        self.get_value(&format!("/block-height/{height}"), |r| {
            let h = r.text()?.trim().to_owned();
            ensure!(valid_id(&h), "invalid block hash");
            Ok(h)
        })
    }
    pub fn for_mempool(&self) -> Self {
        let mut s = self.clone();
        let primary = std::env::var("ESPLORA_URL").unwrap_or_else(|_| {
            if self.network == "mainnet" {
                "https://mempool.space/api".into()
            } else {
                "https://mempool.space/signet/api".into()
            }
        });
        let fallback = std::env::var("ESPLORA_FALLBACK_URL").unwrap_or_default();
        s.esploras = urls(format!("{primary},{fallback}"))
            .into_iter()
            .map(|u| (u, None))
            .collect();
        s.pages = None;
        s
    }
    pub fn mempool(&mut self) -> Result<Vec<String>> {
        let list = self
            .rpc("getrawmempool", json!([false]))
            .or_else(|_| self.get_value("/mempool/txids", |r| Ok(r.json()?)))?;
        list.as_array()
            .context("invalid mempool")?
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| valid_id(s))
                    .map(str::to_string)
                    .context("invalid txid")
            })
            .collect()
    }
    pub fn mempool_tx(&mut self, id: &str) -> Result<Value> {
        ensure!(valid_id(id), "invalid txid");
        if let Ok(tx) = self.rpc("getrawtransaction", json!([id, 2]))
            && tx["txid"] == id
        {
            let time = tx["blocktime"].as_u64().unwrap_or_else(|| {
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs()
            });
            return rpc_tx(
                &tx,
                &json!({"height":0,"hash":tx["blockhash"].as_str().unwrap_or(""),"time":time}),
            );
        }
        self.tx(id)
    }
    pub fn tx(&self, id: &str) -> Result<Value> {
        ensure!(valid_id(id), "invalid txid");
        self.get_value(&format!("/tx/{id}"), |r| {
            let tx: Value = r.json()?;
            ensure!(tx["txid"] == id, "wrong txid");
            Ok(tx)
        })
    }
    pub fn fetch_block(&mut self, height: i32) -> Result<Value> {
        let hash = self.hash(height)?;
        if let Ok(v) = self.rpc("getblock", json!([hash, 2]))
            && v["hash"] == hash
            && v["height"] == height
        {
            let txs = v["tx"]
                .as_array()
                .context("invalid RPC block")?
                .iter()
                .map(|tx| rpc_tx(tx, &v))
                .collect::<Result<Vec<_>>>()?;
            ensure!(
                !txs.is_empty() && v["nTx"] == txs.len(),
                "incomplete RPC block"
            );
            return Ok(
                json!({"hash":hash,"height":height,"timestamp":v["time"],"previousblockhash":v["previousblockhash"],"tx_count":txs.len(),"txs":txs}),
            );
        }
        let data: Value = self.get_value(&format!("/block/{hash}"), |r| Ok(r.json()?))?;
        let n = usize::try_from(data["tx_count"].as_u64().context("missing tx_count")?)?;
        ensure!(
            n > 0 && data["id"] == hash && data["height"] == height,
            "invalid Esplora header"
        );
        if !self
            .pages
            .as_ref()
            .is_some_and(|(id, count, _)| id == &hash && *count == n)
        {
            self.pages = Some((hash.clone(), n, vec![None; n.div_ceil(25)]));
        }
        let missing: Vec<usize> = self
            .pages
            .as_ref()
            .unwrap()
            .2
            .iter()
            .enumerate()
            .filter_map(|(i, p)| p.is_none().then_some(i))
            .collect();
        for batch in missing.chunks(8) {
            let source = &*self;
            let results = std::thread::scope(|scope| {
                let mut jobs = vec![];
                for &page in batch {
                    let off = page * 25;
                    let path = format!("/block/{hash}/txs/{off}");
                    jobs.push(scope.spawn(move || -> Result<Vec<Value>> {
                        let txs: Vec<Value> = source.get_value(&path, |r| Ok(r.json()?))?;
                        ensure!(txs.len() == (n - off).min(25), "incomplete page at {off}");
                        Ok(txs)
                    }));
                }
                jobs.into_iter()
                    .map(|job| {
                        job.join()
                            .unwrap_or_else(|_| Err(anyhow!("block page task stopped")))
                    })
                    .collect::<Vec<_>>()
            });
            let mut failure = None;
            for (&page, v) in batch.iter().zip(results) {
                match v {
                    Ok(txs) => self.pages.as_mut().unwrap().2[page] = Some(txs),
                    Err(e) => failure = Some(e),
                }
            }
            if let Some(e) = failure {
                return Err(e);
            }
        }
        let txs: Vec<_> = self
            .pages
            .take()
            .unwrap()
            .2
            .into_iter()
            .flatten()
            .flatten()
            .collect();
        Ok(
            json!({"hash":hash,"height":height,"timestamp":data["timestamp"],"previousblockhash":data["previousblockhash"],"tx_count":n,"txs":txs}),
        )
    }
}
fn valid_id(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn rpc_tx(tx: &Value, b: &Value) -> Result<Value> {
    let mut vin = vec![];
    let mut vout = vec![];
    for i in tx["vin"].as_array().context("invalid vin")? {
        let mut v = json!({"txid":i["txid"].as_str().unwrap_or(""),"vout":i["vout"].as_u64().unwrap_or(0),"prevout":null,"scriptsig":i["scriptSig"]["hex"].as_str().unwrap_or(""),"scriptsig_asm":i["scriptSig"]["asm"].as_str().unwrap_or(""),"is_coinbase":i["coinbase"].is_string(),"sequence":i["sequence"].as_u64().unwrap_or(0)});
        if let Some(w) = i.get("txinwitness") {
            v["witness"] = w.clone();
        }
        vin.push(v);
    }
    for o in tx["vout"].as_array().context("invalid vout")? {
        let s = &o["scriptPubKey"];
        let mut v = json!({"scriptpubkey":s["hex"],"scriptpubkey_asm":s["asm"],"scriptpubkey_type":s["type"],"value":(o["value"].as_f64().context("invalid BTC amount")?*1e8).round() as i64});
        if let Some(a) = s["address"].as_str().or_else(|| s["addresses"][0].as_str()) {
            v["scriptpubkey_address"] = json!(a);
        }
        vout.push(v);
    }
    Ok(
        json!({"txid":tx["txid"],"version":tx["version"],"locktime":tx["locktime"],"size":tx["size"],"weight":tx["weight"],"fee":null,"vin":vin,"vout":vout,"status":{"confirmed":true,"block_height":b["height"],"block_hash":b["hash"],"block_time":b["time"]}}),
    )
}
