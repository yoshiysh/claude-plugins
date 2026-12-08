"""`.claude/skills/` には未公開スキルへの symlink だけを置く規則を確かめる。

公開済みスキルは plugin として install して読むので、公開したスキルの symlink が残ると
同じスキルがプロジェクトスキルと plugin スキルの 2 つに見える（docs/guidelines/repository-operations.md「配置と配布」）。
"""
import os
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
LINKS = REPO / ".claude/skills"
SKILLS = REPO / ".agents/skills"


class ClaudeSkillsLinksTests(unittest.TestCase):
  def test_every_entry_links_to_an_unpublished_skill(self) -> None:
    for entry in sorted(LINKS.iterdir()):
      with self.subTest(entry=entry.name):
        self.assertTrue(entry.is_symlink(), f"{entry} は symlink でない")
        self.assertEqual(os.readlink(entry), f"../../.agents/skills/{entry.name}")
        source = SKILLS / entry.name
        self.assertFalse(source.is_symlink(), f"{source} は公開済み（plugins/ への symlink）なので外す")
        self.assertTrue((source / "SKILL.md").is_file(), f"{source}/SKILL.md が無い")

  def test_every_unpublished_skill_is_linked(self) -> None:
    unpublished = {p.name for p in SKILLS.iterdir() if p.is_dir() and not p.is_symlink()}
    self.assertEqual({p.name for p in LINKS.iterdir()}, unpublished)


if __name__ == "__main__":
  unittest.main()
