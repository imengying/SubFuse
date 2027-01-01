//! sing-box 1.14+ 渲染器：
//! - 新版带 `type` 的 DNS 服务器（含 `local` 引导解析 + `route.default_domain_resolver` 防代理域名解析环）
//! - WireGuard 统一输出为顶层 `endpoints`（legacy wireguard outbound 已在 1.13 移除）
//! - 原生支持 AnyTLS、REALITY、uTLS、ECH；策略组使用 `selector` / `urltest` 并将 `DIRECT` 归一为 `direct`

use crate::ir::{NodeIR, Tls, Transport};
use crate::resolve::PlanResponse;
use serde_json::{Map, Value, json};

fn parse_mbps(raw: &str) -> Option<u32> {
    let digits: String = raw.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    let v = digits.parse::<u32>().ok()?;
    (v > 0).then_some(v)
}

fn format_cidr(addr: &str, default_prefix: u8) -> String {
    let trimmed = addr.trim();
    if trimmed.contains('/') {
        trimmed.to_string()
    } else {
        format!("{trimmed}/{default_prefix}")
    }
}

fn vless_or_vmess_network(t: &Transport) -> (&str, Option<Value>) {
    match t.network() {
        "ws" => {
            let mut m = Map::new();
            m.insert("type".into(), json!("ws"));
            m.insert("path".into(), json!(if t.ws_path.is_empty() { "/" } else { &t.ws_path }));
            if !t.ws_host.is_empty() {
                m.insert("headers".into(), json!({"Host": t.ws_host}));
            }
            if let Some(ed) = t.ws_early_data {
                m.insert("max_early_data".into(), json!(ed));
            }
            ("ws", Some(Value::Object(m)))
        }
        "grpc" => {
            let mut m = Map::new();
            m.insert("type".into(), json!("grpc"));
            if !t.grpc_service_name.is_empty() {
                m.insert("service_name".into(), json!(t.grpc_service_name));
            }
            ("grpc", Some(Value::Object(m)))
        }
        "h2" => {
            let mut m = Map::new();
            m.insert("type".into(), json!("http"));
            if !t.h2_host.is_empty() {
                m.insert("host".into(), json!(t.h2_host));
            }
            if !t.h2_path.is_empty() {
                m.insert("path".into(), json!(t.h2_path));
            }
            ("http", Some(Value::Object(m)))
        }
        "http" => {
            let mut m = Map::new();
            m.insert("type".into(), json!("http"));
            let host_header = t
                .http_headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("host"))
                .map(|(_, v)| v.as_str())
                .unwrap_or("");
            let hosts: Vec<String> = host_header
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !hosts.is_empty() {
                m.insert("host".into(), json!(hosts));
            }
            if let Some(first_path) = t.http_path.first()
                && !first_path.is_empty()
            {
                m.insert("path".into(), json!(first_path));
            }
            if !t.http_method.is_empty() {
                m.insert("method".into(), json!(t.http_method));
            }
            ("http", Some(Value::Object(m)))
        }
        _ => ("tcp", None),
    }
}

fn tls_object(tls: &Tls) -> Option<Value> {
    if !tls.enabled && !tls.is_reality() && !tls.has_ech() {
        return None;
    }
    let mut m = Map::new();
    m.insert("enabled".into(), Value::Bool(true));
    if !tls.sni.is_empty() {
        m.insert("server_name".into(), Value::String(tls.sni.clone()));
    }
    if tls.skip_cert_verify {
        m.insert("insecure".into(), Value::Bool(true));
    }
    if !tls.alpn.is_empty() {
        m.insert("alpn".into(), json!(tls.alpn));
    }
    if !tls.fingerprint.is_empty() {
        m.insert("utls".into(), json!({"enabled": true, "fingerprint": tls.fingerprint}));
    }
    if tls.is_reality() {
        m.insert(
            "reality".into(),
            json!({
                "enabled": true,
                "public_key": tls.reality_public_key,
                "short_id": tls.reality_short_id,
            }),
        );
    }
    if !tls.ech.is_empty() {
        m.insert(
            "ech".into(),
            json!({
                "enabled": true,
                "config": [tls.ech],
            }),
        );
    }
    Some(Value::Object(m))
}

