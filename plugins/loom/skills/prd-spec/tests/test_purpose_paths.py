"""目的（plan.purpose）で分かれる経路のうち、止まる経路・取り直し・段の種類の区切りを確かめる。

test_draft_precision_stages の harness（surveyor の応答を足したもの）に、次の差し替えを重ねる:
- bad_purpose_at: その label の intake の plan_check の purpose を形の外にする
- survey1: 段 1 の surveyor が返す survey の stdout に重ねる欄
- survey2: 段 2 の flow-framer が返す survey の stdout（既定は 0 件・subject 全体）
- drift_text: 段 9 の surveyor が返す drift_check（既定は 0 件の stdout）
"""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_draft_precision_stages import _source, SUBJECT  # noqa: E402
from test_prd_stages import args, bad_literal, VERIFY_ALL_MARK, SKILL  # noqa: E402

PATCHES = (
    ("const planPurpose = () => spec.purpose || { mode: 'to-be', subject: [] }",
     "let respLabel = null\n"
     "const planPurpose = () => ((spec.bad_purpose_at || []).includes(respLabel) ? { mode: 'maybe', subject: [] } : spec.purpose || { mode: 'to-be', subject: [] })"),
    ("  const base = label\n", "  const base = label\n  respLabel = label\n"),
    ("out.survey_check = JSON.stringify({ findings: 0, subject: planPurpose().subject, path: 'checks/survey.json' })",
     "out.survey_check = JSON.stringify(spec.survey2 || { findings: 0, subject: planPurpose().subject, path: 'checks/survey.json' })"),
    ("    return { survey_check: JSON.stringify({ findings: 0, subject, path: 'checks/survey.json' }) }\n",
     "    return { survey_check: JSON.stringify({ findings: 0, subject, path: 'checks/survey.json', ...(spec.survey1 || {}) }) }\n"),
    ("if (stage === '9-drift') return { drift_check: JSON.stringify({ drift: 0, path: 'drift.json' }) }",
     "if (stage === '9-drift') return { drift_check: spec.drift_text ?? JSON.stringify({ drift: 0, path: 'drift.json' }) }"),
)

AS_IS = {"mode": "as-is", "subject": SUBJECT, "decision": "D-001"}
TO_BE = {"mode": "to-be", "subject": SUBJECT, "decision": "D-001"}


def _patched():
    src = _source()
    for old, new in PATCHES:
        assert src.count(old) == 1, f"harness の置き換え元が 1 回だけ現れない: {old}"
        src = src.replace(old, new)
    return src


