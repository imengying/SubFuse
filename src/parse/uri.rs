use crate::ir::{NodeIR, Tls, Transport, Warning};
use crate::util::{b64_decode_lenient, percent_decode, percent_encode};
use std::collections::BTreeMap;

/// 拆出 scheme 之后的原始部分（不 percent 解码）。
fn split_scheme(line: &str) -> Option<(&str, &str)> {
    let idx = line.find("://")?;
    let scheme = &line[..idx];
    let rest = &line[idx + 3..];
    Some((scheme, rest))
}

/// 从整行里拆出 fragment 备注（未编码的 `#` 也按第一个 `#` 切）。
fn split_fragment(rest: &str) -> (&str, String) {
    match rest.find('#') {
        Some(idx) => (&rest[..idx], percent_decode(&rest[idx + 1..])),
        None => (rest, String::new()),
    }
}

fn split_query(s: &str) -> (&str, BTreeMap<String, String>) {
    let mut params = BTreeMap::new();
    let Some(idx) = s.find('?') else {
        return (s, params);
    };
    let body = &s[..idx];
    let query = &s[idx + 1..];
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.find('=') {
            Some(i) => (&pair[..i], &pair[i + 1..]),
            None => (pair, ""),
        };
        let key = percent_decode(k).trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        params.insert(key, percent_decode(v));
    }
    (body, params)
}

/// 解析 `userinfo@host:port[/path]`。
struct Authority {
    userinfo: String,
    host: String,
    port: u16,
}

fn parse_authority(body: &str) -> Result<Authority, String> {
    // 去掉可能出现在 host 后的路径
    let mut userinfo = String::new();
    let mut hostport = body;
    if let Some(at) = body.rfind('@') {
        userinfo = body[..at].to_string();
        hostport = &body[at + 1..];
    }
    let hostport = match hostport.find('/') {
        Some(i) => &hostport[..i],
        None => hostport,
    };
    if hostport.is_empty() {
        return Err("缺少主机地址".into());
    }

    let (host, port_str) = if let Some(rest) = hostport.strip_prefix('[') {
        let end = rest.find(']').ok_or_else(|| "IPv6 地址缺少右括号".to_string())?;
        let host = rest[..end].to_string();
        let after = &rest[end + 1..];
        let port = after.strip_prefix(':').unwrap_or("");
        (host, port)
    } else {
        match hostport.rfind(':') {
            Some(i) => (hostport[..i].to_string(), &hostport[i + 1..]),
            None => return Err("缺少端口".into()),
        }
    };

    if host.is_empty() {
        return Err("主机为空".into());
    }
    let port: u16 = port_str
        .trim()
        .parse()
        .map_err(|_| format!("端口无效: {port_str}"))?;
    if port == 0 {
        return Err("端口为 0".into());
    }
    Ok(Authority {
        userinfo,
        host,
        port,
    })
}

fn q<'a>(params: &'a BTreeMap<String, String>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| params.get(*k).map(|s| s.as_str()))
        .filter(|s| !s.is_empty())
}

fn is_true(v: Option<&str>) -> bool {
    matches!(
        v.map(|s| s.trim().to_lowercase()).as_deref(),
        Some("1") | Some("true") | Some("yes") | Some("on")
    )
}

