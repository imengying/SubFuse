//! sing-box 渲染器：1.11 与 1.12+ 两套字段形态。

use crate::capability::Target;
use crate::ir::{NodeIR, Tls, Transport};
use crate::resolve::PlanResponse;
use serde_json::{Map, Value, json};

fn vless_or_vmess_network(t: &Transport) -> (&str, Option<Value>) {
    match t.network() {
        "ws" => (
            "ws",
            Some(json!({
                "type": "ws",
                "path": if t.ws_path.is_empty() { "/" } else { &t.ws_path },
                "headers": if t.ws_host.is_empty() { None::<Value> } else { Some(json!({"Host": t.ws_host})) },
                "max_early_data": t.ws_early_data,
            })),
        ),
        "grpc" => (
            "grpc",
            Some(json!({
                "type": "grpc",
                "service_name": t.grpc_service_name,
            })),
        ),
        "h2" => (
            "http",
            Some(json!({
                "type": "http",
                "host": t.h2_host,
                "path": t.h2_path,
            })),
        ),
        "http" => (
            "http",
            Some(json!({
                "type": "http",
                "host": t.h2_host,
                "path": if t.http_path.is_empty() { String::new() } else { t.http_path.join(",") },
            })),
        ),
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
            if !n.up.is_empty() {
                m.insert("up_mbps".into(), json!(n.up.parse::<u32>().unwrap_or(0)));
            }
            if !n.down.is_empty() {
                m.insert("down_mbps".into(), json!(n.down.parse::<u32>().unwrap_or(0)));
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
            m.insert("type".into(), json!("wireguard"));
            m.remove("server");
            m.remove("server_port");
            m.insert("interface_name".into(), json!("wg0"));
            let mut local = Vec::new();
            if !n.local_address_v4.is_empty() {
                local.push(json!(format!("{}/32", n.local_address_v4)));
            }
            if !n.local_address_v6.is_empty() {
                local.push(json!(format!("{}/128", n.local_address_v6)));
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
            let mut mtu = Map::new();
            mtu.insert("mtu".into(), json!(n.mtu.unwrap_or(1420)));
            mtu.insert("address".into(), json!(local));
            mtu.insert("private_key".into(), json!(n.private_key));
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

fn group_outbound(g: &crate::resolve::ResolvedGroup) -> Value {
    let outbound_type = match g.group_type.as_str() {
        "url-test" | "fallback" => "urltest",
        "load-balance" => "loadbalance",
        _ => "selector",
    };
    let mut m = Map::new();
    m.insert("type".into(), json!(outbound_type));
    m.insert("tag".into(), json!(g.name));
    m.insert("outbounds".into(), json!(g.proxies));
    match g.group_type.as_str() {
        "url-test" | "fallback" => {
            m.insert(
                "url".into(),
                json!(g.test_url.clone().unwrap_or_else(|| "http://www.gstatic.com/generate_204".into())),
            );
            m.insert("interval".into(), json!(format!("{}s", g.interval.unwrap_or(300))));
        }
        "load-balance" => {
            let strategy = match g.strategy.as_deref() {
                Some("round-robin") => "round-robin",
                Some("consistent-hashing") => "consistent-hashing",
                _ => "consistent-hashing",
            };
            m.insert(
                "url".into(),
                json!(g.test_url.clone().unwrap_or_else(|| "http://www.gstatic.com/generate_204".into())),
            );
            m.insert("interval".into(), json!(format!("{}s", g.interval.unwrap_or(300))));
            m.insert("strategy".into(), json!(strategy));
        }
        _ => {}
    }
    Value::Object(m)
}

/// 渲染完整 sing-box 配置（1.11 / 1.12+）。
pub fn render_singbox(plan: &PlanResponse, target: Target, mode: &str) -> Value {
    let mut outbounds: Vec<Value> = Vec::new();
    for n in &plan.nodes {
        if let Some(o) = outbound_for(&n.ir, target) {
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
        return Value::Array(outbounds);
    }

    let mut root = Map::new();
    root.insert("log".into(), json!({"level": "info"}));
    if target == Target::SingBox112 {
        root.insert(
            "dns".into(),
            json!({
                "servers": [{"tag": "dns_proxy", "address": "1.1.1.1", "detour": "selector"}],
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
    root.insert("outbounds".into(), Value::Array(outbounds));
    let first_group = plan
        .groups
        .first()
        .map(|g| g.name.clone())
        .unwrap_or_else(|| "direct".into());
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
    fn wireguard_outbound_shapes() {
        let n = NodeIR {
            name: "W".into(),
            protocol: "wireguard".into(),
            server: "example.com".into(),
            port: 51820,
            private_key: "priv".into(),
            public_key: "pub".into(),
            local_address_v4: "192.0.2.2".into(),
            ..Default::default()
        };
        let v = outbound_for(&n, Target::SingBox112).unwrap();
        assert_eq!(v["type"], "wireguard");
        assert_eq!(v["peers"][0]["public_key"], "pub");
    }
}
