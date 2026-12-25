//! パラメータに対する一般性の補題（`parametric-smt-lemma`）。役の書いた query が、書かれた規則・前提から結論が出ることを
//! 問う形であるかを照らす。`check-model` と `run-checks` が同じ `Lemma::read` を使う。
//!
//! 規則・前提・結論が出典のものかは機械で決まらない（fm-review の `fidelity` が見る）。

use crate::methods::reason_of_facts;
use crate::sexpr::{ClauseSpec, SExpr, ablate, clause_names_problem, parse_forms, smt_violations};
use crate::storage::sha256_bytes;
use serde_json::{Value, json};

const GOAL: &str = "goal";
const ROLES: [&str; 3] = ["rule", "premise", GOAL];

/// 本文に現れない前提を足さない命令。
/// 再帰の定義は、goal を除くと展開されず、持ち込んだ矛盾が前提の確かめで見つからないので入れない。
const COMMANDS: [&str; 10] = [
    "set-logic",
    "declare-const",
    "declare-fun",
    "declare-sort",
    "declare-datatype",
    "declare-datatypes",
    "define-sort",
    "define-fun",
    "assert",
    "check-sat",
];

pub struct Lemma {
    query: String,
    /// goal の節を除いた query。`unsat` なら前提が矛盾しており、補題は何も示していない。
    pub without_goal: String,
    clauses: Vec<ClauseSpec>,
}

/// モデルの性質の事実から引いた手法が補題か。
pub fn is_lemma(property: &Value) -> bool {
    reason_of_facts(&property["facts"]) == Some("parametric-smt-lemma")
}

impl Lemma {
    /// `property` の `clauses` と query の本文から補題を読む。証明に使えない形なら、その理由を返す。
    pub fn read(property: &Value, query: &str) -> Result<Self, String> {
        let violations = smt_violations(query);
        if !violations.is_empty() {
            return Err(violations.join("、"));
        }
        for form in parse_forms(query)? {
            check_command(&form.node)?;
        }
        let clauses = read_clauses(property)?;
        if let Some(problem) = clause_names_problem(query, &clauses) {
            return Err(problem);
        }
        let (goals, others): (Vec<&ClauseSpec>, Vec<&ClauseSpec>) =
            clauses.iter().partition(|c| c.role == GOAL);
        if goals.is_empty() || others.is_empty() {
            return Err(
                "結論の否定の節（role goal）と、それ以外（rule・premise）の節が 1 つ以上ずつ無い"
                    .to_string(),
            );
        }
        let kept: Vec<&str> = others.iter().map(|c| c.name.as_str()).collect();
        let without_goal = ablate(query, &kept).ok_or_else(|| "goal の節を除けない".to_string())?;
        Ok(Self {
            query: query.to_string(),
            without_goal,
            clauses,
        })
    }

    /// 本体・goal を除いた query・節の名前と役の指紋。
    pub fn target_digest(&self) -> String {
        let clauses: Vec<[&str; 2]> = self.clauses.iter().map(|c| [&*c.name, &*c.role]).collect();
        sha256_bytes(
            json!([self.query, self.without_goal, clauses])
                .to_string()
                .as_bytes(),
        )
    }
}

fn check_command(form: &SExpr) -> Result<(), String> {
    let (command, has_arguments) = match form {
        SExpr::List(items) => match items.first() {
            Some(SExpr::Atom(command)) => (command.as_str(), items.len() > 1),
            _ => return Err("命令の名前で始まらない form がある".to_string()),
        },
        SExpr::Atom(a) => (a.as_str(), false),
    };
    if !COMMANDS.contains(&command) {
        return Err(format!(
            "{command} は補題で使えない（使えるのは {}。再帰の定義は、要る展開だけを rule に書くか lean4 で示す）",
            COMMANDS.join("・")
        ));
    }
    if command == "check-sat" && has_arguments {
        return Err("check-sat に、節に無い前提を引数で渡している".to_string());
    }
    Ok(())
}

fn read_clauses(property: &Value) -> Result<Vec<ClauseSpec>, String> {
    let read = |c: &Value| {
        let (name, role) = (c["name"].as_str()?, c["role"].as_str()?);
        ROLES.contains(&role).then(|| ClauseSpec {
            name: name.to_string(),
            role: role.to_string(),
        })
    };
    let clauses = property["clauses"].as_array();
    clauses
        .and_then(|all| all.iter().map(read).collect())
        .ok_or_else(|| {
            format!(
                "clauses が無いか、名前と役（{}）の揃わない節がある",
                ROLES.join("・")
            )
        })
}
