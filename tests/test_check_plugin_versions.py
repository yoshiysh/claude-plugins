"""scripts/check_plugin_versions.py が、版の上げ忘れを止めることを、一時の git リポジトリで確かめる。"""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts/check_plugin_versions.py"
spec = importlib.util.spec_from_file_location("check_plugin_versions", SCRIPT)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class CheckPluginVersionsTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        checker.git(self.repo, "init", "-q")
        self.set_version("0.1.7")
        self.write("plugins/p/skills/test/SKILL.md", "old")
        self.base = self.commit()

    def write(self, path: str, text: str) -> None:
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def set_version(self, claude: str, codex: str | None = None, plugin: str = "p") -> None:
        for manifest, version in zip(checker.MANIFESTS, (claude, codex or claude)):
            self.write(f"plugins/{plugin}/{manifest}", json.dumps({"version": version}))

    def commit(self) -> str:
        checker.git(self.repo, "add", "-A")
        checker.git(self.repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                    "-c", "commit.gpgsign=false", "commit", "-q", "-m", "c")
        return checker.git(self.repo, "rev-parse", "HEAD").strip()

    def problems(self) -> list[str]:
        return checker.check(self.repo, self.base, self.commit())

    def test_user_visible_change_without_bump_fails(self) -> None:
        for path in ("skills/test/SKILL.md", "references/a.md", "workflows/a.js", "crates/c/src/main.rs",
                     "containers/z3/Dockerfile", "skills/s/references/tests/a.md", "skills/s/README.md",
                     "README.md", "tests/fixtures/a.json"):
            with self.subTest(path=path):
                self.write(f"plugins/p/{path}", "new")
                problems = self.problems()
                self.assertEqual(len(problems), 1)
                self.assertIn(f"plugins/p/{path}", problems[0])
                checker.git(self.repo, "checkout", "-q", "--detach", self.base)

    def test_bumped_change_passes(self) -> None:
        for version in ("0.1.8", "0.1.10", "0.2.0", "1.0.0"):
            with self.subTest(version=version):
                self.write("plugins/p/skills/test/SKILL.md", version)
                self.set_version(version)
                self.assertEqual(self.problems(), [])
                checker.git(self.repo, "checkout", "-q", "--detach", self.base)

    def test_lowered_version_fails(self) -> None:
        self.set_version("0.1.6")
        self.assertEqual(len(self.problems()), 1)

    def test_bumping_only_one_manifest_fails(self) -> None:
        for versions in (("0.1.8", "0.1.7"), ("0.1.7", "0.1.8")):
            with self.subTest(versions=versions):
                self.set_version(*versions)
                self.assertIn("0.1.8", self.problems()[0])
                checker.git(self.repo, "checkout", "-q", "--detach", self.base)

    def test_missing_one_manifest_fails_and_adding_it_back_passes(self) -> None:
        checker.git(self.repo, "rm", "-q", "plugins/p/.codex-plugin/plugin.json")
        self.assertIn("片方しか無い", self.problems()[0])
        self.base = checker.git(self.repo, "rev-parse", "HEAD").strip()
        self.set_version("0.1.8")
        self.assertEqual(self.problems(), [])

    def test_changes_users_do_not_run_need_no_bump(self) -> None:
        for path in ("plugins/p/skills/s/tests/a.py", "plugins/p/skills/s/evals/a.json",
                     "plugins/p/skills/s/scripts/a.test.mjs", "plugins/p/crates/c/tests/a.rs", "docs/a.md"):
            self.write(path, "new")
        self.assertEqual(self.problems(), [])

    def test_renaming_a_shipped_file_to_a_test_fails(self) -> None:
        checker.git(self.repo, "mv", "plugins/p/skills/test/SKILL.md", "plugins/p/skills/test/a.test.mjs")
        self.assertEqual(len(self.problems()), 1)

    def test_version_of_another_form_is_rejected(self) -> None:
        self.set_version("0.1.8-rc.1")
        self.set_version("0.1.0-rc.1", plugin="new")
        problems = self.problems()
        self.assertEqual([p.split(":")[0] for p in problems], ["new", "p"])
        self.assertIn("0.1.0-rc.1", problems[0])
        self.assertIn("0.1.8-rc.1", problems[1])

    def test_command_exit_code_from_any_directory(self) -> None:
        self.write("plugins/p/skills/test/SKILL.md", "new")
        self.commit()
        for cwd in (self.repo, self.repo / "plugins/p"):
            with self.subTest(cwd=cwd):
                failed = subprocess.run([sys.executable, str(SCRIPT), self.base], cwd=cwd, capture_output=True, text=True)
                self.assertEqual(failed.returncode, 1)
                self.assertIn("0.1.7", failed.stderr)
        self.set_version("0.1.8")
        self.commit()
        self.assertEqual(subprocess.run([sys.executable, str(SCRIPT), self.base], cwd=self.repo).returncode, 0)

    def test_each_plugin_is_judged_alone_and_new_plugin_passes(self) -> None:
        self.set_version("0.1.0", plugin="new")
        self.write("plugins/new/skills/a/SKILL.md", "new")
        self.write("plugins/p/skills/test/SKILL.md", "new")
        problems = self.problems()
        self.assertEqual(len(problems), 1)
        self.assertTrue(problems[0].startswith("p:"))

    def test_removed_plugin_and_deleted_file(self) -> None:
        (self.repo / "plugins/p/skills/test/SKILL.md").unlink()
        self.assertEqual(len(self.problems()), 1)
        checker.git(self.repo, "rm", "-rq", "plugins/p")
        self.assertEqual(self.problems(), [])


if __name__ == "__main__":
    unittest.main()
