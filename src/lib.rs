//! JS ↔ WASM 边界：5 个导出（`edit_node` 用于编辑节点：合并补丁 + 校验 + 重算身份）。

pub mod age;
pub mod capability;
pub mod edit;
pub mod identity;
pub mod ir;
pub mod naming;
pub mod parse;
pub mod render;
pub mod resolve;
pub mod util;


use wasm_bindgen::prelude::*;

fn error_json(code: &str, message: &str) -> String {
    serde_json::json!({
        "ok": false,
        "error": { "code": code, "message": message }
    })
    .to_string()
}

/// 解析整批来源：格式嗅探 → 解析 → 清洗 → 身份指纹。
#[wasm_bindgen]
pub fn parse_sources(req: &str) -> String {
    let request: crate::ir::ParseSourcesRequest = match serde_json::from_str(req) {
        Ok(r) => r,
        Err(e) => return error_json("bad_request", &format!("请求 JSON 无效: {e}")),
    };
    let response = crate::parse::parse_sources_request(request);
    serde_json::to_string(&response).unwrap_or_else(|e| error_json("serialize_failed", &e.to_string()))
}

/// Profile 预览：合并、消歧、命名、能力过滤、策略组求解（不含渲染正文）。
#[wasm_bindgen]
pub fn plan_profile(req: &str) -> String {
    let request: crate::resolve::PlanRequest = match serde_json::from_str(req) {
        Ok(r) => r,
        Err(e) => return error_json("bad_request", &format!("请求 JSON 无效: {e}")),
    };
    let response = crate::resolve::plan(&request);
    serde_json::to_string(&response).unwrap_or_else(|e| error_json("serialize_failed", &e.to_string()))
}

/// Profile 渲染：解析后按目标客户端输出正文。
#[wasm_bindgen]
pub fn render_profile(req: &str) -> String {
    let request: crate::resolve::RenderRequest = match serde_json::from_str(req) {
        Ok(r) => r,
        Err(e) => return error_json("bad_request", &format!("请求 JSON 无效: {e}")),
    };
    let response = crate::render::render(request);
    serde_json::to_string(&response).unwrap_or_else(|e| error_json("serialize_failed", &e.to_string()))
}

/// 节点编辑：合并补丁 → 校验 → 重算身份（规则全在 `edit` 模块里）。
#[wasm_bindgen]
pub fn edit_node(req: &str) -> String {
    let request: crate::edit::NodeEditRequest = match serde_json::from_str(req) {
        Ok(r) => r,
        Err(e) => return error_json("bad_request", &format!("请求 JSON 无效: {e}")),
    };
    let response = crate::edit::edit_node(request);
    serde_json::to_string(&response).unwrap_or_else(|e| error_json("serialize_failed", &e.to_string()))
}

/// age v1 加密（x25519 多收件人 / passphrase，可选 ASCII armor）。
#[wasm_bindgen]
pub fn age_encrypt(req: &str) -> String {
    let request: crate::age::AgeRequest = match serde_json::from_str(req) {
        Ok(r) => r,
        Err(e) => return error_json("bad_request", &format!("请求 JSON 无效: {e}")),
    };
    let response = crate::age::handle(request);
    serde_json::to_string(&response).unwrap_or_else(|e| error_json("serialize_failed", &e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_sources_endpoint_returns_ok_json() {
        let req = serde_json::json!({
            "sources": [{
                "source_id": 1,
                "name": "源A",
                "kind": "remote",
                "content": "vless://uuid-1@example.com:443?security=tls#A\n"
            }]
        });
        let out = parse_sources(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["results"][0]["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(v["results"][0]["format"], "uri");
    }

    #[test]
    fn render_profile_endpoint_produces_mihomo_yaml() {
        let req = serde_json::json!({
            "plan": {
                "profile": {"name": "p", "mode": "full", "target": "mihomo", "userinfo_strategy": "passthrough"},
                "nodes": [{
                    "node_key": "k1",
                    "source_name": "S",
                    "source_id": 1,
                    "ir": {
                        "name": "N",
                        "protocol": "trojan",
                        "server": "example.com",
                        "port": 443,
                        "password": "pw",
                        "tls": {"enabled": true}
                    }
                }],
                "selections": [{"node_key": "k1", "position": 0}],
                "groups": []
            }
        });
        let out = render_profile(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        assert!(v["content"].as_str().unwrap().contains("proxies:"));
    }

    #[test]
    fn edit_node_endpoint_merges_patch_and_recomputes_identity() {
        let req = serde_json::json!({
            "source_id": 3,
            "ir": {
                "name": "A",
                "protocol": "trojan",
                "server": "example.com",
                "port": 443,
                "password": "pw",
                "tls": {"enabled": true}
            },
            "patch": {"port": 8443}
        });
        let out = edit_node(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["identity"]["port"], 8443);
        assert_eq!(v["ir"]["password"], "pw");
        let key = v["identity"]["node_key"].as_str().unwrap();
        assert!(key.starts_with("n_"));
        assert_eq!(key.len(), 34);
    }

    #[test]
    fn edit_node_endpoint_reports_validation_error() {
        let req = serde_json::json!({
            "source_id": 1,
            "ir": {"protocol": "trojan", "server": "a.com", "port": 443, "password": "pw"},
            "patch": {"port": 0}
        });
        let out = edit_node(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"]["code"], "bad_request");
    }

    #[test]
    fn bad_json_returns_structured_error() {
        let out = plan_profile("{not json");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"]["code"], "bad_request");
    }

    #[test]
    fn age_endpoint_encrypts_passphrase() {
        let req = serde_json::json!({
            "mode": "passphrase",
            "passphrase": "pw",
            "encoding": "utf8",
            "data": "hello"
        });
        let out = age_encrypt(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["encoding"], "base64");
    }
}
