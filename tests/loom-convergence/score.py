"""#443 の実モデル比較の採点結果を検査して集計する。

入力は採点を結んだ 18 行の JSON 配列。値は推定しない。欠測は cost_usd・list_cost_usd の null、
done でない回の iterations・tokens の null（記録から測れない）、成果物が無い回（artifact false）の
major の null（採点不能）だけを認める。欠測を 0 にせず、合計は既知の値と欠測数を併記する。
"""

import json
import math
import sys

VERSIONS = ("old", "new")
CASES = ("F-020", "reversal", "question")
TRIALS = (1, 2, 3)
# run_models.py の回の添字 i の割り当て。並びを変えると既存の記録 l<i> の版・ケースが変わる。
SCHEDULE = tuple((v, c, t) for t in TRIALS for c in CASES for v in VERSIONS)
MAX_LAUNCHES = 40
MAX_SECONDS = 60 * 60
MAX_INT = 10 ** 12
FIELDS = (
    "version", "case", "trial", "launches", "iterations", "seconds",
    "tokens", "cost_usd", "list_cost_usd", "status", "artifact", "major", "id",
)


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= MAX_INT


def _is_number(value):
    if _is_int(value):
        return True
    return isinstance(value, float) and math.isfinite(value) and abs(value) <= MAX_INT


def _in(value, allowed):
    """配列や辞書など hash できない値でも例外にせず照合する。"""
    return isinstance(value, (str, int)) and not isinstance(value, bool) and value in allowed


def validate(rows):
    """不正があれば理由の一覧を返す。空なら集計できる。"""
    if not isinstance(rows, list):
        return ["入力は JSON 配列にする"]
    errors = []
    keys, ids = set(), set()
    for i, row in enumerate(rows):
        where = f"行 {i}"
        if not isinstance(row, dict):
            errors.append(f"{where}: オブジェクトにする")
            continue
        missing = [f for f in FIELDS if f not in row]
        extra = sorted(set(row) - set(FIELDS))
        if missing:
            errors.append(f"{where}: 欄が無い {missing}")
            continue
        if extra:
            errors.append(f"{where}: 未知の欄 {extra}")
        valid_key = True
        if not _in(row["version"], VERSIONS):
            errors.append(f"{where}: version は {VERSIONS}")
            valid_key = False
        if not _in(row["case"], CASES):
            errors.append(f"{where}: case は {CASES}")
            valid_key = False
        if not _is_int(row["trial"]) or row["trial"] not in TRIALS:
            errors.append(f"{where}: trial は 1..3 の整数")
            valid_key = False
        if not _is_int(row["launches"]) or row["launches"] < 1:
            errors.append(f"{where}: launches は親を含む 1 以上の整数")
        for f in ("iterations", "tokens"):
            if row[f] is None and row["status"] != "done":
                continue
            if not _is_int(row[f]) or row[f] < 0:
                errors.append(f"{where}: {f} は非負整数（done でない回だけ null 可）")
        if not _is_number(row["seconds"]) or row["seconds"] < 0:
            errors.append(f"{where}: seconds は非負の数")
        for f in ("cost_usd", "list_cost_usd"):
            if row[f] is not None and (not _is_number(row[f]) or row[f] < 0):
                errors.append(f"{where}: {f} は非負の数か null")
        if not isinstance(row["status"], str) or not row["status"]:
            errors.append(f"{where}: status は空でない文字列")
        major = row["major"]
        if not isinstance(row["artifact"], bool):
            errors.append(f"{where}: artifact は真偽値")
        elif row["artifact"]:
            if not _is_int(major) or major < 0:
                errors.append(f"{where}: artifact が true なら major は非負整数")
        elif major is not None:
            errors.append(f"{where}: artifact が false なら major は null（採点不能）")
        if not isinstance(row["id"], str) or not row["id"]:
            errors.append(f"{where}: id は空でない文字列")
        elif row["id"] in ids:
            errors.append(f"{where}: id が重複 {row['id']}")
        else:
            ids.add(row["id"])
        if not valid_key:
            continue
        key = (row["version"], row["case"], row["trial"])
        if key in keys:
            errors.append(f"{where}: 組が重複 {key}")
        keys.add(key)
    expected = {(v, c, t) for v in VERSIONS for c in CASES for t in TRIALS}
    absent = sorted(expected - keys, key=str)
    if absent:
        errors.append(f"組が欠けている {absent}")
    return errors


def completed(row):
    """上限内で done に達した回だけを完了とする。超過は未完了として分母に残す。"""
    return (
        row["status"] == "done"
        and row["launches"] <= MAX_LAUNCHES
        and row["seconds"] <= MAX_SECONDS
    )


def succeeded(row):
    return completed(row) and row["artifact"] and row["major"] == 0


def _known(rows, field):
    known = [r[field] for r in rows if r[field] is not None]
    return {"sum": sum(known) if known else None, "missing": len(rows) - len(known)}


def _totals(rows):
    return {
        "success": sum(succeeded(r) for r in rows),
        "trials": len(rows),
        # 不出力の回は major を採点できない。0 件と誤認させないよう採点数を併記する。
        # 採点 0 回なら null。0 件の成功と区別する。
        "major": _known(rows, "major")["sum"],
        "scored": sum(r["major"] is not None for r in rows),
        "launches": sum(r["launches"] for r in rows),
        "iterations": _known(rows, "iterations"),
        "seconds": sum(r["seconds"] for r in rows),
        "tokens": _known(rows, "tokens"),
        "cost_usd": _known(rows, "cost_usd"),
        "list_cost_usd": _known(rows, "list_cost_usd"),
    }


def summarize(rows):
    errors = validate(rows)
    if errors:
        raise ValueError("\n".join(errors))
    result = {}
    for v in VERSIONS:
        mine = [r for r in rows if r["version"] == v]
        result[v] = {
            "cases": {c: _totals([r for r in mine if r["case"] == c]) for c in CASES},
            "overall": _totals(mine),
        }
    return result


def main(argv):
    if len(argv) != 2:
        print("usage: score.py <results.json>", file=sys.stderr)
        return 2
    try:
        with open(argv[1], encoding="utf-8") as f:
            rows = json.load(f)
    except (OSError, ValueError) as e:
        print(f"入力を読めない: {e}", file=sys.stderr)
        return 1
    errors = validate(rows)
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    json.dump(summarize(rows), sys.stdout, ensure_ascii=False, indent=2, sort_keys=True)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
