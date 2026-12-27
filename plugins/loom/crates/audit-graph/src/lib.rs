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
    let headed = extract::markdown::heading_items(input.previous.iter().chain(&input.targets));
    let previous = extract::extract_previous(input.previous, &headed)?;
    let current = extract::extract_targets(input.targets, &headed)?;
    analyze::candidates(current, &previous)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyze::LinkFailure;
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
            ("3 か月 7 日", Some("7")),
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
}
