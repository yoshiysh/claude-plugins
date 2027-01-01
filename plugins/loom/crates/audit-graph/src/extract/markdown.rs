//! Markdown document extractor for `GraphIr`.

use crate::{
    extract::code,
    ir::{
        EdgeKind, GraphIr, Layer, Node, NodeKind, PendingCodePath, PendingLink, RefTarget, Scope,
        Source,
    },
};
use std::collections::{BTreeMap, BTreeSet};

const MAX_PENDING_REFS: usize = 10_000;

const UNITS: &[&str] = &[
    "ヶ月",
    "か月",
    "週間",
    "時間",
    "文字",
    "バイト",
    "days",
    "day",
    "sec",
    "min",
    "ms",
    "hr",
    "KB",
    "MB",
    "GB",
    "日",
    "分",
    "秒",
    "年",
    "週",
    "回",
    "件",
    "円",
    "個",
    "人",
    "字",
    "行",
    "s",
    "h",
    "B",
    "%",
];

pub(crate) fn is_item_id(s: &str) -> bool {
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

pub(crate) fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .filter(|w| !w.is_empty())
}

fn heading(line: &str) -> Option<usize> {
    let depth = line.bytes().take_while(|&b| b == b'#').count();
    ((1..=6).contains(&depth) && line[depth..].starts_with(char::is_whitespace)).then_some(depth)
}

fn heading_text(line: &str) -> &str {
    let depth = heading(line).unwrap_or(0);
    line[depth..].trim()
}

fn item_id_on_line(line: &str) -> Option<&str> {
    let content = line[heading(line).unwrap_or(0)..].trim_start();
    words(content)
        .next()
        .filter(|w| is_item_id(w) && content.starts_with(w))
}

/// GitHub-style markdown anchor slug of heading text without inline links.
pub fn slugify(text: &str) -> String {
    text.trim()
        .chars()
        .filter_map(|ch| match ch {
            '-' | '_' => Some(ch),
            ' ' => Some('-'),
            _ => ch.is_alphanumeric().then_some(ch),
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// Heading text with each inline link replaced by its label, as rendered.
fn without_links(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            i = skip_backticks(bytes, i);
            continue;
        }
        if bytes[i] == b'['
            && let Some(close) = label_end(bytes, i)
            && bytes.get(close + 1) == Some(&b'(')
            && let Some(length) = text[close..].find(')')
        {
            out.push_str(&text[copied..i]);
            out.push_str(&text[i + 1..close]);
            i = close + length + 1;
            copied = i;
            continue;
        }
        i += 1;
    }
    out.push_str(&text[copied..]);
    out
}

/// Register every heading of `file`, whether or not it became a node, so that links to headings
/// without a node still resolve. Repeated slugs are numbered as on GitHub; inline markup other
/// than links and code is not rendered first, so such headings may get a different slug.
fn register_anchors(
    file: usize,
    lines: &[&str],
    headings: &[Option<usize>],
    nodes: std::ops::Range<usize>,
    ir: &mut GraphIr,
) {
    let mut repeats: BTreeMap<String, usize> = BTreeMap::new();
    for (index, level) in headings.iter().enumerate() {
        let Some(level) = level else { continue };
        let base = slugify(&without_links(heading_text(lines[index])));
        let mut slug = base.clone();
        while repeats.contains_key(&slug) {
            let count = repeats.entry(base.clone()).or_default();
            *count += 1;
            slug = format!("{base}-{count}");
        }
        repeats.insert(slug.clone(), 0);

        let start = index + 1;
        let end = headings[start..]
            .iter()
            .position(|depth| depth.is_some_and(|depth| depth <= *level))
            .map_or(lines.len(), |offset| start + offset);
        let own = &ir.nodes[nodes.clone()];
        let node = own
            .iter()
            .rposition(|n| n.start <= start && start <= n.end)
            .or_else(|| own.iter().position(|n| n.start > start && n.start <= end))
            .map(|offset| nodes.start + offset);
        ir.anchors.insert(
            (file, slug),
            Scope {
                file,
                start,
                end,
                node,
            },
        );
    }
}

fn extract_tables(ir: &mut GraphIr, lines: &mut [&str], fenced: &[bool]) -> Result<(), String> {
    let mut columns: Option<(usize, usize)> = None;
    for (line, &is_fenced) in lines.iter_mut().zip(fenced) {
        let row = (*line).trim();
        if is_fenced || !row.starts_with('|') {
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
        for a in words(req).filter(|w| w.starts_with("PR-") && is_item_id(w)) {
            for b in words(spec).filter(|w| w.starts_with("SP-") && is_item_id(w)) {
                ir.insert_ref(EdgeKind::TableLink, a.into(), RefTarget::Id(b.into()));
                if ir.pending_refs.len() > MAX_PENDING_REFS {
                    return Err("too many references: narrow --target".into());
                }
            }
        }
    }
    Ok(())
}

fn index_doc_grams(text: &str, index: usize, target: &mut BTreeMap<[char; 4], Vec<usize>>) {
    let mut seen = BTreeSet::new();
    for token in text.split(|c: char| !c.is_alphanumeric()) {
        for gram in token.chars().collect::<Vec<_>>().windows(4) {
            let key: [char; 4] = gram.try_into().unwrap();
            if seen.insert(key) {
                target.entry(key).or_default().push(index);
            }
        }
    }
}

/// Trimmed contents of single-backtick spans outside code fences.
fn backtick_spans<'a>(lines: &[&'a str], fenced: &[bool]) -> BTreeSet<&'a str> {
    let mut spans = BTreeSet::new();
    for (&line, &is_fenced) in lines.iter().zip(fenced) {
        if is_fenced {
            continue;
        }
        let mut rest = line;
        while let Some(open) = rest.find('`') {
            let after_open = &rest[open + 1..];
            let Some(close) = after_open.find('`') else {
                break;
            };
            spans.insert(after_open[..close].trim());
            rest = &after_open[close + 1..];
        }
    }
    spans
}

