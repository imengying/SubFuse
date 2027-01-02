//! Mihomo YAML 渲染器：确定性手写序列化（不用 serde_yaml / regex）。

use crate::ir::{NodeIR, Tls, Transport};
use crate::resolve::{PlanResponse, ResolvedGroup};

pub fn yaml_quote(s: &str) -> String {
    // 只在需要时加引号，保证输出确定性
    let needs_quote = s.is_empty()
        || s.starts_with(' ')
        || s.ends_with(' ')
        || s.contains(':')
        || s.contains('#')
        || s.contains('"')
        || s.contains('\'')
        || s.contains('\n')
        || s.contains('\t')
        || s.contains('{')
        || s.contains('}')
        || s.contains('[')
        || s.contains(']')
        || s.starts_with("- ")
        || s.starts_with("? ")
        || s == "-"
        || s == "?"
        || s.contains(',')
        || s.contains('&')
        || s.contains('*')
        || s.contains('!')
        || s.contains('|')
        || s.contains('>')
        || s.contains('%')
        || s.contains('@')
        || s.contains('`')
        || matches!(s, "true" | "false" | "null" | "~" | "yes" | "no" | "on" | "off")
        || s.parse::<f64>().is_ok();
    if needs_quote || s.chars().any(char::is_control) {
        serde_json::to_string(s).expect("string is serializable")
    } else {
        s.to_string()
    }
}

fn push_scalar(out: &mut String, indent: &str, key: &str, value: &str) {
    out.push_str(indent);
    out.push_str(key);
    out.push_str(": ");
    out.push_str(&yaml_quote(value));
    out.push('\n');
}

fn push_bool(out: &mut String, indent: &str, key: &str, value: bool) {
    out.push_str(indent);
    out.push_str(key);
    out.push_str(if value { ": true\n" } else { ": false\n" });
}

fn push_num(out: &mut String, indent: &str, key: &str, value: impl std::fmt::Display) {
    out.push_str(indent);
    out.push_str(key);
    out.push_str(": ");
    out.push_str(&value.to_string());
    out.push('\n');
}

fn push_list(out: &mut String, indent: &str, key: &str, items: &[String]) {
    if items.is_empty() {
        return;
    }
    out.push_str(indent);
    out.push_str(key);
    out.push_str(":\n");
    for item in items {
        out.push_str(indent);
        out.push_str("  - ");
        out.push_str(&yaml_quote(item));
        out.push('\n');
    }
}

