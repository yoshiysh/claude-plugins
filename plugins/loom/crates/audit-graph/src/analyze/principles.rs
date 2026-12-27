//! Deterministic coding-principle checks (DRY, SSoT, KISS, YAGNI) operating on `GraphIr`.
//!
//! Distinguishes:
//! - `Certainty::Fact`: objective threshold violations measured directly from AST/metrics (KISS).
//! - `Certainty::Lead`: candidate violations that require human/LLM semantic judgment (DRY, SSoT, YAGNI).

use super::{check_candidates, too_common};
use crate::ir::{EdgeKind, GraphIr, Layer, NodeKind, Thresholds};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// Copies of a string that are always reported: with a lower floor, copy-paste across all of the
/// few definitions of a small target would be dropped as common vocabulary.
const REPORTED_STRING_COPIES: usize = 6;

/// Whether a principle finding is an objective measured fact or a candidate lead.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Certainty {
    Fact,
    Lead,
}

/// Structured principle finding emitted in `Scan::principles`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct PrincipleFinding {
    pub principle: &'static str,
    pub rule: &'static str,
    pub certainty: Certainty,
    pub sites: Vec<usize>,
    pub detail: String,
}

/// Output of `analyze_principles`.
pub struct PrincipleReport {
    pub findings: Vec<PrincipleFinding>,
    pub ignored_common_strings: usize,
}

/// Distinct nodes of `raw_sites` outside the test layer, in index order.
fn non_test_sites(ir: &GraphIr, raw_sites: &[usize]) -> Vec<usize> {
    let sites: BTreeSet<usize> = raw_sites
        .iter()
        .copied()
        .filter(|&i| ir.nodes[i].layer != Layer::Test)
        .collect();
    sites.into_iter().collect()
}

/// Code definitions that something other than themselves refers to.
fn referenced_definitions(ir: &GraphIr) -> BTreeSet<usize> {
    let mut referenced = ir.name_uses.used.clone();
    for edge in &ir.edges {
        match edge.kind {
            // Calls point from callee to caller, bridges from doc to code.
            EdgeKind::Call => referenced.insert(edge.from),
            EdgeKind::CrossLayerBridge => referenced.insert(edge.to),
            _ => false,
        };
    }
    for (name, files) in &ir.name_uses.qualified {
        for &definition in ir.symbol_defs.get(name).into_iter().flatten() {
            if files.iter().any(|&file| file != ir.nodes[definition].file) {
                referenced.insert(definition);
            }
        }
    }
    referenced
}

/// Whether code can refer to `name`, unlike `_`, computed names and destructuring patterns.
fn is_nameable(name: &str) -> bool {
    name != "_"
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '$' | '#'))
}

fn push_finding(
    findings: &mut Vec<PrincipleFinding>,
    finding: PrincipleFinding,
) -> Result<(), String> {
    findings.push(finding);
    check_candidates(findings.len())
}

