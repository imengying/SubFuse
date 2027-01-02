//! 节点编辑：把「用户改了哪些字段」合并进现有 NodeIR，并重算身份指纹。
//!
//! 这些规则原本散在 TS 的 API 处理函数里（逐字段收敛 + 校验 + 再调 identify_node）。
//! 挪到这里的原因：字段范围（哪些字段可编辑、凭据按协议落在哪个字段、端口/地址的
//! 合法区间、空值怎么收敛）本质是节点模型的一部分，和解析器、渲染器共享同一份
//! 语义定义；分散在两处必然分叉 —— 例如解析器认 `hysteria2` 而编辑器只认 `hy2`。
//!
//! 输入是「现有 IR + 补丁」，输出是「合并后的 IR + 重算后的身份」，I/O 全留给 TS。

use crate::ir::{NodeIR, ParsedNode};
use crate::parse::enrich;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 补丁里所有「传了就改、没传就保持原值」的字段。
///
/// 用 `Option` 区分「没传」和「传了空值」：清空 SNI 和「不动 SNI」是两种意图，
/// 不能都合并成同一个分支。
#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(default)]
pub struct NodeEditPatch {
    // ---- 身份相关 ----
    pub protocol: Option<String>,
    pub server: Option<String>,
    pub port: Option<u32>,
    pub uuid: Option<String>,
    pub password: Option<String>,
    pub username: Option<String>,
    pub cipher: Option<String>,
    pub private_key: Option<String>,
    pub public_key: Option<String>,
    pub preshared_key: Option<String>,
    pub local_address_v4: Option<String>,
    pub local_address_v6: Option<String>,
    pub flow: Option<String>,
    pub encryption: Option<String>,
    pub obfs: Option<String>,
    pub obfs_password: Option<String>,
    pub ports: Option<String>,
    pub look: Option<String>,
    pub look_name: Option<String>,
    pub plugin: Option<String>,

    // ---- TLS ----
    pub tls: Option<bool>,
    pub sni: Option<String>,
    pub alpn: Option<Vec<String>>,
    pub fingerprint: Option<String>,
    pub skip_cert_verify: Option<bool>,
    pub reality_public_key: Option<String>,
    pub reality_short_id: Option<String>,

    // ---- 传输层 ----
    pub network: Option<String>,
    pub ws_path: Option<String>,
    pub ws_host: Option<String>,
    pub grpc_service_name: Option<String>,
}

#[derive(Deserialize)]
pub struct NodeEditRequest {
    pub source_id: i64,
    /// 库里的现有 IR（解密后的完整对象）
    pub ir: Value,
    /// 用户改动；没出现的字段保持原值
    pub patch: NodeEditPatch,
    /// 现有 display_name（补丁里没有就直接沿用）
    pub display_name: Option<String>,
    /// 现有状态（补丁里没有就直接沿用）
    pub status: Option<String>,
}

#[derive(Serialize)]
pub struct NodeEditResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::ir::ApiError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ir: Option<NodeIR>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<Identity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// 补丁里是否带 display_name（TS 侧据此决定要不要写回该列）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name_changed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_changed: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Identity {
    pub node_key: String,
    pub credential_id: String,
    pub transport_identity: String,
    pub content_hash: String,
    pub protocol: String,
    pub server: String,
    pub port: u16,
    pub origin_name: String,
}

fn fail(message: impl Into<String>) -> NodeEditResponse {
    NodeEditResponse {
        ok: false,
        error: Some(crate::ir::ApiError {
            code: "bad_request".into(),
            message: message.into(),
        }),
        ir: None,
        identity: None,
        display_name: None,
        status: None,
        display_name_changed: None,
        status_changed: None,
    }
}

/// 单行文本字段的收敛：去掉换行（会把渲染出的 YAML 打断）后 trim。
fn clean(value: &str) -> String {
    value.replace(['\r', '\n'], " ").trim().to_string()
}

