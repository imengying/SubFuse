//! URI / Base64 分享链接渲染器（v2rayN、Shadowrocket、通用 Base64）。

use crate::ir::{NodeIR, Transport};
use crate::resolve::PlanResponse;
use crate::util::{b64_encode_std, b64_encode_url, percent_encode};
use serde_json::json;

fn query_pair(pairs: &mut Vec<(String, String)>, key: &str, value: &str) {
    if !value.is_empty() {
        pairs.push((key.to_string(), value.to_string()));
    }
}

fn transport_params(t: &Transport, pairs: &mut Vec<(String, String)>) {
    let net = t.network();
    if net != "tcp" {
        query_pair(pairs, "type", net);
    }
    match net {
        "ws" => {
            query_pair(pairs, "path", &t.ws_path);
            query_pair(pairs, "host", &t.ws_host);
        }
        "grpc" => {
            query_pair(pairs, "serviceName", &t.grpc_service_name);
        }
        "h2" => {
            query_pair(pairs, "path", &t.h2_path);
            query_pair(pairs, "host", &t.h2_host.join(","));
        }
        "http" => {
            query_pair(pairs, "path", &t.http_path.join(","));
        }
        _ => {}
    }
}

fn tls_params(n: &NodeIR, pairs: &mut Vec<(String, String)>) {
    if n.tls.is_reality() {
        pairs.push(("security".into(), "reality".into()));
        query_pair(pairs, "pbk", &n.tls.reality_public_key);
        query_pair(pairs, "sid", &n.tls.reality_short_id);
        query_pair(pairs, "spx", &n.tls.reality_spider_x);
        query_pair(pairs, "sni", &n.tls.sni);
        query_pair(pairs, "fp", &n.tls.fingerprint);
    } else if n.tls.enabled {
        pairs.push(("security".into(), "tls".into()));
        query_pair(pairs, "sni", &n.tls.sni);
        query_pair(pairs, "fp", &n.tls.fingerprint);
    }
    if !n.tls.alpn.is_empty() {
        pairs.push(("alpn".into(), n.tls.alpn.join(",")));
    }
    if n.tls.skip_cert_verify {
        pairs.push(("insecure".into(), "1".into()));
    }
}

fn build_query(pairs: &[(String, String)]) -> String {
    if pairs.is_empty() {
        return String::new();
    }
    let joined: Vec<String> = pairs
        .iter()
        .map(|(k, v)| format!("{k}={}", percent_encode_component(v)))
        .collect();
    format!("?{}", joined.join("&"))
}

