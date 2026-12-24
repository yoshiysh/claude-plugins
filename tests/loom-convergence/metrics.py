"""#443 の run_models.py の出力から計測値を抜き出し、手の採点と結んで score.py の行にする。

usage:
  metrics.py measure <run_models の結果dir> <空の保存dir>
      保存dir に key.json（匿名 id → 回・版・ケース・試行）、measures.json（id ごとの計測値）、
      grades.json（id ごとの status・artifact・major を null で置いた採点の雛形）を書く。
  metrics.py join <保存dir>
      埋めた grades.json と measures.json・key.json を結び、score.py の入力の配列を標準出力へ。

値は推定しない。記録から測れない反復・トークンは 0 で埋めず null にし、done の回だけ拒否する。
採点（status・artifact・major）は評価者が grades.json に書き、ここでは作らない。
"""

import json
from pathlib import Path
import secrets
import sys

# ファイル指定で読み込まれたときは、このディレクトリが sys.path に入らない。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from score import SCHEDULE

TOKEN_KEYS = ("inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens")
GRADE_KEYS = ("status", "artifact", "major")


def _lines(path):
    for ln in path.read_text(encoding="utf-8").splitlines():
        try:
            o = json.loads(ln)
        except ValueError:
            continue
        if isinstance(o, dict):
            yield o


def _agents(obj, found):
    """workflow_progress の workflow_agent のうち、起動済み（startedAt あり）の agentId を集める。"""
    for item in obj.get("workflow_progress") or []:
        if (isinstance(item, dict) and item.get("type") == "workflow_agent"
                and item.get("startedAt") is not None and item.get("agentId")):
            found.add(item["agentId"])


def _turns(results):
    """各 result の num_turns の合計。result が無いか 1 つでも欠ければ測れないので None。"""
    turns = [r.get("num_turns") for r in results]
    if not turns or not all(isinstance(t, int) and not isinstance(t, bool) and t >= 0 for t in turns):
        return None
    return sum(turns)


def _tokens(last):
    """最後の result の modelUsage の合計。欠けたモデル・キーがあれば None（手前の result で補わない）。"""
    usage = (last or {}).get("modelUsage")
    if not isinstance(usage, dict) or not usage:
        return None
    values = [u.get(k) if isinstance(u, dict) else None for u in usage.values() for k in TOKEN_KEYS]
    if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in values):
        return None
    return sum(values)


def measure_log(log_path, seconds_path):
    """1 回分の l<i> と t<i> から計測値を返す。結果が無ければ finished false、測れない値は null。"""
    agents, tasks, results = set(), set(), []
    for o in _lines(log_path):
        if o.get("type") == "system":
            _agents(o, agents)
        elif o.get("type") == "assistant":
            for b in (o.get("message") or {}).get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") in ("Task", "Agent"):
                    tasks.add(b.get("id"))
        elif o.get("type") == "result":
            results.append(o)
    seconds = float(seconds_path.read_text()) if seconds_path.exists() else None
    last = results[-1] if results else None
    finished = bool(last) and last.get("subtype") == "success" and not last.get("is_error")
    usage = (last or {}).get("modelUsage")
    bases = {u.get("costBasis") for u in usage.values() if isinstance(u, dict)} if isinstance(usage, dict) else set()
    return {
        "finished": finished,
        "result_subtype": last.get("subtype") if last else None,
        "launches": 1 + len(agents) + len(tasks),
        # 親の num_turns。通知で再開した回は result が複数あり、各 result の値を足す。
        "iterations": _turns(results),
        "seconds": seconds,
        # modelUsage は session の累積なので最後の result だけを全モデルで足す。
        "tokens": _tokens(last),
        # 実費は分からない。total_cost_usd は costBasis が list の参考定価として別に置く。
        "cost_usd": None,
        "list_cost_usd": last.get("total_cost_usd") if last and bases == {"list"} else None,
    }


def measure(out_dir, dest):
    if not dest.is_dir() or any(dest.iterdir()):
        raise SystemExit("保存dir は既存の空ディレクトリにする")
    key, measures = {}, {}
    for i, (version, case, trial) in enumerate(SCHEDULE):
        log = out_dir / f"l{i}"
        if not log.exists():
            raise SystemExit(f"l{i} が無い")
        if not (out_dir / f"t{i}").exists():
            raise SystemExit(f"t{i} が無い（回 {i} は実行中）")
        rid = secrets.token_hex(4)
        while rid in key:
            rid = secrets.token_hex(4)
        key[rid] = {"run": i, "version": version, "case": case, "trial": trial}
        measures[rid] = measure_log(log, out_dir / f"t{i}")
    # 回順に並ぶと版が分かるので、評価者へ渡す雛形はランダムな id の順にする。
    grades = {rid: dict.fromkeys(GRADE_KEYS) for rid in sorted(key)}
    for name, data in (("key", key), ("measures", measures), ("grades", grades)):
        (dest / f"{name}.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def join(key, measures, grades):
    """score.py の行と、結べなかった理由の一覧を返す。理由があれば行は使わない。"""
    rows, errors = [], []
    for rid in sorted(key):
        m, g = measures.get(rid), grades.get(rid)
        if m is None or not isinstance(g, dict):
            errors.append(f"{rid}: 計測か採点が無い")
            continue
        if g.get("status") is None or g.get("artifact") is None:
            errors.append(f"{rid}: status と artifact は評価者が書く")
            continue
        if m["seconds"] is None:
            errors.append(f"{rid}: 秒が無い回は実行中")
            continue
        missing = [f for f in ("iterations", "tokens") if m[f] is None]
        if g["status"] == "done" and (not m["finished"] or missing):
            errors.append(f"{rid}: 結果の無い・失敗した・測れない {missing} 回を done にしない")
            continue
        # 未完了の回は測れない値を null のまま渡し、分母に残す。
        k = key[rid]
        rows.append({"id": rid, "version": k["version"], "case": k["case"], "trial": k["trial"],
                     "launches": m["launches"], "iterations": m["iterations"],
                     "seconds": m["seconds"], "tokens": m["tokens"], "cost_usd": m["cost_usd"],
                     "list_cost_usd": m["list_cost_usd"],
                     "status": g["status"], "artifact": g["artifact"], "major": g.get("major")})
    return rows, errors


def main(argv):
    if len(argv) == 4 and argv[1] == "measure":
        measure(Path(argv[2]), Path(argv[3]))
        return 0
    if len(argv) == 3 and argv[1] == "join":
        d = Path(argv[2])
        load = lambda n: json.loads((d / f"{n}.json").read_text(encoding="utf-8"))
        rows, errors = join(load("key"), load("measures"), load("grades"))
        if errors:
            print("\n".join(errors), file=sys.stderr)
            return 1
        json.dump(rows, sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
