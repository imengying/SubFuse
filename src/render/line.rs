//! Surge / Loon 渲染器（节点行 + 策略组）。

use crate::ir::NodeIR;
use crate::resolve::{PlanResponse, ResolvedGroup};

fn surge_node_line(n: &NodeIR) -> Option<String> {
    let host = &n.server;
    match n.protocol.as_str() {
        "ss" => {
            let mut line = format!(
                "{} = ss, {}, {}, encrypt-method={}, password={}",
                n.name, host, n.port, n.cipher, n.password
            );
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
            }
            Some(line)
        }
        "vmess" => {
            let mut line = format!(
                "{} = vmess, {}, {}, username={}, vmess-aead=true",
                n.name, host, n.port, n.uuid
            );
            if n.tls.enabled {
                line.push_str(", tls=true");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", sni={}", n.tls.sni));
                }
            }
            Some(line)
        }
        "trojan" => {
            let mut line = format!(
                "{} = trojan, {}, {}, password={}",
                n.name, host, n.port, n.password
            );
            if !n.tls.sni.is_empty() {
                line.push_str(&format!(", sni={}", n.tls.sni));
            }
            if n.tls.skip_cert_verify {
                line.push_str(", skip-cert-verify=true");
            }
            Some(line)
        }
        "hysteria2" => {
            let mut line = format!(
                "{} = hysteria2, {}, {}, password={}",
                n.name, host, n.port, n.password
            );
            if !n.tls.sni.is_empty() {
                line.push_str(&format!(", sni={}", n.tls.sni));
            }
            if n.tls.skip_cert_verify {
                line.push_str(", skip-cert-verify=true");
            }
            Some(line)
        }
        "tuic" => {
            let mut line = format!("{} = tuic, {}, {}", n.name, host, n.port);
            if !n.uuid.is_empty() {
                line.push_str(&format!(", uuid={}", n.uuid));
            }
            if !n.password.is_empty() {
                line.push_str(&format!(", password={}", n.password));
            }
            if !n.tls.sni.is_empty() {
                line.push_str(&format!(", sni={}", n.tls.sni));
            }
            if n.tls.skip_cert_verify {
                line.push_str(", skip-cert-verify=true");
            }
            Some(line)
        }
        "wireguard" => {
            let mut line = format!(
                "{} = wireguard, {}, {}, private-key={}, public-key={}",
                n.name, host, n.port, n.private_key, n.public_key
            );
            if !n.local_address_v4.is_empty() {
                line.push_str(&format!(", self-ip={}", n.local_address_v4));
            }
            Some(line)
        }
        "socks5" | "http" => {
            let kind = if n.protocol == "http" && n.tls.enabled { "https" } else { n.protocol.as_str() };
            let mut line = format!("{} = {}", n.name, kind);
            if !n.username.is_empty() {
                line.push_str(&format!(", {}, {}", host, n.port));
                line.push_str(&format!(", {}", n.username));
                line.push_str(&format!(", {}", n.password));
            } else {
                line.push_str(&format!(", {}, {}", host, n.port));
            }
            Some(line)
        }
        _ => None,
    }
}

fn surge_group(g: &ResolvedGroup) -> String {
    let mut lines = String::new();
    let kind = match g.group_type.as_str() {
        "url-test" => "url-test",
        "fallback" => "fallback",
        "load-balance" => "load-balance",
        _ => "select",
    };
    lines.push_str(&format!(
        "{} = {}, {}",
        g.name,
        kind,
        g.proxies.join(", ")
    ));
    if g.group_type != "select" {
        lines.push_str(&format!(
            ", url={}, interval={}",
            g.test_url
                .clone()
                .unwrap_or_else(|| "http://www.gstatic.com/generate_204".into()),
            g.interval.unwrap_or(300)
        ));
    }
    lines.push('\n');
    lines
}

