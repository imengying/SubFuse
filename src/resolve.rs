//! Profile 解析：合并、消歧、命名、能力过滤、策略组求解、空组兜底。

use crate::capability::{Target, check_support, parse_target};
use crate::ir::NodeIR;
use crate::naming::render_template;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct ProfileSpec {
    pub name: String,
    /// full | nodes
    pub mode: String,
    pub target: String,
    pub sb_ver: Option<String>,
    pub name_template: Option<String>,
    pub userinfo_strategy: String,
}

impl Default for ProfileSpec {
    fn default() -> Self {
        ProfileSpec {
            name: String::new(),
            mode: "full".into(),
            target: "mihomo".into(),
            sb_ver: None,
            name_template: None,
            userinfo_strategy: "passthrough".into(),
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

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct GroupMemberRef {
    pub node_key: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct GroupFilters {
    pub sources: Vec<String>,
    pub regions: Vec<String>,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct GroupSpec {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub group_type: String,
    pub position: i32,
    pub test_url: Option<String>,
    pub interval: Option<u32>,
    pub strategy: Option<String>,
    pub lazy: bool,
    pub filters: GroupFilters,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub refs: Vec<i64>,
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
    #[serde(rename = "type")]
    pub group_type: String,
    pub proxies: Vec<String>,
    pub test_url: Option<String>,
    pub interval: Option<u32>,
    pub strategy: Option<String>,
    pub lazy: bool,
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


/// 确定性消歧：重名时追加 ` [来源]`，仍冲突再追加 ` #2` 递增。
pub fn resolve_unique_names<'a>(
    items: impl Iterator<Item = (&'a str, &'a str)>,
) -> Vec<String> {
    let mut used: BTreeMap<String, u32> = BTreeMap::new();
    let mut result = Vec::new();
    for (base, source_name) in items {
        let mut candidate = base.to_string();
        let mut suffix = 0u32;
        loop {
            if !used.contains_key(&candidate) {
                break;
            }
            suffix += 1;
            candidate = if suffix == 1 {
                format!("{base} [{source_name}]")
            } else {
                format!("{base} [{source_name}] #{suffix}")
            };
        }
        *used.entry(candidate.clone()).or_insert(0) += 1;
        result.push(candidate);
    }
    result
}

/// 目标解析：优先显式 target，其次 sb_ver。
pub fn resolve_target(profile: &ProfileSpec) -> Target {
    parse_target(&profile.target, profile.sb_ver.as_deref()).unwrap_or(Target::Mihomo)
}

/// 执行 Profile 解析（不渲染）。
pub fn plan(req: &PlanRequest) -> PlanResponse {
    let target = resolve_target(&req.profile);
    let mut warnings: Vec<String> = Vec::new();
    let node_map: BTreeMap<&str, &NodeSource> =
        req.nodes.iter().map(|n| (n.node_key.as_str(), n)).collect();

    // 按 selections 顺序选出节点，并做能力过滤
    let mut selections: Vec<&Selection> = req.selections.iter().collect();
    selections.sort_by_key(|s| s.position);

    let mut filtered: Vec<FilteredNode> = Vec::new();
    let mut chosen: Vec<(&NodeSource, Option<String>)> = Vec::new();
    for sel in selections {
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

    // 命名：name_override > 模板 > 原名；然后确定性消歧
    let mut base_names: Vec<(String, String)> = Vec::new();
    for (idx, (node, override_name)) in chosen.iter().enumerate() {
        let base = if let Some(o) = override_name
            && !o.trim().is_empty()
        {
            o.trim().to_string()
        } else if let Some(tpl) = req.profile.name_template.as_deref()
            && !tpl.trim().is_empty()
        {
            render_template(tpl, &node.ir, &node.source_name, idx + 1)
        } else {
            node.ir.name.clone()
        };
        base_names.push((base, node.source_name.clone()));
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

    // 策略组求解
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
    // 组名唯一化（组名冲突时追加序号）
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut group_names: BTreeMap<i64, String> = BTreeMap::new();
    for g in group_specs {
        let base = if g.name.trim().is_empty() {
            format!("Group{}", g.id)
        } else {
            g.name.trim().to_string()
        };
        let mut name = base.clone();
        let mut n = 1;
        while used.contains(&name) {
            n += 1;
            name = format!("{base} {n}");
        }
        used.insert(name.clone());
        group_names.insert(g.id, name);
    }

    let mut out: Vec<ResolvedGroup> = Vec::new();
    let mut resolved_by_id: BTreeMap<i64, ResolvedGroup> = BTreeMap::new();

    let mut sorted: Vec<&GroupSpec> = group_specs.iter().collect();
    sorted.sort_by_key(|g| g.position);

    // 先解析所有显式成员 + 过滤成员（不含 refs），再按顺序插入 refs
    for g in &sorted {
        let mut proxies: Vec<String> = Vec::new();
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let push = |name: String, proxies: &mut Vec<String>, seen: &mut BTreeSet<String>| {
            if seen.insert(name.clone()) {
                proxies.push(name);
            }
        };

        // 过滤规则：按来源/地区/关键词
        for node in nodes {
            if !g.filters.sources.is_empty()
                && !g.filters.sources.iter().any(|s| s == "*" || s == &node.source_name || s == &node.source_id_str)
            {
                continue;
            }
            if !g.filters.regions.is_empty() {
                let code = crate::naming::extract_region_code(&node.name);
                if code.is_empty() || !g.filters.regions.iter().any(|r| r.eq_ignore_ascii_case(&code)) {
                    continue;
                }
            }
            if !g.filters.include.is_empty()
                && !g.filters.include.iter().any(|kw| node.name.to_lowercase().contains(&kw.to_lowercase()))
            {
                continue;
            }
            if !g.filters.exclude.is_empty()
                && g.filters.exclude.iter().any(|kw| node.name.to_lowercase().contains(&kw.to_lowercase()))
            {
                continue;
            }
            if g.filters.sources.is_empty()
                && g.filters.regions.is_empty()
                && g.filters.include.is_empty()
                && g.filters.exclude.is_empty()
            {
                continue;
            }
            push(node.name.clone(), &mut proxies, &mut seen);
        }

        // 显式成员
        for key in &g.members {
            if let Some(name) = name_by_key.get(key) {
                push(name.clone(), &mut proxies, &mut seen);
            }
        }

        let group = ResolvedGroup {
            name: group_names.get(&g.id).cloned().unwrap_or_else(|| g.name.clone()),
            group_type: normalize_group_type(&g.group_type),
            proxies,
            test_url: g.test_url.clone(),
            interval: g.interval,
            strategy: g.strategy.clone(),
            lazy: g.lazy,
            fallback_used: false,
        };
        let _ = target;
        resolved_by_id.insert(g.id, group.clone());
        out.push(group);
    }

    // 组间引用：按顺序把被引用组的名字插到引用组里（去重 + 循环引用拦截）
    let mut out_by_id: BTreeMap<i64, usize> = BTreeMap::new();
    for (idx, g) in sorted.iter().enumerate() {
        out_by_id.insert(g.id, idx);
    }
    let mut ref_edges: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for g in &sorted {
        let Some(&idx) = out_by_id.get(&g.id) else {
            continue;
        };
        for ref_id in &g.refs {
            let Some(ref_name) = group_names.get(ref_id) else {
                warnings.push(format!("策略组 {} 引用了不存在的组 {}", g.name, ref_id));
                continue;
            };
            if *ref_id == g.id || can_reach(&ref_edges, *ref_id, g.id) {
                warnings.push(format!("策略组 {} 存在循环引用，已忽略 {}", g.name, ref_name));
                continue;
            }
            ref_edges.entry(g.id).or_default().push(*ref_id);
            let group = &mut out[idx];
            if !group.proxies.contains(ref_name) {
                group.proxies.push(ref_name.clone());
            }
        }
    }

    // 空组兜底：迭代剔除指向空组的引用，最终仍为空的组回退 DIRECT
    let names: BTreeSet<String> = out.iter().map(|g| g.name.clone()).collect();
    loop {
        let empty_names: BTreeSet<String> = out
            .iter()
            .filter(|g| g.proxies.is_empty())
            .map(|g| g.name.clone())
            .collect();
        let mut changed = false;
        for g in out.iter_mut() {
            let before = g.proxies.len();
            g.proxies.retain(|p| !(names.contains(p) && empty_names.contains(p)) && p != &g.name);
            if g.proxies.len() != before {
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    // 引用的空组被剔除后，顶层组若也空了 → 兜底 DIRECT
    for g in out.iter_mut() {
        if g.proxies.is_empty() {
            g.proxies.push("DIRECT".to_string());
            g.fallback_used = true;
            warnings.push(format!("策略组 {} 无可选节点，已回退 DIRECT", g.name));
        }
    }
    // 完全没有任何组时，生成一个兜底组
    if out.is_empty() && !nodes.is_empty() {
        let mut proxies: Vec<String> = nodes.iter().map(|n| n.name.clone()).collect();
        proxies.push("DIRECT".into());
        out.push(ResolvedGroup {
            name: "选择".into(),
            group_type: "select".into(),
            proxies,
            test_url: None,
            interval: None,
            strategy: None,
            lazy: false,
            fallback_used: false,
        });
    } else if out.is_empty() {
        out.push(ResolvedGroup {
            name: "选择".into(),
            group_type: "select".into(),
            proxies: vec!["DIRECT".into()],
            test_url: None,
            interval: None,
            strategy: None,
            lazy: false,
            fallback_used: true,
        });
    }

    out
}

fn can_reach(edges: &BTreeMap<i64, Vec<i64>>, start: i64, goal: i64) -> bool {
    let mut stack = vec![start];
    let mut visited = BTreeSet::new();
    while let Some(curr) = stack.pop() {
        if curr == goal {
            return true;
        }
        if !visited.insert(curr) {
            continue;
        }
        if let Some(nexts) = edges.get(&curr) {
            for &n in nexts {
                stack.push(n);
            }
        }
    }
    false
}

fn normalize_group_type(t: &str) -> String {
    match t.trim().to_lowercase().as_str() {
        "url-test" | "urltest" => "url-test".into(),
        "fallback" => "fallback".into(),
        "load-balance" | "loadbalance" => "load-balance".into(),
        _ => "select".into(),
    }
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
    fn unsupported_nodes_are_filtered_with_reason() {
        let profile = ProfileSpec {
            target: "uri".into(),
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
    fn name_override_wins_over_template() {
        let profile = ProfileSpec {
            name_template: Some("{protocol}-{index}".into()),
            ..Default::default()
        };
        let mut s = sel("k1", 0);
        s.name_override = Some("自定义".into());
        let req = PlanRequest {
            profile,
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![s],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.nodes[0].name, "自定义");
    }

    #[test]
    fn template_applied_when_no_override() {
        let profile = ProfileSpec {
            name_template: Some("{protocol}-{index:2}".into()),
            ..Default::default()
        };
        let req = PlanRequest {
            profile,
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![sel("k1", 0)],
            groups: vec![],
        };
        let p = plan(&req);
        assert_eq!(p.nodes[0].name, "vless-01");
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
                group_type: "select".into(),
                position: 0,
                ..Default::default()
            }],
        };
        let p = plan(&req);
        assert_eq!(p.groups[0].proxies, vec!["DIRECT".to_string()]);
        assert!(p.groups[0].fallback_used);
        assert!(p.warnings.iter().any(|w| w.contains("DIRECT")));
    }

    #[test]
    fn group_binding_and_refs_ordered() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![sel("k1", 0)],
            groups: vec![
                GroupSpec {
                    id: 1,
                    name: "主选择".into(),
                    group_type: "select".into(),
                    position: 0,
                    refs: vec![2],
                    ..Default::default()
                },
                GroupSpec {
                    id: 2,
                    name: "自动".into(),
                    group_type: "url-test".into(),
                    position: 1,
                    members: vec!["k1".into()],
                    test_url: Some("http://example.com/generate_204".into()),
                    interval: Some(300),
                    ..Default::default()
                },
            ],
        };
        let p = plan(&req);
        let main = p.groups.iter().find(|g| g.name == "主选择").unwrap();
        assert_eq!(main.proxies, vec!["自动".to_string()]);
        let auto = p.groups.iter().find(|g| g.name == "自动").unwrap();
        assert_eq!(auto.proxies, vec!["A".to_string()]);
        assert_eq!(auto.group_type, "url-test");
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

    #[test]
    fn cyclic_group_refs_are_broken_with_warning() {
        let req = PlanRequest {
            profile: ProfileSpec::default(),
            nodes: vec![node("k1", "A", "vless")],
            selections: vec![sel("k1", 0)],
            groups: vec![
                GroupSpec {
                    id: 1,
                    name: "组1".into(),
                    group_type: "select".into(),
                    position: 0,
                    members: vec!["k1".into()],
                    refs: vec![2],
                    ..Default::default()
                },
                GroupSpec {
                    id: 2,
                    name: "组2".into(),
                    group_type: "select".into(),
                    position: 1,
                    members: vec!["k1".into()],
                    refs: vec![1],
                    ..Default::default()
                },
            ],
        };
        let p = plan(&req);
        let g2 = p.groups.iter().find(|g| g.name == "组2").unwrap();
        assert!(!g2.proxies.contains(&"组1".to_string()));
        assert!(p.warnings.iter().any(|w| w.contains("循环引用")));
    }
}
