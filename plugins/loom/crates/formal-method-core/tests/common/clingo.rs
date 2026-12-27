//! clingo の検査の補助: 1 つの性質のモデルと計画、記録した出力を返す偽の clingo（偽のコンテナで動く）。
//!
//! `fixtures/clingo/` は clingo 5.8.3 の実物の標準出力（`.json`）と標準エラー（`.err`）。
//! - `good`: 違反なしで、例を足すと違反が起きる（終了コード 30）
//! - `viol`: 例を足さなくても違反がある（30）
//! - `nobase`: 例を足しても違反が起きない（30）
//! - `undef.err`: 事実も規則も無い述語を条件に使った本文の標準エラー（30）
//! - `var`: 変数を束縛しない規則（65）
use super::MANIFEST_DIR;
use super::container::Runtime;
use super::sole_query::{QueryStage, Tool};
use std::fs;
use std::ops::Deref;
use std::path::Path;

/// 形の決まりを全て満たす最小のモデル。拒む例は、ここから 1 か所だけ変える。
pub const MODEL: &str = "dep(a,b).
reach(X,Y) :- dep(X,Y).
reach(X,Z) :- reach(X,Y), dep(Y,Z).
bad(X) :- reach(X,X).
";
pub static CLINGO: Tool = Tool {
    adapter: "clingo",
    formalism: "asp",
    kind: "rule_derivation",
    reason_code: "rules-clingo",
    query: "q/m.lp",
    fields: [
        ("clingo_violation", "bad"),
        ("clingo_example", "dep(p,q). dep(q,p)."),
    ],
};

/// `MODEL` の `from` を `to` に替えたもの。
pub fn edited(from: &str, to: &str) -> String {
    assert_eq!(MODEL.matches(from).count(), 1, "{from}");
    MODEL.replacen(from, to, 1)
}

pub fn fixture(name: &str) -> String {
    let dir = Path::new(MANIFEST_DIR).join("tests/fixtures/clingo");
    fs::read_to_string(dir.join(name)).unwrap()
}

/// 偽の clingo の返答と跡を持つ state_dir。
pub struct Stage(QueryStage);

impl Deref for Stage {
    type Target = QueryStage;

    fn deref(&self) -> &QueryStage {
        &self.0
    }
}

impl Stage {
    /// 偽の clingo は、`good` の出力を返す。
    pub fn new(label: &str, source: &str) -> Self {
        let stage = Self(QueryStage::new(&CLINGO, label, source));
        stage.reply(&fixture("good.json"), "", "exit 30");
        stage
    }

    /// 偽の clingo の標準出力・標準エラーと、その後に実行する sh。
    pub fn reply(&self, out: &str, err: &str, then: &str) {
        for (name, text) in [("out", out), ("err", err), ("then", then)] {
            fs::write(self.dir.join("fake").join(name), text).unwrap();
        }
    }

    /// 偽の clingo だけがある実行環境。引数（`args`）と、渡された本文の写し（`ran.lp`）を残す。
    pub fn container(&self) -> Runtime {
        let fake = self.dir.join("fake").display().to_string();
        let body = format!(
            r#"for spec; do :; done
echo "$*" > '{fake}/args'
cp "$spec" '{fake}/ran.lp'
cat '{fake}/err' >&2
cat '{fake}/out'
. '{fake}/then'"#
        );
        Runtime::of(&self.dir, &[("clingo", &body)])
    }
}