pub fn render_surge(plan: &PlanResponse, mode: &str) -> String {
    let mut out = String::new();
    if mode != "nodes" {
        out.push_str("[General]\n");
        out.push_str("loglevel = notify\n");
        out.push_str("ipv6 = false\n\n");
    }
    out.push_str("[Proxy]\n");
    for n in &plan.nodes {
        if let Some(line) = surge_node_line(&n.ir) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    out.push('\n');
    out.push_str("[Proxy Group]\n");
    for g in &plan.groups {
        out.push_str(&surge_group(g));
    }
    if mode != "nodes" {
        out.push_str("\n[Rule]\n");
        let first = plan
            .groups
            .first()
            .map(|g| g.name.as_str())
            .unwrap_or("DIRECT");
        out.push_str(&format!("FINAL,{first}\n"));
    }
    out
}

fn loon_node_line(n: &NodeIR) -> Option<String> {
    let host = &n.server;
    match n.protocol.as_str() {
        "ss" => Some(format!(
            "{} = Shadowsocks, {}, {}, {}, {}, {}",
            n.name,
            host,
            n.port,
            n.cipher,
            n.password,
            if n.plugin.is_empty() { "\"none\"" } else { "\"obfs\"" }
        )),
        "vmess" => {
            let mut line = format!(
                "{} = Vmess, {}, {}, {}, {}, {}",
                n.name, host, n.port, n.uuid, n.alter_id.unwrap_or(0), if n.cipher.is_empty() { "auto" } else { &n.cipher }
            );
            if n.tls.enabled {
                line.push_str(&format!(", tls={}", if n.tls.sni.is_empty() { "true" } else { &n.tls.sni }));
            }
            Some(line)
        }
        "trojan" => {
            let mut line = format!("{} = Trojan, {}, {}, {}", n.name, host, n.port, n.password);
            if !n.tls.sni.is_empty() {
                line.push_str(&format!(", {}", n.tls.sni));
            }
            Some(line)
        }
        "hysteria2" => Some(format!(
            "{} = Hysteria2, {}, {}, {}",
            n.name, host, n.port, n.password
        )),
        "vless" => Some(format!(
            "{} = VLESS, {}, {}, {}, {}, {}",
            n.name, host, n.port, n.uuid, n.flow, if n.tls.is_reality() { "reality" } else { "tls" }
        )),
        "tuic" => Some(format!(
            "{} = TUIC, {}, {}, {}, {}",
            n.name, host, n.port, n.uuid, n.password
        )),
        "anytls" => Some(format!(
            "{} = AnyTLS, {}, {}, {}",
            n.name, host, n.port, n.password
        )),
        _ => None,
    }
}

fn loon_group(g: &ResolvedGroup) -> String {
    let kind = match g.group_type.as_str() {
        "url-test" => "url-test",
        "fallback" => "fallback",
        "load-balance" => "load-balance",
        _ => "select",
    };
    let mut out = format!(
        "{} = {}, {}",
        g.name,
        kind,
        g.proxies.join(" ")
    );
    if g.group_type != "select" {
        out.push_str(&format!(
            ", url=\"{}\", interval={}",
            g.test_url
                .clone()
                .unwrap_or_else(|| "http://www.gstatic.com/generate_204".into()),
            g.interval.unwrap_or(300)
        ));
    }
    out.push('\n');
    out
}

pub fn render_loon(plan: &PlanResponse, mode: &str) -> String {
    let mut out = String::new();
    if mode != "nodes" {
        out.push_str("[General]\n");
        out.push_str("ipv6 = false\n\n");
    }
    out.push_str("[Proxy]\n");
    for n in &plan.nodes {
        if let Some(line) = loon_node_line(&n.ir) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    out.push('\n');
    out.push_str("[Proxy Group]\n");
    for g in &plan.groups {
        out.push_str(&loon_group(g));
    }
    if mode != "nodes" {
        out.push_str("\n[Rule]\n");
        let first = plan
            .groups
            .first()
            .map(|g| g.name.as_str())
            .unwrap_or("DIRECT");
        out.push_str(&format!("FINAL,{first}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::{NodeSource, PlanRequest, ProfileSpec, Selection, plan};
    use crate::ir::Tls;

    fn plan_with_node() -> PlanResponse {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![NodeSource {
                node_key: "k1".into(),
                ir: NodeIR {
                    name: "SS节点".into(),
                    protocol: "ss".into(),
                    server: "example.com".into(),
                    port: 8388,
                    cipher: "aes-256-gcm".into(),
                    password: "pw".into(),
                    ..Default::default()
                },
                source_name: "S".into(),
                source_id: 1,
            }],
            selections: vec![Selection {
                node_key: "k1".into(),
                position: 0,
                name_override: None,
            }],
            groups: vec![],
        };
        plan(&req)
    }

    #[test]
    fn surge_output_has_sections() {
        let p = plan_with_node();
        let out = render_surge(&p, "full");
        assert!(out.contains("[General]"));
        assert!(out.contains("[Proxy]"));
        assert!(out.contains("SS节点 = ss, example.com, 8388"));
        assert!(out.contains("[Proxy Group]"));
        assert!(out.contains("FINAL,"));
    }

    #[test]
    fn surge_filters_unsupported_protocols() {
        let n = NodeIR {
            name: "V".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            tls: Tls { enabled: true, ..Default::default() },
            ..Default::default()
        };
        assert!(surge_node_line(&n).is_none());
    }

    #[test]
    fn loon_output_has_sections() {
        let p = plan_with_node();
        let out = render_loon(&p, "full");
        assert!(out.contains("[Proxy]"));
        assert!(out.contains("SS节点 = Shadowsocks, example.com, 8388"));
        assert!(out.contains("[Proxy Group]"));
    }
}