fn base_outbound(n: &NodeIR) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("type".into(), Value::String("".into()));
    m.insert("tag".into(), Value::String(n.name.clone()));
    m.insert("server".into(), Value::String(n.server.clone()));
    m.insert("server_port".into(), json!(n.port));
    m
}

/// 单个节点 → sing-box 1.14+ outbound JSON 对象（wireguard 走 `wireguard_endpoint`）。
pub fn outbound_for(n: &NodeIR) -> Option<Value> {
    let mut m = base_outbound(n);
    match n.protocol.as_str() {
        "vless" => {
            m.insert("type".into(), json!("vless"));
            m.insert("uuid".into(), json!(n.uuid));
            if !n.flow.is_empty() {
                m.insert("flow".into(), json!(n.flow));
            }
            if !n.packet_encoding.is_empty() {
                m.insert("packet_encoding".into(), json!(n.packet_encoding));
            }
            let (net, net_obj) = vless_or_vmess_network(&n.transport);
            if let Some(obj) = net_obj {
                let mut merged = obj.as_object().cloned().unwrap_or_default();
                merged.insert("type".into(), json!(net));
                m.insert("transport".into(), Value::Object(merged));
            }
            if let Some(tls) = tls_object(&n.tls) {
                m.insert("tls".into(), tls);
            }
        }
        "vmess" => {
            m.insert("type".into(), json!("vmess"));
            m.insert("uuid".into(), json!(n.uuid));
            m.insert("security".into(), json!(if n.cipher.is_empty() { "auto" } else { &n.cipher }));
            m.insert("alter_id".into(), json!(n.alter_id.unwrap_or(0)));
            if !n.packet_encoding.is_empty() {
                m.insert("packet_encoding".into(), json!(n.packet_encoding));
            }
            let (_net, net_obj) = vless_or_vmess_network(&n.transport);
            if let Some(obj) = net_obj {
                m.insert("transport".into(), obj);
            }
            if let Some(tls) = tls_object(&n.tls) {
                m.insert("tls".into(), tls);
            }
        }
        "trojan" => {
            m.insert("type".into(), json!("trojan"));
            m.insert("password".into(), json!(n.password));
            let (_net, net_obj) = vless_or_vmess_network(&n.transport);
            if let Some(obj) = net_obj {
                m.insert("transport".into(), obj);
            }
            let tls = tls_object(&n.tls).unwrap_or_else(|| json!({"enabled": true}));
            m.insert("tls".into(), tls);
        }
        "ss" => {
            m.insert("type".into(), json!("shadowsocks"));
            m.insert("method".into(), json!(n.cipher));
            m.insert("password".into(), json!(n.password));
            if !n.plugin.is_empty() {
                m.insert("plugin".into(), json!(n.plugin));
                if !n.plugin_opts.is_empty() {
                    let opts: Vec<String> = n
                        .plugin_opts
                        .iter()
                        .map(|(k, v)| {
                            if v == "true" {
                                k.clone()
                            } else {
                                format!("{k}={v}")
                            }
                        })
                        .collect();
                    m.insert("plugin_opts".into(), json!(opts.join(";")));
                }
            }
        }
        "hysteria2" => {
            m.insert("type".into(), json!("hysteria2"));
            m.insert("password".into(), json!(n.password));
            if !n.obfs.is_empty() {
                let mut obfs = Map::new();
                obfs.insert("type".into(), json!(n.obfs));
                if !n.obfs_password.is_empty() {
                    obfs.insert("password".into(), json!(n.obfs_password));
                }
                m.insert("obfs".into(), Value::Object(obfs));
            }
            if let Some(up) = parse_mbps(&n.up) {
                m.insert("up_mbps".into(), json!(up));
            }
            if let Some(down) = parse_mbps(&n.down) {
                m.insert("down_mbps".into(), json!(down));
            }
            if let Some(tls) = tls_object(&n.tls) {
                m.insert("tls".into(), tls);
            }
        }
        "tuic" => {
            m.insert("type".into(), json!("tuic"));
            if !n.uuid.is_empty() {
                m.insert("uuid".into(), json!(n.uuid));
            }
            if !n.password.is_empty() {
                m.insert("password".into(), json!(n.password));
            }
            if !n.congestion_controller.is_empty() {
                m.insert("congestion_control".into(), json!(n.congestion_controller));
            }
            if !n.udp_relay_mode.is_empty() {
                m.insert("udp_relay_mode".into(), json!(n.udp_relay_mode));
            }
            if let Some(v) = n.reduce_rtt {
                m.insert("zero_rtt_handshake".into(), json!(v));
            }
            if let Some(tls) = tls_object(&n.tls) {
                m.insert("tls".into(), tls);
            }
        }
        "anytls" => {
            m.insert("type".into(), json!("anytls"));
            m.insert("password".into(), json!(n.password));
            let tls = tls_object(&n.tls).unwrap_or_else(|| json!({"enabled": true}));
            m.insert("tls".into(), tls);
            if let Some(v) = n.idle_session_check_interval {
                m.insert("idle_session_check_interval".into(), json!(format!("{v}s")));
            }
            if let Some(v) = n.idle_session_timeout {
                m.insert("idle_session_timeout".into(), json!(format!("{v}s")));
            }
            if let Some(v) = n.min_idle_session {
                m.insert("min_idle_session".into(), json!(v));
            }
        }
        "socks5" => {
            m.insert("type".into(), json!("socks"));
            m.insert("version".into(), json!("5"));
            if !n.username.is_empty() {
                m.insert("username".into(), json!(n.username));
            }
            if !n.password.is_empty() {
                m.insert("password".into(), json!(n.password));
            }
        }
        "http" => {
            m.insert("type".into(), json!("http"));
            if !n.username.is_empty() {
                m.insert("username".into(), json!(n.username));
            }
            if !n.password.is_empty() {
                m.insert("password".into(), json!(n.password));
            }
            if let Some(tls) = tls_object(&n.tls) {
                m.insert("tls".into(), tls);
            }
        }
        _ => return None,
    }
    Some(Value::Object(m))
}

