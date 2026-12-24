//! 助言 `check-state-count-first` の付いた性質の検査に残す、状態数の見積り（`$defs/StateEstimate`、#473）。
//!
//! 別の実行を足さず、`run-checks` が流した TLC の検査の出力から読む。判定・計画・手法の選定には使わない。

use crate::adapter_tlc::{StateCounts, state_counts};
use crate::methods::{self, ADAPTER_TLC};
use crate::solver::ExecutionOutcome;
use crate::tools::UnavailableReason;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// 助言の付いた性質と、計画が判断した状態空間の大きさ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdvisedProperty {
    property_id: String,
    state_space: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct StateEstimate {
    count: Option<Count>,
    size: Option<&'static str>,
    reason: Option<Reason>,
    properties: Vec<PropertyEstimate>,
}

#[derive(Debug, Serialize)]
struct Count {
    states_generated: u64,
    distinct_states: u64,
    states_left: u64,
    exhausted: bool,
}

#[derive(Debug, Serialize)]
struct Reason {
    code: &'static str,
    detail: String,
}

#[derive(Debug, Serialize)]
struct PropertyEstimate {
    property_id: String,
    state_space: String,
    agrees: Option<bool>,
}

/// 計画の `checks[]` の id から、その検査が確かめる性質のうち助言の付くものを引く。1 つも無い検査は載せない。
pub(crate) fn advised_by_check(plan: &Value) -> BTreeMap<String, Vec<AdvisedProperty>> {
    let advised: BTreeMap<&str, &str> = plan["selection"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            let facts = &s["facts"];
            let state_space = facts["state_space"].as_str()?;
            methods::advises_state_count(
                facts["kind"].as_str()?,
                state_space,
                facts["certificate"].as_str()?,
                facts["smt_expressible"].as_bool()?,
            )
            .then_some((s["property_id"].as_str()?, state_space))
        })
        .collect();
    let mut out = BTreeMap::new();
    for check in plan["checks"].as_array().into_iter().flatten() {
        let Some(id) = check["id"].as_str() else {
            continue;
        };
        let properties: Vec<AdvisedProperty> = check["inventory_property_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|p| {
                Some(AdvisedProperty {
                    property_id: p.to_string(),
                    state_space: advised.get(p)?.to_string(),
                })
            })
            .collect();
        if !properties.is_empty() {
            out.insert(id.to_string(), properties);
        }
    }
    out
}

/// スケジューラに渡した検査の見積り。
pub(crate) fn from_outcome(
    properties: &[AdvisedProperty],
    adapter: &str,
    outcome: &ExecutionOutcome,
    verdict: &str,
) -> StateEstimate {
    if adapter != ADAPTER_TLC {
        return without_count(properties, not_tlc_check(adapter));
    }
    if !outcome.end.started {
        let why = outcome
            .start_failure
            .as_deref()
            .or(outcome.not_started_reason);
        return without_count(properties, not_started(why));
    }
    let Some(counts) = state_counts(&outcome.stdout) else {
        let reason = Reason {
            code: "count_not_found",
            detail: "TLC の出力に状態数が無い".to_string(),
        };
        return without_count(properties, reason);
    };
    let exhausted = is_exhausted(&counts, verdict);
    let hit_tool_limit = outcome.end.time_limit_hit.as_deref() == Some("道具");
    let size = size_of(exhausted, hit_tool_limit, counts.left);
    StateEstimate {
        count: Some(Count {
            states_generated: counts.generated,
            distinct_states: counts.distinct,
            states_left: counts.left,
            exhausted,
        }),
        size,
        reason: None,
        properties: compare(properties, size),
    }
}

/// スケジューラに渡さなかった検査の見積り。`unavailable` は検証器を使えない理由。
pub(crate) fn from_not_run(
    properties: &[AdvisedProperty],
    adapter: &str,
    unavailable: Option<&UnavailableReason>,
) -> StateEstimate {
    let reason = match unavailable {
        _ if adapter != ADAPTER_TLC => not_tlc_check(adapter),
        Some(r) => Reason {
            code: r.code,
            detail: r.detail.clone(),
        },
        None => not_started(None),
    };
    without_count(properties, reason)
}

fn not_tlc_check(adapter: &str) -> Reason {
    Reason {
        code: "not_tlc_check",
        detail: format!("{adapter} の検査は状態を列挙しない"),
    }
}

fn not_started(why: Option<&str>) -> Reason {
    Reason {
        code: "not_started",
        detail: match why {
            Some(why) => format!("検査が始まらなかった: {why}"),
            None => "検査が始まらなかった".to_string(),
        },
    }
}

fn without_count(properties: &[AdvisedProperty], reason: Reason) -> StateEstimate {
    StateEstimate {
        count: None,
        size: None,
        reason: Some(reason),
        properties: compare(properties, None),
    }
}

/// 列挙を終えたか。TLC は違反で止まっても要約を出すので、要約があることは根拠にしない。
fn is_exhausted(counts: &StateCounts, verdict: &str) -> bool {
    counts.complete || (verdict == "成功" && counts.left == 0)
}

/// 上限で打ち切った検査は無界の状態空間と区別できないので、`large` とは言わない。
fn size_of(exhausted: bool, hit_tool_limit: bool, left: u64) -> Option<&'static str> {
    if exhausted {
        Some("small")
    } else if hit_tool_limit && left > 0 {
        Some("not_small")
    } else {
        None
    }
}

fn compare(properties: &[AdvisedProperty], size: Option<&str>) -> Vec<PropertyEstimate> {
    properties
        .iter()
        .map(|p| PropertyEstimate {
            property_id: p.property_id.clone(),
            state_space: p.state_space.clone(),
            agrees: match (p.state_space.as_str(), size) {
                ("large", Some(size)) => Some(size == "not_small"),
                _ => None,
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_size_is_decided_only_by_exhaustion_or_a_tool_limit_with_states_left() {
        // (2192 complete, 判定, 検査の上限, 未探索) -> (exhausted, size)
        let cases = [
            ((false, "成功", false, 0), (true, Some("small"))),
            ((false, "成功", false, 5), (false, None)),
            ((false, "時間切れ", true, 5), (false, Some("not_small"))),
            ((false, "時間切れ", true, 0), (false, None)),
            ((true, "時間切れ", true, 0), (true, Some("small"))),
            ((true, "反例", false, 0), (true, Some("small"))),
            ((false, "反例", false, 5), (false, None)),
            ((false, "時間切れ", false, 5), (false, None)),
        ];
        for ((complete, verdict, limit, left), want) in cases {
            let counts = StateCounts {
                generated: 9,
                distinct: 9,
                left,
                complete,
                summarized: false,
            };
            let exhausted = is_exhausted(&counts, verdict);
            let got = (exhausted, size_of(exhausted, limit, left));
            assert_eq!(got, want, "{complete} {verdict} {limit} {left}");
        }
    }

    #[test]
    fn a_check_that_does_not_enumerate_says_so_even_without_its_verifier() {
        let missing = UnavailableReason {
            code: "executable_not_found",
            detail: "無い".to_string(),
        };
        let code = |adapter| {
            let reason = from_not_run(&[], adapter, Some(&missing)).reason;
            reason.unwrap().code
        };
        assert_eq!(code("z3"), "not_tlc_check");
        assert_eq!(code(ADAPTER_TLC), "executable_not_found");
    }
}
