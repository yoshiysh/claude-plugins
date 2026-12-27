"""#443 の run_models.py の入力と前提の検査。subprocess を差し替え、claude は起動しない。"""

import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1] / "tests/loom-convergence"


def _load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


run_models = _load("loom_convergence_run_models", "run_models.py")
NODE = "/opt/node/bin/node"
metrics = _load("loom_convergence_metrics_for_run_models", "metrics.py")

# 依頼文に固有の語。割り当ての期待値を検査対象の inputs() から作らないため。
CASE_MARKS = {"F-020": "RS-004", "reversal": "連絡先", "question": "自動保存"}


class Inputs(unittest.TestCase):
    def test_reordered_table_keeps_case_names(self):
        text = run_models.README.read_text(encoding="utf-8")
        lines = text.splitlines()
        rows = [i for i, ln in enumerate(lines) if ln.startswith(tuple(f"| {c} |" for c in CASE_MARKS))]
        expected = run_models.inputs(text)
        swapped = list(lines)
        swapped[rows[0]], swapped[rows[2]] = lines[rows[2]], lines[rows[0]]
        self.assertEqual(run_models.inputs("\n".join(swapped)), expected)
        for case, mark in CASE_MARKS.items():
            self.assertIn(mark, expected[1][case])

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


class Execution(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.out = self.base / "out"
        self.out.mkdir()
        self.roots = {v: self.base / f"root-{v}" for v in ("old", "new")}
        for root in self.roots.values():
            for p in run_models.PLUGINS:
                (root / "plugins" / p).mkdir(parents=True)
        self.calls = {}  # 作業先の名前（回の添字）→ 起動コマンド

    def fake(self, version=None, node=None):
        done = subprocess.CompletedProcess
        probes = {"claude --version": version or done([], 0, "9.9.9 (Claude Code)\n", ""),
                  "node -p process.execPath": node or done([], 0, NODE + "\n", "")}

        def run(cmd, **kwargs):
            reply = probes.get(" ".join(cmd))
            if isinstance(reply, Exception):
                raise reply
            if reply:
                return reply
            self.calls[int(kwargs["cwd"].name)] = cmd
            return subprocess.CompletedProcess(cmd, 0)
        return mock.patch.object(run_models.subprocess, "run", run)

    def main(self):
        return run_models.main(["run_models.py", str(self.out), str(self.roots["old"]), str(self.roots["new"])])

    def test_launched_plugin_and_request_match_measured_key(self):
        prefix, cases = run_models.inputs()
        with self.fake():
            for i in range(18):
                run_models.run(i, self.out, self.roots, prefix, cases, NODE)
        dest = self.base / "dest"
        dest.mkdir()
        metrics.measure(self.out, dest)
        key = {k["run"]: k for k in json.loads((dest / "key.json").read_text()).values()}
        self.assertEqual(sorted(key), list(range(18)))
        for i, cmd in self.calls.items():
            with self.subTest(run=i):
                root = self.roots[key[i]["version"]]
                dirs = [cmd[n + 1] for n, a in enumerate(cmd) if a == "--plugin-dir"]
                self.assertEqual(dirs, [str(root / "plugins" / p) for p in ("research", "workflow", "loom")])
                self.assertIn(f"{root}/plugins/loom/skills/", cmd[-1])
                self.assertEqual([c for c, mark in CASE_MARKS.items() if mark in cmd[-1]], [key[i]["case"]])
        # 既存の記録 l<i> の読み方を変えない。
        self.assertEqual([(key[i]["version"], key[i]["case"], key[i]["trial"]) for i in (0, 1, 2, 4, 6, 17)],
                         [("old", "F-020", 1), ("new", "F-020", 1), ("old", "reversal", 1),
                          ("old", "question", 1), ("old", "F-020", 2), ("new", "question", 3)])

    def test_main_records_the_conditions_it_launches_with(self):
        with self.fake():
            self.assertEqual(self.main(), 0)
        self.assertEqual(sorted(self.calls), list(range(18)))
        conditions = json.loads((self.out / "conditions.json").read_text())
        self.assertEqual(conditions["claude_version"], "9.9.9 (Claude Code)")
        for cmd in self.calls.values():
            self.assertEqual(cmd[cmd.index("--model") + 1], conditions["model"])
            self.assertEqual(cmd[cmd.index("--effort") + 1], conditions["effort"])
            # loom の CLI が子に渡すコマンドは node の絶対 path で始まる。
            self.assertIn(f"Bash({NODE}:*)", cmd[cmd.index("--allowedTools") + 1].split())

    def test_unknown_version_or_node_stops_before_any_run(self):
        done = subprocess.CompletedProcess
        failures = {
            "コマンドが無い": FileNotFoundError("command"),
            "応答しない": subprocess.TimeoutExpired("command", 60),
            "失敗": done([], 1, "value\n", "boom"),
            "空": done([], 0, "\n", ""),
        }
        for target, command in (("version", "claude --version"), ("node", "node -p process.execPath")):
            for name, reply in failures.items():
                with self.subTest(target=target, case=name), self.fake(**{target: reply}):
                    with self.assertRaisesRegex(SystemExit, command):
                        self.main()
                    self.assertEqual(self.calls, {})
                    self.assertEqual(list(self.out.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
