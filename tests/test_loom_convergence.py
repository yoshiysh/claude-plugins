"""旧 prd-spec の比較用観測値が再現できることを確認する。"""

import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "tests/loom-convergence"


class ConvergenceBaseline(unittest.TestCase):
    def test_replay(self):
        # 旧版の Python harness と他のテストの同名モジュールを混ぜない。
        actual = subprocess.check_output(
            [sys.executable, str(DATA / "replay.py"), str(ROOT)], timeout=60
        )
        self.assertEqual(json.loads(actual), json.loads((DATA / "baseline.json").read_text()))
