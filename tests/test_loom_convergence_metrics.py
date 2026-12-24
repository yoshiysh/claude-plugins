"""#443 の計測抽出の検査。ログは構造だけを模した合成で、実測ではない。"""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1] / "tests/loom-convergence"


def _load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


metrics = _load("loom_convergence_metrics", "metrics.py")
score = _load("loom_convergence_score_for_metrics", "score.py")


def agent(aid, started=True):
    a = {"type": "workflow_agent", "agentId": aid, "queuedAt": 1}
    if started:
        a["startedAt"] = 2
    return a


def result(turns, usage=None, subtype="success"):
    usage = usage or {"m1": {"inputTokens": 1, "outputTokens": 2, "cacheCreationInputTokens": 3,
                             "cacheReadInputTokens": 4, "costBasis": "list"},
                      "m2": {"inputTokens": 10, "outputTokens": 0, "cacheCreationInputTokens": 0,
                             "cacheReadInputTokens": 0, "costBasis": "list"}}
    return {"type": "result", "subtype": subtype, "is_error": False, "num_turns": turns,
            "modelUsage": usage, "total_cost_usd": 0.5}


FULL = [
    {"type": "system", "subtype": "task_progress", "workflow_progress": [agent("a"), agent("q", False)]},
    {"type": "system", "subtype": "task_notification", "workflow_progress": [agent("a"), agent("b")]},
    {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Agent", "id": "t1"},
                                                  {"type": "tool_use", "name": "Bash", "id": "t2"}]}},
    result(5),
    result(2),
]


def write(d, i, lines, seconds="12.5"):
    (d / f"l{i}").write_text("\n".join(json.dumps(o) for o in lines) + "\nnot json\n")
    if seconds is not None:
        (d / f"t{i}").write_text(seconds)


