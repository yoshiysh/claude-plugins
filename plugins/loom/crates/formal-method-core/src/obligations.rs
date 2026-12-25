//! ポテンシャルの候補の義務（#477）。モデルの契約から、初期状態・各遷移・上界の義務を作る純粋な関数。
//! `check-model`・`run-checks`・`aggregate` が同じ `build` を使い、役の書いた query が証明になっているかを照らす。
//!
//! 読めない欄や対象の外の形を黙って飛ばすと、義務が欠けたまま証明になるので、全て理由つきで拒む。
//! 出力は解析した木から組み立てる。元の文字列を埋めると、注釈や 2 つ目の式で義務の意味が変わる。

use crate::methods::is_unbounded_kind;
use crate::sexpr::{SExpr, is_reserved, parse_forms, strip_comments};
use crate::storage::sha256_bytes;
use crate::types::PotentialProof;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// 生成する query のただ 1 つの節の名前。
const CLAUSE: &str = "obligations";

pub struct Obligation {
    pub name: String,
    /// 前提だけの query。`unsat` なら、この義務は何も示していない。
    pub premise_query: String,
    /// 前提と結論の否定の query。`sat` なら、この義務は成り立たない。
    pub violation_query: String,
}

pub struct Obligations {
    /// どれか 1 つの義務の違反を問う query。`unsat` なら全ての義務が成り立つ。
    pub query: String,
    pub each: Vec<Obligation>,
}

impl Obligations {
    pub fn names(&self) -> Vec<&str> {
        self.each.iter().map(|o| o.name.as_str()).collect()
    }

    /// 本体と全ての義務の query の指紋。
    pub fn target_digest(&self) -> String {
        let each: Vec<Value> = self
            .each
            .iter()
            .map(|o| json!([o.name, o.premise_query, o.violation_query]))
            .collect();
        sha256_bytes(json!([self.query, each]).to_string().as_bytes())
    }
}

/// モデルの性質か計画の `selection` の 1 件が、`potential` か `facts` で無界の証明を主張するか。
pub fn claims_proof(owner: &Value) -> bool {
    uses_certificate(owner) || is_unbounded_kind(&owner["facts"])
}

/// モデルの性質が、証明の素材を使うか。
/// `facts` の `certificate` が読めないときも使うとみなす（素材の申告を消して照合を逃れさせない）。
pub fn uses_certificate(property: &Value) -> bool {
    property.get("potential").is_some()
        || property
            .get("facts")
            .is_some_and(|f| f["certificate"] != "none")
}

/// 素材の申告を読めない性質なら、その直し方。主張とみなすのは、素材を使うつもりの性質とは限らない。
pub fn unreadable_certificate(property: &Value) -> Option<&'static str> {
    let facts = property.get("facts")?;
    (!facts["certificate"].is_string()).then_some(
        "facts の certificate が無いか文字列でなく、証明の素材を使うか決まらない（使う素材を certificate に書く。素材が無ければ none と書く）",
    )
}

/// `inventory_property_ids` の集合。無い・空・文字列でない要素があるなら `None`。
pub fn inventory_property_ids(owner: &Value) -> Option<BTreeSet<String>> {
    let ids: Option<BTreeSet<String>> = owner["inventory_property_ids"]
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(String::from))
        .collect();
    ids.filter(|s| !s.is_empty())
}

/// 義務に入らないが、モデルの契約にある `state_machine` の欄。
const OTHER_MACHINE_FIELDS: [&str; 3] = ["events", "forbidden", "uncovered"];
/// 同じく `transitions[]` の欄。
const OTHER_TRANSITION_FIELDS: [&str; 1] = ["event"];