fn split_list(s: &str) -> Vec<String> {
    s.split(',')
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

fn apply_alpn(tls: &mut Tls, params: &BTreeMap<String, String>) {
    if let Some(v) = q(params, &["alpn"]) {
        tls.alpn = split_list(v);
    }
}

/// 把 `type/path/host/serviceName/mode` 等统一映射到 Transport。
fn apply_transport(transport: &mut Transport, params: &BTreeMap<String, String>) {
    let net = q(params, &["type", "net", "network"])
        .unwrap_or("tcp")
        .to_lowercase();
    let network = match net.as_str() {
        "" | "tcp" | "raw" => "tcp".to_string(),
        "ws" | "websocket" => "ws".to_string(),
        "grpc" | "gun" => "grpc".to_string(),
        "h2" | "http" => {
            // http 且带 h2 语义时用 h2，否则按 http
            if net == "h2" {
                "h2".to_string()
            } else {
                "http".to_string()
            }
        }
        "xhttp" | "splithttp" => "xhttp".to_string(),
        other => other.to_string(),
    };
    transport.network = network.clone();

    match network.as_str() {
        "ws" => {
            if let Some(p) = q(params, &["path"]) {
                transport.ws_path = p.to_string();
            }
            if let Some(h) = q(params, &["host"]) {
                transport.ws_host = h.to_string();
            }
            if let Some(v) = q(params, &["ed", "eh", "earlydata", "early_data"])
                && let Ok(n) = v.trim().parse::<u32>()
            {
                transport.ws_early_data = Some(n);
            }
        }
        "grpc" => {
            if let Some(s) = q(params, &["servicename", "service_name", "service-name", "path"]) {
                transport.grpc_service_name = s.to_string();
            }
            if let Some(m) = q(params, &["mode"]) {
                transport.grpc_mode = m.to_string();
            }
        }
        "h2" => {
            if let Some(p) = q(params, &["path"]) {
                transport.h2_path = p.to_string();
            }
            if let Some(h) = q(params, &["host"]) {
                transport.h2_host = split_list(h);
            }
        }
        "http" => {
            if let Some(p) = q(params, &["path"]) {
                transport.http_path = split_list(p);
            }
            if let Some(h) = q(params, &["host"]) {
                let mut headers = BTreeMap::new();
                headers.insert("Host".to_string(), h.to_string());
                transport.http_headers = headers;
            }
        }
        "xhttp" => {
            if let Some(p) = q(params, &["path"]) {
                transport.xhttp_path = p.to_string();
            }
            if let Some(h) = q(params, &["host"]) {
                transport.xhttp_host = h.to_string();
            }
            if let Some(m) = q(params, &["mode"]) {
                transport.xhttp_mode = m.to_string();
            }
            for (k, v) in params {
                if k.starts_with("xhttp") || k.starts_with("x-") || k.starts_with("extra") {
                    transport.xhttp_extra.insert(k.clone(), v.clone());
                }
            }
        }
        _ => {}
    }
}

fn apply_tls(tls: &mut Tls, params: &BTreeMap<String, String>) {
    let security = q(params, &["security"]).map(|s| s.to_lowercase());
    if let Some(sec) = security {
        if sec == "reality" || sec == "tls" || sec == "xtls" {
            tls.enabled = true;
        } else if sec == "none" || sec.is_empty() {
            tls.enabled = false;
        }
    }
    if let Some(sni) = q(params, &["sni", "peer", "servername"]) {
        tls.sni = sni.to_string();
    }
    if let Some(fp) = q(params, &["fp", "fingerprint"]) {
        tls.fingerprint = fp.to_string();
    }
    apply_alpn(tls, params);
    if is_true(q(params, &["allowinsecure", "insecure", "allow_insecure", "skip-cert-verify"])) {
        tls.skip_cert_verify = true;
    }
    if let Some(pbk) = q(params, &["pbk", "publickey", "public_key"]) {
        tls.reality_public_key = pbk.to_string();
        tls.enabled = true;
    }
    if let Some(sid) = q(params, &["sid", "shortid", "short_id"]) {
        tls.reality_short_id = sid.to_string();
        tls.enabled = true;
    }
    if let Some(spx) = q(params, &["spx", "spiderx", "spider_x"]) {
        tls.reality_spider_x = spx.to_string();
    }
    if let Some(ech) = q(params, &["ech"]) {
        tls.ech = ech.to_string();
    }
}

/// 解析一条分享链接。失败返回错误说明，不 panic。
pub fn parse_uri(line: &str) -> Result<NodeIR, String> {
    let line = line.trim();
    let (scheme, rest) = split_scheme(line).ok_or_else(|| "不是分享链接".to_string())?;
    let scheme = scheme.to_lowercase();
    match scheme.as_str() {
        "vless" => parse_vless(rest),
        "vmess" => parse_vmess(rest),
        "trojan" => parse_trojan(rest),
        "ss" => parse_ss(rest),
        "hysteria2" | "hy2" => parse_hysteria2(rest),
        "tuic" => parse_tuic(rest),
        "anytls" => parse_anytls(rest),
        "tsubasa" => parse_tsubasa(rest),
        "socks5" | "socks" => parse_socks(rest, false),
        "http" | "https" => parse_http(rest, scheme == "https"),
        other => Err(format!("不支持的协议: {other}")),
    }
}

fn parse_vless(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let uuid = percent_decode(&auth.userinfo);
    if uuid.is_empty() {
        return Err("vless 缺少 uuid".into());
    }
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "vless".into(),
        server: auth.host,
        port: auth.port,
        uuid,
        ..Default::default()
    };
    if let Some(enc) = q(&params, &["encryption"]) {
        n.encryption = enc.to_string();
    }
    if let Some(flow) = q(&params, &["flow"]) {
        n.flow = flow.to_string();
    }
    if let Some(pe) = q(&params, &["packetencoding", "packet_encoding"]) {
        n.packet_encoding = pe.to_string();
    }
    apply_transport(&mut n.transport, &params);
    apply_tls(&mut n.tls, &params);
    if is_true(q(&params, &["udp"])) {
        n.udp = Some(true);
    }
    Ok(n)
}

