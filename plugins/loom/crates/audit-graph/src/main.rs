//! Read source snapshots on stdin. Edges are leads for a reader, never audit verdicts.
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
};
use syn::visit::{self, Visit};

#[derive(Deserialize)]
struct Input {
    targets: Vec<Source>,
    previous: Vec<Source>,
}
#[derive(Deserialize)]
struct Source {
    path: String,
    text: String,
    fenced: Option<Vec<bool>>,
}
#[derive(Serialize)]
struct Site {
    file: usize,
    start: usize,
    end: usize,
    name: String,
}
#[derive(Default)]
struct Graph {
    sites: Vec<Site>,
    bodies: BTreeMap<String, String>,
    grams: BTreeMap<[char; 4], Vec<usize>>,
    definitions: BTreeMap<String, usize>,
    references: BTreeSet<(String, String)>,
    integers: BTreeMap<String, Vec<usize>>,
}

#[derive(Default)]
struct Numbers(BTreeSet<String>);
impl<'a> Visit<'a> for Numbers {
    // Also index the value of a simple literal sum/difference, without
    // evaluating code or assuming a machine integer width.
    fn visit_expr_binary(&mut self, expr: &'a syn::ExprBinary) {
        let number = |e: &syn::Expr| match e {
            syn::Expr::Lit(lit) => match &lit.lit {
                syn::Lit::Int(n) => n.base10_parse::<u128>().ok(),
                _ => None,
            },
            _ => None,
        };
        if let (Some(a), Some(b)) = (number(&expr.left), number(&expr.right)) {
            let value = match expr.op {
                syn::BinOp::Add(_) => a.checked_add(b),
                syn::BinOp::Sub(_) => a.checked_sub(b),
                _ => None,
            };
            if let Some(v) = value {
                self.0.insert(v.to_string());
            }
        }
        visit::visit_expr_binary(self, expr);
    }
    fn visit_lit_int(&mut self, n: &'a syn::LitInt) {
        self.0.insert(n.base10_digits().into());
    }
    // Nested items have their own definitions.
    fn visit_item(&mut self, _: &'a syn::Item) {}
}
struct Functions<'a> {
    file: usize,
    graph: &'a mut Graph,
}
impl Functions<'_> {
    fn record(&mut self, sig: &syn::Signature, block: &syn::Block) {
        let i = self.graph.sites.len();
        self.graph.sites.push(Site {
            file: self.file,
            start: sig.fn_token.span.start().line,
            end: block.brace_token.span.close().end().line,
            name: sig.ident.to_string(),
        });
        let mut numbers = Numbers::default();
        numbers.visit_block(block);
        for n in numbers.0 {
            self.graph.integers.entry(n).or_default().push(i);
        }
    }
}
impl<'a> Visit<'a> for Functions<'_> {
    fn visit_item_fn(&mut self, f: &'a syn::ItemFn) {
        self.record(&f.sig, &f.block);
        visit::visit_item_fn(self, f);
    }
    fn visit_impl_item_fn(&mut self, f: &'a syn::ImplItemFn) {
        self.record(&f.sig, &f.block);
        visit::visit_impl_item_fn(self, f);
    }
}

