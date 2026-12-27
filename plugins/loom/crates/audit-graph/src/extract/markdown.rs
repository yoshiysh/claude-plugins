//! Markdown document extractor for `GraphIr`.

use crate::ir::{EdgeKind, GraphIr, Layer, Node, NodeKind, PendingLink, Source};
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
    "個",
    "人",
    "字",
    "行",
    "s",
    "h",
    "B",
    "%",
];

fn is_item_id(s: &str) -> bool {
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

/// Normalize a heading string into a GitHub-style markdown anchor slug.
pub fn slugify(text: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in text.trim().chars() {
        if ch.is_alphanumeric() || ch == '_' {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
            prev_dash = false;
        } else if (ch.is_whitespace() || ch == '-') && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn file_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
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
                ir.insert_ref(EdgeKind::TableLink, a.into(), b.into());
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

fn extract_backtick_identifiers(lines: &[&str], fenced: &[bool]) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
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
            let span = after_open[..close].trim();
            if span.len() >= 4
                && span
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
                && span.chars().any(|c| c.is_ascii_alphabetic())
                && !is_item_id(span)
            {
                ids.insert(span.to_owned());
            }
            rest = &after_open[close + 1..];
        }
    }
    ids
}

fn extract_markdown_links(lines: &[&str], fenced: &[bool]) -> Vec<String> {
    let mut links = Vec::new();
    for (&line, &is_fenced) in lines.iter().zip(fenced) {
        if is_fenced {
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'['
                && (i == 0 || bytes[i - 1] != b'!')
                && let Some(close_bracket) = line[i + 1..].find("](")
            {
                let target_start = i + 1 + close_bracket + 2;
                if let Some(close_paren) = line[target_start..].find(')') {
                    let raw = line[target_start..target_start + close_paren].trim();
                    let target = raw.split_whitespace().next().unwrap_or("");
                    if !target.is_empty()
                        && !target.starts_with("http://")
                        && !target.starts_with("https://")
                        && !target.starts_with("mailto:")
                        && (target.starts_with('#') || target.contains(".md"))
                    {
                        links.push(target.to_owned());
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

fn extract_quantities(lines: &[&str], fenced: &[bool]) -> BTreeMap<String, BTreeSet<String>> {
    let mut out: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (&line, &is_fenced) in lines.iter().zip(fenced) {
        if is_fenced {
            continue;
        }
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        let mut idx = 0;
        while idx < chars.len() {
            if !chars[idx].1.is_ascii_digit() {
                idx += 1;
                continue;
            }
            // Skip digits embedded in identifiers or dates (e.g. PR-AUTH-01, 2026-12-27).
            if idx > 0 {
                let prev = chars[idx - 1].1;
                if prev.is_ascii_alphanumeric() || prev == '-' || prev == '_' || prev == '.' {
                    idx += 1;
                    continue;
                }
            }
            let num_start = chars[idx].0;
            let mut end = idx;
            let mut saw_dot = false;
            while end < chars.len() {
                let c = chars[end].1;
                if c.is_ascii_digit() {
                    end += 1;
                } else if c == '.'
                    && !saw_dot
                    && end + 1 < chars.len()
                    && chars[end + 1].1.is_ascii_digit()
                {
                    saw_dot = true;
                    end += 1;
                } else {
                    break;
                }
            }
            let num_end = if end < chars.len() {
                chars[end].0
            } else {
                line.len()
            };
            let number = &line[num_start..num_end];
            let rest = line[num_end..].trim_start_matches(' ');
            // Skip date-like sequences such as `2026-12-27`.
            if !rest.starts_with('-') {
                for &unit in UNITS {
                    if let Some(after_unit) = rest.strip_prefix(unit) {
                        // For ASCII units, ensure we do not match a prefix of a longer word.
                        let ascii_boundary = !unit.is_ascii()
                            || after_unit
                                .chars()
                                .next()
                                .is_none_or(|c| !c.is_ascii_alphanumeric());
                        if ascii_boundary {
                            out.entry(unit.to_owned())
                                .or_default()
                                .insert(number.to_owned());
                            break;
                        }
                    }
                }
            }
            idx = end;
        }
    }
    out
}

fn index_doc_features(
    ir: &mut GraphIr,
    index: usize,
    text_for_grams: &str,
    section_lines: &[&str],
    section_fenced: &[bool],
) {
    index_doc_grams(text_for_grams, index, &mut ir.features.all_doc_grams);
    for ident in extract_backtick_identifiers(section_lines, section_fenced) {
        ir.features
            .doc_identifiers
            .entry(ident)
            .or_default()
            .push(index);
    }
    let quantities = extract_quantities(section_lines, section_fenced);
    if !quantities.is_empty() {
        ir.features.doc_quantities.insert(index, quantities);
    }
}

/// Extract Markdown items (`PR-*`/`SP-*`), general heading sections, traceability table links,
/// markdown links, inline references, and text/numeric features into `ir`.
pub fn extract(file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
    let mut lines: Vec<_> = source.text.lines().collect();
    // The caller may count one more line than lines() after a final newline.
    let fenced = source
        .fenced
        .as_deref()
        .filter(|mask| mask.len() >= lines.len())
        .ok_or("missing or short fence mask")?;
    extract_tables(ir, &mut lines, fenced)?;
    let headings: Vec<_> = lines
        .iter()
        .zip(fenced)
        .map(|(line, &is_fenced)| if is_fenced { None } else { heading(line) })
        .collect();
    let has_item_headings = lines
        .iter()
        .zip(&headings)
        .any(|(line, depth)| depth.is_some() && item_id_on_line(line).is_some());
    let has_any_items = lines
        .iter()
        .zip(fenced)
        .any(|(line, &is_fenced)| !is_fenced && item_id_on_line(line).is_some());

    let basename = file_basename(&source.path);
    let mut i = 0;
    while i < lines.len() {
        let start = i;
        i += 1;
        if fenced[start] {
            continue;
        }
        if let Some(name) = item_id_on_line(lines[start]) {
            if has_item_headings && headings[start].is_none() {
                continue;
            }
            if let Some(level) = headings[start] {
                while i < lines.len() && headings[i].is_none_or(|depth| depth > level) {
                    i += 1;
                }
            }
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
                version_key: Some(name.into()),
                body: Some(body.clone()),
            });
            ir.file_entry_nodes.entry(file).or_insert(index);
            ir.definitions.insert(name.into(), index);
            if headings[start].is_some() {
                let title = heading_text(lines[start]);
                let slug = slugify(title);
                if !slug.is_empty() {
                    ir.section_anchors.entry((file, slug)).or_insert(index);
                }
                ir.section_anchors
                    .entry((file, title.to_owned()))
                    .or_insert(index);
            }
            let current = body.split_once(name).unwrap().1;
            if name.starts_with("PR-") {
                index_doc_grams(current, index, &mut ir.features.doc_grams);
            } else {
                for r in words(&body)
                    .filter(|w| w.starts_with("PR-") && is_item_id(w))
                    .collect::<BTreeSet<_>>()
                {
                    ir.insert_ref(EdgeKind::ExplicitRef, r.into(), name.into());
                }
            }
            index_doc_features(ir, index, current, &lines[start..i], &fenced[start..i]);
            for target in extract_markdown_links(&lines[start..i], &fenced[start..i]) {
                ir.pending_links.push(PendingLink {
                    from_node: index,
                    from_file: file,
                    raw_target: target,
                });
            }
            continue;
        }

        // General heading sections: index all heading sections in general docs (no PR/SP items),
        // or non-empty non-ID heading sections in mixed docs (skipping empty / table-only headings).
        let Some(level) = headings[start] else {
            continue;
        };
        let mut end = i;
        while end < lines.len() && headings[end].is_none_or(|depth| depth > level) {
            end += 1;
        }
        // Own body ends before the first child heading so nested sections are indexed individually.
        let mut own_end = i;
        while own_end < end && headings[own_end].is_none() {
            own_end += 1;
        }
        let has_own_body = lines[start + 1..own_end]
            .iter()
            .any(|l| !l.trim().is_empty());
        if has_any_items && !has_own_body {
            continue;
        }
        let title = heading_text(lines[start]);
        if title.is_empty() {
            continue;
        }
        let section_end = if own_end > start + 1 { own_end } else { end };
        let body = lines[start..section_end].join("\n").trim_end().to_owned();
        let def_key = format!("{basename}#{title}");
        let version_key = if ir.version_keys.contains_key(&def_key) {
            format!("{def_key}@{}", start + 1)
        } else {
            def_key.clone()
        };
        let index = ir.push_node(Node {
            file,
            start: start + 1,
            end: section_end,
            name: title.to_owned(),
            kind: NodeKind::DocSection,
            layer: Layer::Doc,
            version_key: Some(version_key.clone()),
            body: Some(body.clone()),
        });
        ir.file_entry_nodes.entry(file).or_insert(index);
        ir.definitions.entry(version_key.clone()).or_insert(index);
        let slug = slugify(title);
        if !slug.is_empty() {
            ir.section_anchors.entry((file, slug)).or_insert(index);
        }
        ir.section_anchors
            .entry((file, title.to_owned()))
            .or_insert(index);

        for r in words(&body)
            .filter(|w| is_item_id(w))
            .collect::<BTreeSet<_>>()
        {
            ir.insert_ref(EdgeKind::ExplicitRef, r.into(), version_key.clone());
        }
        index_doc_features(
            ir,
            index,
            &body,
            &lines[start..section_end],
            &fenced[start..section_end],
        );
        for target in
            extract_markdown_links(&lines[start..section_end], &fenced[start..section_end])
        {
            ir.pending_links.push(PendingLink {
                from_node: index,
                from_file: file,
                raw_target: target,
            });
        }
        // Advance past own body; child headings will be visited in subsequent iterations.
        i = own_end;
    }
    Ok(())
}
