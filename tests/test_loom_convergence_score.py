"""#443 の採点集計の検査。値は検査用の合成で、実測ではない。"""

import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "tests/loom-convergence/score.py"
_spec = importlib.util.spec_from_file_location("loom_convergence_score", SCRIPT)
score = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(score)


def rows():
    out = []
    for v in score.VERSIONS:
        for c in score.CASES:
            for t in score.TRIALS:
                out.append({
                    "version": v, "case": c, "trial": t, "launches": 10,
                    "iterations": 2, "seconds": 600, "tokens": 1000,
                    "cost_usd": 0.5, "list_cost_usd": 0.25, "status": "done", "artifact": True,
                    "major": 0, "id": f"{v}-{c}-{t}",
                })
    return out


class Validate(unittest.TestCase):
    def assert_rejected(self, data, fragment):
        errors = score.validate(data)
        self.assertTrue(any(fragment in e for e in errors), errors)

    def test_complete_input_passes(self):
        self.assertEqual(score.validate(rows()), [])

    def test_missing_row(self):
        self.assert_rejected(rows()[:-1], "組が欠けている")

    def test_duplicate_key_and_id(self):
        data = rows()
        data[1] = copy.deepcopy(data[0])
        self.assert_rejected(data, "組が重複")
        self.assert_rejected(data, "id が重複")

    def test_missing_field(self):
        data = rows()
        del data[0]["tokens"]
        self.assert_rejected(data, "欄が無い")

    def test_unknown_field(self):
        data = rows()
        data[0]["note"] = "x"
        self.assert_rejected(data, "未知の欄")

    def test_null_only_for_cost(self):
        data = rows()
        data[0]["cost_usd"] = None
        data[0]["list_cost_usd"] = None
        self.assertEqual(score.validate(data), [])
        data[0]["tokens"] = None
        self.assert_rejected(data, "tokens")

    def test_null_measure_only_when_not_done(self):
        data = rows()
        data[0].update(status="timeout", iterations=None, tokens=None)
        self.assertEqual(score.validate(data), [])
        overall = score.summarize(data)["old"]["overall"]
        self.assertEqual(overall["iterations"], {"sum": 16, "missing": 1})
        self.assertEqual(overall["tokens"], {"sum": 8000, "missing": 1})
        self.assertEqual((overall["trials"], overall["success"]), (9, 8))

    def test_invalid_values(self):
        cases = [
            ("version", "mid", "version"), ("case", "other", "case"),
            ("trial", 4, "trial"), ("trial", True, "trial"),
            ("major", -1, "major"), ("major", 1.0, "major"),
            ("seconds", -1, "seconds"), ("cost_usd", "1", "cost_usd"),
            ("list_cost_usd", "1", "list_cost_usd"), ("list_cost_usd", -0.1, "list_cost_usd"),
            ("list_cost_usd", True, "list_cost_usd"), ("list_cost_usd", float("nan"), "list_cost_usd"),
            ("artifact", 1, "artifact"), ("id", "", "id"), ("status", None, "status"),
            ("launches", 0, "launches"), ("major", None, "major"),
            ("tokens", 10 ** 13, "tokens"), ("seconds", 1e300, "seconds"),
            ("version", ["old"], "version"), ("case", {"x": 1}, "case"),
            ("trial", [1], "trial"),
        ]
        for field, value, fragment in cases:
            with self.subTest(field=field, value=value):
                data = rows()
                data[0][field] = value
                self.assert_rejected(data, fragment)

    def test_major_null_only_without_artifact(self):
        data = rows()
        data[0]["artifact"] = False
        data[0]["major"] = None
        self.assertEqual(score.validate(data), [])
        data[0]["major"] = 0
        self.assert_rejected(data, "採点不能")

    def test_not_list(self):
        self.assert_rejected({}, "配列")


