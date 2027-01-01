#!/usr/bin/env python3
"""配布物を変えた plugin の版が、BASE より上がっているかを確かめる。

Claude Code は plugin.json の version が変わらない限り、導入済みの利用者へ更新を配らない
（https://code.claude.com/docs/en/plugins/loading の「Versions and updates」）。
規則の正本は docs/guidelines/repository-operations.md の「版を上げる」。
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

MANIFESTS = (".claude-plugin/plugin.json", ".codex-plugin/plugin.json")
VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)")


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout


def is_user_visible(path: PurePosixPath) -> bool:
    """plugin の root からの相対 path が、利用者の手元の動きに関わるか。"""
    if path.name.endswith(".test.mjs"):
        return False
    # skills/<name>/ と crates/<name>/ の直下だけを除く。plugin 直下の README.md はスキルが手順として参照し、
    # claim-gate の tests/fixtures は配布する script が既定の入力に使う。
    parts = path.parts
    return not (len(parts) > 3 and parts[0] in ("skills", "crates") and parts[2] in ("tests", "evals"))


def changed_plugins(repo: Path, base: str, head: str) -> dict[str, list[str]]:
    changed: dict[str, list[str]] = {}
    for name in git(repo, "diff", "--no-renames", "--name-only", "-z", base, head, "--", "plugins/").split("\0"):
        parts = PurePosixPath(name).parts
        if len(parts) > 2 and is_user_visible(PurePosixPath(*parts[2:])):
            changed.setdefault(parts[1], []).append(name)
    return changed


def versions(repo: Path, ref: str, plugin: str) -> list[str] | None:
    """ある方の plugin.json の version。その版に plugin が無ければ None。"""
    paths = [f"plugins/{plugin}/{manifest}" for manifest in MANIFESTS]
    found = git(repo, "ls-tree", "--name-only", ref, "--", *paths).splitlines()
    return [json.loads(git(repo, "show", f"{ref}:{path}"))["version"] for path in found] or None


def parse(version: str) -> tuple[int, ...]:
    match = VERSION.fullmatch(version)
    if not match:
        raise ValueError(f"version が <major>.<minor>.<patch> の形でない: {version}")
    return tuple(map(int, match.groups()))


def check(repo: Path, base: str, head: str) -> list[str]:
    problems = []
    for plugin, files in sorted(changed_plugins(repo, base, head).items()):
        after = versions(repo, head, plugin)
        if after is None:
            continue
        if len(after) < len(MANIFESTS):
            problems.append(f"{plugin}: plugin.json が片方しか無い。plugins/{plugin}/ に {' と '.join(MANIFESTS)} の両方を置く")
            continue
        if len(set(after)) > 1:
            problems.append(f"{plugin}: 2 つの plugin.json の version が違う（{' と '.join(after)}）。同じ値に揃える")
            continue
        before = versions(repo, base, plugin)
        try:
            current = parse(after[0])
            bumped = before is None or current > max(map(parse, before))
        except ValueError as error:
            problems.append(f"{plugin}: {error}。plugins/{plugin}/ の {' と '.join(MANIFESTS)} をこの形に直す")
            continue
        if bumped:
            continue
        problems.append(
            f"{plugin}: 配布物が変わったのに、version が {before[0]} から上がっていない（今は {after[0]}）。"
            f"plugins/{plugin}/ の {' と '.join(MANIFESTS)} を上げる。変わったファイル {len(files)} 件の例: {files[0]}"
        )
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("base", help="比べる元の commit")
    parser.add_argument("head", nargs="?", default="HEAD", help="確かめる commit（既定は HEAD）")
    args = parser.parse_args()
    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    problems = check(root, args.base, args.head)
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
