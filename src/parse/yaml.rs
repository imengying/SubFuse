//! Clash / Mihomo YAML 子集手写解析器。
//!
//! 设计目标：零依赖（不用 serde_yaml、不用 regex），只解析 `proxies:` 下的节点列表，
//! 同时兼容块式与流式（`{...}` / `[...]`）写法、单双引号与裸标量、字符串/数字端口。
//! 任意畸形项只记录 warning，不中断整份订阅。

use crate::ir::{NodeIR, Tls, Transport, Warning};
use crate::util::b64_decode_lenient;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub enum YamlValue {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Seq(Vec<YamlValue>),
    Map(Vec<(String, YamlValue)>),
}

impl YamlValue {
    pub fn get(&self, key: &str) -> Option<&YamlValue> {
        match self {
            YamlValue::Map(entries) => entries
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            YamlValue::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            YamlValue::Int(n) => Some(*n),
            YamlValue::Str(s) => s.trim().parse().ok(),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            YamlValue::Bool(b) => Some(*b),
            YamlValue::Str(s) => match s.trim().to_lowercase().as_str() {
                "true" | "yes" | "on" | "1" => Some(true),
                "false" | "no" | "off" | "0" => Some(false),
                _ => None,
            },
            YamlValue::Int(n) => Some(*n != 0),
            _ => None,
        }
    }
    pub fn as_seq(&self) -> Option<&Vec<YamlValue>> {
        match self {
            YamlValue::Seq(v) => Some(v),
            _ => None,
        }
    }
    pub fn keys(&self) -> Vec<String> {
        match self {
            YamlValue::Map(entries) => entries.iter().map(|(k, _)| k.clone()).collect(),
            _ => Vec::new(),
        }
    }
    /// 标量转字符串（用于把任意 YAML 值读成字符串字段）。
    pub fn to_plain_string(&self) -> Option<String> {
        match self {
            YamlValue::Str(s) => Some(s.clone()),
            YamlValue::Int(n) => Some(n.to_string()),
            YamlValue::Bool(b) => Some(b.to_string()),
            YamlValue::Null => None,
            _ => None,
        }
    }
    /// 序列或单值 → Vec<String>
    pub fn to_string_list(&self) -> Vec<String> {
        match self {
            YamlValue::Seq(v) => v.iter().filter_map(|x| x.to_plain_string()).collect(),
            other => other.to_plain_string().into_iter().collect(),
        }
    }
}

struct Line<'a> {
    indent: usize,
    content: &'a str,
    number: u32,
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

fn prepare_lines(text: &str) -> Vec<Line<'_>> {
    let mut out = Vec::new();
    for (idx, raw) in text.lines().enumerate() {
        let expanded = raw.trim_end();
        if expanded.trim().is_empty() {
            continue;
        }
        let trimmed = expanded.trim_start();
        if trimmed.starts_with('#') {
            continue;
        }
        out.push(Line {
            indent: indent_of(expanded),
            content: trimmed,
            number: (idx + 1) as u32,
        });
    }
    out
}

/// 解析整个 YAML 文档（只支持本场景所需子集；失败返回 None）。
pub fn parse_yaml(input: &str) -> Option<YamlValue> {
    let lines = prepare_lines(input);
    if lines.is_empty() {
        return None;
    }
    let mut cursor = 0usize;
    parse_block(&lines, &mut cursor, lines[0].indent)
}

fn parse_block(lines: &[Line], cursor: &mut usize, indent: usize) -> Option<YamlValue> {
    if *cursor >= lines.len() {
        return None;
    }
    let first = &lines[*cursor];
    if first.indent < indent {
        return None;
    }
    let content = first.content;
    if content.starts_with('-') && (content.len() == 1 || content.starts_with("- ")) {
        parse_seq(lines, cursor, first.indent)
    } else {
        parse_map(lines, cursor, first.indent)
    }
}