/// 渲染单个节点的 Mihomo YAML 片段。
pub fn render_proxy(out: &mut String, n: &NodeIR) {
    let ind = "    ";
    out.push_str("  - name: ");
    out.push_str(&yaml_quote(&n.name));
    out.push('\n');
    push_scalar(out, ind, "type", &n.protocol);
    push_scalar(out, ind, "server", &n.server);
    push_num(out, ind, "port", n.port);

    match n.protocol.as_str() {
        "vless" => {
            push_scalar(out, ind, "uuid", &n.uuid);
            if !n.flow.is_empty() {
                push_scalar(out, ind, "flow", &n.flow);
            }
            if !n.encryption.is_empty() {
                push_scalar(out, ind, "encryption", &n.encryption);
            }
            if !n.packet_encoding.is_empty() {
                push_scalar(out, ind, "packet-encoding", &n.packet_encoding);
            }
        }
        "vmess" => {
            push_scalar(out, ind, "uuid", &n.uuid);
            push_num(out, ind, "alterId", n.alter_id.unwrap_or(0));
            push_scalar(out, ind, "cipher", if n.cipher.is_empty() { "auto" } else { &n.cipher });
            if !n.packet_encoding.is_empty() {
                push_scalar(out, ind, "packet-encoding", &n.packet_encoding);
            }
        }
        "trojan" => push_scalar(out, ind, "password", &n.password),
        "ss" => {
            push_scalar(out, ind, "cipher", &n.cipher);
            push_scalar(out, ind, "password", &n.password);
            if !n.plugin.is_empty() {
                push_scalar(out, ind, "plugin", &n.plugin);
                if !n.plugin_opts.is_empty() {
                    out.push_str(ind);
                    out.push_str("plugin-opts:\n");
                    let mut keys: Vec<&String> = n.plugin_opts.keys().collect();
                    keys.sort();
                    for k in keys {
                        push_scalar(out, "      ", k, &n.plugin_opts[k]);
                    }
                }
            }
        }
        "hysteria2" => {
            push_scalar(out, ind, "password", &n.password);
            if !n.up.is_empty() {
                push_scalar(out, ind, "up", &n.up);
            }
            if !n.down.is_empty() {
                push_scalar(out, ind, "down", &n.down);
            }
            if !n.obfs.is_empty() {
                push_scalar(out, ind, "obfs", &n.obfs);
            }
            if !n.obfs_password.is_empty() {
                push_scalar(out, ind, "obfs-password", &n.obfs_password);
            }
            if !n.ports.is_empty() {
                push_scalar(out, ind, "ports", &n.ports);
            }
            if let Some(h) = n.hop_interval {
                push_num(out, ind, "hop-interval", h);
            }
        }
        "tuic" => {
            if !n.uuid.is_empty() {
                push_scalar(out, ind, "uuid", &n.uuid);
            }
            if !n.password.is_empty() {
                push_scalar(out, ind, "password", &n.password);
            }
            if !n.congestion_controller.is_empty() {
                push_scalar(out, ind, "congestion-controller", &n.congestion_controller);
            }
            if !n.udp_relay_mode.is_empty() {
                push_scalar(out, ind, "udp-relay-mode", &n.udp_relay_mode);
            }
            if let Some(v) = n.reduce_rtt {
                push_bool(out, ind, "reduce-rtt", v);
            }
            if let Some(v) = n.disable_sni {
                push_bool(out, ind, "disable-sni", v);
            }
            if let Some(v) = n.heartbeat_interval {
                push_num(out, ind, "heartbeat-interval", v);
            }
        }
        "anytls" => {
            push_scalar(out, ind, "password", &n.password);
            if let Some(v) = n.idle_session_check_interval {
                push_num(out, ind, "idle-session-check-interval", v);
            }
            if let Some(v) = n.idle_session_timeout {
                push_num(out, ind, "idle-session-timeout", v);
            }
            if let Some(v) = n.min_idle_session {
                push_num(out, ind, "min-idle-session", v);
            }
        }
        "tsubasa" => {
            if !n.ports.is_empty() {
                push_scalar(out, ind, "ports", &n.ports);
            }
            push_scalar(out, ind, "password", &n.password);
            if let Some(mtu) = n.mtu {
                push_num(out, ind, "mtu", mtu);
            }
            if let Some(ts) = &n.tsubasa {
                if let Some(v) = ts.paths {
                    push_num(out, ind, "paths", v);
                }
                push_list(out, ind, "also", &ts.also);
                push_list(out, ind, "servers", &ts.servers);
                if !ts.keepalive.is_empty() {
                    push_scalar(out, ind, "keepalive", &ts.keepalive);
                }
                if !ts.hop.is_empty() {
                    push_scalar(out, ind, "hop", &ts.hop);
                }
                if !ts.window.is_empty() {
                    push_scalar(out, ind, "window", &ts.window);
                }
                if !ts.policy.is_empty() {
                    push_scalar(out, ind, "policy", &ts.policy);
                }
                if let Some(v) = ts.calibrate {
                    push_bool(out, ind, "calibrate", v);
                }
                if !ts.calibrate_sizes.is_empty() {
                    out.push_str(ind);
                    out.push_str("calibrate-sizes:\n");
                    for s in &ts.calibrate_sizes {
                        out.push_str("      - ");
                        out.push_str(&s.to_string());
                        out.push('\n');
                    }
                }
                if let Some(v) = ts.calibrate_min {
                    push_num(out, ind, "calibrate-min", v);
                }
                if let Some(v) = ts.calibrate_max {
                    push_num(out, ind, "calibrate-max", v);
                }
                if let Some(v) = ts.calibrate_repeat {
                    push_num(out, ind, "calibrate-repeat", v);
                }
                if !ts.calibrate_timeout.is_empty() {
                    push_scalar(out, ind, "calibrate-timeout", &ts.calibrate_timeout);
                }
                if !ts.calibrate_interval.is_empty() {
                    push_scalar(out, ind, "calibrate-interval", &ts.calibrate_interval);
                }
                if let Some(v) = ts.pmtu {
                    push_bool(out, ind, "pmtu", v);
                }
                if !ts.conn_window.is_empty() {
                    push_scalar(out, ind, "conn-window", &ts.conn_window);
                }
                if !ts.stream_window.is_empty() {
                    push_scalar(out, ind, "stream-window", &ts.stream_window);
                }
                if !ts.stream_send_buffer.is_empty() {
                    push_scalar(out, ind, "stream-send-buffer", &ts.stream_send_buffer);
                }
                if !ts.max_rate.is_empty() {
                    push_scalar(out, ind, "max-rate", &ts.max_rate);
                }
                if let Some(v) = ts.tail_repair {
                    push_bool(out, ind, "tail-repair", v);
                }
                if let Some(v) = ts.reorder {
                    push_bool(out, ind, "reorder", v);
                }
                if !ts.reorder_hold.is_empty() {
                    push_scalar(out, ind, "reorder-hold", &ts.reorder_hold);
                }
                if let Some(v) = ts.reorder_depth {
                    push_num(out, ind, "reorder-depth", v);
                }
                if let Some(v) = ts.cc {
                    push_bool(out, ind, "cc", v);
                }
                if let Some(v) = ts.fec {
                    push_bool(out, ind, "fec", v);
                }
                if let Some(v) = ts.fec_gen {
                    push_num(out, ind, "fec-gen", v);
                }
                if !ts.fec_flush.is_empty() {
                    push_scalar(out, ind, "fec-flush", &ts.fec_flush);
                }
                if let Some(v) = ts.fec_min {
                    push_num(out, ind, "fec-min", v);
                }
                if let Some(v) = ts.fec_max {
                    push_num(out, ind, "fec-max", v);
                }
                if !ts.fec_target.is_empty() {
                    if ts.fec_target.parse::<f64>().is_ok() {
                        out.push_str(ind);
                        out.push_str("fec-target: ");
                        out.push_str(&ts.fec_target);
                        out.push('\n');
                    } else {
                        push_scalar(out, ind, "fec-target", &ts.fec_target);
                    }
                }
                if !ts.fec_adapt.is_empty() {
                    push_scalar(out, ind, "fec-adapt", &ts.fec_adapt);
                }
                if let Some(v) = ts.harq {
                    push_bool(out, ind, "harq", v);
                }
                if let Some(v) = ts.obfs {
                    push_bool(out, ind, "obfs", v);
                }
                if !ts.obfs_prefix.is_empty() {
                    push_scalar(out, ind, "obfs-prefix", &ts.obfs_prefix);
                }
                if !ts.autotune.is_empty() {
                    push_scalar(out, ind, "autotune", &ts.autotune);
                }
                if !ts.look.is_empty() {
                    push_scalar(out, ind, "look", &ts.look);
                }
                if !ts.look_name.is_empty() {
                    push_scalar(out, ind, "look-name", &ts.look_name);
                }
                if !ts.hello.is_empty() {
                    push_scalar(out, ind, "hello", &ts.hello);
                }
                if let Some(v) = ts.renew_flows {
                    push_bool(out, ind, "renew-flows", v);
                }
                if let Some(v) = ts.rests {
                    push_bool(out, ind, "rests", v);
                }
            }
        }
        "wireguard" => {
            push_scalar(out, ind, "private-key", &n.private_key);
            if !n.public_key.is_empty() {
                push_scalar(out, ind, "public-key", &n.public_key);
            }
            if !n.preshared_key.is_empty() {
                push_scalar(out, ind, "pre-shared-key", &n.preshared_key);
            }
            if !n.local_address_v4.is_empty() {
                push_scalar(out, ind, "ip", &n.local_address_v4);
            }
            if !n.local_address_v6.is_empty() {
                push_scalar(out, ind, "ipv6", &n.local_address_v6);
            }
            if let Some(mtu) = n.mtu {
                push_num(out, ind, "mtu", mtu);
            }
            if let Some(ka) = n.keepalive {
                push_num(out, ind, "keepalive", ka);
            }
            if !n.reserved.is_empty() {
                out.push_str(ind);
                out.push_str("reserved:\n");
                for b in &n.reserved {
                    out.push_str("      - ");
                    out.push_str(&b.to_string());
                    out.push('\n');
                }
            }
            push_list(out, ind, "dns", &n.dns);
        }
        "socks5" | "http" => {
            if !n.username.is_empty() {
                push_scalar(out, ind, "username", &n.username);
            }
            if !n.password.is_empty() {
                push_scalar(out, ind, "password", &n.password);
            }
        }
        _ => {}
    }

    if n.protocol != "wireguard" {
        if let Some(udp) = n.udp {
            push_bool(out, ind, "udp", udp);
        }
        if let Some(tfo) = n.tfo {
            push_bool(out, ind, "tfo", tfo);
        }
    }

    if n.protocol != "tsubasa" {
        render_tls(out, ind, &n.tls, n.protocol.as_str());
        render_transport(out, ind, &n.transport);
    }
}

