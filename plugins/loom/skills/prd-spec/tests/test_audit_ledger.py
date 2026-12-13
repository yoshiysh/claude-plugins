"""監査の台帳（W/<kind>-<topic>.audit.json）と doc_check coverage のテスト（#392 の設計 B1〜B3）。

台帳は「項目 × 観点」の行に、そのときの項目の監査 digest・round・指摘の ID を持つ。coverage は今の W と台帳を比べて空きを出し、
--record は --files に挙げた findings のファイルの checked_items（と指摘のある項目）をその役の行に書く。押さえるのは次のとおり。

1. 記録すると空きが 0 になり、何も変えなければ次の round でも 0 のまま
2. 1 項目の本文を書き換えると、その項目と、本文でそれを名指す項目（1 hop）だけが全観点で空きになる
3. trace が引く裁定・flow の要素の中身や verdict を変えると、それを引く項目だけが空きになる（名指す項目には広げない）
4. --reread に挙げた指摘の（項目, 役）だけが空きになり、その round で読み直して記録すれば埋まる
5. --files に無いファイルは読まず、checked_items の無いファイルは unrecorded、知らない項目キーは unknown に挙げる
6. restore で記録の前に戻り、reset は残す文書の「見た・指摘なし」の行だけを残し、place は保存先の隣の .audit.json を写す
7. 上の digest と空きの規則を、編集の組と --reread の組の全数で照らす

期待値は設計の規則から手で書く（fixture の項目の集合は snapshot の items から TBD と §(meta) を除いて取る）。
"""

import itertools
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_doc_check_workspace import FIXTURE, _edit, _ok, _put, _run  # noqa: E402

REQ, SPEC = "requirements/auth", "specifications/auth"
DOCS = (REQ, SPEC)
TAG = {"implementer": "im", "grounding": "gr", "crossDoc": "cd"}
# fixture の本文で、PR-AUTH-001 を名指す項目（1 hop の参照元）と、SP-AUTH-002 を名指す項目。
REFERS_PR1 = {"SP-AUTH-001", "specifications/auth§トレーサビリティ表"}
REFERS_SP2 = {"specifications/auth§トレーサビリティ表"}
DOC_OF = lambda key: REQ if key.startswith(("PR-", REQ)) else SPEC
WHOLE = {f"{d}§(全体)" for d in DOCS}


def file_key(doc):
    return doc.replace("/", "__")


def findings_name(n, role, doc, cover=None):
    return f"r{n}-{TAG[role]}{'' if cover is None else f'c{cover}'}-{'all' if role == 'crossDoc' else file_key(doc)}"