fn parse_seq(lines: &[Line], cursor: &mut usize, indent: usize) -> Option<YamlValue> {
    let mut items = Vec::new();
    while *cursor < lines.len() {
        let line = &lines[*cursor];
        if line.indent != indent {
            break;
        }
        let content = line.content;
        if !content.starts_with('-') {
            break;
        }
        let rest = content[1..].trim_start();
        if rest.is_empty() {
            // 值在下一行
            *cursor += 1;
            if *cursor < lines.len() && lines[*cursor].indent > indent {
                let child = parse_block(lines, cursor, lines[*cursor].indent)?;
                items.push(child);
            } else {
                items.push(YamlValue::Null);
            }
            continue;
        }
        // `- key: value` 形式的内联映射
        if let Some((key, value)) = split_key_value(rest) {
            *cursor += 1;
            let item_indent = line.indent + 2;
            let mut entries = Vec::new();
            let first_val = if value.is_empty() {
                if *cursor < lines.len() && lines[*cursor].indent > indent {
                    Some(parse_block(lines, cursor, lines[*cursor].indent)?)
                } else {
                    Some(YamlValue::Null)
                }
            } else {
                Some(parse_inline_value(&value))
            };
            entries.push((key, first_val.unwrap_or(YamlValue::Null)));
            // 继续收集同一项下、缩进与 `-` 后内容对齐的键
            while *cursor < lines.len() {
                let next = &lines[*cursor];
                if next.indent <= indent || next.content.starts_with('-') {
                    break;
                }
                if next.indent > item_indent {
                    break;
                }
                let Some((k, v)) = split_key_value(next.content) else {
                    break;
                };
                *cursor += 1;
                let val = if v.is_empty() {
                    if *cursor < lines.len() && lines[*cursor].indent > next.indent {
                        parse_block(lines, cursor, lines[*cursor].indent)?
                    } else {
                        YamlValue::Null
                    }
                } else {
                    parse_inline_value(&v)
                };
                entries.push((k, val));
            }
            items.push(YamlValue::Map(entries));
            continue;
        }
        items.push(parse_inline_value(rest));
        *cursor += 1;
    }
    Some(YamlValue::Seq(items))
}

fn parse_map(lines: &[Line], cursor: &mut usize, indent: usize) -> Option<YamlValue> {
    let mut entries: Vec<(String, YamlValue)> = Vec::new();
    while *cursor < lines.len() {
        let line = &lines[*cursor];
        if line.indent != indent {
            break;
        }
        if line.content.starts_with('-') && (line.content.len() == 1 || line.content.starts_with("- "))
        {
            break;
        }
        let Some((key, value)) = split_key_value(line.content) else {
            *cursor += 1;
            continue;
        };
        *cursor += 1;
        let val = if value.is_empty() {
            // 子块：可能是更深缩进的 map/seq，也可能同缩进的 `- `（YAML 允许序列与键同级）
            if *cursor < lines.len()
                && (lines[*cursor].indent > indent
                    || (lines[*cursor].indent == indent && lines[*cursor].content.starts_with("- ")))
            {
                let child_indent = lines[*cursor].indent;
                parse_block(lines, cursor, child_indent)?
            } else {
                YamlValue::Null
            }
        } else {
            parse_inline_value(&value)
        };
        entries.push((key, val));
    }
    Some(YamlValue::Map(entries))
}

/// 拆 `key: value`，正确处理引号内的冒号。
fn split_key_value(s: &str) -> Option<(String, String)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut quote: Option<u8> = None;
    let mut depth = 0i32;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'{' | b'[' => depth += 1,
                b'}' | b']' => depth -= 1,
                b':' if depth == 0 => {
                    // `:` 之后必须是空格或行尾，才是 key 分隔
                    if i + 1 >= bytes.len() || bytes[i + 1] == b' ' {
                        let key = unquote(s[..i].trim());
                        let value = s[i + 1..].trim().to_string();
                        return Some((key, value));
                    }
                }
                _ => {}
            },
        }
        i += 1;
    }
    None
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 {
        let bytes = s.as_bytes();
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            let inner = &s[1..s.len() - 1];
            if first == b'"' {
                return unescape_double(inner);
            }
            return inner.replace("''", "'");
        }
    }
    s.to_string()
}