fn parse_trojan(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let password = percent_decode(&auth.userinfo);
    if password.is_empty() {
        return Err("trojan 缺少密码".into());
    }
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "trojan".into(),
        server: auth.host,
        port: auth.port,
        password,
        ..Default::default()
    };
    apply_transport(&mut n.transport, &params);
    n.tls.enabled = true;
    apply_tls(&mut n.tls, &params);
    Ok(n)
}

fn parse_anytls(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let password = percent_decode(&auth.userinfo);
    if password.is_empty() {
        return Err("anytls 缺少密码".into());
    }
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "anytls".into(),
        server: auth.host,
        port: auth.port,
        password,
        ..Default::default()
    };
    n.tls.enabled = true;
    apply_tls(&mut n.tls, &params);
    Ok(n)
}

fn parse_tsubasa(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let password = percent_decode(&auth.userinfo);
    if password.is_empty() {
        return Err("tsubasa 缺少密码".into());
    }
    if q(&params, &["via"]).is_some() {
        return Err("tsubasa 暂不支持 via 中转参数".into());
    }

    let mut look = q(&params, &["look"]).unwrap_or("").to_lowercase();
    match q(&params, &["transport"]).unwrap_or("").to_lowercase().as_str() {
        "" | "udp" | "faketcp-auto" => {}
        "tcp" => {
            if look == "tls" {
                look = "quic".into();
            }
        }
        other => return Err(format!("tsubasa 不支持的 transport: {other}")),
    }

    let mut opts = crate::ir::TsubasaOpts::default();
    match q(&params, &["obfs"]).unwrap_or("").to_lowercase().as_str() {
        "" | "none" | "false" | "0" => {}
        "tls" | "true" | "1" => {
            if !look.is_empty() {
                return Err("tsubasa 的 obfs 与 look 不能同时启用".into());
            }
            opts.obfs = Some(true);
        }
        other => return Err(format!("tsubasa 不支持的 obfs: {other}")),
    }
    if !look.is_empty() {
        if look != "quic" {
            return Err(format!("tsubasa 不支持的 look: {look}"));
        }
        opts.look = look;
        if let Some(sni) = q(&params, &["sni", "look-name", "look_name"]) {
            opts.look_name = sni.to_string();
        }
        if let Some(hello) = q(&params, &["hello"])
            && hello.eq_ignore_ascii_case("browser")
        {
            opts.hello = "browser".into();
        }
    }
    if let Some(also) = q(&params, &["also"]) {
        opts.also = also
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
    }
    if let Some(paths) = q(&params, &["paths"])
        && let Ok(v) = paths.trim().parse::<u16>()
        && v > 0
    {
        opts.paths = Some(v);
    }
    if let Some(fec) = q(&params, &["fec"]) {
        opts.fec = Some(is_true(Some(fec)));
    }

    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "tsubasa".into(),
        server: auth.host,
        port: auth.port,
        password,
        udp: Some(true),
        ..Default::default()
    };
    if let Some(ports) = q(&params, &["ports"]) {
        n.ports = ports.to_string();
    }
    if let Some(mtu) = q(&params, &["mtu"])
        && let Ok(v) = mtu.trim().parse::<u16>()
        && v > 0
    {
        n.mtu = Some(v);
    }
    if !opts.is_empty() {
        n.tsubasa = Some(opts);
    }
    Ok(n)
}

