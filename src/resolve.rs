//! Profile 解析：合并、消歧、能力过滤、节点分组求解、空组兜底。

use crate::capability::{Target, check_support};
use crate::ir::NodeIR;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct ProfileSpec {
    pub name: String,
    pub target: String,
}

impl Default for ProfileSpec {
    fn default() -> Self {
        ProfileSpec {
            name: String::new(),
            target: "mihomo".into(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct NodeSource {
    pub node_key: String,
    pub ir: NodeIR,
    #[serde(default)]
    pub source_name: String,
    #[serde(default)]
    pub source_id: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Selection {
    pub node_key: String,
    pub position: i32,
    pub name_override: Option<String>,
}

/// 节点分组规格（有序、显式成员列表）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct GroupSpec {
    pub id: i64,
    pub name: String,
    pub position: i32,
    #[serde(default)]
    pub members: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PlanRequest {
    pub profile: ProfileSpec,
    pub nodes: Vec<NodeSource>,
    pub selections: Vec<Selection>,
    pub groups: Vec<GroupSpec>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ResolvedGroup {
    pub name: String,
    pub proxies: Vec<String>,
    pub fallback_used: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct FilteredNode {
    pub node_key: String,
    pub name: String,
    pub protocol: String,
    pub reason: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ResolvedNode {
    pub node_key: String,
    pub name: String,
    pub source_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub source_id_str: String,
    pub ir: NodeIR,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PlanResponse {
    pub ok: bool,
    pub nodes: Vec<ResolvedNode>,
    pub groups: Vec<ResolvedGroup>,
    pub filtered: Vec<FilteredNode>,
    pub warnings: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct RenderRequest {
    pub plan: PlanRequest,
    pub variant: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct RenderResponse {
    pub ok: bool,
    pub content_type: String,
    pub content: String,
    pub stats: RenderStats,
    #[serde(default)]
    pub filtered: Vec<FilteredNode>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct RenderStats {
    pub nodes: u32,
    pub groups: u32,
}

fn reserved_names() -> BTreeSet<String> {
    ["DIRECT", "direct", "REJECT", "REJECT-DROP", "PASS", "GLOBAL"]
        .into_iter()
        .map(String::from)
        .collect()
}

fn output_name(raw: &str, target: Target, group: bool) -> String {
    let mut name = raw.trim().replace(['\r', '\n'], " ");
    if matches!(target, Target::Surge | Target::Loon | Target::QuanX) {
        name = name.replace(',', "，").replace('=', "＝");
    } else if group && target == Target::Mihomo {
        // MATCH 以逗号分隔字段，YAML 转义不能改变规则内部的语法。
        name = name.replace(',', "，");
    }
    name
}

/// 确定性消歧：重名时追加 ` [来源]`，仍冲突再追加 ` #2` 递增。
fn resolve_unique_names<'a>(
    items: impl Iterator<Item = (&'a str, &'a str)>,
) -> Vec<String> {
    let mut used = reserved_names();
    used.insert("选择".into());
    let mut result = Vec::new();
    for (base, source_name) in items {
        let mut candidate = base.to_string();
        let mut suffix = 0u32;
        loop {
            if !used.contains(&candidate) {
                break;
            }
            suffix += 1;
            candidate = if suffix == 1 {
                format!("{base} [{source_name}]")
            } else {
                format!("{base} [{source_name}] #{suffix}")
            };
        }
        used.insert(candidate.clone());
        result.push(candidate);
    }
    result
}

/// 目标解析：未知目标默认回退 Mihomo。
pub fn resolve_target(profile: &ProfileSpec) -> Target {
    Target::parse(&profile.target).unwrap_or(Target::Mihomo)
}

/// 执行 Profile 解析（不渲染）。
pub fn plan(req: &PlanRequest) -> PlanResponse {
    let target = resolve_target(&req.profile);
    let mut warnings: Vec<String> = Vec::new();
    let node_map: BTreeMap<&str, &NodeSource> =
        req.nodes.iter().map(|n| (n.node_key.as_str(), n)).collect();

    // 按 selections 顺序去重选出节点，并做能力过滤
    let mut selections: Vec<&Selection> = req.selections.iter().collect();
    selections.sort_by_key(|s| s.position);

    let mut filtered: Vec<FilteredNode> = Vec::new();
    let mut chosen: Vec<(&NodeSource, Option<String>)> = Vec::new();
    let mut seen_keys: BTreeSet<&str> = BTreeSet::new();
    for sel in selections {
        if !seen_keys.insert(sel.node_key.as_str()) {
            continue;
        }
        let Some(node) = node_map.get(sel.node_key.as_str()) else {
            warnings.push(format!("选中节点不存在: {}", sel.node_key));
            continue;
        };
        if let Some(reason) = check_support(target, &node.ir) {
            filtered.push(FilteredNode {
                node_key: node.node_key.clone(),
                name: node.ir.name.clone(),
                protocol: node.ir.protocol.clone(),
                reason: reason.to_string(),
            });
            continue;
        }
        chosen.push((node, sel.name_override.clone()));
    }

    // 命名：name_override > 节点名；然后确定性消歧
    let mut base_names: Vec<(String, String)> = Vec::new();
    for (node, override_name) in chosen.iter() {
        let base = if let Some(o) = override_name
            && !o.trim().is_empty()
        {
            o.trim().to_string()
        } else {
            node.ir.name.clone()
        };
        base_names.push((output_name(&base, target, false), output_name(&node.source_name, target, false)));
    }
    let unique = resolve_unique_names(base_names.iter().map(|(b, s)| (b.as_str(), s.as_str())));

    let mut nodes: Vec<ResolvedNode> = Vec::new();
    let mut name_by_key: BTreeMap<String, String> = BTreeMap::new();
    for (i, (node, _)) in chosen.iter().enumerate() {
        let name = unique[i].clone();
        name_by_key.insert(node.node_key.clone(), name.clone());
        let mut ir = node.ir.clone();
        ir.name = name.clone();
        nodes.push(ResolvedNode {
            node_key: node.node_key.clone(),
            name,
            source_name: node.source_name.clone(),
            source_id_str: node.source_id.to_string(),
            ir,
        });
    }

    let groups = resolve_groups(&req.groups, &nodes, &name_by_key, target, &mut warnings);

    PlanResponse {
        ok: true,
        nodes,
        groups,
        filtered,
        warnings,
    }
}

fn resolve_groups(
    group_specs: &[GroupSpec],
    nodes: &[ResolvedNode],
    name_by_key: &BTreeMap<String, String>,
    target: Target,
    warnings: &mut Vec<String>,
) -> Vec<ResolvedGroup> {
    if group_specs.is_empty() {
        if nodes.is_empty() {
            return vec![ResolvedGroup {
                name: "选择".into(),
                proxies: vec!["DIRECT".into()],
                fallback_used: true,
            }];
        }
        let mut proxies: Vec<String> = nodes.iter().map(|n| n.name.clone()).collect();
        proxies.push("DIRECT".into());
        return vec![ResolvedGroup {
            name: "选择".into(),
            proxies,
            fallback_used: false,
        }];
    }

    let mut sorted: Vec<&GroupSpec> = group_specs.iter().collect();
    sorted.sort_by_key(|g| (g.position, g.id));

    // 节点、分组、内置策略和顶层选择组共用名称空间。
    let mut used = reserved_names();
    used.extend(name_by_key.values().cloned());
    let mut resolved: Vec<ResolvedGroup> = Vec::with_capacity(sorted.len());
    for g in &sorted {
        let base = if g.name.trim().is_empty() {
            format!("分组 {}", g.id)
        } else {
            output_name(&g.name, target, true)
        };
        let mut name = base.clone();
        let mut n = 1;
        while used.contains(&name) {
            n += 1;
            name = format!("{base} {n}");
        }
        used.insert(name.clone());
        if name != g.name {
            warnings.push(format!("分组「{}」已输出为「{name}」", g.name));
        }

        let mut proxies: Vec<String> = Vec::new();
        let mut seen: BTreeSet<String> = BTreeSet::new();
        for key in &g.members {
            if let Some(node_name) = name_by_key.get(key)
                && seen.insert(node_name.clone())
            {
                proxies.push(node_name.clone());
            }
        }
        let mut fallback_used = false;
        if proxies.is_empty() {
            proxies.push("DIRECT".into());
            fallback_used = true;
            warnings.push(format!("分组 {name} 无可用节点，已回退 DIRECT"));
        }
        resolved.push(ResolvedGroup {
            name,
            proxies,
            fallback_used,
        });
    }

    // 单分组：直接附带 DIRECT，无需再套一层顶层选择组
    if resolved.len() == 1 {
        let only = &mut resolved[0];
        if !only.proxies.iter().any(|p| p == "DIRECT") {
            only.proxies.push("DIRECT".into());
        }
        return resolved;
    }

    // 多分组：生成顶层「选择」组按顺序引用全部节点分组，便于客户端自由切换
    let mut top_name = if used.contains("选择") {
        "节点选择".to_string()
    } else {
        "选择".to_string()
    };
    let mut suffix = 1;
    while used.contains(&top_name) {
        suffix += 1;
        top_name = format!("节点选择 {suffix}");
    }
    let mut top_proxies: Vec<String> = resolved.iter().map(|g| g.name.clone()).collect();
    top_proxies.push("DIRECT".into());

    let mut out = Vec::with_capacity(resolved.len() + 1);
    out.push(ResolvedGroup {
        name: top_name,
        proxies: top_proxies,
        fallback_used: false,
    });
    out.extend(resolved);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(key: &str, name: &str, protocol: &str) -> NodeSource {
        NodeSource {
            node_key: key.into(),
            ir: NodeIR {
                name: name.into(),
                protocol: protocol.into(),
                server: "example.com".into(),
                port: 443,
                password: "pw".into(),
                uuid: "u".into(),
                ..Default::default()
            },
            source_name: "源A".into(),
            source_id: 1,
        }
    }

    fn sel(key: &str, pos: i32) -> Selection {
        Selection {
            node_key: key.into(),
            position: pos,
            name_override: None,
        }
    }

    #[test]
    fn duplicate_names_are_disambiguated_deterministically() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "节点", "vless"), node("k2", "节点", "vless")],
            selections: vec![sel("k1", 0), sel("k2", 1)],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.nodes[0].name, "节点");
        assert_eq!(p.nodes[1].name, "节点 [源A]");
    }

    #[test]
    fn nodes_groups_and_builtins_have_unique_names() {
        let mut req = PlanRequest::default();
        for (i, key) in ["Room", "DIRECT", "direct", "选择", "节点选择"].iter().enumerate() {
            req.nodes.push(node(key, key, "trojan"));
            req.selections.push(sel(key, i as i32));
            req.groups.push(GroupSpec {
                id: i as i64,
                name: key.to_string(),
                members: vec![key.to_string()],
                ..Default::default()
            });
        }
        let result = plan(&req);
        let mut used = reserved_names();
        for n in &result.nodes {
            assert!(used.insert(n.name.clone()));
        }
        for g in &result.groups {
            assert!(used.insert(g.name.clone()));
            assert!(!g.proxies.contains(&g.name));
        }
    }

    #[test]
    fn unsupported_nodes_are_filtered_with_reason() {
        let profile = ProfileSpec {
            target: "surge".into(),
            ..Default::default()
        };
        let req = PlanRequest {
            profile,
            nodes: vec![node("k1", "A", "anytls"), node("k2", "B", "vless")],
            selections: vec![sel("k1", 0), sel("k2", 1)],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.nodes.len(), 1);
        assert_eq!(p.nodes[0].name, "B");
        assert_eq!(p.filtered.len(), 1);
        assert_eq!(p.filtered[0].reason, "unsupported_protocol");
    }

    #[test]
    fn name_override_wins_over_original_name() {
        let mut s = sel("k1", 0);
        s.name_override = Some("自定义".into());
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![s],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.nodes[0].name, "自定义");
    }

    #[test]
    fn empty_group_falls_back_to_direct() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![sel("k1", 0)],
            groups: vec![GroupSpec {
                id: 1,
                name: "空组".into(),
                position: 0,
                members: vec![],
            }],
        };
        let p = plan(&req);
        assert_eq!(p.groups[0].proxies, vec!["DIRECT".to_string()]);
        assert!(p.groups[0].fallback_used);
        assert!(p.warnings.iter().any(|w| w.contains("DIRECT")));
    }

    #[test]
    fn single_node_group_emits_directly_with_direct() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "HK-1", "vless")],
            selections: vec![sel("k1", 0)],
            groups: vec![GroupSpec {
                id: 1,
                name: "香港节点".into(),
                position: 0,
                members: vec!["k1".into()],
            }],
        };
        let p = plan(&req);
        assert_eq!(p.groups.len(), 1);
        assert_eq!(p.groups[0].name, "香港节点");
        assert_eq!(p.groups[0].proxies, vec!["HK-1".to_string(), "DIRECT".to_string()]);
    }

