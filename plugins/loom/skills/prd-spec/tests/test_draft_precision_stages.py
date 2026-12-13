"""#393（初稿の精度: 書く前に固める）の設計が workflows/prd-spec.js の段の経路に求める振る舞いのテスト。

test_prd_stages.py の stub の harness（HARNESS）を、このファイルの中で次のとおり足して使う（既存のテストは変えない）。
置き換えは元の文字列が 1 回だけ現れることを確かめてから行う。

- intake の plan_check と、flow-framer が実行した plan の stdout（plan_seen）に purpose を載せる（spec.purpose。既定は to-be・subject なし）
- surveyor の応答: 段 1 の surveyor は survey_check（0 件）を、段 9 の drift の surveyor は drift_check を返す
- flow-framer のプロンプトに `doc_check.mjs survey` があれば survey_check も返す（設計 §2 の独立の実行）
- survey_check・drift_check を doc_check の stdout として stamp する（STDOUT_KEYS）
- 段 1 の surveyor のプロンプトに段の token が無ければ stub の契約違反にする（段 1 の token の下で decisions.json を書く）
- surveyor が並行に起動したら stub の契約違反にする（設計 §2: decisions.json の put と D- の採番がぶつからないよう順番に起動する）

テストが使う名前:
- 段 1 の surveyor の label: `surveyor:1:<n>`（n は plan.purpose.subject の 1 始まりの番号。label は `:` で分けるのでパスを入れない）
- 段 9 の surveyor の label: `surveyor:9-drift`（設計の名前）
- surveyor の返り値: 段 1 は { survey_check: <doc_check survey の stdout> }、段 9 は { drift_check: <stdout> }
- purpose_unset の返り値: status 'blocked'、stop_reason 'purpose_unset'、next_args null（設計の名前）
"""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_prd_stages import wrapped_source, args, has, VERIFY_ALL_MARK, SKILL  # noqa: E402

PATCHES = (
    # intake の plan_check に purpose を載せる。
    ("content_sha256: H('plan'), covers: planCovers(), units: planUnits() })",
     "content_sha256: H('plan'), covers: planCovers(), units: planUnits(), purpose: planPurpose() })"),
    # flow-framer が実行した doc_check plan の stdout にも同じ purpose を載せる（段 1 と段 2 の plan の照合が合う）。
    ("units: seen.units || planUnits() })", "units: seen.units || planUnits(), purpose: planPurpose() })"),
    ("function respond(prompt, label) {",
     "const planPurpose = () => spec.purpose || { mode: 'to-be', subject: [] }\nfunction respond(prompt, label) {"),
    ("  if (role === 'intake') {",
     "  if (role === 'surveyor') {\n"
     "    if (stage === '1' && !curToken) throw new Error(`${label}: 段 1 の surveyor のプロンプトにトークンがありません`)\n"
     "    if (stage === '9-drift') return { drift_check: JSON.stringify({ drift: 0, path: 'drift.json' }) }\n"
     "    const subject = planPurpose().subject[Number(target) - 1]\n"
     "    return { survey_check: JSON.stringify({ findings: 0, subject, path: 'checks/survey.json' }) }\n"
     "  }\n"
     "  if (role === 'intake') {"),
    ("    if ((spec.no_conflicts_check_at || []).includes(k)) delete out.conflicts_check",
     "    if ((spec.no_conflicts_check_at || []).includes(k)) delete out.conflicts_check\n"
     "    if (prompt.includes('doc_check.mjs survey ')) out.survey_check = JSON.stringify({ findings: 0, subject: planPurpose().subject, path: 'checks/survey.json' })"),
    ("const STDOUT_KEYS = ['flow_check',", "const STDOUT_KEYS = ['survey_check', 'drift_check', 'flow_check',"),
    ("const labels = []\n", "const labels = []\nlet surveyInflight = 0\n"),
    ("  if (nulls.has(opts.label)) return null",
     "  if (opts.label.startsWith('surveyor:')) {\n"
     "    surveyInflight += 1\n"
     "    if (surveyInflight > 1) stubErrors.push(`${opts.label}: surveyor が並行に起動した`)\n"
     "    await new Promise((r) => setTimeout(r, 5))\n"
     "    surveyInflight -= 1\n"
     "  }\n"
     "  if (nulls.has(opts.label)) return null"),
)


def _source():
    src = wrapped_source(())
    for old, new in PATCHES:
        assert src.count(old) == 1, f"harness の置き換え元が 1 回だけ現れない: {old}"
        src = src.replace(old, new)
    return src