class MeasureLog(unittest.TestCase):
    def test_counts_from_structure(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            write(d, 0, FULL)
            m = metrics.measure_log(d / "l0", d / "t0")
        # 親 1 + 起動済みの a・b（重複と startedAt なしを除く）+ Agent の起動 1
        self.assertEqual(m["launches"], 4)
        self.assertEqual(m["iterations"], 7)
        self.assertEqual(m["tokens"], 20)
        self.assertEqual(m["seconds"], 12.5)
        self.assertIsNone(m["cost_usd"])
        self.assertEqual(m["list_cost_usd"], 0.5)
        self.assertTrue(m["finished"])

    def test_no_result_is_unfinished_and_unmeasured(self):
        # timeout 相当: t はあるが result が無い
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            write(d, 0, FULL[:3])
            m = metrics.measure_log(d / "l0", d / "t0")
        self.assertFalse(m["finished"])
        self.assertEqual(m["seconds"], 12.5)
        for f in ("iterations", "tokens", "list_cost_usd"):
            self.assertIsNone(m[f])

    def test_missing_fields_are_null_not_zero(self):
        no_turns = result(1)
        del no_turns["num_turns"]
        no_key = {"m": {"inputTokens": 1, "outputTokens": 2, "cacheCreationInputTokens": 3,
                        "costBasis": "list"}}
        cases = {
            "num_turns 欠け": ([no_turns], "iterations"),
            "複数 result の一つだけ欠け": ([result(3), no_turns], "iterations"),
            "modelUsage 欠け": ([{k: v for k, v in result(1).items() if k != "modelUsage"}], "tokens"),
            "modelUsage 空": ([{**result(1), "modelUsage": {}}], "tokens"),
            "キー欠け": ([result(1, no_key)], "tokens"),
        }
        for name, (lines, field) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as t:
                d = Path(t)
                write(d, 0, lines)
                self.assertIsNone(metrics.measure_log(d / "l0", d / "t0")[field])

    def test_error_result_is_unfinished(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            write(d, 0, [result(1, subtype="error_max_turns")])
            self.assertFalse(metrics.measure_log(d / "l0", d / "t0")["finished"])

    def test_non_list_basis_has_no_list_cost(self):
        u = {"m": {"inputTokens": 1, "costBasis": "actual"}}
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            write(d, 0, [result(1, u)])
            self.assertIsNone(metrics.measure_log(d / "l0", d / "t0")["list_cost_usd"])


class MeasureAndJoin(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.out, self.dest = base / "out", base / "dest"
        self.out.mkdir()
        self.dest.mkdir()
        for i in range(len(metrics.SCHEDULE)):
            write(self.out, i, FULL)
        metrics.measure(self.out, self.dest)
        self.load = lambda n: json.loads((self.dest / f"{n}.json").read_text())

    def tearDown(self):
        self.tmp.cleanup()

    def test_grades_template_is_unfilled_and_blind(self):
        grades = self.load("grades")
        self.assertEqual(len(grades), 18)
        self.assertTrue(all(v == {"status": None, "artifact": None, "major": None} for v in grades.values()))
        key = self.load("key")
        self.assertEqual({(k["version"], k["case"], k["trial"]) for k in key.values()},
                         {(v, c, n) for v in score.VERSIONS for c in score.CASES for n in (1, 2, 3)})

    def test_unfilled_grades_refuse_join(self):
        rows, errors = metrics.join(self.load("key"), self.load("measures"), self.load("grades"))
        self.assertEqual(len(errors), 18)

    def test_filled_grades_feed_score(self):
        grades = {rid: {"status": "done", "artifact": True, "major": 0} for rid in self.load("grades")}
        rows, errors = metrics.join(self.load("key"), self.load("measures"), grades)
        self.assertEqual(errors, [])
        self.assertEqual(score.validate(rows), [])
        overall = score.summarize(rows)["new"]["overall"]
        self.assertEqual(overall["success"], 9)
        self.assertEqual(overall["list_cost_usd"], {"sum": 4.5, "missing": 0})
        self.assertEqual(overall["cost_usd"], {"sum": None, "missing": 9})

    def test_done_on_unfinished_run_is_refused(self):
        measures = self.load("measures")
        rid = sorted(measures)[0]
        measures[rid]["finished"] = False
        grades = {r: {"status": "done", "artifact": True, "major": 0} for r in measures}
        _, errors = metrics.join(self.load("key"), measures, grades)
        self.assertEqual(len(errors), 1)
        self.assertIn(rid, errors[0])

    def test_grades_order_is_by_id_not_run(self):
        ids = iter([f"{n:08x}" for n in range(len(metrics.SCHEDULE), 0, -1)])  # 回順と逆に並ぶ id
        dest = Path(self.tmp.name) / "dest2"
        dest.mkdir()
        original = metrics.secrets.token_hex
        metrics.secrets.token_hex = lambda n: next(ids)
        try:
            metrics.measure(self.out, dest)
        finally:
            metrics.secrets.token_hex = original
        order = list(json.loads((dest / "grades.json").read_text()))
        self.assertEqual(order, sorted(order))
        key = json.loads((dest / "key.json").read_text())
        self.assertNotEqual([key[r]["run"] for r in order], list(range(len(metrics.SCHEDULE))))

    def test_refuses_missing_seconds(self):
        (self.out / "t3").unlink()
        dest = Path(self.tmp.name) / "dest3"
        dest.mkdir()
        with self.assertRaises(SystemExit):
            metrics.measure(self.out, dest)

    def test_null_passes_only_when_not_done(self):
        measures = self.load("measures")
        rid = sorted(measures)[0]
        measures[rid].update(finished=False, iterations=None, tokens=None)
        grades = {r: {"status": "done", "artifact": True, "major": 0} for r in measures}
        grades[rid] = {"status": "timeout", "artifact": False, "major": None}
        rows, errors = metrics.join(self.load("key"), measures, grades)
        self.assertEqual(errors, [])
        self.assertEqual(score.validate(rows), [])
        version = self.load("key")[rid]["version"]
        overall = score.summarize(rows)[version]["overall"]
        self.assertEqual((overall["trials"], overall["success"]), (9, 8))
        self.assertEqual(overall["tokens"], {"sum": 160, "missing": 1})
        self.assertEqual(overall["iterations"], {"sum": 56, "missing": 1})
        grades[rid]["status"] = "done"
        _, errors = metrics.join(self.load("key"), measures, grades)
        self.assertEqual(len(errors), 1)
        measures[rid]["seconds"] = None
        grades[rid]["status"] = "timeout"
        _, errors = metrics.join(self.load("key"), measures, grades)
        self.assertEqual(len(errors), 1)

    def test_refuses_non_empty_dest(self):
        with self.assertRaises(SystemExit):
            metrics.measure(self.out, self.dest)


if __name__ == "__main__":
    unittest.main()