    #[test]
    fn multiple_node_groups_ordered_under_top_selector() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "HK-1", "vless"), node("k2", "JP-1", "vless")],
            selections: vec![sel("k2", 0), sel("k1", 1)],
            groups: vec![
                GroupSpec {
                    id: 1,
                    name: "香港".into(),
                    position: 1,
                    members: vec!["k1".into()],
                },
                GroupSpec {
                    id: 2,
                    name: "日本".into(),
                    position: 0,
                    members: vec!["k2".into()],
                },
            ],
        };
        let p = plan(&req);
        assert_eq!(p.groups.len(), 3);
        assert_eq!(p.groups[0].name, "选择");
        assert_eq!(p.groups[0].proxies, vec!["日本".to_string(), "香港".to_string(), "DIRECT".to_string()]);
        assert_eq!(p.groups[1].name, "日本");
        assert_eq!(p.groups[1].proxies, vec!["JP-1".to_string()]);
        assert_eq!(p.groups[2].name, "香港");
        assert_eq!(p.groups[2].proxies, vec!["HK-1".to_string()]);
    }

    #[test]
    fn empty_selection_produces_fallback_group() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![],
            selections: vec![],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.groups.len(), 1);
        assert_eq!(p.groups[0].proxies, vec!["DIRECT".to_string()]);
    }
}