class _Stages(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls._script = Path(cls._tmp.name) / "prd_harness.mjs"
        cls._script.write_text(_source(), encoding="utf-8")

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


def _between(labels, first, before):
    """labels のうち、first の後で before の最初の出現より前のもの。"""
    start = labels.index(first) + 1
    end = next((i for i, l in enumerate(labels) if l.startswith(before)), len(labels))
    return labels[start:end]


SUBJECT = ["/tmp/prd-subject/app", "/tmp/prd-subject/lib"]


@unittest.skipIf(shutil.which("node") is None, "node が無い環境ではスキップする")
class PurposeStage(_Stages):
    """設計 §1・§2: 段 1 の目的の固定と、as-is のときの現物の事実の起票。"""

    def test_subjectがあり目的が決まらなければ段1の後にpurpose_unsetで止まり段2を起動しない(self):
        r = self.run_spec({"args": args(), "purpose": {"mode": "unset", "subject": SUBJECT[:1]}})
        res = r["result"]
        self.assertEqual((res["status"], res.get("stop_reason"), res.get("next_args")), ("blocked", "purpose_unset", None), res.get("reason"))
        self.assertFalse(has(r["labels"], "flow-framer"), "目的が決まる前に flow を組まない")
        self.assertFalse(has(r["labels"], "surveyor"), "目的が決まる前に現物を調べない")

    def test_as_isでは段1でsurveyorをsubjectの要素ごとに順番に起動する(self):
        r = self.run_spec({"args": args(), "purpose": {"mode": "as-is", "subject": SUBJECT, "decision": "D-001"}})
        labels = r["labels"]
        self.assertIn("intake", labels)
        self.assertEqual(_between(labels, "intake", "flow-framer")[:2], ["surveyor:1:1", "surveyor:1:2"], labels)
        self.assertEqual([l for l in labels if l.startswith("surveyor:1:")], ["surveyor:1:1", "surveyor:1:2"], "要素ごとに 1 体")
        survey = [p["prompt"] for p in r["prompts"] if p["label"] == "surveyor:1:1"][0]
        self.assertIn(SUBJECT[0], survey, "1 体が読むのは subject の 1 要素")
        self.assertIn("doc_check.mjs survey", survey, "返る前に網羅の検査を 0 件にする")

    def test_to_beでは段1でsurveyorを起動しない(self):
        for purpose in ({"mode": "to-be", "subject": []}, {"mode": "to-be", "subject": SUBJECT, "decision": "D-001"}):
            with self.subTest(purpose=purpose):
                r = self.run_spec({"args": args(), "purpose": purpose})
                self.assertFalse(has(r["labels"], "surveyor:1"), r["labels"])
                self.assertEqual(r["result"]["status"], "done", r["result"].get("reason"))


@unittest.skipIf(shutil.which("node") is None, "node が無い環境ではスキップする")
class FirstGate(_Stages):
    """設計 §4: 依頼者への問いは初稿の前。仕様書だけを書く run は今どおり段 6 まで持ち越す。"""

    def test_段3で問いが出たrunは初稿を起動する前にg1で止まる(self):
        r = self.run_spec({"args": args(), "flow_open": 1, "questions_at": {"3": ["RS-001"]}})
        res = r["result"]
        self.assertEqual((res["status"], res.get("gate"), res.get("question_ids")), ("needs_answers", "g1", ["RS-001"]), res.get("reason"))
        self.assertFalse(has(r["labels"], "writer:"), "答えを知らずに初稿を書かない")
        self.assertFalse(has(r["labels"], "implementer"), "初稿の監査も走らない")
        self.assertNotIn("deferred", res["next_args"]["state"], "持ち越しの印を使わない")

    def test_仕様書だけを書くrunは段6まで持ち越してupstream_gapで止まる(self):
        """回帰の番人。"""
        a = args(entry="expand", existing_docs=[{"key": "requirements/x", "fixed": True}, {"key": "specifications/x", "fixed": False}])
        r = self.run_spec({"args": a, "units": [{"id": "U-1", "docs": ["specifications/x"], "depends_on": []}], "flow_open": 1, "questions_at": {"3": ["RS-001"]}})
        res = r["result"]
        self.assertEqual((res["status"], res.get("stop_reason"), res.get("next_args")), ("blocked", "upstream_gap", None), res.get("reason"))
        self.assertTrue(has(r["labels"], "writer:U-1:draft"))


@unittest.skipIf(shutil.which("node") is None, "node が無い環境ではスキップする")
class DriftStage(_Stages):
    """設計 §8: to-be で subject があり done になる run は、段 9 で surveyor が実装との食い違いを書く。blocked の run では起動しない。"""

    def test_to_beでsubjectがありdoneになるrunは段9でdriftのsurveyorを起動する(self):
        r = self.run_spec({"args": args(), "purpose": {"mode": "to-be", "subject": SUBJECT, "decision": "D-001"}})
        labels = r["labels"]
        drift = [l for l in labels if l.startswith("surveyor:9-drift")]
        self.assertEqual(drift, ["surveyor:9-drift:1", "surveyor:9-drift:2"], r["result"].get("reason"))
        last_audit = max(i for i, l in enumerate(labels) if l.split(":")[0] in ("implementer", "grounding", "crossDoc"))
        self.assertGreater(labels.index("surveyor:9-drift:1"), last_audit, "収束した後（段 9）に照らす")
        for n, path in enumerate(SUBJECT, 1):
            prompt = next(p["prompt"] for p in r["prompts"] if p["label"] == f"surveyor:9-drift:{n}")
            self.assertIn(path, prompt)
            self.assertNotIn(SUBJECT[2 - n], prompt, "1 体が読むのは subject の 1 要素")

    def test_subjectが無いか止まったrunでは段9のsurveyorを起動しない(self):
        cases = (
            ("subject なし", {"args": args(), "purpose": {"mode": "to-be", "subject": []}}),
            ("blocked", {"args": args(), "purpose": {"mode": "to-be", "subject": SUBJECT, "decision": "D-001"}, "null_labels": ["writer:U-1:draft"]}),
        )
        for name, spec in cases:
            with self.subTest(name):
                r = self.run_spec(spec)
                self.assertFalse(any(l.startswith("surveyor:9-drift") for l in r["labels"]))
        self.assertEqual(r["result"]["status"], "blocked")


if __name__ == "__main__":
    unittest.main()
