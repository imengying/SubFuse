//! 渲染分发：按目标客户端输出配置。

pub mod line;
pub mod mihomo;
pub mod singbox;
pub mod uri;

use crate::capability::Target;
use crate::resolve::{PlanResponse, RenderRequest, RenderResponse, RenderStats, plan};

pub fn render_plan(plan: &PlanResponse, target: Target, profile_name: &str) -> (String, String) {
    let content_type = target.content_type().to_string();
    let content = match target {
        Target::Mihomo => mihomo::render_mihomo(plan, profile_name),
        Target::SingBox => singbox::render_singbox_text(plan),
        Target::V2Ray => uri::render_base64(plan),
        Target::Surge => line::render_surge(plan),
        Target::Loon => line::render_loon(plan),
        Target::QuanX => line::render_quanx(plan),
    };
    (content_type, content)
}

pub fn render(req: RenderRequest) -> RenderResponse {
    let profile = &req.plan.profile;
    let target = crate::resolve::resolve_target(profile);
    let resolved = plan(&req.plan);
    let (content_type, content) = render_plan(&resolved, target, &profile.name);
    RenderResponse {
        ok: true,
        content_type,
        content,
        stats: RenderStats {
            nodes: resolved.nodes.len() as u32,
            groups: resolved.groups.len() as u32,
        },
        filtered: resolved.filtered,
        warnings: resolved.warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::NodeIR;
    use crate::resolve::{NodeSource, PlanRequest, ProfileSpec, Selection};

    fn request(target: &str, protocol: &str) -> RenderRequest {
        RenderRequest {
            plan: PlanRequest {
                profile: ProfileSpec {
                    name: "测试订阅".into(),
                    target: target.into(),
                },
                nodes: vec![NodeSource {
                    node_key: "k1".into(),
                    ir: NodeIR {
                        name: "节点1".into(),
                        protocol: protocol.into(),
                        server: "example.com".into(),
                        port: 443,
                        uuid: "uuid-1".into(),
                        password: "pw".into(),
                        tls: crate::ir::Tls { enabled: true, ..Default::default() },
                        ..Default::default()
                    },
                    source_name: "S".into(),
                    source_id: 1,
                }],
                selections: vec![Selection {
                    node_key: "k1".into(),
                    position: 0,
                    name_override: None,
                }],
                groups: vec![],
            },
            variant: None,
        }
    }

    #[test]
    fn dispatches_all_targets() {
        for target in ["mihomo", "singbox", "v2ray", "surge", "loon", "quanx"] {
            let r = render(request(target, "trojan"));
            assert!(r.ok);
            assert!(!r.content.is_empty(), "target {target} produced empty content");
            assert_eq!(r.stats.nodes, 1);
        }
    }

    #[test]
    fn content_types_match_target() {
        assert_eq!(render(request("mihomo", "trojan")).content_type, "text/yaml; charset=utf-8");
        assert_eq!(
            render(request("singbox", "trojan")).content_type,
            "application/json; charset=utf-8"
        );
        for target in ["v2ray", "surge", "loon", "quanx"] {
            assert_eq!(render(request(target, "trojan")).content_type, "text/plain; charset=utf-8");
        }
    }

    #[test]
    fn singbox_1_14_and_v2ray_support_anytls() {
        for target in ["singbox", "v2ray"] {
            let r = render(request(target, "anytls"));
            assert!(r.ok);
            assert!(r.filtered.is_empty());
            assert_eq!(r.stats.nodes, 1);
        }
        let sb = render(request("singbox", "anytls"));
        assert!(sb.content.contains("\"type\": \"anytls\""));
        let v2 = render(request("v2ray", "anytls"));
        let decoded = String::from_utf8(crate::util::b64_decode_lenient(&v2.content).unwrap()).unwrap();
        assert!(decoded.starts_with("anytls://pw@example.com:443"));
    }
}
