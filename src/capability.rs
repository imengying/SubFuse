//! 客户端能力矩阵：按目标客户端判定节点/字段是否受支持，并给出过滤原因。

use crate::ir::NodeIR;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Target {
    Mihomo,
    /// sing-box 1.14+（纯新版 DNS / default_domain_resolver / WireGuard endpoints / ECH）
    SingBox,
    /// 小火箭（Shadowrocket）/ v2rayN / v2rayNG / V2Box / Streisand（标准 Base64 URI 订阅）
    V2Ray,
    Surge,
    Loon,
    /// Quantumult X（圈 X 原生节点列表）
    QuanX,
}

impl Target {
    pub fn parse(s: &str) -> Option<Target> {
        match s.trim().to_lowercase().as_str() {
            "mihomo" | "clash" | "stash" | "flclash" | "egern" => Some(Target::Mihomo),
            "singbox" | "sing-box" | "hiddify" | "nekobox" | "karing" => Some(Target::SingBox),
            "v2ray" | "v2rayn" | "v2rayng" | "shadowrocket" | "v2box" | "streisand" | "base64" | "b64" => {
                Some(Target::V2Ray)
            }
            "surge" => Some(Target::Surge),
            "loon" => Some(Target::Loon),
            "quanx" | "qx" | "quantumultx" | "quantumult-x" => Some(Target::QuanX),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Target::Mihomo => "mihomo",
            Target::SingBox => "singbox",
            Target::V2Ray => "v2ray",
            Target::Surge => "surge",
            Target::Loon => "loon",
            Target::QuanX => "quanx",
        }
    }

    pub fn content_type(&self) -> &'static str {
        match self {
            Target::Mihomo => "text/yaml; charset=utf-8",
            Target::SingBox => "application/json; charset=utf-8",
            Target::V2Ray | Target::Surge | Target::Loon | Target::QuanX => "text/plain; charset=utf-8",
        }
    }
}

