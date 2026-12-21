//! 実行してよい Isabelle の入力の文法（#432）。受理した字句だけから theory を書き直し、元のファイルは実行しない。
//!
//! 書き直した本文で引用符の外に出る語は、このファイルが持つコマンド・キーワード・証明 method・属性だけ。
//! それ以外の名前は必ず引用符で囲むので、`ML` のような語が名前の位置にあってもコマンドにならない。
//! 証明 method と属性は引用符つきの名前でも解決される（`tactic` は文字列の ML を実行する）ので、許した名前だけを受ける。
//!
//! `check-model`・`check-plan`（`checks_isabelle::check`）と `run-checks`（`adapter_isabelle::admit`）が同じ文法を使う。
//! モデルを書く側はこのファイルを読まないので、拒む文が、その位置で使える語を定数から出す。

use crate::adapter_isabelle::{CHECKER, ProofResult, Rejection};
use crate::checks_isabelle::{HOL_THEORIES, THEOREM_COMMANDS, Token, tokenize};
use crate::types::IsabelleTarget;
use std::collections::{BTreeMap, BTreeSet};

const DATATYPE: &str = "datatype";
const SPEC_COMMANDS: [&str; 5] = ["definition", "primrec", "fun", "inductive", "inductive_set"];
/// 名前の並びを終わらせる語。ここで止め、位置に合わなければ拒む。
const RESERVED: [&str; 14] = [
    DATATYPE,
    "axiomatization",
    "end",
    "where",
    "and",
    "for",
    "by",
    "apply",
    "done",
    "using",
    "unfolding",
    "sorry",
    "oops",
    "begin",
];
const ATTRIBUTES: [&str; 4] = ["simp", "intro", "elim", "dest"];
const METHODS: [&str; 17] = [
    "auto",
    "simp",
    "simp_all",
    "blast",
    "fast",
    "force",
    "fastforce",
    "arith",
    "linarith",
    "presburger",
    "metis",
    "induct",
    "induction",
    "cases",
    "rule",
    "intro",
    "assumption",
];
const MODIFIERS: [&str; 11] = [
    "rule",
    "arbitrary",
    "simp",
    "add",
    "del",
    "only",
    "intro",
    "elim",
    "dest",
    "split",
    "cong",
];
const MAX_METHOD_DEPTH: usize = 32;
const TERM_HINT: &str = "引用符で囲み、記号は `\\<in>` のように ASCII で書く";
const PROOF_HINT: &str = "`by` か `apply … done` で書く。前に `using`・`unfolding` を置ける。Isar の `proof … qed` は使えない";

fn one_of(words: &[&str]) -> String {
    format!("使えるのは {}", words.join("・"))
}

fn reserved(w: &str) -> bool {
    RESERVED.contains(&w) || SPEC_COMMANDS.contains(&w) || THEOREM_COMMANDS.contains(&w)
}

/// theory と session の名前。ファイル名・修飾名・ROOT でそのまま使える形だけ。
fn is_plain_name(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 引用符の中に置く項・型。引用を閉じる文字、cartouche、制御記号（antiquotation を含む）を持たない ASCII だけ。
fn is_plain_term(s: &str) -> bool {
    let mut rest = s;
    while let Some(c) = rest.chars().next() {
        if c == '\\' {
            let Some((symbol, after)) = rest
                .strip_prefix("\\<")
                .and_then(|r| r.split_once('>'))
                .filter(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_alphabetic()))
            else {
                return false;
            };
            if matches!(symbol, "open" | "close") {
                return false;
            }
            rest = after;
        } else if matches!(c, '"' | '`')
            || !(c.is_ascii_graphic() || matches!(c, ' ' | '\n' | '\t'))
        {
            return false;
        } else {
            rest = &rest[1..];
        }
    }
    !s.trim().is_empty()
}

/// 命題 1 つだけの statement の中身。`assumes … shows …` や複数の命題は受けない。
/// `\<And>`・`!!` は、外側にあると保存された定理では自由変数になり契約と形が変わる。
/// 項の中の位置は字句では決まらないので、どこにあっても受けない。
fn single_prop(statement: &str) -> Option<String> {
    match tokenize(statement)?.as_slice() {
        [Token::Quoted(p) | Token::Cartouche(p)]
            if is_plain_term(p) && !p.contains("\\<And>") && !p.contains("!!") =>
        {
            Some(p.clone())
        }
        _ => None,
    }
}

