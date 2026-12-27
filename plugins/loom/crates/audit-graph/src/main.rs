//! Thin CLI entrypoint for `audit-graph`.
//! Reads source snapshots on stdin and writes candidate leads JSON on stdout.

use audit_graph::{ir::Input, scan};
use std::io;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let sources: Input = serde_json::from_reader(io::stdin().lock())?;
    serde_json::to_writer(io::stdout().lock(), &scan(sources)?)?;
    Ok(())
}