fn parse_hysteria2(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let password = percent_decode(&auth.userinfo);
    if password.is_empty() {
        return Err("hysteria2 缺少认证密码".into());
    }
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "hysteria2".into(),
        server: auth.host,
        port: auth.port,
        password,
        ..Default::default()
    };
    n.tls.enabled = true;
    apply_tls(&mut n.tls, &params);
    if let Some(obfs) = q(&params, &["obfs"]) {
        n.obfs = obfs.to_string();
    }
    if let Some(op) = q(&params, &["obfs-password", "obfs_password", "obfspassword"]) {
        n.obfs_password = op.to_string();
    }
    if let Some(up) = q(&params, &["up", "upmbps"]) {
        n.up = up.to_string();
    }
    if let Some(down) = q(&params, &["down", "downmbps"]) {
        n.down = down.to_string();
    }
    if let Some(ports) = q(&params, &["mport", "ports"]) {
        n.ports = ports.to_string();
    }
    if let Some(hi) = q(&params, &["hop-interval", "hop_interval"])
        && let Ok(v) = hi.trim().parse::<u32>()
    {
        n.hop_interval = Some(v);
    }
    if is_true(q(&params, &["insecure", "allowinsecure", "allow_insecure"])) {
        n.tls.skip_cert_verify = true;
    }
    Ok(n)
}

fn parse_tuic(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let info = percent_decode(&auth.userinfo);
    if info.is_empty() {
        return Err("tuic 缺少 uuid/密码".into());
    }
    let (uuid, password) = match info.find(':') {
        Some(i) => (info[..i].to_string(), info[i + 1..].to_string()),
        None => (info.clone(), String::new()),
    };
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "tuic".into(),
        server: auth.host,
        port: auth.port,
        uuid,
        password,
        ..Default::default()
    };
    n.tls.enabled = true;
    apply_tls(&mut n.tls, &params);
    if let Some(cc) = q(&params, &["congestion_control", "congestion-controller", "congestion"]) {
        n.congestion_controller = cc.to_string();
    }
    if let Some(urm) = q(&params, &["udp_relay_mode", "udp-relay-mode"]) {
        n.udp_relay_mode = urm.to_string();
    }
    if let Some(v) = q(&params, &["reduce_rtt", "reduce-rtt"]) {
        n.reduce_rtt = Some(is_true(Some(v)));
    }
    if let Some(v) = q(&params, &["disable_sni", "disable-sni"]) {
        n.disable_sni = Some(is_true(Some(v)));
    }
    if let Some(v) = q(&params, &["heartbeat_interval", "heartbeat-interval"])
        && let Ok(x) = v.trim().parse::<u32>()
    {
        n.heartbeat_interval = Some(x);
    }
    if is_true(q(&params, &["insecure", "allow_insecure", "allowinsecure"])) {
        n.tls.skip_cert_verify = true;
    }
    Ok(n)
}

fn parse_socks(rest: &str, _is_https: bool) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let info = percent_decode(&auth.userinfo);
    let (username, password) = match info.find(':') {
        Some(i) => (info[..i].to_string(), info[i + 1..].to_string()),
        None => (info, String::new()),
    };
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "socks5".into(),
        server: auth.host,
        port: auth.port,
        username,
        password,
        ..Default::default()
    };
    apply_tls(&mut n.tls, &params);
    if is_true(q(&params, &["tls"])) {
        n.tls.enabled = true;
    }
    Ok(n)
}

fn parse_http(rest: &str, default_tls: bool) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    let auth = parse_authority(body)?;
    let info = percent_decode(&auth.userinfo);
    let (username, password) = match info.find(':') {
        Some(i) => (info[..i].to_string(), info[i + 1..].to_string()),
        None => (info, String::new()),
    };
    let mut n = NodeIR {
        name: if name.is_empty() { auth.host.clone() } else { name },
        protocol: "http".into(),
        server: auth.host,
        port: auth.port,
        username,
        password,
        ..Default::default()
    };
    if default_tls {
        n.tls.enabled = true;
    }
    apply_tls(&mut n.tls, &params);
    Ok(n)
}

/// ss:// 三种形态：SIP002、整串 Base64、明文 method:password@host:port。
fn parse_ss(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    if body.is_empty() {
        return Err("ss 链接为空".into());
    }

    if body.contains('@') {
        // 明文 method:password@host:port 含冒号（Base64 不会含冒号），先判断再走 Base64 解码
        let auth = parse_authority(body)?;
        let raw_info = percent_decode(&auth.userinfo);
        let info = if raw_info.contains(':') {
            raw_info
        } else {
            match b64_decode_lenient(&raw_info) {
                Some(decoded) => String::from_utf8_lossy(&decoded).into_owned(),
                None => raw_info,
            }
        };
        let (method, password) = split_method_password(&info)?;
        return finish_ss(method, password, auth.host, auth.port, name, &params);
    }

    // 整串 Base64
    let decoded = b64_decode_lenient(body).ok_or_else(|| "ss 内容无法 Base64 解码".to_string())?;
    let text = String::from_utf8_lossy(&decoded).into_owned();
    let (inner, inner_params) = split_query(&text);
    let auth = parse_authority(inner)?;
    let info = percent_decode(&auth.userinfo);
    let (method, password) = split_method_password(&info)?;
    let merged = if params.is_empty() { inner_params } else { params };
    finish_ss(method, password, auth.host, auth.port, name, &merged)
}