fn id(s: &str) -> bool {
    let Some((kind, tail)) = s.split_once('-') else {
        return false;
    };
    let (area, num) = tail.split_once('-').unwrap_or_else(|| {
        tail.split_at(
            tail.find(|c: char| c.is_ascii_digit())
                .unwrap_or(tail.len()),
        )
    });
    matches!(kind, "PR" | "SP")
        && area.starts_with(|c: char| c.is_ascii_uppercase())
        && area
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && !num.is_empty()
        && num.bytes().all(|b| b.is_ascii_digit())
}
fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .filter(|w| !w.is_empty())
}
fn heading(line: &str) -> Option<usize> {
    let depth = line.bytes().take_while(|&b| b == b'#').count();
    ((1..=6).contains(&depth) && line[depth..].starts_with(char::is_whitespace)).then_some(depth)
}
fn item(line: &str) -> Option<&str> {
    let content = line[heading(line).unwrap_or(0)..].trim_start();
    words(content)
        .next()
        .filter(|w| id(w) && content.starts_with(w))
}
fn too_common(shared: usize, total: usize) -> bool {
    shared > (total / 2).clamp(4, 32)
}
impl Graph {
    fn tables(&mut self, lines: &mut [&str], fenced: &[bool]) -> Result<(), String> {
        let mut columns: Option<(usize, usize)> = None;
        for (line, &fenced) in lines.iter_mut().zip(fenced) {
            let row = (*line).trim();
            if fenced || !row.starts_with('|') {
                columns = None;
                continue;
            }
            let cells: Vec<_> = row[1..].split('|').collect();
            let header: Vec<_> = cells
                .iter()
                .map(|c| c.split_whitespace().collect::<String>())
                .collect();
            if let (Some(r), Some(s)) = (
                header.iter().position(|c| c == "要求ID"),
                header
                    .iter()
                    .position(|c| c == "仕様項目ID" || c == "仕様ID"),
            ) {
                columns = Some((r, s));
                *line = "";
                continue;
            }
            let Some((r, s)) = columns else { continue };
            // Keep line numbers but never attach table links to the enclosing section.
            *line = "";
            let (Some(req), Some(spec)) = (cells.get(r), cells.get(s)) else {
                continue;
            };
            for a in words(req).filter(|w| w.starts_with("PR-") && id(w)) {
                for b in words(spec).filter(|w| w.starts_with("SP-") && id(w)) {
                    self.references.insert((a.into(), b.into()));
                    if self.references.len() > 10000 {
                        return Err("too many references: narrow --target".into());
                    }
                }
            }
        }
        Ok(())
    }