class _Ledger(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Path(self._tmp.name) / "W"
        shutil.copytree(FIXTURE, self.ws)
        self.token = 0

    def _items(self):
        """設計 B2 の項目: snapshot の項目キーから TBD の ID と <文書>§(meta) を除いたもの（文書ごと）。"""
        _ok(self.ws, "snapshot", "--save", "items-probe")
        snap = json.loads((self.ws / "checks" / "items-probe.snapshot.json").read_text())
        return {doc: sorted(k for k in snap["docs"][doc]["items"] if not k.startswith("TBD-") and not k.endswith("§(meta)")) for doc in DOCS}

    def _coverage(self, n, reread=(), expect_ok=True):
        args = ["coverage", "--round", str(n)]
        if reread:
            args += ["--reread", ",".join(reread)]
        return _ok(self.ws, *args) if expect_ok else _run(self.ws, *args)

    def _write(self, name, checked=None, findings=()):
        body = {"findings": list(findings), "checked": "テストの監査役"}
        if checked is not None:
            body["checked_items"] = sorted(checked)
        (self.ws / "findings").mkdir(exist_ok=True)
        (self.ws / "findings" / f"{name}.json").write_text(json.dumps(body, ensure_ascii=False))
        return f"{name}.json"

    def _record(self, n, files, reread=(), token=None):
        self.token += 1
        args = ["coverage", "--round", str(n)]
        if reread:
            args += ["--reread", ",".join(reread)]
        args += ["--record", "--files", ",".join(files), "--token", token or f"t{self.token}"]
        return _ok(self.ws, *args)

    def _fill(self, n, findings=None, reread=()):
        """空きを全部その役の監査役が読んだことにして記録する。findings: { 役: [指摘] }。"""
        gaps = self._coverage(n, reread)["gaps"]
        findings = findings or {}
        files = []
        for role in ("implementer", "grounding"):
            for doc in DOCS:
                mine = [f for f in findings.get(role, []) if f["doc"] == doc]
                if gaps[role].get(doc) or mine:
                    files.append(self._write(findings_name(n, role, doc), gaps[role].get(doc, []), mine))
        if gaps["crossDoc"] or findings.get("crossDoc"):
            files.append(self._write(findings_name(n, "crossDoc", "all"), gaps["crossDoc"], findings.get("crossDoc", [])))
        return self._record(n, files, reread)

    def _gaps(self, n, reread=()):
        """空きを {役: 項目の集合} に平たくする（implementer・grounding は文書をまたいで和をとる。項目キーは文書をまたいで一意）。"""
        g = self._coverage(n, reread)["gaps"]
        return {
            "implementer": {k for ks in g["implementer"].values() for k in ks},
            "grounding": {k for ks in g["grounding"].values() for k in ks},
            "crossDoc": set(g["crossDoc"]),
        }

    def _audit(self, doc):
        p = self.ws / f"{doc.replace('/', '-')}.audit.json"
        return json.loads(p.read_text()) if p.exists() else None


def finding(n, role, doc, item, k=1):
    name = findings_name(n, role, doc)
    return {"id": f"{name}-{k:03d}", "doc": doc, "item_id": item, "quote": "q", "issue": "i", "repro": "r",
            "blocking": True, "route": "writer", "direction": "remove", "origin": "text"}


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class Coverage(_Ledger):
    def test_記録の前は全ての項目が全観点で空きでcrossDocは文書ごとの全体の行も持つ(self):
        items = self._items()
        out = self._coverage(1)
        self.assertEqual(set(out) - {"stdout_fnv"}, {"round", "recorded", "gaps", "gap_count", "unrecorded", "unknown", "tree_digest", "path"})
        self.assertEqual(out["round"], 1)
        for role in ("implementer", "grounding"):
            self.assertEqual({d: sorted(ks) for d, ks in out["gaps"][role].items()}, items, role)
        self.assertEqual(set(out["gaps"]["crossDoc"]), set(items[REQ]) | set(items[SPEC]) | WHOLE)
        self.assertEqual(out["gap_count"], 2 * (len(items[REQ]) + len(items[SPEC])) + len(items[REQ]) + len(items[SPEC]) + len(WHOLE))

    def test_tree_digestはsnapshotのdigestと同じ(self):
        snap = _ok(self.ws, "snapshot", "--save", "audited-1", "--role", "auditor")
        self.assertEqual(self._coverage(1)["tree_digest"], snap["digest"])

    def test_記録すると空きが0になり何も変えなければ次のroundでも0(self):
        rec = self._fill(1)
        self.assertEqual(rec["gap_count"], 0)
        self.assertEqual((rec["unrecorded"], rec["unknown"]), ([], []))
        self.assertTrue((self.ws / "requirements-auth.audit.json").exists() and (self.ws / "specifications-auth.audit.json").exists(), "台帳は文書の隣に置く")
        self.assertEqual(self._coverage(2)["gap_count"], 0)

    def test_台帳の形は項目ごとの役の行にdigestとroundと指摘のID(self):
        f = finding(1, "grounding", REQ, "PR-AUTH-002")
        self._fill(1, {"grounding": [f]})
        rows = self._audit(REQ)["rows"]
        self.assertEqual(set(rows["PR-AUTH-002"]), {"implementer", "grounding", "crossDoc"})
        self.assertEqual(rows["PR-AUTH-002"]["grounding"]["findings"], [f["id"]])
        self.assertEqual(rows["PR-AUTH-002"]["implementer"]["findings"], [], "見た・指摘なしは空の配列")
        self.assertEqual(rows["PR-AUTH-002"]["grounding"]["round"], 1)
        self.assertRegex(rows["PR-AUTH-002"]["grounding"]["digest"], r"^[0-9a-f]{64}$")
        self.assertIn(f"{REQ}§(全体)", rows, "全体の行はその文書の台帳に置く")

    def test_同じ引数の記録は何度流しても同じ台帳(self):
        gaps = self._coverage(1)["gaps"]
        files = [self._write(findings_name(1, "implementer", REQ), gaps["implementer"][REQ])]
        self._record(1, files, token="t1")
        first = (self.ws / "requirements-auth.audit.json").read_bytes()
        self._record(1, files, token="t1")
        self.assertEqual((self.ws / "requirements-auth.audit.json").read_bytes(), first)

    def test_1項目の書き換えでその項目と1hopの参照元だけが全観点で空き(self):
        self._fill(1)
        _edit(self.ws, "requirements-auth.md", "3 秒まで待たされてもよい", "3 秒以内に応答を受けなければならない")
        want = {"PR-AUTH-001"} | REFERS_PR1
        self.assertEqual(self._gaps(2), {"implementer": want, "grounding": want, "crossDoc": want})
        g = self._coverage(2)["gaps"]
        self.assertEqual(sorted(g["implementer"][REQ]), ["PR-AUTH-001"], "implementer・grounding の空きは項目の文書に振る")
        self.assertEqual(sorted(g["implementer"][SPEC]), sorted(REFERS_PR1))

    def test_根拠の裁定の値を変えるとそれを引く項目だけが空き(self):
        _put(self.ws, "resolutions", {"resolutions": [{"id": "RS-001", "about": {"tbd": "TBD-RAUTH-002"}, "ruling": "internal", "value": "記録は監査ログに置く", "why": "w"}]})
        _put(self.ws, "meta", {"trace": [{"item_id": "PR-AUTH-003", "kind": "resolution", "ref": "RS-001"}]}, "--doc", REQ)
        self._fill(1)
        _put(self.ws, "resolutions", {"resolutions": [{"id": "RS-001", "value": "記録は別の保存先に置く"}]})
        want = {"PR-AUTH-003"}
        self.assertEqual(self._gaps(2), {"implementer": want, "grounding": want, "crossDoc": want}, "PR-AUTH-003 を名指す項目の項目 digest は変わらない")

    def test_根拠の裁定のverdictを変えるとそれを引く項目が空き(self):
        _put(self.ws, "resolutions", {"resolutions": [{"id": "RS-001", "about": {"tbd": "TBD-RAUTH-002"}, "ruling": "internal", "value": "記録は監査ログに置く", "why": "w"}]})
        _put(self.ws, "meta", {"trace": [{"item_id": "PR-AUTH-003", "kind": "resolution", "ref": "RS-001"}]}, "--doc", REQ)
        self._fill(1)
        sha = lambda ledger: _ok(self.ws, "sha", "--ledger", ledger)["sha256"]
        _put(self.ws, "verifications", {"items": [{"id": "RS-001", "verdict": "pass"}]}, "--expect-resolutions", sha("resolutions"), "--expect-decisions", sha("decisions"))
        self.assertEqual(self._gaps(2)["grounding"], {"PR-AUTH-003"})

    def test_traceが引くflowの要素を変えるとそれを引く項目だけが空き(self):
        self._fill(1)
        _put(self.ws, "flow", {"elements": [{"id": "F-002", "label": "承認の可否"}]})
        want = {"PR-AUTH-002"}
        self.assertEqual(self._gaps(2), {"implementer": want, "grounding": want, "crossDoc": want})

    def test_rereadに挙げた指摘の項目と役の行だけが空きでその_roundで記録すれば埋まる(self):
        f = finding(1, "grounding", REQ, "PR-AUTH-002")
        self._fill(1, {"grounding": [f]})
        self.assertEqual(self._gaps(2, [f["id"]]), {"implementer": set(), "grounding": {"PR-AUTH-002"}, "crossDoc": set()})
        self.assertEqual(self._gaps(2), {"implementer": set(), "grounding": set(), "crossDoc": set()}, "--reread に無ければ空きにしない")
        rec = self._record(2, [self._write(findings_name(2, "grounding", REQ), ["PR-AUTH-002"])], [f["id"]])
        self.assertEqual(rec["gap_count"], 0, "この round で読み直した行は round が n なので埋まる")

    def test_findingsに無いrereadの指摘は止めずにunknownに出す(self):
        # #392 追補 軽微 1: 例外にすると flow-check が stdout を返せず、同じ所で回り続ける。script は unknown を見て止める。
        out = self._coverage(1, reread=["r1-im-requirements__auth-001"])
        self.assertEqual(out["unknown"], ["r1-im-requirements__auth-001"])

    def test_filesに無いファイルは読まない(self):
        gaps = self._coverage(1)["gaps"]
        self._write(findings_name(1, "grounding", REQ), gaps["grounding"][REQ])  # 止まった試行が残したファイル
        im = self._write(findings_name(1, "implementer", REQ), gaps["implementer"][REQ])
        self._record(1, [im])
        left = self._gaps(1)
        self.assertEqual(left["implementer"] & set(gaps["implementer"][REQ]), set())
        self.assertEqual(left["grounding"] & set(gaps["grounding"][REQ]), set(gaps["grounding"][REQ]), "--files に挙げなかった grounding のファイルを拾わない")

    def test_checked_itemsの無いファイルはunrecordedで知らない項目キーはunknown(self):
        gaps = self._coverage(1)["gaps"]
        no_list = self._write(findings_name(1, "implementer", REQ), None)
        unknown = self._write(findings_name(1, "grounding", REQ), [*gaps["grounding"][REQ], "PR-AUTH-099"])
        rec = self._record(1, [no_list, unknown])
        self.assertEqual(rec["unrecorded"], [no_list])
        self.assertEqual(rec["unknown"], ["PR-AUTH-099"])
        left = self._gaps(1)
        self.assertEqual(left["implementer"] & set(gaps["implementer"][REQ]), set(gaps["implementer"][REQ]), "checked_items の無いファイルの役は記録しない")
        self.assertEqual(left["grounding"] & set(gaps["grounding"][REQ]), set())

    def test_指摘のある項目はchecked_itemsに無くても見たとして記録する(self):
        gaps = self._coverage(1)["gaps"]
        f = finding(1, "implementer", REQ, "PR-AUTH-002")
        rest = [k for k in gaps["implementer"][REQ] if k != "PR-AUTH-002"]
        self._record(1, [self._write(findings_name(1, "implementer", REQ), rest, [f])])
        self.assertNotIn("PR-AUTH-002", self._gaps(1)["implementer"])
        self.assertEqual(self._audit(REQ)["rows"]["PR-AUTH-002"]["implementer"]["findings"], [f["id"]])

    def test_cover_の渡し直しのファイルも同じroundの行に記録する(self):
        gaps = self._coverage(1)["gaps"]
        first, rest = gaps["implementer"][REQ][:1], gaps["implementer"][REQ][1:]
        self._record(1, [self._write(findings_name(1, "implementer", REQ), first)])
        self._record(1, [self._write(findings_name(1, "implementer", REQ, cover=1), rest)])
        self.assertEqual(self._gaps(1)["implementer"] & set(gaps["implementer"][REQ]), set())

    def test_同じroundの渡し直しは指摘を足し合わせ次のroundの読み直しで置き換える(self):
        # #392 追補 F6: 同じ round・同じ digest の行への記録は同じ監査の渡し直しなので、前のファイルの指摘を消さない。
        f1 = finding(1, "implementer", REQ, "PR-AUTH-002")
        self._record(1, [self._write(findings_name(1, "implementer", REQ), ["PR-AUTH-002"], [f1])])
        name2 = findings_name(1, "implementer", REQ, cover=1)
        f2 = {**f1, "id": f"{name2}-001"}
        self._record(1, [self._write(name2, ["PR-AUTH-002"], [f2])])
        self.assertEqual(self._audit(REQ)["rows"]["PR-AUTH-002"]["implementer"]["findings"], sorted([f1["id"], f2["id"]]))
        # 次の round の読み直しで指摘が無ければ消える。
        self._record(2, [self._write(findings_name(2, "implementer", REQ), ["PR-AUTH-002"])], reread=[f1["id"]])
        self.assertEqual(self._audit(REQ)["rows"]["PR-AUTH-002"]["implementer"]["findings"], [])

    def test_項目を足すと全体の行と足した項目が空きになる(self):
        self._fill(1)
        with (self.ws / "requirements-auth.md").open("a") as f:
            f.write("\n#### PR-AUTH-004 監査\n\nシステムは監査ログを記録しなければならない。\n")
        self.assertEqual(self._gaps(2), {"implementer": {"PR-AUTH-004"}, "grounding": {"PR-AUTH-004"}, "crossDoc": {"PR-AUTH-004"} | WHOLE})

    def test_回答が増えると全体の行だけが空きになる(self):
        self._fill(1)
        (self.ws / "answers").mkdir(exist_ok=True)
        (self.ws / "answers" / "g1.md").write_text("RS-001: 画面\n")
        self.assertEqual(self._gaps(2), {"implementer": set(), "grounding": set(), "crossDoc": WHOLE})

    def test_依頼文が変わるとgroundingだけが全項目で空きになる(self):
        # #392 追補（設計への質問への答え）: grounding の項目 digest は input.md の digest を含む。implementer・crossDoc の項目は含まない。
        self._fill(1)
        items = {k for d in DOCS for k in self._audit(d)["rows"] if k not in WHOLE}
        p = self.ws / "input.md"
        p.write_text((p.read_text() if p.exists() else "") + "\n監査ログも残したい。\n")
        self.assertEqual(self._gaps(2), {"implementer": set(), "grounding": items, "crossDoc": WHOLE}, "crossDoc は全体の行だけ（input.md は全体の行の材料）")

    def test_台帳は所有表の外のファイルとしてstrayに出ない(self):
        self._fill(1)
        out = _ok(self.ws, "snapshot", "--save", "after-record")
        stray = json.loads((self.ws / out["stray"]["path"]).read_text())["stray"]
        self.assertFalse([s for s in stray if s.endswith(".audit.json")], stray)


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class CarryAcrossRuns(_Ledger):
    """台帳の控え（restore）と、run をまたぐ引き継ぎ（reset・place）。.tbd.json と同じ型（設計 B1）。"""

    def test_restoreで記録の前に戻る(self):
        self._fill(1)
        before = {d: (self.ws / f"{d.replace('/', '-')}.audit.json").read_bytes() for d in DOCS}
        _edit(self.ws, "requirements-auth.md", "3 秒まで待たされてもよい", "3 秒以内に応答を受けなければならない")
        gaps = self._coverage(2)["gaps"]
        self._record(2, [self._write(findings_name(2, "implementer", REQ), gaps["implementer"][REQ])], token="t9")
        self.assertNotEqual((self.ws / "requirements-auth.audit.json").read_bytes(), before[REQ])
        out = _ok(self.ws, "restore", "--token", "t9")
        self.assertIn("requirements-auth.audit.json", [f["path"] for f in out["files"]])
        self.assertEqual((self.ws / "requirements-auth.audit.json").read_bytes(), before[REQ])

    def test_restoreは初めての記録の台帳を消す(self):
        gaps = self._coverage(1)["gaps"]
        self._record(1, [self._write(findings_name(1, "implementer", REQ), gaps["implementer"][REQ])], token="t3")
        _ok(self.ws, "restore", "--token", "t3")
        self.assertFalse((self.ws / "requirements-auth.audit.json").exists())

    def test_resetは残す文書の見た_指摘なしの行だけを残す(self):
        f = finding(1, "grounding", REQ, "PR-AUTH-002")
        self._fill(1, {"grounding": [f]})
        before = self._audit(REQ)["rows"]
        _ok(self.ws, "reset", "--keep", REQ)
        self.assertFalse((self.ws / "specifications-auth.audit.json").exists(), "残さない文書の台帳は消す")
        rows = self._audit(REQ)["rows"]
        self.assertNotIn("grounding", rows["PR-AUTH-002"], "指摘のある行は消す（新しい run は指摘を数え直す）")
        self.assertEqual(rows["PR-AUTH-002"]["implementer"], before["PR-AUTH-002"]["implementer"])
        kept = [(k, role) for k, roles in rows.items() for role in roles]
        want = [(k, role) for k, roles in before.items() for role, row in roles.items() if not row["findings"]]
        self.assertEqual(sorted(kept), sorted(want))
        self.assertTrue(all(row["findings"] == [] for roles in rows.values() for row in roles.values()))

    def test_resetは残す台帳の形が合わなければ何も消さない(self):
        # #392 追補 軽微 7: 形を確かめる前に消すと、止まった後の W が S0 の直後でも前のままでもなくなる。
        self._fill(1)
        (self.ws / "requirements-auth.audit.json").write_text('{"rows": []}')
        r = _run(self.ws, "reset", "--keep", REQ)
        self.assertNotEqual(r.returncode, 0)
        self.assertTrue((self.ws / "specifications-auth.audit.json").exists(), "残さない文書の台帳も消さない")

    def test_placeは保存先の隣のaudit_jsonを写す(self):
        self._fill(1)
        repo = Path(self._tmp.name) / "repo" / "docs" / "requirements"
        repo.mkdir(parents=True)
        shutil.copy(self.ws / "requirements-auth.md", repo / "auth.md")
        shutil.copy(self.ws / "requirements-auth.audit.json", repo / "auth.audit.json")
        ws2 = Path(self._tmp.name) / "W2"
        ws2.mkdir()
        _ok(ws2, "place", "--doc", REQ, "--source", str(repo / "auth.md"))
        self.assertEqual((ws2 / "requirements-auth.audit.json").read_bytes(), (repo / "auth.audit.json").read_bytes())


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class CoverageExhaustive(_Ledger):
    """digest と空きの規則の全数（小さな範囲）: 4 つの編集の部分集合 16 × --reread の 3 通り。期待値は設計の規則から足し合わせる。"""

    def _edit_pr1(self):
        _edit(self.ws, "requirements-auth.md", "3 秒まで待たされてもよい", "3 秒以内に応答を受けなければならない")

    def _edit_sp2(self):
        _edit(self.ws, "specifications-auth.md", "PR-AUTH-002 と PR-AUTH-009 を実現する。", "PR-AUTH-002 と PR-AUTH-009 を実現し、承認を待つ。")

    def _edit_flow(self):
        _put(self.ws, "flow", {"elements": [{"id": "F-002", "label": "承認の可否"}]})

    def _add_item(self):
        with (self.ws / "requirements-auth.md").open("a") as f:
            f.write("\n#### PR-AUTH-004 監査\n\nシステムは監査ログを記録しなければならない。\n")

    # 編集ごとの、設計の規則が空きにする（項目, 役）。role None は全観点。
    EDITS = {
        "pr1": (_edit_pr1, {None: {"PR-AUTH-001"} | REFERS_PR1}),
        "sp2": (_edit_sp2, {None: {"SP-AUTH-002"} | REFERS_SP2}),
        "flow": (_edit_flow, {None: {"PR-AUTH-002"}}),
        "add": (_add_item, {None: {"PR-AUTH-004"}, "crossDoc": WHOLE}),
    }

    def test_編集の組とrereadの組の全数(self):
        f_im = finding(1, "implementer", REQ, "PR-AUTH-003")
        f_cd = finding(1, "crossDoc", "all", "SP-AUTH-002")
        f_cd["doc"] = SPEC
        rereads = {"none": ((), {}), "im": ((f_im["id"],), {"implementer": {"PR-AUTH-003"}}), "cd": ((f_cd["id"],), {"crossDoc": {"SP-AUTH-002"}})}
        base = Path(self._tmp.name) / "base"
        self._fill(1, {"implementer": [f_im], "crossDoc": [f_cd]})
        shutil.copytree(self.ws, base)
        for k in range(len(self.EDITS) + 1):
            for chosen in itertools.combinations(sorted(self.EDITS), k):
                for rname, (rids, rgaps) in rereads.items():
                    with self.subTest(edits=chosen, reread=rname):
                        shutil.rmtree(self.ws)
                        shutil.copytree(base, self.ws)
                        want = {"implementer": set(), "grounding": set(), "crossDoc": set()}
                        for name in chosen:
                            fn, gaps = self.EDITS[name]
                            fn(self)
                            for role, keys in gaps.items():
                                for r in ([role] if role else list(want)):
                                    want[r] |= keys
                        for role, keys in rgaps.items():
                            want[role] |= keys
                        self.assertEqual(self._gaps(2, rids), want)


@unittest.skipUnless(shutil.which("node"), "node が無い環境ではスキップ")
class FindingsNameCopy(unittest.TestCase):
    """#392 追補 F7: findings のファイル名の規則の正本は doc_check の FINDINGS_NAME で、prd-spec.js の findingsName と ROLE_OF_FINDING はその写し。全役・全 tag で照らす。"""

    def test_prd_specの名前はdoc_checkの規則で役と文書に戻る(self):
        import re
        import subprocess
        from prd_script import PRD_PATH
        from test_ledger import DOC_CHECK
        src = PRD_PATH.read_text(encoding="utf-8")
        lines = [re.search(rf"^const {name} = .*$", src, re.M).group(0) for name in ("fileKey", "ROLE_TAG", "ROLE_OF_FINDING", "findingsName")]
        cases = [(role, doc, rnd, cover) for role in ("implementer", "grounding", "crossDoc") for doc in (["all"] if role == "crossDoc" else ["requirements/auth", "specifications/a b-c1"]) for rnd in (1, 12) for cover in (None, 1, 3)]
        code = "\n".join([f"import * as m from {json.dumps(DOC_CHECK.as_uri())}", *lines,
                          f"const cases = {json.dumps(cases)}",
                          "console.log(JSON.stringify(cases.map(([role, doc, rnd, cover]) => { const name = findingsName(role, doc, rnd, cover); const x = m.FINDINGS_NAME.exec(name); "
                          "return x && Number(x[1]) === rnd && m.AUDIT_ROLES[x[2]] === role && x[3] === (doc === 'all' ? 'all' : m.fileKeyOf(doc)) && ROLE_OF_FINDING(`${name}-001`) === role ? null : name }).filter(Boolean)))"])
        r = subprocess.run(["node", "--input-type=module", "-e", code], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(r.stdout), [])
        # 消した印 x は受けない（どの役も付けない）。
        self.assertFalse(subprocess.run(["node", "--input-type=module", "-e", f"import * as m from {json.dumps(DOC_CHECK.as_uri())}; process.exit(m.FINDINGS_NAME.test('r1-imx-all') ? 0 : 1)"]).returncode == 0)


if __name__ == "__main__":
    unittest.main()
