"""問いを一度に聞くための doc_check の検査のテスト（#392 の設計 A1〜A3）。

1. conflicts は回答の当たった問いを片側 a にし、ほかの回答の当たった問いと決定（覆されたものを除く）を他側 b にした組（kind: answer）を出す。
   触れるものは問いの targets と選んだ候補（decision_text が value の候補）の flow_refs、決定の targets で、要素の id と label を同じものとみなす。
   組の裁定・answered_by・回答待ちの問いはどちらの側にも入らない。小さな範囲の全数で照らす
2. question（answer なし・あり）は targets が無ければ put が拒む
3. 候補の flow_refs は状態機械の遷移（T-）も指せる
4. questions は候補の follow_up（{issue, settled} か {issue, asked}）を検査し、questions.md の候補の行に issue を添える
5. answered_by の evidence は回答のファイルの行か input.md の行を引く
"""

import itertools
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from doc_check_client import run_worker  # noqa: E402
from test_doc_check_workspace import FIXTURE, stdout_body  # noqa: E402

QUESTION = {"header": "h", "text": "どうしますか", "searched": "依頼文の該当の工程"}


def _run(ws, mode, *args, stdin=None):
    extra = ["--token", "t1"] if mode in ("put", "del") else []
    return run_worker(ws, mode, [*args, *extra], stdin=stdin)


def _ok(ws, mode, *args, stdin=None):
    r = _run(ws, mode, *args, stdin=stdin)
    if r.returncode != 0:
        raise AssertionError(r.stderr)
    return stdout_body(r.stdout)


def _put(ws, rows):
    return _ok(ws, "put", "--ledger", "resolutions", stdin={"resolutions": rows})


def option(label, text, refs=(), follow_up=()):
    return {"label": label, "description": f"{text}。", "flow_effect": f"{label} を選ぶと流れが変わる", "decision_text": text, "flow_refs": list(refs), "follow_up": list(follow_up)}


def question(id_, about, targets, options, **kw):
    row = {"id": id_, "about": about, "ruling": "question", "question": QUESTION, "options": options, "targets": targets,
           "why": "依頼文は結果を返すと定めるが、選べる既定が無く、誤ると出力経路の作り直しになるので依頼者に聞く。"}
    row.update(kw)
    return row


