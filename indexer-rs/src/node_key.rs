// Mirrors runtime/node-key.mjs for native Bitcoin requests.
use anyhow::{Context, Result};
use reqwest::{Url, header::HeaderValue};

#[derive(Clone)]
pub struct NodeKey {
    prefix: String,
    value: HeaderValue,
}

impl NodeKey {
    pub fn configured(
        base: Option<&str>,
        explicit: Option<&str>,
        ethereum: &str,
    ) -> Result<Option<Self>> {
        let Some(node) = base.and_then(|s| Url::parse(s).ok()) else {
            return Ok(None);
        };
        if node.scheme() != "https" || node.path().starts_with("/k/") {
            return Ok(None);
        }
        let key = explicit
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                ethereum
                    .split(',')
                    .filter_map(|s| Url::parse(s.trim()).ok())
                    .find_map(|rpc| {
                        if rpc.origin() != node.origin() {
                            return None;
                        }
                        let (key, _) = rpc.path().strip_prefix("/k/")?.split_once('/')?;
                        (!key.is_empty()).then(|| key.to_owned())
                    })
            });
        let Some(key) = key else { return Ok(None) };
        let mut value = HeaderValue::from_str(&key).context("Invalid Esplora node key header")?;
        value.set_sensitive(true);
        Ok(Some(Self {
            prefix: format!("{}/", node.as_str().trim_end_matches('/')),
            value,
        }))
    }

    pub fn header(&self, url: &Url) -> Option<HeaderValue> {
        url.as_str()
            .starts_with(&self.prefix)
            .then(|| self.value.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_the_key_to_the_configured_https_node_and_path() {
        let base = "https://node.example/btc/api/";
        let eth = "invalid,https://public.example/k/wrong/eth,https://node.example/k/derived/eth";
        for (explicit, expected) in [(None, "derived"), (Some(" own "), "own")] {
            let key = NodeKey::configured(Some(base), explicit, eth)
                .unwrap()
                .unwrap();
            let value = key
                .header(&Url::parse(&format!("{base}blocks/tip/height")).unwrap())
                .unwrap();
            assert_eq!(value, expected);
            assert!(value.is_sensitive());
            for other in [
                "https://node.example.evil/btc/api/tip",
                "https://node.example:8443/btc/api/tip",
                "https://node.example/btc/apix/tip",
                "https://node.example/btc/api/../../eth",
                "http://node.example/btc/api/tip",
            ] {
                assert!(key.header(&Url::parse(other).unwrap()).is_none());
            }
        }
        for base in [
            None,
            Some("http://node.example/btc/api"),
            Some("https://node.example/k/path/api"),
        ] {
            assert!(
                NodeKey::configured(base, Some("own"), eth)
                    .unwrap()
                    .is_none()
            );
        }
        assert!(
            NodeKey::configured(Some(base), None, "https://other.example/k/no/eth")
                .unwrap()
                .is_none()
        );
    }
}
