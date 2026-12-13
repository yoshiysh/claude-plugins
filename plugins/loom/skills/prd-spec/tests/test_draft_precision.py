"""#393（初稿の精度: 書く前に固める）の設計が doc_check・契約・役の深さに求める振る舞いのテスト。

設計（#393 の設計メモ）の節ごとに、静的に確かめられるものだけを置く。段の経路（workflow）は test_draft_precision_stages.py。

- §1 目的: doc_check plan が plan.purpose の形を検査し（PLAN_PURPOSE）、stdout に purpose を返す
- §2 事実: to-be の fact（PLAN_FACT_IN_TOBE）、survey の網羅（SURVEY_*）、subject の量（PLAN_SURVEY_SIZE）、
  conflicts が事実どうしを組にしない、put が fact の evidence を逐語で照合する
- §3 機械: doc_check flow の機械の検査（MACHINE_*）、--rulings の open_only、doc の状態表と機械の照合（STATE_MACHINE_*）、
  FIXERS_BY_CODE が MACHINE_* を持つ
- §5 writer の自己点検: contract の節（着手できるかの表・機械の形）と CONTRACT_PARTS の上限
- §6 深さ: ROLE_OPTS の不変条件
- §7 量: 1 単位 1 文書（PLAN_UNIT_SIZE）
- §8 to-be の measured: subject の下だけを引く measured の put を拒否する

設計で未指定のため仮定した名前（実装はこれに合わせる）:
- 機械の指摘の符号: 「状態 × イベント」の欠け MACHINE_GAP、ガードの欠け MACHINE_GUARD_GAP、ガードの重なり MACHINE_GUARD_OVERLAP、
  初期状態の数 MACHINE_INITIAL、名前の重複 MACHINE_DUP_NAME（MACHINE_MISSING・MACHINE_DOC・MACHINE_NOSOURCE は設計の名前）
- 指摘の ID の接頭辞: 符号の `_` を `-` にして `ST-` を付けたもの（既存の PLAN_* と同じ規則）。PLAN_PURPOSE → ST-PLAN-PURPOSE、
  PLAN_FACT_IN_TOBE → ST-PLAN-FACT-IN-TOBE、PLAN_SURVEY_SIZE → ST-PLAN-SURVEY-SIZE、PLAN_UNIT_SIZE → ST-PLAN-UNIT-SIZE、
  SURVEY_* → ST-SURVEY-、STATE_MACHINE_* → ST-STATE-MACHINE-（STATE_MACHINE_UNBOUND → ST-STATE-MACHINE-UNBOUND）
- doc_check survey の stdout: { findings: <件数>, path: 'checks/survey.json', … }。指摘は path のファイルの findings（id は ST-SURVEY-…）
- decisions.json の surveyed の path: 現物のファイルの絶対パス
- --rulings の open_only の機械の行: 遷移は { el: 'T-…', open: 'O-…' }、他は { el: '<配列>:<名前>', open: 'O-…' }（例 'states:待機'）
- 定数は doc_check.mjs から export する: MAX_SURVEY_FILES・MAX_UNIT_DOCS
- 遷移の when が無い行は、ガードに依らない（その「状態 × イベント」の全値に当たる）
- surveyed の行で decisions も none も無いもの・fact でない決定を指すものは、台帳の形の検査（readLedger が止める）ではなく
  survey の SURVEY_* の指摘にする

purpose の decision は、依頼文（input.md）の逐語を quote に持つ source: input の決定 D-020 を足して指す（設計 §1）。
"""

import json
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prd_script import PRD_PATH  # noqa: E402
from test_doc_check_workspace import _Workspace, _run, _put_run, _aspect_keys, stdout_body, FIXTURE  # noqa: E402
from test_ledger import _exported  # noqa: E402
from test_prd_pure import value  # noqa: E402
from test_prompt_budget import _role_opts  # noqa: E402

PRD = PRD_PATH.read_text(encoding="utf-8")