#[derive(Deserialize)]
pub(crate) struct StateMachine {
    pub(crate) states: Vec<String>,
    pub(crate) initial: String,
    pub(crate) variables: Vec<Symbol>,
    pub(crate) inputs: Vec<Symbol>,
    pub(crate) initial_condition: String,
    pub(crate) transitions: Vec<Transition>,
    #[serde(flatten)]
    others: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Symbol {
    pub(crate) id: String,
    sort: String,
}

#[derive(Deserialize)]
pub(crate) struct Transition {
    id: String,
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) guard: String,
    pub(crate) updates: Vec<Update>,
    #[serde(flatten)]
    others: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Update {
    pub(crate) var: String,
    pub(crate) term: String,
}

fn atom(text: impl Into<String>) -> SExpr {
    SExpr::Atom(text.into())
}

fn apply(op: &str, args: impl IntoIterator<Item = SExpr>) -> SExpr {
    SExpr::List(std::iter::once(atom(op)).chain(args).collect())
}

pub(crate) fn integer(n: i128) -> SExpr {
    let digits = atom(n.unsigned_abs().to_string());
    if n < 0 { apply("-", [digits]) } else { digits }
}

pub(crate) fn text_of(node: &SExpr) -> String {
    match node {
        SExpr::Atom(a) => a.clone(),
        SExpr::List(items) => {
            let items: Vec<String> = items.iter().map(text_of).collect();
            format!("({})", items.join(" "))
        }
    }
}

/// 全ての更新を同時に代入する。
fn substitute(node: &SExpr, updates: &BTreeMap<&str, SExpr>) -> SExpr {
    match node {
        SExpr::Atom(a) => updates.get(a.as_str()).unwrap_or(node).clone(),
        SExpr::List(items) => SExpr::List(items.iter().map(|i| substitute(i, updates)).collect()),
    }
}

pub(crate) fn parse_one(text: &str) -> Result<SExpr, String> {
    // `|5|` は記号だが、解析した木では整数の 5 と区別できない
    if strip_comments(text).contains('|') {
        return Err("|…| の名前は使えない".to_string());
    }
    let mut forms = parse_forms(text)?;
    match (forms.pop(), forms.is_empty()) {
        (Some(form), true) => Ok(form.node),
        _ => Err("式がちょうど 1 つでない".to_string()),
    }
}

/// 演算子と引数。
pub(crate) fn application(node: &SExpr) -> Option<(&str, &[SExpr])> {
    match node {
        SExpr::List(items) => match items.split_first()? {
            (SExpr::Atom(op), args) => Some((op, args)),
            _ => None,
        },
        SExpr::Atom(_) => None,
    }
}

/// 線形の整数の項であることを確かめ、変数も入力も含まない定数かを返す。
fn check_term(node: &SExpr, symbols: &BTreeSet<&str>) -> Result<bool, String> {
    if let SExpr::Atom(a) = node {
        return if !a.is_empty() && a.bytes().all(|b| b.is_ascii_digit()) {
            Ok(true)
        } else if symbols.contains(a.as_str()) {
            Ok(false)
        } else {
            Err(format!(
                "{a} は、ここで使える変数・入力でも 0 以上の整数の字面でもない"
            ))
        };
    }
    let unsupported = || format!("{} は対象の形の項でない", text_of(node));
    let (op, args) = application(node).ok_or_else(unsupported)?;
    let enough = match op {
        "+" | "*" => args.len() >= 2,
        "-" => !args.is_empty(),
        _ => false,
    };
    if !enough {
        return Err(unsupported());
    }
    let mut varying = 0;
    for arg in args {
        if !check_term(arg, symbols)? {
            varying += 1;
        }
    }
    if op == "*" && varying > 1 {
        return Err(format!("{} は定数でない因子を 2 つ以上持つ", text_of(node)));
    }
    Ok(varying == 0)
}

fn check_comparison(node: &SExpr, ops: &[&str], symbols: &BTreeSet<&str>) -> Result<(), String> {
    match application(node) {
        Some((op, [left, right])) if ops.contains(&op) => {
            check_term(left, symbols)?;
            check_term(right, symbols)?;
            Ok(())
        }
        _ => Err(format!(
            "{} は 2 引数の {} の比較でない",
            text_of(node),
            ops.join("・")
        )),
    }
}

fn check_condition(node: &SExpr, symbols: &BTreeSet<&str>) -> Result<(), String> {
    match application(node) {
        None if *node == atom("true") => Ok(()),
        Some(("and", args)) if !args.is_empty() => {
            args.iter().try_for_each(|a| check_condition(a, symbols))
        }
        _ => check_comparison(node, &["<=", "<", ">=", ">", "="], symbols),
    }
}

fn repeated<'a>(ids: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = BTreeSet::new();
    ids.into_iter().filter(|id| !seen.insert(*id)).collect()
}

/// 拒む理由を溜めながら読む。
#[derive(Default)]
struct Reader {
    problems: Vec<String>,
}

impl Reader {
    fn require(&mut self, holds: bool, problem: impl FnOnce() -> String) {
        if !holds {
            self.problems.push(problem());
        }
    }

    fn shape<T: DeserializeOwned>(&mut self, value: &Value, at: &str) -> Option<T> {
        serde_json::from_value(value.clone())
            .map_err(|e| self.problems.push(format!("{at}: {e}")))
            .ok()
    }

