//! 客户端能力矩阵：按目标客户端判定节点/字段是否受支持，并给出过滤原因。

use crate::ir::NodeIR;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Target {
    Mihomo,
    /// sing-box 1.14+（纯新版 DNS / default_domain_resolver / WireGuard endpoints / ECH）
    SingBox,
    Surge,
    Loon,
}

impl Target {
    pub fn parse(s: &str) -> Option<Target> {
        match s.trim().to_lowercase().as_str() {
            "mihomo" | "clash" | "stash" => Some(Target::Mihomo),
            "singbox" | "sing-box" => Some(Target::SingBox),
            "surge" => Some(Target::Surge),
            "loon" => Some(Target::Loon),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Target::Mihomo => "mihomo",
            Target::SingBox => "singbox",
            Target::Surge => "surge",
            Target::Loon => "loon",
        }
    }

    pub fn content_type(&self) -> &'static str {
        match self {
            Target::Mihomo => "text/yaml; charset=utf-8",
            Target::SingBox => "application/json; charset=utf-8",
            Target::Surge | Target::Loon => "text/plain; charset=utf-8",
        }
    }
}

fn protocol_supported(t: Target, protocol: &str) -> bool {
    use Target::*;
    match protocol {
        "ss" | "vmess" | "trojan" | "vless" | "hysteria2" | "tuic" | "socks5" | "http" => true,
        "anytls" => matches!(t, Mihomo | SingBox | Loon),
        "wireguard" => matches!(t, Mihomo | SingBox | Surge),
        _ => false,
    }
}

/// 检查节点是否被目标客户端支持；返回 None 表示支持，Some(reason) 表示过滤原因。
pub fn check_support(t: Target, n: &NodeIR) -> Option<&'static str> {
    use Target::*;
    if !protocol_supported(t, &n.protocol) {
        return Some("unsupported_protocol");
    }
    let network = n.transport.network();
    match t {
        Surge => {
            if matches!(network, "grpc" | "http" | "xhttp") {
                return Some("unsupported_transport");
            }
            // Surge Vision 仅支持纯 TCP 传输
            if n.protocol == "vless" && n.flow.contains("vision") && network != "tcp" {
                return Some("unsupported_transport");
            }
        }
        Loon => {
            if matches!(network, "xhttp" | "h2" | "http") {
                return Some("unsupported_transport");
            }
        }
        SingBox => {
            if network == "xhttp" {
                return Some("unsupported_transport");
            }
        }
        Mihomo => {}
    }
    // ECH：mihomo 与 sing-box 1.14+ 均原生支持
    if n.tls.has_ech() && !matches!(t, Mihomo | SingBox) {
        return Some("unsupported_ech");
    }
    // ss 插件
    if n.protocol == "ss" && !n.plugin.is_empty() && matches!(t, Surge) && n.plugin != "obfs-local" {
        return Some("unsupported_plugin");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Tls;

    fn vless_reality() -> NodeIR {
        NodeIR {
            name: "R".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            flow: "xtls-rprx-vision".into(),
            tls: Tls {
                enabled: true,
                reality_public_key: "pk".into(),
                reality_short_id: "sid".into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn anytls_supported_on_mihomo_singbox_and_loon() {
        let n = NodeIR {
            name: "A".into(),
            protocol: "anytls".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::SingBox, &n).is_none());
        assert!(check_support(Target::Loon, &n).is_none());
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_protocol"));
    }

    #[test]
    fn surge_supports_vless_reality_vision_and_ws() {
        let n = vless_reality();
        assert!(check_support(Target::Surge, &n).is_none());
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::SingBox, &n).is_none());
        assert!(check_support(Target::Loon, &n).is_none());

        let mut ws = NodeIR {
            name: "W".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            tls: Tls { enabled: true, ..Default::default() },
            ..Default::default()
        };
        ws.transport.network = "ws".into();
        assert!(check_support(Target::Surge, &ws).is_none());

        let mut grpc = ws.clone();
        grpc.transport.network = "grpc".into();
        assert_eq!(check_support(Target::Surge, &grpc), Some("unsupported_transport"));
    }

    #[test]
    fn surge_supports_modern_protocols() {
        for proto in ["ss", "vmess", "trojan", "vless", "hysteria2", "tuic", "wireguard"] {
            let n = NodeIR {
                name: "N".into(),
                protocol: proto.into(),
                server: "example.com".into(),
                port: 443,
                password: "pw".into(),
                uuid: "u".into(),
                udp: Some(true),
                ..Default::default()
            };
            assert!(
                check_support(Target::Surge, &n).is_none(),
                "surge should support {proto}"
            );
        }
    }

    #[test]
    fn xhttp_filtered_for_singbox() {
        let mut n = vless_reality();
        n.transport.network = "xhttp".into();
        assert_eq!(check_support(Target::SingBox, &n), Some("unsupported_transport"));
        assert!(check_support(Target::Mihomo, &n).is_none());
    }

    #[test]
    fn target_parse_handles_supported_targets_and_rejects_uri() {
        assert_eq!(Target::parse("singbox"), Some(Target::SingBox));
        assert_eq!(Target::parse("sing-box"), Some(Target::SingBox));
        assert_eq!(Target::parse("surge"), Some(Target::Surge));
        assert_eq!(Target::parse("loon"), Some(Target::Loon));
        assert_eq!(Target::parse("uri"), None);
        assert_eq!(Target::parse("b64"), None);
        assert_eq!(Target::parse("unknown"), None);
    }

    #[test]
    fn ech_supported_on_mihomo_and_singbox_only() {
        let mut n = vless_reality();
        n.tls.reality_public_key.clear();
        n.tls.reality_short_id.clear();
        n.tls.ech = "ech-config".into();
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::SingBox, &n).is_none());
        assert_eq!(check_support(Target::Loon, &n), Some("unsupported_ech"));
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_ech"));
    }
}
