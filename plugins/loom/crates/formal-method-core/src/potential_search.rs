//! 線形のポテンシャルの候補を z3 で探す（#477、`find-potential`）。
//! 返すのは候補か、候補が無い理由だけで、合否は決めない。

use crate::adapter_z3::Z3Adapter;
use crate::error::InputError;
use crate::obligations::{self, StateMachine, application, parse_one};
use crate::process::run_process;
use crate::sexpr::SExpr;
use crate::solver::{ExecutionOutcome, ExecutionSpec, SolverAdapter};
use crate::types;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const TIME_LIMIT_MAX_S: u64 = 60;
/// z3 が自分の上限（`-T:`）で止まるのを待つ余裕。版の確認の時間もここに入る。
const STOP_MARGIN: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FindPotentialInput {
    model: Map<String, Value>,
    bound: String,
    #[serde(default)]
    time_limit_seconds: Option<u64>,
    #[serde(default)]
    executable_override: Option<String>,
}

/// 候補が無い理由。
struct NotFound {
    reason: &'static str,
    detail: String,
}

fn not_found(reason: &'static str, detail: impl Into<String>) -> NotFound {
    NotFound {
        reason,
        detail: detail.into(),
    }
}

fn no_answer(detail: impl Into<String>) -> NotFound {
    not_found("no-answer", detail)
}

pub fn run(input: Value) -> Result<Value, InputError> {
    let input: FindPotentialInput = types::parse(input)?;
    let limit = input.time_limit_seconds.unwrap_or(TIME_LIMIT_MAX_S);
    if !(1..=TIME_LIMIT_MAX_S).contains(&limit) {
        return Err(InputError::new(format!(
            "time_limit_seconds が 1〜{TIME_LIMIT_MAX_S} でない: {limit}"
        )));
    }
    let executable = input.executable_override.as_deref().map(Path::new);
    let model = Value::Object(input.model);
    Ok(match search(&model, &input.bound, limit, executable) {
        Ok(potential) => json!({
            "potential": potential,
            "reason": null,
            "detail": "候補が見つかった。証明になっているかは確かめていない",
        }),
        Err(e) => json!({ "potential": null, "reason": e.reason, "detail": e.detail }),
    })
}

fn search(
    model: &Value,
    bound: &str,
    limit: u64,
    executable: Option<&Path>,
) -> Result<Value, NotFound> {
    let deadline = Instant::now() + Duration::from_secs(limit) + STOP_MARGIN;
    let machine = supported_machine(model, bound)?;
    let query = search_query(&machine, bound).ok_or_else(|| {
        not_found(
            "unsupported-form",
            "モデルか上界の係数が大きすぎて計算できない",
        )
    })?;
    let tool = Z3Adapter
        .prepare(executable)
        .map_err(|e| not_found("tool-unavailable", e))?;
    let spec = ExecutionSpec {
        execution_id: "find-potential".to_string(),
        kind: "potential".to_string(),
        query,
        with_model: true,
        expected: "sat".to_string(),
        tool_time_limit_seconds: limit,
        deadline: Some(deadline),
        job: None,
    };
    let abort = Arc::new(AtomicBool::new(false));
    let outcome = run_process(&tool.executable, &spec, &Z3Adapter, &abort);
    let values = model_values(&outcome, &spec.query)?;
    let potential = candidate(&machine, bound, &values)
        .ok_or_else(|| no_answer("z3 の返した係数を整数の候補に直せない"))?;
    obligations::build(model, &json!({ "potential": potential })).map_err(|problems| {
        no_answer(format!(
            "見つけた候補から義務を作れない: {}",
            problems.join("。")
        ))
    })?;
    Ok(potential)
}