class _W(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Path(self._tmp.name) / "W"
        shutil.copytree(FIXTURE, self.ws)
        self.cite = [{"file": str(self.ws / "input.md"), "line": 1, "quote": "結果を返す"}]


# 全数の範囲: RS-001（targets 承認 = F-002 の label）と RS-002（targets 結果 = F-003 の label）。候補 B は相手の要素を flow_refs に持つ。
# RS-003 は回答待ちの問い、RS-004 は answered_by、RS-005 は組 D-001|D-002 の裁定で、どれも承認に触れるが組にならない。
Q_OPTIONS = {
    "RS-001": [option("案A", "承認は人が行う"), option("案B", "結果を返してから承認する", ["F-003"])],
    "RS-002": [option("案A", "結果は画面で返す"), option("案B", "結果は承認の後に返す", ["F-002"])],
}
TOUCH = {"RS-001": {"F-002"}, "RS-002": {"F-003"}}
OPT_TOUCH = {("RS-001", "案B"): {"F-003"}, ("RS-002", "案B"): {"F-002"}}
D_TOUCH = {"D-001": {"F-002", "承認の主体"}, "D-002": {"承認の主体"}}


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class AnswerPairs(_W):
    def setUp(self):
        super().setUp()
        (self.ws / "answers").mkdir()
        (self.ws / "answers" / "g0.md").write_text("承認は人が行うと前に答えた\n")
        prior = [{"file": str(self.ws / "answers" / "g0.md"), "line": 1, "quote": "承認は人が行う"}]
        _put(self.ws, [
            question("RS-001", {"open": "O-001"}, ["承認"], Q_OPTIONS["RS-001"], evidence=self.cite),
            question("RS-002", {"tbd": "TBD-RAUTH-001"}, ["結果"], Q_OPTIONS["RS-002"], evidence=self.cite),
            question("RS-003", {"tbd": "TBD-RAUTH-002"}, ["承認"], Q_OPTIONS["RS-001"], evidence=self.cite),
            {"id": "RS-004", "about": {"finding": "r1-cd-all-001"}, "ruling": "answered_by", "value": "承認は人が行う", "why": "前の回答", "evidence": prior, "targets": ["承認"]},
            {"id": "RS-005", "about": {"pair": ["D-001", "D-002"]}, "ruling": "internal", "value": "両立する", "why": "承認の主体と回数は別の軸", "targets": ["承認", "承認の主体"]},
        ])
        self.base = Path(self._tmp.name) / "base"
        shutil.copytree(self.ws, self.base)

    def _answer(self, chosen):
        """chosen: { RS-ID: 候補の label }。回答のファイルを書き、候補の decision_text を value に当てる（resolver.md の「回答の反映」）。"""
        lines = [f"{id_}: {label}" for id_, label in sorted(chosen.items())]
        (self.ws / "answers" / "g1.md").write_text("\n".join(lines) + "\n")
        rows = []
        for id_, label in sorted(chosen.items()):
            text = next(o["decision_text"] for o in Q_OPTIONS[id_] if o["label"] == label)
            rows.append({"id": id_, "value": text, "answer": {"path": "answers/g1.md", "quote": f"{id_}: {label}"}})
        if rows:
            _put(self.ws, rows)

    def _supersede(self, id_):
        _put(self.ws, [{"id": "RS-006", "about": {"finding": "r1-cd-all-002"}, "ruling": "internal", "value": "承認は不要", "why": "w", "supersedes": id_}])

    def _answer_pairs(self):
        out = _ok(self.ws, "conflicts")
        body = json.loads((self.ws / "checks" / "conflicts.json").read_text())
        got = {"pair:" + "|".join(sorted([p["a"], p["b"]])) for p in body["pairs"] if p["kind"] == "answer"}
        self.assertLessEqual(got, set(out["pair_keys"]), "answer の組も pair_keys に出す")
        return got

    @staticmethod
    def _expected(chosen, superseded):
        touch = {id_: TOUCH[id_] | OPT_TOUCH.get((id_, label), set()) for id_, label in chosen.items()}
        b_side = {**touch, **{d: t for d, t in D_TOUCH.items() if d not in superseded}}
        return {"pair:" + "|".join(sorted([a, b])) for a in touch for b in b_side if b != a and touch[a] & b_side[b]}

    def test_回答と決定の組の全数(self):
        choices = [None, "案A", "案B"]
        for c1, c2, sup in itertools.product(choices, choices, (False, True)):
            chosen = {k: v for k, v in (("RS-001", c1), ("RS-002", c2)) if v}
            with self.subTest(chosen=chosen, superseded_D001=sup):
                shutil.rmtree(self.ws)
                shutil.copytree(self.base, self.ws)
                self._answer(chosen)
                if sup:
                    self._supersede("D-001")
                self.assertEqual(self._answer_pairs(), self._expected(chosen, {"D-001"} if sup else set()))

    def test_回答どうしの組は1つで回答と決定の組はlabelでも当たる(self):
        self._answer({"RS-001": "案B", "RS-002": "案A"})
        self.assertEqual(self._answer_pairs(), {"pair:RS-001|RS-002", "pair:D-001|RS-001"})

    def test_組の裁定とanswered_byと回答待ちの問いは組にしない(self):
        self._answer({"RS-001": "案A"})
        got = self._answer_pairs()
        self.assertEqual(got, {"pair:D-001|RS-001"})
        for other in ("RS-003", "RS-004", "RS-005"):
            self.assertFalse([k for k in got if other in k], other)

    def test_回答が当たった組の裁定の問いはどちらの側の組にもならない(self):
        # #392 追補 F2: 組（D-002|F-002）を裁定した問いに回答が当たっても、組の裁定は組にしない。入れると裁定のたびに組が増え、輪が閉じない。
        _put(self.ws, [question("RS-007", {"pair": ["D-002", "F-002"]}, ["承認"], Q_OPTIONS["RS-001"], evidence=self.cite)])
        self._answer({"RS-001": "案A"})
        (self.ws / "answers" / "g1.md").write_text("RS-001: 案A\nRS-007: 案A\n")
        _put(self.ws, [{"id": "RS-007", "value": "承認は人が行う", "answer": {"path": "answers/g1.md", "quote": "RS-007: 案A"}}])
        got = self._answer_pairs()
        self.assertEqual(got, {"pair:D-001|RS-001"})
        self.assertFalse([k for k in got if "RS-007" in k])

    def test_回答が無ければanswerの組は無い(self):
        self.assertEqual(self._answer_pairs(), set())


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class QuestionShape(_W):
    def _put_run(self, rows):
        return _run(self.ws, "put", "--ledger", "resolutions", stdin={"resolutions": rows})

    def test_問いはtargetsが無ければputが拒む(self):
        q = question("RS-001", {"open": "O-001"}, ["承認"], Q_OPTIONS["RS-001"], evidence=self.cite)
        del q["targets"]
        r = self._put_run([q])
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("targets", r.stderr)
        self.assertFalse((self.ws / "resolutions.json").exists())
        _put(self.ws, [{**q, "targets": ["承認"]}])

    def test_回答の当たった問いもtargetsが無ければputが拒む(self):
        (self.ws / "answers").mkdir()
        (self.ws / "answers" / "g1.md").write_text("RS-001: 案A\n")
        q = question("RS-001", {"open": "O-001"}, ["承認"], Q_OPTIONS["RS-001"], evidence=self.cite,
                     value="承認は人が行う", answer={"path": "answers/g1.md", "quote": "RS-001: 案A"})
        del q["targets"]
        r = self._put_run([q])
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("targets", r.stderr)

    def test_候補のflow_refsは状態機械の遷移を指せる(self):
        _ok(self.ws, "put", "--ledger", "flow", stdin={
            "machines": [{"id": "M-001", "label": "承認の状態"}],
            "states": [{"name": "待ち", "machine": "M-001", "initial": True}, {"name": "済み", "machine": "M-001", "terminal": True}],
            "events": [{"name": "承認する", "machine": "M-001"}],
            "transitions": [{"id": "T-001", "machine": "M-001", "state": "待ち", "event": "承認する", "to": "済み"}],
        })
        opts = [option("案A", "承認は人が行う", ["T-001"]), option("案B", "承認しない", ["F-002"])]
        _put(self.ws, [question("RS-001", {"open": "O-001"}, ["承認"], opts, evidence=self.cite)])
        out = _ok(self.ws, "questions", "--ids", "RS-001", "--check")
        self.assertEqual(out["findings"], 0, out["bad"])
        bad = self._put_run([question("RS-001", {"open": "O-001"}, ["承認"], [option("案A", "a", ["T-999"]), opts[1]], evidence=self.cite)])
        self.assertEqual(bad.returncode, 1, "無い遷移は今どおり拒む")


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class FollowUp(_W):
    """候補の follow_up: 選んだら新しく決める論点（issue）と、候補の文で決めた文（settled）か同じゲートで聞く問い（asked）。"""

    SETTLED = "待ち中の停止は取り消す"

    def _q(self, id_, about, follow_a, follow_b=()):
        opts = [
            {**option("案A", f"停止の表は今のままにし、{self.SETTLED}"), "follow_up": list(follow_a)},
            {**option("案B", "停止の表を作り直す"), "follow_up": list(follow_b)},
        ]
        return question(id_, about, ["承認"], opts, evidence=self.cite)

    def _check(self, rows, ids):
        _put(self.ws, rows)
        return _ok(self.ws, "questions", "--ids", ",".join(ids), "--check")

    def test_形の合格と不合格(self):
        ok_settled = [{"issue": "待ち中の停止の扱い", "settled": self.SETTLED}]
        cases = {
            "続きが無い": ([], True),
            "settled が候補の文と説明の両方に逐語": (ok_settled, True),
            "asked が同じ束の回答待ちの問い": ([{"issue": "待ち中の停止の扱い", "asked": "RS-002"}], True),
            "settled が候補の文に無い": ([{"issue": "i", "settled": "表を捨てる"}], False),
            "asked が同じ束に無い": ([{"issue": "i", "asked": "RS-009"}], False),
            "settled と asked の両方": ([{"issue": "i", "settled": self.SETTLED, "asked": "RS-002"}], False),
            "どちらも無い": ([{"issue": "i"}], False),
            "issue が無い": ([{"settled": self.SETTLED}], False),
            # 鍵があるのに空でない文字列でない値は、もう片方が正しくても形の不合格（描画が「null」「」を出さない）。
            "settled が null で asked がある": ([{"issue": "i", "settled": None, "asked": "RS-002"}], False),
            "settled が空文字で asked がある": ([{"issue": "i", "settled": "", "asked": "RS-002"}], False),
            "asked が null で settled がある": ([{"issue": "i", "settled": self.SETTLED, "asked": None}], False),
            "asked が文字列でない": ([{"issue": "i", "asked": 2}], False),
        }
        for name, (follow, good) in cases.items():
            with self.subTest(name):
                shutil.rmtree(self.ws)
                shutil.copytree(FIXTURE, self.ws)
                rows = [self._q("RS-001", {"open": "O-001"}, follow), self._q("RS-002", {"tbd": "TBD-RAUTH-001"}, [])]
                out = self._check(rows, ["RS-001", "RS-002"])
                self.assertEqual(out["findings"] == 0, good, out["bad"])
                if not good:
                    self.assertEqual(out["bad_ids"], ["RS-001"])

    def test_askedは束にあるか決まっていれば合格で束に無い回答待ちと無いIDは不合格(self):
        # #392 追補 2 の F4': 目的は続きを後から別の問いで出さないこと。asked の指す問いが後で決まった（decidable・組の裁定・変換）なら
        # 続きの論点は決まっているので、照らす時点によらず合格にする。束（--ids。--check ではその時点の回答待ちとの和）に無い回答待ちと、無い ID は落とす。
        rows = [self._q("RS-001", {"open": "O-001"}, [{"issue": "待ち中の停止の扱い", "asked": "RS-002"}]), self._q("RS-002", {"tbd": "TBD-RAUTH-001"}, [])]
        out = self._check(rows, ["RS-001"])
        self.assertEqual(out["findings"], 0, out["bad"])
        self.assertEqual(_run(self.ws, "questions", "--ids", "RS-001").returncode, 1, "導出は束に無い回答待ちの問いを受けない")
        self.assertEqual(_ok(self.ws, "questions", "--ids", "RS-001,RS-002")["questions"], 2)
        # RS-002 が決まれば（回答待ちでない）、導出も --check も通る（MF1・MF2 の筋: 照らした後に回答待ちが減る）。
        _put(self.ws, [{"id": "RS-002", "ruling": "internal", "value": "v", "why": "w", "question": None, "options": None}])
        self.assertEqual(_ok(self.ws, "questions", "--ids", "RS-001", "--check")["findings"], 0)
        self.assertEqual(_run(self.ws, "questions", "--ids", "RS-001").returncode, 0, "導出（--check なし）も通る")
        # 無い ID は落とす。
        _put(self.ws, [self._q("RS-001", {"open": "O-001"}, [{"issue": "i", "asked": "RS-099"}])])
        self.assertEqual(_ok(self.ws, "questions", "--ids", "RS-001", "--check")["bad_ids"], ["RS-001"])
        self.assertEqual(_run(self.ws, "questions", "--ids", "RS-001").returncode, 1)

    def test_照らした後にaskedの問いが決まっても導出は通り行は指す問いの状態で書く(self):
        # #392 追補 2 の MF1・MF2: run の外の導出（--check なし）は、返り値の question_ids（回答待ちの全件）で照らす。--check の後に asked の
        # 指す問いが回答待ちから外れても（decidable で裁定に決まる・上限で保留に変わる）、続きの論点は束で聞かずに済んでいるので通す。
        # questions.md の行は、指す問いが束にあれば「聞く」、裁定で決まっていれば「決めた」、保留なら「保留」と書く。
        follow = [{"issue": "待ち中の停止の扱い", "asked": "RS-002"}]
        held = {"id": "RS-002", "ruling": "hold", "value": None, "why": "上限に達した", "question": None, "options": None, "hold": {"rule": "r", "issue_draft": "d", "item_ids": []}}
        decided = {"id": "RS-002", "ruling": "internal", "value": "v", "why": "依頼文が決めている", "question": None, "options": None}
        cases = {
            # 同じゲートの束（question_ids）に RS-002 がある。
            "束にある": (None, ["RS-001", "RS-002"], "待ち中の停止の扱い → RS-002 で聞く"),
            # MF1: ゲートの前の差し戻しで RS-002 が decidable により裁定に決まり、ゲートの question_ids から外れた。
            "照らした後に裁定で決まった（ゲート）": (decided, ["RS-001"], "待ち中の停止の扱い → RS-002 で決めた"),
            # MF2: specOnly の run で、照らした後に RS-002 が保留に変わり、upstream_gap の question_ids（回答待ちの全件）から外れた。
            "照らした後に保留に変わった（upstream_gap）": (held, ["RS-001"], "待ち中の停止の扱い → RS-002 は保留"),
        }
        for name, (later, ids, line) in cases.items():
            with self.subTest(name):
                shutil.rmtree(self.ws)
                shutil.copytree(FIXTURE, self.ws)
                self.assertEqual(self._check([self._q("RS-001", {"open": "O-001"}, follow), self._q("RS-002", {"tbd": "TBD-RAUTH-001"}, [])], ["RS-001", "RS-002"])["findings"], 0)
                if later:
                    _put(self.ws, [later])
                r = _run(self.ws, "questions", "--ids", ",".join(ids))
                self.assertEqual(r.returncode, 0, r.stderr)
                md = (self.ws / "questions.md").read_text()
                self.assertIn(line, md)
                self.assertEqual(sum(x in md for x in ("RS-002 で聞く", "RS-002 で決めた", "RS-002 は保留")), 1)

    def test_settledは説明にも逐語で要る(self):
        opts = [
            {**option("案A", f"停止の表は今のままにし、{self.SETTLED}"), "description": "停止の表は今のままにする。", "follow_up": [{"issue": "待ち中の停止の扱い", "settled": self.SETTLED}]},
            option("案B", "停止の表を作り直す"),
        ]
        out = self._check([question("RS-001", {"open": "O-001"}, ["承認"], opts, evidence=self.cite)], ["RS-001"])
        self.assertEqual(out["bad_ids"], ["RS-001"])

    def test_follow_upの欄が無い候補は不合格(self):
        opts = [option("案A", "承認は人が行う"), option("案B", "承認しない")]
        del opts[0]["follow_up"]
        out = self._check([question("RS-001", {"open": "O-001"}, ["承認"], opts, evidence=self.cite)], ["RS-001"])
        self.assertEqual(out["bad_ids"], ["RS-001"])

    def test_導出も形の不合格では何も書かない(self):
        _put(self.ws, [self._q("RS-001", {"open": "O-001"}, [{"issue": "i"}])])
        r = _run(self.ws, "questions", "--ids", "RS-001")
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertFalse((self.ws / "questions.md").exists())

    def test_questions_mdの候補の行にissueを添える(self):
        _put(self.ws, [self._q("RS-001", {"open": "O-001"}, [{"issue": "待ち中の停止の扱い", "settled": self.SETTLED}])])
        _ok(self.ws, "questions", "--ids", "RS-001")
        md = (self.ws / "questions.md").read_text()
        line = next(l for l in md.split("\n") if "**案A**" in l)
        self.assertIn("待ち中の停止の扱い", line)


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class AnsweredByFromRequest(_W):
    """answered_by は依頼者の言葉（依頼文の目標・回答）で値が決まる論点。evidence は回答のファイルの行か input.md の行。"""

    ROW = {"id": "RS-001", "about": {"open": "O-001"}, "ruling": "answered_by", "value": "結果を返す", "why": "依頼文が結果を返すと定め、ほかの候補は依頼文と矛盾する"}

    def test_input_mdの行を引くanswered_byを受け取る(self):
        _put(self.ws, [{**self.ROW, "evidence": self.cite}])
        self.assertEqual(json.loads((self.ws / "resolutions.json").read_text())["resolutions"][0]["ruling"], "answered_by")

    def test_依頼者の言葉でないファイルだけを引くanswered_byは拒む(self):
        other = Path(self._tmp.name) / "note.md"
        other.write_text("結果を返す\n")
        r = _run(self.ws, "put", "--ledger", "resolutions", stdin={"resolutions": [{**self.ROW, "evidence": [{"file": str(other), "line": 1, "quote": "結果を返す"}]}]})
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("answered_by の evidence", r.stderr)


if __name__ == "__main__":
    unittest.main()