fn render_tls(out: &mut String, ind: &str, tls: &Tls, protocol: &str) {
    if tls.enabled || tls.is_reality() {
        push_bool(out, ind, "tls", true);
    }
    if !tls.sni.is_empty() {
        // mihomo: vless/vmess 用 servername，trojan/hysteria2/tuic/anytls 用 sni
        let key = match protocol {
            "vless" | "vmess" => "servername",
            _ => "sni",
        };
        push_scalar(out, ind, key, &tls.sni);
    }
    if !tls.fingerprint.is_empty() {
        push_scalar(out, ind, "client-fingerprint", &tls.fingerprint);
    }
    push_list(out, ind, "alpn", &tls.alpn);
    if tls.skip_cert_verify {
        push_bool(out, ind, "skip-cert-verify", true);
    }
    if tls.is_reality() {
        out.push_str(ind);
        out.push_str("reality-opts:\n");
        if !tls.reality_public_key.is_empty() {
            push_scalar(out, "      ", "public-key", &tls.reality_public_key);
        }
        if !tls.reality_short_id.is_empty() {
            push_scalar(out, "      ", "short-id", &tls.reality_short_id);
        }
    }
    if !tls.ech.is_empty() {
        out.push_str(ind);
        out.push_str("ech-opts:\n");
        push_bool(out, "      ", "enable", true);
        push_scalar(out, "      ", "config", &tls.ech);
    }
    if !tls.certificate_pin_sha256.is_empty() {
        push_scalar(out, ind, "fingerprint", &tls.certificate_pin_sha256);
    }
}

