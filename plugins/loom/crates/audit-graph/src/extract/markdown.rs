//! Markdown document extractor for `GraphIr`.

use crate::{
    extract::code,
    ir::{
        Compounds, EdgeKind, GraphIr, Layer, Node, NodeKind, PendingCodePath, PendingLink,
        RefTarget, Scope, Source,
    },
};
use std::collections::{BTreeMap, BTreeSet};

const MAX_PENDING_REFS: usize = 10_000;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum UnitKind {
    /// A fixed duration, as its length in milliseconds.
    Millis(u128),
    /// A duration whose length depends on the date.
    Calendar,
    Other,
}
use UnitKind::{Calendar, Millis, Other};

/// Longer units precede their own prefixes.
const UNITS: &[(&str, UnitKind)] = &[
    ("ヶ月", Calendar),
    ("か月", Calendar),
    ("週間", Millis(604_800_000)),
    ("時間", Millis(3_600_000)),
    ("文字", Other),
    ("バイト", Other),
    ("days", Millis(86_400_000)),
    ("day", Millis(86_400_000)),
    ("sec", Millis(1_000)),
    ("min", Millis(60_000)),
    ("ms", Millis(1)),
    ("hr", Millis(3_600_000)),
    ("KB", Other),
    ("MB", Other),
    ("GB", Other),
    ("日", Millis(86_400_000)),
    ("分", Millis(60_000)),
    ("秒", Millis(1_000)),
    ("年", Calendar),
    ("週", Millis(604_800_000)),
    ("回", Other),
    ("件", Other),
    ("円", Other),
    ("個", Other),
    ("人", Other),
    ("字", Other),
    ("行", Other),
    ("s", Millis(1_000)),
    ("h", Millis(3_600_000)),
    ("B", Other),
    ("%", Other),
];

pub(crate) fn unit_kind(unit: &str) -> UnitKind {
    UNITS
        .iter()
        .find(|(name, _)| *name == unit)
        .map_or(Other, |&(_, kind)| kind)
}

/// Exact length of an integer duration, without rounding decimals or calendar units.
pub(crate) fn millis(unit: &str, number: &str) -> Option<u128> {
    let Millis(factor) = unit_kind(unit) else {
        return None;
    };
    number.parse::<u128>().ok()?.checked_mul(factor)
}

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
    let (unit, after) = UNITS.iter().find_map(|&(unit, _)| {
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

/// Whether `clause` opens with an old version, past list markers, emphasis and item IDs.
/// Other punctuation is kept: the current value may follow `（旧版は…）`, `~~旧版は…~~` or `|`.
fn is_historical(clause: &str) -> bool {
    fn bare(s: &str) -> &str {
        s.trim_start_matches(|c: char| c.is_whitespace() || "-*+・>#_:：,/".contains(c))
    }
    fn skip_ids(mut s: &str) -> &str {
        while let Some(id) = item_id_on_line(s) {
            s = bare(&s[id.len()..]);
        }
        s
    }
    let mut clause = bare(clause);
    let number = clause.trim_start_matches(|c: char| c.is_ascii_digit());
    if number.len() < clause.len() && (number.starts_with(". ") || number.starts_with(") ")) {
        clause = bare(&number[1..]);
    }
    loop {
        clause = skip_ids(clause);
        let bracketed = [('(', ')'), ('（', '）'), ('[', ']'), ('［', '］')]
            .into_iter()
            .find_map(|(open, close)| {
                let inner = clause.strip_prefix(open)?;
                item_id_on_line(inner)?;
                skip_ids(inner).strip_prefix(close)
            });
        match bracketed {
            Some(after) => clause = bare(after),
            None => return clause.starts_with("旧版は"),
        }
    }
}

/// Value of the single kanji numeral starting `rest`, when it counts weeks or hours.
/// `一日` is usually a calendar date. `一` also ends ordinary words (`単一時間`), so after a kanji
/// it is read only when that kanji commonly precedes a duration.
fn kanji_number(before: &str, rest: &str) -> Option<usize> {
    let c = rest.chars().next()?;
    let value = "一二三四五六七八九".chars().position(|n| n == c)? + 1;
    let after = &rest[c.len_utf8()..];
    if !after.starts_with("週間") && !after.starts_with("時間") {
        return None;
    }
    let separate = before.chars().next_back().is_none_or(|prev| {
        if value == 1 {
            !matches!(prev, '\u{4e00}'..='\u{9fff}' | '々' | '〇')
                || "約毎各計大長短低小高後前去近限間日週月続着則".contains(prev)
        } else {
            !"〇零一二三四五六七八九十百千万億兆数何第".contains(prev)
        }
    });
    (separate && !before.ends_with("万が")).then_some(value)
}

/// Whether `gap` joins two durations into one, as in `1時間30分` or `**1日**と2時間`.
fn joins_durations(gap: &str) -> bool {
    let gap: String = gap
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '*' | '_'))
        .collect();
    matches!(gap.as_str(), "" | "と" | "+" | "＋" | "および" | "及び")
}

/// Kanji numeral up to 99 starting `rest` when a duration follows, as in `三十分`, with the text
/// after it. Callers accept it only right after another duration.
fn kanji_part(rest: &str) -> Option<(usize, &str)> {
    let end = rest
        .find(|c| !"〇零一二三四五六七八九十百千万億兆".contains(c))
        .unwrap_or(rest.len());
    let (run, after) = rest.split_at(end);
    let digit = |s: &str| {
        let mut chars = s.chars();
        let c = chars.next()?;
        let value = "一二三四五六七八九".chars().position(|n| n == c)? + 1;
        chars.next().is_none().then_some(value)
    };
    let value = match run.split_once('十') {
        None => digit(run)?,
        Some((tens, ones)) => {
            let tens = if tens.is_empty() { 1 } else { digit(tens)? };
            let ones = if ones.is_empty() { 0 } else { digit(ones)? };
            tens * 10 + ones
        }
    };
    // `十分な` and `十分に` mean "enough".
    if run == "十" && (after.starts_with("分な") || after.starts_with("分に")) {
        return None;
    }
    Some((value, after))
}