/// 受ける形の規則は `obligations::build` が持つので、仮の候補を渡して確かめる。
fn supported_machine(model: &Value, bound: &str) -> Result<StateMachine, NotFound> {
    let machine = &model["state_machine"];
    let states = machine["states"].as_array().map_or(&[][..], Vec::as_slice);
    let offsets: Vec<Value> = states
        .iter()
        .map(|s| json!({ "state": s, "offset": 0 }))
        .collect();
    let placeholder = json!({ "potential": { "bound": bound, "inequality": "(<= 0 0)",
        "offsets": offsets, "non_negative": [] } });
    obligations::build(model, &placeholder)
        .map_err(|problems| not_found("unsupported-form", problems.join("。")))?;
    serde_json::from_value(machine.clone())
        .map_err(|e| not_found("unsupported-form", format!("state_machine: {e}")))
}

// ---- 線形の式 ----

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Column {
    Variable(usize),
    Input(usize),
    Constant,
}

/// 列ごとの係数。0 の列は持たない。
type Linear = BTreeMap<Column, i128>;

/// `a + factor * b`。桁があふれたら `None`。
fn add_scaled(mut a: Linear, b: &Linear, factor: i128) -> Option<Linear> {
    for (column, n) in b {
        let entry = a.entry(*column).or_insert(0);
        *entry = entry.checked_add(n.checked_mul(factor)?)?;
    }
    a.retain(|_, n| *n != 0);
    Some(a)
}

/// `build` を通った項の線形式。桁があふれたら `None`。
fn linear(node: &SExpr, columns: &BTreeMap<&str, Column>) -> Option<Linear> {
    if let SExpr::Atom(a) = node {
        let (column, n) = match columns.get(a.as_str()) {
            Some(column) => (*column, 1),
            None => (Column::Constant, a.parse().ok()?),
        };
        return add_scaled(Linear::new(), &Linear::from([(column, n)]), 1);
    }
    let (op, args) = application(node)?;
    let mut terms = args.iter().map(|a| linear(a, columns));
    let first = terms.next()??;
    match op {
        "-" if args.len() == 1 => add_scaled(Linear::new(), &first, -1),
        "+" => terms.try_fold(first, |sum, t| add_scaled(sum, &t?, 1)),
        "-" => terms.try_fold(first, |sum, t| add_scaled(sum, &t?, -1)),
        "*" => terms.try_fold(first, |product, t| {
            let t = t?;
            match (as_constant(&product), as_constant(&t)) {
                (Some(n), _) => add_scaled(Linear::new(), &t, n),
                (_, Some(n)) => add_scaled(Linear::new(), &product, n),
                _ => None,
            }
        }),
        _ => None,
    }
}

fn as_constant(l: &Linear) -> Option<i128> {
    match l.iter().next() {
        None => Some(0),
        Some((Column::Constant, n)) => Some(*n),
        Some(_) => None,
    }
}

/// `form <= 0`、`equality` なら `form = 0`。
struct Constraint {
    form: Linear,
    equality: bool,
}

/// 条件の比較を全て `form <= 0` に直す。整数なので `a < b` は `a - b + 1 <= 0`。
fn constraints(node: &SExpr, columns: &BTreeMap<&str, Column>) -> Option<Vec<Constraint>> {
    let Some((op, args)) = application(node) else {
        return Some(Vec::new()); // true
    };
    if op == "and" {
        let parts: Option<Vec<_>> = args.iter().map(|a| constraints(a, columns)).collect();
        return Some(parts?.into_iter().flatten().collect());
    }
    let [left, right] = args else {
        return None;
    };
    let (left, right) = (linear(left, columns)?, linear(right, columns)?);
    let difference = match op {
        ">=" | ">" => add_scaled(right, &left, -1)?,
        _ => add_scaled(left, &right, -1)?,
    };
    let strict = i128::from(matches!(op, "<" | ">"));
    Some(vec![Constraint {
        form: add_scaled(difference, &Linear::from([(Column::Constant, strict)]), 1)?,
        equality: op == "=",
    }])
}

// ---- 探す query ----

/// 列ごとの、足し合わせる SMT-LIB の項。
type Symbolic = BTreeMap<Column, Vec<String>>;

fn product(n: i128, symbol: &str) -> String {
    match n {
        1 => symbol.to_string(),
        _ => format!("(* {} {symbol})", numeral(n)),
    }
}

