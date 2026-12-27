//! Alloy の検査の補助: 1 つの性質のモデルと計画、記録した receipt を返す偽の Alloy（偽のコンテナで動く）。
//!
//! `fixtures/alloy/` は Alloy 6.2.0（sat4j）の実物の `receipt.json`。次だけを設計の形に直してある。
//! - 前提の `run` の名前を `loom_premise` に替えた
//! - 2 つの command の `source` を `@CHECK@`・`@RUN@` に替えた。偽の Alloy が、渡された本文から埋める
//! - `unsolved.json` の範囲を 3 から 4 に替えた
//!
//! `.err` は、警告が 1 件と 2 件のときの実物の標準エラー。ファイルの path を `model.als` に、
//! 1 件の方の `run` の名前を `loom_premise` に替えた。
use super::MANIFEST_DIR;
use super::container::Runtime;
use super::sole_query::{QueryStage, Tool};
use serde_json::Value;
use std::fs;
use std::ops::Deref;
use std::path::Path;

/// 形の決まりを全て満たす最小のモデル。拒む例は、ここから 1 か所だけ変える。
pub const MODEL: &str = "sig N { d: set N }
fact { no n: N | n in n.^d }
assert A { all n: N | n not in n.d }
pred some_edge { some d }
check A for 4
";
pub static ALLOY: Tool = Tool {
    adapter: "alloy",
    formalism: "alloy",
    kind: "relational_structure",
    reason_code: "relational-alloy",
    query: "q/m.als",
    fields: [("alloy_check", "A"), ("alloy_premise", "some_edge")],
};

/// `MODEL` の `from` を `to` に替えたもの。
pub fn edited(from: &str, to: &str) -> String {
    assert_eq!(MODEL.matches(from).count(), 1, "{from}");
    MODEL.replacen(from, to, 1)
}

/// 標準エラーに `name` の fixture を出して、終了コード 0 で終わる `then`。
pub fn warned(name: &str) -> String {
    let path = Path::new(MANIFEST_DIR)
        .join("tests/fixtures/alloy")
        .join(name);
    assert!(path.is_file(), "{name}");
    format!("cat '{}' >&2; exit 0", path.display())
}

pub fn receipt(name: &str) -> Value {
    let path = Path::new(MANIFEST_DIR)
        .join("tests/fixtures/alloy")
        .join(name);
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

/// 渡された本文の `check` と `run` を、receipt の `source` に埋める。
const FILL: &str = r#"
my ($template, $spec) = map { open(my $f, '<', $_) or die "$_: $!"; local $/; scalar(<$f>) // '' } @ARGV;
my %source = (
    CHECK => $spec =~ /\b(check\s+\w+\s+for\s+\d+)/ ? "$1" : '',
    RUN => $spec =~ /\b(run\s+loom_premise\b.*\S)/s ? "$1" : '',
);
for (values %source) { s/(["\\])/\\$1/g; s/\n/\\n/g; s/\r/\\r/g; s/\t/\\t/g }
$template =~ s/\@(CHECK|RUN)\@/$source{$1}/g;
print $template;
"#;

/// 偽の Alloy の返答と跡を持つ state_dir。
pub struct Stage(QueryStage);

impl Deref for Stage {
    type Target = QueryStage;

    fn deref(&self) -> &QueryStage {
        &self.0
    }
}

impl Stage {
    pub fn new(label: &str, source: &str) -> Self {
        let stage = Self(QueryStage::new(&ALLOY, label, source));
        fs::write(stage.dir.join("fake/fill.pl"), FILL).unwrap();
        stage.reply(Some(&receipt("ok.json").to_string()), "exit 0");
        stage
    }

    /// 偽の Alloy の返答。`receipt` が `None` なら書かない。`then` は、書いた後に実行する sh。
    pub fn reply(&self, receipt: Option<&str>, then: &str) {
        let path = self.dir.join("fake/receipt.json");
        match receipt {
            Some(text) => fs::write(path, text).unwrap(),
            None => drop(fs::remove_file(path)),
        }
        fs::write(self.dir.join("fake/then"), then).unwrap();
    }

    /// 偽の Alloy だけがある実行環境。引数（`args`）と、渡された本文の写し（`ran.als`）を残す。
    pub fn container(&self) -> Runtime {
        let fake = self.dir.join("fake").display().to_string();
        let body = format!(
            r#"for spec; do :; done
work=${{spec%/*}}
echo "$*" > '{fake}/args'
cp "$spec" '{fake}/ran.als'
if [ -e '{fake}/receipt.json' ]; then
  mkdir -p "$work/out"
  perl '{fake}/fill.pl' '{fake}/receipt.json' "$spec" > "$work/out/receipt.json"
fi
. '{fake}/then'"#
        );
        Runtime::of(&self.dir, &[("alloy", &body)])
    }
}