SPLIT_UNITS = [
    {"id": "U-1", "docs": ["requirements/auth"], "depends_on": []},
    {"id": "U-2", "docs": ["specifications/auth"], "depends_on": ["U-1"]},
]
TO_BE = {"mode": "to-be", "subject": []}
# PURPOSE_DECISION: 依頼文の逐語を quote に持つ source: input の決定（設計 §1 の purpose.decision）。
PURPOSE_DECISION = {"id": "D-020", "topic": "文書の目的", "value": "今の実装から文書を起こす", "why": "依頼文が書く対象を名指している",
                    "source": "input", "quote": "利用者がログインすると、承認を経て結果を返す。", "layer": "要求", "targets": ["文書の目的"]}
PD = PURPOSE_DECISION["id"]


def _ledger_text(value):
    """doc_check の台帳の正規形（ledgerText: キーを並べ替え、1 字下げ、末尾に改行）。put を通さずに前提の台帳を書くときに使う
    （今の put は新しい欄を拒否するので、テストの前提は直接書く。正規形でなければ readLedger が止める）。"""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=1) + "\n"


def _const(name):
    """doc_check.mjs が export する数の定数。無ければ None（import の失敗にしない）。"""
    got = _exported(f"typeof m.{name} === 'number' ? m.{name} : null")
    return got