fn render_transport(out: &mut String, ind: &str, t: &Transport) {
    let network = t.network();
    if network == "tcp" {
        return;
    }
    push_scalar(out, ind, "network", network);
    match network {
        "ws" => {
            out.push_str(ind);
            out.push_str("ws-opts:\n");
            if !t.ws_path.is_empty() {
                push_scalar(out, "      ", "path", &t.ws_path);
            }
            if !t.ws_host.is_empty() {
                out.push_str("      headers:\n");
                push_scalar(out, "        ", "Host", &t.ws_host);
            }
            if let Some(ed) = t.ws_early_data {
                push_num(out, "      ", "max-early-data", ed);
            }
        }
        "grpc" => {
            out.push_str(ind);
            out.push_str("grpc-opts:\n");
            if !t.grpc_service_name.is_empty() {
                push_scalar(out, "      ", "grpc-service-name", &t.grpc_service_name);
            }
        }
        "h2" => {
            out.push_str(ind);
            out.push_str("h2-opts:\n");
            if !t.h2_path.is_empty() {
                push_scalar(out, "      ", "path", &t.h2_path);
            }
            push_list(out, "      ", "host", &t.h2_host);
        }
        "http" => {
            out.push_str(ind);
            out.push_str("http-opts:\n");
            if !t.http_method.is_empty() {
                push_scalar(out, "      ", "method", &t.http_method);
            }
            push_list(out, "      ", "path", &t.http_path);
            if !t.http_headers.is_empty() {
                out.push_str("      headers:\n");
                let mut keys: Vec<&String> = t.http_headers.keys().collect();
                keys.sort();
                for k in keys {
                    out.push_str("        ");
                    out.push_str(k);
                    out.push_str(":\n");
                    out.push_str("          - ");
                    out.push_str(&yaml_quote(&t.http_headers[k]));
                    out.push('\n');
                }
            }
        }
        "xhttp" => {
            out.push_str(ind);
            out.push_str("xhttp-opts:\n");
            if !t.xhttp_path.is_empty() {
                push_scalar(out, "      ", "path", &t.xhttp_path);
            }
            if !t.xhttp_host.is_empty() {
                push_scalar(out, "      ", "host", &t.xhttp_host);
            }
            if !t.xhttp_mode.is_empty() {
                push_scalar(out, "      ", "mode", &t.xhttp_mode);
            }
            let mut keys: Vec<&String> = t.xhttp_extra.keys().collect();
            keys.sort();
            for k in keys {
                push_scalar(out, "      ", k, &t.xhttp_extra[k]);
            }
        }
        _ => {}
    }
}

