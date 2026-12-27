---
use_when: 依頼から保存までの入出力の形を例で確かめるとき
readers: [draft]
---
# 入出力の例

writer が受け取る根拠と、書く文書・meta・結果を 1 パターンで示す。欄の一覧と書き方の正本は draft の writer の指示である。

**依頼（`request` のファイルの中身）**:

```
社内の経費精算ツールの要件をまとめたい。申請者が領収書の写真を上げて、部長が承認したら
経理に回る。承認は速やかに通知したい。金額の上限はまだ決まってない。
```

「速やかに」は検証に合格した問いの裁定 RS-3 で、依頼者が「1 分以内でいい」と答えた。「金額の上限」は保持規則の裁定 RS-5 になった。

**受け取る単位（`begin` が返す `units` の要素の抜粋）**:

```json
{ "unit": "U-1",
  "docs": [ { "key": "requirements/expense", "path": "<repo>/docs/requirements/expense.md", "meta": "<draft の台帳>/meta/requirements-expense.meta.json", "fixed": false, "concern": "経費の申請と承認", "base_digest": null } ],
  "settled": ["RS-3", "RS-5"], "open_tbd": [], "result": "<結果のパス>" }
```

**書く文書（`docs` の `path`。抜粋）**:

```markdown
#### PR-EXPENSE-001 承認完了の通知
申請が承認されたとき、システムは承認から 1 分以内に申請者へ承認完了を通知しなければならない。

#### PR-EXPENSE-004 金額の上限
金額の上限の裁定が下るまで、金額を伴う自動承認を設けてはならない。
```

本文に根拠句も未確定事項の章も無い（`doc-structure.md` §4）。根拠は meta の trace に置く。

**書く meta（`docs` の `meta`。抜粋）**:

```json
{ "trace": [ { "item_id": "PR-EXPENSE-001", "kind": "answers", "quote": "1 分以内でいい" },
             { "item_id": "PR-EXPENSE-001", "kind": "input", "quote": "承認は速やかに通知したい" },
             { "item_id": "PR-EXPENSE-004", "kind": "resolution", "ref": "RS-5" } ],
  "tbd": [] }
```

`ingest` は、`input` と `answers` の引用が依頼文と回答に逐語であるかを照合し、1 つでも外れれば何も取り込まない。

**書く結果（`result` のパス）**:

```json
{ "unit": "U-1", "changed_items": [], "resolutions_digest": "<読んだ resolutions の resolutions_digest>" }
```

初稿の `changed_items` は空でよい。改稿では変えた項目を挙げる。

**保存と事後報告**: 監査に合格した版だけを draft の `put` が保存し、`docs/requirements/INDEX.md` を文書から導出する。
`report` は裁定から事後報告を導出する。上の RS-5 は次の形で出る（抜粋）。

`````markdown
## 保持規則と Issue の文案

### RS-5

**保持規則**: 金額の上限の裁定が下るまで、金額を伴う自動承認を設けてはならない

**触れる項目**: PR-EXPENSE-004

**Issue の文案**:

````markdown
経費申請の金額の上限を決める。決まるまで自動承認は設けない（PR-EXPENSE-004）。
````
`````

Issue は依頼者の承認を得てから起票する。
