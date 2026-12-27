//! Thin CLI entrypoint for `audit-graph`.
//! Reads source snapshots (and optional KISS thresholds) on stdin and writes candidate leads JSON on stdout.

use audit_graph::{
    ir::{Input, Thresholds},
    scan_with_thresholds,
};
use serde::Deserialize;
use std::io;

#[derive(Deserialize)]
struct CliInput {
    #[serde(flatten)]
    input: Input,
    #[serde(default)]
    thresholds: Thresholds,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli: CliInput = serde_json::from_reader(io::stdin().lock())?;
    serde_json::to_writer(
        io::stdout().lock(),
        &scan_with_thresholds(cli.input, &cli.thresholds)?,
    )?;
    Ok(())
}