/// `<場所>/<名前>.thy` の名前。
pub fn theory_name(path: &str) -> Option<&str> {
    path.rsplit('/').next()?.strip_suffix(".thy")
}

/// 命題と、書き直した theory（名前 -> 本文）。
pub type Rewritten = (String, BTreeMap<String, String>);

/// 対象を文法に通し、実行する本文に書き直す。参照の照合（`checks_isabelle::check_references`）を通った対象に使う。
/// 読むのは `target.files` だけ（`files` は他のモデルの本文を含みうる）。`ROOT` の形は参照の照合が見る。
pub fn rewrite_target(
    target: &IsabelleTarget,
    files: &BTreeMap<String, String>,
) -> Result<Rewritten, Rejection> {
    let sources: BTreeMap<&str, &str> = target
        .files
        .iter()
        .filter_map(|f| Some((theory_name(&f.path)?, files.get(&f.path)?.as_str())))
        .collect();
    for name in sources.keys().copied().chain([target.session.as_str()]) {
        if !is_plain_name(name) || name == CHECKER || HOL_THEORIES.contains(&name) {
            return Err(Rejection::new(
                ProofResult::InvalidTarget,
                format!(
                    "session・theory の名前 {name} を実行に使えない（英字で始まる英数字と _ だけ。HOL と検査用の名前は不可）"
                ),
            ));
        }
    }
    let statement = single_prop(&target.statement).ok_or_else(|| {
        Rejection::new(
            ProofResult::UnsupportedSyntax,
            format!(
                "対象定理の statement が 1 つの命題でない（{TERM_HINT}。前提は `\\<Longrightarrow>` で書き、fixes / assumes / shows は使えない。`\\<And>`・`!!` は位置を問わず使えない）"
            ),
        )
    })?;
    let local: BTreeSet<&str> = sources.keys().copied().collect();
    let theories = sources
        .iter()
        .map(|(name, text)| {
            rewrite(name, text, &target.session, &local).map(|body| (name.to_string(), body))
        })
        .collect::<Result<_, _>>()?;
    Ok((statement, theories))
}

struct Writer<'a> {
    file: &'a str,
    tokens: &'a [Token],
    at: usize,
    out: String,
}

type Step = Result<(), Rejection>;

/// `<stem>.thy` を読み、受理した字句だけから書き直した本文を返す。`local` は session の theory 名。
fn rewrite(
    stem: &str,
    text: &str,
    session: &str,
    local: &BTreeSet<&str>,
) -> Result<String, Rejection> {
    let tokens = tokenize(text).ok_or_else(|| {
        Rejection::new(
            ProofResult::UnsupportedSyntax,
            format!("{stem}.thy の引用かコメントが閉じていない"),
        )
    })?;
    let mut w = Writer {
        file: stem,
        tokens: &tokens,
        at: 0,
        out: String::new(),
    };
    w.theory(session, local)?;
    Ok(w.out)
}

