//! 判定の 3 関数（`scripts/lib/verdict.mjs` の Rust 移植、SP-FORMALMETHOD-011・015）。

use crate::error::InputError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const CHECK_VERDICTS: [&str; 6] = ["成功", "反例", "未実行", "unknown", "時間切れ", "実行失敗"];
const CHECK_VERDICT_PRIORITY: [&str; 5] = ["反例", "時間切れ", "実行失敗", "未実行", "unknown"];
const VERDICTS: [&str; 8] = [
    "検証済み",
    "別手段で確認済み",
    "反例",
    "未実行",
    "unknown",
    "時間切れ",
    "実行失敗",
    "未確認",
];
const UNMET_ORDER: [&str; 9] = [
    "必要な性質が検証の成功でない",
    "確認が終わっていない",
    "対応できていない組合せ",
    "回答を待つ問い",
    "記録の未保存",
    "必要な性質が 0 件",
    "検出能力未確認",
    "反例",
    "実行できない検査",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct End {
    pub started: bool,
    pub tool_result: String,
    pub abnormal_exit: bool,
    pub unreadable_output: bool,
    pub stopped_by: Option<String>,
    pub time_limit_hit: Option<String>,
}

impl End {
    /// 始めていない実行の終わり方（`NOT_STARTED_END`）。
    pub fn not_started() -> Self {
        Self {
            started: false,
            tool_result: "なし".to_string(),
            abnormal_exit: false,
            unreadable_output: false,
            stopped_by: None,
            time_limit_hit: None,
        }
    }

    /// 停止した実行の終わり方（`STOPPED`）。
    pub fn stopped(
        stopped_by: &str,
        time_limit_hit: Option<&str>,
        unreadable_output: bool,
    ) -> Self {
        Self {
            started: true,
            tool_result: "なし".to_string(),
            abnormal_exit: false,
            unreadable_output,
            stopped_by: Some(stopped_by.to_string()),
            time_limit_hit: time_limit_hit.map(String::from),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PropertyFacts {
    pub check_verdicts: Vec<String>,
    pub formalizable: bool,
    pub depends_on_question: bool,
    pub correspondence: bool,
    pub meaning_confirmed: bool,
    pub deterministic_confirmed: bool,
    pub composition_applies: bool,
    pub composition_confirmed: bool,
    pub detection_performed: bool,
    pub detection_confirmed: bool,
    pub alternative_confirmed: bool,
    pub no_suitable_tool: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GlobalFacts {
    pub required_verdicts: Vec<Vec<String>>,
    pub confirmations_unresolved: bool,
    pub uncovered_combinations: usize,
    pub pending_questions: usize,
    pub all_records_saved: bool,
    pub detection_unconfirmed: usize,
    pub has_counterexample: bool,
    pub has_unrunnable: bool,
}

fn validate_end_enums(e: &End) -> Result<(), InputError> {
    if !matches!(
        e.tool_result.as_str(),
        "なし" | "満たす" | "反する" | "判定できない" | "判定以外のエラー"
    ) {
        return Err(InputError::new(format!(
            "tool_result が不正: {}",
            e.tool_result
        )));
    }
    if let Some(sb) = e.stopped_by.as_deref()
        && !matches!(sb, "時間" | "その他")
    {
        return Err(InputError::new(format!("stopped_by が不正: {sb}")));
    }
    if let Some(tl) = e.time_limit_hit.as_deref()
        && !matches!(tl, "依頼元" | "道具")
    {
        return Err(InputError::new(format!("time_limit_hit が不正: {tl}")));
    }
    Ok(())
}

/// 検査の終わり方（`End`）から検査ごとの判定を 1 つ決める（SP-FORMALMETHOD-011）。
pub fn classify_check(e: &End) -> Result<&'static str, InputError> {
    validate_end_enums(e)?;
    if !e.started
        && (e.tool_result != "なし"
            || e.abnormal_exit
            || e.unreadable_output
            || e.stopped_by.is_some()
            || e.time_limit_hit.is_some())
    {
        return Err(InputError::new("始めていない実行は全ての欄が既定"));
    }
    if e.started && e.tool_result != "なし" && (e.abnormal_exit || e.unreadable_output) {
        return Err(InputError::new(
            "道具の返りがあるなら異常終了・読めない出力は false",
        ));
    }
    if e.started && e.abnormal_exit && e.unreadable_output {
        return Err(InputError::new("異常終了と読めない出力は同時に立たない"));
    }
    if e.started && e.stopped_by.is_some() && e.tool_result != "なし" {
        return Err(InputError::new("止めた実行は道具の返りを持たない"));
    }
    if e.started
        && e.stopped_by.is_none()
        && e.tool_result == "なし"
        && !e.abnormal_exit
        && !e.unreadable_output
    {
        return Err(InputError::new(
            "止めずに終わった実行は、返り・異常終了・読めない出力のどれかを持つ",
        ));
    }
    if e.started
        && e.stopped_by.as_deref() == Some("時間")
        && e.time_limit_hit.as_deref() != Some("依頼元")
    {
        return Err(InputError::new(
            "時間で止めるのは依頼元の上限に達したときだけ",
        ));
    }
    if e.started && e.time_limit_hit.as_deref() == Some("依頼元") && e.stopped_by.is_none() {
        return Err(InputError::new(
            "依頼元の上限に達したら実行中の検査を止める",
        ));
    }

    let is_counterexample = e.tool_result == "反する";
    let is_timeout = e.started && e.time_limit_hit.is_some();
    let is_unrun = !e.started || (e.stopped_by.is_some() && e.tool_result == "なし");
    let is_unknown = e.tool_result == "判定できない";
    let is_failed = e.tool_result == "判定以外のエラー"
        || (e.stopped_by.is_none() && (e.abnormal_exit || e.unreadable_output))
        || (e.started
            && e.tool_result == "なし"
            && !is_counterexample
            && !is_timeout
            && !is_unrun
            && !is_unknown);

    let mut holding = BTreeSet::new();
    if is_counterexample {
        holding.insert("反例");
    }
    if is_timeout {
        holding.insert("時間切れ");
    }
    if is_failed {
        holding.insert("実行失敗");
    }
    if is_unrun {
        holding.insert("未実行");
    }
    if is_unknown {
        holding.insert("unknown");
    }
    for v in CHECK_VERDICT_PRIORITY {
        if holding.contains(v) {
            return Ok(v);
        }
    }
    if e.tool_result == "満たす" {
        return Ok("成功");
    }
    Err(InputError::new("どの判定の条件も成り立たない"))
}

fn verdict_rank(v: &str) -> usize {
    VERDICTS.iter().position(|x| *x == v).unwrap_or(usize::MAX)
}

/// 性質ごとの判定の集合を決める（SP-FORMALMETHOD-011）。
/// 未知の `check_verdicts` 値は黙って捨てず `InputError` で拒否する（fail-closed）。
pub fn aggregate_property(facts: &PropertyFacts) -> Result<Vec<&'static str>, InputError> {
    let mut non_success: Vec<&'static str> = Vec::new();
    for v in &facts.check_verdicts {
        if !CHECK_VERDICTS.contains(&v.as_str()) {
            return Err(InputError::new(format!("未知の検査判定: {v}")));
        }
        if v == "成功" {
            continue;
        }
        if let Some(&static_v) = VERDICTS.iter().find(|&&x| x == v.as_str())
            && !non_success.contains(&static_v)
        {
            non_success.push(static_v);
        }
    }
    non_success.sort_by_key(|v| verdict_rank(v));
    if !non_success.is_empty() {
        return Ok(non_success);
    }
    if !facts.check_verdicts.is_empty() && facts.formalizable {
        let composition = !facts.composition_applies || facts.composition_confirmed;
        let detection = !facts.detection_performed || facts.detection_confirmed;
        let verified = !facts.depends_on_question
            && facts.correspondence
            && facts.meaning_confirmed
            && facts.deterministic_confirmed
            && composition
            && detection;
        return Ok(if verified {
            vec!["検証済み"]
        } else {
            vec!["未確認"]
        });
    }
    if !facts.formalizable {
        return Ok(
            if !facts.depends_on_question && facts.alternative_confirmed {
                vec!["別手段で確認済み"]
            } else {
                vec!["未確認"]
            },
        );
    }
    if facts.check_verdicts.is_empty() && facts.no_suitable_tool {
        return Ok(vec!["未実行"]);
    }
    Ok(vec!["未確認"])
}

pub fn is_success(vs: &[String]) -> bool {
    vs.len() == 1 && matches!(vs[0].as_str(), "検証済み" | "別手段で確認済み")
}

/// 全体の状態（`完了` または `停止`）と未達成の条件一覧を決める（SP-FORMALMETHOD-015）。
pub fn decide_status(global: &GlobalFacts) -> (&'static str, Vec<&'static str>) {
    let checks: [(&'static str, bool); 9] = [
        (
            "必要な性質が検証の成功でない",
            global.required_verdicts.iter().all(|v| is_success(v)),
        ),
        ("確認が終わっていない", !global.confirmations_unresolved),
        ("対応できていない組合せ", global.uncovered_combinations == 0),
        ("回答を待つ問い", global.pending_questions == 0),
        ("記録の未保存", global.all_records_saved),
        ("必要な性質が 0 件", !global.required_verdicts.is_empty()),
        ("検出能力未確認", global.detection_unconfirmed == 0),
        ("反例", !global.has_counterexample),
        ("実行できない検査", !global.has_unrunnable),
    ];
    let unmet: Vec<&'static str> = UNMET_ORDER
        .iter()
        .copied()
        .filter(|code| {
            checks
                .iter()
                .find(|(k, _)| k == code)
                .is_some_and(|(_, ok)| !ok)
        })
        .collect();
    let status = if unmet.is_empty() { "完了" } else { "停止" };
    (status, unmet)
}
