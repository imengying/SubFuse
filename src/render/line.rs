//! Surge / Loon / Quantumult X 渲染器。

use crate::ir::NodeIR;
use crate::resolve::{PlanResponse, ResolvedGroup};

fn push_surge_ws(line: &mut String, n: &NodeIR) {
    if n.transport.network() == "ws" {
        line.push_str(", ws=true");
        if !n.transport.ws_path.is_empty() {
            line.push_str(&format!(", ws-path={}", n.transport.ws_path));
        }
        if !n.transport.ws_host.is_empty() {
            line.push_str(&format!(", ws-headers=Host:{}", n.transport.ws_host));
        }
    }
}

fn surge_node_line(n: &NodeIR) -> Option<String> {
    let host = &n.server;
    match n.protocol.as_str() {
        "ss" => {
            let mut line = format!(
                "{} = ss, {}, {}, encrypt-method={}, password={}",
                n.name, host, n.port, n.cipher, n.password
            );
            if n.plugin == "obfs-local" {
                if let Some(obfs) = n.plugin_opts.get("obfs").or_else(|| n.plugin_opts.get("mode")) {
                    line.push_str(&format!(", obfs={obfs}"));
                }
                if let Some(oh) = n.plugin_opts.get("obfs-host").or_else(|| n.plugin_opts.get("host")) {
                    line.push_str(&format!(", obfs-host={oh}"));
                }
            }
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
            push_surge_ws(&mut line, n);
            if n.tls.enabled {
                line.push_str(", tls=true");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", sni={}", n.tls.sni));
                }
                if n.tls.skip_cert_verify {
                    line.push_str(", skip-cert-verify=true");
                }
            }
            Some(line)
        }
        "trojan" => {
            let mut line = format!(
                "{} = trojan, {}, {}, password={}",
                n.name, host, n.port, n.password
            );
            push_surge_ws(&mut line, n);
            if !n.tls.sni.is_empty() {
                line.push_str(&format!(", sni={}", n.tls.sni));
            }
            if n.tls.skip_cert_verify {
                line.push_str(", skip-cert-verify=true");
            }
            Some(line)
        }
        "vless" => {
            let mut line = format!(
                "{} = vless, {}, {}, username={}",
                n.name, host, n.port, n.uuid
            );
            if !n.flow.is_empty() {
                line.push_str(&format!(", flow={}", n.flow));
            }
            push_surge_ws(&mut line, n);
            if n.tls.is_reality() {
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", sni={}", n.tls.sni));
                }
                line.push_str(&format!(", reality-public-key={}", n.tls.reality_public_key));
                if !n.tls.reality_short_id.is_empty() {
                    line.push_str(&format!(", reality-short-id={}", n.tls.reality_short_id));
                }
                if !n.tls.fingerprint.is_empty() {
                    line.push_str(&format!(", client-fingerprint={}", n.tls.fingerprint));
                }
            } else if n.tls.enabled {
                line.push_str(", tls=true");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", sni={}", n.tls.sni));
                }
                if n.tls.skip_cert_verify {
                    line.push_str(", skip-cert-verify=true");
                }
            }
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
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
    format!("{} = select, {}\n", g.name, g.proxies.join(", "))
}

pub fn render_surge(plan: &PlanResponse) -> String {
    let mut out = String::new();
    out.push_str("[General]\n");
    out.push_str("loglevel = notify\n");
    out.push_str("ipv6 = false\n\n");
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
    out.push_str("\n[Rule]\n");
    let first = plan
        .groups
        .first()
        .map(|g| g.name.as_str())
        .unwrap_or("DIRECT");
    out.push_str(&format!("FINAL,{first}\n"));
    out
}

fn loon_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn push_loon_transport(line: &mut String, n: &NodeIR) {
    let net = n.transport.network();
    match net {
        "ws" => {
            line.push_str(", transport=ws");
            if !n.transport.ws_path.is_empty() {
                line.push_str(&format!(", path={}", n.transport.ws_path));
            }
            if !n.transport.ws_host.is_empty() {
                line.push_str(&format!(", host={}", n.transport.ws_host));
            }
        }
        "grpc" => {
            line.push_str(", transport=grpc");
            if !n.transport.grpc_service_name.is_empty() {
                line.push_str(&format!(", path={}", n.transport.grpc_service_name));
            }
        }
        _ => {}
    }
}

