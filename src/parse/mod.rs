pub mod preprocess;
pub mod uri;
pub mod yaml;

use crate::identity::{content_hash, credential_id, node_key, transport_identity};
use crate::ir::{
    NodeIR, ParseSourceInput, ParseSourcesRequest, ParseSourcesResponse, ParseStats, ParsedNode,
    SourceResult, Warning, is_known_protocol,
};
use crate::parse::preprocess::{Format, detect_format, maybe_decode_base64, normalize_text};
use crate::parse::uri::parse_uri_lines;
use crate::parse::yaml::parse_clash_yaml;

/// 剥离节点名开头的装饰符（emoji、空白、括号、分隔符），用于识别前缀类状态节点。
fn strip_leading_decor(s: &str) -> &str {
    s.trim_start_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '[' | ']' | '【' | '】' | '(' | ')' | '（' | '）' | '{' | '}' | '<' | '>'
                    | '|' | '｜' | '·' | '•' | '-' | '_' | '=' | ':' | '：' | '/' | '\\'
                    | '!' | '！' | '*' | '#' | '@' | '~' | '—' | '–' | '➤' | '▸' | '▶' | '★' | '☆'
            )
            || (!c.is_alphanumeric() && (c as u32) > 0x2000)
    })
}

fn matches_label_prefix(head: &str, prefixes: &[&str], allow_space: bool) -> bool {
    for prefix in prefixes {
        if let Some(rest) = head.strip_prefix(prefix) {
            let trimmed = rest.trim_start_matches([']', '】', ')', '）']);
            let had_bracket = trimmed.len() != rest.len();
            let after_ws = trimmed.trim_start();
            if after_ws.starts_with(':')
                || after_ws.starts_with('：')
                || (had_bracket && !trimmed.is_empty())
                || (allow_space && (rest.is_empty() || rest.starts_with(char::is_whitespace)))
            {
                return true;
            }
        }
    }
    false
}

/// 识别机场注入的「剩余流量 / 套餐到期 / 重置提醒 / 官网公告」类占位节点。
fn is_info_node(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();

    const INFO_PHRASES: &[&str] = &[
        "剩余流量",
        "流量剩余",
        "可用流量",
        "已用流量",
        "已使用流量",
        "总流量",
        "流量总计",
        "流量已用完",
        "流量已耗尽",
        "流量不足",
        "套餐到期",
        "套餐过期",
        "套餐已过期",
        "套餐有效期",
        "到期时间",
        "过期时间",
        "到期日期",
        "过期日期",
        "订阅到期",
        "订阅已过期",
        "账号过期",
        "账号已过期",
        "有效期至",
        "距离到期",
        "距离下次重置",
        "下次重置",
        "重置剩余",
        "重置时间",
        "流量重置",
        "请更新订阅",
        "超时请更新",
        "无法使用请更新",
        "更新订阅",
        "请及时续费",
        "最新官网",
        "官方网站",
        "永久官网",
        "官网地址",
        "最新网址",
        "备用网址",
        "永久网址",
        "地址发布页",
        "防失联",
        "remaining traffic",
        "traffic remaining",
        "traffic left",
        "data remaining",
        "data left",
        "out of traffic",
        "expire date",
        "expire time",
        "expiration",
        "valid until",
        "next reset",
        "traffic reset",
        "subscription expired",
        "update subscription",
    ];
    if INFO_PHRASES.iter().any(|p| lower.contains(p)) {
        return true;
    }

    let head = strip_leading_decor(&lower);
    const LOOSE_PREFIXES: &[&str] = &[
        "剩余",
        "到期",
        "过期",
        "有效期",
        "重置",
        "官网",
        "网址",
        "发布页",
        "通知",
        "公告",
        "客服",
        "群组",
        "tg群",
        "电报群",
        "官方群",
        "交流群",
    ];
    if matches_label_prefix(head, LOOSE_PREFIXES, true) {
        return true;
    }

    const STRICT_COLON_PREFIXES: &[&str] = &[
        "流量",
        "套餐",
        "提示",
        "说明",
        "频道",
        "续费",
        "traffic",
        "remaining",
        "expire",
        "expires",
        "expired",
        "reset",
        "website",
        "official",
        "notice",
        "announcement",
        "telegram",
        "support",
    ];
    matches_label_prefix(head, STRICT_COLON_PREFIXES, false)
}

