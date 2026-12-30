//! #340: 検証器の発見（`probe-tools`）。いまの環境にあるコンテナの実行環境と image だけを探し、image は作らない。
//! 見つからない・使えないときは閉集合の理由コードで返し、`run-checks` がその adapter の検査を未実行にする。

use crate::checks_lean::{TOOLCHAIN_FILE, pinned_version};
use crate::container::{PreparedImage, find_image, lean_versions};
use crate::error::InputError;
use crate::methods::{
    ADAPTER_ALLOY, ADAPTER_CLINGO, ADAPTER_ISABELLE, ADAPTER_LEAN, ADAPTER_LEMMASCRIPT,
    ADAPTER_TLC, ADAPTER_VERUS, ADAPTER_Z3,
};
use crate::schema;
use crate::types;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

pub const ALL: [&str; 8] = [
    ADAPTER_Z3,
    ADAPTER_TLC,
    ADAPTER_ALLOY,
    ADAPTER_CLINGO,
    ADAPTER_LEAN,
    ADAPTER_ISABELLE,
    ADAPTER_VERUS,
    ADAPTER_LEMMASCRIPT,
];

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbeToolsInput {
    adapters: Option<Vec<String>>,
    lean_dir: Option<String>,
}

#[derive(Debug, Serialize)]
struct ProbeToolsOutput {
    tools: Vec<AdapterStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnavailableReason {
    pub code: &'static str,
    pub detail: String,
}

/// `$defs/AdapterStatus`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdapterStatus {
    pub adapter: &'static str,
    pub available: bool,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub unavailable_reason: Option<UnavailableReason>,
}

impl AdapterStatus {
    fn unavailable(adapter: &'static str, code: &'static str, detail: String) -> Self {
        Self {
            adapter,
            available: false,
            executable: None,
            version: None,
            unavailable_reason: Some(UnavailableReason { code, detail }),
        }
    }
}

/// `lean-toolchain` が固定する版。ファイルが無ければ `None`。
fn read_pin(file: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(file) {
        Ok(text) => match pinned_version(&text) {
            Some(version) => Ok(Some(version.to_string())),
            None => Err(format!("{} が固定した版でない", file.display())),
        },
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{} を読めない: {e}", file.display())),
    }
}

/// `lean_dir` に `lean-toolchain` があれば、その版に限る。無ければ、image がある版のうち最新。
pub fn probe_lean(lean_dir: Option<&Path>) -> AdapterStatus {
    let pinned = lean_dir.map_or(Ok(None), |dir| read_pin(&dir.join(TOOLCHAIN_FILE)));
    let versions = match pinned {
        Ok(Some(version)) => vec![version],
        Ok(None) => lean_versions(),
        Err(detail) => {
            return AdapterStatus::unavailable(ADAPTER_LEAN, "version_unreadable", detail);
        }
    };
    let mut found: Vec<_> = versions
        .iter()
        .map(|v| find_image(ADAPTER_LEAN, Some(v)))
        .collect();
    let first = found.iter().position(Result::is_ok).unwrap_or(0);
    image_status(ADAPTER_LEAN, &found.swap_remove(first))
}

/// adapter の状態。`executable` は実行環境の実行体、`version` は image の label。
pub fn image_status(
    adapter: &'static str,
    found: &Result<PreparedImage, UnavailableReason>,
) -> AdapterStatus {
    match found {
        Ok(image) => AdapterStatus {
            adapter,
            available: true,
            executable: Some(image.executable().display().to_string()),
            version: Some(image.version.clone()),
            unavailable_reason: None,
        },
        Err(r) => AdapterStatus::unavailable(adapter, r.code, r.detail.clone()),
    }
}

/// 指定の adapter（無指定は全て）を探す。順序は `ALL` に固定する。
fn probe(adapters: Option<&[String]>, lean_dir: Option<&Path>) -> Vec<AdapterStatus> {
    ALL.iter()
        .filter(|id| adapters.is_none_or(|a| a.iter().any(|x| x == *id)))
        .map(|id| match *id {
            ADAPTER_LEAN => probe_lean(lean_dir),
            id => image_status(id, &find_image(id, None)),
        })
        .collect()
}

pub fn run_probe_tools(input: Value) -> Result<Value, InputError> {
    if !input.is_object() {
        return Err(InputError::new("入力が JSON オブジェクトでない"));
    }
    let input: ProbeToolsInput = types::parse(input)?;
    if let Some(list) = &input.adapters {
        for a in list {
            schema::check_enum("AdapterId", a)?;
        }
    }
    let lean_dir = input.lean_dir.as_deref().map(Path::new);
    let tools = probe(input.adapters.as_deref(), lean_dir);
    types::output(&ProbeToolsOutput { tools })
}
