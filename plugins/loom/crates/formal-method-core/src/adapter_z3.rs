//! Z3 ソルバの adapter（`scripts/lib/adapters/z3.mjs` の Rust 移植、FM-4 #295）。
//! option は `-in`・`-T:<秒>`・`-model`・`-version` のみを使う。

use crate::sexpr::{
    SExpr, SpannedKind, SpannedNode, collapse_whitespace, parse_forms, parse_with_spans,
    strip_comments,
};
use crate::solver::{
    ExecutionSpec, FirstLine, PreparedTool, SolverAdapter, Witness, WitnessAssert,
};
use crate::verdict::End;
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const Z3_ID: &str = "z3";
pub const ANSWERS: [&str; 4] = ["sat", "unsat", "unknown", "timeout"];

pub struct Z3Adapter;

/// 現在の `PATH`（または指定の `path_value`）から絶対パスの実行可能ファイルを探す。
pub fn find_executable(name: &str, path_value: Option<&str>) -> Option<PathBuf> {
    let owned;
    let path_str = match path_value {
        Some(p) => p,
        None => {
            owned = env::var("PATH").unwrap_or_default();
            &owned
        }
    };
    for dir in env::split_paths(path_str) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// `Z3 version X.Y.Z...` から `X.Y.Z` を取り出す。
fn parse_z3_version(stdout: &str) -> Option<String> {
    let trimmed = stdout.trim();
    let rest = trimmed.strip_prefix("Z3 version ")?;
    let ver = rest.split_whitespace().next()?;
    let parts: Vec<&str> = ver.split('.').collect();
    if parts.len() >= 3
        && parts[..3]
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        Some(format!("{}.{}.{}", parts[0], parts[1], parts[2]))
    } else {
        None
    }
}

/// 検証器の版確認の実行結果。
pub(crate) struct ProbeOutput {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// 検証器の版確認（`-version` など）を、空環境（`envs` だけ）・stdin なし・タイムアウト付きで実行する。
/// `name` は失敗文言の頭に付ける（z3 は "z3 "、他は空）。起動・待機・時間切れだけが Err で、終了コードは呼び出し側が見る。
pub(crate) fn run_probe(
    executable: &Path,
    args: &[&str],
    envs: &[(&str, String)],
    cwd: Option<&Path>,
    timeout: Duration,
    name: &str,
) -> Result<ProbeOutput, String> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{name}を起動できない（{e}）"))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child
                    .wait_with_output()
                    .map_err(|e| format!("{name}の出力を読めない（{e}）"))?;
                return Ok(ProbeOutput {
                    success: status.success(),
                    code: status.code(),
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
                });
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{name}の版確認が時間切れになった"));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(format!("{name}の終了を待てない（{e}）")),
        }
    }
}