fn split_method_password(info: &str) -> Result<(String, String), String> {
    let idx = info.find(':').ok_or_else(|| "ss 缺少 method:password".to_string())?;
    let method = info[..idx].to_string();
    let password = info[idx + 1..].to_string();
    if method.is_empty() {
        return Err("ss method 为空".into());
    }
    Ok((method, password))
}

fn finish_ss(
    method: String,
    password: String,
    host: String,
    port: u16,
    name: String,
    params: &BTreeMap<String, String>,
) -> Result<NodeIR, String> {
    let mut n = NodeIR {
        name: if name.is_empty() { host.clone() } else { name },
        protocol: "ss".into(),
        server: host,
        port,
        cipher: method,
        password,
        ..Default::default()
    };
    if let Some(plugin) = q(params, &["plugin"]) {
        let mut parts = plugin.splitn(2, ';');
        n.plugin = parts.next().unwrap_or("").to_string();
        if let Some(rest) = parts.next() {
            for kv in rest.split(';') {
                if kv.is_empty() {
                    continue;
                }
                match kv.find('=') {
                    Some(i) => {
                        n.plugin_opts
                            .insert(kv[..i].to_string(), kv[i + 1..].to_string());
                    }
                    None => {
                        n.plugin_opts.insert(kv.to_string(), "true".to_string());
                    }
                }
            }
        }
    }
    Ok(n)
}

fn parse_vmess(rest: &str) -> Result<NodeIR, String> {
    let (body, name) = split_fragment(rest);
    let (body, params) = split_query(body);
    // 形态一：base64(JSON)
    if let Some(decoded) = b64_decode_lenient(body)
        && let Ok(json) = serde_json::from_slice::<serde_json::Value>(&decoded)
        && json.is_object()
    {
        return vmess_from_json(&json, name);
    }
    // 形态二：vmess://uuid@host:port?params
    if body.contains('@') {
        let auth = parse_authority(body)?;
        let uuid = percent_decode(&auth.userinfo);
        if uuid.is_empty() {
            return Err("vmess 缺少 uuid".into());
        }
        let mut n = NodeIR {
            name: if name.is_empty() { auth.host.clone() } else { name },
            protocol: "vmess".into(),
            server: auth.host,
            port: auth.port,
            uuid,
            alter_id: Some(0),
            cipher: "auto".into(),
            ..Default::default()
        };
        apply_transport(&mut n.transport, &params);
        apply_tls(&mut n.tls, &params);
        return Ok(n);
    }
    Err("vmess 内容无法解析".into())
}

fn json_str(v: &serde_json::Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(val) = v.get(*k) {
            match val {
                serde_json::Value::String(s) if !s.trim().is_empty() => {
                    return Some(s.trim().to_string());
                }
                serde_json::Value::Number(n) => return Some(n.to_string()),
                _ => {}
            }
        }
    }
    None
}

fn json_bool(v: &serde_json::Value, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(val) = v.get(*k) {
            match val {
                serde_json::Value::Bool(b) => return Some(*b),
                serde_json::Value::Number(n) => return Some(n.as_i64().unwrap_or(0) != 0),
                serde_json::Value::String(s) => match s.trim().to_lowercase().as_str() {
                    "1" | "true" | "yes" | "on" => return Some(true),
                    "0" | "false" | "no" | "off" => return Some(false),
                    _ => {}
                },
                _ => {}
            }
        }
    }
    None
}