fn is_identifier(span: &str) -> bool {
    span.len() >= 4
        && span
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
        && span.chars().any(|c| c.is_ascii_alphabetic())
        && !is_item_id(span)
}

fn is_code_path(span: &str) -> bool {
    !span.contains(char::is_whitespace) && code::for_path(span).is_some()
}

/// Byte offset just past the code span opened by the backtick run at `start`,
/// or past the run itself when nothing closes it.
fn skip_backticks(bytes: &[u8], start: usize) -> usize {
    let run = |from: usize| bytes[from..].iter().take_while(|&&b| b == b'`').count();
    let width = run(start);
    let mut i = start + width;
    while i < bytes.len() {
        let found = run(i);
        if found == width {
            return i + found;
        }
        i += found.max(1);
    }
    start + width
}

/// Offset of the `]` matching the `[` at `open`, ignoring brackets in code spans.
fn label_end(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 0;
    let mut i = open;
    while i < bytes.len() {
        match bytes[i] {
            b'`' => {
                i = skip_backticks(bytes, i);
                continue;
            }
            b'\\' => i += 1,
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Links to markdown files or anchors with their 0-based line offsets.
fn extract_markdown_links(lines: &[&str], fenced: &[bool]) -> Vec<(usize, String)> {
    let mut links = Vec::new();
    for (offset, (&line, &is_fenced)) in lines.iter().zip(fenced).enumerate() {
        if is_fenced {
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'`' {
                i = skip_backticks(bytes, i);
                continue;
            }
            if bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            if bytes[i] == b'['
                && (i == 0 || bytes[i - 1] != b'!')
                && let Some(close_bracket) = label_end(bytes, i)
                && bytes.get(close_bracket + 1) == Some(&b'(')
            {
                let target_start = close_bracket + 2;
                if let Some(close_paren) = line[target_start..].find(')') {
                    let raw = line[target_start..target_start + close_paren].trim();
                    let target = raw.split_whitespace().next().unwrap_or("");
                    if !target.starts_with("http://")
                        && !target.starts_with("https://")
                        && !target.starts_with("mailto:")
                        && (target.starts_with('#') || target.contains(".md"))
                    {
                        links.push((offset, target.to_owned()));
                    }
                    i = target_start + close_paren + 1;
                    continue;
                }
            }
            i += 1;
        }
    }
    links
}

/// Split the number at the start of `s` from the rest, reading `1,000` as one number.
fn split_number(s: &str) -> (String, &str) {
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let mut end = digits(s);
    if end <= 3 {
        while s[end..].starts_with(',') && digits(&s[end + 1..]) == 3 {
            end += 4;
        }
    }
    if s[end..].starts_with('.') {
        let fraction = digits(&s[end + 1..]);
        if fraction > 0 {
            end += 1 + fraction;
        }
    }
    (s[..end].replace(',', ""), &s[end..])
}

/// Text after a calendar date (`2026年12月27日`, `2026年12月`, `12月27日`) at the start of `s`.
fn strip_date(s: &str) -> Option<&str> {
    let part = |s: &'_ str, unit: char| -> Option<usize> {
        let trimmed = s.trim_start_matches(' ');
        let rest = trimmed.trim_start_matches(|c: char| c.is_ascii_digit());
        if rest.len() == trimmed.len() {
            return None;
        }
        let rest = rest.trim_start_matches(' ').strip_prefix(unit)?;
        Some(s.len() - rest.len())
    };
    let year = part(s, '年').unwrap_or(0);
    let month = year + part(&s[year..], '月')?;
    match part(&s[month..], '日') {
        Some(day) => Some(&s[month + day..]),
        None => (year > 0).then_some(&s[month..]),
    }
}

/// Unit following `number`, unless the pair is an ordinal such as `3 行目` or a calendar year.
fn quantity_unit(number: &str, rest: &str) -> Option<&'static str> {
    let (unit, after) = UNITS.iter().find_map(|&unit| {
        let after = rest.strip_prefix(unit)?;
        // An ASCII unit must not be a prefix of a longer word.
        let whole = !unit.is_ascii() || !after.starts_with(|c: char| c.is_ascii_alphanumeric());
        whole.then_some((unit, after))
    })?;
    let ordinal = after
        .strip_prefix('目')
        .is_some_and(|s| !s.starts_with(['安', '標', '的', '途', '処']));
    // `2026 年` names a year, while `2026 年間` is a duration.
    let calendar_year = unit == "年"
        && !after.starts_with('間')
        && number
            .parse()
            .is_ok_and(|year| (1900..=2099).contains(&year));
    (!ordinal && !calendar_year).then_some(unit)
}

fn extract_quantities(
    lines: &[&str],
    fenced: &[bool],
) -> (BTreeMap<String, BTreeSet<String>>, Option<&'static str>) {
    let mut bound = None;
    let mut out: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    // Exclude the entire explicitly marked old-version clause, even when
    // its unit differs. A separate current clause is still eligible.
    for line in lines
        .iter()
        .zip(fenced)
        .filter(|(_, fenced)| !**fenced)
        .flat_map(|(line, _)| line.split(['。', '！', '？', '、', '；']))
        .filter(|line| {
            let line = line.trim_start();
            let clause = item_id_on_line(line)
                .and_then(|id| line.split_once(id))
                .map_or(line, |(_, body)| body.trim_start());
            !clause.starts_with("旧版は")
        })
    {
        let mut rest = line;
        let mut prev = ' ';
        while let Some(c) = rest.chars().next() {
            // Single-kanji durations only. Do not read the tail of 十一週間
            // or turn expressions such as 一日 (a calendar date) into durations.
            let kanji = "一二三四五六七八九"
                .chars()
                .position(|n| n == c)
                .filter(|_| !"〇零一二三四五六七八九十百千万億兆数何同統唯".contains(prev))
                .filter(|_| {
                    rest[c.len_utf8()..].starts_with("週間")
                        || rest[c.len_utf8()..].starts_with("時間")
                });
            // Skip digits embedded in identifiers or dates (e.g. PR-AUTH-01, 2026-12-27).
            if (!c.is_ascii_digit() && kanji.is_none())
                || prev.is_ascii_alphanumeric()
                || matches!(prev, '-' | '_' | '.')
            {
                prev = c;
                rest = &rest[c.len_utf8()..];
                continue;
            }
            if let Some(after) = strip_date(rest) {
                prev = ' ';
                rest = after;
                continue;
            }
            let (number, after) = match kanji {
                Some(i) => ((i + 1).to_string(), &rest[c.len_utf8()..]),
                None => split_number(rest),
            };
            let before = line[..line.len() - rest.len()].trim_end_matches(' ');
            let ordinal = before.ends_with('第') && !before.ends_with("次第");
            if !ordinal && let Some(unit) = quantity_unit(&number, after.trim_start_matches(' ')) {
                // Multiple quantities (including repetitions) can govern different predicates.
                bound = if out.is_empty() {
                    let suffix = after.trim_start_matches(' ')[unit.len()..].trim_start();
                    ["以上", "以下", "未満", "以内", "超過", "超"]
                        .into_iter()
                        .find(|word| suffix.starts_with(word))
                } else {
                    None
                };
                out.entry(unit.to_owned()).or_default().insert(number);
            }
            prev = '0';
            rest = after;
        }
    }
    (out, bound)
}

/// Index features, links and text of a node whose own lines are `lines`.
fn index_doc_node(
    ir: &mut GraphIr,
    index: usize,
    text_for_grams: &str,
    lines: &[&str],
    fenced: &[bool],
) {
    index_doc_grams(text_for_grams, index, &mut ir.features.all_doc_grams);
    for span in backtick_spans(lines, fenced) {
        if is_identifier(span) {
            ir.features
                .doc_identifiers
                .entry(span.to_owned())
                .or_default()
                .push(index);
        }
        if is_code_path(span) {
            ir.pending_code_paths.push(PendingCodePath {
                doc_node: index,
                raw_path: span.to_owned(),
            });
        }
    }
    let (quantities, bound) = extract_quantities(lines, fenced);
    if let Some(b) = bound {
        ir.features.doc_bounds.insert(index, b);
    }
    if !quantities.is_empty() {
        ir.features.doc_quantities.insert(index, quantities);
    }
    let start = ir.nodes[index].start;
    for (offset, raw_target) in extract_markdown_links(lines, fenced) {
        ir.pending_links.push(PendingLink {
            from_node: index,
            line: start + offset,
            raw_target,
        });
    }
}

fn heading_depths(lines: &[&str], fenced: &[bool]) -> Vec<Option<usize>> {
    lines
        .iter()
        .zip(fenced)
        .map(|(line, &is_fenced)| if is_fenced { None } else { heading(line) })
        .collect()
}

/// Items defined by a heading, as `(first line, end, ID)` with 0-based half-open ranges.
/// A heading nested in an item belongs to it and defines nothing, even if it starts with an ID.
fn headed_items<'a>(lines: &[&'a str], headings: &[Option<usize>]) -> Vec<(usize, usize, &'a str)> {
    let mut items = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let start = i;
        i += 1;
        if let Some(level) = headings[start]
            && let Some(id) = item_id_on_line(lines[start])
        {
            while i < lines.len() && headings[i].is_none_or(|depth| depth > level) {
                i += 1;
            }
            items.push((start, i, id));
        }
    }
    items
}

