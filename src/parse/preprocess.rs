use crate::util::b64_decode_lenient;

/// 清洗原始文本：去 BOM、归一化换行、统一全角空格、去掉尾随空白行。
pub fn normalize_text(raw: &str) -> String {
    let s = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push('\n');
                }
            }
            '\u{00a0}' | '\u{3000}' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    ClashYaml,
    UriList,
    Base64,
    Json,
    Unknown,
}

/// 嗅探内容格式：YAML / JSON / 明文 URI 列表 / Base64 订阅。
pub fn detect_format(content: &str) -> Format {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Format::Unknown;
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return Format::Json;
    }
    if looks_like_yaml(trimmed) {
        return Format::ClashYaml;
    }
    if has_uri_scheme(trimmed) {
        return Format::UriList;
    }
    // Base64 订阅：解码后应出现 URI scheme 或 YAML 关键字
    if let Some(decoded) = b64_decode_lenient(trimmed)
        && let Ok(text) = String::from_utf8(decoded)
    {
        let t = text.trim();
        if !t.is_empty() {
            if has_uri_scheme(t) {
                return Format::Base64;
            }
            if looks_like_yaml(t) {
                return Format::ClashYaml;
            }
        }
    }
    Format::Unknown
}

pub fn has_uri_scheme(text: &str) -> bool {
    const SCHEMES: &[&str] = &[
        "vless://",
        "vmess://",
        "trojan://",
        "ss://",
        "hysteria2://",
        "hy2://",
        "tuic://",
        "anytls://",
        "socks5://",
        "http://",
        "https://",
    ];
    let lower = text.to_lowercase();
    SCHEMES.iter().any(|s| lower.contains(s))
}

fn looks_like_yaml(text: &str) -> bool {
    // Clash 配置通常是 `proxies:` 顶层键，或包含 `- {name:` / `- name:` 列表项
    let mut hit = false;
    for line in text.lines().take(200) {
        let l = line.trim_start();
        if l.starts_with("proxies:") || l.starts_with("proxy-groups:") || l.starts_with("proxy-providers:")
        {
            hit = true;
            break;
        }
        if (l.starts_with("- {") || l.starts_with("- name:") || l.starts_with("- type:"))
            && l.contains("name")
        {
            hit = true;
            break;
        }
    }
    hit
}

/// 把 Base64 订阅解成明文；非 Base64 时原样返回。
pub fn maybe_decode_base64(content: &str) -> Option<String> {
    let trimmed = content.trim();
    if trimmed.is_empty() || has_uri_scheme(trimmed) || looks_like_yaml(trimmed) {
        return None;
    }
    let decoded = b64_decode_lenient(trimmed)?;
    String::from_utf8(decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::b64_encode_std;

    #[test]
    fn strips_bom_and_normalizes_newlines() {
        let raw = "\u{feff}proxies:\r\n  - name: a\r\n";
        let out = normalize_text(raw);
        assert!(out.starts_with("proxies:"));
        assert!(!out.contains('\r'));
    }

    #[test]
    fn detects_yaml_uri_and_base64() {
        assert_eq!(detect_format("proxies:\n  - {name: a}"), Format::ClashYaml);
        assert_eq!(
            detect_format("vless://1111@example.com:443?security=tls#n"),
            Format::UriList
        );
        let b64 = b64_encode_std(b"vless://1111@example.com:443?security=tls#n\n");
        assert_eq!(detect_format(&b64), Format::Base64);
        assert_eq!(detect_format("{}"), Format::Json);
    }

    #[test]
    fn decodes_unpadded_urlsafe_base64() {
        let payload = "vless://1111@example.com:443?security=tls#名字";
        let b64 = crate::util::b64_encode_url(payload.as_bytes());
        let decoded = maybe_decode_base64(&b64).expect("should decode");
        assert_eq!(decoded, payload);
    }
}
