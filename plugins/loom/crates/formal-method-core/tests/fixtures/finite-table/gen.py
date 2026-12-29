"""#530 の合成例を作る。表（遷移の一覧）から model.json と 3 つの query を書き出す。

query は「前提 ∧ ¬性質」で、期待は unsat。有限の入力 n（ASM-1）は exists で閉じ、
到達は状態数 - 1 段の不動点の展開で表す（有限の表では全ての到達を尽くす）。
使い方: python3 gen.py [出力先]（既定はこのファイルのあるディレクトリ）。
"""
import json, os, re, sys
root = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))
STATES = ["Idle", "Running", "Paused", "Held", "Done"]
EVENTS = ["start", "pause", "resume", "finish", "hold", "release"]
K = len(STATES) - 1
LO, HI = 0, 2
FORBIDDEN = ("Done", "start")

def variant(name):
    t = [
        ("T1", "Idle", "start", "Running", "true", ["REQ-1"]),
        ("T2", "Running", "pause", "Paused", "true", ["REQ-2"]),
        ("T3", "Paused", "resume", "Running", "true", ["REQ-2"]),
        ("T4", "Running", "finish", "Done", "(>= n 1)", ["REQ-3"]),
    ]
    if name == "flawed":
        t += [("T5", "Running", "finish", "Paused", "(>= n 0)", ["REQ-4"]),
              ("T6", "Held", "release", "Running", "true", ["REQ-5"]),
              ("T7", "Done", "start", "Running", "true", ["REQ-1"])]
    else:
        t += [("T5", "Running", "finish", "Paused", "(= n 0)", ["REQ-4"]),
              ("T6", "Held", "release", "Running", "true", ["REQ-5"]),
              ("T8", "Paused", "hold", "Held", "true", ["REQ-5"])]
    return t

def en_defs(trs):
    out = [f"(declare-const e_{t[0]} Bool)\n" for t in trs]
    asserts = []
    for tid, f, e, to, g, _ in trs:
        body = "true" if g == "true" else f"(exists ((n Int)) (and (<= {LO} n) (<= n {HI}) {g}))"
        asserts.append(f"(assert (! (= e_{tid} {body}) :named enabled_{tid}))\n")
    return "".join(out), asserts

def reach_defs():
    decl = "".join(f"(declare-const r{i}_{s} Bool)\n" for i in range(K + 1) for s in STATES)
    return decl

def reach_asserts(trs):
    a = []
    init = " ".join(f"(= r0_{s} {'true' if s == 'Idle' else 'false'})" for s in STATES)
    a.append(f"(assert (! (and {init}) :named initial))\n")
    for i in range(K):
        parts = []
        for s in STATES:
            ins = [f"(and r{i}_{f} e_{tid})" for tid, f, e, to, g, _ in trs if to == s]
            rhs = f"(or r{i}_{s} {' '.join(ins)})" if ins else f"r{i}_{s}"
            parts.append(f"(= r{i+1}_{s} {rhs})")
        a.append(f"(assert (! (and {' '.join(parts)}) :named step{i+1}))\n")
    return a

def cells(trs):
    seen = []
    for tid, f, e, to, g, _ in trs:
        if (f, e) not in seen:
            seen.append((f, e))
    return seen

def q_reach(trs):
    d1, en = en_defs(trs)
    body = d1 + reach_defs() + "".join(en) + "".join(reach_asserts(trs))
    conj = []
    for f, e in cells(trs):
        en_cell = " ".join(f"e_{tid}" for tid, ff, ee, *_ in trs if (ff, ee) == (f, e))
        conj.append(f"(and r{K}_{f} (or {en_cell} false))")
    body += f"(assert (! (not (and {' '.join(conj)})) :named goal))\n(check-sat)\n"
    return body