fn unescape_double(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_inline_value(s: &str) -> YamlValue {
    let t = s.trim();
    if t.is_empty() {
        return YamlValue::Null;
    }
    if t.starts_with('{') && t.ends_with('}') {
        return parse_flow_map(&t[1..t.len() - 1]);
    }
    if t.starts_with('[') && t.ends_with(']') {
        return parse_flow_seq(&t[1..t.len() - 1]);
    }
    // 去掉行尾注释（引号外）
    let t = strip_trailing_comment(t);
    let t = t.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')))
    {
        return YamlValue::Str(unquote(t));
    }
    match t {
        "null" | "Null" | "NULL" | "~" => return YamlValue::Null,
        "true" | "True" | "TRUE" => return YamlValue::Bool(true),
        "false" | "False" | "FALSE" => return YamlValue::Bool(false),
        _ => {}
    }
    if let Ok(n) = t.parse::<i64>() {
        return YamlValue::Int(n);
    }
    YamlValue::Str(t.to_string())
}

fn strip_trailing_comment(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut quote: Option<u8> = None;
    for (i, b) in bytes.iter().enumerate() {
        match quote {
            Some(q) => {
                if *b == q {
                    quote = None;
                }
            }
            None => match *b {
                b'"' | b'\'' => quote = Some(*b),
                b'#' if i == 0 || bytes[i - 1] == b' ' => {
                    return s[..i].trim_end().to_string();
                }
                _ => {}
            },
        }
    }
    s.trim_end().to_string()
}

fn split_flow_items(body: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut start = 0usize;
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q && !(i > 0 && bytes[i - 1] == b'\\') {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'{' | b'[' => depth += 1,
                b'}' | b']' => depth -= 1,
                b',' if depth == 0 => {
                    items.push(body[start..i].trim().to_string());
                    start = i + 1;
                }
                _ => {}
            },
        }
        i += 1;
    }
    let tail = body[start..].trim();
    if !tail.is_empty() {
        items.push(tail.to_string());
    }
    items
}

fn parse_flow_map(body: &str) -> YamlValue {
    let mut entries = Vec::new();
    for item in split_flow_items(body) {
        if item.is_empty() {
            continue;
        }
        if let Some((k, v)) = split_key_value(&item) {
            entries.push((k, parse_inline_value(&v)));
        }
    }
    YamlValue::Map(entries)
}

fn parse_flow_seq(body: &str) -> YamlValue {
    let items = split_flow_items(body)
        .into_iter()
        .map(|item| parse_inline_value(&item))
        .collect();
    YamlValue::Seq(items)
}

/// 取 `proxies:` 列表；兼容顶层就是列表、或键与列表同缩进。
pub fn extract_proxy_entries(input: &str) -> Vec<(usize, YamlValue)> {
    let lines = prepare_lines(input);
    if lines.is_empty() {
        return Vec::new();
    }
    // 找到 proxies: 行
    let mut start: Option<usize> = None;
    let mut list_indent = 0usize;
    for (i, line) in lines.iter().enumerate() {
        let c = line.content;
        if c == "proxies:" || c.starts_with("proxies:") {
            start = Some(i + 1);
            list_indent = line.indent;
            break;
        }
    }
    let Some(mut cursor) = start else {
        return Vec::new();
    };
    let end = lines.len();
    let mut out = Vec::new();
    // 列表项缩进：子项比 proxies 深，或与 proxies 同缩进（常见写法）
    while cursor < end {
        let line = &lines[cursor];
        if !(line.content.starts_with("- ") || line.content == "-") {
            break;
        }
        if line.indent < list_indent {
            break;
        }
        let item_indent = line.indent;
        let rest = line.content[1..].trim_start();
        let number = line.number;
        cursor += 1;
        if let Some((key, value)) = split_key_value(rest) {
            let mut entries: Vec<(String, YamlValue)> = Vec::new();
            let val = if value.is_empty() {
                if cursor < end && lines[cursor].indent > item_indent {
                    let child_indent = lines[cursor].indent;
                    parse_block(&lines, &mut cursor, child_indent).unwrap_or(YamlValue::Null)
                } else {
                    YamlValue::Null
                }
            } else {
                parse_inline_value(&value)
            };
            entries.push((key, val));
            while cursor < end {
                let next = &lines[cursor];
                if next.indent <= item_indent {
                    break;
                }
                if next.content.starts_with("- ") && next.indent == item_indent {
                    break;
                }
                let Some((k, v)) = split_key_value(next.content) else {
                    cursor += 1;
                    continue;
                };
                cursor += 1;
                let val = if v.is_empty() {
                    if cursor < end && lines[cursor].indent > next.indent {
                        let child_indent = lines[cursor].indent;
                        parse_block(&lines, &mut cursor, child_indent).unwrap_or(YamlValue::Null)
                    } else {
                        YamlValue::Null
                    }
                } else {
                    parse_inline_value(&v)
                };
                entries.push((k, val));
            }
            out.push((number as usize, YamlValue::Map(entries)));
        } else {
            // 流式单行节点：`- {name: a, type: vless, ...}`
            out.push((number as usize, parse_inline_value(rest)));
        }
    }
    out
}

fn yaml_str(v: &YamlValue, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.to_plain_string())
}

fn yaml_bool(v: &YamlValue, key: &str) -> Option<bool> {
    v.get(key).and_then(|x| x.as_bool())
}