    /// `check` を通る式。拒んだときは理由を残し、呼び出し側が `problems` を見て捨てる仮の式を返す。
    fn expression(
        &mut self,
        at: &str,
        text: &str,
        check: impl FnOnce(&SExpr) -> Result<(), String>,
    ) -> SExpr {
        parse_one(text)
            .and_then(|node| check(&node).map(|()| node))
            .unwrap_or_else(|e| {
                self.problems.push(format!("{at}: {e}"));
                atom("true")
            })
    }

    /// 義務に入らないまま捨てる欄に、モデルの動きが書かれていないこと。
    fn closed_fields(&mut self, machine: &StateMachine) {
        let mut close = |at: &str, others: &BTreeMap<String, Value>, known: &[&str]| {
            for field in others.keys().filter(|f| !known.contains(&f.as_str())) {
                self.problems
                    .push(format!("{at} の欄 {field} は義務に入らないので使えない"));
            }
        };
        close("state_machine", &machine.others, &OTHER_MACHINE_FIELDS);
        for t in &machine.transitions {
            let at = format!("遷移 {}", t.id);
            close(&at, &t.others, &OTHER_TRANSITION_FIELDS);
        }
    }

    fn symbols(&mut self, machine: &StateMachine) {
        let all = || machine.variables.iter().chain(&machine.inputs);
        for id in repeated(all().map(|s| s.id.as_str())) {
            self.problems.push(format!("変数・入力 {id} が重なる"));
        }
        for symbol in all() {
            let id = &symbol.id;
            let plain = !id.starts_with(|c: char| c.is_ascii_digit())
                && !id.is_empty()
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            self.require(plain && !is_reserved(id) && id != CLAUSE, || {
                format!("変数・入力 {id:?} は使える名前でない（英数字と _ だけで、予約語と {CLAUSE} を除く）")
            });
            self.require(symbol.sort == "Int", || {
                format!("変数・入力 {id} の sort が Int でない")
            });
        }
    }

    fn machine_references(&mut self, machine: &StateMachine) {
        for s in repeated(machine.states.iter().map(String::as_str)) {
            self.problems.push(format!("状態 {s} が重なる"));
        }
        for t in repeated(machine.transitions.iter().map(|t| t.id.as_str())) {
            self.problems.push(format!("遷移の id {t} が重なる"));
        }
        self.require(machine.states.contains(&machine.initial), || {
            format!("初期状態 {} が states に無い", machine.initial)
        });
        for t in &machine.transitions {
            for (end, state) in [("from", &t.from), ("to", &t.to)] {
                self.require(machine.states.contains(state), || {
                    format!("遷移 {} の {end} {state} が states に無い", t.id)
                });
            }
            for var in repeated(t.updates.iter().map(|u| u.var.as_str())) {
                self.problems
                    .push(format!("遷移 {} が変数 {var} を 2 回更新する", t.id));
            }
            for u in &t.updates {
                self.require(machine.variables.iter().any(|v| v.id == u.var), || {
                    format!("遷移 {} の更新先 {} が variables に無い", t.id, u.var)
                });
            }
        }
    }

    /// 契約の最上位の一覧 `key` が空でなければ、`state_machine` と同じ id（`own`）を持つこと。
    /// 片方だけにある遷移は、義務が作られないまま残る。
    fn top_level(&mut self, key: &str, listed: Option<Vec<&str>>, mut own: Vec<&str>) {
        let same = listed.is_some_and(|mut ids| {
            ids.sort_unstable();
            own.sort_unstable();
            ids.is_empty() || ids == own
        });
        self.require(same, || {
            format!("最上位の {key} が空でなく、state_machine の {key} と一致しない")
        });
    }

    fn candidate_references(&mut self, proof: &PotentialProof, machine: &StateMachine) {
        let mut covered: Vec<&str> = proof.offsets.iter().map(|o| o.state.as_str()).collect();
        let mut states: Vec<&str> = machine.states.iter().map(String::as_str).collect();
        covered.sort_unstable();
        states.sort_unstable();
        self.require(covered == states, || {
            "potential.offsets が states の全てにちょうど 1 つずつでない".to_string()
        });
        for v in &proof.non_negative {
            self.require(machine.variables.iter().any(|x| x.id == *v), || {
                format!("potential.non_negative の {v} が variables に無い")
            });
        }
    }
}

