//! Thin CLI entrypoint for `audit-graph`.
//! Reads source snapshots (and optional KISS thresholds and boundary rules) on stdin and writes candidate leads JSON on stdout.

use audit_graph::{
    ir::{BoundaryRule, Input, Thresholds},
    scan_with_options,
};
use serde::Deserialize;
use std::io::{self, Read, Write};

#[derive(Deserialize)]
struct CliInput {
    #[serde(flatten)]
    input: Input,
    #[serde(default)]
    thresholds: Thresholds,
    #[serde(default)]
    boundary_rules: Vec<BoundaryRule>,
}

fn run(input: impl Read, output: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let cli: CliInput = serde_json::from_reader(input)?;
    let scan = scan_with_options(cli.input, &cli.thresholds, &cli.boundary_rules)?;
    serde_json::to_writer(output, &scan)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    run(io::stdin().lock(), io::stdout().lock())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn kiss_rules(thresholds: Option<Value>) -> Result<Vec<String>, String> {
        let text = "pub fn f(a: u8, b: u8, c: u8, d: u8, e: u8, g: u8) { if a > b { h(); } }";
        let mut input = json!({ "targets": [{ "path": "a.rs", "text": text }], "previous": [] });
        if let Some(thresholds) = thresholds {
            input["thresholds"] = thresholds;
        }
        let mut output = Vec::new();
        run(input.to_string().as_bytes(), &mut output).map_err(|e| e.to_string())?;
        let scan: Value = serde_json::from_slice(&output).unwrap();
        let rules = scan["principles"].as_array().unwrap().iter();
        Ok(rules
            .map(|finding| finding["rule"].as_str().unwrap().to_owned())
            .collect())
    }

    #[test]
    fn thresholds_on_stdin_override_only_the_named_defaults() {
        assert_eq!(kiss_rules(None).unwrap(), ["kiss_parameter_count"]);
        assert_eq!(
            kiss_rules(Some(json!({ "max_nesting": 0 }))).unwrap(),
            ["kiss_nesting", "kiss_parameter_count"]
        );
        assert!(
            kiss_rules(Some(json!({ "max_parameters": 6 })))
                .unwrap()
                .is_empty()
        );
        assert!(kiss_rules(Some(json!({ "max_params": 6 }))).is_err());
    }

    fn violations(boundary_rules: Option<Value>) -> Result<Vec<String>, String> {
        let mut input = json!({
            "targets": [
                { "path": "domain/a.ts", "text": "import { b } from '../infra/b';\nexport function a() { b(); }\n" },
                { "path": "infra/b.ts", "text": "export function b() {}\n" },
            ],
            "previous": [],
        });
        if let Some(rules) = boundary_rules {
            input["boundary_rules"] = rules;
        }
        let mut output = Vec::new();
        run(input.to_string().as_bytes(), &mut output).map_err(|e| e.to_string())?;
        let scan: Value = serde_json::from_slice(&output).unwrap();
        let found = scan["structure"]["boundary_violations"].as_array().unwrap();
        Ok(found
            .iter()
            .map(|violation| violation["detail"].as_str().unwrap().to_owned())
            .collect())
    }

    #[test]
    fn boundary_rules_on_stdin_are_optional_and_reject_unknown_keys() {
        let rule = json!({ "from_prefix": "domain", "forbidden_target_prefix": "infra" });
        let with = |key: &str| {
            let mut rule = rule.clone();
            rule[key] = "層の向き".into();
            Some(json!([rule]))
        };
        let detail = "domain/a.ts depends on infra/b.ts";
        assert!(violations(None).unwrap().is_empty());
        assert_eq!(violations(Some(json!([rule]))).unwrap(), [detail]);
        assert_eq!(
            violations(with("reason")).unwrap(),
            [format!("{detail} (層の向き)")]
        );
        assert!(violations(with("because")).is_err());
    }
}