class Summarize(unittest.TestCase):
    def test_success_rules(self):
        data = rows()
        new = [r for r in data if r["version"] == "new" and r["case"] == "F-020"]
        new[0]["status"] = "blocked"
        new[1]["launches"] = 41
        new[2]["major"] = 2
        old = [r for r in data if r["version"] == "old" and r["case"] == "reversal"]
        old[0]["artifact"] = False
        old[0]["major"] = None
        old[1]["seconds"] = 3601
        result = score.summarize(data)
        self.assertEqual(result["new"]["cases"]["F-020"]["success"], 0)
        self.assertEqual(result["new"]["cases"]["F-020"]["major"], 2)
        self.assertEqual(result["new"]["overall"]["success"], 6)
        self.assertEqual(result["new"]["overall"]["trials"], 9)
        self.assertEqual(result["old"]["cases"]["reversal"]["success"], 1)
        self.assertEqual(result["old"]["overall"]["success"], 7)
        self.assertEqual(result["old"]["cases"]["reversal"]["scored"], 2)
        self.assertEqual(result["old"]["overall"]["scored"], 8)
        self.assertEqual(result["new"]["overall"]["scored"], 9)

    def test_major_null_when_none_scored(self):
        data = rows()
        for r in data:
            if r["version"] == "old" and r["case"] == "question":
                r.update(artifact=False, major=None)
        result = score.summarize(data)
        case = result["old"]["cases"]["question"]
        self.assertIsNone(case["major"])
        self.assertEqual(case["scored"], 0)
        self.assertEqual(result["old"]["overall"]["major"], 0)

    def test_limits_are_inclusive(self):
        data = rows()
        data[0]["launches"] = 40
        data[0]["seconds"] = 3600
        self.assertTrue(score.succeeded(data[0]))

    def test_cost_missing_is_not_filled(self):
        data = rows()
        for r in data:
            if r["version"] == "old" and r["case"] == "question":
                r["cost_usd"] = None
        data[0]["cost_usd"] = None
        result = score.summarize(data)
        self.assertEqual(result["old"]["cases"]["question"]["cost_usd"],
                         {"sum": None, "missing": 3})
        self.assertEqual(result["old"]["cases"]["F-020"]["cost_usd"],
                         {"sum": 1.0, "missing": 1})

    def test_list_cost_missing_is_not_filled(self):
        data = rows()
        for r in data:
            if r["version"] == "old" and r["case"] == "question":
                r["list_cost_usd"] = None
        data[0]["list_cost_usd"] = None
        old = score.summarize(data)["old"]
        self.assertEqual(old["cases"]["question"]["list_cost_usd"], {"sum": None, "missing": 3})
        self.assertEqual(old["cases"]["F-020"]["list_cost_usd"], {"sum": 0.5, "missing": 1})
        self.assertEqual(old["overall"]["list_cost_usd"], {"sum": 1.25, "missing": 4})
        self.assertEqual(old["overall"]["cost_usd"], {"sum": 4.5, "missing": 0})

    def test_invalid_input_raises(self):
        with self.assertRaises(ValueError):
            score.summarize(rows()[:5])


class Cli(unittest.TestCase):
    def run_cli(self, data):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(data, f)
        try:
            return subprocess.run([sys.executable, str(SCRIPT), f.name],
                                  capture_output=True, text=True, timeout=30)
        finally:
            Path(f.name).unlink()

    def test_valid(self):
        proc = self.run_cli(rows())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["old"]["overall"]["success"], 9)

    def test_invalid_exits_1(self):
        proc = self.run_cli(rows()[:1])
        self.assertEqual(proc.returncode, 1)
        self.assertIn("組が欠けている", proc.stderr)

    def test_unreadable_json_exits_1(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write("[" + "9" * 5000 + "]")
        try:
            proc = subprocess.run([sys.executable, str(SCRIPT), f.name],
                                  capture_output=True, text=True, timeout=30)
        finally:
            Path(f.name).unlink()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("読めない", proc.stderr)


if __name__ == "__main__":
    unittest.main()