    fn markdown(&mut self, file: usize, source: &Source) -> Result<(), String> {
        let mut lines: Vec<_> = source.text.lines().collect();
        // The caller may count one more line than lines() after a final newline.
        let fenced = source
            .fenced
            .as_deref()
            .filter(|mask| mask.len() >= lines.len())
            .ok_or("missing or short fence mask")?;
        self.tables(&mut lines, fenced)?;
        let headings: Vec<_> = lines
            .iter()
            .zip(fenced)
            .map(|(line, &fenced)| if fenced { None } else { heading(line) })
            .collect();
        let structured = lines
            .iter()
            .zip(&headings)
            .any(|(line, depth)| depth.is_some() && item(line).is_some());
        let mut i = 0;
        while i < lines.len() {
            let start = i;
            i += 1;
            if fenced[start] || (structured && headings[start].is_none()) {
                continue;
            }
            let Some(name) = item(lines[start]) else {
                continue;
            };
            if let Some(level) = headings[start] {
                while i < lines.len() && headings[i].is_none_or(|depth| depth > level) {
                    i += 1;
                }
            }
            let index = self.sites.len();
            self.sites.push(Site {
                file,
                start: start + 1,
                end: i,
                name: name.into(),
            });
            let body = lines[start..i].join("\n").trim_end().to_owned();
            if self.bodies.insert(name.into(), body.clone()).is_some() {
                return Err(format!("duplicate item {name} at line {}", start + 1));
            }
            self.definitions.insert(name.into(), index);
            if name.starts_with("PR-") {
                let current = body.split_once(name).unwrap().1;
                let mut seen = BTreeSet::new();
                for token in current.split(|c: char| !c.is_alphanumeric()) {
                    for gram in token.chars().collect::<Vec<_>>().windows(4) {
                        let key: [char; 4] = gram.try_into().unwrap();
                        if seen.insert(key) {
                            self.grams.entry(key).or_default().push(index);
                        }
                    }
                }
            } else {
                for r in words(&body)
                    .filter(|w| w.starts_with("PR-") && id(w))
                    .collect::<BTreeSet<_>>()
                {
                    self.references.insert((r.into(), name.into()));
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
struct Scan {
    mode: &'static str,
    files: Vec<String>,
    indexed: usize,
    ignored_common_grams: usize,
    ignored_common_integers: usize,
    sites: BTreeMap<usize, Site>,
    pairs: BTreeSet<(&'static str, usize, usize)>,
    unresolved: Vec<String>,
}
fn scan(input: Input) -> Result<Scan, String> {
    let mut old = Graph::default();
    for s in input.previous {
        if !s.path.ends_with(".md") {
            return Err(format!("expected .md: {}", s.path));
        }
        old.markdown(0, &s)
            .map_err(|e| format!("{}: {e}", s.path))?;
    }
    let mut graph = Graph::default();
    let mut files = vec![];
    for (file, s) in input.targets.into_iter().enumerate() {
        if s.path.ends_with(".rs") {
            let ast = syn::parse_file(&s.text).map_err(|e| format!("{}: {e}", s.path))?;
            Functions {
                file,
                graph: &mut graph,
            }
            .visit_file(&ast);
        } else if s.path.ends_with(".md") {
            graph
                .markdown(file, &s)
                .map_err(|e| format!("{}: {e}", s.path))?;
        } else {
            return Err(format!("expected .md or .rs: {}", s.path));
        }
        files.push(s.path);
    }
    let mut pairs = BTreeSet::new();
    let mut remaining = 1_000_000usize;
    let mut link = |kind, a, b| {
        remaining = remaining
            .checked_sub(1)
            .ok_or("too many comparisons: narrow --target")?;
        pairs.insert((kind, a, b));
        if pairs.len() > 10000 {
            return Err("too many candidates: narrow --target");
        }
        Ok(())
    };
    // Repeated boilerplate joins almost every requirement. Disclose skipped
    // features and retain all explicit links regardless of their frequency.
    let requirements = graph
        .definitions
        .keys()
        .filter(|s| s.starts_with("PR-"))
        .count();
    let mut ignored_common_grams = 0;
    for group in graph.grams.values() {
        if too_common(group.len(), requirements) {
            ignored_common_grams += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                if graph.sites[a].file != graph.sites[b].file {
                    link("prd", a, b)?;
                }
            }
        }
    }
    let functions = graph.sites.len() - graph.definitions.len();
    let mut ignored_common_integers = 0;
    for group in graph.integers.values() {
        if too_common(group.len(), functions) {
            ignored_common_integers += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                link("dry", a, b)?;
            }
        }
    }
    let mut unresolved = BTreeSet::new();
    for (name, spec) in graph.references {
        for id in [&name, &spec] {
            if !graph.definitions.contains_key(id) {
                unresolved.insert(id.to_owned());
            }
        }
        if let (Some(&a), Some(&b)) = (graph.definitions.get(&name), graph.definitions.get(&spec)) {
            let stale = old
                .bodies
                .get(&name)
                .is_some_and(|text| text != &graph.bodies[&name])
                && old.bodies.get(&spec) == graph.bodies.get(&spec);
            link(
                if stale {
                    "changed_pr_unchanged_sp"
                } else {
                    "trace"
                },
                a,
                b,
            )?;
        }
    }
    let used: BTreeSet<_> = pairs.iter().flat_map(|&(_, a, b)| [a, b]).collect();
    Ok(Scan {
        mode: "candidates_only",
        files,
        indexed: graph.sites.len(),
        ignored_common_grams,
        ignored_common_integers,
        sites: graph
            .sites
            .into_iter()
            .enumerate()
            .filter(|(i, _)| used.contains(i))
            .collect(),
        pairs,
        unresolved: unresolved.into_iter().collect(),
    })
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let sources: Input = serde_json::from_reader(io::stdin().lock())?;
    serde_json::to_writer(io::stdout().lock(), &scan(sources)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let result=scan(Input{previous:vec![],targets:vec![source("one.md","PR-A99 欠番\n#### PR-A01 保管期間\n#### PR-A02 保管期間"),source("two.md","#### SP-B01 PR-A01\n#### SP-B02 仕様\n## 表\n| 仕様項目 ID | 要求 ID |\n|---|---|\n| SP-B01, SP-B02 | PR-A01、PR-A02 |")]}).unwrap();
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
        let result=scan(Input{previous:vec![],targets:vec![
            source("one.md","PR-A01 保管\nPR-A02 電話"),
            source("two.md","#### SP-A01 保管\n#### SP-A02 電話\n| 要求 ID | 仕様項目 ID |\n|---|---|\n| PR-A01 | SP-A01 |\n| PR-A02 | SP-A02 |"),
        ]}).unwrap();
        assert_eq!(
            result.pairs,
            BTreeSet::from([("trace", 0, 2), ("trace", 1, 3)])
        );
    }
    #[test]
    fn independent_literals_not_references() {
        let result=scan(Input{previous:vec![],targets:vec![source("x.rs","const TTL:u32=5;\nfn a(){let _=TTL;}\nfn b(){let _=TTL;}\nfn c(){let _=0x05;}\nimpl X { fn c(){\nlet _=5u32;\n} }")]}).unwrap();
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
}