class _Base(_Workspace):
    """fixture の W を、単位を 1 文書ずつに分け、domain をそろえ、purpose を持つ plan にした W（plan の指摘 0 件の基準）。"""

    def setUp(self):
        super().setUp()
        self.repo = Path(self._tmp.name) / "repo"
        (self.repo / "src").mkdir(parents=True)
        (self.repo / "src" / "run.py").write_text("SLOTS = 2\ndef start():\n    return 'running'\n", encoding="utf-8")
        (self.repo / "src" / "stop.py").write_text("def stop():\n    return 'done'\n", encoding="utf-8")
        self._write_decisions([])
        self._write_plan()

    def _write_plan(self, purpose=TO_BE, units=None, stateful=(), drop_purpose=False, fixed=()):
        plan = json.loads((FIXTURE / "plan.json").read_text(encoding="utf-8"))
        plan["domain"] = [{"aspect": k, "verdict": "非該当", "decision": "D-003"} for k in _aspect_keys()]
        plan["units"] = units if units is not None else SPLIT_UNITS
        for d in plan["docs"]:
            if d["key"] in stateful:
                d["stateful"] = True
            if d["key"] in fixed:
                d["fixed"] = True
        if not drop_purpose:
            plan["purpose"] = purpose
        (self.ws / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")

    def _ok(self, *args):
        r = _run(self.ws, *args)
        self.assertEqual(r.returncode, 0, r.stderr)
        return stdout_body(r.stdout)

    def _ids(self, out):
        return [f["id"] for f in json.loads((self.ws / out["path"]).read_text(encoding="utf-8"))["findings"]]

    def _plan_ids(self):
        return self._ids(self._ok("plan"))

    def _write_decisions(self, extra):
        data = json.loads((FIXTURE / "decisions.json").read_text(encoding="utf-8"))
        data["decisions"] += [PURPOSE_DECISION, *extra]
        (self.ws / "decisions.json").write_text(_ledger_text(data), encoding="utf-8")

    def _fact(self, did, file, line, quote, targets=("開始の可否",)):
        """設計 §2 の事実の決定（source: fact、evidence は現物の行の逐語）。"""
        return {"id": did, "topic": "現物の事実", "value": f"{Path(file).name} の {line} 行目が示す振る舞い", "why": f"{Path(file).name} を読み、{quote} から言える",
                "source": "fact", "layer": "要求", "targets": list(targets), "evidence": [{"file": str(file), "line": line, "end": line, "quote": quote}]}


def _starts(ids, prefix):
    return [i for i in ids if i.startswith(prefix)]


class LedgerHelper(_Base):
    """前提の台帳を直接書く _ledger_text が doc_check の正規形と同じであること（今の実装でも通る。helper の番人）。"""

    def test_直接書いた台帳を今のdoc_checkが読む(self):
        self._write_decisions([])
        flow = json.loads((FIXTURE / "flow.json").read_text(encoding="utf-8"))
        (self.ws / "flow.json").write_text(_ledger_text(flow), encoding="utf-8")
        for mode in ("conflicts", "flow"):
            with self.subTest(mode):
                self.assertEqual(_run(self.ws, mode).returncode, 0, mode)


class Purpose(_Base):
    """設計 §1: plan.purpose の形の検査（PLAN_PURPOSE）と stdout の purpose。"""

    def test_正しい目的は0件でstdoutにmodeとsubjectを返す(self):
        for purpose in (TO_BE, {"mode": "as-is", "subject": [str(self.repo / "src")], "decision": PD},
                        {"mode": "to-be", "subject": [str(self.repo / "src")], "decision": PD},
                        {"mode": "unset", "subject": [str(self.repo / "src")]}):
            with self.subTest(purpose=purpose):
                self._write_plan(purpose)
                out = self._ok("plan")
                self.assertEqual(self._ids(out), [])
                self.assertIn("purpose", out, "script は plan.json を読めないので、plan の stdout が purpose を運ぶ")
                self.assertEqual(out["purpose"], {"mode": purpose["mode"], "subject": purpose["subject"]})

    def test_形の崩れた目的はPLAN_PURPOSEを返す(self):
        src = str(self.repo / "src")
        cases = (
            ("mode が閉集合の外", {"mode": "maybe", "subject": []}),
            ("as-is の subject が空", {"mode": "as-is", "subject": [], "decision": PD}),
            ("as-is の decision が無い", {"mode": "as-is", "subject": [src]}),
            ("as-is の decision が実在しない", {"mode": "as-is", "subject": [src], "decision": "D-404"}),
            ("as-is の decision が source: input でない", {"mode": "as-is", "subject": [src], "decision": "D-002"}),
            ("subject のある to-be の decision が無い", {"mode": "to-be", "subject": [src]}),
            ("subject のある to-be の decision が source: input でない", {"mode": "to-be", "subject": [src], "decision": "D-003"}),
        )
        for name, purpose in cases:
            with self.subTest(name):
                self._write_plan(purpose)
                self.assertTrue(_starts(self._plan_ids(), "ST-PLAN-PURPOSE"), name)


class Facts(_Base):
    """設計 §2: 現物の事実（source: fact）の扱い。"""

    def test_to_beでfactの決定があればPLAN_FACT_IN_TOBE_as_isなら出ない(self):
        src = self.repo / "src"
        self._write_decisions([self._fact("D-010", src / "run.py", 1, "SLOTS = 2")])
        self._write_plan({"mode": "as-is", "subject": [str(src)], "decision": PD})
        self.assertEqual(_starts(self._plan_ids(), "ST-PLAN-FACT-IN-TOBE"), [], "as-is の事実は正しい")
        self._write_plan(TO_BE)
        self.assertTrue(_starts(self._plan_ids(), "ST-PLAN-FACT-IN-TOBE"))

    def test_subjectの要素の下のファイルがMAX_SURVEY_FILESを超えればPLAN_SURVEY_SIZE(self):
        limit = _const("MAX_SURVEY_FILES")
        self.assertIsInstance(limit, int, "MAX_SURVEY_FILES を doc_check.mjs から export する")
        big = self.repo / "big"
        big.mkdir()
        for i in range(limit + 1):
            (big / f"f{i:04}.py").write_text("x = 1\n", encoding="utf-8")
        self._write_plan({"mode": "as-is", "subject": [str(self.repo / "src")], "decision": PD})
        self.assertEqual(_starts(self._plan_ids(), "ST-PLAN-SURVEY-SIZE"), [])
        self._write_plan({"mode": "as-is", "subject": [str(big)], "decision": PD})
        self.assertTrue(_starts(self._plan_ids(), "ST-PLAN-SURVEY-SIZE"))

    def _surveyed(self, rows):
        data = json.loads((self.ws / "decisions.json").read_text(encoding="utf-8"))
        data["surveyed"] = rows
        (self.ws / "decisions.json").write_text(_ledger_text(data), encoding="utf-8")

    def test_surveyはsubjectの下の未調査のファイルを返し全部surveyedなら0件(self):
        src = self.repo / "src"
        (src / ".cache").mkdir()
        (src / ".cache" / "x.py").write_text("ignored = True\n", encoding="utf-8")
        self._write_plan({"mode": "as-is", "subject": [str(src)], "decision": PD})
        self._write_decisions([self._fact("D-010", src / "run.py", 1, "SLOTS = 2")])
        cases = (
            ("stop.py が surveyed に無い", [{"path": str(src / "run.py"), "decisions": ["D-010"]}], 1),
            ("stop.py が decisions も none も持たない", [{"path": str(src / "run.py"), "decisions": ["D-010"]}, {"path": str(src / "stop.py")}], 1),
            ("stop.py の decisions が fact でない決定を指す", [{"path": str(src / "run.py"), "decisions": ["D-010"]}, {"path": str(src / "stop.py"), "decisions": ["D-001"]}], 1),
            ("全部 surveyed（隠しディレクトリは数えない）", [{"path": str(src / "run.py"), "decisions": ["D-010"]}, {"path": str(src / "stop.py"), "none": "停止の関数だけで、外から見える振る舞いは run.py の事実に含まれる"}], 0),
        )
        for name, rows, n in cases:
            with self.subTest(name):
                self._surveyed(rows)
                r = _run(self.ws, "survey", "--subject", str(src))
                self.assertEqual(r.returncode, 0, r.stderr)
                out = stdout_body(r.stdout)
                self.assertEqual(out.get("findings"), n, out)
                ids = self._ids(out)
                self.assertEqual(len(ids), n)
                self.assertTrue(all(i.startswith("ST-SURVEY-") for i in ids), ids)

    def test_conflictsは事実どうしを組にせず事実と依頼文の決定は組にする(self):
        src = self.repo / "src"
        self._write_plan({"mode": "as-is", "subject": [str(src)], "decision": PD})
        self._write_decisions([
            self._fact("D-010", src / "run.py", 1, "SLOTS = 2", targets=("開始の可否",)),
            self._fact("D-011", src / "run.py", 3, "return 'running'", targets=("開始の可否",)),
            self._fact("D-012", src / "stop.py", 2, "return 'done'", targets=("承認の主体",)),
        ])
        out = self._ok("conflicts")
        keys = out["pair_keys"]
        self.assertNotIn("pair:D-010|D-011", keys, "事実どうしは組にしない")
        self.assertIn("pair:D-001|D-012", keys, "事実 × 依頼文の決定は組にする（意図と違う所を問う経路）")

    def test_putはfactのevidenceを現物の行と逐語で照合する(self):
        src = self.repo / "src"
        self._write_plan({"mode": "as-is", "subject": [str(src)], "decision": PD})
        wrong = self._fact("D-010", src / "run.py", 1, "SLOTS = 3")
        r = _put_run(self.ws, "decisions", {"decisions": [wrong]})
        self.assertNotEqual(r.returncode, 0, "現物に無い quote の事実は put で拒否する")
        right = self._fact("D-010", src / "run.py", 1, "SLOTS = 2")
        r = _put_run(self.ws, "decisions", {"decisions": [right]})
        self.assertEqual(r.returncode, 0, r.stderr)


# 設計 §3 の例に合わせた正しい機械（M-run）と、それと独立な 2 つ目の機械（M-slot）。どちらも初期状態は 1 つ。
def _machine_run():
    s = {"decision": PD}
    refuse = lambda tid, state, event: {"id": tid, "machine": "M-run", "state": state, "event": event, "to": state, "refuse": True, "source": s}
    return {
        "machines": [{"id": "M-run", "label": "run", "docs": ["specifications/auth"], "source": {"input": "ログイン"}}],
        "states": [
            {"name": "待機", "machine": "M-run", "definition": "開始の依頼を待つ", "initial": True, "terminal": False, "source": s},
            {"name": "実行中", "machine": "M-run", "definition": "処理している", "initial": False, "terminal": False, "source": s},
            {"name": "完了", "machine": "M-run", "definition": "結果を返した", "initial": False, "terminal": True, "source": s},
        ],
        "events": [
            {"name": "開始の依頼", "machine": "M-run", "definition": "利用者が開始を頼む", "source": s},
            {"name": "完了の通知", "machine": "M-run", "definition": "処理が終わる", "source": s},
        ],
        "guards": [{"name": "スロット", "machine": "M-run", "values": ["空きあり", "空きなし"], "source": {"decision": "D-002"}}],
        "transitions": [
            {"id": "T-001", "machine": "M-run", "state": "待機", "event": "開始の依頼", "when": {"スロット": "空きあり"}, "to": "実行中", "source": s},
            {"id": "T-002", "machine": "M-run", "state": "待機", "event": "開始の依頼", "when": {"スロット": "空きなし"}, "to": "待機", "refuse": True, "source": {"decision": "D-002"}},
            refuse("T-003", "待機", "完了の通知"),
            refuse("T-004", "実行中", "開始の依頼"),
            {"id": "T-005", "machine": "M-run", "state": "実行中", "event": "完了の通知", "to": "完了", "source": s},
            refuse("T-006", "完了", "開始の依頼"),
            refuse("T-007", "完了", "完了の通知"),
        ],
    }


def _machine_slot(free="空き"):
    s = {"decision": PD}
    t = lambda tid, state, event, to: {"id": tid, "machine": "M-slot", "state": state, "event": event, "to": to, "source": s}
    return {
        "machines": [{"id": "M-slot", "label": "slot", "docs": ["specifications/auth"], "source": {"input": "ログイン"}}],
        "states": [
            {"name": free, "machine": "M-slot", "definition": "使われていない", "initial": True, "terminal": False, "source": s},
            {"name": "使用中", "machine": "M-slot", "definition": "run が使っている", "initial": False, "terminal": False, "source": s},
        ],
        "events": [
            {"name": "確保", "machine": "M-slot", "definition": "run が使い始める", "source": s},
            {"name": "解放", "machine": "M-slot", "definition": "run が使い終わる", "source": s},
        ],
        "guards": [],
        "transitions": [t("T-101", free, "確保", "使用中"), {**t("T-102", free, "解放", free), "refuse": True}, {**t("T-103", "使用中", "確保", "使用中"), "refuse": True}, t("T-104", "使用中", "解放", free)],
    }


def _merge(*machines):
    out = {k: [] for k in ("machines", "states", "events", "guards", "transitions")}
    for m in machines:
        for k in out:
            out[k] += m[k]
    return out


ASSUMED_MACHINE_CODES = ["MACHINE_GAP", "MACHINE_GUARD_GAP", "MACHINE_GUARD_OVERLAP", "MACHINE_INITIAL", "MACHINE_DUP_NAME"]
DESIGN_MACHINE_CODES = ["MACHINE_MISSING", "MACHINE_DOC", "MACHINE_NOSOURCE"]


class Machines(_Base):
    """設計 §3: flow.json の機械の検査（doc_check flow の MACHINE_*）と、機械に結び付いた文書の状態表の照合（STATE_MACHINE_*）。"""

    def setUp(self):
        super().setUp()
        self._write_plan(stateful=("specifications/auth",))
        self.seen_codes = set()

    def _write_flow(self, machine):
        flow = json.loads((FIXTURE / "flow.json").read_text(encoding="utf-8"))
        flow.update(machine)
        (self.ws / "flow.json").write_text(_ledger_text(flow), encoding="utf-8")

    def _machine_codes(self, machine, *extra):
        self._write_flow(machine)
        out = self._ok("flow", *extra)
        self.seen_codes |= set(out["codes"])
        return sorted(c for c in out["codes"] if c.startswith("MACHINE_")), out

    def test_正しい機械は0件で2つの機械も合格する(self):
        self.assertEqual(self._machine_codes(_machine_run())[0], [])
        self.assertEqual(self._machine_codes(_merge(_machine_run(), _machine_slot()))[0], [], "機械ごとに初期状態 1 つなら複数の機械を置ける")

    def test_機械の欠陥を1つずつ符号で返す(self):
        def mutate(f):
            m = _machine_run()
            f(m)
            return m

        drop = lambda tid: lambda m: m.update(transitions=[t for t in m["transitions"] if t["id"] != tid])
        cases = (
            ("状態 × イベントの欠け", mutate(drop("T-006")), "MACHINE_GAP"),
            ("ガードの欠け", mutate(drop("T-002")), "MACHINE_GUARD_GAP"),
            ("ガードの重なり", mutate(lambda m: m["transitions"].append({"id": "T-008", "machine": "M-run", "state": "待機", "event": "開始の依頼", "when": {"スロット": "*"}, "to": "完了", "source": {"decision": PD}})), "MACHINE_GUARD_OVERLAP"),
            ("初期状態が 2 つ", mutate(lambda m: m["states"][1].update(initial=True)), "MACHINE_INITIAL"),
            ("初期状態が無い", mutate(lambda m: m["states"][0].update(initial=False)), "MACHINE_INITIAL"),
            ("機械をまたいだ状態名の重複", _merge(_machine_run(), _machine_slot(free="待機")), "MACHINE_DUP_NAME"),
            ("stateful の文書が機械に結び付いていない", mutate(lambda m: m["machines"][0].update(docs=["requirements/auth"])), "MACHINE_MISSING"),
        )
        # 初期状態が無い機械と、名前が重なった機械は到達の計算も崩れるので、その符号を含むことだけを見る。他は崩した 1 か所の符号だけが出る。
        loose = ("初期状態が無い", "機械をまたいだ状態名の重複")
        for name, machine, code in cases:
            with self.subTest(name):
                got, _ = self._machine_codes(machine)
                if name in loose:
                    self.assertIn(code, got, name)
                else:
                    self.assertEqual(got, [code], name)
        fixers = value("Object.keys(FIXERS_BY_CODE)")
        unknown = sorted(c for c in self.seen_codes if c not in fixers)
        self.assertEqual(unknown, [], "doc_check flow が出す符号はすべて直し手の表にある（未知の符号で止まらない）")

    def test_FIXERS_BY_CODEは機械の符号を持ち出典と結び付けはflow_framerだけが直す(self):
        fixers = value("FIXERS_BY_CODE")
        for code in ASSUMED_MACHINE_CODES + DESIGN_MACHINE_CODES:
            self.assertIn(code, fixers, code)
        for code in DESIGN_MACHINE_CODES:
            self.assertEqual(fixers[code]["fixers"], ["flowFramer"], code)

    def test_rulingsのopen_onlyは閉じたO_を出典に持つ機械の行を含む(self):
        m = _machine_run()
        m["transitions"][1]["source"] = {"open": "O-001"}
        m["states"][1]["source"] = {"open": "O-001"}
        _, out = self._machine_codes(m, "--rulings")
        self.assertIn({"el": "T-002", "open": "O-001"}, out["open_only"])
        self.assertIn({"el": "states:実行中", "open": "O-001"}, out["open_only"])

    STATE_SECTION = """
## 状態とイベント

```mermaid
stateDiagram-v2
    [*] --> 待機
    待機 --> 実行中 : 開始の依頼
    実行中 --> 完了 : 完了の通知
    完了 --> [*]
```

> 対象の状態: 待機 / 実行中 / 完了
> 対象のイベント: 開始の依頼 / 完了の通知

| 現在の状態 | イベント | 種別 | 次の状態 | 定義済みか |
|---|---|---|---|---|
| 待機 | 開始の依頼 | 正常系 | 実行中 | ✅ SP-AUTH-001 |
| 待機 | 完了の通知 | 準正常系 | 待機 | ✅ SP-AUTH-001 |
| 実行中 | 開始の依頼 | 準正常系 | 実行中 | ✅ SP-AUTH-001 |
| 実行中 | 完了の通知 | 正常系 | 完了 | ✅ SP-AUTH-001 |
| 完了 | 開始の依頼 | 準正常系 | 完了 | ✅ SP-AUTH-001 |
| 完了 | 完了の通知 | 準正常系 | 完了 | ✅ SP-AUTH-001 |
"""

    def _doc_ids(self, section):
        spec = (FIXTURE / "specifications-auth.md").read_text(encoding="utf-8")
        (self.ws / "specifications-auth.md").write_text(spec.replace("\n## トレーサビリティ表", section + "\n## トレーサビリティ表"), encoding="utf-8")
        return self._ids(self._ok("doc"))

    def test_docは機械と食い違う状態表をSTATE_MACHINEで返す(self):
        self._write_flow(_machine_run())
        self.assertEqual(_starts(self._doc_ids(self.STATE_SECTION), "ST-STATE-MACHINE"), [], "機械と一致する表は 0 件")
        missing = self.STATE_SECTION.replace("| 完了 | 完了の通知 | 準正常系 | 完了 | ✅ SP-AUTH-001 |\n", "")
        self.assertTrue(_starts(self._doc_ids(missing), "ST-STATE-MISSING"), "この表は状態表として解析されている（陽性対照）")
        renamed = self.STATE_SECTION.replace("完了", "終了")
        self.assertTrue(_starts(self._doc_ids(renamed), "ST-STATE-MACHINE"), "機械に無い状態名")
        moved = self.STATE_SECTION.replace("| 実行中 | 完了の通知 | 正常系 | 完了 |", "| 実行中 | 完了の通知 | 正常系 | 待機 |").replace("実行中 --> 完了 : 完了の通知", "実行中 --> 待機 : 完了の通知")
        self.assertTrue(_starts(self._doc_ids(moved), "ST-STATE-MACHINE"), "行き先が機械の行き先に無い")

    def test_どの機械にも結び付かない文書の状態表はSTATE_MACHINE_UNBOUND(self):
        self._write_plan()
        m = _machine_run()
        m["machines"][0]["docs"] = []
        self._write_flow(m)
        self.assertTrue(_starts(self._doc_ids(self.STATE_SECTION), "ST-STATE-MACHINE-UNBOUND"))


class WriterContract(unittest.TestCase):
    """設計 §5: 着手できるかの表を契約の節にして implementer と writer に配り、機械の形を writer と grounding に配る。"""

    def _text(self, role):
        return _exported(f"(() => {{ try {{ return m.contractText({json.dumps(role)}) }} catch (e) {{ return 'ERROR: ' + e.message }} }})()")

    def test_writerとimplementerに着手できるかの表の節が入る(self):
        for role in ("writer", "implementer"):
            with self.subTest(role):
                self.assertIn("\n## 着手できるかの表\n", "\n" + self._text(role))

    def test_writerとgroundingに機械の形が入る(self):
        for role in ("writer", "grounding"):
            with self.subTest(role):
                text = self._text(role)
                for key in ("machines", "transitions", "guards", "refuse"):
                    self.assertIn(key, text, f"{role}: 機械の形（{key}）")

    def test_writerとimplementerとsurveyorの契約がCONTRACT_PARTSの上限に収まる(self):
        limit = _exported("m.CONTRACT_PARTS")
        for role in ("writer", "implementer", "grounding", "surveyor"):
            with self.subTest(role):
                n = _exported(f"(() => {{ try {{ return m.contractParts({json.dumps(role)}).length }} catch (e) {{ return 'ERROR: ' + e.message }} }})()")
                self.assertIsInstance(n, int, n)
                self.assertLessEqual(n, limit)


MODEL_RANK = {"haiku": 0, "sonnet": 1, "opus": 2}


class RoleDepth(unittest.TestCase):
    """設計 §6: 作る側の深さ ≥ 確かめる側の深さ。深さは (model, effort) の辞書式で、model は haiku < sonnet < opus、
    effort は prd-spec.js の EFFORTS の並び。表に無い model（fable・inherit）は比べられないので落とす。"""

    def setUp(self):
        self.opts = _role_opts(PRD)
        efforts = value("EFFORTS")
        for role, (model, effort) in self.opts.items():
            self.assertIn(model, MODEL_RANK, f"{role}: 深さを比べられない model")
        self.depth = {role: (MODEL_RANK[model], efforts.index(effort)) for role, (model, effort) in self.opts.items()}

    def test_surveyorの深さが表にある(self):
        self.assertIn("surveyor", self.opts)
        files = dict(re.findall(r"(\w+): '([\w-]+)'", re.search(r"const ROLE_FILES = \{(.*?)\n\}", PRD, re.S).group(1)))
        self.assertEqual(files.get("surveyor"), "surveyor")

    def test_writerは確かめる側より浅くない(self):
        for checker in ("implementer", "grounding", "crossDoc"):
            with self.subTest(checker):
                self.assertGreaterEqual(self.depth["writer"], self.depth[checker])

    def test_resolverとverifierは同じ深さ(self):
        self.assertEqual(self.depth["resolver"], self.depth["verifier"])

    def test_crossDocはflowCheckを除いて最も軽くない(self):
        others = [d for r, d in self.depth.items() if r not in ("crossDoc", "flowCheck")]
        self.assertGreater(self.depth["crossDoc"], min(others), "crossDoc が flowCheck を除く全役のうちで最も軽い（同率を含む）")


class UnitSize(_Base):
    """設計 §7: 1 つの writer の単位が持つ文書は MAX_UNIT_DOCS（= 1）本まで。"""

    def test_2本の文書を持つ単位はPLAN_UNIT_SIZE(self):
        self.assertEqual(_const("MAX_UNIT_DOCS"), 1)
        self.assertEqual(_starts(self._plan_ids(), "ST-PLAN-UNIT-SIZE"), [])
        self._write_plan(units=[{"id": "U-1", "docs": ["requirements/auth", "specifications/auth"], "depends_on": []}])
        self.assertTrue(_starts(self._plan_ids(), "ST-PLAN-UNIT-SIZE"))


class ToBeMeasured(_Base):
    """設計 §8: to-be の run で、measured が subject の下のファイルを evidence に引くなら要求文書の行も引く（put が静的に拒否する）。"""

    def _measured(self, *cites):
        return {"resolutions": [{"id": "RS-005", "ruling": "measured", "value": "開始の枠は 2 つ", "why": "現物の定数と、手段を委ねる要求文書の行", "evidence": list(cites)}]}

    def test_subjectの下だけを引くmeasuredはto_beで拒否し要求文書の行も引けば通る(self):
        src = self.repo / "src"
        code = {"file": str(src / "run.py"), "line": 1, "quote": "SLOTS = 2"}
        req = {"file": str(self.ws / "requirements-auth.md"), "line": 7, "quote": "システムは同等の結果を返さなければならない。"}
        # 手段を既存の実装に委ねられるのは固定の要求文書なので、requirements/auth を固定にする（設計 §8）。
        self._write_plan({"mode": "to-be", "subject": [str(src)], "decision": PD}, fixed=("requirements/auth",))
        r = _put_run(self.ws, "resolutions", self._measured(code))
        self.assertNotEqual(r.returncode, 0, "to-be で今の実装だけを根拠にした measured は put で拒否する")
        r = _put_run(self.ws, "resolutions", self._measured(code, req))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_as_isではsubjectの下だけを引くmeasuredを拒否しない(self):
        src = self.repo / "src"
        code = {"file": str(src / "run.py"), "line": 1, "quote": "SLOTS = 2"}
        self._write_plan({"mode": "as-is", "subject": [str(src)], "decision": PD})
        r = _put_run(self.ws, "resolutions", self._measured(code))
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
