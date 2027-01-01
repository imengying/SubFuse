//! 节点命名模板：变量替换与长度约束（与 subboost 语义对齐，去掉 monitor 变量）。

use crate::ir::NodeIR;

pub const MAX_TEMPLATE_LEN: usize = 200;
pub const MAX_NAME_LEN: usize = 120;

/// 模板变量取值。index 为 1 起始序号。
pub fn template_values(n: &NodeIR, source_name: &str, index: usize) -> Vec<(&'static str, String)> {
    let ip = is_ipv4(&n.server);
    let domain = if ip { String::new() } else { n.server.clone() };
    let ip_value = if ip { n.server.clone() } else { String::new() };
    let flag = extract_flag(&n.name);
    let region_code = extract_region_code(&n.name);
    vec![
        ("name", n.name.clone()),
        ("protocol", n.protocol.clone()),
        ("ip", ip_value),
        ("domain", domain),
        ("server", n.server.clone()),
        ("port", n.port.to_string()),
        ("sourceName", source_name.to_string()),
        ("source", source_name.to_string()),
        ("flag", flag),
        ("region", region_code.clone()),
        ("regionCode", region_code),
        ("index", index.to_string()),
    ]
}

pub fn is_ipv4(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 3 && p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u16>().map(|n| n <= 255).unwrap_or(false))
}

/// 从名称里提取国旗/地区代码（极简版：识别 ISO 3166 alpha-2 与常见中文地名）。
pub fn extract_region_code(name: &str) -> String {
    let lower = name.to_lowercase();
    const REGIONS: &[(&str, &str)] = &[
        ("香港", "HK"), ("hong kong", "HK"), ("hongkong", "HK"),
        ("台湾", "TW"), ("taiwan", "TW"), ("台北", "TW"),
        ("日本", "JP"), ("japan", "JP"), ("东京", "JP"), ("大阪", "JP"),
        ("新加坡", "SG"), ("singapore", "SG"), ("狮城", "SG"),
        ("美国", "US"), ("united states", "US"), ("洛杉矶", "US"), ("圣何塞", "US"), ("纽约", "US"),
        ("韩国", "KR"), ("korea", "KR"), ("首尔", "KR"),
        ("英国", "GB"), ("united kingdom", "GB"), ("伦敦", "GB"),
        ("德国", "DE"), ("germany", "DE"), ("法兰克福", "DE"),
        ("法国", "FR"), ("france", "FR"), ("巴黎", "FR"),
        ("荷兰", "NL"), ("netherlands", "NL"), ("阿姆斯特丹", "NL"),
        ("俄罗斯", "RU"), ("russia", "RU"), ("莫斯科", "RU"),
        ("加拿大", "CA"), ("canada", "CA"), ("多伦多", "CA"),
        ("澳大利亚", "AU"), ("australia", "AU"), ("悉尼", "AU"),
        ("印度", "IN"), ("india", "IN"),
        ("土耳其", "TR"), ("turkey", "TR"),
        ("巴西", "BR"), ("brazil", "BR"),
    ];
    for (needle, code) in REGIONS {
        if lower.contains(needle) {
            return (*code).to_string();
        }
    }
    // 名称里直接带两位地区码（如 "HK-01"、"US 2"）
    for token in name.split(|c: char| !c.is_ascii_alphanumeric()) {
        if token.len() == 2 && token.chars().all(|c| c.is_ascii_alphabetic()) {
            let up = token.to_uppercase();
            if up != "IP" && up != "WS" && up != "GR" && up != "SS" && up != "VM" && up != "TO" {
                return up;
            }
        }
    }
    String::new()
}

pub fn extract_flag(name: &str) -> String {
    // 名称里已有国旗区域指示符则原样保留
    let mut flag = String::new();
    for c in name.chars() {
        if ('\u{1F1E6}'..='\u{1F1FF}').contains(&c) {
            flag.push(c);
        }
    }
    if !flag.is_empty() {
        return flag;
    }
    let code = extract_region_code(name);
    if code.len() != 2 {
        return String::new();
    }
    let mut out = String::new();
    for c in code.chars() {
        let cp = 0x1F1E6 + (c as u32 - 'A' as u32);
        if let Some(ch) = char::from_u32(cp) {
            out.push(ch);
        }
    }
    out
}

/// 渲染命名模板。模板为空或渲染结果为空时回退原名。
/// 支持 `{index:2}` 这类左补零语法。
pub fn render_template(
    template: &str,
    n: &NodeIR,
    source_name: &str,
    index: usize,
) -> String {
    let tpl = template.trim();
    if tpl.is_empty() {
        return n.name.clone();
    }
    let tpl = &tpl[..tpl.floor_char_boundary(tpl.len().min(MAX_TEMPLATE_LEN))];
    let values = template_values(n, source_name, index);
    let mut out = String::with_capacity(tpl.len() + 16);
    let bytes = tpl.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{'
            && let Some(end) = tpl[i..].find('}')
        {
            let expr = &tpl[i + 1..i + end];
            let (name, width) = match expr.find(':') {
                Some(colon) => (&expr[..colon], expr[colon + 1..].parse::<usize>().ok()),
                None => (expr, None),
            };
            if let Some((_, value)) = values.iter().find(|(k, _)| *k == name) {
                match width {
                    Some(w) if name == "index" && w > 0 => {
                        out.push_str(&format!("{:0>width$}", value, width = w.min(6)));
                    }
                    _ => out.push_str(value),
                }
                i += end + 1;
                continue;
            }
        }
        // 按字符推进，避免切断 UTF-8
        let ch = tpl[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    let out = out.trim().to_string();
    if out.is_empty() {
        return n.name.clone();
    }
    truncate_chars(&out, MAX_NAME_LEN)
}

pub fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(name: &str, protocol: &str, server: &str, port: u16) -> NodeIR {
        NodeIR {
            name: name.into(),
            protocol: protocol.into(),
            server: server.into(),
            port,
            ..Default::default()
        }
    }

    #[test]
    fn renders_variables() {
        let n = node("香港 01", "vless", "hk.example.com", 443);
        let out = render_template(
            "{flag} {region} {protocol} {domain}:{port} [{sourceName}] #{index:2}",
            &n,
            "机场A",
            3,
        );
        assert_eq!(out, "🇭🇰 HK vless hk.example.com:443 [机场A] #03");
    }

    #[test]
    fn ip_variable_only_when_ipv4() {
        let n = node("US", "trojan", "192.0.2.10", 443);
        let out = render_template("{ip}|{domain}", &n, "S", 1);
        assert_eq!(out, "192.0.2.10|");
    }

    #[test]
    fn unknown_variable_is_left_literal_and_empty_template_falls_back() {
        let n = node("原名", "ss", "example.com", 8388);
        assert_eq!(render_template("", &n, "S", 1), "原名");
        assert_eq!(render_template("{unknown}", &n, "S", 1), "{unknown}");
    }

    #[test]
    fn truncates_to_name_limit() {
        let n = node("n", "ss", "example.com", 8388);
        let long = "x".repeat(200);
        let out = render_template(&long, &n, "S", 1);
        assert_eq!(out.chars().count(), MAX_NAME_LEN);
    }

    #[test]
    fn region_code_from_name() {
        assert_eq!(extract_region_code("香港 IPLC"), "HK");
        assert_eq!(extract_region_code("JP-Tokyo-01"), "JP");
    }
}