/// sing-box 1.14+ 原生 WireGuard endpoint。
pub fn wireguard_endpoint(n: &NodeIR) -> Value {
    let mut local = Vec::new();
    if !n.local_address_v4.is_empty() {
        local.push(json!(format_cidr(&n.local_address_v4, 32)));
    }
    if !n.local_address_v6.is_empty() {
        local.push(json!(format_cidr(&n.local_address_v6, 128)));
    }
    let mut peer = Map::new();
    peer.insert("address".into(), json!(n.server));
    peer.insert("port".into(), json!(n.port));
    peer.insert("public_key".into(), json!(n.public_key));
    if !n.preshared_key.is_empty() {
        peer.insert("pre_shared_key".into(), json!(n.preshared_key));
    }
    peer.insert("allowed_ips".into(), json!(["0.0.0.0/0", "::/0"]));
    if !n.reserved.is_empty() {
        peer.insert("reserved".into(), json!(n.reserved));
    }
    let mut m = Map::new();
    m.insert("type".into(), json!("wireguard"));
    m.insert("tag".into(), json!(n.name));
    m.insert("address".into(), json!(local));
    m.insert("private_key".into(), json!(n.private_key));
    if let Some(mtu_v) = n.mtu {
        m.insert("mtu".into(), json!(mtu_v));
    }
    m.insert("peers".into(), json!([Value::Object(peer)]));
    Value::Object(m)
}

fn normalize_tag(name: &str) -> String {
    if name == "DIRECT" {
        "direct".into()
    } else {
        name.to_string()
    }
}

