//! 节点地区代码提取（供策略组按地区过滤使用）。

/// 从节点名称里提取地区代码（识别常见中文地名与 ISO 3166 alpha-2 两位码）。
pub fn extract_region_code(name: &str) -> String {
    let lower = name.to_lowercase();
    const REGIONS: &[(&str, &str)] = &[
        ("香港", "HK"), ("hong kong", "HK"), ("hongkong", "HK"),
        ("台湾", "TW"), ("taiwan", "TW"), ("台北", "TW"),
        ("日本", "JP"), ("japan", "JP"), ("东京", "JP"), ("大阪", "JP"),
        ("新加坡", "SG"), ("singapore", "SG"), ("狮城", "SG"),
        ("美国", "US"), ("united states", "US"), ("洛杉矶", "US"), ("圣何塞", "US"), ("纽约", "US"),
        ("韩国", "KR"), ("korea", "KR"), ("首尔", "KR"),
        ("英国", "GB"), ("united kingdom", "GB"), ("伦敦", "GB"),
        ("德国", "DE"), ("germany", "DE"), ("法兰克福", "DE"),
        ("法国", "FR"), ("france", "FR"), ("巴黎", "FR"),
        ("荷兰", "NL"), ("netherlands", "NL"), ("阿姆斯特丹", "NL"),
        ("俄罗斯", "RU"), ("russia", "RU"), ("莫斯科", "RU"),
        ("加拿大", "CA"), ("canada", "CA"), ("多伦多", "CA"),
        ("澳大利亚", "AU"), ("australia", "AU"), ("悉尼", "AU"),
        ("印度", "IN"), ("india", "IN"),
        ("土耳其", "TR"), ("turkey", "TR"),
        ("巴西", "BR"), ("brazil", "BR"),
    ];
    for (needle, code) in REGIONS {
        if lower.contains(needle) {
            return (*code).to_string();
        }
    }
    for token in name.split(|c: char| !c.is_ascii_alphanumeric()) {
        if token.len() == 2 && token.chars().all(|c| c.is_ascii_alphabetic()) {
            let up = token.to_uppercase();
            if up != "IP" && up != "WS" && up != "GR" && up != "SS" && up != "VM" && up != "TO" {
                return up;
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_code_from_name() {
        assert_eq!(extract_region_code("香港 IPLC"), "HK");
        assert_eq!(extract_region_code("JP-Tokyo-01"), "JP");
    }
}