fn numeral(n: i128) -> String {
    let digits = n.unsigned_abs();
    if n < 0 {
        format!("(- {digits})")
    } else {
        digits.to_string()
    }
}

fn sum(terms: &[String]) -> String {
    match terms {
        [] => "0".to_string(),
        [one] => one.clone(),
        _ => format!("(+ {})", terms.join(" ")),
    }
}

fn constant_form(l: &Linear) -> Symbolic {
    l.iter().map(|(c, n)| (*c, vec![numeral(*n)])).collect()
}

/// 含意の前提に使う、ある状態の不変条件。
struct Source {
    inequality: Symbolic,
    /// 不等式の乗数を 1 に決めるか。決めなければ 0 か 1 を z3 が選ぶ。
    required: bool,
}

#[derive(Default)]
struct Query {
    declarations: String,
    assertions: String,
    multipliers: usize,
}

impl Query {
    fn declare(&mut self, name: &str, sort: &str) {
        self.declarations
            .push_str(&format!("(declare-const {name} {sort})\n"));
    }

    fn require(&mut self, condition: &str) {
        self.assertions.push_str(&format!("(assert {condition})\n"));
    }

    fn multiplier(&mut self, prefix: &str, sort: &str) -> String {
        let name = format!("{prefix}{}", self.multipliers);
        self.multipliers += 1;
        self.declare(&name, sort);
        name
    }

    /// `given`（と `source`）から `goal <= 0` が出ることを、Farkas の乗数の存在として求める。
    ///
    /// goal = λ・source + Σ m・given + Σ p_v・(-v) - slack（m・p_v・slack >= 0、p_v は n_v が真のときだけ正）。
    /// λ を 0 か 1 に限るのは、未知の係数との積を避けて線形に保つため。
    /// p_v と slack は消してあり、変数の列は `goal <= 右辺`（n_v が偽なら等号）、定数の列は `goal <= 右辺` になる。
    fn implies(
        &mut self,
        goal: &Symbolic,
        given: &[Constraint],
        source: Option<&Source>,
        signs_given: bool,
        only_if: Option<&str>,
    ) {
        let mut right = Symbolic::new();
        for g in given {
            let m = self.multiplier("m", "Real");
            if !g.equality {
                self.require(&format!("(>= {m} 0)"));
            }
            for (column, n) in &g.form {
                right.entry(*column).or_default().push(product(*n, &m));
            }
        }
        if let Some(source) = source {
            let used = self.multiplier("l", "Bool");
            if source.required {
                self.require(&used);
            }
            for (column, terms) in &source.inequality {
                let term = format!("(ite {used} {} 0)", sum(terms));
                right.entry(*column).or_default().push(term);
            }
        }
        let mut columns: BTreeSet<Column> = goal.keys().chain(right.keys()).copied().collect();
        columns.insert(Column::Constant);
        let side = |s: &Symbolic, c: &Column| sum(s.get(c).map_or(&[][..], Vec::as_slice));
        let mut parts = Vec::new();
        for c in &columns {
            let (l, r) = (side(goal, c), side(&right, c));
            match c {
                Column::Constant => parts.push(format!("(<= {l} {r})")),
                Column::Variable(v) if signs_given => {
                    parts.push(format!("(<= {l} {r}) (or n{v} (= {l} {r}))"));
                }
                _ => parts.push(format!("(= {l} {r})")),
            }
        }
        let all = format!("(and {})", parts.join(" "));
        self.require(&match only_if {
            Some(condition) => format!("(=> {condition} {all})"),
            None => all,
        });
    }
}