/// 应用一批补丁字段；返回错误消息（None 表示通过）
fn apply(ir: &mut NodeIR, patch: &NodeEditPatch) -> Result<(), String> {
    if let Some(protocol) = &patch.protocol {
        let protocol = clean(protocol).to_lowercase();
        if !crate::ir::is_known_protocol(&protocol) {
            return Err(format!("不支持的协议：{protocol}"));
        }
        if ir.protocol != protocol {
            // 仅保留通用设置，避免把旧协议的凭据和专用参数带入新协议。
            let keep_tls_transport = protocol != "tsubasa";
            *ir = NodeIR {
                protocol,
                name: ir.name.clone(),
                server: ir.server.clone(),
                port: ir.port,
                tls: if keep_tls_transport { ir.tls.clone() } else { Default::default() },
                transport: if keep_tls_transport { ir.transport.clone() } else { Default::default() },
                udp: ir.udp,
                tfo: ir.tfo,
                ..Default::default()
            };
        }
    }

    if let Some(server) = &patch.server {
        let server = clean(server);
        if server.is_empty() {
            return Err("服务器地址不能为空".into());
        }
        if server.len() > 253 {
            return Err("服务器地址过长（最多 253 字符）".into());
        }
        ir.server = server;
    }

    if let Some(port) = patch.port {
        if !(1..=65535).contains(&port) {
            return Err("端口必须在 1–65535 之间".into());
        }
        ir.port = port as u16;
    }

    if let Some(uuid) = &patch.uuid {
        ir.uuid = clean(uuid);
    }
    if let Some(password) = &patch.password {
        ir.password = clean(password);
    }
    if let Some(username) = &patch.username {
        ir.username = clean(username);
    }
    if let Some(cipher) = &patch.cipher {
        ir.cipher = clean(cipher);
    }
    for (value, field) in [
        (&patch.private_key, &mut ir.private_key),
        (&patch.public_key, &mut ir.public_key),
        (&patch.preshared_key, &mut ir.preshared_key),
        (&patch.local_address_v4, &mut ir.local_address_v4),
        (&patch.local_address_v6, &mut ir.local_address_v6),
    ] {
        if let Some(value) = value {
            *field = clean(value);
        }
    }
    if let Some(flow) = &patch.flow {
        ir.flow = clean(flow);
    }
    if let Some(encryption) = &patch.encryption {
        ir.encryption = clean(encryption);
    }
    if let Some(obfs) = &patch.obfs {
        ir.obfs = clean(obfs);
    }
    if let Some(obfs_password) = &patch.obfs_password {
        ir.obfs_password = clean(obfs_password);
    }
    if let Some(ports) = &patch.ports {
        ir.ports = clean(ports);
    }
    if ir.protocol == "tsubasa" && (patch.look.is_some() || patch.look_name.is_some()) {
        let mut ts = ir.tsubasa.clone().unwrap_or_default();
        if let Some(look) = &patch.look {
            let v = clean(look).to_lowercase();
            if !v.is_empty() && v != "quic" {
                return Err("tsubasa 的 look 仅支持 quic 或留空".into());
            }
            ts.look = v;
            if !ts.look.is_empty() {
                ts.obfs = None;
            }
        }
        if let Some(look_name) = &patch.look_name {
            ts.look_name = clean(look_name);
        }
        ir.tsubasa = if ts.is_empty() { None } else { Some(ts) };
    }
    if let Some(plugin) = &patch.plugin {
        ir.plugin = clean(plugin);
    }

    if let Some(enabled) = patch.tls {
        ir.tls.enabled = enabled;
    }
    if let Some(sni) = &patch.sni {
        ir.tls.sni = clean(sni);
    }
    if let Some(alpn) = &patch.alpn {
        ir.tls.alpn = alpn.iter().map(|v| clean(v)).filter(|v| !v.is_empty()).collect();
    }
    if let Some(fingerprint) = &patch.fingerprint {
        ir.tls.fingerprint = clean(fingerprint);
    }
    if let Some(skip) = patch.skip_cert_verify {
        ir.tls.skip_cert_verify = skip;
    }
    if let Some(pk) = &patch.reality_public_key {
        ir.tls.reality_public_key = clean(pk);
    }
    if let Some(sid) = &patch.reality_short_id {
        ir.tls.reality_short_id = clean(sid);
    }

    if let Some(network) = &patch.network {
        ir.transport.network = clean(network).to_lowercase();
    }
    if let Some(ws_path) = &patch.ws_path {
        ir.transport.ws_path = clean(ws_path);
    }
    if let Some(ws_host) = &patch.ws_host {
        ir.transport.ws_host = clean(ws_host);
    }
    if let Some(service) = &patch.grpc_service_name {
        ir.transport.grpc_service_name = clean(service);
    }

    if let Some(label) = ir.missing_required_field() {
        return Err(format!("{} 的{label}不能为空", ir.protocol));
    }
    Ok(())
}