def q_unique(trs):
    body = "(declare-const n Int)\n"
    pairs = []
    for f, e in cells(trs):
        ts = [x for x in trs if (x[1], x[2]) == (f, e)]
        for i in range(len(ts)):
            for j in range(i + 1, len(ts)):
                if ts[i][3] != ts[j][3]:
                    pairs.append((ts[i], ts[j]))
    used = sorted({x[0]: x for p in pairs for x in p}.values())
    for x in used:
        body += f"(declare-const g_{x[0]} Bool)\n"
    body += f"(assert (! (and (<= {LO} n) (<= n {HI})) :named asm1))\n"
    for x in used:
        body += f"(assert (! (= g_{x[0]} {x[4]}) :named guard_{x[0]}))\n"
    goal = " ".join(f"(and g_{a[0]} g_{b[0]})" for a, b in pairs)
    body += f"(assert (! (or {goal} false) :named goal))\n(check-sat)\n"
    return body, used

def q_forbid(trs, forbidden):
    state, event = forbidden
    d1, en = en_defs(trs)
    body = d1 + reach_defs() + f"(declare-const fire_{state}_{event} Bool)\n" + "".join(en) + "".join(reach_asserts(trs))
    hit = [f"e_{tid}" for tid, f, e, *_ in trs if (f, e) == forbidden]
    body += f"(assert (! (= fire_{state}_{event} (or {' '.join(hit)} false)) :named table_{state}_{event}))\n"
    body += f"(assert (! (and r{K}_{state} fire_{state}_{event}) :named goal))\n(check-sat)\n"
    return body

for name in ["flawed", "fixed"]:
    trs = variant(name)
    d = os.path.join(root, name)
    os.makedirs(os.path.join(d, "q"), exist_ok=True)
    reach = q_reach(trs); uniq, used = q_unique(trs); forb = q_forbid(trs, FORBIDDEN)
    for fn, txt in [("reach.smt2", reach), ("unique.smt2", uniq), ("forbid.smt2", forb)]:
        open(os.path.join(d, "q", fn), "w").write(txt)
    def names(txt):
        return re.findall(r":named (\S+?)\)", txt)
    def clauses(txt, premise=()):
        return [{"name": n, "role": "goal" if n == "goal" else ("premise" if n in premise else "rule")} for n in names(txt)]
    model = {
        "model_id": f"table-{name}",
        "formalism": "smt-lib",
        "states": [], "events": [], "transitions": [],
        "queries": [f"q/{name}/reach.smt2", f"q/{name}/unique.smt2", f"q/{name}/forbid.smt2"],
        "state_machine": {
            "states": STATES, "events": EVENTS, "initial": "Idle",
            "variables": [], "inputs": [{"id": "n", "sort": "Int"}],
            "transitions": [{"id": tid, "from": f, "to": to, "event": e, "guard": g, "updates": [], "source_ids": src}
                            for tid, f, e, to, g, src in trs],
            "forbidden": [{"from": FORBIDDEN[0], "event": FORBIDDEN[1], "source_ids": ["REQ-6"]}],
            "uncovered": [],
        },
        "properties": [
            {"id": "reach", "inventory_property_ids": ["REQ-1", "REQ-2", "REQ-3", "REQ-4", "REQ-5"],
             "query_ref": f"q/{name}/reach.smt2", "clauses": clauses(reach),
             "assurance": "範囲を限った検査", "scope_variables": ["n"]},
            {"id": "unique", "inventory_property_ids": ["REQ-3", "REQ-4"],
             "query_ref": f"q/{name}/unique.smt2", "clauses": clauses(uniq, premise=("asm1",)),
             "assurance": "範囲を限った検査", "scope_variables": ["n"]},
            {"id": "forbid", "inventory_property_ids": ["REQ-6"],
             "query_ref": f"q/{name}/forbid.smt2", "clauses": clauses(forb),
             "assurance": "範囲を限った検査", "scope_variables": ["n"]},
        ],
    }
    json.dump(model, open(os.path.join(d, "model.json"), "w"), ensure_ascii=False, indent=2)
    open(os.path.join(d, "model.json"), "a").write("\n")
