"""指定した checkout の旧 Workflow を固定応答で駆動する。"""

import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(sys.argv[1]).resolve() / "plugins/loom/skills/prd-spec/tests"))
from test_prd_stages import args, run  # noqa: E402


def replay(spec):
    trace = run({**spec, "args": args()})
    if trace["error"] or not all(all(group.values()) for group in trace["atReads"].values()):
        raise RuntimeError(trace["error"] or trace["atReads"])
    result = trace["result"]
    return {
        "status": result["status"],
        "resume_from": (result["next_args"] or {}).get("from"),
        "reason": result.get("reason"),
        "questions": result.get("question_ids", []),
        "passes": result["passes"],
        "calls": len(trace["labels"]),
        "settle_checks": [label for label in trace["labels"] if label.startswith("verifier:3v-settle")],
        "reversal_to_decision": any(
            p["label"] == "resolver:6" and "route が decision の指摘 r3-gr-requirements__x-001" in p["prompt"]
            for p in trace["prompts"]
        ),
    }


cases = json.loads((HERE / "inputs.json").read_text())
print(json.dumps({name: replay(spec) for name, spec in cases.items()}, ensure_ascii=False, indent=2))
