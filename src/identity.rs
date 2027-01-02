use crate::ir::{NodeIR, Transport};
use crate::util::sha256_hex;

/// 凭据指纹：不可逆，仅用于 node_key 与「凭据是否变化」判断。
pub fn credential_source(n: &NodeIR) -> String {
    match n.protocol.as_str() {
        "vless" | "vmess" => n.uuid.clone(),
        "trojan" | "hysteria2" | "anytls" | "tsubasa" => n.password.clone(),
        "ss" => format!("{}:{}", n.cipher, n.password),
        "tuic" => format!("{}:{}", n.uuid, n.password),
        "wireguard" => n.private_key.clone(),
        "socks5" | "http" => format!("{}:{}", n.username, n.password),
        _ => n.password.clone(),
    }
}

pub fn credential_id(n: &NodeIR) -> String {
    sha256_hex(credential_source(n).as_bytes())[..16].to_string()
}

/// 传输身份：不包含 Reality 握手会轮换的字段（short-id / spider-x / sni / servername）。
fn transport_identity_source(t: &Transport, n: &NodeIR) -> String {
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!("network={}", t.network()));
    match t.network() {
        "ws" => {
            parts.push(format!("path={}", t.ws_path));
            parts.push(format!("host={}", t.ws_host));
        }
        "grpc" => {
            parts.push(format!("service={}", t.grpc_service_name));
            parts.push(format!("mode={}", t.grpc_mode));
        }
        "h2" => {
            parts.push(format!("path={}", t.h2_path));
            parts.push(format!("host={}", t.h2_host.join(",")));
        }
        "http" => {
            parts.push(format!("method={}", t.http_method));
            parts.push(format!("path={}", t.http_path.join(",")));
        }
        "xhttp" => {
            parts.push(format!("path={}", t.xhttp_path));
            parts.push(format!("host={}", t.xhttp_host));
            parts.push(format!("mode={}", t.xhttp_mode));
        }
        _ => {}
    }
    if !n.flow.is_empty() {
        parts.push(format!("flow={}", n.flow));
    }
    if !n.tls.reality_public_key.is_empty() {
        parts.push(format!("reality_pk={}", n.tls.reality_public_key));
    }
    if !n.tls.fingerprint.is_empty() {
        parts.push(format!("fp={}", n.tls.fingerprint));
    }
    if n.protocol == "tsubasa"
        && let Some(ts) = &n.tsubasa
    {
        if !ts.look.is_empty() {
            parts.push(format!("look={}", ts.look));
        }
        if ts.obfs == Some(true) {
            parts.push("obfs=true".into());
        }
    }
    parts.join("|")
}

pub fn transport_identity(n: &NodeIR) -> String {
    sha256_hex(transport_identity_source(&n.transport, n).as_bytes())[..16].to_string()
}

/// 稳定主指纹：source_id | protocol | lowercase(server) | port | credential_id | transport_identity
pub fn node_key(source_id: i64, n: &NodeIR) -> String {
    let cred = credential_id(n);
    let tp = transport_identity(n);
    let raw = format!(
        "{}|{}|{}|{}|{}|{}",
        source_id,
        n.protocol,
        n.server.to_lowercase(),
        n.port,
        cred,
        tp
    );
    format!("n_{}", &sha256_hex(raw.as_bytes())[..32])
}

/// node_key 标识同一节点，内容指纹覆盖完整 IR（包括原名和 REALITY 轮换参数）。
/// IR 中的映射使用 BTreeMap，序列化顺序稳定。
pub fn content_hash(n: &NodeIR) -> String {
    sha256_hex(&serde_json::to_vec(n).expect("NodeIR is serializable"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{NodeIR, Tls, Transport};

    fn sample() -> NodeIR {
        NodeIR {
            name: "节点A".into(),
            protocol: "vless".into(),
            server: "Example.COM".into(),
            port: 443,
            uuid: "11111111-2222-3333-4444-555555555555".into(),
            flow: "xtls-rprx-vision".into(),
            transport: Transport {
                network: "tcp".into(),
                ..Default::default()
            },
            tls: Tls {
                enabled: true,
                sni: "example.com".into(),
                reality_public_key: "pubkey".into(),
                reality_short_id: "abcd".into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn node_key_is_case_insensitive_on_server_and_stable_across_source() {
        let n = sample();
        let k1 = node_key(1, &n);
        assert!(k1.starts_with("n_"));
        assert_eq!(k1.len(), 2 + 32);
        let mut upper = n.clone();
        upper.server = "example.com".into();
        assert_eq!(node_key(1, &n), node_key(1, &upper));
        assert_ne!(node_key(1, &n), node_key(2, &n));
    }

    #[test]
    fn reality_rotation_changes_content_but_not_identity() {
        let n = sample();
        let mut rotated = n.clone();
        rotated.tls.reality_short_id = "ffff".into();
        rotated.tls.sni = "rotated.example".into();
        rotated.tls.reality_spider_x = "/x".into();
        assert_eq!(node_key(1, &n), node_key(1, &rotated));
        assert_ne!(content_hash(&n), content_hash(&rotated));
    }

    #[test]
    fn reality_public_key_is_part_of_identity() {
        let n = sample();
        let mut other = n.clone();
        other.tls.reality_public_key = "otherkey".into();
        assert_ne!(node_key(1, &n), node_key(1, &other));
    }

    #[test]
    fn name_changes_content_but_not_identity() {
        let n = sample();
        let mut renamed = n.clone();
        renamed.name = "完全不同".into();
        assert_eq!(node_key(1, &n), node_key(1, &renamed));
        assert_ne!(content_hash(&n), content_hash(&renamed));
    }

    #[test]
    fn credential_change_changes_node_key() {
        let n = sample();
        let mut other = n.clone();
        other.uuid = "99999999-2222-3333-4444-555555555555".into();
        assert_ne!(credential_id(&n), credential_id(&other));
        assert_ne!(node_key(1, &n), node_key(1, &other));
    }
}
