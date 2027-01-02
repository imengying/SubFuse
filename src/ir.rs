use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

fn is_false(v: &bool) -> bool {
    !*v
}

/// 传输层（与 TLS 分离，便于计算 transport_identity）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Transport {
    /// tcp（默认）| ws | grpc | h2 | http | xhttp
    #[serde(skip_serializing_if = "String::is_empty")]
    pub network: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ws_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ws_host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ws_early_data: Option<u32>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub grpc_service_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub grpc_mode: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub h2_path: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub h2_host: Vec<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub http_method: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub http_path: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub http_headers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub xhttp_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub xhttp_host: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub xhttp_mode: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub xhttp_extra: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub xhttp_no_grpc_header: Option<bool>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub xhttp_x_padding_bytes: String,
}

impl Transport {
    pub fn network(&self) -> &str {
        if self.network.is_empty() {
            "tcp"
        } else {
            &self.network
        }
    }
    pub fn is_empty_fields(&self) -> bool {
        self.network.is_empty() && self.ws_path.is_empty() && self.ws_host.is_empty()
    }
}

/// TLS / REALITY / ECH。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Tls {
    #[serde(skip_serializing_if = "is_false")]
    pub enabled: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sni: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub alpn: Vec<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fingerprint: String,
    #[serde(skip_serializing_if = "is_false")]
    pub skip_cert_verify: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reality_public_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reality_short_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reality_spider_x: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ech: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub certificate_pin_sha256: String,
}

impl Tls {
    pub fn is_reality(&self) -> bool {
        !self.reality_public_key.is_empty() || !self.reality_short_id.is_empty()
    }
    pub fn has_ech(&self) -> bool {
        !self.ech.is_empty()
    }
}

/// Tsubasa v2 协议参数（对齐 MetaCubeX/mihomo `TsubasaOption`）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct TsubasaOpts {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub servers: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub also: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub keepalive: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub hop: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub obfs: Option<bool>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub obfs_prefix: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub autotune: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub look: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub look_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub hello: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renew_flows: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rests: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fec: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fec_gen: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fec_min: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fec_max: Option<u32>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fec_flush: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fec_adapt: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fec_target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harq: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cc: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pmtu: Option<bool>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub window: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub policy: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conn_window: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub stream_window: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub stream_send_buffer: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub max_rate: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail_repair: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reorder: Option<bool>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reorder_hold: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reorder_depth: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calibrate: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub calibrate_sizes: Vec<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calibrate_min: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calibrate_max: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calibrate_repeat: Option<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub calibrate_timeout: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub calibrate_interval: String,
}

impl TsubasaOpts {
    pub fn is_empty(&self) -> bool {
        self == &TsubasaOpts::default()
    }
}

/// 规范化节点中间表示（所有解析器与渲染器共享）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct NodeIR {
    pub name: String,
    /// vless | vmess | trojan | ss | hysteria2 | tuic | anytls | tsubasa | wireguard | socks5 | http
    pub protocol: String,
    pub server: String,
    pub port: u16,

    // 凭据
    #[serde(skip_serializing_if = "String::is_empty")]
    pub uuid: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub password: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cipher: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alter_id: Option<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub username: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub flow: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub encryption: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub packet_encoding: String,

    // ss 插件
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plugin: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub plugin_opts: BTreeMap<String, String>,

    // hysteria2
    #[serde(skip_serializing_if = "String::is_empty")]
    pub obfs: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub obfs_password: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub up: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub down: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ports: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hop_interval: Option<u32>,

    // tuic
    #[serde(skip_serializing_if = "String::is_empty")]
    pub congestion_controller: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub udp_relay_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reduce_rtt: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disable_sni: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heartbeat_interval: Option<u32>,

    // anytls
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_session_check_interval: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_session_timeout: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_idle_session: Option<u32>,

    // wireguard
    #[serde(skip_serializing_if = "String::is_empty")]
    pub private_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub public_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub preshared_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub local_address_v4: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub local_address_v6: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtu: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keepalive: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reserved: Vec<u8>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dns: Vec<String>,

    // tsubasa
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsubasa: Option<TsubasaOpts>,

    // 通用
    #[serde(skip_serializing_if = "Option::is_none")]
    pub udp: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tfo: Option<bool>,
    pub transport: Transport,
    pub tls: Tls,
}

impl NodeIR {
    /// 导入和编辑对同一协议使用相同的必填字段。
    pub fn missing_required_field(&self) -> Option<&'static str> {
        match self.protocol.as_str() {
            "vless" | "vmess" | "tuic" if self.uuid.is_empty() => Some("UUID"),
            "ss" if self.cipher.is_empty() => Some("加密方式"),
            "ss" | "trojan" | "hysteria2" | "anytls" | "tuic" | "tsubasa" if self.password.is_empty() => Some("密码"),
            "wireguard" if self.private_key.is_empty() => Some("私钥"),
            "wireguard" if self.public_key.is_empty() => Some("公钥"),
            "wireguard" if self.local_address_v4.is_empty() && self.local_address_v6.is_empty() => Some("本地地址"),
            _ => None,
        }
    }
}

pub const KNOWN_PROTOCOLS: &[&str] = &[
    "vless",
    "vmess",
    "trojan",
    "ss",
    "hysteria2",
    "tuic",
    "anytls",
    "tsubasa",
    "wireguard",
    "socks5",
    "http",
];

pub fn is_known_protocol(p: &str) -> bool {
    KNOWN_PROTOCOLS.contains(&p)
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Warning {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

impl Warning {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Warning {
            code: code.to_string(),
            message: message.into(),
            line: None,
        }
    }
    pub fn at(code: &str, message: impl Into<String>, line: u32) -> Self {
        Warning {
            code: code.to_string(),
            message: message.into(),
            line: Some(line),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct ParsedNode {
    pub node_key: String,
    pub content_hash: String,
    pub credential_id: String,
    pub transport_identity: String,
    pub origin_name: String,
    pub protocol: String,
    pub server: String,
    pub port: u16,
    pub ir: NodeIR,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct ParseStats {
    pub total: u32,
    pub parsed: u32,
    pub failed: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct SourceResult {
    pub source_id: i64,
    pub nodes: Vec<ParsedNode>,
    pub warnings: Vec<Warning>,
    pub stats: ParseStats,
    pub format: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ParseSourcesRequest {
    pub sources: Vec<ParseSourceInput>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ParseSourceInput {
    pub source_id: i64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub format_hint: Option<String>,
    #[serde(default)]
    pub content: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ParseSourcesResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ApiError>,
    pub results: Vec<SourceResult>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}