fn percent_encode_component(s: &str) -> String {
    // query 值只转义必要字符，保持可读性
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' | b',' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 单个节点 → 分享链接；不支持时返回 None。
pub fn share_link(n: &NodeIR) -> Option<String> {
    let name = percent_encode(&n.name);
    let host = if n.server.contains(':') && !n.server.starts_with('[') {
        format!("[{}]", n.server)
    } else {
        n.server.clone()
    };
    let mut pairs: Vec<(String, String)> = Vec::new();
    match n.protocol.as_str() {
        "vless" => {
            pairs.push(("encryption".into(), if n.encryption.is_empty() { "none".into() } else { n.encryption.clone() }));
            transport_params(&n.transport, &mut pairs);
            tls_params(n, &mut pairs);
            query_pair(&mut pairs, "flow", &n.flow);
            query_pair(&mut pairs, "packetEncoding", &n.packet_encoding);
            Some(format!(
                "vless://{}@{}:{}{}#{}",
                percent_encode(&n.uuid),
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "trojan" => {
            transport_params(&n.transport, &mut pairs);
            tls_params(n, &mut pairs);
            Some(format!(
                "trojan://{}@{}:{}{}#{}",
                percent_encode(&n.password),
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "vmess" => {
            let net = n.transport.network();
            let json = json!({
                "v": "2",
                "ps": n.name,
                "add": n.server,
                "port": n.port.to_string(),
                "id": n.uuid,
                "aid": n.alter_id.unwrap_or(0).to_string(),
                "scy": if n.cipher.is_empty() { "auto" } else { &n.cipher },
                "net": if net == "tcp" { "tcp" } else { net },
                "type": "none",
                "host": match net {
                    "ws" => n.transport.ws_host.clone(),
                    _ => String::new(),
                },
                "path": match net {
                    "ws" => n.transport.ws_path.clone(),
                    "grpc" => n.transport.grpc_service_name.clone(),
                    _ => String::new(),
                },
                "tls": if n.tls.enabled || n.tls.is_reality() { "tls" } else { "" },
                "sni": n.tls.sni,
                "alpn": n.tls.alpn.join(","),
                "fp": n.tls.fingerprint,
            });
            let encoded = b64_encode_std(json.to_string().as_bytes());
            Some(format!("vmess://{encoded}"))
        }
        "ss" => {
            let mut info = format!("{}:{}", n.cipher, n.password);
            if !n.plugin.is_empty() {
                let mut plugin = n.plugin.clone();
                for (k, v) in &n.plugin_opts {
                    plugin.push(';');
                    if v == "true" {
                        plugin.push_str(k);
                    } else {
                        plugin.push_str(&format!("{k}={v}"));
                    }
                }
                pairs.push(("plugin".into(), plugin));
            }
            let userinfo = b64_encode_url(info.as_bytes());
            info.clear();
            Some(format!(
                "ss://{}@{}:{}{}#{}",
                userinfo,
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "hysteria2" => {
            query_pair(&mut pairs, "sni", &n.tls.sni);
            query_pair(&mut pairs, "obfs", &n.obfs);
            query_pair(&mut pairs, "obfs-password", &n.obfs_password);
            query_pair(&mut pairs, "up", &n.up);
            query_pair(&mut pairs, "down", &n.down);
            query_pair(&mut pairs, "ports", &n.ports);
            if n.tls.skip_cert_verify {
                pairs.push(("insecure".into(), "1".into()));
            }
            query_pair(&mut pairs, "alpn", &n.tls.alpn.join(","));
            Some(format!(
                "hysteria2://{}@{}:{}{}#{}",
                percent_encode(&n.password),
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "tuic" => {
            // TUiC 在通用订阅中不受支持（能力矩阵已过滤），仍保留渲染以防直出
            let auth = if n.password.is_empty() {
                percent_encode(&n.uuid)
            } else {
                format!("{}:{}", percent_encode(&n.uuid), percent_encode(&n.password))
            };
            query_pair(&mut pairs, "congestion_control", &n.congestion_controller);
            query_pair(&mut pairs, "udp_relay_mode", &n.udp_relay_mode);
            query_pair(&mut pairs, "sni", &n.tls.sni);
            query_pair(&mut pairs, "alpn", &n.tls.alpn.join(","));
            if n.tls.skip_cert_verify {
                pairs.push(("insecure".into(), "1".into()));
            }
            Some(format!(
                "tuic://{}@{}:{}{}#{}",
                auth,
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "anytls" => {
            query_pair(&mut pairs, "sni", &n.tls.sni);
            query_pair(&mut pairs, "alpn", &n.tls.alpn.join(","));
            if n.tls.skip_cert_verify {
                pairs.push(("insecure".into(), "1".into()));
            }
            Some(format!(
                "anytls://{}@{}:{}{}#{}",
                percent_encode(&n.password),
                host,
                n.port,
                build_query(&pairs),
                name
            ))
        }
        "socks5" => {
            let auth = if n.username.is_empty() && n.password.is_empty() {
                String::new()
            } else {
                format!(
                    "{}:{}@",
                    percent_encode(&n.username),
                    percent_encode(&n.password)
                )
            };
            Some(format!("socks5://{auth}{host}:{}#{}", n.port, name))
        }
        "http" => {
            let scheme = if n.tls.enabled { "https" } else { "http" };
            let auth = if n.username.is_empty() && n.password.is_empty() {
                String::new()
            } else {
                format!(
                    "{}:{}@",
                    percent_encode(&n.username),
                    percent_encode(&n.password)
                )
            };
            Some(format!("{scheme}://{auth}{host}:{}#{name}", n.port))
        }
        _ => None,
    }
}

/// 渲染分享链接列表（纯 URI）。
pub fn render_uri_list(plan: &PlanResponse) -> String {
    let mut out = String::new();
    for n in &plan.nodes {
        if let Some(link) = share_link(&n.ir) {
            out.push_str(&link);
            out.push('\n');
        }
    }
    out
}

/// 渲染 Base64 订阅（整段 Base64）。
pub fn render_base64(plan: &PlanResponse) -> String {
    let list = render_uri_list(plan);
    b64_encode_std(list.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Tls;

    #[test]
    fn vless_reality_share_link_roundtrips() {
        let n = NodeIR {
            name: "节点A".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "11111111-2222-3333-4444-555555555555".into(),
            flow: "xtls-rprx-vision".into(),
            tls: Tls {
                enabled: true,
                sni: "www.example.com".into(),
                fingerprint: "chrome".into(),
                reality_public_key: "PK".into(),
                reality_short_id: "sid".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let link = share_link(&n).unwrap();
        assert!(link.starts_with("vless://"));
        assert!(link.contains("security=reality"));
        assert!(link.contains("pbk=PK"));
        assert!(link.ends_with("#%E8%8A%82%E7%82%B9A"));
        // 自解析回环
        let parsed = crate::parse::uri::parse_uri(&link).unwrap();
        assert_eq!(parsed.uuid, n.uuid);
        assert_eq!(parsed.tls.reality_public_key, "PK");
        assert_eq!(parsed.name, "节点A");
    }

    #[test]
    fn vmess_share_link_is_valid_base64_json() {
        let n = NodeIR {
            name: "V".into(),
            protocol: "vmess".into(),
            server: "example.com".into(),
            port: 8443,
            uuid: "uuid-1".into(),
            alter_id: Some(0),
            cipher: "auto".into(),
            ..Default::default()
        };
        let link = share_link(&n).unwrap();
        let decoded = crate::util::b64_decode_lenient(link.trim_start_matches("vmess://")).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(v["add"], "example.com");
        assert_eq!(v["port"], "8443");
        let parsed = crate::parse::uri::parse_uri(&link).unwrap();
        assert_eq!(parsed.name, "V");
    }

    #[test]
    fn ss_share_link_with_plugin() {
        let mut n = NodeIR {
            name: "S".into(),
            protocol: "ss".into(),
            server: "example.com".into(),
            port: 8388,
            cipher: "aes-256-gcm".into(),
            password: "pw".into(),
            ..Default::default()
        };
        n.plugin = "obfs-local".into();
        n.plugin_opts.insert("obfs".into(), "http".into());
        let link = share_link(&n).unwrap();
        let parsed = crate::parse::uri::parse_uri(&link).unwrap();
        assert_eq!(parsed.plugin, "obfs-local");
    }

    #[test]
    fn base64_subscription_encodes_all_links() {
        let n = NodeIR {
            name: "T".into(),
            protocol: "trojan".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            tls: Tls { enabled: true, ..Default::default() },
            ..Default::default()
        };
        let p = PlanResponse {
            ok: true,
            nodes: vec![crate::resolve::ResolvedNode {
                node_key: "k".into(),
                name: "T".into(),
                source_name: "S".into(),
                source_id_str: "1".into(),
                ir: n,
            }],
            groups: vec![],
            filtered: vec![],
            warnings: vec![],
        };
        let b64 = render_base64(&p);
        let decoded = crate::util::b64_decode_lenient(&b64).unwrap();
        let text = String::from_utf8(decoded).unwrap();
        assert!(text.starts_with("trojan://"));
    }
}