fn push_loon_tls(line: &mut String, n: &NodeIR, implicit_tls: bool) {
    if !implicit_tls && (n.tls.enabled || n.tls.is_reality()) {
        line.push_str(", over-tls=true");
    }
    if !n.tls.sni.is_empty() {
        line.push_str(&format!(", tls-name={}", n.tls.sni));
    }
    if n.tls.is_reality() {
        if !n.tls.reality_public_key.is_empty() {
            line.push_str(&format!(", public-key={}", loon_quote(&n.tls.reality_public_key)));
        }
        if !n.tls.reality_short_id.is_empty() {
            line.push_str(&format!(", short-id={}", n.tls.reality_short_id));
        }
    }
    if n.tls.skip_cert_verify {
        line.push_str(", skip-cert-verify=true");
    }
}

fn loon_node_line(n: &NodeIR) -> Option<String> {
    let host = &n.server;
    match n.protocol.as_str() {
        "ss" => {
            let mut line = format!(
                "{} = Shadowsocks, {}, {}, {}, {}",
                n.name,
                host,
                n.port,
                n.cipher,
                loon_quote(&n.password)
            );
            if !n.plugin.is_empty() {
                if let Some(obfs) = n.plugin_opts.get("obfs").or_else(|| n.plugin_opts.get("mode")) {
                    line.push_str(&format!(", obfs-name={obfs}"));
                }
                if let Some(oh) = n.plugin_opts.get("obfs-host").or_else(|| n.plugin_opts.get("host")) {
                    line.push_str(&format!(", obfs-host={oh}"));
                }
            }
            if n.udp == Some(true) {
                line.push_str(", udp=true");
            }
            Some(line)
        }
        "vmess" => {
            let mut line = format!(
                "{} = vmess, {}, {}, {}, {}, transport={}",
                n.name,
                host,
                n.port,
                if n.cipher.is_empty() { "auto" } else { &n.cipher },
                loon_quote(&n.uuid),
                n.transport.network()
            );
            if n.transport.network() == "ws" {
                if !n.transport.ws_path.is_empty() {
                    line.push_str(&format!(", path={}", n.transport.ws_path));
                }
                if !n.transport.ws_host.is_empty() {
                    line.push_str(&format!(", host={}", n.transport.ws_host));
                }
            }
            push_loon_tls(&mut line, n, false);
            Some(line)
        }
        "trojan" => {
            let mut line = format!("{} = trojan, {}, {}, {}", n.name, host, n.port, loon_quote(&n.password));
            push_loon_transport(&mut line, n);
            push_loon_tls(&mut line, n, true);
            Some(line)
        }
        "hysteria2" => {
            let mut line = format!("{} = Hysteria2, {}, {}, {}", n.name, host, n.port, loon_quote(&n.password));
            if !n.obfs.is_empty() {
                line.push_str(&format!(", obfs={}", n.obfs));
                if !n.obfs_password.is_empty() {
                    line.push_str(&format!(", obfs-password={}", loon_quote(&n.obfs_password)));
                }
            }
            push_loon_tls(&mut line, n, true);
            Some(line)
        }
        "vless" => {
            let mut line = format!("{} = VLESS, {}, {}, {}", n.name, host, n.port, loon_quote(&n.uuid));
            if !n.flow.is_empty() {
                line.push_str(&format!(", flow={}", n.flow));
            }
            push_loon_transport(&mut line, n);
            push_loon_tls(&mut line, n, false);
            Some(line)
        }
        "tuic" => {
            let mut line = format!(
                "{} = TUIC, {}, {}, {}, {}, version=5",
                n.name,
                host,
                n.port,
                loon_quote(&n.uuid),
                loon_quote(&n.password)
            );
            push_loon_tls(&mut line, n, true);
            Some(line)
        }
        "anytls" => {
            let mut line = format!("{} = AnyTLS, {}, {}, {}", n.name, host, n.port, loon_quote(&n.password));
            push_loon_tls(&mut line, n, true);
            Some(line)
        }
        "socks5" | "http" => {
            let kind = match (n.protocol.as_str(), n.tls.enabled) {
                ("socks5", _) => "SOCKS5",
                ("http", true) => "https",
                _ => "http",
            };
            let mut line = format!("{} = {}, {}, {}", n.name, kind, host, n.port);
            if !n.username.is_empty() || !n.password.is_empty() {
                line.push_str(&format!(", {}, {}", loon_quote(&n.username), loon_quote(&n.password)));
            }
            Some(line)
        }
        _ => None,
    }
}