/// Run DRY, SSoT, KISS, and YAGNI checks across `ir`.
pub fn analyze_principles(
    ir: &GraphIr,
    thresholds: &Thresholds,
) -> Result<PrincipleReport, String> {
    let mut findings = Vec::new();
    let code_units = ir
        .nodes
        .iter()
        .filter(|n| matches!(n.kind, NodeKind::Symbol | NodeKind::ConstDef))
        .count();

    // 1. DRY: non-trivial magic numbers (`0`, `1`, `2` already excluded at extraction time).
    // Grouping by value emits one finding with all sites, so 5+ copies never get dropped or explode O(n^2).
    for (value, raw_sites) in &ir.features.code_magic_integers {
        let mut sites = non_test_sites(ir, raw_sites);
        sites.retain(|&i| ir.nodes[i].kind == NodeKind::Symbol);
        if sites.len() >= 2 {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "DRY",
                    rule: "dry_magic_number",
                    certainty: Certainty::Lead,
                    sites,
                    detail: format!("magic integer {value} repeated across functions"),
                },
            )?;
        }
    }

    // 2. DRY: non-trivial string literals (6+ chars).
    let mut ignored_common_strings = 0;
    for (value, raw_sites) in &ir.features.code_strings {
        let sites = non_test_sites(ir, raw_sites);
        if sites.len() < 2 {
            continue;
        }
        if too_common(sites.len(), code_units, REPORTED_STRING_COPIES) {
            ignored_common_strings += 1;
            continue;
        }
        push_finding(
            &mut findings,
            PrincipleFinding {
                principle: "DRY",
                rule: "dry_string_literal",
                certainty: Certainty::Lead,
                sites,
                detail: format!("string literal {:?} repeated across definitions", value),
            },
        )?;
    }

    // 3. DRY: normalized AST structure hash duplicates (copy-pasted function bodies).
    for raw_sites in ir.features.code_structure_hashes.values() {
        let sites = non_test_sites(ir, raw_sites);
        if sites.len() >= 2 {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "DRY",
                    rule: "dry_duplicate_structure",
                    certainty: Certainty::Lead,
                    sites,
                    detail: "functions share identical normalized AST structure".into(),
                },
            )?;
        }
    }

    // 4. SSoT: scattered values across multiple files (code-code or doc-code) and duplicate const names.
    let mut doc_numbers: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for (&doc_idx, units) in &ir.features.doc_quantities {
        for vals in units.values() {
            for v in vals {
                if !matches!(v.as_str(), "0" | "1" | "2") {
                    doc_numbers.entry(v.clone()).or_default().insert(doc_idx);
                }
            }
        }
    }
    for (value, raw_sites) in &ir.features.code_magic_integers {
        let mut combined: BTreeSet<usize> = non_test_sites(ir, raw_sites).into_iter().collect();
        if combined.is_empty() {
            continue;
        }
        if let Some(docs) = doc_numbers.get(value) {
            combined.extend(docs.iter().copied());
        }
        let files: BTreeSet<usize> = combined.iter().map(|&i| ir.nodes[i].file).collect();
        if files.len() >= 2 {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "SSoT",
                    rule: "ssot_scattered_value",
                    certainty: Certainty::Lead,
                    sites: combined.into_iter().collect(),
                    detail: format!(
                        "value {value} hardcoded across {} files without single source",
                        files.len()
                    ),
                },
            )?;
        }
    }
    let mut consts_by_name: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (idx, node) in ir.nodes.iter().enumerate() {
        if node.kind == NodeKind::ConstDef && node.layer != Layer::Test {
            consts_by_name
                .entry(node.name.as_str())
                .or_default()
                .push(idx);
        }
    }
    for (name, sites) in consts_by_name {
        let files: BTreeSet<usize> = sites.iter().map(|&i| ir.nodes[i].file).collect();
        if files.len() >= 2 {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "SSoT",
                    rule: "ssot_duplicate_const",
                    certainty: Certainty::Lead,
                    sites,
                    detail: format!("constant `{name}` defined in {} files", files.len()),
                },
            )?;
        }
    }

    // 5. KISS: objective AST/metric threshold violations (`Certainty::Fact`).
    for (&idx, m) in &ir.features.function_metrics {
        if ir.nodes[idx].layer == Layer::Test {
            continue;
        }
        if m.cyclomatic > thresholds.max_cyclomatic {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "KISS",
                    rule: "kiss_complexity",
                    certainty: Certainty::Fact,
                    sites: vec![idx],
                    detail: format!(
                        "cyclomatic complexity {} exceeds threshold {}",
                        m.cyclomatic, thresholds.max_cyclomatic
                    ),
                },
            )?;
        }
        if m.max_nesting > thresholds.max_nesting {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "KISS",
                    rule: "kiss_nesting",
                    certainty: Certainty::Fact,
                    sites: vec![idx],
                    detail: format!(
                        "max nesting depth {} exceeds threshold {}",
                        m.max_nesting, thresholds.max_nesting
                    ),
                },
            )?;
        }
        if m.lines > thresholds.max_function_lines {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "KISS",
                    rule: "kiss_function_length",
                    certainty: Certainty::Fact,
                    sites: vec![idx],
                    detail: format!(
                        "function length {} lines exceeds threshold {}",
                        m.lines, thresholds.max_function_lines
                    ),
                },
            )?;
        }
        if m.params > thresholds.max_parameters {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "KISS",
                    rule: "kiss_parameter_count",
                    certainty: Certainty::Fact,
                    sites: vec![idx],
                    detail: format!(
                        "parameter count {} exceeds threshold {}",
                        m.params, thresholds.max_parameters
                    ),
                },
            )?;
        }
    }

    // 6. YAGNI / Dead Code: unreferenced private functions/constants (excluding public APIs,
    // `main`, and tests).
    let referenced = referenced_definitions(ir);
    for (idx, node) in ir.nodes.iter().enumerate() {
        if !matches!(node.kind, NodeKind::Symbol | NodeKind::ConstDef) {
            continue;
        }
        if node.is_public || node.layer == Layer::Test || node.name == "main" {
            continue;
        }
        if !referenced.contains(&idx) && is_nameable(&node.name) {
            push_finding(
                &mut findings,
                PrincipleFinding {
                    principle: "YAGNI",
                    rule: "yagni_unreferenced",
                    certainty: Certainty::Lead,
                    sites: vec![idx],
                    detail: format!("private symbol `{}` has no incoming references", node.name),
                },
            )?;
        }
    }

    findings.sort();
    Ok(PrincipleReport {
        findings,
        ignored_common_strings,
    })
}
