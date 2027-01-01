//! sing-box 渲染器：1.11 与 1.12+ 两套字段形态。

use crate::capability::Target;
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

fn tls_object(tls: &Tls, target: Target) -> Option<Value> {
    if !tls.enabled && !tls.is_reality() {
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
    if !tls.ech.is_empty() && target == Target::Mihomo {
        // sing-box 不支持 ech：不写进对象（能力矩阵已过滤）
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

/// 单个节点 → sing-box outbound JSON 对象；不支持时返回 None。
pub fn outbound_for(n: &NodeIR, target: Target) -> Option<Value> {
    let mut m = base_outbound(n);
    match n.protocol.as_str() {
        "vless" => {
            m.insert("type".into(), json!("vless"));
            m.insert("uuid".into(), json!(n.uuid));
            if !n.flow.is_empty() {
                m.insert("flow".into(), json!(n.flow));
            }
            let (net, net_obj) = vless_or_vmess_network(&n.transport);
            if let Some(obj) = net_obj {
                // 合并 type 字段
                let mut merged = obj.as_object().cloned().unwrap_or_default();
                merged.insert("type".into(), json!(net));
                m.insert("transport".into(), Value::Object(merged));
            }
            if let Some(tls) = tls_object(&n.tls, target) {
                m.insert("tls".into(), tls);
            }
        }
        "vmess" => {
            m.insert("type".into(), json!("vmess"));
            m.insert("uuid".into(), json!(n.uuid));
            m.insert("security".into(), json!(if n.cipher.is_empty() { "auto" } else { &n.cipher }));
            m.insert("alter_id".into(), json!(n.alter_id.unwrap_or(0)));
            let (_net, net_obj) = vless_or_vmess_network(&n.transport);
            if let Some(obj) = net_obj {
                m.insert("transport".into(), obj);
            }
            if let Some(tls) = tls_object(&n.tls, target) {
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
            let tls = tls_object(&n.tls, target).unwrap_or_else(|| json!({"enabled": true}));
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
            if let Some(tls) = tls_object(&n.tls, target) {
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
            if let Some(tls) = tls_object(&n.tls, target) {
                m.insert("tls".into(), tls);
            }
        }
        "anytls" => {
            if target == Target::SingBox111 {
                return None;
            }
            m.insert("type".into(), json!("anytls"));
            m.insert("password".into(), json!(n.password));
            if let Some(tls) = tls_object(&n.tls, target) {
                m.insert("tls".into(), tls);
            }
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
        "wireguard" => {
            // sing-box 1.12+ 移除 legacy wireguard outbound，统一放在顶层 endpoints
            if target == Target::SingBox112 {
                return None;
            }
            m.insert("type".into(), json!("wireguard"));
            m.remove("server");
            m.remove("server_port");
            let mut local = Vec::new();
            if !n.local_address_v4.is_empty() {
                local.push(json!(format_cidr(&n.local_address_v4, 32)));
            }
            if !n.local_address_v6.is_empty() {
                local.push(json!(format_cidr(&n.local_address_v6, 128)));
            }
            let mut peer = Map::new();
            peer.insert("server".into(), json!(n.server));
            peer.insert("server_port".into(), json!(n.port));
            peer.insert("public_key".into(), json!(n.public_key));
            if !n.preshared_key.is_empty() {
                peer.insert("pre_shared_key".into(), json!(n.preshared_key));
            }
            if !n.reserved.is_empty() {
                peer.insert("reserved".into(), json!(n.reserved));
            }
            m.insert("local_address".into(), json!(local));
            m.insert("private_key".into(), json!(n.private_key));
            if let Some(mtu_v) = n.mtu {
                m.insert("mtu".into(), json!(mtu_v));
            }
            m.insert("peers".into(), json!([Value::Object(peer)]));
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
            if let Some(tls) = tls_object(&n.tls, target) {
                m.insert("tls".into(), tls);
            }
        }
        _ => return None,
    }
    Some(Value::Object(m))
}

/// sing-box 1.12+ 原生 WireGuard endpoint 形态。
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
    // sing-box 官方只有 selector 与 urltest（无 loadbalance 类型）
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

/// 渲染完整 sing-box 配置（1.11 / 1.12+）。
pub fn render_singbox(plan: &PlanResponse, target: Target, mode: &str) -> Value {
    let mut outbounds: Vec<Value> = Vec::new();
    let mut endpoints: Vec<Value> = Vec::new();
    for n in &plan.nodes {
        if target == Target::SingBox112 && n.ir.protocol == "wireguard" {
            endpoints.push(wireguard_endpoint(&n.ir));
        } else if let Some(o) = outbound_for(&n.ir, target) {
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

    let mut root = Map::new();
    root.insert("log".into(), json!({"level": "info"}));
    if target == Target::SingBox112 {
        let mut dns_server = Map::new();
        dns_server.insert("tag".into(), json!("dns_proxy"));
        dns_server.insert("type".into(), json!("udp"));
        dns_server.insert("server".into(), json!("1.1.1.1"));
        if first_group != "direct" {
            dns_server.insert("detour".into(), json!(first_group));
        }
        root.insert(
            "dns".into(),
            json!({
                "servers": [Value::Object(dns_server)],
                "final": "dns_proxy"
            }),
        );
    } else {
        root.insert(
            "dns".into(),
            json!({
                "servers": [{"tag": "dns_proxy", "address": "1.1.1.1"}],
                "final": "dns_proxy"
            }),
        );
    }
    if !endpoints.is_empty() {
        root.insert("endpoints".into(), Value::Array(endpoints));
    }
    root.insert("outbounds".into(), Value::Array(outbounds));
    root.insert(
        "route".into(),
        json!({
            "auto_detect_interface": true,
            "final": first_group,
        }),
    );
    Value::Object(root)
}

/// 完整渲染入口，返回 JSON 文本。
pub fn render_singbox_text(plan: &PlanResponse, target: Target, mode: &str) -> String {
    let value = render_singbox(plan, target, mode);
    serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::{NodeSource, PlanRequest, ProfileSpec, Selection, plan};

    fn plan_with(node: NodeIR) -> PlanResponse {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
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
        let v = outbound_for(&n, Target::SingBox112).unwrap();
        assert_eq!(v["type"], "vless");
        assert_eq!(v["flow"], "xtls-rprx-vision");
        assert_eq!(v["tls"]["reality"]["public_key"], "PK");
        assert_eq!(v["tls"]["utls"]["fingerprint"], "chrome");
    }

    #[test]
    fn anytls_rejected_on_singbox_111() {
        let n = NodeIR {
            name: "A".into(),
            protocol: "anytls".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        assert!(outbound_for(&n, Target::SingBox111).is_none());
        let v = outbound_for(&n, Target::SingBox112).unwrap();
        assert_eq!(v["type"], "anytls");
    }

    #[test]
    fn full_config_has_dns_outbounds_route() {
        let n = NodeIR {
            name: "T".into(),
            protocol: "trojan".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        let p = plan_with(n);
        let v = render_singbox(&p, Target::SingBox112, "full");
        assert!(v["dns"].is_object());
        assert!(v["outbounds"].is_array());
        assert_eq!(v["route"]["final"], "选择");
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
        let v = render_singbox(&p, Target::SingBox112, "nodes");
        assert!(v.is_array());
    }

    #[test]
    fn wireguard_uses_endpoints_on_112_and_outbounds_on_111_without_double_cidr() {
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
        let v111 = outbound_for(&n, Target::SingBox111).unwrap();
        assert_eq!(v111["type"], "wireguard");
        assert_eq!(v111["local_address"][0], "192.0.2.2/32");
        assert_eq!(v111["peers"][0]["public_key"], "pub");

        assert!(outbound_for(&n, Target::SingBox112).is_none());
        let full112 = render_singbox(&plan_with(n), Target::SingBox112, "full");
        assert_eq!(full112["endpoints"][0]["type"], "wireguard");
        assert_eq!(full112["endpoints"][0]["address"][0], "192.0.2.2/32");
        assert_eq!(full112["endpoints"][0]["peers"][0]["address"], "example.com");
    }

    #[test]
    fn singbox_112_tags_dns_detour_and_direct_are_consistent() {
        let n = NodeIR {
            name: "T".into(),
            protocol: "trojan".into(),
            server: "example.com".into(),
            port: 443,
            password: "pw".into(),
            ..Default::default()
        };
        let p = plan_with(n);
        let v = render_singbox(&p, Target::SingBox112, "full");
        assert_eq!(v["dns"]["servers"][0]["type"], "udp");
        assert_eq!(v["dns"]["servers"][0]["server"], "1.1.1.1");
        assert_eq!(v["dns"]["servers"][0]["detour"], "选择");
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
    fn singbox_parses_hysteria2_mbps_and_http_transport_and_omits_ws_nulls() {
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
        let o = outbound_for(&hy2, Target::SingBox112).unwrap();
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
        let ow = outbound_for(&ws, Target::SingBox112).unwrap();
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
        let oh = outbound_for(&http, Target::SingBox112).unwrap();
        assert_eq!(oh["transport"]["host"][0], "cdn.example.com");
        assert_eq!(oh["transport"]["path"], "/a");
    }
}