/// `-version` を空環境・タイムアウト付きで実行して標準出力を返す。
fn run_version_probe(executable: &Path, timeout: Duration) -> Result<String, String> {
    let out = run_probe(executable, &["-version"], &[], None, timeout, "z3 ")?;
    if !out.success {
        return Err("z3 の版を読めない".to_string());
    }
    Ok(out.stdout)
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_decimal(s: &str) -> bool {
    s.split_once('.')
        .is_some_and(|(a, b)| is_digits(a) && is_digits(b))
}

fn is_atom_matching(node: &SpannedNode, pred: fn(&str) -> bool) -> bool {
    matches!(&node.kind, SpannedKind::Atom(a) if pred(a))
}

fn head_is(node: &SpannedNode, head: &str) -> bool {
    matches!(
        &node.kind,
        SpannedKind::List(items) if matches!(items.first().map(|x| &x.kind), Some(SpannedKind::Atom(a)) if a == head)
    )
}

fn is_division(node: &SpannedNode) -> bool {
    matches!(
        &node.kind,
        SpannedKind::List(items) if items.len() == 3 && is_atom_matching(&items[1], is_decimal) && is_atom_matching(&items[2], is_decimal)
    )
}

fn is_literal_term(node: &SpannedNode) -> bool {
    match &node.kind {
        SpannedKind::Atom(a) => {
            a == "true"
                || a == "false"
                || is_digits(a)
                || is_decimal(a)
                || (a.starts_with("#x")
                    && a.len() > 2
                    && a[2..].bytes().all(|b| b.is_ascii_hexdigit()))
                || (a.starts_with("#b")
                    && a.len() > 2
                    && a[2..].bytes().all(|b| b == b'0' || b == b'1'))
                || (a.starts_with('"') && a.ends_with('"') && a.len() >= 2)
        }
        SpannedKind::List(items) => {
            if head_is(node, "-") && items.len() == 2 {
                return is_atom_matching(&items[1], is_digits)
                    || is_atom_matching(&items[1], is_decimal)
                    || (head_is(&items[1], "/") && is_division(&items[1]));
            }
            if head_is(node, "/") {
                return is_division(node);
            }
            false
        }
    }
}

/// query で宣言された記号（`declare-const` と `declare-fun`）を宣言順に返す。
pub fn declared_symbols(query_text: &str) -> Vec<(String, bool)> {
    let Ok(forms) = parse_forms(query_text) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for f in forms {
        let SExpr::List(items) = f.node else {
            continue;
        };
        let (Some(SExpr::Atom(head)), Some(SExpr::Atom(name))) = (items.first(), items.get(1))
        else {
            continue;
        };
        if head == "declare-const" {
            out.push((name.clone(), false));
        } else if head == "declare-fun" {
            let has_args = !matches!(items.get(2), Some(SExpr::List(ps)) if ps.is_empty());
            out.push((name.clone(), has_args));
        }
    }
    out
}

impl SolverAdapter for Z3Adapter {
    fn id(&self) -> &'static str {
        Z3_ID
    }

    fn prepare(&self, executable_override: Option<&Path>) -> Result<PreparedTool, String> {
        let started = Instant::now();
        let executable = match executable_override {
            Some(p) => {
                if is_executable_file(p) {
                    p.to_path_buf()
                } else {
                    return Err(format!(
                        "指定された z3 実行体が見つからない: {}",
                        p.display()
                    ));
                }
            }
            None => find_executable("z3", None)
                .ok_or_else(|| "PATH に z3 の実行体が見つからない".to_string())?,
        };
        let stdout = run_version_probe(&executable, Duration::from_secs(10))?;
        let version = parse_z3_version(&stdout).ok_or_else(|| "z3 の版を読めない".to_string())?;
        Ok(PreparedTool {
            adapter_id: Z3_ID.to_string(),
            executable,
            version,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let mut args = vec![
            "-in".to_string(),
            format!("-T:{}", spec.tool_time_limit_seconds),
        ];
        if spec.with_model {
            args.push("-model".to_string());
        }
        args
    }

    fn answer_result(&self, answer: &str, expected: &str) -> (&'static str, Option<&'static str>) {
        if answer == "sat" || answer == "unsat" {
            if answer == expected {
                ("満たす", None)
            } else {
                ("反する", None)
            }
        } else if answer == "unknown" {
            ("判定できない", None)
        } else {
            ("判定できない", Some("道具"))
        }
    }

    fn first_answer_line(&self, stdout: &[u8]) -> Option<FirstLine> {
        let mut line_start = 0;
        for (i, &b) in stdout.iter().enumerate() {
            if b != b'\n' {
                continue;
            }
            let line = String::from_utf8_lossy(&stdout[line_start..i]);
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                let answer = if ANSWERS.contains(&trimmed) {
                    Some(trimmed.to_string())
                } else {
                    None
                };
                return Some(FirstLine {
                    answer,
                    newline_at: i,
                });
            }
            line_start = i + 1;
        }
        None
    }

    fn decode_end(
        &self,
        stdout: &[u8],
        exit_code: Option<i32>,
        with_model: bool,
        expected: &str,
    ) -> End {
        let text = String::from_utf8_lossy(stdout);
        let mut base = End {
            started: true,
            tool_result: "なし".to_string(),
            abnormal_exit: false,
            unreadable_output: false,
            stopped_by: None,
            time_limit_hit: None,
        };
        let mut answer: Option<String> = None;
        let mut rest: Vec<&str> = text.split('\n').collect();
        if with_model && let Some((ans, _)) = self.split_answer(&text) {
            answer = Some(ans);
            rest.clear();
        }
        // 1: (error ... の行
        if rest.iter().any(|l| l.trim().starts_with("(error")) {
            base.tool_result = "判定以外のエラー".to_string();
            return base;
        }
        // 2: exit_code == 0 かつ答え 1 行
        if exit_code == Some(0) {
            let line = match answer {
                Some(a) => Some(a),
                None => {
                    let non_empty: Vec<&str> = rest
                        .iter()
                        .map(|l| l.trim())
                        .filter(|l| !l.is_empty())
                        .collect();
                    if non_empty.len() == 1 {
                        Some(non_empty[0].to_string())
                    } else {
                        None
                    }
                }
            };
            if let Some(ans) = line
                && ANSWERS.contains(&ans.as_str())
            {
                let (tr, tlh) = self.answer_result(&ans, expected);
                base.tool_result = tr.to_string();
                base.time_limit_hit = tlh.map(String::from);
                return base;
            }
        }
        // 3: 非 0 終了
        if exit_code != Some(0) {
            base.abnormal_exit = true;
            return base;
        }
        // 4: 読めない出力
        base.unreadable_output = true;
        base
    }

    fn split_answer(&self, stdout_text: &str) -> Option<(String, String)> {
        let lines: Vec<&str> = stdout_text.split('\n').collect();
        let idx = lines.iter().position(|l| !l.trim().is_empty())?;
        let answer = lines[idx].trim();
        if !ANSWERS.contains(&answer) {
            return None;
        }
        Some((answer.to_string(), lines[idx + 1..].join("\n")))
    }

    fn read_witness(&self, model_text: &str, query_text: &str) -> Result<Witness, String> {
        let stripped = strip_comments(model_text);
        let forms = parse_with_spans(&stripped)
            .map_err(|e| format!("モデルの文字列を S 式として読めない（{e}）"))?;
        if forms.is_empty() {
            return Err("モデルが無い".to_string());
        }
        let SpannedKind::List(ref elems) = forms[0].kind else {
            return Err("モデルの文字列がちょうど 1 つの list でない".to_string());
        };
        if forms.len() != 1 {
            return Err("モデルの文字列がちょうど 1 つの list でない".to_string());
        }
        let declared = declared_symbols(query_text);
        let no_arg: BTreeSet<&str> = declared
            .iter()
            .filter(|(_, has_args)| !has_args)
            .map(|(n, _)| n.as_str())
            .collect();
        let mut asserts = Vec::new();
        let mut fixed = BTreeSet::new();
        for el in elems {
            let SpannedKind::List(ref l) = el.kind else {
                continue;
            };
            if l.len() != 5 || !head_is(el, "define-fun") {
                continue;
            }
            let SpannedKind::Atom(ref sym) = l[1].kind else {
                continue;
            };
            if !matches!(&l[2].kind, SpannedKind::List(ps) if ps.is_empty()) {
                continue;
            }
            if !no_arg.contains(sym.as_str()) || fixed.contains(sym.as_str()) {
                continue;
            }
            if !is_literal_term(&l[4]) {
                continue;
            }
            let raw = &stripped[l[4].byte_start..l[4].byte_end];
            asserts.push(WitnessAssert {
                symbol: sym.clone(),
                term: collapse_whitespace(raw),
            });
            fixed.insert(sym.clone());
        }
        let unfixed: Vec<String> = declared
            .iter()
            .filter(|(n, _)| !fixed.contains(n.as_str()))
            .map(|(n, _)| n.clone())
            .collect();
        if asserts.is_empty() {
            return Err("固定する記号が無い".to_string());
        }
        Ok(Witness { asserts, unfixed })
    }

    fn replay_query(&self, query_text: &str, asserts: &[WitnessAssert]) -> Option<String> {
        let forms = parse_forms(query_text).ok()?;
        let cs: Vec<_> = forms
            .iter()
            .filter(|f| {
                matches!(
                    &f.node,
                    SExpr::List(items) if matches!(items.first(), Some(SExpr::Atom(h)) if h == "check-sat")
                )
            })
            .collect();
        if cs.len() != 1 {
            return None;
        }
        let at = cs[0].byte_start;
        let mut lines = String::new();
        for a in asserts {
            lines.push_str(&format!("(assert (= {} {}))\n", a.symbol, a.term));
        }
        Some(format!(
            "{}{}{}",
            &query_text[..at],
            lines,
            &query_text[at..]
        ))
    }

    fn build_not_applicable_reason(&self) -> &'static str {
        "Z3 はビルドを持たない"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexpr::{ClauseSpec, ablate, clause_shape_problem};

    #[test]
    fn witness_replay_and_ablation_match_reference_rules() {
        let z3 = Z3Adapter;
        let query = "\
(declare-const x Int)
(declare-const y Int)
(assert (! (>= x 0) :named p1))
(assert (! (= y (+ x 1)) :named r1))
(assert (! (< y 0) :named g1))
(check-sat)
";
        let clauses = vec![
            ClauseSpec {
                name: "p1".into(),
                role: "premise".into(),
            },
            ClauseSpec {
                name: "r1".into(),
                role: "rule".into(),
            },
            ClauseSpec {
                name: "g1".into(),
                role: "goal".into(),
            },
        ];
        assert_eq!(clause_shape_problem(query, &clauses), None);
        let goal_only = ablate(query, &["g1"]).unwrap();
        assert!(goal_only.contains(":named g1"));
        assert!(!goal_only.contains(":named p1"));
        assert!(!goal_only.contains(":named r1"));
        assert!(goal_only.contains("(check-sat)"));

        let model_text = "(\n  (define-fun x () Int (- 1))\n  (define-fun y () Int 0)\n)\n";
        let w = z3.read_witness(model_text, query).unwrap();
        assert_eq!(w.asserts.len(), 2);
        assert_eq!(w.asserts[0].symbol, "x");
        assert_eq!(w.asserts[0].term, "(- 1)");
        assert!(w.unfixed.is_empty());

        let replay = z3.replay_query(query, &w.asserts).unwrap();
        assert!(replay.contains("(assert (= x (- 1)))"));
        assert!(replay.contains("(assert (= y 0))"));
        assert!(replay.trim_end().ends_with("(check-sat)"));
    }
}
