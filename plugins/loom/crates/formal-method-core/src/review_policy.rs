//! `$defs/ReviewPolicy` が求める独立レビューの不足（`check-det`・`status`）。

use crate::types::ReviewPolicy;
use std::collections::BTreeSet;

/// どの段階・観点を、どの系統がレビューしたか。
pub(crate) struct ReviewRecord {
    pub(crate) stage: String,
    pub(crate) aspect: String,
    pub(crate) family: String,
    /// 指紋が今の入力と合うか。合わない記録は系統に数えない。
    pub(crate) is_current: bool,
}

/// 記録が無くても求める観点。
fn required_aspects(policy: &ReviewPolicy, stage: &str) -> Vec<&'static str> {
    match stage {
        "pre_plan" => vec!["extraction"],
        "post_proof" if policy.require_callsite_check => vec!["fidelity", "callsite"],
        "post_proof" => vec!["fidelity"],
        _ => Vec::new(),
    }
}

/// 作成側と異なる系統の数が `min_distinct_model_families` に届かない（段階, 観点）の組。
/// 必須の観点と、その段階に記録のある観点を見る。段階や観点をまたいで系統を足し合わせない。
/// 指紋の合わない記録しか無い観点も見る。見ないと、必須でない観点のやり直しが抜ける。
pub(crate) fn shortages(policy: &ReviewPolicy, records: &[ReviewRecord]) -> Vec<String> {
    let mut found = Vec::new();
    for stage in policy.stages.iter().collect::<BTreeSet<_>>() {
        let in_stage = || records.iter().filter(|r| r.stage == *stage);
        let mut aspects: BTreeSet<&str> = in_stage().map(|r| r.aspect.as_str()).collect();
        aspects.extend(required_aspects(policy, stage));
        for aspect in aspects {
            let families: BTreeSet<&str> = in_stage()
                .filter(|r| r.is_current && r.aspect == aspect)
                .filter(|r| r.family != policy.author_model_family)
                .map(|r| r.family.as_str())
                .collect();
            if (families.len() as u64) < policy.min_distinct_model_families {
                found.push(format!(
                    "段階 {stage} の観点 {aspect} の独立レビュー系統数が不足（必要: {}、作成側 {} を除く系統: {}）",
                    policy.min_distinct_model_families,
                    policy.author_model_family,
                    families.len()
                ));
            }
        }
    }
    found
}