/// 合并补丁 → 校验 → 重算身份。纯计算，无 I/O。
pub fn edit_node(req: NodeEditRequest) -> NodeEditResponse {
    let mut ir: NodeIR = match serde_json::from_value(req.ir) {
        Ok(ir) => ir,
        Err(e) => return fail(format!("现有节点字段无效: {e}")),
    };
    if let Err(message) = apply(&mut ir, &req.patch) {
        return fail(message);
    }

    // 名称收敛：节点名会进 YAML 的行内值，换行与过长都要截断
    ir.name = clean(&ir.name);
    if ir.name.len() > 120 {
        ir.name = ir.name.chars().take(120).collect();
    }
    if ir.name.is_empty() {
        ir.name = format!("{}:{}", ir.server, ir.port);
    }

    let parsed: ParsedNode = enrich(req.source_id, ir);

    let display_name = match &req.display_name {
        // 留空 = 恢复使用上游原名
        Some(name) if !name.trim().is_empty() => {
            let cleaned: String = clean(name).chars().take(80).collect();
            if cleaned.is_empty() { None } else { Some(cleaned) }
        }
        _ => None,
    };

    let status = req.status.clone();
    let status_changed = status.is_some();
    let identity = Identity {
        node_key: parsed.node_key.clone(),
        credential_id: parsed.credential_id.clone(),
        transport_identity: parsed.transport_identity.clone(),
        content_hash: parsed.content_hash.clone(),
        protocol: parsed.protocol.clone(),
        server: parsed.server.clone(),
        port: parsed.port,
        origin_name: parsed.origin_name.clone(),
    };

    NodeEditResponse {
        ok: true,
        error: None,
        ir: Some(parsed.ir),
        identity: Some(identity),
        display_name,
        status,
        display_name_changed: Some(req.display_name.is_some()),
        status_changed: Some(status_changed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base_ir() -> Value {
        json!({
            "name": "A",
            "protocol": "vless",
            "server": "example.com",
            "port": 443,
            "uuid": "11111111-1111-4111-8111-111111111111",
            "tls": {"enabled": true, "sni": "example.com"}
        })
    }

    fn request(patch: NodeEditPatch) -> NodeEditRequest {
        NodeEditRequest {
            source_id: 1,
            ir: base_ir(),
            patch,
            display_name: None,
            status: None,
        }
    }

    #[test]
    fn no_patch_keeps_identity_stable() {
        let out = edit_node(request(NodeEditPatch::default()));
        assert!(out.ok);
        let identity = out.identity.unwrap();
        // 同样的 IR 重算两次必须一致
        let again = edit_node(request(NodeEditPatch::default())).identity.unwrap();
        assert_eq!(identity.node_key, again.node_key);
        assert_eq!(identity.protocol, "vless");
        assert_eq!(identity.port, 443);
    }

    #[test]
    fn port_change_changes_node_key() {
        let before = edit_node(request(NodeEditPatch::default())).identity.unwrap();
        let after = edit_node(request(NodeEditPatch {
            port: Some(8443),
            ..Default::default()
        }))
        .identity
        .unwrap();
        assert_ne!(before.node_key, after.node_key);
        assert_eq!(after.port, 8443);
    }

    #[test]
    fn display_name_only_does_not_change_identity() {
        let before = edit_node(request(NodeEditPatch::default())).identity.unwrap();
        let mut req = request(NodeEditPatch {
            sni: Some("example.com".into()),
            ..Default::default()
        });
        req.display_name = Some("改名".into());
        let out = edit_node(req);
        assert_eq!(out.identity.unwrap().node_key, before.node_key);
        assert_eq!(out.display_name.as_deref(), Some("改名"));
    }

    #[test]
    fn blank_display_name_clears_override() {
        let mut req = request(NodeEditPatch::default());
        req.display_name = Some("   ".into());
        let out = edit_node(req);
        assert!(out.ok);
        assert_eq!(out.display_name, None);
        assert_eq!(out.display_name_changed, Some(true));
    }

    #[test]
    fn rejects_bad_ports() {
        for port in [0u32, 70000] {
            let out = edit_node(request(NodeEditPatch {
                port: Some(port),
                ..Default::default()
            }));
            assert!(!out.ok);
            assert_eq!(out.error.unwrap().message, "端口必须在 1–65535 之间");
        }
    }

    #[test]
    fn rejects_empty_server_and_long_server() {
        let empty = edit_node(request(NodeEditPatch {
            server: Some("   ".into()),
            ..Default::default()
        }));
        assert!(!empty.ok);

        let long = edit_node(request(NodeEditPatch {
            server: Some("a".repeat(300)),
            ..Default::default()
        }));
        assert!(!long.ok);
    }

    #[test]
    fn rejects_unknown_protocol() {
        let out = edit_node(request(NodeEditPatch {
            protocol: Some("not-a-protocol".into()),
            ..Default::default()
        }));
        assert!(!out.ok);
        assert!(out.error.unwrap().message.contains("不支持的协议"));
    }

    #[test]
    fn reject_clearing_required_credential() {
        let out = edit_node(request(NodeEditPatch {
            uuid: Some(String::new()),
            ..Default::default()
        }));
        assert!(!out.ok);
    }

    #[test]
    fn switching_protocol_clears_old_credential() {
        let out = edit_node(request(NodeEditPatch {
            protocol: Some("trojan".into()),
            password: Some("pw".into()),
            ..Default::default()
        }));
        assert!(out.ok);
        let ir = out.ir.unwrap();
        assert_eq!(ir.protocol, "trojan");
        assert_eq!(ir.password, "pw");
        assert!(ir.uuid.is_empty(), "旧协议的 uuid 必须被清掉");
    }

    #[test]
    fn newlines_are_stripped_from_text_fields() {
        let out = edit_node(request(NodeEditPatch {
            server: Some("  exa\nmple.com  ".into()),
            ws_path: Some("/a\nb".into()),
            ..Default::default()
        }));
        assert!(out.ok);
        let ir = out.ir.unwrap();
        assert_eq!(ir.server, "exa mple.com");
        assert_eq!(ir.transport.ws_path, "/a b");
    }

    #[test]
    fn alpn_is_split_and_trimmed() {
        let out = edit_node(request(NodeEditPatch {
            alpn: Some(vec![" h2 ".into(), "".into(), "http/1.1".into()]),
            ..Default::default()
        }));
        assert!(out.ok);
        assert_eq!(out.ir.unwrap().tls.alpn, vec!["h2", "http/1.1"]);
    }

    #[test]
    fn tls_and_transport_edits_apply() {
        let out = edit_node(request(NodeEditPatch {
            tls: Some(false),
            sni: Some("".into()),
            network: Some("WS".into()),
            ws_path: Some("/ws".into()),
            ws_host: Some("cdn.example.com".into()),
            ..Default::default()
        }));
        assert!(out.ok);
        let ir = out.ir.unwrap();
        assert!(!ir.tls.enabled);
        assert!(ir.tls.sni.is_empty());
        assert_eq!(ir.transport.network, "ws");
        assert_eq!(ir.transport.ws_path, "/ws");
        assert_eq!(ir.transport.ws_host, "cdn.example.com");
    }
}
