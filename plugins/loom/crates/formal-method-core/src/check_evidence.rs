//! `check-evidence`: goal の引用の照合を、Lean で証明した検証器（`plugins/loom/lean`）のコンテナで 1 回動かす。
//! 照合の論理は Lean が正本なので、道具の答えは解釈せずに返し、答えを得られなかった理由だけを分ける。

use crate::adapter_isabelle::unproved_end;
use crate::container::{CHECK_EVIDENCE, find_image};
use crate::error::InputError;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, FirstLine, PreparedTool, SolverAdapter, Witness, WitnessAssert,
};
use crate::types;
use crate::verdict::End;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

/// 起動も含めた、1 回の照合の期限（秒）。
const LIMIT_SECONDS: u64 = 5;

/// `$defs/CheckEvidenceInput`。
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CheckEvidenceInput {
    sources: Vec<Source>,
    items: Vec<Item>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Source {
    id: String,
    version: String,
    text: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    cites: Vec<Cite>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cite {
    source: String,
    version: String,
    quote: String,
}

/// 標準入力だけを読み、答えを解釈しない道具。
struct EvidenceAdapter;

impl SolverAdapter for EvidenceAdapter {
    fn id(&self) -> &'static str {
        CHECK_EVIDENCE
    }

    fn prepare(&self, _executable_override: Option<&Path>) -> Result<PreparedTool, String> {
        Err("計画の検査には使わない".to_string())
    }

    fn args_for(&self, _spec: &ExecutionSpec) -> Vec<String> {
        Vec::new()
    }

    fn answer_result(
        &self,
        _answer: &str,
        _expected: &str,
    ) -> (&'static str, Option<&'static str>) {
        ("判定できない", None)
    }

    fn first_answer_line(&self, _stdout: &[u8]) -> Option<FirstLine> {
        None
    }

    fn decode_end(
        &self,
        _stdout: &[u8],
        exit_code: Option<i32>,
        _with_model: bool,
        _expected: &str,
    ) -> End {
        unproved_end(exit_code)
    }

    fn split_answer(&self, _stdout_text: &str) -> Option<(String, String)> {
        None
    }

    fn read_witness(&self, _model_text: &str, _query_text: &str) -> Result<Witness, String> {
        Err("引用の照合に証人は無い".to_string())
    }

    fn replay_query(&self, _query_text: &str, _asserts: &[WitnessAssert]) -> Option<String> {
        None
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }
}

/// 答えを得られなかった理由（コードと文）。道具が自分で終わっていれば `None`。
fn failure_of(outcome: &ExecutionOutcome) -> Option<(&'static str, String)> {
    let run = outcome.container.as_ref();
    let (code, detail) = if outcome.stats.memory_limit_hit.is_some() {
        ("memory", "引用の検証器がメモリ不足で止められた".to_string())
    } else if outcome.end.time_limit_hit.is_some() || outcome.not_started_reason == Some("deadline")
    {
        let detail = format!("引用の照合が、コンテナの起動を含めて {LIMIT_SECONDS} 秒で終わらない");
        ("time_limit", detail)
    } else if let Some(failure) = &outcome.start_failure {
        ("runtime_failure", failure.clone())
    } else if let Some(lost) = run.and_then(|c| c.lost.as_ref()) {
        ("runtime_failure", lost.clone())
    } else if outcome.end.stopped_by.is_some() {
        let detail = "引用の検証器の出力が上限を超えた".to_string();
        ("runtime_failure", detail)
    } else {
        return None;
    };
    let left = run.and_then(|c| c.leftover.as_ref());
    let left = left.map_or_else(String::new, |name| {
        format!("。止められずに残ったコンテナ: {name}")
    });
    Some((code, format!("{detail}{left}")))
}

pub fn run(input: Value) -> Result<Value, InputError> {
    let input: CheckEvidenceInput = types::parse(input)?;
    let failed = |code: &str, detail: String| {
        Ok(json!({ "answer": null, "failure": { "code": code, "detail": detail } }))
    };
    let image = match find_image(CHECK_EVIDENCE, None) {
        Ok(image) => image,
        Err(r) => return failed(r.code, r.detail),
    };
    let spec = ExecutionSpec {
        execution_id: CHECK_EVIDENCE.to_string(),
        kind: CHECK_EVIDENCE.to_string(),
        query: types::output(&input)?.to_string(),
        with_model: false,
        expected: String::new(),
        tool_time_limit_seconds: LIMIT_SECONDS,
        deadline: Some(Instant::now() + Duration::from_secs(LIMIT_SECONDS)),
        job: None,
    };
    let outcome = image.run(&spec, &EvidenceAdapter, &Arc::new(AtomicBool::new(false)));
    if let Some((code, detail)) = failure_of(&outcome) {
        return failed(code, detail);
    }
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    Ok(json!({
        "answer": {
            "exit_code": outcome.exit_code,
            "stdout": text(&outcome.stdout),
            "stderr": text(&outcome.stderr),
        },
        "failure": null,
    }))
}