/// 係数 `c<変数>`・状態ごとの定数 `o<状態>`・0 以上と主張するか `n<変数>` を問う query。桁があふれたら `None`。
fn search_query(machine: &StateMachine, bound: &str) -> Option<String> {
    let variables = machine.variables.iter().enumerate();
    let inputs = machine.inputs.iter().enumerate();
    let columns: BTreeMap<&str, Column> = variables
        .map(|(i, v)| (v.id.as_str(), Column::Variable(i)))
        .chain(inputs.map(|(i, v)| (v.id.as_str(), Column::Input(i))))
        .collect();
    let read = |text: &str| constraints(&parse_one(text).ok()?, &columns);
    let state = |id: &str| machine.states.iter().position(|s| s == id);
    // 変数を `updates` で置き換えた `Σ c_v・v + o_state`
    let invariant = |state: usize, updates: &BTreeMap<usize, Linear>| {
        let mut form = Symbolic::new();
        for v in 0..machine.variables.len() {
            let unchanged = Linear::from([(Column::Variable(v), 1)]);
            for (column, n) in updates.get(&v).unwrap_or(&unchanged) {
                let term = product(*n, &format!("c{v}"));
                form.entry(*column).or_default().push(term);
            }
        }
        let constant = form.entry(Column::Constant).or_default();
        constant.push(format!("o{state}"));
        form
    };
    let same = BTreeMap::new();

    let mut query = Query::default();
    for v in 0..machine.variables.len() {
        query.declare(&format!("c{v}"), "Real");
        query.declare(&format!("n{v}"), "Bool");
    }
    for s in 0..machine.states.len() {
        query.declare(&format!("o{s}"), "Real");
    }

    let given = read(&machine.initial_condition)?;
    let initial = state(&machine.initial)?;
    query.implies(&invariant(initial, &same), &given, None, false, None);
    for v in 0..machine.variables.len() {
        let negated = constant_form(&Linear::from([(Column::Variable(v), -1)]));
        query.implies(&negated, &given, None, false, Some(&format!("n{v}")));
    }

    for t in &machine.transitions {
        let given = read(&t.guard)?;
        let mut updates = BTreeMap::new();
        for u in &t.updates {
            let var = machine.variables.iter().position(|v| v.id == u.var)?;
            updates.insert(var, linear(&parse_one(&u.term).ok()?, &columns)?);
        }
        let source = Source {
            inequality: invariant(state(&t.from)?, &same),
            required: false,
        };
        let goal = invariant(state(&t.to)?, &updates);
        query.implies(&goal, &given, Some(&source), true, None);
        for (v, term) in &updates {
            let negated = constant_form(&add_scaled(Linear::new(), term, -1)?);
            query.implies(&negated, &given, None, true, Some(&format!("n{v}")));
        }
    }

    let bounds = read(bound)?;
    for s in 0..machine.states.len() {
        let source = Source {
            inequality: invariant(s, &same),
            required: true,
        };
        for b in &bounds {
            query.implies(&constant_form(&b.form), &[], Some(&source), true, None);
        }
    }
    let Query {
        declarations,
        assertions,
        ..
    } = query;
    Some(format!("{declarations}{assertions}(check-sat)\n"))
}

// ---- 答え ----

/// z3 の答えから、値の決まった記号とその値の字面を読む。
fn model_values(
    outcome: &ExecutionOutcome,
    query: &str,
) -> Result<BTreeMap<String, String>, NotFound> {
    let time_limit = || not_found("time-limit", "時間の上限までに答えが出なかった");
    // メモリの超過で止めた実行にも時間切れの印が付きうるので、先に見る
    if outcome.stats.memory_limit_hit.is_some() {
        return Err(no_answer("z3 がメモリの上限を超えた"));
    }
    if let Some(e) = &outcome.start_failure {
        return Err(not_found("tool-unavailable", e));
    }
    if outcome.end.time_limit_hit.is_some() || outcome.not_started_reason == Some("deadline") {
        return Err(time_limit());
    }
    match outcome.end.tool_result.as_str() {
        "満たす" => {}
        "反する" => {
            return Err(not_found(
                "no-candidate",
                "この探し方では候補が見つからない。上界が偽という意味ではない",
            ));
        }
        "判定できない" => return Err(no_answer("z3 が unknown と答えた")),
        _ => return Err(no_answer("z3 が答えを出さずに終わったか、出力を読めない")),
    }
    // sat の後、モデルを書き終える前に止めた
    if outcome.model_cut == "stopped_after_answer" {
        return Err(time_limit());
    }
    let stdout = String::from_utf8_lossy(&outcome.stdout);
    let (_, model) = Z3Adapter
        .split_answer(&stdout)
        .ok_or_else(|| no_answer("z3 の答えを読めない"))?;
    let witness = Z3Adapter.read_witness(&model, query).map_err(no_answer)?;
    let values = witness.asserts.into_iter().map(|a| (a.symbol, a.term));
    Ok(values.collect())
}

