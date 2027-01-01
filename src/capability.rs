//! 客户端能力矩阵：按目标客户端判定节点/字段是否受支持，并给出过滤原因。

use crate::ir::NodeIR;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Target {
    Mihomo,
    SingBox111,
    SingBox112,
    Uri,
    Surge,
    Loon,
}

impl Target {
    pub fn parse(s: &str) -> Option<Target> {
        match s.trim().to_lowercase().as_str() {
            "mihomo" | "clash" | "stash" => Some(Target::Mihomo),
            "singbox" | "sing-box" | "singbox:1.12" => Some(Target::SingBox112),
            "singbox:1.11" | "singbox-1.11" => Some(Target::SingBox111),
            "uri" | "base64" | "b64" => Some(Target::Uri),
            "surge" => Some(Target::Surge),
            "loon" => Some(Target::Loon),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Target::Mihomo => "mihomo",
            Target::SingBox111 => "singbox:1.11",
            Target::SingBox112 => "singbox:1.12",
            Target::Uri => "uri",
            Target::Surge => "surge",
            Target::Loon => "loon",
        }
    }

    pub fn content_type(&self) -> &'static str {
        match self {
            Target::Mihomo => "text/yaml; charset=utf-8",
            Target::SingBox111 | Target::SingBox112 => "application/json; charset=utf-8",
            Target::Uri => "text/plain; charset=utf-8",
            Target::Surge | Target::Loon => "text/plain; charset=utf-8",
        }
    }
}

pub fn parse_target(target: &str, sb_ver: Option<&str>) -> Option<Target> {
    let t = target.trim().to_lowercase();
    if t == "singbox" || t == "sing-box" {
        return match sb_ver {
            Some("1.11") => Some(Target::SingBox111),
            _ => Some(Target::SingBox112),
        };
    }
    Target::parse(&t)
}

fn protocol_supported(t: Target, protocol: &str) -> bool {
    use Target::*;
    match protocol {
        "ss" | "vmess" | "trojan" | "hysteria2" => true,
        "vless" => !matches!(t, Surge),
        "tuic" => !matches!(t, Uri),
        "anytls" => matches!(t, Mihomo | SingBox112 | Loon),
        "wireguard" => matches!(t, Mihomo | SingBox111 | SingBox112 | Surge),
        "socks5" | "http" => !matches!(t, Uri),
        _ => false,
    }
}

/// 检查节点是否被目标客户端支持；返回 None 表示支持，Some(reason) 表示过滤原因。
pub fn check_support(t: Target, n: &NodeIR) -> Option<&'static str> {
    use Target::*;
    if !protocol_supported(t, &n.protocol) {
        return Some("unsupported_protocol");
    }
    // 传输层限制
    let network = n.transport.network();
    match t {
        Surge => {
            if matches!(network, "ws" | "grpc" | "h2" | "http" | "xhttp") {
                // Surge 目前只支持 TCP TLS / 部分 H2
                if network != "h2" {
                    return Some("unsupported_transport");
                }
            }
        }
        Loon => {
            if network == "xhttp" || network == "h2" || network == "http" {
                return Some("unsupported_transport");
            }
        }
        SingBox111 | SingBox112 => {
            if network == "xhttp" {
                return Some("unsupported_transport");
            }
        }
        Uri => {
            if network == "xhttp" {
                return Some("unsupported_transport");
            }
        }
        Mihomo => {}
    }
    // REALITY
    if n.tls.is_reality() && matches!(t, Surge) {
        return Some("unsupported_reality");
    }
    // ECH
    if n.tls.has_ech() && !matches!(t, Mihomo) {
        return Some("unsupported_ech");
    }
    // Vision flow
    if n.protocol == "vless" && n.flow.contains("vision") && !matches!(t, Mihomo | SingBox111 | SingBox112 | Loon) {
        return Some("unsupported_flow");
    }
    // ss 插件
    if n.protocol == "ss" && !n.plugin.is_empty() && matches!(t, Surge | Uri) && n.plugin != "obfs-local" {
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
    fn anytls_only_new_singbox_and_mihomo_and_loon() {
        let n = NodeIR {
            name: "A".into(),
            protocol: "anytls".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::SingBox112, &n).is_none());
        assert!(check_support(Target::Loon, &n).is_none());
        assert_eq!(check_support(Target::SingBox111, &n), Some("unsupported_protocol"));
        assert_eq!(check_support(Target::Uri, &n), Some("unsupported_protocol"));
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_protocol"));
    }

    #[test]
    fn reality_filtered_for_surge_and_vless_unsupported() {
        let n = vless_reality();
        // Surge 不认 vless，协议检查先命中
        assert_eq!(check_support(Target::Surge, &n), Some("unsupported_protocol"));
        // mihomo / sing-box 支持 reality
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert!(check_support(Target::SingBox112, &n).is_none());
    }

    #[test]
    fn surge_supports_ss_vmess_trojan_hy2_tuic_wireguard() {
        for proto in ["ss", "vmess", "trojan", "hysteria2", "tuic", "wireguard"] {
            let n = NodeIR {
                name: "N".into(),
                protocol: proto.into(),
                server: "example.com".into(),
                port: 443,
                password: "pw".into(),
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
        assert_eq!(check_support(Target::SingBox112, &n), Some("unsupported_transport"));
        assert!(check_support(Target::Mihomo, &n).is_none());
    }

    #[test]
    fn parse_target_with_sb_ver() {
        assert_eq!(parse_target("singbox", Some("1.11")), Some(Target::SingBox111));
        assert_eq!(parse_target("singbox", Some("1.12")), Some(Target::SingBox112));
        assert_eq!(parse_target("singbox", None), Some(Target::SingBox112));
        assert_eq!(parse_target("unknown", None), None);
    }

    #[test]
    fn ech_filtered_for_non_mihomo() {
        let mut n = vless_reality();
        n.tls.reality_public_key.clear();
        n.tls.reality_short_id.clear();
        n.tls.ech = "ech-config".into();
        assert!(check_support(Target::Mihomo, &n).is_none());
        assert_eq!(check_support(Target::SingBox112, &n), Some("unsupported_ech"));
    }
}