@unittest.skipIf(shutil.which("node") is None, "node が無い環境ではスキップする")
class PurposePaths(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls._script = Path(cls._tmp.name) / "purpose_harness.mjs"
        cls._script.write_text(_patched(), encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def run_spec(self, spec):
        spec = {"verify_all_mark": VERIFY_ALL_MARK, "doc_check_url": (SKILL / "scripts" / "doc_check.mjs").as_uri(), **spec}
        out = subprocess.run(["node", str(self._script), json.dumps(spec, ensure_ascii=False)], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        got = json.loads(out.stdout)
        self.assertEqual(got["stubErrors"], [], "stub の契約違反（blocked に化けた結果で判定しない）")
        return got

    def test_段1のpurposeの形の崩れは指摘の件数として差し戻し件数が減れば続ける(self):
        # 2 件 → 目的の崩れだけ（1 件） → 0 件。崩れを stdout の欠如（Infinity）と同じにすると 2 回目の差し戻しの前に止まる。
        r = self.run_spec({"args": args(), "purpose": TO_BE, "plan_findings": {"intake": 2}, "bad_purpose_at": ["intake:rework"]})
        self.assertEqual(r["result"]["status"], "done", r["result"].get("reason"))
        self.assertIn("intake:rework-2", r["labels"])
        rework2 = next(p["prompt"] for p in r["prompts"] if p["label"] == "intake:rework-2")
        self.assertIn("purpose", rework2, "差し戻しは目的の崩れを伝える")

    def test_段2のflow_framerのsurveyの写し損ねはflow_checkで取り直す(self):
        r = self.run_spec({"args": args(), "purpose": AS_IS, "corrupt": {"flow-framer": {"survey_check": bad_literal('{"findings": 0')}}})
        self.assertEqual(r["result"]["status"], "done", r["result"].get("reason"))
        again = next(p["prompt"] for p in r["prompts"] if p["label"] == "flow-check:flow-framer-recopy")
        self.assertIn("survey --workspace", again)
        self.assertIn("stdout を加工せずに survey_check に入れる。", again)
        self.assertEqual(r["labels"].count("flow-framer"), 1, "判断する役は起動し直さない")

    def test_段2のsurveyが段1の申告と合わなければ止まる(self):
        cases = (
            ("指摘が残る", {"findings": 2, "subject": SUBJECT, "path": "checks/survey.json"}, "1"),
            ("subject が違う", {"findings": 0, "subject": SUBJECT[:1], "path": "checks/survey.json"}, "2"),
        )
        for name, survey, rerun in cases:
            with self.subTest(name):
                r = self.run_spec({"args": args(), "purpose": AS_IS, "survey2": survey})
                res = r["result"]
                self.assertEqual(res["status"], "blocked", res.get("reason"))
                self.assertIn("survey", res["reason"])
                self.assertEqual((res.get("next_args") or {}).get("from"), rerun)
                self.assertFalse(any(l.startswith("resolver:") for l in r["labels"]), "段 3 に進まない")

    def test_段1で読むファイルが無いsubjectの要素はsurveyorに差し戻さずに止まる(self):
        # SURVEY_NO_FILES は intake の subject の誤りで、surveyor の書き込みでは消えない。差し戻しても同じ件数で止まるだけなので起動しない。
        r = self.run_spec({"args": args(), "purpose": AS_IS, "survey1": {"findings": 1, "files": 0, "excluded": {"ignored_entries": 2, "hidden": 1}}})
        res = r["result"]
        self.assertEqual(res["status"], "blocked", res.get("reason"))
        self.assertIn("読むファイルがありません", res["reason"])
        self.assertEqual(res["next_args"]["from"], "1")
        self.assertEqual([l for l in r["labels"] if l.startswith("surveyor:")], ["surveyor:1:1"])

    def test_段9でdrift_checkが返らなければ段9から続けるblockedになる(self):
        r = self.run_spec({"args": args(), "purpose": TO_BE, "drift_text": "Error: drift.json が読めません"})
        res = r["result"]
        self.assertEqual(res["status"], "blocked", res.get("reason"))
        self.assertIn("surveyor:9-drift:1", res["reason"])
        self.assertNotIn("surveyor:9-drift:2", r["labels"], "返さなかった要素の後は起動しない")
        self.assertEqual(res["next_args"]["from"], "9")

    def test_boundary_kindでは段9のdriftのsurveyorはmakeのrunで走る(self):
        world = str(Path(self._tmp.name) / "world-kind.json")
        a, runs = args(boundary="kind"), []
        for _ in range(20):
            # 監査に指摘を 1 件出し、段 8（check）の後に段 9 へ進む run にする（BoundaryKind と同じ指摘）。
            r = self.run_spec({"args": a, "purpose": TO_BE, "world": world, "findings": {"implementer:r1": [{"id": "r1-im-requirements__x-001"}]}})
            runs.append(r)
            if r["result"]["status"] != "continue":
                break
            a = r["result"]["next_args"]
        self.assertEqual(runs[-1]["result"]["status"], "done", runs[-1]["result"].get("reason"))
        self.assertEqual((runs[-2]["result"]["next_kind"], runs[-2]["result"]["next_args"]["from"]), ("make", "9"))
        self.assertEqual([l for l in runs[-1]["labels"] if l.startswith("surveyor:")], ["surveyor:9-drift:1", "surveyor:9-drift:2"])
        self.assertFalse(any(l.startswith("surveyor:9-drift") for r in runs[:-1] for l in r["labels"]), "check の run では起動しない")


if __name__ == "__main__":
    unittest.main()