fn loon_group(g: &ResolvedGroup) -> String {
    format!("{} = select, {}\n", g.name, g.proxies.join(", "))
}

pub fn render_loon(plan: &PlanResponse) -> String {
    let mut out = String::new();
    out.push_str("[General]\n");
    out.push_str("ipv6 = false\n\n");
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
    out.push_str("\n[Rule]\n");
    let first = plan
        .groups
        .first()
        .map(|g| g.name.as_str())
        .unwrap_or("DIRECT");
    out.push_str(&format!("FINAL,{first}\n"));
    out
}

fn quanx_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn quanx_node_line(n: &NodeIR) -> Option<String> {
    let hp = quanx_host_port(&n.server, n.port);
    let net = n.transport.network();
    match n.protocol.as_str() {
        "ss" => {
            let mut line = format!("shadowsocks={hp}, method={}, password={}", n.cipher, n.password);
            if n.plugin == "obfs-local" {
                if let Some(obfs) = n.plugin_opts.get("obfs").or_else(|| n.plugin_opts.get("mode")) {
                    line.push_str(&format!(", obfs={obfs}"));
                }
                if let Some(oh) = n.plugin_opts.get("obfs-host").or_else(|| n.plugin_opts.get("host")) {
                    line.push_str(&format!(", obfs-host={oh}"));
                }
                if let Some(uri) = n.plugin_opts.get("uri").or_else(|| n.plugin_opts.get("path")) {
                    line.push_str(&format!(", obfs-uri={uri}"));
                }
            }
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
            }
            line.push_str(&format!(", tag={}", n.name));
            Some(line)
        }
        "vmess" => {
            let method = if n.cipher.is_empty() { "auto" } else { n.cipher.as_str() };
            let mut line = format!("vmess={hp}, method={method}, password={}", n.uuid);
            if net == "ws" {
                let tls = n.tls.enabled;
                line.push_str(if tls { ", obfs=wss" } else { ", obfs=ws" });
                let obfs_host = if !n.transport.ws_host.is_empty() {
                    n.transport.ws_host.as_str()
                } else {
                    n.tls.sni.as_str()
                };
                if !obfs_host.is_empty() {
                    line.push_str(&format!(", obfs-host={obfs_host}"));
                }
                if !n.transport.ws_path.is_empty() {
                    line.push_str(&format!(", obfs-uri={}", n.transport.ws_path));
                }
                if tls && n.tls.skip_cert_verify {
                    line.push_str(", tls-verification=false");
                }
            } else if n.tls.enabled {
                line.push_str(", obfs=over-tls");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", obfs-host={}", n.tls.sni));
                }
                if n.tls.skip_cert_verify {
                    line.push_str(", tls-verification=false");
                }
            }
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
            }
            line.push_str(&format!(", tag={}", n.name));
            Some(line)
        }
        "trojan" => {
            let mut line = format!("trojan={hp}, password={}", n.password);
            if net == "ws" {
                line.push_str(", obfs=wss");
                let obfs_host = if !n.transport.ws_host.is_empty() {
                    n.transport.ws_host.as_str()
                } else {
                    n.tls.sni.as_str()
                };
                if !obfs_host.is_empty() {
                    line.push_str(&format!(", obfs-host={obfs_host}"));
                }
                if !n.transport.ws_path.is_empty() {
                    line.push_str(&format!(", obfs-uri={}", n.transport.ws_path));
                }
            } else {
                line.push_str(", over-tls=true");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", tls-host={}", n.tls.sni));
                }
            }
            if n.tls.skip_cert_verify {
                line.push_str(", tls-verification=false");
            }
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
            }
            line.push_str(&format!(", tag={}", n.name));
            Some(line)
        }
        "vless" => {
            let mut line = format!("vless={hp}, method=none, password={}", n.uuid);
            if n.tls.is_reality() {
                line.push_str(", obfs=over-tls");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", obfs-host={}", n.tls.sni));
                }
                line.push_str(&format!(", reality-base64-pubkey={}", n.tls.reality_public_key));
                if !n.tls.reality_short_id.is_empty() {
                    line.push_str(&format!(", reality-hex-shortid={}", n.tls.reality_short_id));
                }
                if !n.flow.is_empty() {
                    line.push_str(&format!(", vless-flow={}", n.flow));
                }
            } else if net == "ws" {
                let tls = n.tls.enabled;
                line.push_str(if tls { ", obfs=wss" } else { ", obfs=ws" });
                let obfs_host = if !n.transport.ws_host.is_empty() {
                    n.transport.ws_host.as_str()
                } else {
                    n.tls.sni.as_str()
                };
                if !obfs_host.is_empty() {
                    line.push_str(&format!(", obfs-host={obfs_host}"));
                }
                if !n.transport.ws_path.is_empty() {
                    line.push_str(&format!(", obfs-uri={}", n.transport.ws_path));
                }
                if tls && n.tls.skip_cert_verify {
                    line.push_str(", tls-verification=false");
                }
            } else if n.tls.enabled {
                line.push_str(", obfs=over-tls");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", obfs-host={}", n.tls.sni));
                }
                if n.tls.skip_cert_verify {
                    line.push_str(", tls-verification=false");
                }
                if !n.flow.is_empty() {
                    line.push_str(&format!(", vless-flow={}", n.flow));
                }
            }
            if n.udp == Some(true) {
                line.push_str(", udp-relay=true");
            }
            line.push_str(&format!(", tag={}", n.name));
            Some(line)
        }
        "http" => {
            let mut line = format!("http={hp}");
            if !n.username.is_empty() || !n.password.is_empty() {
                line.push_str(&format!(", username={}, password={}", n.username, n.password));
            }
            if n.tls.enabled {
                line.push_str(", over-tls=true");
                if !n.tls.sni.is_empty() {
                    line.push_str(&format!(", tls-host={}", n.tls.sni));
                }
                if n.tls.skip_cert_verify {
                    line.push_str(", tls-verification=false");
                }
            }
            line.push_str(&format!(", tag={}", n.name));
            Some(line)
        }
        _ => None,
    }
}

