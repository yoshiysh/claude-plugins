//! Unified graph extraction and deterministic candidate analysis for `loom:audit`.
//!
//! Architecture:
//! - `ir`: language- and format-agnostic graph IR (`Node`, `Edge`, `FeatureIndex`, `GraphIr`).
//! - `extract`: source snapshot extractors (Markdown, Rust; extensible to multi-language).
//! - `analyze`: deterministic analyzers producing leads for readers (never audit verdicts).

pub mod analyze;
pub mod extract;
pub mod ir;

use analyze::Scan;
use ir::Input;

/// Run the `candidates_only` pipeline from raw snapshot input.
pub fn scan(input: Input) -> Result<Scan, String> {
    let previous = extract::extract_previous(input.previous)?;
    let current = extract::extract_targets(input.targets)?;
    analyze::candidates(current, &previous)
}

#[cfg(test)]
mod tests {
    use super::*;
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
        use crate::ir::{EdgeKind, GraphIr, Layer, Node, NodeKind};

        let mut ir = GraphIr::default();
        let a = ir.push_node(Node {
            file: 0,
            start: 1,
            end: 2,
            name: "PR-A01".into(),
            kind: NodeKind::DocItem,
            layer: Layer::Prd,
            version_key: Some("PR-A01".into()),
            body: Some("requirement".into()),
        });
        let b = ir.push_node(Node {
            file: 1,
            start: 10,
            end: 20,
            name: "SP-A01".into(),
            kind: NodeKind::DocItem,
            layer: Layer::Spec,
            version_key: Some("SP-A01".into()),
            body: Some("spec".into()),
        });
        ir.definitions.insert("PR-A01".into(), a);
        ir.definitions.insert("SP-A01".into(), b);
        ir.insert_ref(EdgeKind::ExplicitRef, "PR-A01".into(), "SP-A01".into());
        ir.insert_ref(EdgeKind::TableLink, "PR-A01".into(), "SP-A01".into());
        ir.insert_ref(EdgeKind::ExplicitRef, "PR-A01".into(), "MISSING-1".into());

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
        assert_eq!(
            result.unresolved,
            vec!["design.md#存在しない", "missing.md"]
        );
        assert_eq!(result.numeric_conflicts.len(), 1);
        assert_eq!(result.numeric_conflicts[0].unit, "日");
        assert_eq!(result.numeric_conflicts[0].value_a, "30");
        assert_eq!(result.numeric_conflicts[0].value_b, "7");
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
        let doc = "## 設計\n```md\n[壊れたリンク](missing.md)\n復元期限は 999 日\n```\n復元期限は 30 日。\n";
        let result = scan(Input {
            previous: vec![],
            targets: vec![fenced("design.md", doc, 1..=4)],
        })
        .unwrap();
        assert!(result.unresolved.is_empty());
        assert!(result.numeric_conflicts.is_empty());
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
}
