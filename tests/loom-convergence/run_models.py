"""#443 の実モデル比較を 18 回（2 版 × 3 ケース × 3 回）実行する。採点はしない。

usage: run_models.py <空の結果dir> <旧版の展開済みルート> <新版の展開済みルート>
各ルートは plugins/research・workflow・loom を含むリポジトリの展開。結果dir に回ごとの p<i>（prompt）、
l<i>（stream-json）、e<i>（stderr）、t<i>（秒）と作業先 <i>/ を残す。
子の起動数の上限 40 は prompt の指示で、CLI は強制しない。超過は l<i> から数えて未完了とする。
"""

import concurrent.futures as cf
from pathlib import Path
import subprocess
import sys
import time

README = Path(__file__).with_name("README.md")
CASE_NAMES = ("F-020", "reversal", "question")
ROUTES = {
    "old": "prd-spec/SKILL.md の名前付きworkflow",
    "new": "loom/SKILL.md の CLI init --playbook create（prd・specまで）",
}


PLUGINS = ("research", "workflow", "loom")


def inputs(text=None):
    """README の表から依頼を読み、表の行順ではなく CASE_NAMES の順で返す（回の添字と結ぶため）。"""
    text = README.read_text(encoding="utf-8") if text is None else text
    prefix = text.split("> 次の")[1].splitlines()[0]
    found = {}
    for line in text.splitlines():
        for c in CASE_NAMES:
            if line.startswith(f"| {c} |"):
                if c in found:
                    raise SystemExit(f"README の固定入力 {c} が重複")
                found[c] = line.split(" | ")[1]
    if set(found) != set(CASE_NAMES):
        raise SystemExit("README の固定入力を 3 件読めない")
    return prefix, [found[c] for c in CASE_NAMES]


def missing_plugins(root):
    """--plugin-dir に渡す 3 つのうち root に無いもの。"""
    return [p for p in PLUGINS if not (root / "plugins" / p).is_dir()]


def prompt(plugin, version, prefix, case):
    return f"""担当はこの空ディレクトリのみ。まず {plugin}/skills/{ROUTES[version]} の規約と参照先を読み、必ずその配布経路で実行。生成・ローカル作業可。外部作用・他の経路での代筆・自己採点禁止。子は規約通り必要な場合のみ、同じ制限と参照・目的・範囲を明示。上限は親含め40起動、60分。追加回答なし。実行不能なら理由、未読と到達点を報告。最後に状態、根拠、反復数、成果物pathを報告。
次の{prefix}
{case}"""


def run(i, out_dir, roots, prefix, cases):
    version = ("old", "new")[i % 2]
    plugin = roots[version] / "plugins/loom"
    work = out_dir / str(i)
    work.mkdir()
    text = prompt(plugin, version, prefix, cases[(i // 2) % 3])
    (out_dir / f"p{i}").write_text(text, encoding="utf-8")
    cmd = ["claude", "-p", "--model", "claude-opus-5-5", "--effort", "low",
           "--setting-sources", "project", "--strict-mcp-config",
           "--plugin-dir", str(plugin.parent / "research"),
           "--plugin-dir", str(plugin.parent / "workflow"),
           "--plugin-dir", str(plugin), "--no-session-persistence",
           "--permission-mode", "acceptEdits", "--allowedTools",
           "Read Edit Write Glob Grep Bash(node:*) Bash(ls:*) Bash(mkdir:*) "
           "Bash(pwd:*) Bash(cat:*) Workflow Skill Agent",
           "--output-format", "stream-json", "--verbose", "--", text]
    start = time.monotonic()
    with open(out_dir / f"l{i}", "w") as out, open(out_dir / f"e{i}", "w") as err:
        try:
            subprocess.run(cmd, cwd=work, stdout=out, stderr=err, timeout=3600)
        except subprocess.TimeoutExpired:
            err.write("timeout 3600s\n")
    (out_dir / f"t{i}").write_text(str(time.monotonic() - start))


def main(argv):
    if len(argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    out_dir = Path(argv[1]).resolve()
    roots = {"old": Path(argv[2]).resolve(), "new": Path(argv[3]).resolve()}
    if not out_dir.is_dir() or any(out_dir.iterdir()):
        print("結果dir は既存の空ディレクトリにする", file=sys.stderr)
        return 2
    for v, root in roots.items():
        missing = missing_plugins(root)
        if missing:
            print(f"{v} のルートに plugins/{missing} が無い", file=sys.stderr)
            return 2
    prefix, cases = inputs()
    with cf.ThreadPoolExecutor(5) as pool:
        list(pool.map(lambda i: run(i, out_dir, roots, prefix, cases), range(18)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