fn protocol_supported(t: Target, protocol: &str) -> bool {
    use Target::*;
    match protocol {
        "ss" | "vmess" | "trojan" | "vless" | "http" => true,
        "hysteria2" | "tuic" | "socks5" => !matches!(t, QuanX),
        "anytls" => matches!(t, Mihomo | SingBox | V2Ray | Loon),
        "tsubasa" => matches!(t, Mihomo),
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
        QuanX => {
            if matches!(network, "grpc" | "h2" | "http" | "xhttp") {
                return Some("unsupported_transport");
            }
            if n.protocol == "vless" && n.flow.contains("vision") && network != "tcp" {
                return Some("unsupported_transport");
            }
            if n.tls.is_reality() && (n.protocol != "vless" || network != "tcp") {
                return Some("unsupported_transport");
            }
        }
        Mihomo | V2Ray => {}
    }
    // ECH：mihomo 与 sing-box 1.14+ 均原生支持
    if n.tls.has_ech() && !matches!(t, Mihomo | SingBox) {
        return Some("unsupported_ech");
    }
    // ss 插件
    if n.protocol == "ss" && !n.plugin.is_empty() && matches!(t, Surge | QuanX) && n.plugin != "obfs-local" {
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
    fn anytls_supported_on_mihomo_singbox_v2ray_and_loon() {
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
        assert!(check_support(Target::V2Ray, &n).is_none());
        assert!(check_support(Target::Loon, &n).is_none());
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_protocol"));
        assert_eq!(check_support(Target::QuanX, &n), Some("unsupported_protocol"));
    }

    #[test]
    fn tsubasa_supported_on_mihomo_only() {
        let n = NodeIR {
            name: "TS".into(),
            protocol: "tsubasa".into(),
            server: "example.com".into(),
            port: 15300,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(check_support(Target::Mihomo, &n).is_none());
        for target in [Target::SingBox, Target::V2Ray, Target::Surge, Target::Loon, Target::QuanX] {
            assert_eq!(check_support(target, &n), Some("unsupported_protocol"));
        }
    }

    #[test]
    fn vless_reality_vision_and_ws_across_clients() {
        let n = vless_reality();
        for target in [
            Target::Mihomo,
            Target::SingBox,
            Target::V2Ray,
            Target::Surge,
            Target::Loon,
            Target::QuanX,
        ] {
            assert!(check_support(target, &n).is_none(), "{target:?} should support VLESS REALITY");
        }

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
        assert!(check_support(Target::QuanX, &ws).is_none());
        assert!(check_support(Target::V2Ray, &ws).is_none());

        let mut grpc = ws.clone();
        grpc.transport.network = "grpc".into();
        assert_eq!(check_support(Target::Surge, &grpc), Some("unsupported_transport"));
        assert_eq!(check_support(Target::QuanX, &grpc), Some("unsupported_transport"));
        assert!(check_support(Target::V2Ray, &grpc).is_none());
    }

    #[test]
    fn v2ray_and_quanx_protocol_boundaries() {
        for proto in ["ss", "vmess", "trojan", "vless", "hysteria2", "tuic", "anytls", "socks5", "http"] {
            let n = NodeIR {
                name: "N".into(),
                protocol: proto.into(),
                server: "example.com".into(),
                port: 443,
                password: "pw".into(),
                uuid: "u".into(),
                ..Default::default()
            };
            assert!(check_support(Target::V2Ray, &n).is_none(), "v2ray should support {proto}");
        }
        let wg = NodeIR {
            name: "WG".into(),
            protocol: "wireguard".into(),
            server: "example.com".into(),
            port: 51820,
            ..Default::default()
        };
        assert_eq!(check_support(Target::V2Ray, &wg), Some("unsupported_protocol"));
        assert_eq!(check_support(Target::QuanX, &wg), Some("unsupported_protocol"));
        assert!(check_support(Target::Surge, &wg).is_none());

        for proto in ["hysteria2", "tuic", "anytls", "socks5"] {
            let n = NodeIR {
                name: "Q".into(),
                protocol: proto.into(),
                server: "example.com".into(),
                port: 443,
                password: "pw".into(),
                uuid: "u".into(),
                ..Default::default()
            };
            assert_eq!(check_support(Target::QuanX, &n), Some("unsupported_protocol"));
        }
    }

    #[test]
    fn xhttp_supported_on_mihomo_and_v2ray() {
        let mut n = vless_reality();
        n.flow.clear();
        n.transport.network = "xhttp".into();
        assert_eq!(check_support(Target::SingBox, &n), Some("unsupported_transport"));
        assert_eq!(check_support(Target::QuanX, &n), Some("unsupported_transport"));
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::V2Ray, &n).is_none());
    }

    #[test]
    fn target_parse_handles_all_supported_clients() {
        assert_eq!(Target::parse("mihomo"), Some(Target::Mihomo));
        assert_eq!(Target::parse("clash"), Some(Target::Mihomo));
        assert_eq!(Target::parse("singbox"), Some(Target::SingBox));
        assert_eq!(Target::parse("sing-box"), Some(Target::SingBox));
        assert_eq!(Target::parse("v2ray"), Some(Target::V2Ray));
        assert_eq!(Target::parse("v2rayn"), Some(Target::V2Ray));
        assert_eq!(Target::parse("v2rayng"), Some(Target::V2Ray));
        assert_eq!(Target::parse("shadowrocket"), Some(Target::V2Ray));
        assert_eq!(Target::parse("base64"), Some(Target::V2Ray));
        assert_eq!(Target::parse("surge"), Some(Target::Surge));
        assert_eq!(Target::parse("loon"), Some(Target::Loon));
        assert_eq!(Target::parse("quanx"), Some(Target::QuanX));
        assert_eq!(Target::parse("quantumult-x"), Some(Target::QuanX));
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
        assert_eq!(check_support(Target::V2Ray, &n), Some("unsupported_ech"));
        assert_eq!(check_support(Target::Loon, &n), Some("unsupported_ech"));
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_ech"));
        assert_eq!(check_support(Target::QuanX, &n), Some("unsupported_ech"));
    }
}