fn group_outbound(g: &crate::resolve::ResolvedGroup) -> Value {
    // sing-box 只有 selector 与 urltest
    let outbound_type = match g.group_type.as_str() {
        "url-test" | "fallback" | "load-balance" => "urltest",
        _ => "selector",
    };
    let mut proxies: Vec<String> = Vec::with_capacity(g.proxies.len());
    for p in &g.proxies {
        let tag = normalize_tag(p);
        if !proxies.contains(&tag) {
            proxies.push(tag);
        }
    }
    let mut m = Map::new();
    m.insert("type".into(), json!(outbound_type));
    m.insert("tag".into(), json!(g.name));
    m.insert("outbounds".into(), json!(proxies));
    if outbound_type == "urltest" {
        m.insert(
            "url".into(),
            json!(g.test_url.clone().unwrap_or_else(|| "http://www.gstatic.com/generate_204".into())),
        );
        m.insert("interval".into(), json!(format!("{}s", g.interval.unwrap_or(300))));
    }
    Value::Object(m)
}

/// 渲染完整 sing-box 1.14+ 配置（mode=full）或节点列表（mode=nodes）。
pub fn render_singbox(plan: &PlanResponse, mode: &str) -> Value {
    let mut outbounds: Vec<Value> = Vec::new();
    let mut endpoints: Vec<Value> = Vec::new();
    for n in &plan.nodes {
        if n.ir.protocol == "wireguard" {
            endpoints.push(wireguard_endpoint(&n.ir));
        } else if let Some(o) = outbound_for(&n.ir) {
            outbounds.push(o);
        }
    }
    for g in &plan.groups {
        outbounds.push(group_outbound(g));
    }
    if !outbounds.iter().any(|o| o.get("tag").and_then(|v| v.as_str()) == Some("direct")) {
        outbounds.push(json!({"type": "direct", "tag": "direct"}));
    }
    if mode == "nodes" {
        if endpoints.is_empty() {
            return Value::Array(outbounds);
        }
        return json!({
            "endpoints": endpoints,
            "outbounds": outbounds,
        });
    }

    let first_group = plan
        .groups
        .first()
        .map(|g| normalize_tag(&g.name))
        .unwrap_or_else(|| "direct".into());

    let mut dns_proxy = Map::new();
    dns_proxy.insert("tag".into(), json!("dns_proxy"));
    dns_proxy.insert("type".into(), json!("udp"));
    dns_proxy.insert("server".into(), json!("1.1.1.1"));
    if first_group != "direct" {
        dns_proxy.insert("detour".into(), json!(first_group));
    }

    let mut root = Map::new();
    root.insert("log".into(), json!({"level": "info"}));
    root.insert(
        "dns".into(),
        json!({
            "servers": [
                {"tag": "dns_local", "type": "local"},
                Value::Object(dns_proxy)
            ],
            "final": "dns_proxy"
        }),
    );
    if !endpoints.is_empty() {
        root.insert("endpoints".into(), Value::Array(endpoints));
    }
    root.insert("outbounds".into(), Value::Array(outbounds));
    root.insert(
        "route".into(),
        json!({
            "auto_detect_interface": true,
            "default_domain_resolver": "dns_local",
            "final": first_group,
        }),
    );
    Value::Object(root)
}

