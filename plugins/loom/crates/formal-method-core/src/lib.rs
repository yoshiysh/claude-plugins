//! formal-method-core: formal-method の CLI が渡す事実から、担当に書かせない値を決定的に導く（#264）。
//! サブコマンドは入力の JSON（`$defs/<Subcommand>Input`）を読み、1 行の JSON（`$defs/<Subcommand>Output`）を返す。
//! 型は `core.schema.json` が正本で、同じ入力からはバイト列として同じ出力を返す（SP-264-005）。

pub mod adapter_alloy;
pub mod adapter_clingo;
pub mod adapter_isabelle;
pub mod adapter_lean;
pub mod adapter_lemmascript;
pub mod adapter_tlc;
pub mod adapter_verus;
pub mod adapter_z3;
pub mod checks_alloy;
pub mod checks_clingo;
pub mod checks_common;
pub mod checks_compose;
pub mod checks_det;
pub mod checks_inventory;
pub mod checks_isabelle;
pub mod checks_lean;
pub mod checks_lemmascript;
pub mod checks_model;
pub mod checks_plan;
pub mod checks_tla;
pub mod checks_verus;
pub mod container;
pub mod contract;
pub mod error;
pub mod graph;
pub mod intake;
pub mod isabelle_source;
pub mod ledger;
pub mod lemma;
mod lemmascript_run;
pub mod methods;
pub mod obligation_run;
pub mod obligations;
pub mod order;
pub mod request;
pub mod run_checks;
pub mod scheduler;
pub mod schema;
pub mod secrets;
pub mod sexpr;
pub mod solver;
pub mod storage;
pub mod tools;
pub mod types;
pub mod verdict;

mod approval;
mod check_evidence;
mod complete_return;
mod mapping_rows;
mod missing_checks;
mod omission_candidates;
mod partition_assemble;
mod partition_models;
mod plan_skeleton;
mod potential_search;
mod report_quadrants;
mod review_policy;
mod review_tally;
mod state_estimate;
mod verifiability;

#[cfg(test)]
#[path = "../tests/common/temp.rs"]
mod temp;

use error::InputError;
use serde_json::Value;

/// サブコマンドの名前（SP-264-005 + FM-2 #293 + FM-3 #294 + FM-4 #295）。
pub const SUBCOMMANDS: [&str; 29] = [
    "partition-models",
    "plan-skeleton",
    "partition-assemble",
    "mapping-rows",
    "omission-candidates",
    "review-tally",
    "complete-return",
    "intake",
    "validate-contract",
    "status",
    "ledger",
    "decision-log",
    "schema-defs",
    "check-inventory",
    "check-verifiability",
    "check-model",
    "derive-graph",
    "check-compose",
    "check-plan",
    "check-det",
    "aggregate",
    "render",
    "run-checks",
    "select-method",
    "probe-tools",
    "prepare-image",
    "check-evidence",
    "find-potential",
    "approve-plan",
];

type Handler = fn(Value) -> Result<Value, InputError>;

/// サブコマンドを入力の JSON の本文に当て、出力の JSON の 1 行（改行を含まない）を返す。
/// schema の検証（`schema::init`）を先に済ませる。
pub fn dispatch(subcommand: &str, input: &str) -> Result<String, InputError> {
    schema::init()?;
    let run = handler(subcommand)?;
    let value: Value = serde_json::from_str(input).map_err(not_json)?;
    let output = run(value)?;
    serde_json::to_string(&output).map_err(unserializable)
}

fn handler(subcommand: &str) -> Result<Handler, InputError> {
    let run: Handler = match subcommand {
        "partition-models" => partition_models::run,
        "plan-skeleton" => plan_skeleton::run,
        "partition-assemble" => partition_assemble::run,
        "mapping-rows" => mapping_rows::run,
        "omission-candidates" => omission_candidates::run,
        "review-tally" => review_tally::run,
        "complete-return" => complete_return::run,
        "intake" => intake::run_intake,
        "validate-contract" => contract::run_validate_contract,
        "status" => ledger::run_status,
        "ledger" => ledger::run_ledger,
        "decision-log" => ledger::run_decision_log,
        "schema-defs" => schema::run_schema_defs,
        "check-inventory" => checks_inventory::run_check_inventory,
        "check-verifiability" => verifiability::run_check_verifiability,
        "check-model" => checks_model::run_check_model,
        "derive-graph" => graph::run_derive_graph,
        "check-compose" => checks_compose::run_check_compose,
        "check-plan" => checks_plan::run_check_plan,
        "check-det" => checks_det::run_check_det,
        "aggregate" => checks_det::run_aggregate,
        "render" => checks_det::run_render,
        "run-checks" => run_checks::run_checks,
        "select-method" => methods::run_select_method,
        "probe-tools" => tools::run_probe_tools,
        "prepare-image" => container::run_prepare_image,
        "check-evidence" => check_evidence::run,
        "find-potential" => potential_search::run,
        "approve-plan" => approval::run_approve_plan,
        _ => return Err(unknown_subcommand(subcommand)),
    };
    Ok(run)
}

fn unknown_subcommand(subcommand: &str) -> InputError {
    InputError::new(format!("未知のサブコマンド: {subcommand}"))
}

fn not_json(e: serde_json::Error) -> InputError {
    InputError::new(format!("入力が JSON でない: {e}"))
}

fn unserializable(e: serde_json::Error) -> InputError {
    InputError::new(format!("出力を JSON にできない: {e}"))
}
