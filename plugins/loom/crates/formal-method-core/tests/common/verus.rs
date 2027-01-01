//! Verus を流すテストの補助。
use serde_json::{Value, json};

/// 実物の Verus の標準出力のうち、判定に関わる欄。`functions` は SMT に検証条件を渡した関数と、その成否。
pub fn report(functions: &[(&str, bool)]) -> Value {
    let failed = functions.iter().filter(|(_, ok)| !ok).count();
    let breakdown: Vec<Value> = functions
        .iter()
        .map(|(path, success)| {
            json!({ "function": format!("target::{path}"), "def-path": path, "mode:": "exec",
                    "time": 0, "time-micros": 229, "rlimit": 179, "success": success })
        })
        .collect();
    json!({
        "func-details": {},
        "verification-results": {
            "encountered-error": failed > 0, "encountered-vir-error": false,
            "success": failed == 0, "verified": functions.len() - failed, "errors": failed,
            "is-verifying-entire-crate": true
        },
        "times-ms": { "total": 1112, "smt": { "total": 1, "smt-run-module-times": [
            { "module": "", "time": 1, "function-breakdown": breakdown }
        ] } }
    })
}

pub fn reply(out: &Value, stderr: &str, exit: i32) -> String {
    format!("cat <<'OUT'\n{out}\nOUT\ncat >&2 <<'ERR'\n{stderr}\nERR\nexit {exit}")
}