fn vmess_from_json(v: &serde_json::Value, name: String) -> Result<NodeIR, String> {
    let add = json_str(v, &["add", "address", "host"]).ok_or_else(|| "vmess 缺少地址".to_string())?;
    let port_raw = json_str(v, &["port"]).ok_or_else(|| "vmess 缺少端口".to_string())?;
    let port: u16 = port_raw
        .trim()
        .parse()
        .map_err(|_| format!("vmess 端口无效: {port_raw}"))?;
    if port == 0 {
        return Err("vmess 端口为 0".into());
    }
    let id = json_str(v, &["id", "uuid"]).ok_or_else(|| "vmess 缺少 id".to_string())?;
    let ps = json_str(v, &["ps", "remarks"]).unwrap_or_default();
    let aid = json_str(v, &["aid", "alterId"]).unwrap_or_else(|| "0".to_string());

    let mut n = NodeIR {
        name: if !name.is_empty() {
            name
        } else if !ps.is_empty() {
            ps
        } else {
            add.clone()
        },
        protocol: "vmess".into(),
        server: add,
        port,
        uuid: id,
        alter_id: aid.trim().parse::<u16>().ok().or(Some(0)),
        cipher: json_str(v, &["scy", "security"]).unwrap_or_else(|| "auto".to_string()),
        ..Default::default()
    };

    let net = json_str(v, &["net", "network"]).unwrap_or_else(|| "tcp".to_string());
    let path = json_str(v, &["path"]).unwrap_or_default();
    let host = json_str(v, &["host"]).unwrap_or_default();
    let header_type = json_str(v, &["type"]).unwrap_or_default();

    let mut params: BTreeMap<String, String> = BTreeMap::new();
    params.insert("type".into(), net.to_lowercase());
    if !path.is_empty() {
        params.insert("path".into(), path);
    }
    if !host.is_empty() {
        params.insert("host".into(), host);
    }
    if !header_type.is_empty() && header_type != "none" {
        params.insert("headerType".into(), header_type);
    }
    apply_transport(&mut n.transport, &params);

    let tls = json_str(v, &["tls"]).unwrap_or_default().to_lowercase();
    if tls == "tls" || tls == "reality" || tls == "xtls" || json_bool(v, &["tls"]) == Some(true) {
        n.tls.enabled = true;
    }
    if let Some(sni) = json_str(v, &["sni", "peer"]) {
        n.tls.sni = sni;
    }
    if let Some(fp) = json_str(v, &["fp", "fingerprint"]) {
        n.tls.fingerprint = fp;
    }
    if let Some(alpn) = json_str(v, &["alpn"]) {
        n.tls.alpn = split_list(&alpn);
    }
    if json_bool(v, &["allowInsecure", "allow_insecure", "insecure", "skip-cert-verify"]) == Some(true)
        || json_bool(v, &["verify_cert"]) == Some(false)
    {
        n.tls.skip_cert_verify = true;
    }
    if let Some(pe) = json_str(v, &["packetEncoding", "packet_encoding"]) {
        n.packet_encoding = pe;
    }
    Ok(n)
}

/// 批量解析 URI 文本（按行），单条失败记 warning。
pub fn parse_uri_lines(text: &str) -> (Vec<NodeIR>, Vec<Warning>) {
    let mut nodes = Vec::new();
    let mut warnings = Vec::new();
    for (idx, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        match parse_uri(line) {
            Ok(n) => nodes.push(n),
            Err(e) => warnings.push(Warning::at(
                "parse_failed",
                format!("第 {} 行解析失败: {e}", idx + 1),
                (idx + 1) as u32,
            )),
        }
    }
    (nodes, warnings)
}

