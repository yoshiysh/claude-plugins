//! 秘密値の走査（`scripts/lib/secrets.mjs` の Rust 移植）。
//! 型は閉じた 4 つだけ（`private_key`・`aws_access_key_id`・`github_token`・`slack_token`）。
//! 見つけた値は返さず、型と行番号だけを返す。

use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretHit {
    pub kind: &'static str,
    pub line: usize,
}

const PRIVATE_KEY_HEADERS: [&str; 7] = [
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN RSA PRIVATE KEY-----",
    "-----BEGIN EC PRIVATE KEY-----",
    "-----BEGIN DSA PRIVATE KEY-----",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN PGP PRIVATE KEY-----",
    "-----BEGIN ENCRYPTED PRIVATE KEY-----",
];

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_word_byte(bytes[idx - 1])
}

fn has_word_boundary_after(bytes: &[u8], end: usize) -> bool {
    end >= bytes.len() || !is_word_byte(bytes[end])
}

fn match_private_key(line: &str) -> bool {
    PRIVATE_KEY_HEADERS.iter().any(|h| line.contains(h))
}

fn match_aws_access_key_id(line: &str) -> bool {
    let b = line.as_bytes();
    if b.len() < 20 {
        return false;
    }
    for i in 0..=b.len() - 20 {
        if (&b[i..i + 4] == b"AKIA" || &b[i..i + 4] == b"ASIA")
            && has_word_boundary_before(b, i)
            && b[i + 4..i + 20]
                .iter()
                .all(|c| c.is_ascii_digit() || c.is_ascii_uppercase())
            && has_word_boundary_after(b, i + 20)
        {
            return true;
        }
    }
    false
}

fn match_github_token(line: &str) -> bool {
    let b = line.as_bytes();
    if b.len() < 40 {
        return false;
    }
    for i in 0..=b.len() - 40 {
        if b[i] == b'g'
            && b[i + 1] == b'h'
            && matches!(b[i + 2], b'p' | b'o' | b'u' | b's' | b'r')
            && b[i + 3] == b'_'
            && has_word_boundary_before(b, i)
        {
            let mut end = i + 4;
            while end < b.len() && b[end].is_ascii_alphanumeric() {
                end += 1;
            }
            if end - (i + 4) >= 36 && has_word_boundary_after(b, end) {
                return true;
            }
        }
    }
    false
}

fn match_slack_token(line: &str) -> bool {
    let b = line.as_bytes();
    if b.len() < 15 {
        return false;
    }
    for i in 0..=b.len() - 15 {
        if b[i] == b'x'
            && b[i + 1] == b'o'
            && b[i + 2] == b'x'
            && matches!(b[i + 3], b'a' | b'b' | b'p' | b'r' | b's')
            && b[i + 4] == b'-'
            && has_word_boundary_before(b, i)
        {
            let mut end = i + 5;
            while end < b.len() && (b[end].is_ascii_alphanumeric() || b[end] == b'-') {
                end += 1;
            }
            if end - (i + 5) >= 10 && has_word_boundary_after(b, end) {
                return true;
            }
        }
    }
    false
}

/// JSON エスケープ（`\n`・`\t`・`\uXXXX` など）を同じ長さの空白に置換する。
fn blank_json_escapes(line: &str) -> String {
    let b = line.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            let next = b[i + 1];
            if matches!(next, b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') {
                out.extend_from_slice(b"  ");
                i += 2;
                continue;
            }
            if next == b'u'
                && i + 6 <= b.len()
                && b[i + 2..i + 6].iter().all(|c| c.is_ascii_hexdigit())
            {
                out.extend_from_slice(b"      ");
                i += 6;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

type Matcher = (&'static str, fn(&str) -> bool);

const MATCHERS: [Matcher; 4] = [
    ("private_key", match_private_key),
    ("aws_access_key_id", match_aws_access_key_id),
    ("github_token", match_github_token),
    ("slack_token", match_slack_token),
];

pub fn scan_secrets(bytes: &[u8]) -> Vec<SecretHit> {
    let text = String::from_utf8_lossy(bytes);
    let mut hits = Vec::new();
    for (idx, line) in text.split('\n').enumerate() {
        let unescaped = blank_json_escapes(line);
        for (kind, matcher) in MATCHERS {
            if matcher(line) || matcher(&unescaped) {
                hits.push(SecretHit {
                    kind,
                    line: idx + 1,
                });
            }
        }
    }
    hits
}

pub fn describe_hits(hits: &[SecretHit]) -> String {
    hits.iter()
        .map(|h| format!("{}（{} 行目）", h.kind, h.line))
        .collect::<Vec<_>>()
        .join("・")
}

pub fn redact_secret_text(text: &str) -> String {
    let hits = scan_secrets(text.as_bytes());
    if hits.is_empty() {
        return text.to_string();
    }
    let kinds: BTreeSet<&str> = hits.iter().map(|h| h.kind).collect();
    let joined = kinds.into_iter().collect::<Vec<_>>().join("・");
    format!("（伏せた: 秘密値の型 {joined} に当たった）")
}