/// 清洗单节点：trim、端口范围、协议白名单、空名兜底。
fn sanitize(n: NodeIR, warnings: &mut Vec<Warning>) -> Option<NodeIR> {
    let mut n = n;
    n.name = n.name.trim().to_string();
    n.server = n.server.trim().to_string();
    if n.server.is_empty() {
        warnings.push(Warning::new("missing_server", "节点缺少 server"));
        return None;
    }
    if n.port == 0 {
        warnings.push(Warning::new("invalid_port", "节点端口为 0"));
        return None;
    }
    n.protocol = n.protocol.trim().to_lowercase();
    if !is_known_protocol(&n.protocol) {
        warnings.push(Warning::new(
            "unsupported_protocol",
            format!("不支持的协议: {}", n.protocol),
        ));
        return None;
    }
    if let Some(field) = n.missing_required_field() {
        warnings.push(Warning::new(
            "missing_required_field",
            format!("{} 缺少{field}", n.protocol),
        ));
        return None;
    }
    if n.name.is_empty() {
        n.name = format!("{}:{}", n.server, n.port);
    }
    Some(n)
}

/// 为节点补齐指纹字段。
pub fn enrich(source_id: i64, n: NodeIR) -> ParsedNode {
    let key = node_key(source_id, &n);
    let hash = content_hash(&n);
    ParsedNode {
        node_key: key,
        content_hash: hash,
        credential_id: credential_id(&n),
        transport_identity: transport_identity(&n),
        origin_name: n.name.clone(),
        protocol: n.protocol.clone(),
        server: n.server.clone(),
        port: n.port,
        ir: n,
    }
}

/// 解析单个源的完整流程：格式嗅探 → 解码 → 协议解析 → 清洗 → 身份。
pub fn parse_source(input: &ParseSourceInput) -> SourceResult {
    let source_id = input.source_id;
    let text = normalize_text(&input.content);
    let mut warnings: Vec<Warning> = Vec::new();

    let format = match input.format_hint.as_deref() {
        Some("clash") | Some("yaml") => Format::ClashYaml,
        Some("uri") | Some("links") => Format::UriList,
        Some("base64") | Some("b64") => Format::Base64,
        _ => detect_format(&text),
    };

    let (raw_nodes, parse_warnings, format_name) = match format {
        Format::ClashYaml => {
            let (n, w) = parse_clash_yaml(&text);
            (n, w, "clash")
        }
        Format::UriList => {
            let (n, w) = parse_uri_lines(&text);
            (n, w, "uri")
        }
        Format::Base64 => {
            if let Some(decoded) = maybe_decode_base64(&text) {
                let decoded_norm = normalize_text(&decoded);
                if detect_format(&decoded_norm) == Format::ClashYaml {
                    let (n, w) = parse_clash_yaml(&decoded_norm);
                    (n, w, "base64+clash")
                } else {
                    let (n, w) = parse_uri_lines(&decoded_norm);
                    (n, w, "base64+uri")
                }
            } else {
                warnings.push(Warning::new("decode_failed", "Base64 解码失败"));
                (Vec::new(), Vec::new(), "base64")
            }
        }
        Format::Json => {
            // 尝试 JSON 形式的节点数组或 Clash JSON
            let (n, w) = parse_json_nodes(&text);
            (n, w, "json")
        }
        Format::Unknown => {
            warnings.push(Warning::new(
                "unknown_format",
                "无法识别内容格式（既不是 YAML 也不是 URI 列表）",
            ));
            (Vec::new(), Vec::new(), "unknown")
        }
    };

    warnings.extend(parse_warnings);

    let raw_count = raw_nodes.len();
    let mut nodes: Vec<ParsedNode> = Vec::with_capacity(raw_count);
    let mut failed = 0u32;
    let mut filtered_info = 0usize;
    let mut seen = std::collections::HashSet::new();
    for raw in raw_nodes {
        if is_info_node(&raw.name) {
            filtered_info += 1;
            continue;
        }
        match sanitize(raw, &mut warnings) {
            Some(n) => {
                let p = enrich(source_id, n);
                // 同源内按 node_key 去重，保留首次出现
                if seen.insert(p.node_key.clone()) {
                    nodes.push(p);
                } else {
                    warnings.push(Warning::new(
                        "duplicate_node",
                        format!("重复节点已去重: {}", p.origin_name),
                    ));
                }
            }
            None => failed += 1,
        }
    }

    if nodes.is_empty() && filtered_info > 0 && warnings.is_empty() {
        warnings.push(Warning::new(
            "only_info_nodes",
            "仅包含状态提示节点，未解析出可用代理节点",
        ));
    }

    SourceResult {
        source_id,
        stats: ParseStats {
            total: raw_count.saturating_sub(filtered_info) as u32,
            parsed: nodes.len() as u32,
            failed,
        },
        nodes,
        warnings,
        format: format_name.to_string(),
    }
}