/// IDs defined by a heading in any of the markdown `sources`.
pub fn heading_items<'a>(sources: impl IntoIterator<Item = &'a Source>) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for source in sources {
        // Sources without a complete mask are rejected by `extract`.
        let fenced = source.fenced.as_deref().unwrap_or_default();
        let lines: Vec<_> = source.text.lines().take(fenced.len()).collect();
        let items = headed_items(&lines, &heading_depths(&lines, fenced));
        ids.extend(items.into_iter().map(|(_, _, id)| id.to_owned()));
    }
    ids
}

/// Extract Markdown items (`PR-*`/`SP-*`), general heading sections, traceability table links,
/// markdown links, inline references, and text/numeric features into `ir`.
/// `headed` is the `heading_items` of every snapshot being compared.
pub fn extract(
    file: usize,
    source: &Source,
    headed: &BTreeSet<String>,
    ir: &mut GraphIr,
) -> Result<(), String> {
    let mut lines: Vec<_> = source.text.lines().collect();
    // The caller may count one more line than lines() after a final newline.
    let fenced = source
        .fenced
        .as_deref()
        .filter(|mask| mask.len() >= lines.len())
        .ok_or("missing or short fence mask")?;
    extract_tables(ir, &mut lines, fenced)?;
    let headings = heading_depths(&lines, fenced);
    let headed_here = headed_items(&lines, &headings);
    let first_heading = headings.iter().position(Option::is_some);
    // Item starting at each line, as `(end, ID)`. Without item headings a line may define one,
    // unless it sits under a general heading and a heading elsewhere defines that ID: then it is
    // prose citing the item.
    let mut items: Vec<Option<(usize, &str)>> = vec![None; lines.len()];
    for &(start, end, id) in &headed_here {
        items[start] = Some((end, id));
    }
    if headed_here.is_empty() {
        for (at, line) in lines.iter().enumerate().filter(|&(at, _)| !fenced[at]) {
            items[at] = item_id_on_line(line)
                .filter(|&id| !headed.contains(id) || first_heading.is_none_or(|first| first > at))
                .map(|id| (at + 1, id));
        }
    }
    let has_any_items = items.iter().any(Option::is_some);

    let first_node = ir.nodes.len();
    let mut occurrences: BTreeMap<&str, usize> = BTreeMap::new();
    let mut i = 0;
    while i < lines.len() {
        let start = i;
        i += 1;
        if let Some((end, name)) = items[start] {
            i = end;
            let body = lines[start..i].join("\n").trim_end().to_owned();
            if ir.definitions.contains_key(name) {
                return Err(format!("duplicate item {name} at line {}", start + 1));
            }
            let layer = if name.starts_with("PR-") {
                Layer::Prd
            } else {
                Layer::Spec
            };
            let index = ir.push_node(Node {
                file,
                start: start + 1,
                end: i,
                name: name.into(),
                kind: NodeKind::DocItem,
                layer,
                occurrence: 0,
                is_public: false,
                body: Some(body.clone()),
            });
            ir.definitions.insert(name.into(), index);
            let current = body.split_once(name).unwrap().1;
            if name.starts_with("PR-") {
                index_doc_grams(current, index, &mut ir.features.doc_grams);
            } else {
                for r in words(&body)
                    .filter(|w| w.starts_with("PR-") && is_item_id(w))
                    .collect::<BTreeSet<_>>()
                {
                    ir.insert_ref(EdgeKind::ExplicitRef, r.into(), RefTarget::Id(name.into()));
                }
            }
            index_doc_node(ir, index, current, &lines[start..i], &fenced[start..i]);
            continue;
        }

        if headings[start].is_none() {
            continue;
        }
        let title = heading_text(lines[start]);
        let count = occurrences.entry(title).or_default();
        let occurrence = *count;
        *count += 1;
        // A section ends before the next heading of any depth, so nested sections stay separate.
        let end = headings[i..]
            .iter()
            .position(Option::is_some)
            .map_or(lines.len(), |offset| i + offset);
        // Item lines are nodes of their own; the prose around them still belongs to the section.
        let own: Vec<&str> = (start..end)
            .map(|at| if items[at].is_some() { "" } else { lines[at] })
            .collect();
        let has_own_body = own[1..].iter().any(|line| !line.trim().is_empty());
        if title.is_empty() || (has_any_items && !has_own_body) {
            continue;
        }
        let body = (start..end)
            .filter(|&at| items[at].is_none())
            .map(|at| lines[at])
            .collect::<Vec<_>>()
            .join("\n")
            .trim_end()
            .to_owned();
        let index = ir.push_node(Node {
            file,
            start: start + 1,
            end,
            name: title.to_owned(),
            kind: NodeKind::DocSection,
            layer: Layer::Doc,
            occurrence,
            is_public: false,
            body: Some(body.clone()),
        });
        for r in words(&body)
            .filter(|w| is_item_id(w))
            .collect::<BTreeSet<_>>()
        {
            ir.insert_ref(EdgeKind::ExplicitRef, r.into(), RefTarget::Node(index));
        }
        index_doc_node(ir, index, &body, &own, &fenced[start..end]);
    }
    register_anchors(file, &lines, &headings, first_node..ir.nodes.len(), ir);
    Ok(())
}

#[cfg(test)]
mod quantity_tests {
    #[test]
    fn retain_both_parts_of_a_calendar_duration_for_other_analyzers() {
        let (values, _) = super::extract_quantities(&["3 か月 7 日"], &[false]);
        assert!(values["か月"].contains("3") && values["日"].contains("7"));
    }
}