/// `payload`（モデルの契約の payload）の遷移と、`property` の `potential` から義務を作る。
/// 作れなければ、その理由を全て返す。
pub fn build(payload: &Value, property: &Value) -> Result<Obligations, Vec<String>> {
    let mut reader = Reader::default();
    let machine: Option<StateMachine> = reader.shape(&payload["state_machine"], "state_machine");
    let proof: Option<PotentialProof> = reader.shape(&property["potential"], "potential");
    let (Some(machine), Some(proof)) = (machine, proof) else {
        return Err(reader.problems);
    };
    reader.closed_fields(&machine);
    reader.symbols(&machine);
    reader.machine_references(&machine);
    // id を読めない要素が 1 つでもあれば None になり、一致とみなさない
    let states = payload["states"].as_array();
    let states = states.and_then(|a| a.iter().map(Value::as_str).collect());
    let own = machine.states.iter().map(String::as_str).collect();
    reader.top_level("states", states, own);
    let transitions = payload["transitions"].as_array();
    let transitions = transitions.and_then(|a| a.iter().map(|t| t["id"].as_str()).collect());
    let own = machine.transitions.iter().map(|t| t.id.as_str()).collect();
    reader.top_level("transitions", transitions, own);
    reader.candidate_references(&proof, &machine);

    let variables: BTreeSet<&str> = machine.variables.iter().map(|v| v.id.as_str()).collect();
    let mut with_inputs = variables.clone();
    with_inputs.extend(machine.inputs.iter().map(|i| i.id.as_str()));

    let initial = reader.expression("initial_condition", &machine.initial_condition, |n| {
        check_condition(n, &variables)
    });
    let bound = reader.expression("potential.bound", &proof.bound, |n| {
        check_comparison(n, &["<=", "<", ">=", ">"], &variables)
    });
    let inequality = reader.expression("potential.inequality", &proof.inequality, |n| {
        check_comparison(n, &["<="], &variables)
    });
    let mut steps = Vec::new();
    for t in &machine.transitions {
        let guard = reader.expression(&format!("遷移 {} の guard", t.id), &t.guard, |n| {
            check_condition(n, &with_inputs)
        });
        let mut updates = BTreeMap::new();
        for u in &t.updates {
            let at = format!("遷移 {} の {} の term", t.id, u.var);
            let term = reader.expression(&at, &u.term, |n| check_term(n, &with_inputs).map(drop));
            updates.insert(u.var.as_str(), term);
        }
        steps.push((t, guard, updates));
    }
    let Some(("<=", [left, right])) = application(&inequality) else {
        return Err(reader.problems);
    };
    if !reader.problems.is_empty() {
        return Err(reader.problems);
    }

    let invariants: BTreeMap<&str, SExpr> = proof
        .offsets
        .iter()
        .map(|o| {
            let shifted = apply("+", [left.clone(), integer(i128::from(o.offset))]);
            let signs = proof
                .non_negative
                .iter()
                .map(|v| apply(">=", [atom(v), integer(0)]));
            let parts = std::iter::once(apply("<=", [shifted, right.clone()])).chain(signs);
            (o.state.as_str(), apply("and", parts))
        })
        .collect();
    let mut goals = vec![(
        "init".to_string(),
        initial,
        invariants[machine.initial.as_str()].clone(),
    )];
    for (t, guard, updates) in steps {
        goals.push((
            format!("tr:{}", t.id),
            apply("and", [invariants[t.from.as_str()].clone(), guard]),
            substitute(&invariants[t.to.as_str()], &updates),
        ));
    }
    for s in &machine.states {
        let premise = invariants[s.as_str()].clone();
        goals.push((format!("bound:{s}"), premise, bound.clone()));
    }

    let declarations: String = machine
        .variables
        .iter()
        .chain(&machine.inputs)
        .map(|s| format!("(declare-const {} Int)\n", s.id))
        .collect();
    let ask = |assertion: &str| format!("{declarations}(assert {assertion})\n(check-sat)\n");
    let mut violations = String::new();
    let mut each = Vec::new();
    for (name, premise, conclusion) in goals {
        let premise_query = ask(&text_of(&premise));
        let violation = text_of(&apply("and", [premise, apply("not", [conclusion])]));
        violations.push_str(&format!("\n  {violation}"));
        each.push(Obligation {
            name,
            premise_query,
            violation_query: ask(&violation),
        });
    }
    Ok(Obligations {
        query: ask(&format!("(! (or{violations}) :named {CLAUSE})")),
        each,
    })
}