pub fn encode_name(name: &str) -> String {
    percent_encode(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vless_reality_full_params() {
        let line = "vless://11111111-2222-3333-4444-555555555555@example.com:443?security=reality&sni=www.example.com&fp=chrome&pbk=PUBKEY&sid=abcd&spx=%2F&flow=xtls-rprx-vision&type=tcp#%E8%8A%82%E7%82%B9A";
        let n = parse_uri(line).unwrap();
        assert_eq!(n.protocol, "vless");
        assert_eq!(n.server, "example.com");
        assert_eq!(n.port, 443);
        assert_eq!(n.name, "节点A");
        assert_eq!(n.flow, "xtls-rprx-vision");
        assert!(n.tls.enabled);
        assert_eq!(n.tls.sni, "www.example.com");
        assert_eq!(n.tls.reality_public_key, "PUBKEY");
        assert_eq!(n.tls.reality_short_id, "abcd");
    }

    #[test]
    fn vless_ws_and_unencoded_hash_remark() {
        let line = "vless://uuid@example.com:443?type=ws&path=%2Fws&host=cdn.example.com&security=tls&sni=example.com#名字 #2";
        let n = parse_uri(line).unwrap();
        assert_eq!(n.name, "名字 #2");
        assert_eq!(n.transport.network, "ws");
        assert_eq!(n.transport.ws_path, "/ws");
        assert_eq!(n.transport.ws_host, "cdn.example.com");
    }

    #[test]
    fn vmess_base64_json() {
        let json = r#"{"v":"2","ps":"VMess节点","add":"example.com","port":"8443","id":"11111111-2222-3333-4444-555555555555","aid":"0","scy":"auto","net":"ws","type":"none","host":"cdn.example.com","path":"/ws","tls":"tls","sni":"example.com"}"#;
        let line = format!("vmess://{}", crate::util::b64_encode_std(json.as_bytes()));
        let n = parse_uri(&line).unwrap();
        assert_eq!(n.protocol, "vmess");
        assert_eq!(n.name, "VMess节点");
        assert_eq!(n.port, 8443);
        assert_eq!(n.transport.network, "ws");
        assert_eq!(n.transport.ws_path, "/ws");
        assert!(n.tls.enabled);
        assert_eq!(n.tls.sni, "example.com");
    }

    #[test]
    fn vmess_string_port_and_missing_padding() {
        let json = r#"{"ps":"P","add":"1.2.3.4","port":443,"id":"uuid-1","aid":0,"net":"tcp"}"#;
        let line = format!("vmess://{}", crate::util::b64_encode_url(json.as_bytes()));
        let n = parse_uri(&line).unwrap();
        assert_eq!(n.port, 443);
        assert_eq!(n.alter_id, Some(0));
    }

    #[test]
    fn trojan_with_ws() {
        let line = "trojan://password123@example.com:443?sni=example.com&type=ws&path=/trojan&host=cdn.example.com#T";
        let n = parse_uri(line).unwrap();
        assert_eq!(n.protocol, "trojan");
        assert_eq!(n.password, "password123");
        assert!(n.tls.enabled);
        assert_eq!(n.transport.network, "ws");
    }

    #[test]
    fn ss_sip002_and_legacy_base64() {
        let userinfo = crate::util::b64_encode_url(b"aes-256-gcm:password");
        let line = format!("ss://{userinfo}@example.com:8388#SS节点");
        let n = parse_uri(&line).unwrap();
        assert_eq!(n.protocol, "ss");
        assert_eq!(n.cipher, "aes-256-gcm");
        assert_eq!(n.password, "password");
        assert_eq!(n.name, "SS节点");

        let legacy = crate::util::b64_encode_std(b"aes-128-gcm:pw@example.com:8388");
        let line2 = format!("ss://{legacy}#Legacy");
        let n2 = parse_uri(&line2).unwrap();
        assert_eq!(n2.cipher, "aes-128-gcm");
        assert_eq!(n2.server, "example.com");
        assert_eq!(n2.port, 8388);
    }

    #[test]
    fn ss_plaintext_userinfo() {
        let n = parse_uri("ss://aes-256-gcm:my-secret@example.com:8388#PlainSS").unwrap();
        assert_eq!(n.cipher, "aes-256-gcm");
        assert_eq!(n.password, "my-secret");
        assert_eq!(n.name, "PlainSS");
    }

    #[test]
    fn vmess_bool_allow_insecure_and_verify_cert_polarity() {
        let j1 = r#"{"ps":"A","add":"example.com","port":443,"id":"u","tls":"tls","allowInsecure":true}"#;
        let n1 = parse_uri(&format!("vmess://{}", crate::util::b64_encode_std(j1.as_bytes()))).unwrap();
        assert!(n1.tls.skip_cert_verify);

        let j2 = r#"{"ps":"B","add":"example.com","port":443,"id":"u","tls":"tls","verify_cert":true}"#;
        let n2 = parse_uri(&format!("vmess://{}", crate::util::b64_encode_std(j2.as_bytes()))).unwrap();
        assert!(!n2.tls.skip_cert_verify);

        let j3 = r#"{"ps":"C","add":"example.com","port":443,"id":"u","tls":"tls","verify_cert":false}"#;
        let n3 = parse_uri(&format!("vmess://{}", crate::util::b64_encode_std(j3.as_bytes()))).unwrap();
        assert!(n3.tls.skip_cert_verify);
    }

    #[test]
    fn ss_with_plugin() {
        let userinfo = crate::util::b64_encode_url(b"aes-256-gcm:pw");
        let line = format!(
            "ss://{userinfo}@example.com:8388?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dexample.com#P"
        );
        let n = parse_uri(&line).unwrap();
        assert_eq!(n.plugin, "obfs-local");
        assert_eq!(n.plugin_opts.get("obfs").map(String::as_str), Some("http"));
        assert_eq!(
            n.plugin_opts.get("obfs-host").map(String::as_str),
            Some("example.com")
        );
    }

    #[test]
    fn hysteria2_and_hy2_alias() {
        let line = "hysteria2://pw@example.com:443?sni=example.com&obfs=salamander&obfs-password=op&insecure=1#H";
        let n = parse_uri(line).unwrap();
        assert_eq!(n.protocol, "hysteria2");
        assert_eq!(n.obfs, "salamander");
        assert_eq!(n.obfs_password, "op");
        assert!(n.tls.skip_cert_verify);
        let n2 = parse_uri("hy2://pw@example.com:443#H2").unwrap();
        assert_eq!(n2.protocol, "hysteria2");
    }

    #[test]
    fn tuic_v5_uuid_password() {
        let line = "tuic://uuid:password@example.com:443?congestion_control=bbr&alpn=h3&sni=example.com#TUIC";
        let n = parse_uri(line).unwrap();
        assert_eq!(n.protocol, "tuic");
        assert_eq!(n.uuid, "uuid");
        assert_eq!(n.password, "password");
        assert_eq!(n.congestion_controller, "bbr");
        assert_eq!(n.tls.alpn, vec!["h3".to_string()]);
    }

    #[test]
    fn anytls_link() {
        let n = parse_uri("anytls://pw@example.com:443?sni=example.com#A").unwrap();
        assert_eq!(n.protocol, "anytls");
        assert!(n.tls.enabled);
    }

    #[test]
    fn tsubasa_links_parse_look_obfs_ports_and_also() {
        let n = parse_uri(
            "tsubasa://secret@node.example.com:15300?look=quic&sni=www.cloudflare.com&hello=browser&ports=443,8443-8445&also=2001:db8::1,192.0.2.10:15301#JP-Tsubasa",
        )
        .unwrap();
        assert_eq!(n.protocol, "tsubasa");
        assert_eq!(n.password, "secret");
        assert_eq!(n.port, 15300);
        assert_eq!(n.ports, "443,8443-8445");
        assert_eq!(n.udp, Some(true));
        let ts = n.tsubasa.as_ref().unwrap();
        assert_eq!(ts.look, "quic");
        assert_eq!(ts.look_name, "www.cloudflare.com");
        assert_eq!(ts.hello, "browser");
        assert_eq!(ts.also, vec!["2001:db8::1", "192.0.2.10:15301"]);

        let obfs = parse_uri("tsubasa://pw@node.example.com:15300?obfs=tls#Obfs").unwrap();
        assert_eq!(obfs.tsubasa.as_ref().unwrap().obfs, Some(true));

        assert!(parse_uri("tsubasa://pw@node.example.com:15300?obfs=tls&look=quic#Bad").is_err());
        assert!(parse_uri("tsubasa://pw@node.example.com:15300?via=relay#Bad").is_err());
    }

    #[test]
    fn socks5_and_http_links() {
        let s = parse_uri("socks5://user:pass@example.com:1080#S").unwrap();
        assert_eq!(s.protocol, "socks5");
        assert_eq!(s.username, "user");
        let h = parse_uri("https://user:pass@example.com:8443#H").unwrap();
        assert_eq!(h.protocol, "http");
        assert!(h.tls.enabled);
    }

    #[test]
    fn ipv6_host_parsing() {
        let n = parse_uri("trojan://pw@[2001:db8::1]:443#v6").unwrap();
        assert_eq!(n.server, "2001:db8::1");
        assert_eq!(n.port, 443);
    }

    #[test]
    fn malformed_lines_record_warnings_without_aborting() {
        let text = "vless://uuid@example.com:443#ok\nnot-a-link\ntrojan://pw@example.com:443#ok2\n";
        let (nodes, warnings) = parse_uri_lines(text);
        assert_eq!(nodes.len(), 2);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "parse_failed");
        assert_eq!(warnings[0].line, Some(2));
    }

    #[test]
    fn missing_port_is_error() {
        assert!(parse_uri("vless://uuid@example.com#x").is_err());
    }
}