/// Text after a `半` adding half a unit, as in `1時間半`, but not one starting a word (`3日半額`).
fn strip_half(tail: &str) -> Option<&str> {
    tail.strip_prefix('半').filter(|after| {
        !after.starts_with(['額', '数', '径', '角', '期', '年', '月', '日', '分', '減'])
    })
}

#[derive(Default)]
struct Quantities {
    values: BTreeMap<String, BTreeSet<String>>,
    bound: Option<&'static str>,
    compounds: Option<Compounds>,
}

fn extract_quantities(lines: &[&str], fenced: &[bool]) -> Quantities {
    let mut out = Quantities::default();
    // Every quantity as `(unit, number, index in totals when part of a compound duration)`.
    let mut found: Vec<(&'static str, String, Option<usize>)> = Vec::new();
    let mut totals: Vec<Option<u128>> = Vec::new();
    let mut half = false;
    for line in lines
        .iter()
        .zip(fenced)
        .filter(|(_, fenced)| !**fenced)
        .flat_map(|(line, _)| line.split(['。', '！', '？', '、', '；']))
        .filter(|line| !is_historical(line))
    {
        let mut rest = line;
        let mut prev = ' ';
        // Index in `found` of the last duration in this clause, and the text after it.
        let mut last_time: Option<(usize, &str)> = None;
        while let Some(c) = rest.chars().next() {
            let before = &line[..line.len() - rest.len()];
            let kanji = kanji_number(before, rest)
                .map(|value| (value, &rest[c.len_utf8()..]))
                .or_else(|| {
                    let (last, gap) = last_time?;
                    let (value, after) = kanji_part(rest)?;
                    let unit = quantity_unit(&value.to_string(), after)?;
                    (unit_kind(unit) != Other
                        && unit != found[last].0
                        && joins_durations(gap.strip_suffix(rest)?))
                    .then_some((value, after))
                });
            // Skip digits embedded in identifiers or dates (e.g. PR-AUTH-01, 2026-12-27).
            if (!c.is_ascii_digit() && kanji.is_none())
                || prev.is_ascii_alphanumeric()
                || matches!(prev, '-' | '.')
                || (prev == '_'
                    && before
                        .trim_end_matches('_')
                        .ends_with(|c: char| c.is_ascii_alphanumeric()))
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
                Some((value, after)) => (value.to_string(), after),
                None => split_number(rest),
            };
            let before = before.trim_end_matches(' ');
            let ordinal = before.ends_with('第') && !before.ends_with("次第");
            if !ordinal && let Some(unit) = quantity_unit(&number, after.trim_start_matches(' ')) {
                let mut tail = &after.trim_start_matches(' ')[unit.len()..];
                let mut compound = None;
                if unit_kind(unit) != Other {
                    // `7日間` is read as the unit `日`.
                    tail = tail.strip_prefix('間').unwrap_or(tail);
                    if let Some((last, gap)) = last_time
                        && found[last].0 != unit
                        && gap.strip_suffix(rest).is_some_and(joins_durations)
                    {
                        let (first, value, of) = &mut found[last];
                        let of = *of.get_or_insert_with(|| {
                            totals.push(millis(first, value));
                            totals.len() - 1
                        });
                        totals[of] = totals[of]
                            .zip(millis(unit, &number))
                            .and_then(|(total, part)| total.checked_add(part));
                        compound = Some(of);
                    }
                    if let Some(after) = strip_half(tail) {
                        tail = after;
                        let of = *compound.get_or_insert_with(|| {
                            totals.push(millis(unit, &number));
                            totals.len() - 1
                        });
                        totals[of] = totals[of]
                            .zip(millis(unit, "1").filter(|ms| ms % 2 == 0))
                            .and_then(|(total, ms)| total.checked_add(ms / 2));
                        half = true;
                    }
                    last_time = Some((found.len(), tail));
                }
                // Multiple quantities (including repetitions) can govern different predicates.
                out.bound = if found.is_empty() {
                    ["以上", "以下", "未満", "以内", "超過", "超"]
                        .into_iter()
                        .find(|word| tail.trim_start().starts_with(word))
                } else {
                    None
                };
                found.push((unit, number, compound));
            }
            prev = '0';
            rest = after;
        }
    }
    if !totals.is_empty() {
        let compounds = out.compounds.insert(Compounds::default());
        compounds.lengths.extend(totals.into_iter().flatten());
        if half {
            compounds.units.insert("半");
        }
        for (unit, number, compound) in &found {
            if compound.is_some() {
                compounds.units.insert(unit);
            } else {
                let values = compounds.standalone.entry((*unit).to_owned()).or_default();
                values.insert(number.clone());
            }
        }
    }
    for (unit, number, _) in found {
        out.values
            .entry(unit.to_owned())
            .or_default()
            .insert(number);
    }
    out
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
    let quantities = extract_quantities(lines, fenced);
    if let Some(bound) = quantities.bound {
        ir.features.doc_bounds.insert(index, bound);
    }
    if let Some(compounds) = quantities.compounds {
        ir.features.doc_compounds.insert(index, compounds);
    }
    if !quantities.values.is_empty() {
        ir.features.doc_quantities.insert(index, quantities.values);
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
        let values = super::extract_quantities(&["3 か月 7 日"], &[false]).values;
        assert!(values["か月"].contains("3") && values["日"].contains("7"));
    }
}
