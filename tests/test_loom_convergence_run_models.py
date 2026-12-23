"""#443 の run_models.py の入力と前提の検査。スクリプトや claude は起動しない。"""

import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1] / "tests/loom-convergence"


def _load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


run_models = _load("loom_convergence_run_models", "run_models.py")
metrics = _load("loom_convergence_metrics_for_run_models", "metrics.py")
score = _load("loom_convergence_score_for_run_models", "score.py")


class Inputs(unittest.TestCase):
    def test_case_order_matches_scoring(self):
        self.assertEqual(run_models.CASE_NAMES, metrics.CASES)
        self.assertEqual(run_models.CASE_NAMES, score.CASES)

    def test_reordered_table_keeps_case_names(self):
        text = run_models.README.read_text(encoding="utf-8")
        lines = text.splitlines()
        rows = [i for i, ln in enumerate(lines) if ln.startswith(tuple(f"| {c} |" for c in run_models.CASE_NAMES))]
        expected = run_models.inputs(text)
        swapped = list(lines)
        swapped[rows[0]], swapped[rows[2]] = lines[rows[2]], lines[rows[0]]
        self.assertEqual(run_models.inputs("\n".join(swapped)), expected)
        self.assertIn("RS-004", expected[1][0])  # F-020 の依頼が先頭

    def test_missing_or_duplicate_case_is_refused(self):
        text = run_models.README.read_text(encoding="utf-8")
        lines = text.splitlines()
        row = next(ln for ln in lines if ln.startswith("| question |"))
        for bad in ([ln for ln in lines if ln != row], lines + [row]):
            with self.subTest(n=len(bad)), self.assertRaises(SystemExit):
                run_models.inputs("\n".join(bad))


class Plugins(unittest.TestCase):
    def test_all_three_plugins_are_required(self):
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            for p in ("research", "loom"):
                (root / "plugins" / p).mkdir(parents=True)
            self.assertEqual(run_models.missing_plugins(root), ["workflow"])
            (root / "plugins/workflow").mkdir()
            self.assertEqual(run_models.missing_plugins(root), [])


if __name__ == "__main__":
    unittest.main()