/// 极简 JSON 节点数组解析：支持 `[{"vless": ...}]` 或 Clash 的 `{"proxies":[...]}`。
fn parse_json_nodes(text: &str) -> (Vec<NodeIR>, Vec<Warning>) {
    let mut warnings = Vec::new();
    let value: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            warnings.push(Warning::new("json_invalid", format!("JSON 解析失败: {e}")));
            return (Vec::new(), warnings);
        }
    };
    let array = if let Some(arr) = value.as_array() {
        arr.clone()
    } else if let Some(arr) = value.get("proxies").and_then(|p| p.as_array()) {
        arr.clone()
    } else {
        warnings.push(Warning::new("missing_proxies", "JSON 缺少节点列表"));
        return (Vec::new(), warnings);
    };

    let mut nodes = Vec::new();
    for (i, item) in array.iter().enumerate() {
        // 复用 YAML 值的转换路径
        let yaml_value = json_to_yaml(item);
        match crate::parse::yaml::node_from_yaml(&yaml_value) {
            Ok(n) => nodes.push(n),
            Err(e) => warnings.push(Warning::at(
                "parse_failed",
                format!("第 {} 个节点解析失败: {e}", i + 1),
                (i + 1) as u32,
            )),
        }
    }
    (nodes, warnings)
}

fn json_to_yaml(v: &serde_json::Value) -> crate::parse::yaml::YamlValue {
    use crate::parse::yaml::YamlValue;
    match v {
        serde_json::Value::Null => YamlValue::Null,
        serde_json::Value::Bool(b) => YamlValue::Bool(*b),
        serde_json::Value::Number(n) => YamlValue::Int(n.as_i64().unwrap_or(0)),
        serde_json::Value::String(s) => YamlValue::Str(s.clone()),
        serde_json::Value::Array(items) => YamlValue::Seq(items.iter().map(json_to_yaml).collect()),
        serde_json::Value::Object(map) => {
            YamlValue::Map(map.iter().map(|(k, v)| (k.clone(), json_to_yaml(v))).collect())
        }
    }
}