fn yaml_i64(v: &YamlValue, key: &str) -> Option<i64> {
    v.get(key).and_then(|x| x.as_i64())
}

/// 把 Clash 节点映射转成 NodeIR。
pub fn node_from_yaml(v: &YamlValue) -> Result<NodeIR, String> {
    let name = yaml_str(v, "name").unwrap_or_default();
    let ptype = yaml_str(v, "type").ok_or_else(|| "缺少 type".to_string())?;
    let ptype_l = ptype.trim().to_lowercase();

    // 网络类型映射到统一协议名
    let protocol = match ptype_l.as_str() {
        "vless" => "vless",
        "vmess" => "vmess",
        "trojan" => "trojan",
        "ss" => "ss",
        "hysteria2" | "hy2" => "hysteria2",
        "tuic" => "tuic",
        "anytls" => "anytls",
        "tsubasa" => "tsubasa",
        "wireguard" => "wireguard",
        "socks5" | "socks" => "socks5",
        "http" | "https" => "http",
        other => return Err(format!("不支持的节点类型: {other}")),
    };

    let server = yaml_str(v, "server").ok_or_else(|| "缺少 server".to_string())?;
    if server.trim().is_empty() {
        return Err("server 为空".into());
    }
    let port_raw = match yaml_i64(v, "port") {
        Some(p) => p,
        None if protocol == "tsubasa" => {
            let ports = yaml_str(v, "ports").ok_or_else(|| "缺少 port".to_string())?;
            ports
                .split([',', '/', '-'])
                .find_map(|part| part.trim().parse::<i64>().ok().filter(|&x| (1..=65535).contains(&x)))
                .ok_or_else(|| format!("端口无效: {ports}"))?
        }
        None => return Err("缺少 port".to_string()),
    };
    if !(1..=65535).contains(&port_raw) {
        return Err(format!("端口无效: {port_raw}"));
    }
    let port = port_raw as u16;

    let mut n = NodeIR {
        name: if name.trim().is_empty() {
            server.clone()
        } else {
            name.trim().to_string()
        },
        protocol: protocol.to_string(),
        server: server.trim().to_string(),
        port,
        ..Default::default()
    };

    match protocol {
        "vless" => {
            n.uuid = yaml_str(v, "uuid").ok_or_else(|| "vless 缺少 uuid".to_string())?;
            n.flow = yaml_str(v, "flow").unwrap_or_default();
            n.encryption = yaml_str(v, "encryption").unwrap_or_default();
            n.packet_encoding = yaml_str(v, "packet-encoding").unwrap_or_default();
        }
        "vmess" => {
            n.uuid = yaml_str(v, "uuid").ok_or_else(|| "vmess 缺少 uuid".to_string())?;
            n.alter_id = yaml_i64(v, "alterId").map(|x| x.max(0) as u16);
            n.cipher = yaml_str(v, "cipher").unwrap_or_else(|| "auto".to_string());
            n.packet_encoding = yaml_str(v, "packet-encoding").unwrap_or_default();
        }
        "trojan" => {
            n.password = yaml_str(v, "password").ok_or_else(|| "trojan 缺少 password".to_string())?;
        }
        "ss" => {
            n.cipher = yaml_str(v, "cipher").ok_or_else(|| "ss 缺少 cipher".to_string())?;
            n.password = yaml_str(v, "password").ok_or_else(|| "ss 缺少 password".to_string())?;
            if let Some(plugin) = yaml_str(v, "plugin") {
                n.plugin = plugin;
            }
            if let Some(opts) = v.get("plugin-opts") {
                for key in opts.keys() {
                    if let Some(val) = opts.get(&key).and_then(|x| x.to_plain_string()) {
                        n.plugin_opts.insert(key, val);
                    }
                }
            }
        }
        "hysteria2" => {
            n.password = yaml_str(v, "password").ok_or_else(|| "hysteria2 缺少 password".to_string())?;
            n.obfs = yaml_str(v, "obfs").unwrap_or_default();
            n.obfs_password = yaml_str(v, "obfs-password").unwrap_or_default();
            n.up = yaml_str(v, "up").unwrap_or_default();
            n.down = yaml_str(v, "down").unwrap_or_default();
            n.ports = yaml_str(v, "ports").unwrap_or_default();
            if let Some(h) = yaml_i64(v, "hop-interval") {
                n.hop_interval = Some(h.max(0) as u32);
            }
        }
        "tuic" => {
            n.uuid = yaml_str(v, "uuid").unwrap_or_default();
            n.password = yaml_str(v, "password").unwrap_or_default();
            n.congestion_controller = yaml_str(v, "congestion-controller").unwrap_or_default();
            n.udp_relay_mode = yaml_str(v, "udp-relay-mode").unwrap_or_default();
            n.reduce_rtt = yaml_bool(v, "reduce-rtt");
            n.disable_sni = yaml_bool(v, "disable-sni");
            if let Some(h) = yaml_i64(v, "heartbeat-interval") {
                n.heartbeat_interval = Some(h.max(0) as u32);
            }
        }
        "anytls" => {
            n.password = yaml_str(v, "password").ok_or_else(|| "anytls 缺少 password".to_string())?;
            if let Some(x) = yaml_i64(v, "idle-session-check-interval") {
                n.idle_session_check_interval = Some(x.max(0) as u32);
            }
            if let Some(x) = yaml_i64(v, "idle-session-timeout") {
                n.idle_session_timeout = Some(x.max(0) as u32);
            }
            if let Some(x) = yaml_i64(v, "min-idle-session") {
                n.min_idle_session = Some(x.max(0) as u32);
            }
        }
        "tsubasa" => {
            n.password = yaml_str(v, "password").ok_or_else(|| "tsubasa 缺少 password".to_string())?;
            n.ports = yaml_str(v, "ports").unwrap_or_default();
            n.mtu = yaml_i64(v, "mtu").filter(|&x| (1..=65535).contains(&x)).map(|x| x as u16);
            let mut opts = crate::ir::TsubasaOpts::default();
            if let Some(servers) = v.get("servers") {
                opts.servers = servers.to_string_list();
            }
            if let Some(also) = v.get("also") {
                opts.also = also.to_string_list();
            }
            opts.paths = yaml_i64(v, "paths").filter(|&x| (1..=65535).contains(&x)).map(|x| x as u16);
            opts.keepalive = yaml_str(v, "keepalive").unwrap_or_default();
            opts.hop = yaml_str(v, "hop").unwrap_or_default();
            opts.obfs = yaml_bool(v, "obfs");
            opts.obfs_prefix = yaml_str(v, "obfs-prefix").unwrap_or_default();
            opts.autotune = yaml_str(v, "autotune").unwrap_or_default();
            opts.look = yaml_str(v, "look").unwrap_or_default();
            opts.look_name = yaml_str(v, "look-name").unwrap_or_default();
            opts.hello = yaml_str(v, "hello").unwrap_or_default();
            opts.renew_flows = yaml_bool(v, "renew-flows");
            opts.rests = yaml_bool(v, "rests");
            opts.fec = yaml_bool(v, "fec");
            opts.fec_gen = yaml_i64(v, "fec-gen").filter(|&x| x >= 0).map(|x| x as u32);
            opts.fec_min = yaml_i64(v, "fec-min").filter(|&x| x >= 0).map(|x| x as u32);
            opts.fec_max = yaml_i64(v, "fec-max").filter(|&x| x >= 0).map(|x| x as u32);
            opts.fec_flush = yaml_str(v, "fec-flush").unwrap_or_default();
            opts.fec_adapt = yaml_str(v, "fec-adapt").unwrap_or_default();
            opts.fec_target = yaml_str(v, "fec-target").unwrap_or_default();
            opts.harq = yaml_bool(v, "harq");
            opts.cc = yaml_bool(v, "cc");
            opts.pmtu = yaml_bool(v, "pmtu");
            opts.window = yaml_str(v, "window").unwrap_or_default();
            opts.policy = yaml_str(v, "policy").unwrap_or_default();
            opts.conn_window = yaml_str(v, "conn-window").unwrap_or_default();
            opts.stream_window = yaml_str(v, "stream-window").unwrap_or_default();
            opts.stream_send_buffer = yaml_str(v, "stream-send-buffer").unwrap_or_default();
            opts.max_rate = yaml_str(v, "max-rate").unwrap_or_default();
            opts.tail_repair = yaml_bool(v, "tail-repair");
            opts.reorder = yaml_bool(v, "reorder");
            opts.reorder_hold = yaml_str(v, "reorder-hold").unwrap_or_default();
            opts.reorder_depth = yaml_i64(v, "reorder-depth").filter(|&x| x >= 0).map(|x| x as u32);
            opts.calibrate = yaml_bool(v, "calibrate");
            if let Some(sizes) = v.get("calibrate-sizes").and_then(|x| x.as_seq()) {
                opts.calibrate_sizes = sizes
                    .iter()
                    .filter_map(|x| x.as_i64())
                    .filter(|&x| (1..=65535).contains(&x))
                    .map(|x| x as u16)
                    .collect();
            }
            opts.calibrate_min = yaml_i64(v, "calibrate-min").filter(|&x| (1..=65535).contains(&x)).map(|x| x as u16);
            opts.calibrate_max = yaml_i64(v, "calibrate-max").filter(|&x| (1..=65535).contains(&x)).map(|x| x as u16);
            opts.calibrate_repeat = yaml_i64(v, "calibrate-repeat").filter(|&x| (1..=65535).contains(&x)).map(|x| x as u16);
            opts.calibrate_timeout = yaml_str(v, "calibrate-timeout").unwrap_or_default();
            opts.calibrate_interval = yaml_str(v, "calibrate-interval").unwrap_or_default();
            if !opts.is_empty() {
                n.tsubasa = Some(opts);
            }
        }
        "wireguard" => {
            n.private_key = yaml_str(v, "private-key").ok_or_else(|| "wireguard 缺少 private-key".to_string())?;
            n.public_key = yaml_str(v, "public-key").unwrap_or_default();
            n.preshared_key = yaml_str(v, "pre-shared-key").unwrap_or_default();
            if let Some(ip) = yaml_str(v, "ip") {
                n.local_address_v4 = ip;
            }
            if let Some(ip6) = yaml_str(v, "ipv6") {
                n.local_address_v6 = ip6;
            }
            n.mtu = yaml_i64(v, "mtu").map(|x| x.max(0) as u16);
            n.keepalive = yaml_i64(v, "keepalive").map(|x| x.max(0) as u32);
            if let Some(dns) = v.get("dns") {
                n.dns = dns.to_string_list();
            }
            if let Some(reserved) = v.get("reserved") {
                match reserved {
                    YamlValue::Seq(items) => {
                        n.reserved = items
                            .iter()
                            .filter_map(|x| x.as_i64())
                            .filter(|x| (0..=255).contains(x))
                            .map(|x| x as u8)
                            .collect();
                    }
                    YamlValue::Str(s) => {
                        if let Some(bytes) = b64_decode_lenient(s) {
                            n.reserved = bytes.into_iter().take(3).collect();
                        }
                    }
                    _ => {}
                }
            }
        }
        "socks5" => {
            n.username = yaml_str(v, "username").unwrap_or_default();
            n.password = yaml_str(v, "password").unwrap_or_default();
        }
        "http" => {
            n.username = yaml_str(v, "username").unwrap_or_default();
            n.password = yaml_str(v, "password").unwrap_or_default();
        }
        _ => {}
    }

    n.udp = yaml_bool(v, "udp");
    n.tfo = yaml_bool(v, "tfo");

    // TLS 字段
    n.tls.enabled = yaml_bool(v, "tls").unwrap_or(false);
    if let Some(sni) = yaml_str(v, "sni").or_else(|| yaml_str(v, "servername")) {
        n.tls.sni = sni;
    }
    if let Some(fp) = yaml_str(v, "client-fingerprint") {
        n.tls.fingerprint = fp;
    }
    if let Some(alpn) = v.get("alpn") {
        n.tls.alpn = alpn.to_string_list();
    }
    if let Some(skip) = yaml_bool(v, "skip-cert-verify") {
        n.tls.skip_cert_verify = skip;
    }

    // Reality
    if let Some(ro) = v.get("reality-opts") {
        if let Some(pk) = yaml_str(ro, "public-key") {
            n.tls.reality_public_key = pk;
        }
        if let Some(sid) = yaml_str(ro, "short-id") {
            n.tls.reality_short_id = sid;
        }
        if let Some(spx) = yaml_str(ro, "spider-x") {
            n.tls.reality_spider_x = spx;
        }
        if n.tls.is_reality() {
            n.tls.enabled = true;
        }
    }

    // 传输层
    let network = yaml_str(v, "network").unwrap_or_else(|| "tcp".to_string()).to_lowercase();
    let network = match network.as_str() {
        "" | "tcp" => "tcp",
        "ws" => "ws",
        "grpc" => "grpc",
        "h2" => "h2",
        "http" => "http",
        "xhttp" => "xhttp",
        other => other,
    };
    n.transport.network = network.to_string();

    match network {
        "ws" => {
            if let Some(ws) = v.get("ws-opts") {
                if let Some(path) = yaml_str(ws, "path") {
                    n.transport.ws_path = path;
                }
                if let Some(headers) = ws.get("headers")
                    && let Some(host) =
                        yaml_str(headers, "Host").or_else(|| yaml_str(headers, "host"))
                {
                    n.transport.ws_host = host;
                }
                if let Some(ed) = yaml_i64(ws, "max-early-data")
                    && ed > 0
                {
                    n.transport.ws_early_data = Some(ed as u32);
                }
                if let Some(ed) = yaml_i64(ws, "early-data") {
                    n.transport.ws_early_data = Some(ed.max(0) as u32);
                }
            }
        }
        "grpc" => {
            if let Some(g) = v.get("grpc-opts")
                && let Some(s) = yaml_str(g, "grpc-service-name")
            {
                n.transport.grpc_service_name = s;
            }
        }
        "h2" => {
            if let Some(h2) = v.get("h2-opts") {
                if let Some(path) = yaml_str(h2, "path") {
                    n.transport.h2_path = path;
                }
                if let Some(host) = h2.get("host") {
                    n.transport.h2_host = host.to_string_list();
                }
            }
        }
        "http" => {
            if let Some(h) = v.get("http-opts") {
                if let Some(m) = yaml_str(h, "method") {
                    n.transport.http_method = m;
                }
                if let Some(p) = h.get("path") {
                    n.transport.http_path = p.to_string_list();
                }
                if let Some(headers) = h.get("headers") {
                    for key in headers.keys() {
                        if let Some(vals) = headers.get(&key) {
                            let joined = vals.to_string_list().join(",");
                            n.transport
                                .http_headers
                                .insert(key, joined);
                        }
                    }
                }
            }
        }
        "xhttp" => {
            if let Some(x) = v.get("xhttp-opts") {
                if let Some(p) = yaml_str(x, "path") {
                    n.transport.xhttp_path = p;
                }
                if let Some(h) = yaml_str(x, "host") {
                    n.transport.xhttp_host = h;
                }
                if let Some(m) = yaml_str(x, "mode") {
                    n.transport.xhttp_mode = m;
                }
                for key in x.keys() {
                    if key.starts_with("x-")
                        && let Some(val) = x.get(&key).and_then(|z| z.to_plain_string())
                    {
                        n.transport.xhttp_extra.insert(key, val);
                    }
                }
            }
        }
        _ => {}
    }

    Ok(n)
}