fn render_group(out: &mut String, g: &ResolvedGroup) {
    out.push_str("  - name: ");
    out.push_str(&yaml_quote(&g.name));
    out.push('\n');
    push_scalar(out, "    ", "type", "select");
    out.push_str("    proxies:\n");
    for p in &g.proxies {
        out.push_str("      - ");
        out.push_str(&yaml_quote(p));
        out.push('\n');
    }
}

/// 渲染完整 Mihomo 配置。
pub fn render_mihomo(plan: &PlanResponse, profile_name: &str) -> String {
    let mut out = String::new();
    out.push_str("mixed-port: 7890\n");
    out.push_str("allow-lan: false\n");
    out.push_str("mode: rule\n");
    out.push_str("log-level: info\n");
    out.push('\n');
    out.push_str("proxies:\n");
    for (i, n) in plan.nodes.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        render_proxy(&mut out, &n.ir);
    }
    out.push('\n');
    out.push_str("proxy-groups:\n");
    for g in &plan.groups {
        render_group(&mut out, g);
    }
    out.push('\n');
    out.push_str("rules:\n");
    let group = plan.groups.first().map(|g| g.name.as_str()).unwrap_or("DIRECT");
    out.push_str("  - ");
    out.push_str(&yaml_quote(&format!("MATCH,{group}")));
    out.push('\n');
    let _ = profile_name;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::{PlanRequest, ProfileSpec, Selection, NodeSource};
    use crate::resolve::plan as do_plan;

    fn sample_plan() -> PlanResponse {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![NodeSource {
                node_key: "k1".into(),
                ir: NodeIR {
                    name: "节点 A".into(),
                    protocol: "vless".into(),
                    server: "example.com".into(),
                    port: 443,
                    uuid: "11111111-2222-3333-4444-555555555555".into(),
                    flow: "xtls-rprx-vision".into(),
                    tls: Tls {
                        enabled: true,
                        sni: "www.example.com".into(),
                        fingerprint: "chrome".into(),
                        reality_public_key: "PUBKEY".into(),
                        reality_short_id: "abcd".into(),
                        ..Default::default()
                    },
                    ..Default::default()
                },
                source_name: "源A".into(),
                source_id: 1,
            }],
            selections: vec![Selection {
                node_key: "k1".into(),
                position: 0,
                name_override: None,
            }],
            groups: vec![],
        };
        do_plan(&req)
    }

    #[test]
    fn renders_full_mihomo_yaml_with_groups_and_rules() {
        let p = sample_plan();
        let yaml = render_mihomo(&p, "测试");
        assert!(yaml.contains("mixed-port: 7890"));
        assert!(yaml.contains("proxies:"));
        assert!(yaml.contains("- name: 节点 A"));
        assert!(yaml.contains("servername: www.example.com"));
        assert!(yaml.contains("reality-opts:"));
        assert!(yaml.contains("public-key: PUBKEY"));
        assert!(yaml.contains("proxy-groups:"));
        assert!(yaml.contains("rules:"));
        assert!(yaml.contains(r#"- "MATCH,选择""#));
        assert!(yaml.contains("flow: xtls-rprx-vision"));
    }

    #[test]
    fn quotes_special_names_deterministically() {
        assert_eq!(yaml_quote("simple"), "simple");
        assert_eq!(yaml_quote("a: b"), "\"a: b\"");
        assert_eq!(yaml_quote("true"), "\"true\"");
    }

    #[test]
    fn renders_ws_and_xhttp_opts() {
        let mut n = NodeIR {
            name: "WS".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            transport: Transport {
                network: "ws".into(),
                ws_path: "/ws".into(),
                ws_host: "cdn.example.com".into(),
                ws_early_data: Some(2048),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut out = String::new();
        render_proxy(&mut out, &n);
        assert!(out.contains("network: ws"));
        assert!(out.contains("path: /ws"));
        assert!(out.contains("Host: cdn.example.com"));
        assert!(out.contains("max-early-data: 2048"));
        n.transport = Transport {
            network: "xhttp".into(),
            xhttp_path: "/x".into(),
            xhttp_mode: "auto".into(),
            ..Default::default()
        };
        let mut out2 = String::new();
        render_proxy(&mut out2, &n);
        assert!(out2.contains("xhttp-opts:"));
        assert!(out2.contains("mode: auto"));
    }

    #[test]
    fn deterministic_output_across_repeated_calls() {
        let p = sample_plan();
        let a = render_mihomo(&p, "x");
        let b = render_mihomo(&p, "x");
        assert_eq!(a, b);
    }

    #[test]
    fn rendered_mihomo_yaml_has_valid_indentation_and_roundtrips() {
        let p = sample_plan();
        let yaml = render_mihomo(&p, "x");
        assert!(yaml.contains("  - name: 节点 A\n    type: vless\n    server: example.com\n    port: 443\n"));
        assert!(yaml.contains("    reality-opts:\n      public-key: PUBKEY\n      short-id: abcd\n"));
        let (parsed, warnings) = crate::parse::yaml::parse_clash_yaml(&yaml);
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "节点 A");
        assert_eq!(parsed[0].server, "example.com");
        assert_eq!(parsed[0].port, 443);
        assert_eq!(parsed[0].tls.reality_public_key, "PUBKEY");
        assert_eq!(parsed[0].tls.reality_short_id, "abcd");
    }

    #[test]
    fn ech_opts_emits_boolean_enable() {
        let n = NodeIR {
            name: "ECH".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            uuid: "u".into(),
            tls: Tls {
                enabled: true,
                ech: "cfg".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut out = String::new();
        render_proxy(&mut out, &n);
        assert!(out.contains("    ech-opts:\n      enable: true\n      config: cfg\n"));
    }

    #[test]
    fn separates_consecutive_proxies_with_blank_line_and_roundtrips() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![
                NodeSource {
                    node_key: "k1".into(),
                    ir: NodeIR {
                        name: "节点 A".into(),
                        protocol: "trojan".into(),
                        server: "a.example.com".into(),
                        port: 443,
                        password: "pw1".into(),
                        tls: Tls { enabled: true, ..Default::default() },
                        ..Default::default()
                    },
                    source_name: "源A".into(),
                    source_id: 1,
                },
                NodeSource {
                    node_key: "k2".into(),
                    ir: NodeIR {
                        name: "节点 B".into(),
                        protocol: "trojan".into(),
                        server: "b.example.com".into(),
                        port: 443,
                        password: "pw2".into(),
                        tls: Tls { enabled: true, ..Default::default() },
                        ..Default::default()
                    },
                    source_name: "源A".into(),
                    source_id: 1,
                },
            ],
            selections: vec![
                Selection { node_key: "k1".into(), position: 0, name_override: None },
                Selection { node_key: "k2".into(), position: 1, name_override: None },
            ],
            groups: vec![],
        };
        let p = do_plan(&req);
        let yaml = render_mihomo(&p, "多节点");
        assert!(yaml.contains("proxies:\n  - name: 节点 A\n"));
        assert!(yaml.contains("\n\n  - name: 节点 B\n"));
        let (parsed, warnings) = crate::parse::yaml::parse_clash_yaml(&yaml);
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "节点 A");
        assert_eq!(parsed[1].name, "节点 B");
    }

    #[test]
    fn tsubasa_renders_mihomo_yaml_and_roundtrips() {
        let ts = crate::ir::TsubasaOpts {
            paths: Some(2),
            also: vec!["2001:db8::1".into(), "192.0.2.10:15301".into()],
            servers: vec!["backup.example.com:15300".into()],
            look: "quic".into(),
            look_name: "www.cloudflare.com".into(),
            hello: "browser".into(),
            fec: Some(true),
            fec_target: "0.001".into(),
            ..Default::default()
        };
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![NodeSource {
                node_key: "k-ts".into(),
                ir: NodeIR {
                    name: "Tsubasa 节点".into(),
                    protocol: "tsubasa".into(),
                    server: "ts.example.com".into(),
                    port: 15300,
                    ports: "443,8443-8445".into(),
                    password: "secret-password".into(),
                    mtu: Some(1452),
                    udp: Some(true),
                    tsubasa: Some(ts),
                    ..Default::default()
                },
                source_name: "源A".into(),
                source_id: 1,
            }],
            selections: vec![Selection {
                node_key: "k-ts".into(),
                position: 0,
                name_override: None,
            }],
            groups: vec![],
        };
        let p = do_plan(&req);
        let yaml = render_mihomo(&p, "ts");
        assert!(yaml.contains("type: tsubasa"));
        assert!(yaml.contains(r#"ports: "443,8443-8445""#));
        assert!(yaml.contains("password: secret-password"));
        assert!(yaml.contains("look: quic"));
        assert!(yaml.contains("look-name: www.cloudflare.com"));
        assert!(yaml.contains("hello: browser"));
        assert!(yaml.contains("fec-target: 0.001"));
        let (parsed, warnings) = crate::parse::yaml::parse_clash_yaml(&yaml);
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].protocol, "tsubasa");
        assert_eq!(parsed[0].ports, "443,8443-8445");
        let parsed_ts = parsed[0].tsubasa.as_ref().unwrap();
        assert_eq!(parsed_ts.look, "quic");
        assert_eq!(parsed_ts.look_name, "www.cloudflare.com");
        assert_eq!(parsed_ts.hello, "browser");
        assert_eq!(parsed_ts.fec_target, "0.001");
        assert_eq!(parsed_ts.also, vec!["2001:db8::1", "192.0.2.10:15301"]);
    }
}