/// 渲染 Quantumult X 原生节点列表（`[server_remote]` / `[server_local]` 通用格式）。
pub fn render_quanx(plan: &PlanResponse) -> String {
    let mut out = String::new();
    for n in &plan.nodes {
        if let Some(line) = quanx_node_line(&n.ir) {
            out.push_str(&line);
            out.push('\n');
        }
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
        let out = render_surge(&p);
        assert!(out.contains("[General]"));
        assert!(out.contains("[Proxy]"));
        assert!(out.contains("SS节点 = ss, example.com, 8388"));
        assert!(out.contains("[Proxy Group]"));
        assert!(out.contains("FINAL,"));
    }

    #[test]
    fn surge_renders_vless_reality_ws_and_filters_anytls() {
        let reality = NodeIR {
            name: "V-Reality".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "uuid-1".into(),
            flow: "xtls-rprx-vision".into(),
            tls: Tls {
                enabled: true,
                sni: "www.microsoft.com".into(),
                reality_public_key: "PUBKEY".into(),
                reality_short_id: "abcd".into(),
                fingerprint: "chrome".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let line = surge_node_line(&reality).unwrap();
        assert_eq!(
            line,
            "V-Reality = vless, example.com, 443, username=uuid-1, flow=xtls-rprx-vision, sni=www.microsoft.com, reality-public-key=PUBKEY, reality-short-id=abcd, client-fingerprint=chrome"
        );

        let mut ws = NodeIR {
            name: "V-WS".into(),
            protocol: "vless".into(),
            server: "ws.example.com".into(),
            port: 443,
            uuid: "uuid-2".into(),
            tls: Tls {
                enabled: true,
                sni: "cdn.example.com".into(),
                skip_cert_verify: true,
                ..Default::default()
            },
            ..Default::default()
        };
        ws.transport.network = "ws".into();
        ws.transport.ws_path = "/vless".into();
        ws.transport.ws_host = "cdn.example.com".into();
        let ws_line = surge_node_line(&ws).unwrap();
        assert!(ws_line.contains("username=uuid-2"));
        assert!(ws_line.contains("ws=true, ws-path=/vless, ws-headers=Host:cdn.example.com"));
        assert!(ws_line.contains("tls=true, sni=cdn.example.com, skip-cert-verify=true"));

        let anytls = NodeIR {
            name: "A".into(),
            protocol: "anytls".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(surge_node_line(&anytls).is_none());
    }

    #[test]
    fn loon_output_has_sections_and_comma_separated_groups() {
        let p = plan_with_node();
        let out = render_loon(&p);
        assert!(out.contains("[Proxy]"));
        assert!(out.contains("SS节点 = Shadowsocks, example.com, 8388, aes-256-gcm, \"pw\""));
        assert!(out.contains("[Proxy Group]"));
        assert!(out.contains("选择 = select, SS节点, DIRECT"));
    }

    #[test]
    fn loon_renders_vless_reality_and_socks5() {
        let vless = NodeIR {
            name: "V".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            flow: "xtls-rprx-vision".into(),
            tls: Tls {
                enabled: true,
                sni: "www.example.com".into(),
                reality_public_key: "PK".into(),
                reality_short_id: "sid".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let line = loon_node_line(&vless).unwrap();
        assert!(line.contains("public-key=\"PK\""));
        assert!(line.contains("short-id=sid"));
        assert!(line.contains("flow=xtls-rprx-vision"));

        let socks = NodeIR {
            name: "S".into(),
            protocol: "socks5".into(),
            server: "example.com".into(),
            port: 1080,
            username: "u".into(),
            password: "p".into(),
            ..Default::default()
        };
        assert!(loon_node_line(&socks).unwrap().starts_with("S = SOCKS5, example.com, 1080"));
    }

    #[test]
    fn quanx_renders_ss_vmess_trojan_vless_and_http() {
        let p = plan_with_node();
        let out = render_quanx(&p);
        assert_eq!(out, "shadowsocks=example.com:8388, method=aes-256-gcm, password=pw, tag=SS节点\n");

        let vless = NodeIR {
            name: "QX-Reality".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "uuid-1".into(),
            flow: "xtls-rprx-vision".into(),
            tls: Tls {
                enabled: true,
                sni: "www.apple.com".into(),
                reality_public_key: "PUBKEY".into(),
                reality_short_id: "abcd".into(),
                ..Default::default()
            },
            udp: Some(true),
            ..Default::default()
        };
        assert_eq!(
            quanx_node_line(&vless).unwrap(),
            "vless=example.com:443, method=none, password=uuid-1, obfs=over-tls, obfs-host=www.apple.com, reality-base64-pubkey=PUBKEY, reality-hex-shortid=abcd, vless-flow=xtls-rprx-vision, udp-relay=true, tag=QX-Reality"
        );

        let mut trojan_ws = NodeIR {
            name: "QX-Trojan".into(),
            protocol: "trojan".into(),
            server: "2001:db8::1".into(),
            port: 443,
            password: "pw".into(),
            tls: Tls { enabled: true, sni: "t.example.com".into(), skip_cert_verify: true, ..Default::default() },
            ..Default::default()
        };
        trojan_ws.transport.network = "ws".into();
        trojan_ws.transport.ws_path = "/ws".into();
        trojan_ws.transport.ws_host = "cdn.example.com".into();
        assert_eq!(
            quanx_node_line(&trojan_ws).unwrap(),
            "trojan=[2001:db8::1]:443, password=pw, obfs=wss, obfs-host=cdn.example.com, obfs-uri=/ws, tls-verification=false, tag=QX-Trojan"
        );

        let https = NodeIR {
            name: "QX-HTTPS".into(),
            protocol: "http".into(),
            server: "proxy.example.com".into(),
            port: 8443,
            username: "u".into(),
            password: "p".into(),
            tls: Tls { enabled: true, sni: "proxy.example.com".into(), ..Default::default() },
            ..Default::default()
        };
        assert_eq!(
            quanx_node_line(&https).unwrap(),
            "http=proxy.example.com:8443, username=u, password=p, over-tls=true, tls-host=proxy.example.com, tag=QX-HTTPS"
        );

        let hy2 = NodeIR {
            name: "HY2".into(),
            protocol: "hysteria2".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(quanx_node_line(&hy2).is_none());
    }
}