pub fn parse_sources_request(req: ParseSourcesRequest) -> ParseSourcesResponse {
    let results = req.sources.iter().map(parse_source).collect();
    ParseSourcesResponse {
        ok: true,
        error: None,
        results,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::preprocess::Format;

    fn input(content: &str, hint: Option<&str>) -> ParseSourceInput {
        ParseSourceInput {
            source_id: 7,
            name: "src".into(),
            kind: "remote".into(),
            format_hint: hint.map(|s| s.to_string()),
            content: content.to_string(),
        }
    }

    #[test]
    fn parses_uri_list_and_computes_identity() {
        let text = "vless://uuid-1@example.com:443?security=tls&sni=example.com#A\ntrojan://pw@example.org:443?security=tls#B\n";
        let r = parse_source(&input(text, None));
        assert_eq!(r.format, "uri");
        assert_eq!(r.nodes.len(), 2);
        assert_eq!(r.stats.total, 2);
        assert_eq!(r.stats.parsed, 2);
        assert!(r.nodes[0].node_key.starts_with("n_"));
        assert_eq!(r.nodes[0].node_key.len(), 34);
        assert!(!r.nodes[0].content_hash.is_empty());
    }

    #[test]
    fn parses_base64_subscription() {
        let raw = "vless://uuid-1@example.com:443?security=tls#A\nvless://uuid-2@example.com:443?security=tls#B\n";
        let b64 = crate::util::b64_encode_url(raw.as_bytes());
        let r = parse_source(&input(&b64, None));
        assert_eq!(r.nodes.len(), 2);
        assert!(r.format.starts_with("base64"));
    }

    #[test]
    fn parses_base64_clash_yaml_subscription() {
        let yaml = "proxies:\n  - {name: B64Yaml, type: trojan, server: example.com, port: 443, password: pw}\n";
        let b64 = crate::util::b64_encode_std(yaml.as_bytes());
        let r = parse_source(&input(&b64, None));
        assert_eq!(r.format, "base64+clash");
        assert_eq!(r.nodes.len(), 1);
        assert_eq!(r.nodes[0].origin_name, "B64Yaml");
    }

    #[test]
    fn dedupes_same_node_in_one_source() {
        let text = "vless://uuid-1@example.com:443?security=tls#A\nvless://uuid-1@example.com:443?security=tls#A-dup\n";
        let r = parse_source(&input(text, Some("uri")));
        assert_eq!(r.nodes.len(), 1);
        assert!(r.warnings.iter().any(|w| w.code == "duplicate_node"));
    }

    #[test]
    fn unknown_format_returns_warning_not_panic() {
        let r = parse_source(&input("这不是任何订阅格式 !!!", None));
        assert!(r.nodes.is_empty());
        assert!(r.warnings.iter().any(|w| w.code == "unknown_format"));
    }

    #[test]
    fn same_node_from_two_sources_gets_different_key() {
        let text = "vless://uuid-1@example.com:443?security=tls#A";
        let a = parse_source(&input(text, Some("uri")));
        let mut i2 = input(text, Some("uri"));
        i2.source_id = 8;
        let b = parse_source(&i2);
        assert_ne!(a.nodes[0].node_key, b.nodes[0].node_key);
        // 但内容哈希一致
        assert_eq!(a.nodes[0].content_hash, b.nodes[0].content_hash);
    }

    #[test]
    fn format_detection_variants() {
        assert_eq!(detect_format("proxies: []"), Format::ClashYaml);
        assert_eq!(detect_format("ss://abc@example.com:8388"), Format::UriList);
    }

    #[test]
    fn filters_airport_info_pseudo_nodes_without_dropping_real_nodes() {
        let yaml = r#"proxies:
  - {name: "剩余流量：218.52 GB", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "📅 套餐到期：2027-01-27", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "距离下次重置剩余：15 天", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "【官网】https://example.com", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "Expire: 2027-01-27", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "🇭🇰 香港 01 | IEPL", type: trojan, server: hk1.example.com, port: 443, password: pw1}
  - {name: "[官方] 日本-无限流量 01", type: trojan, server: jp1.example.com, port: 443, password: pw2}
"#;
        let r = parse_source(&input(yaml, None));
        assert_eq!(r.nodes.len(), 2);
        assert_eq!(r.stats.total, 2);
        assert_eq!(r.stats.parsed, 2);
        assert!(r.warnings.is_empty());
        assert_eq!(r.nodes[0].origin_name, "🇭🇰 香港 01 | IEPL");
        assert_eq!(r.nodes[1].origin_name, "[官方] 日本-无限流量 01");
    }

    #[test]
    fn subscription_with_only_info_nodes_emits_warning() {
        let yaml = r#"proxies:
  - {name: "套餐已过期，请及时续费", type: trojan, server: 127.0.0.1, port: 443, password: x}
  - {name: "剩余流量：0 GB", type: trojan, server: 127.0.0.1, port: 443, password: x}
"#;
        let r = parse_source(&input(yaml, None));
        assert!(r.nodes.is_empty());
        assert!(r.warnings.iter().any(|w| w.code == "only_info_nodes"));
    }
}
