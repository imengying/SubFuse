//! 渲染分发：按目标客户端输出对应格式。

pub mod line;
pub mod mihomo;
pub mod singbox;
pub mod uri;

use crate::capability::Target;
use crate::resolve::{PlanResponse, RenderRequest, RenderResponse, RenderStats, plan};

pub fn render_plan(plan: &PlanResponse, target: Target, mode: &str, profile_name: &str) -> (String, String) {
    let content_type = target.content_type().to_string();
    let content = match target {
        Target::Mihomo => mihomo::render_mihomo(plan, mode, profile_name),
        Target::SingBox111 | Target::SingBox112 => singbox::render_singbox_text(plan, target, mode),
        Target::Uri => {
            if mode == "nodes" {
                uri::render_uri_list(plan)
            } else {
                uri::render_base64(plan)
            }
        }
        Target::Surge => line::render_surge(plan, mode),
        Target::Loon => line::render_loon(plan, mode),
    };
    (content_type, content)
}

pub fn render(req: RenderRequest) -> RenderResponse {
    let profile = &req.plan.profile;
    let target = crate::resolve::resolve_target(profile);
    let resolved = plan(&req.plan);
    let mode = if profile.mode.is_empty() { "full" } else { &profile.mode };
    let (content_type, content) = render_plan(&resolved, target, mode, &profile.name);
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

    fn request(target: &str, mode: &str, protocol: &str) -> RenderRequest {
        RenderRequest {
            plan: PlanRequest {
                profile: ProfileSpec {
                    name: "测试订阅".into(),
                    mode: mode.into(),
                    target: target.into(),
                    sb_ver: None,
                    name_template: None,
                    userinfo_strategy: "passthrough".into(),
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
        for target in ["mihomo", "singbox", "uri", "surge", "loon"] {
            let r = render(request(target, "full", "trojan"));
            assert!(r.ok);
            assert!(!r.content.is_empty(), "target {target} produced empty content");
            assert_eq!(r.stats.nodes, 1);
        }
    }

    #[test]
    fn content_types_match_target() {
        assert_eq!(render(request("mihomo", "full", "trojan")).content_type, "text/yaml; charset=utf-8");
        assert_eq!(
            render(request("singbox", "full", "trojan")).content_type,
            "application/json; charset=utf-8"
        );
        assert_eq!(render(request("uri", "nodes", "trojan")).content_type, "text/plain; charset=utf-8");
    }

    #[test]
    fn singbox_1_11_vs_1_12_reported_filtered() {
        let mut req = request("singbox", "full", "anytls");
        req.plan.profile.sb_ver = Some("1.11".into());
        let r_111 = render(req.clone());
        assert_eq!(r_111.filtered.len(), 1);
        assert_eq!(r_111.filtered[0].reason, "unsupported_protocol");
        req.plan.profile.sb_ver = Some("1.12".into());
        let r_112 = render(req);
        assert!(r_112.filtered.is_empty());
    }
}
