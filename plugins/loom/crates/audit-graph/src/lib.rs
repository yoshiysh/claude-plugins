//! Unified graph extraction and deterministic candidate analysis for `loom:audit`.
//!
//! Architecture:
//! - `ir`: language- and format-agnostic graph IR (`Node`, `Edge`, `FeatureIndex`, `GraphIr`).
//! - `extract`: source snapshot extractors (Markdown, and the languages in `extract::code::EXTRACTORS`).
//! - `analyze`: deterministic analyzers producing leads for readers (never audit verdicts).

pub mod analyze;
pub mod extract;
pub mod ir;
mod path;

use analyze::Scan;
use ir::{BoundaryRule, Input, Thresholds};

/// Run the `candidates_only` pipeline from raw snapshot input with default thresholds.
pub fn scan(input: Input) -> Result<Scan, String> {
    scan_with_options(input, &Thresholds::default(), &[])
}

/// Run the `candidates_only` pipeline with explicit KISS thresholds and boundary rules.
pub fn scan_with_options(
    input: Input,
    thresholds: &Thresholds,
    boundary_rules: &[BoundaryRule],
) -> Result<Scan, String> {
    let headed = extract::markdown::heading_items(input.previous.iter().chain(&input.targets));
    let previous = extract::extract_previous(input.previous, &headed)?;
    let current = extract::extract_targets(input.targets, &headed)?;
    analyze::candidates(current, &previous, thresholds, boundary_rules)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyze::LinkFailure;
    use crate::analyze::principles::Certainty;
    use crate::ir::Source;
    use std::collections::BTreeSet;

    fn source(path: &str, text: &str) -> Source {
        Source {
            path: path.into(),
            text: text.into(),
            fenced: path
                .ends_with(".md")
                .then(|| vec![false; text.lines().count()]),
        }
    }

    fn fenced(path: &str, text: &str, lines: std::ops::RangeInclusive<usize>) -> Source {
        let mut source = source(path, text);
        source.fenced.as_mut().unwrap()[lines].fill(true);
        source
    }

    fn scan_versions(previous: &[(&str, &str)], targets: &[(&str, &str)]) -> Scan {
        let sources = |files: &[(&str, &str)]| files.iter().map(|(p, t)| source(p, t)).collect();
        scan(Input {
            previous: sources(previous),
            targets: sources(targets),
        })
        .unwrap()
    }

    fn scan_targets(targets: &[(&str, &str)]) -> Scan {
        scan_versions(&[], targets)
    }

    fn links(result: &Scan) -> Vec<(usize, usize, &str, LinkFailure)> {
        result
            .unresolved_links
            .iter()
            .map(|l| (l.file, l.line, l.target.as_str(), l.reason))
            .collect()
    }

    fn paths(result: &Scan) -> Vec<&[usize]> {
        result.drift_paths.iter().map(|d| &d.path[..]).collect()
    }

    /// `日` values stated by one section, read back through its conflict with a `0 日` section.
    fn days(text: &str) -> Option<String> {
        let result = scan_targets(&[(
            "a.md",
            &format!("## 甲\n`shared_key` {text}\n## 乙\n`shared_key` 0 日\n"),
        )]);
        assert_eq!(result.same_file_overlaps, [(0, 1)]);
        result.numeric_conflicts.first().map(|c| {
            assert_eq!((c.unit.as_str(), c.value_b.as_str()), ("日", "0"));
            c.value_a.clone()
        })
    }

    #[test]
    fn stale_requires_both_snapshots_and_only_the_pr_changed() {
        for old_pr in [None, Some("同じ"), Some("変更前")] {
            for old_sp in [None, Some("同じ"), Some("変更前")] {
                let mut previous = vec![];
                if let Some(p) = old_pr {
                    previous.push(source("p.md", &format!("#### PR-AUTH-01 更新\n{p}")));
                }
                if let Some(s) = old_sp {
                    previous.push(source(
                        "s.md",
                        &format!("#### SP-AUTH-01 仕様\nPR-AUTH-01 {s}"),
                    ));
                }
                let result = scan(Input {
                    previous,
                    targets: vec![source(
                        "current.md",
                        "#### PR-AUTH-01 更新\n同じ\n#### SP-AUTH-01 仕様\nPR-AUTH-01 同じ",
                    )],
                })
                .unwrap();
                let expected = if old_pr == Some("変更前") && old_sp == Some("同じ") {
                    "changed_pr_unchanged_sp"
                } else {
                    "trace"
                };
                assert_eq!(result.pairs, BTreeSet::from([(expected, 0, 1)]));
            }
        }
    }

    #[test]
    fn prd_overlap_is_not_an_id_match_and_missing_refs_are_visible() {
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source(
                    "one.md",
                    "#### PR-AUTH-01 復元期限は7日\n#### PR-AUTH-02 削除\n#### SP-T-01 PR-X-99",
                ),
                source("two.md", "PR-B01 復元期限は30日"),
            ],
        })
        .unwrap();
        assert_eq!(result.pairs, BTreeSet::from([("prd", 0, 3)]));
        assert_eq!(result.unresolved, ["PR-X-99"]);
    }

    #[test]
    fn table_columns_and_inline_links_are_joined_once() {
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("one.md", "PR-A99 欠番\n#### PR-A01 保管期間\n#### PR-A02 保管期間"),
                source(
                    "two.md",
                    "#### SP-B01 PR-A01\n#### SP-B02 仕様\n## 表\n| 仕様項目 ID | 要求 ID |\n|---|---|\n| SP-B01, SP-B02 | PR-A01、PR-A02 |",
                ),
            ],
        })
        .unwrap();
        assert_eq!(result.indexed, 4);
        assert_eq!(
            result.pairs,
            BTreeSet::from([
                ("trace", 0, 2),
                ("trace", 0, 3),
                ("trace", 1, 2),
                ("trace", 1, 3)
            ])
        );
    }

    #[test]
    fn trailing_table_does_not_link_every_requirement_to_last_spec() {
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("one.md", "PR-A01 保管\nPR-A02 電話"),
                source(
                    "two.md",
                    "#### SP-A01 保管\n#### SP-A02 電話\n| 要求 ID | 仕様項目 ID |\n|---|---|\n| PR-A01 | SP-A01 |\n| PR-A02 | SP-A02 |",
                ),
            ],
        })
        .unwrap();
        assert_eq!(
            result.pairs,
            BTreeSet::from([("trace", 0, 2), ("trace", 1, 3)])
        );
    }

    #[test]
    fn independent_literals_not_references() {
        let result = scan(Input {
            previous: vec![],
            targets: vec![source(
                "x.rs",
                "const TTL:u32=5;\nfn a(){let _=TTL;}\nfn b(){let _=TTL;}\nfn c(){let _=0x05;}\nimpl X { fn c(){\nlet _=5u32;\n} }",
            )],
        })
        .unwrap();
        assert_eq!(result.pairs, BTreeSet::from([("dry", 2, 3)]));
        assert_eq!((result.sites[&3].start, result.sites[&3].end), (5, 7));
    }

    #[test]
    fn simple_arithmetic_and_boilerplate() {
        let mut targets = vec![source("x.rs", "fn one(){let _=7;} fn two(){let _=8-1;}")];
        for i in 1..=5 {
            targets.push(source(
                &format!("{i}.md"),
                &format!("PR-A0{i} しなければならない"),
            ));
        }
        let result = scan(Input {
            previous: vec![],
            targets,
        })
        .unwrap();
        assert!(result.ignored_common_grams > 0);
        assert_eq!(result.pairs, BTreeSet::from([("dry", 0, 1)]));
    }

    #[test]
    fn fenced_hash_does_not_end_an_item() {
        let pr = |days| {
            format!(
                "#### PR-AUTH-01 復元\n```sh\n# 期限の確認\n```\n復元期限は{days}日にしなければならない"
            )
        };
        let sp = "#### SP-AUTH-01 仕様\nPR-AUTH-01";
        let result = scan(Input {
            previous: vec![fenced("p.md", &pr(30), 1..=3), source("s.md", sp)],
            targets: vec![fenced("p.md", &pr(7), 1..=3), source("s.md", sp)],
        })
        .unwrap();
        assert_eq!(
            result.pairs,
            BTreeSet::from([("changed_pr_unchanged_sp", 0, 1)])
        );
        assert_eq!((result.sites[&0].start, result.sites[&0].end), (1, 5));
    }

    #[test]
    fn fenced_items_and_tables_are_only_body_text() {
        let table = "| 要求 ID | 仕様項目 ID |\n|---|---|\n| PR-A01 | SP-A01 |";
        for (pr, sp) in [
            ("#### PR-A01 保管", "#### SP-A01 保管"),
            ("PR-A01 保管", "SP-A01 保管"),
        ] {
            let text = format!("{pr}\n{sp}\n```\n{pr}\n{table}\n```\n");
            let result = scan(Input {
                previous: vec![],
                targets: vec![fenced("a.md", &text, 2..=7)],
            })
            .unwrap();
            assert_eq!(result.indexed, 2);
            // The fence stays in a heading item's body, so its PR mention is a reference.
            let expected = if sp.starts_with('#') {
                BTreeSet::from([("trace", 0, 1)])
            } else {
                BTreeSet::new()
            };
            assert_eq!(result.pairs, expected);
        }
        let text = format!("#### PR-A01 保管\n```\n{table}\n```\n#### SP-A01 保管");
        let result = scan(Input {
            previous: vec![],
            targets: vec![fenced("a.md", &text, 1..=5)],
        })
        .unwrap();
        assert!(result.pairs.is_empty());
    }

    #[test]
    fn only_a_spaced_hash_run_is_a_heading() {
        for (line, end) in [
            ("#123 の対応", 3),
            ("#PR-A01 の対応", 3),
            ("####### 七つ", 3),
            ("##### 深い", 3),
            ("#### 同じ", 1),
            ("# 浅い", 1),
        ] {
            let result = scan(Input {
                previous: vec![],
                targets: vec![
                    source("p.md", "PR-A01 保管"),
                    source("s.md", &format!("#### SP-A01 PR-A01\n{line}\n本文")),
                ],
            })
            .unwrap();
            assert_eq!(result.sites[&1].end, end, "{line}");
        }
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("p.md", "#PR-A01 保管\nPR-A02 削除")],
        })
        .unwrap();
        assert_eq!(result.indexed, 1);
    }

    #[test]
    fn references_after_a_fence_belong_to_the_spec() {
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("p.md", "PR-A01 保管"),
                fenced(
                    "s.md",
                    "#### SP-A01 保管\n```sh\n# 確認\n```\nPR-A01",
                    1..=3,
                ),
            ],
        })
        .unwrap();
        assert_eq!(result.pairs, BTreeSet::from([("trace", 0, 1)]));
    }

    #[test]
    fn markdown_requires_a_mask_for_every_line() {
        for (mask, ok) in [
            (None, false),
            (Some(vec![false]), false),
            (Some(vec![false; 2]), true),
            (Some(vec![false; 3]), true),
        ] {
            let input = |previous| {
                let mut masked = source("a.md", "#### PR-A01 保管\n本文\n");
                masked.fenced = mask.clone();
                let (previous, targets) = if previous {
                    (vec![masked], vec![])
                } else {
                    (vec![], vec![masked])
                };
                Input { previous, targets }
            };
            for previous in [false, true] {
                assert_eq!(scan(input(previous)).is_ok(), ok, "{mask:?} {previous}");
            }
        }
    }

    #[test]
    fn common_integers_are_skipped_and_disclosed() {
        for (shared, skipped) in [(4, 0), (5, 1)] {
            let functions: String = (0..shared)
                .map(|i| format!("fn f{i}(){{let _=1;}}\n"))
                .collect();
            // Markdown items must not raise the threshold for functions.
            let specs: String = (10..40).map(|i| format!("#### SP-A{i} PR-A01\n")).collect();
            let result = scan(Input {
                previous: vec![],
                targets: vec![
                    source(
                        "x.rs",
                        &format!("{functions}fn a(){{let _=77;}}\nfn b(){{let _=77;}}"),
                    ),
                    source("p.md", "PR-A01 保管"),
                    source("s.md", &specs),
                ],
            })
            .unwrap();
            assert_eq!(result.ignored_common_integers, skipped);
            let count = |kind| result.pairs.iter().filter(|p| p.0 == kind).count();
            assert_eq!(count("dry"), if skipped == 1 { 1 } else { 7 });
            assert!(result.pairs.contains(&("dry", shared, shared + 1)));
            assert_eq!(count("trace"), 30);
        }
    }

    #[test]
    fn reject_ambiguous_or_invalid_input() {
        for target in [
            source("x.rs", "fn broken("),
            source("a.md", "PR-A01 a\nPR-A01 b"),
            source("a.txt", "x"),
        ] {
            assert!(
                scan(Input {
                    targets: vec![target],
                    previous: vec![]
                })
                .is_err()
            );
        }
    }

    #[test]
    fn ir_is_independent_of_extractors_and_resolves_edges() {
        use crate::ir::{EdgeKind, GraphIr, Layer, Node, NodeKind, RefTarget};

        let mut ir = GraphIr::default();
        let a = ir.push_node(Node {
            file: 0,
            start: 1,
            end: 2,
            name: "PR-A01".into(),
            kind: NodeKind::DocItem,
            layer: Layer::Prd,
            occurrence: 0,
            is_public: false,
            body: Some("requirement".into()),
        });
        let b = ir.push_node(Node {
            file: 1,
            start: 10,
            end: 20,
            name: "SP-A01".into(),
            kind: NodeKind::DocItem,
            layer: Layer::Spec,
            occurrence: 0,
            is_public: false,
            body: Some("spec".into()),
        });
        ir.definitions.insert("PR-A01".into(), a);
        ir.definitions.insert("SP-A01".into(), b);
        ir.insert_ref(
            EdgeKind::ExplicitRef,
            "PR-A01".into(),
            RefTarget::Id("SP-A01".into()),
        );
        ir.insert_ref(
            EdgeKind::TableLink,
            "PR-A01".into(),
            RefTarget::Id("SP-A01".into()),
        );
        ir.insert_ref(
            EdgeKind::ExplicitRef,
            "PR-A01".into(),
            RefTarget::Id("MISSING-1".into()),
        );

        let unresolved = ir.resolve_refs();
        assert_eq!(unresolved, BTreeSet::from(["MISSING-1".to_string()]));
        assert_eq!(ir.pending_refs.len(), 2);
        assert_eq!(ir.edges.len(), 2);
    }

    #[test]
    fn general_sections_markdown_links_and_unresolved_anchors() {
        let design = "## 認証設計\nトークンの有効期限は 30 日とする。`session_ttl` で管理する。\n";
        let readme = "## 概要\n詳細は [認証設計](design.md#認証設計) と [存在しない節](design.md#存在しない) と [欠落文書](missing.md) を参照。\nトークンの有効期限は 7 日とする。`session_ttl` を使用する。\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("docs/design.md", design),
                source("docs/README.md", readme),
            ],
        })
        .unwrap();
        assert_eq!(result.indexed, 2);
        assert!(result.pairs.contains(&("doc_link", 0, 1)));
        assert!(result.unresolved.is_empty());
        assert_eq!(
            links(&result),
            [
                (1, 2, "design.md#存在しない", LinkFailure::AnchorNotFound),
                (1, 2, "missing.md", LinkFailure::FileNotInTargets),
            ]
        );
        assert_eq!(result.numeric_conflicts.len(), 1);
        assert_eq!(result.numeric_conflicts[0].unit, "日");
        assert_eq!(result.numeric_conflicts[0].value_a, "30");
        assert_eq!(result.numeric_conflicts[0].value_b, "7");
    }

    #[test]
    fn explicitly_linked_durations_compare_even_without_a_common_phrase() {
        for (left, right, expected) in [
            ("48時間", "2日", None),
            ("48時間。旧版は1日", "2日", None),
            (
                "48時間。旧版は1日から3日",
                "1日",
                Some(("時間", "48", "24")),
            ),
            ("48時間。旧版は1日、現在は48時間", "2日", None),
            ("同一時間", "2日", None),
            ("単一時間", "2日", None),
            ("均一時間", "2日", None),
            ("逐一時間", "2日", None),
            ("唯一時間", "2日", None),
            ("統一時間", "2日", None),
            ("万が一時間", "2日", None),
            ("平均一時間", "30分", None),
            ("十二時間", "30分", None),
            ("第二週間", "6日", None),
            ("原則二時間", "30分", Some(("分", "120", "30"))),
            ("連続八時間", "30分", Some(("分", "480", "30"))),
            ("連続一時間", "30分", Some(("分", "60", "30"))),
            ("到着一週間", "6日", Some(("日", "7", "6"))),
            ("最大一時間", "30分", Some(("分", "60", "30"))),
            ("約一時間", "30分", Some(("分", "60", "30"))),
            ("直近一週間", "6日", Some(("日", "7", "6"))),
            ("会議が一時間", "30分", Some(("分", "60", "30"))),
            ("一週間", "7日", None),
            ("90分", "1時間", Some(("分", "90", "60"))),
            ("2週", "13日", Some(("日", "14", "13"))),
            ("1sec", "999ms", Some(("ms", "1000", "999"))),
            ("1か月", "30日", None),
            ("1日と2時間", "1500分", None),
            ("1か月と2時間", "30分", None),
            ("1日間と2時間", "3時間", None),
            ("1時間 30分", "90分", None),
            ("limit_30分", "90分", None),
            ("1時間30分", "90分", None),
            ("1時間30分", "80分", None),
            ("1時間30分", "1時間20分", Some(("分", "30", "20"))),
            ("90分", "1時間30分", None),
            ("十一週間", "7日", None),
            ("1.5時間", "90分", None),
            ("340282366920938463463374607431768211455週", "1秒", None),
        ] {
            let req = format!("PR-B01 待機は{left}。");
            let spec = format!("SP-C01 PR-B01 {right}後に開始。");
            let scan = scan_targets(&[("r.md", &req), ("s.md", &spec)]);
            let got: Vec<_> = scan
                .numeric_conflicts
                .iter()
                .map(|c| (c.unit.as_str(), c.value_a.as_str(), c.value_b.as_str()))
                .collect();
            assert_eq!(
                got,
                expected.into_iter().collect::<Vec<_>>(),
                "{left} {right}"
            );
        }
    }

    #[test]
    fn compound_durations_are_not_compared_by_one_component() {
        for left in [
            "1時間＋30分",
            "1時間 + 30分",
            "1時間および30分",
            "1時間及び30分",
            "**1時間**30分",
            "_1時間_ _30分_",
        ] {
            let req = format!("PR-B01 待機は{left}。");
            let scan = scan_targets(&[("r.md", &req), ("s.md", "SP-C01 PR-B01 90分後に開始。")]);
            assert!(scan.numeric_conflicts.is_empty(), "{left}");
        }
    }

    #[test]
    fn the_same_length_written_differently_does_not_conflict() {
        for (x, y) in [
            ("1時間30分", "90分"),
            ("1日12時間", "36時間"),
            ("1時間", "60分"),
            ("1日2時間30分", "1590分"),
        ] {
            for (unit, same, other) in [("分", 5, 7), ("時間", 6, 8)] {
                for (left, right) in [(x, y), (y, x)] {
                    for (value, expected) in [
                        (same, vec![]),
                        (
                            other,
                            vec![(unit.to_owned(), same.to_string(), other.to_string())],
                        ),
                    ] {
                        let req = format!("PR-A01 処理は{left}。応答は{same}{unit}以内。");
                        let spec =
                            format!("SP-B01 PR-A01 処理は{right}。応答は{value}{unit}以内。");
                        let scan = scan_targets(&[("r.md", &req), ("s.md", &spec)]);
                        let got: Vec<_> = scan
                            .numeric_conflicts
                            .into_iter()
                            .map(|c| (c.unit, c.value_a, c.value_b))
                            .collect();
                        assert_eq!(got, expected, "{req} {spec}");
                    }
                }
            }
        }
        // A component is not a duration of its own.
        let parts = scan_targets(&[
            ("r.md", "PR-A01 処理は1時間30分。"),
            ("s.md", "SP-B01 PR-A01 処理は1時間20分。応答は1800秒。"),
        ]);
        assert_eq!(parts.numeric_conflicts.len(), 1);
        assert_eq!(parts.numeric_conflicts[0].unit, "分");
    }

    #[test]
    fn an_equal_length_elsewhere_does_not_hide_an_unexplained_value() {
        for (left, right, expected) in [
            (
                "保存期間は30日。バックアップは2週間ごと。",
                "保存期間は14日。",
                ("日", "30", "14"),
            ),
            (
                "保存期間は48時間。集計は1日1回。",
                "保存期間は24時間。",
                ("時間", "48", "24"),
            ),
            (
                "バッチは30分以内。1時間ごとに実行。",
                "バッチは60分以内。",
                ("分", "30", "60"),
            ),
            (
                "処理は120分。移行は1時間30分。",
                "処理は90分。",
                ("分", "120", "90"),
            ),
            (
                "処理は1時間30分。応答は30分。",
                "処理は1時間20分。応答は1800秒。",
                ("分", "30", "20"),
            ),
            // The sets cannot tell this from the cases above, so an extra candidate is accepted.
            (
                "処理は1時間30分。応答は5分。",
                "処理は90分。",
                ("分", "5", "90"),
            ),
        ] {
            let scan = scan_targets(&[
                ("r.md", &format!("PR-A01 {left}")),
                ("s.md", &format!("SP-B01 PR-A01 {right}")),
            ]);
            let got: Vec<_> = scan
                .numeric_conflicts
                .iter()
                .map(|c| (c.unit.as_str(), c.value_a.as_str(), c.value_b.as_str()))
                .collect();
            assert_eq!(got, [expected], "{left} {right}");
        }
    }

    #[test]
    fn halves_and_kanji_parts_make_compound_durations() {
        let mut wrong = vec![];
        for (left, right, expected) in [
            ("1時間半", "90分", ""),
            ("一時間半", "90分", ""),
            ("一時間三十分", "90分", ""),
            ("1時間と三十分", "90分", ""),
            ("1日十二時間", "36時間", ""),
            ("二時間五分", "125分", ""),
            ("1時間半", "1時間30分", ""),
            ("1時間半と10分", "100分", ""),
            ("1年半", "18か月", ""),
            ("1時間半", "2時間半", "時間 1 vs 2"),
            ("一時間三十分", "一時間二十分", "分 30 vs 20"),
            ("1時間半。応答は5分", "90分。応答は5分", ""),
            ("1時間半。応答は5分", "90分。応答は7分", "分 5 vs 7"),
            ("一時間三十分。応答は5分", "90分。応答は5分", ""),
            ("一時間三十分。応答は5分", "90分。応答は7分", "分 5 vs 7"),
            (
                "1時間半。点検は2時間10分",
                "1時間30分。点検は2時間10分",
                "分 10 vs 10,30",
            ),
            ("3日半額", "5日", "日 3 vs 5"),
            ("1時間と十分な余裕", "30分", "分 60 vs 30"),
            ("1時間百二十分", "30分", "分 60 vs 30"),
            ("三十分", "90分", ""),
            (
                "1時間30分。点検は2時間半",
                "1時間20分",
                "分 30 vs 20 / 時間 1,2 vs 1",
            ),
            (
                "1時間30分。点検は2時間半",
                "1時間20分。点検は3時間",
                "分 30 vs 20 / 時間 1,2 vs 1,3",
            ),
            (
                "1時間半。点検は2時間10分",
                "1時間30分。点検は2時間20分",
                "分 10 vs 20,30",
            ),
            ("3日半休", "5日", "日 3 vs 5"),
            ("10年半ば", "5年", "年 10 vs 5"),
        ] {
            let req = format!("PR-A01 処理は{left}。");
            let spec = format!("SP-B01 PR-A01 処理は{right}。");
            let scan = scan_targets(&[("r.md", &req), ("s.md", &spec)]);
            let got: Vec<_> = scan
                .numeric_conflicts
                .iter()
                .map(|c| format!("{} {} vs {}", c.unit, c.value_a, c.value_b))
                .collect();
            if got.join(" / ") != expected {
                wrong.push(format!("{left} / {right}: {got:?}"));
            }
        }
        for (left, right, mismatch, overlap) in [
            ("1時間半以内", "1時間半未満", true, false),
            ("1時間半以内", "1時間半以下", false, true),
            ("1時間半以内", "1時間未満", false, false),
            ("1時間半", "1時間", false, false),
            ("1年半", "1年", false, false),
            ("1年半以内", "1年半未満", true, false),
            ("1年半と2か月", "1年と2か月", false, false),
            ("1年半と2か月", "1年半と2か月", false, true),
        ] {
            let scan = scan_targets(&[
                ("one.md", &format!("PR-A01 返品受付期限は{left}。")),
                ("two.md", &format!("PR-B01 返品受付期限は{right}。")),
            ]);
            let got = (
                !scan.bound_mismatches.is_empty(),
                !scan.requirement_overlaps.is_empty(),
            );
            if got != (mismatch, overlap) {
                wrong.push(format!("{left} / {right}: {got:?}"));
            }
        }
        // The half is not a number the document states.
        let scattered = scan_targets(&[
            ("a.md", "PR-A01 処理は1時間半。"),
            ("a.rs", "fn wait() -> u32 {\n    30\n}\n"),
        ]);
        if scattered
            .principles
            .iter()
            .any(|f| f.rule == "ssot_scattered_value")
        {
            wrong.push("half read as 30".into());
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn unrelated_durations_do_not_hide_a_conflict_in_the_same_unit() {
        for (left, right, expected) in [
            (
                "保存期間は30日。応答は5秒以内。",
                "保存期間は14日。",
                ("日", "30", "14"),
            ),
            (
                "1日1回のバッチは30分以内。",
                "バッチは60分以内。",
                ("分", "30", "60"),
            ),
            (
                "保存期間は30日。処理は1時間30分。",
                "保存期間は14日。処理は90分。",
                ("日", "30", "14"),
            ),
            (
                "保存期間は30日。停止は1日と2時間以内。",
                "保存期間は14日。",
                ("日", "30", "14"),
            ),
            (
                "処理は1時間30分。応答は30分以内。",
                "応答は60分以内。",
                ("分", "30", "60"),
            ),
        ] {
            let scan = scan_targets(&[
                ("r.md", &format!("PR-A01 {left}")),
                ("s.md", &format!("SP-B01 PR-A01 {right}")),
            ]);
            let got: Vec<_> = scan
                .numeric_conflicts
                .iter()
                .map(|c| (c.unit.as_str(), c.value_a.as_str(), c.value_b.as_str()))
                .collect();
            assert_eq!(got, [expected], "{left} {right}");
        }
    }

    #[test]
    fn compare_inclusive_and_strict_bounds_after_conversion() {
        let classes = [
            ("以上", 0),
            ("以下", 1),
            ("以内", 1),
            ("未満", 2),
            ("超", 3),
            ("超過", 3),
        ];
        for (left, x) in classes {
            for (right, y) in classes {
                let req = format!("PR-A01 返品受付期限は1週{left}。");
                let other = format!("PR-B01 返品受付期限は7日{right}。");
                let scan = scan_targets(&[("one.md", &req), ("two.md", &other)]);
                assert_eq!(scan.bound_mismatches.is_empty(), x == y, "{left}/{right}");
                assert_eq!(
                    scan.requirement_overlaps.is_empty(),
                    x != y,
                    "{left}/{right}"
                );
                assert!(scan.numeric_conflicts.is_empty());
            }
        }
        let strict = scan_targets(&[
            ("one.md", "PR-A01 連続稼働の下限は30分間以上。"),
            ("two.md", "PR-B01 連続稼働の下限は30分超。"),
        ]);
        assert_eq!(strict.bound_mismatches, [(0, 1, "以上", "超")]);
        for duration in ["7日間", "7 日間 ", "1週間"] {
            let req = format!("PR-A01 返品受付期限は{duration}以内。");
            let scan = scan_targets(&[
                ("one.md", &req),
                ("two.md", "PR-B01 返品受付期限は7日未満。"),
            ]);
            assert_eq!(
                scan.bound_mismatches,
                [(0, 1, "以内", "未満")],
                "{duration}"
            );
            assert!(scan.requirement_overlaps.is_empty(), "{duration}");
        }
        let multiple = scan_targets(&[
            ("one.md", "PR-A01 返品受付期限は7日以内、発送は7日以上。"),
            ("two.md", "PR-B01 返品受付期限は7日未満。"),
        ]);
        assert!(multiple.bound_mismatches.is_empty());
    }

    #[test]
    fn matching_quantities_need_shared_terms_across_requirements() {
        let scan = scan_targets(&[
            (
                "one.md",
                "PR-A01 返品受付期限は一週間以内。\nPR-A02 国内配送料金は5,000円。",
            ),
            (
                "two.md",
                "PR-B01 返品受付期限は7日まで。\nPR-B02 国内配送料金は5000円。\nPR-B03 入金から7日。",
            ),
        ]);
        assert_eq!(scan.requirement_overlaps, [(0, 2), (1, 3)]);
        assert!(scan.numeric_conflicts.is_empty());
    }

    #[test]
    fn marked_historical_quantity_does_not_hide_a_stale_requirement() {
        let current = scan_targets(&[
            ("a.md", "PR-A01 旧版は7日。現在は30日。"),
            ("b.md", "SP-B01 PR-A01 30日。"),
        ]);
        assert!(current.numeric_conflicts.is_empty());
        let scan = scan_targets(&[
            ("one.md", "PR-A01 保存は30日。旧版は14日。"),
            ("two.md", "SP-B01 PR-A01 14日で消去。"),
        ]);
        assert_eq!(scan.numeric_conflicts.len(), 1);
        assert_eq!(scan.numeric_conflicts[0].value_a, "30");
        assert_eq!(scan.numeric_conflicts[0].value_b, "14");
        for spec in [
            "SP-B01 PR-A01 旧版は14日。現在は30日。",
            "SP-B01（PR-A01）: 旧版は14日。現在は30日。",
            "SP-B01 (PR-A01, PR-A01) 旧版は14日。現在は30日。",
            "#### SP-B01 保存\nPR-A01 に従い30日。\n- 旧版は14日。",
            "#### SP-B01 保存\nPR-A01 に従い30日。\n  1. **旧版は14日**。",
            "#### SP-B01 保存\nPR-A01 に従い30日。\n- PR-A01 旧版は14日。",
        ] {
            let scan = scan_targets(&[("a.md", "PR-A01 期間は30日。"), ("b.md", spec)]);
            assert!(scan.numeric_conflicts.is_empty(), "{spec}");
        }
        for (spec, value) in [
            ("SP-B01 PR-A01 （旧版は14日）現在は7日。", "14,7"),
            ("SP-B01 （PR-A01 旧版は14日）現在は7日。", "14,7"),
            (
                "#### SP-B01 保存\nPR-A01 に従う。\n| 旧版は14日 | 現在は7日 |",
                "14,7",
            ),
            (
                "#### SP-B01 保存\nPR-A01 に従う。\n- ~~旧版は14日~~ 7日",
                "14,7",
            ),
        ] {
            let scan = scan_targets(&[("a.md", "PR-A01 期間は30日。"), ("b.md", spec)]);
            let got: Vec<_> = scan
                .numeric_conflicts
                .iter()
                .map(|c| (c.value_a.as_str(), c.value_b.as_str()))
                .collect();
            assert_eq!(got, [("30", value)], "{spec}");
        }
        let inline = scan_targets(&[
            ("a.md", "PR-A01 割引は20%。"),
            ("b.md", "SP-B01 PR-A01 30%（旧版は14%）。"),
        ]);
        assert_eq!(inline.numeric_conflicts.len(), 1);
        assert_eq!(inline.numeric_conflicts[0].value_b, "14,30");
    }

    #[test]
    fn same_file_overlaps_and_numeric_conflicts_are_detected() {
        let doc = "#### PR-AUTH-01 復元期限\nアカウントの復元期限は 7 日とする。\n#### PR-AUTH-02 猶予期間\nアカウントの復元期限は 30 日とする。\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("prd.md", doc)],
        })
        .unwrap();
        assert_eq!(result.same_file_overlaps, vec![(0, 1)]);
        assert_eq!(result.numeric_conflicts.len(), 1);
        assert_eq!(result.numeric_conflicts[0].unit, "日");
        assert_eq!(result.numeric_conflicts[0].value_a, "7");
        assert_eq!(result.numeric_conflicts[0].value_b, "30");
    }

    #[test]
    fn multi_hop_drift_tracks_pr_to_spec_to_design_to_readme() {
        let pr = |days| format!("#### PR-AUTH-01 復元\n復元期限は {days} 日とする。\n");
        let sp = "#### SP-AUTH-01 復元仕様\nPR-AUTH-01 に従い 30 日保持する。\n";
        let design = "## 認証設計\nSP-AUTH-01 を実装する設計。\n";
        let readme = "## 運用手順\n[認証設計](design.md#認証設計) に従う。\n";
        let result = scan(Input {
            previous: vec![
                source("docs/prd.md", &pr(30)),
                source("docs/spec.md", sp),
                source("docs/design.md", design),
                source("docs/README.md", readme),
            ],
            targets: vec![
                source("docs/prd.md", &pr(7)),
                source("docs/spec.md", sp),
                source("docs/design.md", design),
                source("docs/README.md", readme),
            ],
        })
        .unwrap();
        assert!(result.pairs.contains(&("changed_pr_unchanged_sp", 0, 1)));
        assert!(result.pairs.contains(&("stale_downstream", 0, 2)));
        assert!(result.pairs.contains(&("stale_downstream", 0, 3)));
        assert!(
            result
                .drift_paths
                .iter()
                .any(|d| d.from == 0 && d.to == 3 && d.path == vec![0, 1, 2, 3])
        );
    }

    #[test]
    fn fenced_links_and_numbers_are_ignored() {
        let doc = "## 設計\n```md\n[壊れたリンク](missing.md)\n復元期限は 999 日\n```\n復元期限は 30 日。\n## 運用\n復元期限は 30 日。\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![fenced("design.md", doc, 1..=4)],
        })
        .unwrap();
        assert!(result.unresolved_links.is_empty());
        assert_eq!(result.same_file_overlaps, vec![(0, 1)]);
        assert!(result.numeric_conflicts.is_empty());
    }

    #[test]
    fn line_items_under_a_general_heading_stay_items() {
        let result = scan_targets(&[
            (
                "p.md",
                "# 要求\nPR-A01 保管\n補足は [設計](missing.md)\nPR-A02 削除\n",
            ),
            ("s.md", "# 仕様\nSP-A01 PR-A01\nSP-A02 PR-A02\n"),
        ]);
        // 0: 要求, 1-2: PR, 3-4: SP; a heading holding only items is not a section.
        assert_eq!(result.indexed, 5);
        assert_eq!(
            result.pairs,
            BTreeSet::from([("trace", 1, 3), ("trace", 2, 4)])
        );
        assert!(result.unresolved.is_empty());
        assert_eq!(
            links(&result),
            [(0, 3, "missing.md", LinkFailure::FileNotInTargets)]
        );
    }

    #[test]
    fn a_line_citing_a_headed_item_is_a_reference() {
        let cite = "## 設計\nSP-A01 を実装する。\n";
        let spec = "#### SP-A01 保管\n";
        for targets in [
            [("s.md", spec), ("d.md", cite)],
            [("d.md", cite), ("s.md", spec)],
        ] {
            let result = scan_targets(&targets);
            assert_eq!(result.indexed, 2);
            assert_eq!(result.pairs.len(), 1);
            assert_eq!(result.pairs.first().unwrap().0, "trace");
        }
        // Without a heading above it, the line can only be a second definition.
        let twice = scan(Input {
            previous: vec![],
            targets: vec![source("s.md", spec), source("t.md", "SP-A01 保管\n")],
        });
        assert!(twice.unwrap_err().contains("duplicate item SP-A01"));
    }

    #[test]
    fn a_heading_inside_another_item_defines_nothing() {
        let result = scan_targets(&[
            ("a.md", "#### PR-A01 保管\n##### SP-A01 の扱い\n本文\n"),
            ("b.md", "# 仕様\nSP-A01 PR-A01\n"),
        ]);
        assert_eq!(result.indexed, 2);
        assert_eq!(result.pairs, BTreeSet::from([("trace", 0, 1)]));
        assert_eq!((result.sites[&1].file, result.sites[&1].start), (1, 2));
    }

    #[test]
    fn a_citing_line_reads_the_same_in_both_versions() {
        let design = "## 設計\n方針。\nSP-A01 に従う。\nSP-A02 に従う。\n";
        let old = "#### SP-A01 保管\n30 日\n";
        // SP-A02 gains its heading only in the current version.
        let result = scan_versions(
            &[("s.md", old), ("d.md", design)],
            &[
                ("s.md", "#### SP-A01 保管\n7 日\n#### SP-A02 新規\n"),
                ("d.md", design),
            ],
        );
        assert_eq!(paths(&result), [&[0, 2]]);
        // SP-A02 loses its heading: the citation dangles instead of becoming a definition.
        let both = format!("{old}#### SP-A02 旧\n");
        let result = scan_versions(
            &[("s.md", &both), ("d.md", design)],
            &[("s.md", old), ("d.md", design)],
        );
        assert_eq!(result.unresolved, ["SP-A02"]);
    }

    #[test]
    fn a_link_alone_is_not_a_trace() {
        let spec = |cite| format!("#### SP-A01 仕様\n[要求](p.md#pr-a01-保管) {cite}\n");
        for (cite, unchanged, changed) in [
            ("", "doc_link", "doc_link"),
            ("PR-A01", "trace", "changed_pr_unchanged_sp"),
        ] {
            let spec = spec(cite);
            let new = [("p.md", "#### PR-A01 保管\n7 日\n"), ("s.md", &spec)];
            let old = [("p.md", "#### PR-A01 保管\n30 日\n"), ("s.md", &spec)];
            for (previous, kind) in [(&new, unchanged), (&old, changed)] {
                let result = scan_versions(previous, &new);
                assert_eq!(result.pairs, BTreeSet::from([(kind, 0, 1)]));
            }
        }
    }

    #[test]
    fn a_section_ends_before_the_next_heading_of_any_depth() {
        let result = scan_targets(&[(
            "a.md",
            "# 設計\n## 甲\n復元期限は 7 日。\n## 乙\n復元期限は 30 日。\n",
        )]);
        assert_eq!(result.same_file_overlaps, [(1, 2)]);
        assert_eq!(result.numeric_conflicts.len(), 1);
        assert_eq!((result.sites[&1].start, result.sites[&1].end), (2, 3));

        let edit = |days| format!("# 設計\n## 甲\n期限は {days} 日。\n## 乙\n[親](#設計)\n");
        let result = scan_versions(&[("a.md", &edit(30))], &[("a.md", &edit(7))]);
        assert_eq!(paths(&result), [&[1, 2]]);
    }

    #[test]
    fn links_to_existing_headings_and_files_are_never_unresolved() {
        for (target, anchor) in [
            // Headings without own text, holding only a traceability table, and inside an item.
            ("## 一覧\n#### PR-A01 保管\n", "一覧"),
            (
                "## 対応表\n| 要求 ID | 仕様項目 ID |\n|---|---|\n#### PR-A01 保管\n",
                "対応表",
            ),
            ("#### PR-A01 保管\n##### 補足\n本文\n", "補足"),
            ("#### PR-A01 保管\n", "pr-a01-保管"),
            // Repeated headings, including one that collides with a generated number.
            ("## 例\n甲\n## 例\n乙\n", "例-1"),
            ("## 例\n甲\n## 例-1\n乙\n## 例\n丙\n", "例-2"),
            // Removed punctuation keeps both hyphens, so these two are not repeats.
            ("## A & B\n甲\n## A B\n乙\n", "a--b"),
            ("## A & B\n甲\n## A B\n乙\n", "a-b"),
            ("## 認証\n甲\n", "%E8%AA%8D%E8%A8%BC"),
        ] {
            let link = format!("## 入口\n[先](t.md#{anchor})\n");
            let result = scan_targets(&[("t.md", target), ("r.md", &link)]);
            assert_eq!(links(&result), [], "{target}");
            assert!(
                result.pairs.iter().any(|p| p.0 == "doc_link"),
                "{target} #{anchor}"
            );
        }
        for (path, target) in [("notes.md", "notes.md"), ("my doc.md", "my%20doc.md")] {
            let link = format!("## 入口\n[先]({target})\n");
            let result = scan_targets(&[(path, "見出しなし\n"), ("r.md", &link)]);
            assert_eq!(links(&result), [], "{target}");
        }
        for (anchor, reason) in [
            ("t.md#例-2", LinkFailure::AnchorNotFound),
            ("t.md#%E8%AA", LinkFailure::AnchorNotFound),
            ("t%2.md", LinkFailure::FileNotInTargets),
        ] {
            let link = format!("## 入口\n[先]({anchor})\n");
            let result = scan_targets(&[("t.md", "## 例\n甲\n## 例\n乙\n"), ("r.md", &link)]);
            assert_eq!(links(&result), [(1, 2, anchor, reason)]);
        }
    }

    #[test]
    fn similar_anchors_reach_their_own_sections() {
        for (first, second, anchors) in [
            ("例", "例", ["例", "例-1"]),
            ("A & B", "A B", ["a--b", "a-b"]),
            ("要求\u{3000}仕様", "要求 仕様", ["要求仕様", "要求-仕様"]),
            (
                "[設計](https://e.test/a) 書",
                "`[a](b)` 例",
                ["設計-書", "ab-例"],
            ),
        ] {
            for (index, anchor) in anchors.iter().enumerate() {
                let text = format!("## {first}\n甲\n## {second}\n乙\n## 参照\n[先](#{anchor})\n");
                let result = scan_targets(&[("a.md", &text)]);
                assert_eq!(
                    result.pairs,
                    BTreeSet::from([("doc_link", index, 2)]),
                    "{anchor}"
                );
            }
        }
    }

    #[test]
    fn unresolved_links_are_located_per_source() {
        let text = "## 甲\n本文\n[x](../README.md)\n";
        let result = scan_targets(&[("a/one.md", text), ("b/two.md", text)]);
        assert_eq!(
            links(&result),
            [
                (0, 3, "../README.md", LinkFailure::FileNotInTargets),
                (1, 3, "../README.md", LinkFailure::FileNotInTargets),
            ]
        );
    }

    #[test]
    fn only_rendered_links_are_extracted() {
        for (text, targets) in [
            ("`[名前](x.md)`", vec![]),
            ("``例 ` [名前](x.md)``", vec![]),
            ("- [ ] `[名前](x.md)`", vec![]),
            ("\\[名前](x.md)", vec![]),
            ("![図](x.md)", vec![]),
            ("[`name`](x.md)", vec!["x.md"]),
            ("[`]` の例](x.md)", vec!["x.md"]),
            ("[a [b] c](x.md)", vec!["x.md"]),
            ("[未完 [名前](x.md)", vec!["x.md"]),
            ("閉じない ` と [名前](x.md)", vec!["x.md"]),
        ] {
            let result = scan_targets(&[("a.md", &format!("## 甲\n{text}\n"))]);
            let found: Vec<_> = links(&result).iter().map(|l| l.2).collect();
            assert_eq!(found, targets, "{text}");
        }
    }

    #[test]
    fn quantities_read_separators_and_skip_dates_and_ordinals() {
        for (text, expected) in [
            ("1,000 日", Some("1000")),
            ("1000 日", Some("1000")),
            ("12,345,678.5 日", Some("12345678.5")),
            ("1,2 日", Some("2")),
            ("30 日", Some("30")),
            ("3 か月 7 日", None), // never compare just the day component
            ("7 日目安", Some("7")),
            ("7 日目途", Some("7")),
            ("7 日目処", Some("7")),
            ("第 7 日", None),
            ("第7日", None),
            ("到着次第 3 日以内", Some("3")),
            ("2026年12月27日", None),
            ("2026 年 12 月 27 日", None),
            ("12月27日", None),
            ("2026-12-27 日", None),
            ("2026年12月27日から 7 日", Some("7")),
            ("3 日目", None),
        ] {
            assert_eq!(days(text).as_deref(), expected, "{text}");
        }
        for (text, conflicts) in [
            ("1900 年", 0),
            ("2099 年度", 0),
            ("2026 年間", 1),
            ("1899 年", 1),
            ("2100 年", 1),
        ] {
            let doc = format!("## 甲\n`shared_key` {text}\n## 乙\n`shared_key` 5 年\n");
            let result = scan_targets(&[("a.md", &doc)]);
            assert_eq!(result.same_file_overlaps, [(0, 1)]);
            assert_eq!(result.numeric_conflicts.len(), conflicts, "{text}");
        }
        // An ordinal must not fall back to a shorter unit.
        let result = scan_targets(&[(
            "a.md",
            "## 甲\n`shared_key` 3 週間目\n## 乙\n`shared_key` 5 週\n",
        )]);
        assert_eq!(result.same_file_overlaps, [(0, 1)]);
        assert!(result.numeric_conflicts.is_empty());
    }

    #[test]
    fn a_change_anywhere_in_the_linked_scope_reaches_the_link() {
        let design =
            |days| format!("# 設計\n\n## 認証\n概要\n\n### 期限\n{days} 日\n\n## 運用\n手順\n");
        for (target, reached) in [
            ("design.md", true),
            ("design.md#設計", true),
            ("design.md#認証", true),
            ("design.md#期限", true),
            ("design.md#運用", false),
        ] {
            let readme = format!("## 案内\n[設計]({target})\n");
            let result = scan_versions(
                &[("old/design.md", &design(30)), ("old/README.md", &readme)],
                &[("new/design.md", &design(7)), ("new/README.md", &readme)],
            );
            let expected: &[&[usize]] = if reached { &[&[2, 4]] } else { &[] };
            assert_eq!(paths(&result), expected, "{target}");
            // The scope does not multiply the reported links.
            let count = result.pairs.iter().filter(|p| p.0 == "doc_link").count();
            assert_eq!(count, 1);
        }
    }

    #[test]
    fn a_link_to_the_whole_own_file_is_not_a_dependency() {
        let text = |days| format!("## 甲\n{days} 日\n## 乙\n[先頭](a.md) [先頭](#)\n");
        let result = scan_versions(&[("a.md", &text(30))], &[("a.md", &text(7))]);
        assert!(result.pairs.is_empty() && result.drift_paths.is_empty());
        assert_eq!(links(&result), []);
    }

    #[test]
    fn sections_are_compared_with_the_same_file_and_occurrence() {
        let readme = |days| format!("## 概要\n{days} 日\n## 参照\n[概要](#概要)\n");
        let (old, new) = (readme(30), readme(7));
        for (previous, targets, expected, uncompared) in [
            // `b` changed; `a` has no previous version.
            (
                vec![("old/b/README.md", &old)],
                vec![("new/a/README.md", &old), ("new/b/README.md", &new)],
                vec![vec![2, 3]],
                vec![0],
            ),
            // The root file pairs up once the longer match is taken.
            (
                vec![("old/README.md", &old), ("old/b/README.md", &old)],
                vec![("new/README.md", &new), ("new/b/README.md", &old)],
                vec![vec![0, 1]],
                vec![],
            ),
            // One previous file fits both equally, so neither is compared.
            (
                vec![("old/README.md", &old)],
                vec![("new/a/README.md", &old), ("new/b/README.md", &new)],
                vec![],
                vec![0, 1],
            ),
        ] {
            let previous: Vec<_> = previous.iter().map(|(p, t)| (*p, t.as_str())).collect();
            let targets: Vec<_> = targets.iter().map(|(p, t)| (*p, t.as_str())).collect();
            let result = scan_versions(&previous, &targets);
            assert_eq!(paths(&result), expected, "{previous:?}");
            assert_eq!(result.uncompared_files, uncompared, "{previous:?}");
        }

        // A repeated heading keeps its counterpart when lines above it move.
        let text = |lead, days| format!("## 例\n{lead}\n## 例\n{days} 日\n## 参照\n[例](#例-1)\n");
        let result = scan_versions(
            &[("a.md", &text("甲", 30))],
            &[("a.md", &text("甲\n甲", 7))],
        );
        assert_eq!(paths(&result), [&[1, 2]]);
    }

    #[test]
    fn references_from_same_named_sections_stay_apart() {
        let empty = "\n\n## 概要\n本文\n";
        let result = scan_targets(&[
            ("p.md", "#### PR-A01 保管\n"),
            ("a/README.md", empty),
            ("b/README.md", empty),
            ("c/README.md", "\n\n## 概要\nPR-A01\n"),
        ]);
        assert_eq!(result.pairs, BTreeSet::from([("trace", 0, 3)]));
    }

    #[test]
    fn features_too_common_among_documents_are_disclosed() {
        let sections = |count, text: &str| -> String {
            (0..count)
                .map(|i| format!("## {i}\n{text} {i} 日\n"))
                .collect()
        };
        for (count, text, grams, identifiers) in [
            (4, "`abc-def`", 0, 0),
            (5, "`abc-def`", 0, 1),
            (4, "保管期間", 0, 0),
            (5, "保管期間", 1, 0),
        ] {
            let result = scan_targets(&[("a.md", &sections(count, text))]);
            assert_eq!(
                (
                    result.ignored_common_doc_grams,
                    result.ignored_common_identifiers
                ),
                (grams, identifiers),
                "{count} {text}"
            );
            let expected = if count == 5 { 0 } else { 6 };
            assert_eq!(result.numeric_conflicts.len(), expected);
            assert_eq!(result.ignored_common_grams, 0);
        }
    }

    #[test]
    fn oversized_document_comparisons_ask_to_narrow_the_target() {
        // Each identifier joins four sections (six pairs), under the commonness threshold.
        let sections = |groups: usize, days: bool| -> String {
            (0..groups * 4)
                .map(|i| {
                    let value = if days { i } else { 0 };
                    format!("## {i}\n`key-{}` {value} 日\n", i / 4)
                })
                .collect()
        };
        let run = |targets: Vec<Source>, previous: Vec<Source>| {
            scan(Input { previous, targets }).map(|r| {
                (
                    r.same_file_overlaps.len(),
                    r.numeric_conflicts.len(),
                    r.drift_paths.len(),
                )
            })
        };
        let error = Err("too many candidates: narrow --target".to_owned());
        let one = |text: &str| vec![source("a.md", text)];
        assert_eq!(run(one(&sections(1_666, false)), vec![]), Ok((9_996, 0, 0)));
        assert_eq!(run(one(&sections(1_667, false)), vec![]), error);

        // The same values split over two files leave only numeric conflicts to overflow.
        let split = |groups: usize| {
            let half = |odd: usize| -> String {
                (0..groups * 4)
                    .filter(|i| i % 2 == odd)
                    .map(|i| format!("## {i}\n`key-{}` {i} 日 {i} 分 {i} 秒\n", i / 4))
                    .collect()
            };
            vec![source("a.md", &half(0)), source("b.md", &half(1))]
        };
        assert_eq!(run(split(555), vec![]), Ok((1_110, 9_990, 0)));
        assert_eq!(run(split(556), vec![]), error);

        // Every changed section reaches every unchanged reader of the file.
        let drift = |changed: usize| {
            let design = |text: &str| -> String {
                (0..changed).map(|i| format!("## {i}\n{text}\n")).collect()
            };
            let readers: String = (0..100).map(|i| format!("## {i}\n[x](d.md)\n")).collect();
            run(
                vec![source("d.md", &design("新")), source("r.md", &readers)],
                vec![source("d.md", &design("旧")), source("r.md", &readers)],
            )
        };
        assert_eq!(drift(100), Ok((0, 0, 10_000)));
        assert_eq!(drift(101), error);
    }

    #[test]
    fn duplicate_inline_and_table_refs_count_once_against_limit() {
        // 6,000 inline refs followed by the same 6,000 table links must stay at 6,000 pairs
        // (under MAX_PENDING_REFS = 10,000), matching pre-refactor behavior.
        let mut pr = String::new();
        let mut sp = String::new();
        let mut table = String::from("| 要求 ID | 仕様項目 ID |\n|---|---|\n");
        for i in 0..6_000 {
            pr.push_str(&format!("PR-A{i:04} 項目\n"));
            sp.push_str(&format!("SP-A{i:04} PR-A{i:04}\n"));
            table.push_str(&format!("| PR-A{i:04} | SP-A{i:04} |\n"));
        }
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("pr.md", &pr),
                source("sp.md", &sp),
                source("table.md", &table),
            ],
        })
        .unwrap();
        assert_eq!(result.pairs.len(), 6_000);
    }

    #[test]
    fn multi_language_extraction_and_cross_layer_bridge_drift() {
        let pr = |days| format!("#### PR-AUTH-01 復元\n復元期限は {days} 日とする。\n");
        let sp = "#### SP-AUTH-01 復元仕様\nPR-AUTH-01 に従い `verify_token` で期限を検証する。\n";
        let ts_auth = "// SP-AUTH-01\nexport function verify_token(days: number): boolean {\n  return days <= 30;\n}\n";
        let ts_test = "import { verify_token } from './auth';\ntest('token expiry', () => {\n  verify_token(30);\n});\n";
        let py_util = "def check_retry():\n    return 30\n";
        let result = scan(Input {
            previous: vec![
                source("docs/prd.md", &pr(30)),
                source("docs/spec.md", sp),
                source("src/auth.ts", ts_auth),
                source("src/auth.test.ts", ts_test),
                source("scripts/util.py", py_util),
            ],
            targets: vec![
                source("docs/prd.md", &pr(7)),
                source("docs/spec.md", sp),
                source("src/auth.ts", ts_auth),
                source("src/auth.test.ts", ts_test),
                source("scripts/util.py", py_util),
            ],
        })
        .unwrap();
        // PR(0) -> SP(1) -> verify_token(2) -> token expiry(3)
        assert!(result.pairs.contains(&("changed_pr_unchanged_sp", 0, 1)));
        assert!(result.pairs.contains(&("bridge", 1, 2)));
        assert!(result.pairs.contains(&("call", 2, 3)));
        assert!(result.pairs.contains(&("dry", 2, 3)));
        assert!(result.pairs.contains(&("dry", 2, 4)));
        assert!(
            result
                .drift_paths
                .iter()
                .any(|d| d.from == 0 && d.to == 3 && d.path == vec![0, 1, 2, 3])
        );
    }

    #[test]
    fn rust_trait_default_method_and_unresolved_code_doc_ref() {
        let rs = "trait Policy {\n    // SP-MISSING-99\n    fn default_ttl(&self) -> u32 { 42 }\n}\nfn caller(p: &dyn Policy) { p.default_ttl(); }\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("src/policy.rs", rs)],
        })
        .unwrap();
        assert_eq!(result.unresolved, vec!["SP-MISSING-99"]);
        assert!(result.pairs.contains(&("call", 0, 1)));
    }

    #[test]
    fn reject_syntax_errors_across_languages() {
        for bad in [
            source("bad.rs", "fn broken("),
            source("bad.ts", "export function broken( {"),
            source("bad.js", "function broken( {"),
            source("bad.py", "def broken(\n"),
            source("bad.txt", "unsupported"),
        ] {
            assert!(
                scan(Input {
                    targets: vec![bad],
                    previous: vec![],
                })
                .is_err()
            );
        }
    }

    /// Pairs of one kind as `(name, name)`, so that expectations do not depend on indices.
    fn named_pairs<'a>(result: &'a Scan, kind: &str) -> Vec<(&'a str, &'a str)> {
        let name = |index: &usize| result.sites[index].name.as_str();
        let mut pairs: Vec<_> = result
            .pairs
            .iter()
            .filter(|(k, _, _)| *k == kind)
            .map(|(_, a, b)| (name(a), name(b)))
            .collect();
        pairs.sort();
        pairs
    }

    fn drifts(result: &Scan) -> Vec<(&str, &str)> {
        let name = |index: usize| result.sites[&index].name.as_str();
        let drifts = result.drift_paths.iter();
        drifts.map(|d| (name(d.from), name(d.to))).collect()
    }

    #[test]
    fn comments_above_wrapped_definitions_bridge_to_the_spec() {
        // The spec names no identifier, so only the comment can make the bridge.
        for (path, code, expected) in [
            ("a.ts", "// SP-X-01\nexport function f() {}\n", &["f"][..]),
            ("a.ts", "// SP-X-01\nexport default class C {}\n", &["C"]),
            ("a.ts", "// SP-X-01\nexport interface I {}\n", &["I"]),
            ("a.ts", "// SP-X-01\nexport enum E { A }\n", &["E"]),
            ("a.ts", "// SP-X-01\nexport abstract class C {}\n", &["C"]),
            (
                "a.ts",
                "class C {\n  // SP-X-01\n  @log()\n  m() {}\n}\n",
                &["C", "m"],
            ),
            ("a.js", "// SP-X-01\nconst MAX = 5;\n", &["MAX"]),
            ("a.js", "// SP-X-01\nexport const f = () => {};\n", &["f"]),
            ("a.js", "// SP-X-01\nfunction* g() {}\n", &["g"]),
            ("a.js", "// SP-X-01\ntest('t', () => {});\n", &["t"]),
            ("a.rs", "/// SP-X-01\n#[test]\nfn f() {}\n", &["f"]),
            (
                "a.rs",
                "/// SP-X-01\n/// more\n#[derive(Debug)]\n// why\nstruct S;\n",
                &["S"],
            ),
            ("a.py", "# SP-X-01\n@dec\ndef f():\n    pass\n", &["f"]),
            ("a.py", "# SP-X-01\n@dec\nclass C:\n    pass\n", &["C"]),
            (
                "a.py",
                "class C:\n    # SP-X-01\n    def m(self):\n        pass\n",
                &["C", "m"],
            ),
            ("a.ts", "// SP-X-01\ndeclare class C {}\n", &["C"]),
            ("a.ts", "// SP-X-01\nexport declare class C {}\n", &["C"]),
            ("a.py", "# SP-X-01\nA = B = 1\n", &["A", "B"]),
            // A comment ending the line of an attribute or decorator belongs to the definition.
            (
                "a.rs",
                "/// SP-X-01\n#[derive(Debug)] // why\nstruct S;\n",
                &["S"],
            ),
            ("a.rs", "#[derive(Debug)] // SP-X-01\nstruct S;\n", &["S"]),
            (
                "a.ts",
                "class C {\n  // SP-X-01\n  @log() // why\n  m() {}\n}\n",
                &["C", "m"],
            ),
            (
                "a.ts",
                "// SP-X-01\n@log() // why\nexport class C {}\n",
                &["C"],
            ),
            (
                "a.py",
                "# SP-X-01\n@dec  # why\ndef f():\n    pass\n",
                &["f"],
            ),
            (
                "a.rs",
                "fn f() {} // SP-X-01\n#[inline] // why\nfn g() {}\n",
                &[],
            ),
            // A comment ending a line of code describes that line, not the next definition.
            ("a.rs", "fn f() {} // SP-X-01\nfn g() {}\n", &[]),
            ("a.ts", "f(); // SP-X-01\nexport function g() {}\n", &[]),
            ("a.py", "import a  # SP-X-01\ndef g():\n    pass\n", &[]),
            // The comment above a class belongs to the class alone.
            (
                "a.py",
                "# SP-X-01\nclass C:\n    def m(self):\n        pass\n",
                &["C"],
            ),
        ] {
            let result = scan_targets(&[("s.md", "#### SP-X-01 仕様\n本文\n"), (path, code)]);
            let bridges = named_pairs(&result, "bridge");
            let to: Vec<_> = bridges.iter().map(|(_, to)| *to).collect();
            assert_eq!(to, expected, "{code}");
        }
    }

    #[test]
    fn code_paths_in_documents_bridge_per_document() {
        let bridged = |targets: &[(&str, &str)]| -> Vec<(usize, usize)> {
            let result = scan_targets(targets);
            let file = |index: &usize| result.sites[index].file;
            let bridges = result.pairs.iter().filter(|(k, _, _)| *k == "bridge");
            bridges.map(|(_, a, b)| (file(a), file(b))).collect()
        };
        let ts = "export function f() {}\n";
        for (doc, quoted, code, expected) in [
            ("docs/s.md", "src/auth.ts", "src/auth.ts", true),
            ("/r/docs/s.md", "src/auth.ts", "/r/src/auth.ts", true),
            ("docs/s.md", "../src/auth.ts", "src/auth.ts", true),
            ("docs/s.md", "auth.ts", "docs/auth.ts", true),
            ("docs/s.md", ".ci/auth.ts", ".ci/auth.ts", true),
            ("docs/s.md", "api/auth.ts", "pkg/api/auth.ts", true),
            ("docs/s.md", "auth.ts", "src/auth.ts", false),
            ("docs/s.md", "./src/auth.ts", "src/auth.ts", false),
            ("docs/s.md", "pi/auth.ts", "pkg/api/auth.ts", false),
        ] {
            let text = format!("## 設計\n`{quoted}` を使う\n");
            let expected = if expected { vec![(0, 1)] } else { vec![] };
            assert_eq!(
                bridged(&[(doc, &text), (code, ts)]),
                expected,
                "{doc} {quoted} {code}"
            );
        }

        let text = "## 設計\n`auth.ts` を使う\n";
        let (a, b) = (("a/n.md", text), ("b/n.md", text));
        assert_eq!(bridged(&[a, b, ("a/auth.ts", ts)]), [(0, 2)]);
        assert_eq!(bridged(&[b, a, ("a/auth.ts", ts)]), [(1, 2)]);

        let doc = ("docs/s.md", "## 設計\n`api/auth.ts` を使う\n");
        let ambiguous = [doc, ("x/api/auth.ts", ts), ("y/api/auth.ts", ts)];
        assert_eq!(bridged(&ambiguous), []);
    }

    #[test]
    fn each_import_reaches_its_own_file_and_no_external_one() {
        for (importer, code, files, expected) in [
            (
                "src/a.rs",
                "use crate::{markdown::slugify, ir::{self, G as H}};\nfn user() {}\n",
                &[
                    ("src/markdown.rs", "fn slugify() {}"),
                    ("src/ir.rs", "struct G;"),
                ][..],
                &["G", "slugify"][..],
            ),
            (
                "src/a/b.rs",
                "use super::c::X;\nuse self::d::Y;\nfn user() {}\n",
                &[
                    ("src/a/c.rs", "struct X;"),
                    ("src/a/b/d.rs", "struct Y;"),
                    ("src/c.rs", "struct X;"),
                ],
                &["X", "Y"],
            ),
            (
                "src/lib.rs",
                "mod x;\nuse x::X;\nfn user() {}\n",
                &[("src/x/mod.rs", "struct X;")],
                &["X"],
            ),
            (
                "src/a.rs",
                "use crate::Root;\nuse crate::missing::Root as R;\nfn user() {}\n",
                &[("src/lib.rs", "struct Other;\nstruct Root;")],
                &["Root"],
            ),
            (
                "tests/it.rs",
                "mod common;\nfn user() {}\n",
                &[("tests/common/mod.rs", "fn help() {}")],
                &["help"],
            ),
            (
                "src/a.rs",
                "use std::path::Path;\nuse ::path::Q;\nuse path::P;\nfn user() {}\n",
                &[("src/path.rs", "fn p() {}")],
                &[],
            ),
            (
                "src/a.rs",
                "fn user() {}\nmod tests { use super::*; }\nuse crate::gone::Gone;\n",
                &[
                    ("src/lib.rs", "fn root() {}"),
                    ("src/tests.rs", "fn t() {}"),
                ],
                &[],
            ),
            (
                "a.py",
                "import b, c\ndef user():\n    pass\n",
                &[
                    ("b.py", "def fb():\n    pass\n"),
                    ("c.py", "def fc():\n    pass\n"),
                ],
                &["fb", "fc"],
            ),
            (
                "app/a.py",
                "from config import settings\nfrom pkg import b, c\nfrom .near import n\nfrom .. import up\ndef user():\n    pass\n",
                &[
                    ("app/config.py", "class First: pass\nclass settings: pass\n"),
                    ("lib/settings.py", "class Wrong: pass\n"),
                    ("pkg/b.py", "class B: pass\n"),
                    ("pkg/c/__init__.py", "class C: pass\n"),
                    ("app/near.py", "def n():\n    pass\n"),
                    ("up.py", "class Up: pass\n"),
                ],
                &["B", "C", "Up", "n", "settings"],
            ),
            (
                "src/a.ts",
                "import { x as y } from './x.js';\nimport { b } from './b';\nimport './c';\nimport { d } from '..';\nfunction user() {}\n",
                &[
                    ("src/x.ts", "export class x {}"),
                    ("src/b/index.tsx", "export class b {}"),
                    ("src/c.mjs", "class c {}"),
                    ("index.js", "class d {}"),
                ],
                &["b", "c", "d", "x"],
            ),
            (
                "src/a.ts",
                "import path from 'node:path';\nimport p from 'path';\nimport q from 'lib/path';\nfunction user() {}\n",
                &[("lib/path.ts", "export class P {}")],
                &[],
            ),
            (
                "crates/my-crate/tests/it.rs",
                "use my_crate::config::X;\nfn user() {}\n",
                &[("crates/my-crate/src/config.rs", "struct X;")],
                &["X"],
            ),
            (
                "my_crate/src/main.rs",
                "use my_crate::Y;\nuse other_crate::Z;\nfn user() {}\n",
                &[
                    ("my_crate/src/lib.rs", "struct Y;"),
                    ("other_crate/src/lib.rs", "struct Z;"),
                ],
                &["Y", "Z"],
            ),
            (
                "src/bin/tool.rs",
                "mod helper;\nuse crate::x::X;\nfn user() {}\n",
                &[
                    ("src/bin/helper.rs", "fn help() {}"),
                    ("src/x.rs", "struct X;"),
                ],
                &["help"],
            ),
            (
                "src/bin/tool/main.rs",
                "mod helper;\nfn user() {}\n",
                &[("src/bin/tool/helper.rs", "fn help() {}")],
                &["help"],
            ),
            (
                "src/bin/tool/a.rs",
                "use crate::b::B;\nuse super::Root;\nfn user() {}\n",
                &[
                    ("src/bin/tool/b.rs", "struct B;"),
                    ("src/bin/tool/main.rs", "struct Root;"),
                    ("src/b.rs", "struct B;"),
                ],
                &["B", "Root"],
            ),
            (
                "src/a.rs",
                "use crate::{Alias, Config};\nfn user() {}\n",
                &[
                    (
                        "src/lib.rs",
                        "pub use config::Config;\nmod config;\ntype Alias = u8;\n",
                    ),
                    ("src/config.rs", "struct First;\nstruct Config;"),
                ],
                &["Alias", "Config"],
            ),
            (
                "r/tests/test_a.py",
                "from pkg.auth import verify\ndef user():\n    pass\n",
                &[(
                    "r/src/pkg/auth.py",
                    "def first(): pass\ndef verify(): pass\n",
                )],
                &["verify"],
            ),
            (
                "a.py",
                "from pkg import verify, helper, other\ndef user():\n    pass\n",
                &[
                    (
                        "pkg/__init__.py",
                        "from .verify import verify\nclass First: pass\ndef helper(): pass\n",
                    ),
                    (
                        "pkg/verify.py",
                        "def unrelated(): pass\ndef verify(): pass\n",
                    ),
                    ("pkg/helper.py", "def wrong(): pass\n"),
                    ("pkg/other.py", "def submodule(): pass\n"),
                ],
                &["helper", "submodule", "verify"],
            ),
            // `m` stands for a name that neither it nor a submodule provides.
            (
                "a.py",
                "from pkg import gone\ndef user():\n    pass\n",
                &[("pkg/__init__.py", "def first(): pass\n")],
                &["first"],
            ),
            (
                "src/a.rs",
                "use crate::Config;\nuse crate::m::Item;\nfn user() {}\n",
                &[
                    (
                        "src/lib.rs",
                        "mod config;\npub use config::Config;\nmod tests { use super::Config; }\n",
                    ),
                    ("src/config.rs", "struct First;\nstruct Config;"),
                    (
                        "src/m/mod.rs",
                        "mod tests { use super::Item; }\nmod item;\npub use item::Item;\nfn first() {}\n",
                    ),
                    ("src/m/item.rs", "struct First;\nstruct Item;"),
                ],
                &["Config", "Item"],
            ),
            // Every alternative binding is followed, except one back into the importing file.
            (
                "pkg/a.py",
                "from pkg import f\ndef user():\n    pass\n",
                &[
                    (
                        "pkg/__init__.py",
                        "try:\n    from .a import f\nexcept ImportError:\n    try:\n        from .fast import f\n    except ImportError:\n        from .slow import g as f\n",
                    ),
                    ("pkg/fast.py", "def first(): pass\ndef f(): pass\n"),
                    ("pkg/slow.py", "def first(): pass\ndef g(): pass\n"),
                ],
                &["f", "g"],
            ),
            // An import naming the file itself does not fall through to a namesake above it.
            (
                "app/json.py",
                "import json\ndef user():\n    pass\n",
                &[("json.py", "def load(): pass\n")],
                &[],
            ),
        ] {
            let mut targets = vec![(importer, code)];
            targets.extend(files);
            let result = scan_targets(&targets);
            let mut imported = named_pairs(&result, "import");
            imported.retain(|(_, to)| *to == "user");
            let from: Vec<_> = imported.iter().map(|(from, _)| *from).collect();
            assert_eq!(from, expected, "{importer} {code}");
        }
    }

    #[test]
    fn imported_names_carry_their_own_drift() {
        let config = |a, limit| {
            format!("export const A = {a};\nexport const LIMIT = {limit};\nexport type T = 1;\n")
        };
        let named = "import { LIMIT } from './config';\nexport function f(x) { return x; }\n";
        let whole = "import * as c from './config';\nexport function f(x) { return x; }\n";
        let unknown = "import { Other } from './config';\nexport function f(x) { return x; }\n";
        for (user, new, expected) in [
            (named, config(1, 10), &[("LIMIT", "f")][..]),
            (named, config(2, 5), &[]),
            (whole, config(1, 10), &[("LIMIT", "f")]),
            (whole, config(2, 5), &[("A", "f")]),
            (unknown, config(1, 10), &[("LIMIT", "f")]),
        ] {
            let result = scan_versions(
                &[("config.ts", &config(1, 5)), ("user.ts", user)],
                &[("config.ts", &new), ("user.ts", user)],
            );
            assert_eq!(drifts(&result), expected, "{user} {new}");
        }
    }

    #[test]
    fn imports_reach_every_definition_using_the_name() {
        for (path, source_old, source_new, user, expected) in [
            (
                ["config.ts", "user.ts"],
                "export const LIMIT = 1;\n",
                "export const LIMIT = 2;\n",
                "import { LIMIT } from './config';\nexport const first = 1;\nexport function f(x) { return x < LIMIT; }\nexport const g = () => LIMIT;\n",
                &["f", "g"][..],
            ),
            (
                ["config.ts", "user.ts"],
                "export const LIMIT = 1;\n",
                "export const LIMIT = 2;\n",
                "import { LIMIT as cap } from './config';\nexport const LIMITS = 1;\nexport const LIMIT = 3;\nexport const g = cap;\n",
                &["g"],
            ),
            (
                ["config.ts", "user.ts"],
                "export const LIMIT = 1;\n",
                "export const LIMIT = 2;\n",
                "import * as c from './config';\nexport const first = 1;\nexport const g = c.LIMIT;\n",
                &["g"],
            ),
            (
                ["config.ts", "user.ts"],
                "export default class C { x = 1 }\n",
                "export default class C { x = 2 }\n",
                "import D, { other } from './config';\nexport const first = 1;\nexport const g = new D();\n",
                // Nothing uses `other`, so the first definition stands for that import.
                &["first", "g"],
            ),
            (
                ["config.py", "user.py"],
                "LIMIT = 1\n",
                "LIMIT = 2\n",
                "from config import LIMIT as cap\nfirst = 1\ndef f():\n    return cap\n",
                &["f"],
            ),
            (
                ["config.py", "user.py"],
                "LIMIT = 1\n",
                "LIMIT = 2\n",
                "import config\nfirst = 1\ndef f():\n    return config.LIMIT\n",
                &["f"],
            ),
            (
                ["src/config.rs", "src/user.rs"],
                "const LIMIT: u8 = 1;\n",
                "const LIMIT: u8 = 2;\n",
                "use crate::config::{LIMIT as CAP};\nfn first() {}\nfn f() -> u8 { CAP }\n",
                &["f"],
            ),
            (
                ["src/config.rs", "src/user.rs"],
                "const LIMIT: u8 = 1;\n",
                "const LIMIT: u8 = 2;\n",
                "use crate::config::{self};\nfn first() {}\nfn f() -> u8 { config::LIMIT }\n",
                &["f"],
            ),
        ] {
            let [config, importer] = path;
            let result = scan_versions(
                &[(config, source_old), (importer, user)],
                &[(config, source_new), (importer, user)],
            );
            let to: Vec<_> = drifts(&result).into_iter().map(|(_, to)| to).collect();
            assert_eq!(to, expected, "{user}");
        }
    }

    #[test]
    fn import_drift_continues_past_a_changed_or_unrelated_first_definition() {
        for (files, [a, b, c]) in [
            (
                ["a.ts", "b.ts", "c.ts"],
                [
                    "export const X = 1;\n",
                    "import { X } from './a';\nexport const helper = 1;\nexport const main = X + 1;\n",
                    "import { main } from './b';\nexport const top = main + 1;\n",
                ],
            ),
            (
                ["a.py", "b.py", "c.py"],
                [
                    "X = 1\n",
                    "from a import X\nhelper = 1\nmain = X + 1\n",
                    "from b import main\ntop = main + 1\n",
                ],
            ),
            (
                ["src/a.rs", "src/b.rs", "src/c.rs"],
                [
                    "const X: u8 = 1;\n",
                    "use crate::a::X;\nconst helper: u8 = 1;\nconst main: u8 = X + 1;\n",
                    "use crate::b::main;\nconst top: u8 = main + 1;\n",
                ],
            ),
        ] {
            let changed = a.replace('1', "2");
            let old = [(files[0], a), (files[1], b), (files[2], c)];
            let new = [(files[0], changed.as_str()), old[1], old[2]];
            let result = scan_versions(&old, &new);
            assert_eq!(drifts(&result), [("X", "main"), ("X", "top")], "{b}");
        }

        let user = |n| {
            format!(
                "import {{ LIMIT }} from './config';\nexport const first = {n};\nexport const f = (x) => x < LIMIT;\n"
            )
        };
        let result = scan_versions(
            &[
                ("config.ts", "export const LIMIT = 1;\n"),
                ("user.ts", &user(1)),
            ],
            &[
                ("config.ts", "export const LIMIT = 2;\n"),
                ("user.ts", &user(2)),
            ],
        );
        assert_eq!(drifts(&result), [("LIMIT", "f")]);
    }

    #[test]
    fn a_reexport_reached_twice_keeps_its_definition() {
        let cases = [
            (
                "Rust uses in two scopes",
                &[
                    (
                        "src/lib.rs",
                        "mod a;\nmod m;\npub use m::Item;\nmod tests {\n    use crate::m::Item;\n    fn t(i: Item) {}\n}\n",
                    ),
                    (
                        "src/m/mod.rs",
                        "mod item;\npub use item::Item;\npub fn unrelated() -> u8 { 1 }\n",
                    ),
                    ("src/m/item.rs", "pub struct Item;\n"),
                    ("src/a.rs", "use crate::Item;\nfn user(i: Item) {}\n"),
                ][..],
                "Item",
            ),
            (
                "Python try/except",
                &[
                    (
                        "pkg/__init__.py",
                        "try:\n    from .core import f\nexcept ImportError:\n    from .core import f\n",
                    ),
                    (
                        "pkg/core.py",
                        "from .impl import f\ndef unrelated():\n    return 1\n",
                    ),
                    ("pkg/impl.py", "def f():\n    return 0\n"),
                    ("app.py", "from pkg import f\ndef user():\n    return f\n"),
                ][..],
                "f",
            ),
            (
                "Python diamond",
                &[
                    (
                        "pkg/__init__.py",
                        "try:\n    from .fast import f\nexcept ImportError:\n    from .slow import f\n",
                    ),
                    ("pkg/fast.py", "from .c import f\n"),
                    ("pkg/slow.py", "from .c import f\n"),
                    (
                        "pkg/c.py",
                        "from .core import f\ndef unrelated():\n    return 1\n",
                    ),
                    ("pkg/core.py", "def f():\n    return 0\n"),
                    ("app.py", "from pkg import f\ndef user():\n    return f\n"),
                ][..],
                "f",
            ),
        ];
        for (case, before, name) in cases {
            let after: Vec<_> = before
                .iter()
                .map(|&(path, source)| {
                    let source = source
                        .replace("return 1", "return 2")
                        .replace("{ 1 }", "{ 2 }");
                    (path, source)
                })
                .collect();
            let after: Vec<_> = after.iter().map(|(p, s)| (*p, s.as_str())).collect();
            let result = scan_versions(before, &after);
            // `mod m;` makes `t` depend on all of `m`, so only what reaches `user` counts.
            let mut imported = named_pairs(&result, "import");
            imported.retain(|(_, to)| *to == "user");
            assert_eq!(imported, [(name, "user")], "{case}");
            let mut drifts = drifts(&result);
            drifts.retain(|(_, to)| *to == "user");
            assert!(drifts.is_empty(), "{case}: {drifts:?}");
        }
    }

    #[test]
    fn cyclic_imports_of_an_undefined_name_end_at_the_file() {
        let result = scan_targets(&[
            ("a.py", "from b import x\ndef fa():\n    return x\n"),
            ("b.py", "from a import x\ndef fb():\n    return x\n"),
        ]);
        assert_eq!(named_pairs(&result, "import"), [("fa", "fb"), ("fb", "fa")]);
    }

    #[test]
    fn a_file_importing_itself_through_a_reexport_is_no_dependency() {
        for targets in [
            [
                (
                    "src/lib.rs",
                    "mod config;\npub use config::Foo;\nfn root() {}\n",
                ),
                (
                    "src/config.rs",
                    "pub struct Foo;\nmod tests { use crate::Foo; fn t() { Foo; } }\n",
                ),
            ],
            [
                (
                    "index.ts",
                    "import { Foo } from './config';\nexport { Foo };\n",
                ),
                (
                    "config.ts",
                    "import { Foo as Self } from './index';\nexport class Foo {}\nexport const t = Self;\n",
                ),
            ],
            [
                ("pkg/__init__.py", "from .config import Foo\n"),
                (
                    "pkg/config.py",
                    "from pkg import Foo as Own\nclass Foo: pass\nt = Own\n",
                ),
            ],
        ] {
            let result = scan_targets(&targets);
            let own = |a: &usize, b: &usize| result.sites[a].file == result.sites[b].file;
            let own_imports: Vec<_> = result
                .pairs
                .iter()
                .filter(|(kind, a, b)| *kind == "import" && own(a, b))
                .collect();
            assert!(own_imports.is_empty(), "{targets:?} {own_imports:?}");
        }
    }

    #[test]
    fn associated_types_are_not_definitions() {
        for (code, indexed) in [
            ("type A = u8;", 1),
            ("mod m { type A = u8; }", 1),
            ("trait T { type A; }", 1),
            ("struct S;\nimpl Iterator for S { type Item = u8; }", 1),
        ] {
            assert_eq!(scan_targets(&[("a.rs", code)]).indexed, indexed, "{code}");
        }
    }

    #[test]
    fn a_method_in_a_constant_initializer_keeps_its_own_calls() {
        let code = "function save() {}\nconst o = { m() { save(); } };\n";
        let result = scan_targets(&[("a.js", code)]);
        assert_eq!(named_pairs(&result, "call"), [("save", "m")]);
    }

    #[test]
    fn calls_in_a_constant_initializer_belong_to_the_constant() {
        for (path, code) in [
            (
                "a.ts",
                "function save() {}\nexport const handler = wrap(async () => { save(); });\n",
            ),
            (
                "a.js",
                "function save() {}\nconst handler = { run: () => save(), 7: 30 };\nfunction f() { return 30; }\n",
            ),
            ("a.py", "def save(): pass\nhandler = save()\n"),
            ("a.rs", "fn save() {}\nstatic handler: T = save();\n"),
        ] {
            let result = scan_targets(&[(path, code)]);
            assert_eq!(named_pairs(&result, "call"), [("save", "handler")]);
            assert_eq!(result.pairs.len(), 1, "{code}");
        }
    }

    #[test]
    fn anonymous_callbacks_belong_to_the_enclosing_definition() {
        let callee = "function g() {}\n";
        for (code, calls, dry) in [
            ("function f(xs) { xs.forEach((x) => g(x, 30)); }", 1, 1),
            ("const f = (a) => (b) => g(b, 30);", 1, 1),
            ("test('f', () => { expect(() => g(30)).toThrow(); });", 1, 1),
            (
                "test('f', () => { const h = () => g(30); function i() { h(); } });",
                1,
                1,
            ),
            ("class C { f = () => { g(30); }; }", 1, 1),
            ("class C { static #f = function () { g(30); }; }", 1, 1),
            ("function* f() { g(30); }", 1, 1),
            ("const f = function* () { g(30); };", 1, 1),
            // Nested definitions are indexed themselves, and only once.
            ("function o() { const f = () => g(30); }", 1, 1),
            ("function o() { return { f() { g(30); } }; }", 1, 1),
            ("function o() { class C { f() { g(30); } } }", 1, 1),
        ] {
            for path in ["a.js", "a.ts"] {
                let code = format!("{callee}{code}\nfunction thirty() {{ return 30; }}\n");
                let result = scan_targets(&[(path, &code)]);
                let name = if code.contains("#f") { "#f" } else { "f" };
                assert_eq!(
                    named_pairs(&result, "call"),
                    vec![("g", name); calls],
                    "{code}"
                );
                assert_eq!(named_pairs(&result, "dry").len(), dry, "{code}");
            }
        }
    }

    #[test]
    fn python_module_constants_are_definitions() {
        let spec = "#### SP-RETRY-01 再試行\n上限は `MAX_RETRY` 回。\n";
        let config = |n| format!("# SP-RETRY-01\nMAX_RETRY = {n}\n");
        let user = "from config import MAX_RETRY\ndef f():\n    return MAX_RETRY\n";
        let result = scan_versions(
            &[("s.md", spec), ("config.py", &config(3)), ("a.py", user)],
            &[("s.md", spec), ("config.py", &config(5)), ("a.py", user)],
        );
        assert_eq!(
            named_pairs(&result, "bridge"),
            [("SP-RETRY-01", "MAX_RETRY")]
        );
        assert_eq!(named_pairs(&result, "import"), [("MAX_RETRY", "f")]);
        assert_eq!(drifts(&result), [("MAX_RETRY", "f")]);

        let comment_only = scan_targets(&[("config.py", "# SP-GONE-01\nLIMIT: int = 5\n")]);
        assert_eq!(comment_only.unresolved, ["SP-GONE-01"]);
        // Only module-level names with a value are constants.
        let others = "x: int\ny.z = 1\ndef f():\n    local = 1\nclass C:\n    attr = 1\n";
        assert_eq!(scan_targets(&[("a.py", others)]).indexed, 2);
    }

    #[test]
    fn a_test_title_is_not_a_callee() {
        let result = scan_targets(&[
            ("auth.ts", "export function verifyToken() {}\n"),
            ("login.ts", "export function login() { verifyToken(); }\n"),
            (
                "auth.test.ts",
                "test('verifyToken', () => { verifyToken(); });\n",
            ),
            ("s.md", "## 設計\n`verifyToken` を使う\n"),
        ]);
        assert_eq!(
            result.pairs,
            BTreeSet::from([("call", 0, 1), ("call", 0, 2), ("bridge", 3, 0)])
        );
    }

    #[test]
    fn code_files_without_one_previous_file_are_disclosed() {
        let ts = "export function f() {}\n";
        let result = scan_versions(
            &[("old/index.ts", ts), ("old/b.py", "B = 1\n")],
            &[
                ("cur/a/index.ts", ts),
                ("cur/b/index.ts", ts),
                ("cur/b.py", "B = 1\n"),
                ("cur/new.rs", "fn f() {}"),
            ],
        );
        assert_eq!(result.uncompared_files, [0, 1, 3]);
    }

    #[test]
    fn only_test_attributes_put_rust_code_in_the_test_layer() {
        for (attribute, expected) in [
            ("#[test]", ir::Layer::Test),
            ("#[tokio::test]", ir::Layer::Test),
            ("#[rstest]", ir::Layer::Test),
            ("#[tokio::test(flavor = \"multi_thread\")]", ir::Layer::Test),
            ("#[cfg(test)]", ir::Layer::Test),
            ("#[cfg(all(unix, test))]", ir::Layer::Test),
            ("#[test]\n#[ignore]", ir::Layer::Test),
            ("#[cfg(not(test))]", ir::Layer::Impl),
            ("#[cfg(any(unix, not(test)))]", ir::Layer::Impl),
            ("#[cfg(feature = \"latest\")]", ir::Layer::Impl),
            ("#[cfg_attr(test, inline)]", ir::Layer::Impl),
            ("#[inline]", ir::Layer::Impl),
        ] {
            let text = format!("{attribute}\nfn f() {{}}\n");
            let graph = extract::extract_targets(vec![source("src/a.rs", &text)], &BTreeSet::new());
            assert_eq!(graph.unwrap().nodes[0].layer, expected, "{attribute}");
        }
    }

    #[test]
    fn dry_magic_numbers_keep_five_or_more_copies_and_ignore_trivial_values() {
        // Five literal `3600`s and one folded `60 * 60` must share a single finding,
        // while trivial 0/1/2 must not produce dry_magic_number findings.
        let mut rs = String::new();
        for i in 0..5 {
            rs.push_str(&format!(
                "pub fn f{i}() -> u32 {{ let _ = 0; let _ = 1; let _ = 2; 3600 }}\n"
            ));
        }
        rs.push_str("pub fn calc() -> u32 { 60 * 60 }\n");
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("src/ttl.rs", &rs)],
        })
        .unwrap();
        let magic: Vec<_> = result
            .principles
            .iter()
            .filter(|f| f.rule == "dry_magic_number")
            .collect();
        assert_eq!(magic.len(), 1);
        assert_eq!(magic[0].sites, vec![0, 1, 2, 3, 4, 5]);
        assert!(magic[0].detail.contains("3600"));
    }

    #[test]
    fn dry_string_literals_and_duplicate_structure_across_ts() {
        let ts = r#"
export function validateEmail(input: string): boolean {
  if (!input) { return false; }
  const trimmed = input.trim();
  if (trimmed.length < 3) { return false; }
  return trimmed.includes("invalid-user-domain");
}
export function validateAlias(raw: string): boolean {
  if (!raw) { return false; }
  const clean = raw.trim();
  if (clean.length < 3) { return false; }
  return clean.includes("invalid-user-domain");
}
"#;
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("src/validate.ts", ts)],
        })
        .unwrap();
        assert!(
            result
                .principles
                .iter()
                .any(|f| f.rule == "dry_string_literal" && f.sites == vec![0, 1])
        );
        assert!(
            result
                .principles
                .iter()
                .any(|f| f.rule == "dry_duplicate_structure" && f.sites == vec![0, 1])
        );
    }

    #[test]
    fn ssot_detects_scattered_values_across_doc_and_code_and_duplicate_consts() {
        let doc = "#### PR-AUTH-01 期限\nセッション期限は 30 日とする。\n";
        let ts1 = "export const SESSION_TTL = 30;\nexport function a() { return 30; }\n";
        let ts2 = "export const SESSION_TTL = 60;\nexport function b() { return 60; }\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![
                source("docs/prd.md", doc),
                source("src/a.ts", ts1),
                source("src/b.ts", ts2),
            ],
        })
        .unwrap();
        assert!(
            result
                .principles
                .iter()
                .any(|f| f.rule == "ssot_scattered_value" && f.detail.contains("30"))
        );
        assert!(
            result
                .principles
                .iter()
                .any(|f| f.rule == "ssot_duplicate_const" && f.detail.contains("SESSION_TTL"))
        );
    }

    #[test]
    fn kiss_flags_complexity_nesting_length_and_params_as_facts_and_skips_tests() {
        let mut long_body = String::from(
            "pub fn bloated(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32) -> i32 {\n",
        );
        long_body.push_str(
            "  if a > 0 { if b > 0 { if c > 0 { if d > 0 { if e > 0 { return f; } } } } }\n",
        );
        for i in 0..12 {
            long_body.push_str(&format!("  if a == {i} {{ return {i}; }}\n"));
        }
        for _ in 0..70 {
            long_body.push_str("  let _x = 0;\n");
        }
        long_body.push_str("  0\n}\n");
        let test_fn = "#[test]\nfn long_test(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32) {\n  if a > 0 { if b > 0 { if c > 0 { if d > 0 { if e > 0 { let _ = f; } } } } }\n}\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("src/complex.rs", &format!("{long_body}{test_fn}"))],
        })
        .unwrap();
        let rules: BTreeSet<_> = result
            .principles
            .iter()
            .filter(|f| f.principle == "KISS")
            .map(|f| (f.rule, f.certainty, f.sites.clone()))
            .collect();
        use crate::analyze::principles::Certainty;
        assert!(rules.contains(&("kiss_complexity", Certainty::Fact, vec![0])));
        assert!(rules.contains(&("kiss_nesting", Certainty::Fact, vec![0])));
        assert!(rules.contains(&("kiss_function_length", Certainty::Fact, vec![0])));
        assert!(rules.contains(&("kiss_parameter_count", Certainty::Fact, vec![0])));
        // Test function (index 1) must not trigger KISS noise.
        assert!(!rules.iter().any(|(_, _, s)| s.contains(&1)));
    }

    #[test]
    fn yagni_flags_unreferenced_private_symbols_but_excludes_public_main_and_tests() {
        let rs = r#"
pub fn public_api() { used_helper(); }
fn main() { public_api(); }
fn used_helper() {}
fn unused_private() {}
fn unused_caller() { used_helper(); }
fn unused_recursive() { unused_recursive(); }
#[test]
fn test_something() {}
"#;
        let result = scan(Input {
            previous: vec![],
            targets: vec![source("src/app.rs", rs)],
        })
        .unwrap();
        assert_eq!(
            flagged(&result, "yagni_unreferenced"),
            ["unused_private", "unused_caller", "unused_recursive"]
        );
    }

    /// Names of the definitions in the findings of `rule`.
    fn flagged<'a>(result: &'a Scan, rule: &str) -> Vec<&'a str> {
        result
            .principles
            .iter()
            .filter(|f| f.rule == rule)
            .flat_map(|f| f.sites.iter().map(|site| result.sites[site].name.as_str()))
            .collect()
    }

    #[test]
    fn yagni_counts_every_use_of_a_name_and_not_its_mentions() {
        for (path, text, expected) in [
            (
                "a.rs",
                "const MAX: u8 = 9; pub fn f() -> u8 { MAX }",
                &[][..],
            ),
            ("a.rs", "fn g() {}\npub fn f() { run(g); }", &[]),
            (
                "a.rs",
                "fn g() -> u8 { 9 }\npub fn f() { println!(\"{}\", g()); }",
                &[],
            ),
            (
                "a.rs",
                "const MAX: u8 = 9;\npub fn f() { println!(\"{MAX}\"); }",
                &[],
            ),
            (
                "a.rs",
                "#[serde(default = \"g\")]\nstruct S;\nfn g() {}",
                &[],
            ),
            ("a.rs", "const _: () = ();", &[]),
            (
                "a.rs",
                "#[cfg_attr(a, serde(default = \"g\"))]\nstruct S;\nfn g() {}",
                &[],
            ),
            ("a.rs", "fn g() {}\npub fn f() { println!(\"g\"); }", &["g"]),
            ("a.rs", "fn g() {}\npub fn f() { vec![\"g\"]; }", &["g"]),
            (
                "a.rs",
                "fn g() {}\npub fn f() { assert_eq!(x, \"g\"); }",
                &["g"],
            ),
            (
                "a.rs",
                "const MAX: u8 = 9;\npub fn f() { p!(\"{{MAX}}\"); }",
                &["MAX"],
            ),
            (
                "a.rs",
                "const MAX: u8 = 9;\npub fn f() { p!(\"{{{MAX}}}\"); }",
                &[],
            ),
            (
                "a.rs",
                "const MAX: u8 = 9;\npub fn f() { p!(\"{} {MAX}\", 1); }",
                &[],
            ),
            (
                "a.rs",
                "// MAX\nconst MAX: u8 = 9;\npub fn f() { g(\"MAX\"); }",
                &["MAX"],
            ),
            ("a.rs", "struct S { max: u8 }\nfn max() {}", &["max"]),
            (
                "a.rs",
                "mod a { fn g() {} }\nmod b { fn g() {} }",
                &["g", "g"],
            ),
            ("a.ts", "const MAX = 9;\nrun(MAX);", &[]),
            ("a.test.ts", "const MAX = 9;", &[]),
            (
                "a.ts",
                "const MAX = 9;\ntest('MAX', () => { f(MAX); });",
                &[],
            ),
            (
                "a.rs",
                "const W: usize = 9;\npub fn f() { p!(\"{:W$}\", 1); }",
                &[],
            ),
            (
                "a.rs",
                "const W: usize = 9;\npub fn f(x: u8) { p!(\"{x:>0W$}\"); }",
                &[],
            ),
            (
                "a.rs",
                "const P: usize = 9;\npub fn f() { p!(\"{:.P$}\", 1); }",
                &[],
            ),
            (
                "a.rs",
                "const P: usize = 9;\npub fn f() { p!(\"{:8} P$\", 1); }",
                &["P"],
            ),
            (
                "a.ts",
                "function g() {}\nexport function f() { run(g); }",
                &[],
            ),
            (
                "a.ts",
                "class C { constructor() {} }\nrun({ visit() {} });",
                &[],
            ),
            ("a.ts", "const { a, b } = load();", &[]),
            ("a.ts", "function g() {}\nrun({ g: 1 });", &["g"]),
            ("a.py", "_MAX = 9\ndef f():\n    return _MAX\n", &[]),
            ("a.py", "def _g():\n    pass\ndef f():\n    run(_g)\n", &[]),
            ("a.py", "LIMIT = 5\n_UNUSED = 5\n", &["_UNUSED"]),
        ] {
            let result = scan_targets(&[(path, text)]);
            assert_eq!(flagged(&result, "yagni_unreferenced"), expected, "{text}");
        }
    }

    #[test]
    fn yagni_counts_uses_from_other_files() {
        // `keep` / `f` come first, so nothing is excused by being the first definition of a file.
        let rs = "pub fn keep() {}\nconst MAX: u8 = 9;\nfn helper() {}\n";
        let js = "function keep() {}\nfunction get() {}\nkeep();\n";
        let py = "def keep(): pass\n_MAX = 9\ndef _get(): pass\n";
        for (defining, text, using, user, expected) in [
            // Without an import of the names, only a path tells what is used.
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "pub fn f() { p!(super::MAX, super::helper::<u8>(\"1\")); }",
                &[][..],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "#[serde(default = \"super::helper\")]\nstruct S;",
                &["MAX"],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "pub fn f() { g(super::MAX, super::helper); }",
                &[][..],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "pub fn f() { p!(super::MAX, super::helper()); }",
                &[],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "pub fn f() { g(MAX, helper); }",
                &["helper", "MAX"],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "pub fn f() { p!(MAX::helper::x); }",
                &["helper", "MAX"],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "use super::*;\npub fn f() { g(MAX, helper); }",
                &[],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "use super::*;\npub fn f() {}",
                &["helper", "MAX"],
            ),
            (
                "src/m.rs",
                rs,
                "src/m/s.rs",
                "use super::{MAX as A, helper};\npub fn f() { g(A); }",
                &[],
            ),
            (
                "src/m.rs",
                rs,
                "src/lib.rs",
                "mod m;\npub fn f() {}",
                &["helper", "MAX"],
            ),
            (
                "m.js",
                js,
                "n.js",
                "import * as m from './m.js';\nrun(m.get);",
                &[],
            ),
            (
                "m.js",
                js,
                "n.js",
                "import m from './m.js';\nrun(m.get);",
                &[],
            ),
            (
                "m.js",
                js,
                "n.js",
                "import * as m from './m.js';\nrun(m);",
                &["get"],
            ),
            (
                "m.js",
                js,
                "n.js",
                "import m from './m.js';\nrun(m);",
                &["get"],
            ),
            ("m.js", js, "n.js", "import './m.js';", &["get"]),
            ("m.js", js, "n.js", "run(m.get);", &["get"]),
            (
                "m.py",
                py,
                "n.py",
                "import m\nX = m._MAX\nrun(m._get)\n",
                &[],
            ),
            ("m.py", py, "n.py", "import m\nX = m\n", &["_MAX", "_get"]),
            (
                "m.py",
                py,
                "n.py",
                "from m import *\nX = [_MAX, _get]\n",
                &[],
            ),
            (
                "m.py",
                py,
                "n.py",
                "def f(_MAX): return _MAX\n",
                &["_MAX", "_get"],
            ),
        ] {
            let result = scan_targets(&[(defining, text), (using, user)]);
            assert_eq!(flagged(&result, "yagni_unreferenced"), expected, "{user}");
        }
        // A lone definition that represents its imported file is not used by that import alone.
        for (defining, text, using, user) in [
            (
                "src/m.rs",
                "fn unused() {}\npub fn y() {}",
                "src/lib.rs",
                "mod m;\npub fn x() {}",
            ),
            (
                "m.js",
                "function unused() {}",
                "n.js",
                "import m from './m.js';\nexport function f() { run(m); }",
            ),
            (
                "m.js",
                "function unused() {}",
                "n.js",
                "import * as m from './m.js';\nexport function f() { run(m); }",
            ),
            (
                "m.js",
                "function unused() {}",
                "n.js",
                "import './m.js';\nexport function f() {}",
            ),
            ("m.py", "def _unused(): pass\n", "n.py", "import m\nX = m\n"),
        ] {
            let result = scan_targets(&[(defining, text), (using, user)]);
            assert_eq!(flagged(&result, "yagni_unreferenced").len(), 1, "{user}");
        }
    }

    #[test]
    fn a_rust_attribute_is_not_a_path_to_a_definition() {
        let result = scan_targets(&[
            ("a.rs", "fn inline() {}"),
            ("b.rs", "#[inline]\npub fn f() {}"),
        ]);
        assert_eq!(flagged(&result, "yagni_unreferenced"), ["inline"]);
    }

    #[test]
    fn yagni_counts_documents_naming_a_definition_but_not_its_file() {
        let code = "fn verify_token() {}\n";
        let commented = "// PR-A-01\nfn verify_token() {}\n";
        for (doc, code, expected) in [
            ("`a.rs` に置く。", code, &["verify_token"][..]),
            ("`verify_token` で確かめる。", code, &[]),
            ("期限を確かめる。", commented, &[]),
        ] {
            let doc = format!("#### PR-A-01 期限\n{doc}\n");
            let result = scan_targets(&[("a.md", &doc), ("a.rs", code)]);
            assert_eq!(flagged(&result, "yagni_unreferenced"), expected, "{doc}");
            // The bridge itself is reported either way.
            assert_eq!(result.pairs, BTreeSet::from([("bridge", 0, 1)]), "{doc}");
        }
    }

    #[test]
    fn methods_of_exported_values_are_public() {
        for (text, public) in [
            ("module.exports = class Foo { bar() {} };", true),
            ("exports.Foo = class { bar() {} };", true),
            ("class C { bar() {} }\nmodule.exports = new C();", true),
            ("class C { bar() {} }\nexport const c = new C();", true),
            ("class C { bar() {} }\nexport default new C();", true),
            (
                "class C { bar() {} }\nconst c = new C();\nexport { c };",
                true,
            ),
            (
                "class C { bar() {} }\nconst a = new C();\nconst b = a;\nexport { b };",
                true,
            ),
            (
                "class C { bar() {} }\nexport const c = new C() as Api;",
                true,
            ),
            ("class C { bar() {} }\nexport const c = new C()!;", true),
            (
                "class C { bar() {} }\nexport const api = { c: new C() } as const;",
                true,
            ),
            (
                "class C { bar() {} }\nexport default new C() satisfies Api;",
                true,
            ),
            ("class C { bar() {} }\nexport default (new C());", true),
            (
                "class C { bar() {} }\nexport default (/* why */ new C());",
                true,
            ),
            ("class C { bar() {} }\nexport const c = load(C);", false),
            ("class C { bar() {} }\nconst c = new C();", false),
            ("other.Foo = class { bar() {} };", false),
        ] {
            let graph = extract::extract_targets(vec![source("a.ts", text)], &BTreeSet::new());
            let nodes = graph.unwrap().nodes;
            let method = nodes.iter().find(|n| n.name == "bar").unwrap();
            assert_eq!(method.is_public, public, "{text}");
        }
    }

    #[test]
    fn js_exports_apart_from_the_definition_are_public() {
        for (export, public) in [
            ("export { foo };", true),
            ("export { foo as bar };", true),
            ("export default foo;", true),
            ("module.exports = foo;", true),
            ("module.exports = { foo };", true),
            ("module.exports = { bar: foo };", true),
            ("exports.bar = foo;", true),
            ("module.exports.bar = foo;", true),
            ("exports = module.exports = foo;", true),
            ("export { foo } from './other.js';", false),
            ("exporters.bar = foo;", false),
            ("run(foo);", false),
        ] {
            for definition in [
                "function foo() {}",
                "const foo = 9;",
                "class foo { m() {} }",
            ] {
                let text = format!("{definition}\n{export}\n");
                let graph = extract::extract_targets(vec![source("a.js", &text)], &BTreeSet::new());
                for node in graph.unwrap().nodes {
                    assert_eq!(node.is_public, public, "{text}: {}", node.name);
                }
            }
        }
        // A name inside another function is not the exported one.
        let nested = "function f() { function foo() {} }\nconst foo = 9;\nexport { foo };\n";
        let graph = extract::extract_targets(vec![source("a.js", nested)], &BTreeSet::new());
        let public: Vec<_> = graph.unwrap().nodes.iter().map(|n| n.is_public).collect();
        assert_eq!(public, [false, false, true]);
    }

    #[test]
    fn constant_expressions_record_only_the_value_of_the_whole() {
        for (path, expression, expected) in [
            ("a.rs", "24 * 60 * 60", &["86400"][..]),
            ("a.rs", "24 * (60 * 60)", &["86400"]),
            ("a.rs", "(100 + 20) / 7", &["17"]),
            ("a.rs", "n * (24 * 60)", &["1440"]),
            ("a.rs", "7 / 0", &["7"]),
            ("a.rs", "30 - 29", &[]),
            ("a.js", "24 * 60 * 60", &["86400"]),
            ("a.js", "7 / 2", &["7"]),
            ("a.js", "60 / 4", &["15"]),
            ("a.py", "7 / 2", &["7"]),
            ("a.py", "17 // 2", &["8"]),
        ] {
            let text = match path {
                "a.rs" => format!("fn f() {{ {expression}; }}"),
                "a.js" => format!("function f() {{ {expression}; }}"),
                _ => format!("def f():\n    {expression}\n"),
            };
            let graph = extract::extract_targets(vec![source(path, &text)], &BTreeSet::new());
            let values: Vec<_> = graph
                .unwrap()
                .features
                .code_magic_integers
                .into_keys()
                .collect();
            assert_eq!(values, expected, "{path}: {expression}");
        }
    }

    #[test]
    fn string_literals_are_compared_without_prefix_and_quotes() {
        for (path, literals, expected) in [
            (
                "a.rs",
                &[
                    r##"r"some-text""##,
                    r##"b"some-text""##,
                    r###"br#"some-text"#"###,
                ][..],
                &["some-text"][..],
            ),
            ("a.rs", &[r#"r"abc""#, r#"b"abcde""#], &[]),
            (
                "a.py",
                &[
                    "r'some-text'",
                    "f\"some-text\"",
                    "rb'''some-text'''",
                    "'some-text'",
                ],
                &["some-text"],
            ),
            ("a.py", &["r'abc'", "f'abcde'"], &[]),
        ] {
            for literal in literals {
                let text = match path {
                    "a.rs" => format!("fn f() {{ g({literal}); }}"),
                    _ => format!("def f():\n    g({literal})\n"),
                };
                let graph = extract::extract_targets(vec![source(path, &text)], &BTreeSet::new());
                let strings: Vec<_> = graph.unwrap().features.code_strings.into_keys().collect();
                assert_eq!(strings, expected, "{literal}");
            }
        }
    }

    #[test]
    fn structure_hash_ignores_comments_and_string_text() {
        let body = |comment: &str, string: &str| {
            format!("  {comment}\n  if (a) {{ log({string}); }}\n  return a.b(a.c, a.d);\n")
        };
        let text = format!(
            "export function f(a) {{\n{}}}\nexport function g(a) {{\n{}}}\n",
            body("", "''"),
            body("// why", "\"two\\nlines\"")
        );
        let result = scan_targets(&[("a.js", &text)]);
        assert_eq!(flagged(&result, "dry_duplicate_structure"), ["f", "g"]);
    }

    #[test]
    fn structure_size_does_not_depend_on_string_text() {
        let python = |text: &str| format!("def f(a):\n    g({text}, {text}, {text}, {text})\n");
        let jsx =
            |text: &str| format!("function f() {{ return <a b=\"{text}\" c=\"{text}\" />; }}");
        for (path, plain, escaped) in [
            ("a.py", python("f'a'"), python("f'{{a}}\\n{{b}}'")),
            ("a.jsx", jsx("a"), jsx("a&amp;b&amp;c&amp;d&amp;e")),
            (
                "a.jsx",
                "function f() { g(''); }".into(),
                r"function f() { g('\n\n\n\n\n\n\n\n\n\n\n\n'); }".into(),
            ),
        ] {
            let hashes = |text: &str| {
                let graph = extract::extract_targets(vec![source(path, text)], &BTreeSet::new());
                graph.unwrap().features.code_structure_hashes
            };
            assert_eq!(hashes(&plain), hashes(&escaped), "{escaped}");
        }
    }

    #[test]
    fn kiss_metrics_follow_the_control_flow_of_each_language() {
        let chain = "if (a) {} else if (b) {} else if (c) {} else if (d) {} else if (e) {}";
        let nested = "if (a) { if (b) { if (c) { if (d) { if (e) {} } } } }";
        let loops =
            "do { do { do { do { do {} while (a) } while (a) } while (a) } while (a) } while (a)";
        let cases: String = (0..15)
            .map(|n| format!("        case {n}: pass\n"))
            .collect();
        for (path, text, branches, nesting) in [
            ("a.rs", format!("pub fn f() {{ {chain} }}"), 5, 1),
            ("a.rs", format!("pub fn f() {{ {nested} }}"), 5, 5),
            (
                "a.rs",
                "pub fn f() { if a {} else { if b {} } }".into(),
                2,
                2,
            ),
            ("a.js", format!("function f() {{ {chain} }}"), 5, 1),
            ("a.js", format!("function f() {{ {nested} }}"), 5, 5),
            ("a.js", format!("function f() {{ {loops} }}"), 5, 5),
            ("a.py", format!("def f(a):\n    match a:\n{cases}"), 15, 1),
        ] {
            let graph = extract::extract_targets(vec![source(path, &text)], &BTreeSet::new());
            let metrics = graph.unwrap().features.function_metrics[&0];
            assert_eq!(
                (metrics.cyclomatic, metrics.max_nesting),
                (1 + branches, nesting),
                "{text}"
            );
        }
    }

    #[test]
    fn an_unconditional_default_adds_no_complexity() {
        let arms = |arm: &dyn Fn(usize) -> String| (0..9).map(arm).collect::<String>();
        let rust = |default: &str| {
            let arms = arms(&|n| format!("{n} => {{}} "));
            format!("pub fn f(a: u8) {{ match a {{ {arms} {default} => {{}} }} }}")
        };
        let python = |default: &str| {
            let arms = arms(&|n| format!("        case {n}: pass\n"));
            format!("def f(a):\n    match a:\n{arms}        case {default}: pass\n")
        };
        let js = |default: &str| {
            let arms = arms(&|n| format!("case {n}: break; "));
            format!("export function f(a) {{ switch (a) {{ {arms} {default}: }} }}")
        };
        for (path, text, expected) in [
            ("a.rs", rust("_"), 10),
            ("a.rs", rust("_ if g()"), 11),
            ("a.py", python("_"), 10),
            ("a.py", python("_ if g()"), 11),
            ("a.py", python("_, 1"), 11),
            ("a.py", python("_,"), 11),
            ("a.py", python("1, _"), 11),
            ("a.rs", rust("#[cfg(x)] _"), 10),
            ("a.js", js("default"), 10),
            ("a.js", js("case 9"), 11),
        ] {
            let result = scan_targets(&[(path, &text)]);
            let flagged = !flagged(&result, "kiss_complexity").is_empty();
            assert_eq!(flagged, expected > 10, "{text}");
            let graph = extract::extract_targets(vec![source(path, &text)], &BTreeSet::new());
            let metrics = graph.unwrap().features.function_metrics[&0];
            assert_eq!(metrics.cyclomatic, expected, "{text}");
        }
    }

    #[test]
    fn receivers_and_separators_are_not_parameters() {
        for (path, text, expected) in [
            ("a.py", "def m(self: Self, a, b, c, d, e): pass\n", 5),
            ("a.py", "def m(cls, a, /, b, *, c=1): pass\n", 3),
            ("a.py", "def m(a, self): pass\n", 2),
            ("a.py", "def m(  # noqa\n    self, a, b): pass\n", 2),
            ("a.py", "def m(\n    # why\n    self: S, a): pass\n", 1),
            ("a.ts", "function m(this: T, a: A, b?: B) {}", 2),
            ("a.js", "function m(self, a) {}", 2),
            ("a.rs", "fn m(&mut self, a: A) {}", 1),
            ("a.rs", "fn m(self: Box<Self>, #[cfg(x)] a: A) {}", 1),
            ("a.rs", "fn m(this: A) {}", 1),
        ] {
            let graph = extract::extract_targets(vec![source(path, text)], &BTreeSet::new());
            let metrics = graph.unwrap().features.function_metrics[&0];
            assert_eq!(metrics.params, expected, "{text}");
        }
    }

    #[test]
    fn a_value_that_code_uses_only_in_tests_is_not_scattered() {
        let doc = "#### PR-A-01 期限\n期限は 30 日。\n";
        let other = "#### PR-B-01 期限\n期限は 30 日。\n";
        let code = "export function f() { return 30; }\n";
        for (path, expected) in [("a.test.ts", false), ("a.ts", true)] {
            let result = scan_targets(&[("a.md", doc), ("b.md", other), (path, code)]);
            let found = !flagged(&result, "ssot_scattered_value").is_empty();
            assert_eq!(found, expected, "{path}");
        }
    }

    #[test]
    fn structure_detects_cycles_and_reports_none_for_dag() {
        let dag = scan_targets(&[
            ("src/a.ts", "export function a() { return 1; }\n"),
            (
                "src/b.ts",
                "import { a } from './a';\nexport function b() { return a(); }\n",
            ),
        ]);
        assert!(dag.structure.cycles.is_empty());

        let cyc = scan_targets(&[
            (
                "src/a.ts",
                "import { b } from './b';\nexport function a() { return b(); }\n",
            ),
            (
                "src/b.ts",
                "import { a } from './a';\nexport function b() { return a(); }\n",
            ),
        ]);
        assert!(
            cyc.structure
                .cycles
                .iter()
                .any(|c| c.scope == "node" && c.members == vec![0, 1])
        );
        assert!(
            cyc.structure
                .cycles
                .iter()
                .any(|c| c.scope == "file" && c.members == vec![0, 1])
        );
    }

    #[test]
    fn structure_detects_boundary_violations_for_configured_rules_and_impl_to_test() {
        let rules = vec![BoundaryRule {
            from_prefix: "src/domain".into(),
            forbidden_target_prefix: "src/infra".into(),
            reason: Some("domain must not depend on infra".into()),
        }];
        let result = scan_with_options(
            Input {
                previous: vec![],
                targets: vec![
                    source("src/infra/db.ts", "export function queryDb() { return 1; }\n"),
                    source(
                        "src/domain/order.ts",
                        "import { queryDb } from '../infra/db';\nimport { makeFixture } from '../order.test';\nexport function createOrder() { queryDb(); makeFixture(); }\n",
                    ),
                    source("src/order.test.ts", "export function makeFixture() { return 1; }\n"),
                ],
            },
            &Thresholds::default(),
            &rules,
        )
        .unwrap();
        assert!(
            result
                .structure
                .boundary_violations
                .iter()
                .any(|v| v.rule == "src/domain -> src/infra")
        );
        assert!(
            result
                .structure
                .boundary_violations
                .iter()
                .any(|v| v.rule == "builtin:impl_depends_on_test")
        );
    }

    #[test]
    fn structure_ranks_bottlenecks_and_reports_layer_orphans_and_code_to_doc_drift() {
        let pr = "#### PR-AUTH-01 認証\nトークンを検証する。\n";
        let sp = "#### SP-AUTH-01 認証仕様\nPR-AUTH-01 を `verify_token` で満たす。\n#### SP-ORPHAN-01 未実装仕様\nPR-AUTH-01 の補足。\n";
        let design = "## 認証設計\n`verify_token` がトークンを検証する。\n";
        let auth_old = "export function verify_token() { return 30; }\nexport function undocumented_api() { return 1; }\n";
        let auth_new = "export function verify_token() { return 7; }\nexport function undocumented_api() { return 1; }\n";
        let test_ts =
            "import { verify_token } from './auth';\ntest('verify', () => { verify_token(); });\n";

        let result = scan(Input {
            previous: vec![
                source("docs/prd.md", pr),
                source("docs/spec.md", sp),
                source("docs/design.md", design),
                source("src/auth.ts", auth_old),
                source("src/auth.test.ts", test_ts),
            ],
            targets: vec![
                source("docs/prd.md", pr),
                source("docs/spec.md", sp),
                source("docs/design.md", design),
                source("src/auth.ts", auth_new),
                source("src/auth.test.ts", test_ts),
            ],
        })
        .unwrap();

        // Top bottleneck reaches across Prd -> Spec -> Impl -> Test (4 layers).
        assert!(!result.structure.bottlenecks.is_empty());
        assert!(result.structure.bottlenecks[0].downstream_layers >= 3);

        // Layer orphans: SP-ORPHAN-01 has no impl/test; undocumented_api has no doc & no test.
        let orphan_pairs: BTreeSet<_> = result
            .structure
            .layer_orphans
            .iter()
            .map(|o| (o.kind, result.sites[&o.node].name.as_str()))
            .collect();
        assert!(orphan_pairs.contains(&("spec_without_impl_or_test", "SP-ORPHAN-01")));
        assert!(orphan_pairs.contains(&("impl_without_doc", "undocumented_api")));
        assert!(orphan_pairs.contains(&("impl_without_test", "undocumented_api")));

        // Code change in `verify_token` (node 4) must drift into unchanged design (node 3) and test (node 6).
        let drift_targets: BTreeSet<_> = result
            .drift_paths
            .iter()
            .filter(|d| result.sites[&d.from].name == "verify_token")
            .map(|d| result.sites[&d.to].name.as_str())
            .collect();
        assert!(drift_targets.contains("認証設計"));
        assert!(drift_targets.contains("verify"));
    }

    #[test]
    fn code_drift_does_not_leave_a_document_for_the_other_code_it_describes() {
        let old = "export function alpha_fn() { return 1; }\n";
        let new = "export function alpha_fn() { return 2; }\n";
        let beta = "export function beta_fn() { return 3; }\nexport function use_beta() { return beta_fn(); }\n";
        for readme in [
            "## 機能\n`alpha_fn` と `beta_fn` を提供する。\n",
            "## 機能\n`src/alpha.ts` と `src/beta.ts` に置く。\n",
        ] {
            // The document still leads to the documents depending on it.
            let guide = "## 案内\n[機能](README.md#機能) を参照。\n";
            let version = |alpha| {
                [
                    ("README.md", readme),
                    ("guide.md", guide),
                    ("src/alpha.ts", alpha),
                    ("src/beta.ts", beta),
                ]
            };
            let result = scan_versions(&version(old), &version(new));
            let expected = [("alpha_fn", "機能"), ("alpha_fn", "案内")];
            assert_eq!(drifts(&result), expected, "{readme}");
        }
    }

    /// The code leads to the design in two hops, the documents in three, and only the latter
    /// makes the design a reason to look at the code it describes.
    #[test]
    fn a_document_downstream_of_the_change_leads_to_its_code_even_if_code_reaches_it_first() {
        let version = |pr| {
            [
                ("prd.md", pr),
                ("spec.md", "#### SP-AUTH-01 仕様\nPR-AUTH-01 を満たす。\n"),
                ("guide.md", "## 案内\nSP-AUTH-01 を読む。\n"),
                (
                    "design.md",
                    "## 設計\n[案内](guide.md#案内) の `alpha_fn` と `beta_fn`。\n",
                ),
                (
                    "src/a.ts",
                    "// PR-AUTH-01\nexport function alpha_fn() {}\nexport function beta_fn() {}\n",
                ),
            ]
        };
        let result = scan_versions(
            &version("#### PR-AUTH-01 認証\n旧\n"),
            &version("#### PR-AUTH-01 認証\n新\n"),
        );
        let reached = drifts(&result).into_iter().map(|(_, to)| to);
        assert_eq!(
            reached.collect::<Vec<_>>(),
            ["SP-AUTH-01", "案内", "設計", "alpha_fn", "beta_fn"]
        );
    }

    #[test]
    fn a_document_quoting_a_code_path_drifts_on_any_definition_of_the_file() {
        let auth = |login, logout| {
            format!(
                "export function login() {{ return {login}; }}\nexport function logout() {{ return {logout}; }}\n"
            )
        };
        let old = auth(1, 1);
        for (new, changed) in [(auth(2, 1), "login"), (auth(1, 2), "logout")] {
            let version = |auth| {
                [
                    ("design.md", "## 設計\n実装は `src/auth.ts` に置く。\n"),
                    // Specifications are upstream of the code and do not follow it.
                    (
                        "spec.md",
                        "#### SP-AUTH-01 仕様\n実装は `src/auth.ts` に置く。\n",
                    ),
                    ("src/auth.ts", auth),
                ]
            };
            let result = scan_versions(&version(&old), &version(&new));
            assert_eq!(drifts(&result), [(changed, "設計")]);
        }
    }

    #[test]
    fn cycles_closed_only_by_a_shared_name_are_leads() {
        let result = scan_targets(&[
            (
                "src/parser.rs",
                "use crate::lexer::Lexer;\npub struct Parser { lexer: Lexer }\nimpl Parser { pub fn new() -> Self { Parser { lexer: Lexer::new() } } }\n",
            ),
            (
                "src/lexer.rs",
                "pub struct Lexer { buf: Vec<u8> }\nimpl Lexer { pub fn new() -> Self { Lexer { buf: Vec::new() } } }\n",
            ),
        ]);
        let cycles = &result.structure.cycles;
        let scopes: Vec<_> = cycles.iter().map(|c| (c.scope, c.certainty)).collect();
        assert_eq!(
            scopes,
            [("file", Certainty::Lead), ("node", Certainty::Lead)]
        );
    }

    #[test]
    fn an_imported_cycle_stays_a_fact_inside_a_larger_one_closed_by_a_shared_name() {
        let result = scan_targets(&[
            (
                "src/a.ts",
                "import { b } from './b';\nexport function a() { return b(); }\n",
            ),
            (
                "src/b.ts",
                "import { a } from './a';\nexport function b() { a(); setup(); }\n",
            ),
            (
                "src/c.ts",
                "import { a } from './a';\nexport function setup() { return a(); }\n",
            ),
        ]);
        let cycles = result.structure.cycles.iter();
        let found: Vec<_> = cycles
            .map(|c| (c.scope, c.certainty, &c.members[..]))
            .collect();
        assert_eq!(
            found,
            [
                ("file", Certainty::Fact, &[0, 1][..]),
                ("file", Certainty::Lead, &[0, 1, 2]),
                ("node", Certainty::Fact, &[0, 1]),
                ("node", Certainty::Lead, &[0, 1, 2]),
            ]
        );
    }

    #[test]
    fn imports_that_do_not_identify_a_definition_give_only_file_level_facts() {
        for (a, b) in [
            // `start` uses the function `run`, not the method of the same name.
            (
                "import { run } from './b';\nexport function start() { return run(); }\n",
                "import { start } from './a';\nexport function run() { return 1; }\nexport class Job { run() { return start(); } }\n",
            ),
            // The first definitions stand for the files, but use only the second ones.
            (
                "import * as b from './b';\nexport function a1() { return b.b2(); }\nexport function a2() { return 1; }\n",
                "import * as a from './a';\nexport function b1() { return a.a2(); }\nexport function b2() { return 1; }\n",
            ),
        ] {
            let input = Input {
                previous: vec![],
                targets: vec![source("src/a.ts", a), source("src/b.ts", b)],
            };
            let rule = BoundaryRule {
                from_prefix: "src/a.ts".into(),
                forbidden_target_prefix: "src/b.ts".into(),
                reason: None,
            };
            let structure = scan_with_options(input, &Thresholds::default(), &[rule])
                .unwrap()
                .structure;
            let facts = structure
                .cycles
                .iter()
                .filter(|c| c.certainty == Certainty::Fact);
            assert_eq!(facts.map(|c| c.scope).collect::<Vec<_>>(), ["file"], "{a}");
            assert!(structure.cycles.iter().any(|c| c.scope == "node"), "{a}");
            let mut violations = structure.boundary_violations.iter().peekable();
            assert!(violations.peek().is_some(), "{a}");
            assert!(violations.all(|v| v.certainty == Certainty::Fact), "{a}");
        }
    }

    #[test]
    fn a_boundary_violation_is_a_fact_only_when_the_dependency_is_imported() {
        let test = "export function setup() { return 1; }\n";
        for (app, certainty) in [
            (
                "function setup() {}\nexport function run() { setup(); }\n",
                Certainty::Lead,
            ),
            // The files are tied, but `run` is not known to use the definition standing for the test.
            (
                "import * as t from './app.test';\nexport function run() { t.setup(); }\n",
                Certainty::Lead,
            ),
            (
                "import { setup } from './app.test';\nexport function run() { setup(); }\n",
                Certainty::Fact,
            ),
        ] {
            let result = scan_targets(&[("src/app.js", app), ("src/app.test.js", test)]);
            let violations = result.structure.boundary_violations.iter();
            let found: Vec<_> = violations.map(|v| (v.rule.as_str(), v.certainty)).collect();
            assert_eq!(
                found,
                [("builtin:impl_depends_on_test", certainty)],
                "{app}"
            );
        }
    }

    /// Scan `src/infra/domain/x.ts` importing `src/infra/db.ts` below `root` with one rule.
    fn violated(root: &str, from: &str, forbidden: &str) -> Result<bool, String> {
        let input = Input {
            previous: vec![],
            targets: vec![
                source(
                    &format!("{root}src/infra/domain/x.ts"),
                    "import { query } from '../db';\nexport function x() { return query(); }\n",
                ),
                source(
                    &format!("{root}src/infra/db.ts"),
                    "export function query() { return 1; }\n",
                ),
            ],
        };
        let rule = BoundaryRule {
            from_prefix: from.into(),
            forbidden_target_prefix: forbidden.into(),
            reason: None,
        };
        let result = scan_with_options(input, &Thresholds::default(), &[rule])?;
        Ok(!result.structure.boundary_violations.is_empty())
    }

    #[test]
    fn boundary_prefixes_match_whole_segments_from_the_start_of_the_path() {
        for (root, from, forbidden, expected) in [
            ("", "src/infra/domain", "src/infra/db.ts", true),
            ("", "./src/infra/domain/", "src/infra", true),
            (
                "/home/app/",
                "/home/app/src/infra/domain",
                "/home/app/src",
                true,
            ),
            ("", "domain", "src/infra", false),
            ("", "src/infra/dom", "src/infra", false),
            ("/home/app/", "app", "/home/app/src", false),
            ("/home/app/", "src/infra/domain", "src/infra", false),
        ] {
            assert_eq!(
                violated(root, from, forbidden),
                Ok(expected),
                "{root} {from} {forbidden}"
            );
        }
        for empty in ["", ".", "/"] {
            assert!(violated("", empty, "src").is_err(), "{empty:?}");
            assert!(violated("", "src", empty).is_err(), "{empty:?}");
        }
    }

    #[test]
    fn calling_a_documented_function_does_not_document_the_caller() {
        let result = scan_targets(&[
            ("design.md", "## 設計\n`hash_value` で要約する。\n"),
            (
                "src/a.ts",
                "export function hash_value() { return 1; }\nexport function delete_account() { return hash_value(); }\n",
            ),
        ]);
        let orphans = result.structure.layer_orphans.iter();
        let found: Vec<_> = orphans
            .map(|o| (o.kind, result.sites[&o.node].name.as_str()))
            .collect();
        assert_eq!(found, [("impl_without_doc", "delete_account")]);
    }

    #[test]
    fn structure_file_neighbors_returns_undirected_1_to_2_hop_files() {
        let result = scan_targets(&[
            ("src/a.ts", "export function fa() { return 1; }\n"),
            (
                "src/b.ts",
                "import { fa } from './a';\nexport function fb() { return fa(); }\n",
            ),
            (
                "src/c.ts",
                "import { fb } from './b';\nexport function fc() { return fb(); }\n",
            ),
            (
                "src/d.ts",
                "import { fc } from './c';\nexport function fd() { return fc(); }\n",
            ),
        ]);
        // a(0) -- b(1) -- c(2) -- d(3): 1..=2 hops from a(0) are [1, 2], excluding 3-hop d(3).
        assert_eq!(result.structure.file_neighbors.get(&0), Some(&vec![1, 2]));
        assert_eq!(result.structure.file_neighbors.get(&3), Some(&vec![1, 2]));
    }

    #[test]
    fn structure_file_neighbors_include_related_files_without_an_edge() {
        let result = scan_targets(&[
            (
                "spec.md",
                "# 仕様\n`refund_period` の期限は 30日 とする。\n[制限](limits.md) と [用語](glossary.md) に従う。\n",
            ),
            ("glossary.md", "# 用語\n言葉の定義。\n"),
            (
                "policy.md",
                "# 規程\n`refund_period` の期限は 7日 とする。\n",
            ),
            ("limits.md", "見出しの無い上限の一覧。\n"),
            ("other.md", "# 別件\n関係の無い文書。\n"),
        ]);
        assert_eq!(result.numeric_conflicts.len(), 1);
        assert_eq!(result.unindexed_files, [3]);
        assert_eq!(
            result.structure.file_neighbors.get(&0),
            Some(&vec![1, 2, 3])
        );
        assert_eq!(result.structure.file_neighbors.get(&4), None);
        // A numeric conflict is not a dependency.
        assert!(result.structure.cycles.is_empty());
    }

    #[test]
    fn structure_file_neighbors_include_files_lacking_the_linked_anchor() {
        let result = scan_targets(&[
            ("a.md", "# 甲\n[乙](b.md#nowhere) に従う。\n"),
            ("b.md", "# 乙\n本文。\n"),
        ]);
        assert_eq!(result.unresolved_links[0].target_file, Some(1));
        assert_eq!(result.structure.file_neighbors.get(&0), Some(&vec![1]));
    }

    #[test]
    fn structure_file_neighbors_include_imports_of_files_without_definitions() {
        let result = scan_targets(&[
            (
                "src/a.ts",
                "import './setup';\nexport function a() { return 1; }\n",
            ),
            ("src/setup.ts", "console.log('x');\n"),
        ]);
        assert_eq!(result.unindexed_files, [1]);
        assert_eq!(result.structure.file_neighbors.get(&0), Some(&vec![1]));
    }
}