/// 解析 Clash 文档里的 proxies 列表，带行号告警。
pub fn parse_clash_yaml(content: &str) -> (Vec<NodeIR>, Vec<Warning>) {
    let entries = extract_proxy_entries(content);
    if entries.is_empty() {
        // 也可能 `proxies: [...]` 是流式单行
        if let Some(v) = parse_yaml(content)
            && let Some(proxies) = v.get("proxies")
            && let Some(seq) = proxies.as_seq()
        {
            let mut nodes = Vec::new();
            let mut warnings = Vec::new();
            for (i, item) in seq.iter().enumerate() {
                match node_from_yaml(item) {
                    Ok(n) => nodes.push(n),
                    Err(e) => warnings.push(Warning::at(
                        "parse_failed",
                        format!("第 {} 个节点解析失败: {e}", i + 1),
                        (i + 1) as u32,
                    )),
                }
            }
            return (nodes, warnings);
        }
        return (Vec::new(), vec![Warning::new("missing_proxies", "YAML 缺少节点列表")]);
    }
    let mut nodes = Vec::new();
    let mut warnings = Vec::new();
    for (line, item) in entries {
        match node_from_yaml(&item) {
            Ok(n) => nodes.push(n),
            Err(e) => warnings.push(Warning::at(
                "parse_failed",
                format!("节点解析失败: {e}"),
                line as u32,
            )),
        }
    }
    (nodes, warnings)
}

