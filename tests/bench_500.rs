//! 500 节点解析 + 渲染基准（验证 CPU 预算）。
//!
//! 运行：`cargo test --release --test bench_500 -- --nocapture`

use std::time::Instant;
use subfuse::ir::*;
use subfuse::resolve::*;

fn build_subscription(n: usize) -> String {
    let mut out = String::new();
    for i in 0..n {
        out.push_str(&format!(
            "vless://11111111-2222-3333-4444-{:012}@host{}.example.com:443?security=reality&sni=www.example.com&fp=chrome&pbk=PUBKEY&sid=abcd&flow=xtls-rprx-vision&type=tcp#节点 {}\n",
            i, i, i
        ));
    }
    out
}

#[test]
fn bench_500_parse_and_render() {
    let content = build_subscription(500);
    let input = ParseSourceInput {
        source_id: 1,
        name: "bench".into(),
        kind: "remote".into(),
        format_hint: Some("uri".into()),
        content,
    };
    let t0 = Instant::now();
    let result = subfuse::parse::parse_source(&input);
    let parse_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(result.nodes.len(), 500);

    let nodes: Vec<NodeSource> = result
        .nodes
        .iter()
        .map(|p| NodeSource {
            node_key: p.node_key.clone(),
            ir: p.ir.clone(),
            source_name: "bench".into(),
            source_id: 1,
        })
        .collect();
    let selections: Vec<Selection> = result
        .nodes
        .iter()
        .enumerate()
        .map(|(i, p)| Selection {
            node_key: p.node_key.clone(),
            position: i as i32,
            name_override: None,
        })
        .collect();
    let req = RenderRequest {
        plan: PlanRequest {
            profile: ProfileSpec {
                name: "bench".into(),
                mode: "full".into(),
                target: "mihomo".into(),
                sb_ver: None,
                name_template: None,
                userinfo_strategy: "passthrough".into(),
            },
            nodes,
            selections,
            groups: vec![GroupSpec {
                id: 1,
                name: "主选择".into(),
                group_type: "select".into(),
                position: 0,
                ..Default::default()
            }],
        },
        variant: None,
    };
    let t1 = Instant::now();
    let rendered = subfuse::render::render(req);
    let render_ms = t1.elapsed().as_secs_f64() * 1000.0;
    assert!(rendered.ok);
    assert_eq!(rendered.stats.nodes, 500);
    eprintln!(
        "BENCH parse_500={parse_ms:.2}ms render_500={render_ms:.2}ms total={:.2}ms",
        parse_ms + render_ms
    );
}