/// 約分した分数。分母は正。
#[derive(Clone, Copy)]
struct Fraction {
    numerator: i128,
    denominator: i128,
}

fn gcd(a: i128, b: i128) -> i128 {
    if b == 0 { a } else { gcd(b, a % b) }
}

impl Fraction {
    fn new(numerator: i128, denominator: i128) -> Option<Self> {
        let divisor = gcd(numerator.checked_abs()?, denominator.checked_abs()?);
        if denominator == 0 {
            return None;
        }
        let divisor = divisor * denominator.signum();
        Some(Self {
            numerator: numerator / divisor,
            denominator: denominator / divisor,
        })
    }

    /// `1.0`・`(- 0.5)`・`(/ 1.0 2.0)` などの字面。
    fn read(node: &SExpr) -> Option<Self> {
        if let SExpr::Atom(a) = node {
            let (whole, decimals) = a.split_once('.').unwrap_or((a, ""));
            let places = u32::try_from(decimals.len()).ok()?;
            let numerator = format!("{whole}{decimals}").parse().ok()?;
            return Self::new(numerator, 10i128.checked_pow(places)?);
        }
        match application(node)? {
            ("-", [x]) => {
                let x = Self::read(x)?;
                Self::new(x.numerator.checked_neg()?, x.denominator)
            }
            ("/", [x, y]) => {
                let (x, y) = (Self::read(x)?, Self::read(y)?);
                Self::new(
                    x.numerator.checked_mul(y.denominator)?,
                    x.denominator.checked_mul(y.numerator)?,
                )
            }
            _ => None,
        }
    }
}

/// 分母を払った整数の候補。桁があふれるか、値を読めなければ `None`。
fn candidate(
    machine: &StateMachine,
    bound: &str,
    values: &BTreeMap<String, String>,
) -> Option<Value> {
    // z3 のモデルに無い記号は、値が何でもよい
    let read = |name: String| match values.get(&name) {
        Some(text) => Fraction::read(&parse_one(text).ok()?),
        None => Fraction::new(0, 1),
    };
    let numbered = |prefix: &str, count: usize| -> Option<Vec<Fraction>> {
        (0..count).map(|i| read(format!("{prefix}{i}"))).collect()
    };
    let coefficients = numbered("c", machine.variables.len())?;
    let offsets = numbered("o", machine.states.len())?;
    let mut scale: i128 = 1;
    for f in coefficients.iter().chain(&offsets) {
        scale = (scale / gcd(scale, f.denominator)).checked_mul(f.denominator)?;
    }
    let scaled = |f: &Fraction| f.numerator.checked_mul(scale / f.denominator);

    let (mut left, mut right) = (Vec::new(), Vec::new());
    for (v, f) in machine.variables.iter().zip(&coefficients) {
        let n = scaled(f)?;
        if n > 0 {
            left.push(product(n, &v.id));
        } else if n < 0 {
            right.push(product(n.checked_neg()?, &v.id));
        }
    }
    let mut by_state = Vec::new();
    for (s, f) in machine.states.iter().zip(&offsets) {
        by_state.push(json!({ "state": s, "offset": i64::try_from(scaled(f)?).ok()? }));
    }
    let non_negative: Vec<&str> = machine
        .variables
        .iter()
        .enumerate()
        .filter(|(i, _)| values.get(&format!("n{i}")).is_some_and(|t| t == "true"))
        .map(|(_, v)| v.id.as_str())
        .collect();
    Some(json!({
        "bound": bound,
        "inequality": format!("(<= {} {})", sum(&left), sum(&right)),
        "offsets": by_state,
        "non_negative": non_negative,
    }))
}
