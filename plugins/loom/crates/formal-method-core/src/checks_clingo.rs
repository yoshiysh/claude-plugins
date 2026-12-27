//! `asp` のモデルの入力の形（設計「clingo の実行」の「入力」）。
//! `check-model` と、流す前の `run-checks` が今の本文で照らす。
//!
//! 受けるのは事実と規則だけ。計算と引数の中の括弧が無く、否定を通って自分に戻る規則も無いので、必ず止まり、答えはちょうど 1 つになる。

use crate::checks_common::{ascii_source, property_defects, query_text};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// 違反の例を足すかどうかを選ぶ述語の名前。
pub const EXAMPLE_CHOICE: &str = "loom_example";
const NUMBER_MAX_DIGITS: usize = 9;

/// 契約を満たした入力。
#[derive(Debug, Clone)]
pub struct Target {
    pub violation: String,
    /// clingo に渡す本文。
    pub text: String,
}

struct Atom<'a> {
    name: &'a str,
    args: Vec<&'a str>,
}

impl Atom<'_> {
    /// 引数の数が違えば、clingo では別の述語になる。
    fn signature(&self) -> (&str, usize) {
        (self.name, self.args.len())
    }
}

enum Condition<'a> {
    Holds { negated: bool, atom: Atom<'a> },
    Comparison,
}

/// 条件の無い規則が事実。
struct Rule<'a> {
    head: Atom<'a>,
    conditions: Vec<Condition<'a>>,
}

impl Rule<'_> {
    fn is_fact(&self) -> bool {
        self.conditions.is_empty()
    }
}

fn blank_comments(source: &str) -> Result<String, String> {
    let mut out = String::with_capacity(source.len());
    for line in source.split_inclusive('\n') {
        let Some((code, comment)) = line.split_once('%') else {
            out.push_str(line);
            continue;
        };
        if comment.starts_with('*') {
            return Err("%* … *% のコメントは使えない".to_string());
        }
        out.push_str(code);
        out.push(' ');
        out.extend(comment.chars().map(|c| if c == '\n' { c } else { ' ' }));
    }
    Ok(out)
}

fn in_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// 語（英数字と `_` の並び）と、`:-`・`!=`・1 文字の記号。
fn tokenize(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut rest = text.trim_start();
    while let Some(first) = rest.chars().next() {
        let len = if in_word(first) {
            rest.find(|c| !in_word(c)).unwrap_or(rest.len())
        } else if rest.starts_with(":-") || rest.starts_with("!=") {
            2
        } else {
            first.len_utf8()
        };
        let (token, after) = rest.split_at(len);
        tokens.push(token);
        rest = after.trim_start();
    }
    tokens
}

/// 述語か定数の名前。
fn is_name(token: &str) -> bool {
    token.starts_with(|c: char| c.is_ascii_lowercase())
        && token.chars().all(in_word)
        && token != "not"
        && token != EXAMPLE_CHOICE
}

fn is_variable(token: &str) -> bool {
    token == "_" || token.starts_with(|c: char| c.is_ascii_uppercase())
}

fn is_number(token: &str) -> bool {
    token.chars().all(|c| c.is_ascii_digit())
        && token.len() <= NUMBER_MAX_DIGITS
        && (token == "0" || !token.starts_with('0'))
}

struct Parser<'a> {
    tokens: Vec<&'a str>,
    at: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> &'a str {
        self.tokens.get(self.at).copied().unwrap_or("本文の終わり")
    }

    fn take(&mut self, token: &str) -> bool {
        let found = self.peek() == token;
        self.at += usize::from(found);
        found
    }

    fn take_if(&mut self, want: &str, accepts: fn(&str) -> bool) -> Result<&'a str, String> {
        let token = self.peek();
        if !accepts(token) {
            return Err(self.expected(want));
        }
        self.at += 1;
        Ok(token)
    }

    fn expected(&self, want: &str) -> String {
        let before = self.tokens[self.at.saturating_sub(5)..self.at].join(" ");
        format!("「{before}」の後の {} の所に、{want}が要る", self.peek())
    }

    fn term(&mut self) -> Result<&'a str, String> {
        self.take_if("変数・_・定数・9 桁以下の数のどれか", |t| {
            is_variable(t) || is_name(t) || is_number(t)
        })
    }

    fn atom(&mut self) -> Result<Atom<'a>, String> {
        let name = self.take_if("述語（小文字で始まる名前）", is_name)?;
        let mut args = Vec::new();
        if self.take("(") {
            args.push(self.term()?);
            while self.take(",") {
                args.push(self.term()?);
            }
            if !self.take(")") {
                return Err(self.expected(" , か ) "));
            }
        }
        Ok(Atom { name, args })
    }

    fn condition(&mut self) -> Result<Condition<'a>, String> {
        if matches!(self.tokens.get(self.at + 1), Some(&("=" | "!="))) {
            self.term()?;
            self.at += 1;
            self.term()?;
            return Ok(Condition::Comparison);
        }
        Ok(Condition::Holds {
            negated: self.take("not"),
            atom: self.atom()?,
        })
    }

    fn rule(&mut self) -> Result<Rule<'a>, String> {
        let head = self.atom()?;
        let mut conditions = Vec::new();
        if self.take(":-") {
            conditions.push(self.condition()?);
            while self.take(",") {
                conditions.push(self.condition()?);
            }
        }
        if !self.take(".") {
            return Err(self.expected("文の終わりの . "));
        }
        Ok(Rule { head, conditions })
    }
}