impl Writer<'_> {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.at)
    }

    fn word(&self) -> Option<&str> {
        match self.peek() {
            Some(Token::Word(w)) => Some(w),
            _ => None,
        }
    }

    fn is_symbol(&self, c: char) -> bool {
        self.peek() == Some(&Token::Symbol(c))
    }

    fn emit(&mut self, s: &str) {
        self.out.push_str(s);
        self.out.push(' ');
    }

    /// 合わない字句で拒む。証明の省略と公理の追加は、他の書き方と理由を分ける。
    fn reject<T>(&self, wanted: &str) -> Result<T, Rejection> {
        self.reject_with(wanted, "")
    }

    /// `hint` は、その位置で使える書き方。
    fn reject_with<T>(&self, wanted: &str, hint: &str) -> Result<T, Rejection> {
        let (code, found) = match self.peek() {
            Some(Token::Word(w)) if matches!(w.as_str(), "sorry" | "oops") => {
                (ProofResult::ProofOmitted, format!("`{w}`"))
            }
            Some(Token::Word(w)) if w == "axiomatization" => {
                (ProofResult::AxiomAdded, format!("`{w}`"))
            }
            Some(Token::Word(w)) => (ProofResult::UnsupportedSyntax, format!("`{w}`")),
            Some(Token::Quoted(q) | Token::Cartouche(q)) => {
                (ProofResult::UnsupportedSyntax, format!("引用 {q:?}"))
            }
            Some(Token::Symbol(c)) => (ProofResult::UnsupportedSyntax, format!("`{c}`")),
            None => (ProofResult::UnsupportedSyntax, "ファイルの終わり".into()),
        };
        let hint = if hint.is_empty() {
            String::new()
        } else {
            format!("（{hint}）")
        };
        Err(Rejection::new(
            code,
            format!("{}.thy: {wanted}の位置に {found} がある{hint}", self.file),
        ))
    }

    fn keyword(&mut self, w: &str) -> Step {
        if self.word() != Some(w) {
            return self.reject(&format!("`{w}` "));
        }
        self.at += 1;
        self.emit(w);
        Ok(())
    }

    fn symbol(&mut self, c: char) -> Step {
        if !self.is_symbol(c) {
            return self.reject(&format!("`{c}` "));
        }
        self.at += 1;
        self.out.push(c);
        self.out.push(' ');
        Ok(())
    }

    /// 名前。数字だけなら証明の引数の数、それ以外は引用符で囲む。
    fn name(&mut self) -> Step {
        let Some(w) = self.word().filter(|w| !reserved(w)).map(String::from) else {
            return self.reject("名前");
        };
        self.at += 1;
        if w.chars().all(|c| c.is_ascii_digit()) {
            self.emit(&w);
        } else {
            self.emit(&format!("\"{w}\""));
        }
        Ok(())
    }

    fn term(&mut self) -> Step {
        let t = match self.peek() {
            Some(Token::Quoted(t) | Token::Cartouche(t)) if is_plain_term(t) => t.clone(),
            _ => return self.reject_with("項", TERM_HINT),
        };
        self.at += 1;
        self.emit(&format!("\"{t}\""));
        Ok(())
    }

    fn type_variable(&mut self) -> Step {
        let name = match (self.peek(), self.tokens.get(self.at + 1)) {
            (Some(Token::Symbol('\'')), Some(Token::Word(w))) if is_plain_name(w) => w.clone(),
            _ => return self.reject("型変数"),
        };
        self.at += 2;
        self.emit(&format!("'{name}"));
        Ok(())
    }

    fn at_type(&self) -> bool {
        match self.peek() {
            Some(Token::Quoted(_) | Token::Cartouche(_) | Token::Symbol('\'')) => true,
            Some(Token::Word(w)) => !reserved(w),
            _ => false,
        }
    }

    fn typ(&mut self) -> Step {
        match self.peek() {
            Some(Token::Quoted(_) | Token::Cartouche(_)) => self.term(),
            Some(Token::Symbol('\'')) => self.type_variable(),
            _ => self.name(),
        }
    }

    fn attribute(&mut self) -> Step {
        self.symbol('[')?;
        let Some(a) = self
            .word()
            .filter(|w| ATTRIBUTES.contains(w))
            .map(String::from)
        else {
            return self.reject_with("属性", &one_of(&ATTRIBUTES));
        };
        self.at += 1;
        self.emit(&a);
        self.symbol(']')
    }

    fn theory(&mut self, session: &str, local: &BTreeSet<&str>) -> Step {
        self.keyword("theory")?;
        self.name()?;
        self.keyword("imports")?;
        while self.word() != Some("begin") {
            let import = match self.peek() {
                Some(Token::Word(w) | Token::Quoted(w)) => w.clone(),
                _ => return self.reject("import"),
            };
            let own = import
                .strip_prefix(session)
                .and_then(|r| r.strip_prefix('.'))
                .unwrap_or(&import);
            if !local.contains(own) && !HOL_THEORIES.contains(&import.as_str()) {
                return self.reject_with(
                    "import",
                    &format!("{} と、同じ session の theory", one_of(&HOL_THEORIES)),
                );
            }
            self.at += 1;
            self.emit(&format!("\"{own}\""));
        }
        self.keyword("begin")?;
        while self.word() != Some("end") {
            self.out.push('\n');
            match self.word() {
                Some(w) if THEOREM_COMMANDS.contains(&w) => self.theorem()?,
                Some(w) if SPEC_COMMANDS.contains(&w) => self.specification()?,
                Some(DATATYPE) => self.datatype()?,
                _ => {
                    let usable = [&SPEC_COMMANDS[..], &[DATATYPE], &THEOREM_COMMANDS[..]].concat();
                    return self.reject_with("コマンド", &one_of(&usable));
                }
            }
        }
        self.out.push('\n');
        self.keyword("end")?;
        if self.peek().is_some() {
            return self.reject("ファイルの終わり");
        }
        Ok(())
    }

    fn command(&mut self) {
        if let Some(w) = self.word().map(String::from) {
            self.at += 1;
            self.emit(&w);
        }
    }

    fn typed_names(&mut self) -> Step {
        loop {
            self.name()?;
            if self.is_symbol(':') {
                self.at += 1;
                if !self.is_symbol(':') {
                    return self.reject("`::` ");
                }
                self.at += 1;
                self.emit("::");
                self.typ()?;
            }
            if self.word() != Some("and") {
                return Ok(());
            }
            self.keyword("and")?;
        }
    }

    fn specification(&mut self) -> Step {
        self.command();
        self.typed_names()?;
        if self.word() == Some("for") {
            self.keyword("for")?;
            self.typed_names()?;
        }
        self.keyword("where")?;
        loop {
            let named = self.word().is_some();
            if named {
                self.name()?;
            }
            let attributed = self.is_symbol('[');
            if attributed {
                self.attribute()?;
            }
            if named || attributed {
                self.symbol(':')?;
            }
            self.term()?;
            if !self.is_symbol('|') {
                return Ok(());
            }
            self.symbol('|')?;
        }
    }

    fn datatype(&mut self) -> Step {
        self.command();
        if self.is_symbol('(') {
            self.symbol('(')?;
            self.type_variable()?;
            while self.is_symbol(',') {
                self.symbol(',')?;
                self.type_variable()?;
            }
            self.symbol(')')?;
        } else if self.is_symbol('\'') {
            self.type_variable()?;
        }
        self.name()?;
        self.symbol('=')?;
        loop {
            self.name()?;
            while self.at_type() {
                self.typ()?;
            }
            if !self.is_symbol('|') {
                return Ok(());
            }
            self.symbol('|')?;
        }
    }

    fn theorem(&mut self) -> Step {
        self.command();
        self.name()?;
        if self.is_symbol('[') {
            self.attribute()?;
        }
        self.symbol(':')?;
        self.term()?;
        loop {
            match self.word() {
                Some("using" | "unfolding") => {
                    self.command();
                    self.fact()?;
                    while self.word().is_some_and(|w| !reserved(w)) {
                        self.fact()?;
                    }
                }
                Some("apply") => {
                    self.command();
                    self.method()?;
                }
                Some("done") => {
                    self.command();
                    return Ok(());
                }
                Some("by") => {
                    self.command();
                    self.method()?;
                    if self.is_symbol('(') || self.word().is_some_and(|w| METHODS.contains(&w)) {
                        self.method()?;
                    }
                    return Ok(());
                }
                _ => return self.reject_with("証明", PROOF_HINT),
            }
        }
    }

    fn fact(&mut self) -> Step {
        self.name()?;
        self.selection()
    }

    /// `foo.simps(2)` の番号。
    fn selection(&mut self) -> Step {
        let numbered = matches!(
            self.tokens.get(self.at..self.at + 3),
            Some([Token::Symbol('('), Token::Word(n), Token::Symbol(')')])
                if n.chars().all(|c| c.is_ascii_digit())
        );
        if numbered {
            self.symbol('(')?;
            self.name()?;
            self.symbol(')')?;
        }
        Ok(())
    }

    fn method(&mut self) -> Step {
        if self.is_symbol('(') {
            return self.method_group(0);
        }
        self.method_name()?;
        self.repeats()
    }

    fn method_name(&mut self) -> Step {
        if !self.word().is_some_and(|w| METHODS.contains(&w)) {
            return self.reject_with("証明 method ", &one_of(&METHODS));
        }
        self.command();
        Ok(())
    }

    fn repeats(&mut self) -> Step {
        while let Some(Token::Symbol(c @ ('+' | '?'))) = self.peek() {
            let c = *c;
            self.symbol(c)?;
        }
        Ok(())
    }

    fn method_group(&mut self, depth: usize) -> Step {
        if depth > MAX_METHOD_DEPTH {
            return self.reject("浅い証明 method ");
        }
        self.symbol('(')?;
        loop {
            if self.is_symbol('(') {
                self.method_group(depth + 1)?;
            } else {
                self.method_name()?;
                self.arguments()?;
                self.repeats()?;
            }
            match self.peek() {
                Some(Token::Symbol(c @ (',' | ';' | '|'))) => {
                    let c = *c;
                    self.symbol(c)?;
                }
                _ => break,
            }
        }
        self.symbol(')')?;
        self.repeats()
    }

    fn arguments(&mut self) -> Step {
        loop {
            match self.peek() {
                Some(Token::Quoted(_) | Token::Cartouche(_)) => self.term()?,
                Some(Token::Word(w)) if w == "and" => self.keyword("and")?,
                Some(Token::Word(w)) => {
                    let strong = self.tokens.get(self.at + 1) == Some(&Token::Symbol('!'));
                    let colon = self.at + 1 + usize::from(strong);
                    if self.tokens.get(colon) != Some(&Token::Symbol(':')) {
                        self.fact()?;
                        continue;
                    }
                    if !MODIFIERS.contains(&w.as_str()) {
                        return self.reject_with("method の引数", &one_of(&MODIFIERS));
                    }
                    let modifier = format!("{w}{}:", if strong { "!" } else { "" });
                    self.at = colon + 1;
                    self.emit(&modifier);
                }
                _ => return Ok(()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(body: &str) -> Result<String, Rejection> {
        rewrite(
            "T",
            &format!("theory T imports Main begin\n{body}\nend\n"),
            "S",
            &BTreeSet::from(["T", "U"]),
        )
    }

    /// 書き直した本文で、引用符の外に出た語。
    fn bare_words(out: &str) -> Vec<String> {
        out.split('"')
            .step_by(2)
            .flat_map(|s| s.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')))
            .filter(|w| !w.is_empty())
            .map(String::from)
            .collect()
    }

    #[test]
    fn the_existing_example_is_rewritten_with_every_name_quoted() {
        let def = include_str!("../tests/fixtures/isabelle/Loom_Reach_Def.thy");
        let thm = include_str!("../tests/fixtures/isabelle/Loom_Reach.thy");
        let local = BTreeSet::from(["Loom_Reach_Def", "Loom_Reach"]);
        let out = rewrite("Loom_Reach_Def", def, "Loom_Reach", &local).unwrap();
        assert!(
            out.contains("inductive_set \"reach\" :: \"nat set\" where"),
            "{out}"
        );
        let out = rewrite("Loom_Reach", thm, "Loom_Reach", &local).unwrap();
        assert!(
            out.contains("by ( induct rule: \"reach.induct\" ) auto"),
            "{out}"
        );
        assert!(
            !bare_words(&out).contains(&"reach_even".to_string()),
            "{out}"
        );
    }

    #[test]
    fn supported_forms_are_accepted() {
        for body in [
            r#"datatype 'a tree = Leaf | Node "'a tree" 'a "'a tree""#,
            r#"datatype ('a, 'b) two = A 'a | B 'b nat"#,
            r#"fun f :: "nat \<Rightarrow> nat" where "f 0 = 0" | s: "f (Suc n) = f n""#,
            r#"primrec g :: "nat \<Rightarrow> nat" where "g 0 = 0" | "g (Suc n) = g n""#,
            r#"definition d :: nat where "d = 1""#,
            r#"inductive r for a :: nat where i [intro]: "r a a""#,
            r#"lemma a [simp]: "x = x" by simp"#,
            r#"lemma a: ‹x = x› by simp"#,
            r#"lemma a: "x = (x::nat)" apply (induct x arbitrary: y rule: nat.induct) apply (auto simp: b(2) intro!: c)+ done"#,
            r#"lemma a: "x" using b c(1) unfolding d by ((simp add: e | blast)?, assumption)"#,
        ] {
            run(body).unwrap_or_else(|e| panic!("{body}: {e:?}"));
        }
    }

    #[test]
    fn everything_else_is_rejected_with_a_distinct_reason_for_omitted_proofs_and_axioms() {
        use ProofResult::{AxiomAdded, ProofOmitted, UnsupportedSyntax};
        for (body, want) in [
            (r#"lemma a: "P" sorry"#, ProofOmitted),
            (r#"lemma a: "P" apply auto sorry"#, ProofOmitted),
            (r#"lemma a: "P" using b oops"#, ProofOmitted),
            (r#"axiomatization where a: "False""#, AxiomAdded),
            (
                r#"datatype t = A axiomatization where a: "False""#,
                AxiomAdded,
            ),
            (r#"ML ‹OS.Process.exit›"#, UnsupportedSyntax),
            (r#"ML_file "x.ML""#, UnsupportedSyntax),
            (r#"setup ‹I›"#, UnsupportedSyntax),
            (r#"oracle o = ‹I›"#, UnsupportedSyntax),
            (r#"declare [[quick_and_dirty]]"#, UnsupportedSyntax),
            (r#"locale l = assumes "False""#, UnsupportedSyntax),
            (r#"context begin"#, UnsupportedSyntax),
            (r#"notation f (infix "+" 50)"#, UnsupportedSyntax),
            (
                r#"definition f (infix "=" 50) where "f = f""#,
                UnsupportedSyntax,
            ),
            (r#"text ‹@{ML "I"}›"#, UnsupportedSyntax),
            (r#"value "1""#, UnsupportedSyntax),
            (r#"lemma a: "P" by (tactic "all_tac")"#, UnsupportedSyntax),
            (
                r#"lemma a: "P" by (simp, tactic "all_tac")"#,
                UnsupportedSyntax,
            ),
            (r#"lemma a: "P" by ("tactic" "all_tac")"#, UnsupportedSyntax),
            (r#"lemma a: "P" by eval"#, UnsupportedSyntax),
            (r#"lemma a: "P" by normalization"#, UnsupportedSyntax),
            (r#"lemma a: "P" by code_simp"#, UnsupportedSyntax),
            (r#"lemma a: "P" by (simp add: b[OF c])"#, UnsupportedSyntax),
            (r#"lemma a [OF b]: "P" by simp"#, UnsupportedSyntax),
            (
                r#"lemma a: assumes "P" shows "P" by simp"#,
                UnsupportedSyntax,
            ),
            (r#"lemma a: "\<open>x\<close>" by simp"#, UnsupportedSyntax),
            (r#"lemma a: "\<^term>x" by simp"#, UnsupportedSyntax),
            (r#"lemma a: "x \" ML" by simp"#, UnsupportedSyntax),
            (r#"lemma a: "x \\ y" by simp"#, UnsupportedSyntax),
            (r#"lemma a: "P" by simp end theory U"#, UnsupportedSyntax),
        ] {
            let e = run(body).expect_err(body);
            assert_eq!(e.result, want, "{body}: {}", e.detail);
        }
    }

    #[test]
    fn a_command_name_in_a_name_position_never_leaves_the_quotes() {
        // 位置だけは合う危険な語。拒まれなくても、引用符の外に出なければ Isabelle のコマンドにならない
        for body in [
            r#"lemma ML: "P" by simp"#,
            r#"lemma a: "P" using ML setup by simp"#,
            r#"lemma a: "P" by (simp add: ML_file)"#,
            r#"datatype setup = ML declaration"#,
            r#"definition ML :: method_setup where "x = x""#,
        ] {
            let out = run(body).unwrap_or_else(|e| panic!("{body}: {e:?}"));
            for w in bare_words(&out) {
                let known = reserved(&w)
                    || METHODS.contains(&w.as_str())
                    || MODIFIERS.contains(&w.as_str())
                    || ["theory", "imports"].contains(&w.as_str());
                assert!(known, "{body} が {w} を裸で出した: {out}");
            }
        }
    }

    #[test]
    fn headers_stay_inside_hol_and_the_session() {
        let local = BTreeSet::from(["T", "U"]);
        for (imports, ok) in [
            ("Main", true),
            ("Complex_Main U", true),
            ("S.U", true),
            ("\"HOL-Library.Multiset\"", false),
            ("Other.U", false),
            ("Main keywords \"x\" :: thy_decl", false),
        ] {
            let text = format!("theory T imports {imports} begin end");
            assert_eq!(rewrite("T", &text, "S", &local).is_ok(), ok, "{imports}");
        }
    }

    #[test]
    fn a_target_statement_is_one_plain_proposition() {
        for (s, ok) in [
            (r#""n \<in> r \<Longrightarrow> even n""#, true),
            ("‹x = x›", true),
            (r#""\<And>x. P x""#, false),
            (r#""P" "Q""#, false),
            (r#"assumes "P" shows "P""#, false),
            (r#""x \<close> ML""#, false),
            (r#""P\" ML""#, false),
        ] {
            assert_eq!(single_prop(s).is_some(), ok, "{s}");
        }
    }
}