/// 完整渲染入口，返回格式化 JSON 文本。
pub fn render_singbox_text(plan: &PlanResponse, mode: &str) -> String {
    let value = render_singbox(plan, mode);
    serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::{NodeSource, PlanRequest, ProfileSpec, Selection, plan};

    fn plan_with(node: NodeIR) -> PlanResponse {
        let req = PlanRequest {
            profile: ProfileSpec {
                target: "singbox".into(),
                ..Default::default()
            },
            nodes: vec![NodeSource {
                node_key: "k1".into(),
                ir: node,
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
    fn vless_reality_singbox_output() {
        let n = NodeIR {
            name: "R".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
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
        let v = outbound_for(&n).unwrap();
        assert_eq!(v["type"], "vless");
        assert_eq!(v["flow"], "xtls-rprx-vision");
        assert_eq!(v["tls"]["reality"]["public_key"], "PK");
        assert_eq!(v["tls"]["utls"]["fingerprint"], "chrome");
    }

    #[test]
    fn anytls_and_ech_rendered_for_singbox_114() {
        let n = NodeIR {
            name: "A".into(),
            protocol: "anytls".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            tls: Tls {
                enabled: true,
                sni: "example.com".into(),
                ech: "base64-ech-cfg".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let v = outbound_for(&n).unwrap();
        assert_eq!(v["type"], "anytls");
        assert_eq!(v["tls"]["ech"]["enabled"], true);
        assert_eq!(v["tls"]["ech"]["config"][0], "base64-ech-cfg");
    }

    #[test]
    fn full_config_follows_singbox_114_dns_and_route_schema() {
        let n = NodeIR {
            name: "T".into(),
            protocol: "trojan".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        let p = plan_with(n);
        let v = render_singbox(&p, "full");
        assert_eq!(v["dns"]["servers"][0]["tag"], "dns_local");
        assert_eq!(v["dns"]["servers"][0]["type"], "local");
        assert_eq!(v["dns"]["servers"][1]["tag"], "dns_proxy");
        assert_eq!(v["dns"]["servers"][1]["type"], "udp");
        assert_eq!(v["dns"]["servers"][1]["server"], "1.1.1.1");
        assert_eq!(v["dns"]["servers"][1]["detour"], "选择");
        assert_eq!(v["route"]["default_domain_resolver"], "dns_local");
        assert_eq!(v["route"]["final"], "选择");
        let group = v["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["tag"] == "选择")
            .unwrap();
        let refs: Vec<&str> = group["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x.as_str())
            .collect();
        assert!(refs.contains(&"direct"));
        assert!(!refs.contains(&"DIRECT"));
    }

    #[test]
    fn nodes_mode_returns_array() {
        let n = NodeIR {
            name: "T".into(),
            protocol: "trojan".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        let p = plan_with(n);
        let v = render_singbox(&p, "nodes");
        assert!(v.is_array());
    }

    #[test]
    fn wireguard_uses_endpoints_without_double_cidr() {
        let n = NodeIR {
            name: "W".into(),
            protocol: "wireguard".into(),
            server: "example.com".into(),
            port: 51820,
            private_key: "priv".into(),
            public_key: "pub".into(),
            local_address_v4: "192.0.2.2/32".into(),
            ..Default::default()
        };
        assert!(outbound_for(&n).is_none());
        let full = render_singbox(&plan_with(n), "full");
        assert_eq!(full["endpoints"][0]["type"], "wireguard");
        assert_eq!(full["endpoints"][0]["address"][0], "192.0.2.2/32");
        assert_eq!(full["endpoints"][0]["peers"][0]["address"], "example.com");
        assert_eq!(full["endpoints"][0]["peers"][0]["public_key"], "pub");
    }

    #[test]
    fn parses_hysteria2_mbps_and_http_transport_and_omits_ws_nulls() {
        let hy2 = NodeIR {
            name: "H".into(),
            protocol: "hysteria2".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            up: "100 Mbps".into(),
            down: "200mbps".into(),
            ..Default::default()
        };
        let o = outbound_for(&hy2).unwrap();
        assert_eq!(o["up_mbps"], 100);
        assert_eq!(o["down_mbps"], 200);

        let mut ws = NodeIR {
            name: "WS".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            ..Default::default()
        };
        ws.transport.network = "ws".into();
        let ow = outbound_for(&ws).unwrap();
        assert!(ow["transport"].get("headers").is_none());
        assert!(ow["transport"].get("max_early_data").is_none());

        let mut http = NodeIR {
            name: "HTTP".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            ..Default::default()
        };
        http.transport.network = "http".into();
        http.transport.http_path = vec!["/a".into()];
        http.transport.http_headers.insert("Host".into(), "cdn.example.com".into());
        let oh = outbound_for(&http).unwrap();
        assert_eq!(oh["transport"]["host"][0], "cdn.example.com");
        assert_eq!(oh["transport"]["path"], "/a");
    }
}