/// コメントを除いた本文の、全ての文。
fn parse(text: &str) -> Result<Vec<Rule<'_>>, String> {
    let mut parser = Parser {
        tokens: tokenize(text),
        at: 0,
    };
    let mut rules = Vec::new();
    while parser.at < parser.tokens.len() {
        rules.push(parser.rule()?);
    }
    Ok(rules)
}

/// 否定を通って自分に戻る述語の名前。
fn negated_cycle<'a>(rules: &[Rule<'a>]) -> Option<&'a str> {
    let mut uses: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut negations = BTreeSet::new();
    for rule in rules {
        for condition in &rule.conditions {
            if let Condition::Holds { negated, atom } = condition {
                uses.entry(rule.head.name).or_default().insert(atom.name);
                if *negated {
                    negations.insert((rule.head.name, atom.name));
                }
            }
        }
    }
    let reaches = |from: &str, to: &str| {
        let mut seen = BTreeSet::from([from]);
        let mut left = vec![from];
        while let Some(name) = left.pop() {
            if name == to {
                return true;
            }
            left.extend(
                uses.get(name)
                    .into_iter()
                    .flatten()
                    .filter(|n| seen.insert(n)),
            );
        }
        false
    };
    let mut negations = negations.into_iter();
    negations
        .find(|(head, denied)| reaches(denied, head))
        .map(|(head, _)| head)
}

/// 違反の例を読み、足す規則にする。使えるのは、本文が事実として持ち、規則で導かない述語だけ。
fn example_rules(example: &str, rules: &[Rule]) -> Result<String, String> {
    let example = ascii_source(example, blank_comments)?;
    let facts = parse(&example)?;
    if facts.is_empty() {
        return Err("事実が無い".to_string());
    }
    let mut added = String::new();
    for fact in &facts {
        let (name, arity) = fact.head.signature();
        if !fact.is_fact() || fact.head.args.iter().any(|a| is_variable(a)) {
            return Err(format!("{name} の文が、変数を含まない事実でない"));
        }
        let mut own = rules
            .iter()
            .filter(|r| r.head.signature() == (name, arity))
            .peekable();
        if own.peek().is_none() || own.any(|r| !r.is_fact()) {
            return Err(format!(
                "引数 {arity} 個の {name} は、本文に事実が無いか、条件つきの規則の頭にある"
            ));
        }
        let args = fact.head.args.join(",");
        let atom = if arity == 0 {
            name.to_string()
        } else {
            format!("{name}({args})")
        };
        added.push_str(&format!("{atom} :- {EXAMPLE_CHOICE}.\n"));
    }
    Ok(added)
}

/// 本文を照らし、流す本文を作る。
fn read(
    source: &str,
    violation: &str,
    example: &str,
) -> Result<Target, Vec<(&'static str, String)>> {
    let form = |text: String| vec![("clingo-form", text)];
    let text = ascii_source(source, blank_comments).map_err(form)?;
    let rules = parse(&text).map_err(form)?;

    let mut problems = Vec::new();
    if let Some(name) = negated_cycle(&rules) {
        let text = format!("{name} が、not を通って自分に戻る（答えが 1 つに決まらない）");
        problems.push(("clingo-negation", text));
    }
    let own: Vec<&Rule> = rules.iter().filter(|r| r.head.name == violation).collect();
    let arity = match own[..] {
        [rule] if !rule.is_fact() => Some(rule.head.args.len()),
        _ => None,
    };
    if arity.is_none() {
        problems.push((
            "clingo-violation",
            format!("{violation} を頭に持つ文が、条件を持つ規則ちょうど 1 つでない"),
        ));
    }
    let added = example_rules(example, &rules)
        .map_err(|e| problems.push(("clingo-example", format!("違反の例: {e}"))));
    let (Some(arity), Ok(added), true) = (arity, added, problems.is_empty()) else {
        return Err(problems);
    };
    Ok(Target {
        violation: violation.to_string(),
        text: format!(
            "{text}\n{{ {EXAMPLE_CHOICE} }}.\n{added}#show {violation}/{arity}.\n#show {EXAMPLE_CHOICE}/0.\n"
        ),
    })
}

/// 1 つの性質の asp モデルを照らす。欠陥が無ければ、実行に使う値を返す。
pub fn check_property(
    pid: &str,
    p: &Value,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<Target> {
    let mut bad = property_defects(pid, out);
    let violation = p["clingo_violation"].as_str().filter(|n| is_name(n));
    if violation.is_none() {
        let text =
            " clingo_violation が無い、または述語の名前（小文字で始まる ASCII の英数字と _）でない";
        bad("clingo-name", text.to_string());
    }
    let example = p["clingo_example"].as_str();
    if example.is_none() {
        bad("clingo-example", " clingo_example が無い".to_string());
    }
    let source = query_text(p, ".lp", files);
    if source.is_none() {
        let text = " query_ref が .lp でない、またはその本文が無い".to_string();
        bad("clingo-query", text);
    }
    match read(source?, violation?, example?) {
        Ok(target) => Some(target),
        Err(problems) => {
            for (key, text) in problems {
                bad(key, format!("本文: {text}"));
            }
            None
        }
    }
}
