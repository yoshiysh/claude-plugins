//! LemmaScript を流すテストの補助。
use serde_json::{Value, json};

/// 偽の elaborate が作る olean の中身。
pub const OLEAN: &str = "olean of the proof";

/// 1 回目（elaborate）と 2 回目（check）の本文。`$file` は `.ts`、`$olean` は証明の olean。
pub fn steps(elaborate: &str, check: &str) -> String {
    format!(
        "file=\"$2\"; olean=\"${{2%.ts}}.proof.olean\"\n\
         case \"$1\" in\n--elaborate)\n{elaborate}\n;;\n--check)\n{check}\n;;\nesac"
    )
}

pub fn reply(out: &Value, exit: i32) -> String {
    format!("cat <<'OUT'\n{out}\nOUT\nexit {exit}")
}

pub fn elaborated() -> String {
    let ok = reply(&json!({ "result": "ok", "detail": null }), 0);
    format!("printf '{OLEAN}' >\"$olean\"\n{ok}")
}

pub fn checked(name: &str, axioms: &[&str]) -> Value {
    json!({ "result": "checked", "detail": null,
            "theorem": { "name": name, "statement": "0 ≤ total → …", "axioms": axioms } })
}
