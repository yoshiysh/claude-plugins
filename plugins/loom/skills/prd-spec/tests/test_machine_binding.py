"""機械（flow.json）と文書・現物の結び付きの境界のテスト。

1. 状態表と状態遷移図を document-structure.md §6 の記号（`E1`）で書いても、軸で名前に戻して機械と照合する
2. machines[].docs が文書の key（文字列）の配列でなければ MACHINE_DOC にし、包んで数えない
3. purpose.subject の要素がカンマを含めば PLAN_PURPOSE（survey の --subject はカンマで分ける）
"""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_draft_precision as tdp  # noqa: E402  モジュールで引く（クラスを名前で取り込むと、このファイルでも同じテストが流れる）
from test_draft_precision import PD, _machine_run, _starts  # noqa: E402

# SYMBOL_SECTION: Machines.STATE_SECTION と同じ表と図を、イベントの記号で書いたもの。完了の行の 1 つは「発生しない」にする。
SYMBOL_SECTION = """
## 状態とイベント

```mermaid
stateDiagram-v2
    [*] --> 待機
    待機 --> 実行中 : E1 開始の依頼
    実行中 --> 完了 : E2
    完了 --> [*]
```

> 対象の状態: 待機 / 実行中 / 完了
> 対象のイベント: E1 開始の依頼 / E2 完了の通知

| 現在の状態 | イベント | 種別 | 次の状態 | 定義済みか |
|---|---|---|---|---|
| 待機 | E1 | 正常系 | 実行中 | ✅ SP-AUTH-001 |
| 待機 | E2 | 準正常系 | 待機 | ✅ SP-AUTH-001 |
| 実行中 | E1 | 準正常系 | 実行中 | ✅ SP-AUTH-001 |
| 実行中 | E2 | 正常系 | 完了 | ✅ SP-AUTH-001 |
| 完了 | E1 | 準正常系 | 完了 | ✅ SP-AUTH-001 |
| 完了 | E2 | 準正常系 | 発生しない | ✅ SP-AUTH-001 |
"""


class SymbolForm(tdp.Machines):
    """Machines の helper を使う。継承したテストは Machines で流れるので、ここでは足したものだけを見る。"""

    def _sm(self, section):
        return _starts(self._doc_ids(section), "ST-STATE-MACHINE")

    def test_記号で書いた表と図は機械と一致すれば0件(self):
        self._write_flow(_machine_run())
        self.assertEqual(self._sm(SYMBOL_SECTION), [])

    def test_記号で始まる図のラベルも行き先を照合する(self):
        self._write_flow(_machine_run())
        moved = SYMBOL_SECTION.replace("実行中 --> 完了 : E2", "実行中 --> 待機 : E2")
        self.assertTrue(_starts(self._doc_ids(moved), "ST-STATE-MACHINE-TO"), "図の E2 の行き先が機械に無い")

    def test_記号で書いた表の行き先も照合する(self):
        self._write_flow(_machine_run())
        moved = SYMBOL_SECTION.replace("| 実行中 | E2 | 正常系 | 完了 |", "| 実行中 | E2 | 正常系 | 待機 |")
        self.assertTrue(_starts(self._doc_ids(moved), "ST-STATE-MACHINE-TO"))


# 継承した Machines のテストをこのファイルで二重に流さない。
for _name in [n for n in vars(tdp.Machines) if n.startswith("test_")]:
    setattr(SymbolForm, _name, None)


class MachineDocs(tdp.Machines):
    def test_docsが文字列の配列でなければMACHINE_DOC(self):
        for name, docs in (("文字列", "specifications/auth"), ("欠け", None), ("配列の中に文字列でない値", ["specifications/auth", 1])):
            with self.subTest(name):
                m = _machine_run()
                if docs is None:
                    del m["machines"][0]["docs"]
                else:
                    m["machines"][0]["docs"] = docs
                _, out = self._machine_codes(m)
                ids = self._ids(out)
                self.assertIn("ST-MACHINE-DOC-machines:M-run", ids, name)
                self.assertEqual([i for i in ids if "undefined" in i], [])


for _name in [n for n in vars(tdp.Machines) if n.startswith("test_")]:
    setattr(MachineDocs, _name, None)


class SubjectComma(tdp._Base):
    def test_カンマを含むsubjectはPLAN_PURPOSE(self):
        comma = self.repo / "a,b"
        comma.mkdir()
        (comma / "x.py").write_text("x = 1\n", encoding="utf-8")
        self._write_plan({"mode": "as-is", "subject": [str(self.repo / "src")], "decision": PD})
        self.assertEqual(_starts(self._plan_ids(), "ST-PLAN-PURPOSE"), [], "陽性対照")
        self._write_plan({"mode": "as-is", "subject": [str(comma)], "decision": PD})
        self.assertTrue(_starts(self._plan_ids(), "ST-PLAN-PURPOSE"))


if __name__ == "__main__":
    unittest.main()