/// 供测试与调试使用：把 NodeIR 序列化为简单 map，便于断言。
pub fn node_to_map(n: &NodeIR) -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    m.insert("name".into(), n.name.clone());
    m.insert("protocol".into(), n.protocol.clone());
    m.insert("server".into(), n.server.clone());
    m.insert("port".into(), n.port.to_string());
    m.insert("network".into(), n.transport.network().to_string());
    m.insert("sni".into(), n.tls.sni.clone());
    if !n.transport.ws_path.is_empty() {
        m.insert("ws_path".into(), n.transport.ws_path.clone());
    }
    m.insert("tls".into(), n.tls.enabled.to_string());
    m
}

/// 导出辅助：给其他模块构造 Transport
pub fn empty_transport() -> Transport {
    Transport::default()
}

/// 导出辅助：给其他模块构造 Tls
pub fn empty_tls() -> Tls {
    Tls::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"proxies:
  - name: "节点 A"
    type: vless
    server: example.com
    port: 443
    uuid: 11111111-2222-3333-4444-555555555555
    udp: true
    tls: true
    servername: www.example.com
    client-fingerprint: chrome
    flow: xtls-rprx-vision
    reality-opts:
      public-key: PUBKEY
      short-id: abcd
    network: tcp
  - name: VMess
    type: vmess
    server: example.org
    port: "8443"
    uuid: 11111111-2222-3333-4444-555555555555
    alterId: 0
    cipher: auto
    tls: true
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: cdn.example.org
  - {name: SS, type: ss, server: example.net, port: 8388, cipher: aes-256-gcm, password: pw}
  - name: Trojan
    type: trojan
    server: example.com
    port: 443
    password: pw
    sni: example.com
"#;

    #[test]
    fn parses_block_and_flow_nodes() {
        let (nodes, warnings) = parse_clash_yaml(SAMPLE);
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[0].protocol, "vless");
        assert_eq!(nodes[0].name, "节点 A");
        assert_eq!(nodes[0].tls.sni, "www.example.com");
        assert_eq!(nodes[0].tls.reality_public_key, "PUBKEY");
        assert_eq!(nodes[0].flow, "xtls-rprx-vision");

        assert_eq!(nodes[1].port, 8443);
        assert_eq!(nodes[1].transport.ws_path, "/ws");
        assert_eq!(nodes[1].transport.ws_host, "cdn.example.org");

        assert_eq!(nodes[2].protocol, "ss");
        assert_eq!(nodes[2].cipher, "aes-256-gcm");
        assert_eq!(nodes[2].password, "pw");

        assert_eq!(nodes[3].protocol, "trojan");
        assert_eq!(nodes[3].password, "pw");
    }

    #[test]
    fn malformed_node_records_warning_and_continues() {
        let text = r#"proxies:
  - name: Good
    type: trojan
    server: example.com
    port: 443
    password: pw
  - name: Bad
    type: trojan
    server: example.com
    port: 99999
    password: pw
  - name: Bad2
    type: unknown-proto
    server: example.com
    port: 443
"#;
        let (nodes, warnings) = parse_clash_yaml(text);
        assert_eq!(nodes.len(), 1);
        assert_eq!(warnings.len(), 2);
        assert!(warnings.iter().all(|w| w.code == "parse_failed"));
    }

    #[test]
    fn parses_quoted_values_with_colons_and_comments() {
        let text = "proxies:\n  - name: \"a: b # c\"  # trailing comment\n    type: ss\n    server: example.com\n    port: 8388\n    cipher: aes-128-gcm\n    password: 'p:w'\n";
        let (nodes, warnings) = parse_clash_yaml(text);
        assert!(warnings.is_empty());
        assert_eq!(nodes[0].name, "a: b # c");
        assert_eq!(nodes[0].password, "p:w");
    }

    #[test]
    fn parses_wireguard_node() {
        let text = "proxies:\n  - name: WG\n    type: wireguard\n    server: example.com\n    port: 51820\n    private-key: cHJpdmF0ZQ==\n    public-key: cHVibGlj\n    ip: 192.0.2.2\n    reserved: [1,2,3]\n";
        let (nodes, warnings) = parse_clash_yaml(text);
        assert!(warnings.is_empty());
        assert_eq!(nodes[0].protocol, "wireguard");
        assert_eq!(nodes[0].private_key, "cHJpdmF0ZQ==");
        assert_eq!(nodes[0].reserved, vec![1u8, 2, 3]);
    }

    #[test]
    fn parses_grpc_and_xhttp() {
        let text = r#"proxies:
  - name: G
    type: vless
    server: example.com
    port: 443
    uuid: u
    network: grpc
    grpc-opts:
      grpc-service-name: svc
    tls: true
  - name: X
    type: vless
    server: example.com
    port: 443
    uuid: u
    network: xhttp
    xhttp-opts:
      path: /x
      host: x.example.com
      mode: auto
"#;
        let (nodes, _) = parse_clash_yaml(text);
        assert_eq!(nodes[0].transport.network, "grpc");
        assert_eq!(nodes[0].transport.grpc_service_name, "svc");
        assert_eq!(nodes[1].transport.network, "xhttp");
        assert_eq!(nodes[1].transport.xhttp_path, "/x");
        assert_eq!(nodes[1].transport.xhttp_mode, "auto");
    }
}
