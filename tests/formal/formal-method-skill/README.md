# formal-method スキルの形式・オラクル検証

`plugins/verification/crates/formal-method-core` の決定的な判定ロジックと Z3 実行契約を検証するテスト群。

| ファイル | 内容 |
|---|---|
| `z3_streams.py` | Z3 の出力ストリーム（stdout / stderr）と終了コードの実測契約を検査する。CI では `.github/workflows/verification.yml` の `formal-method-z3` job が Linux の Z3 で実行する |
| `spec-verdict.mjs` | 仕様 SP-FORMALMETHOD-010・011・015 と `End` の意味だけから判定の期待値を独立に導出する |
| `verdict-oracle.test.mjs` | `formal-method-core`（`check-det` / `aggregate`）を、オラクル `tests/formal/formal-method-spec/` の commit 済みの表（`enum_table.txt`・`questions.py`・`summary.txt`）と照合する。`make test` で走り、Z3 は要らない |

> 旧常駐 `run-daemon` / `salvage` 設計向けの TLA+ モデル（`Lock.tla`・`Run.tla`・`check.sh`）は、#291（状態空間ごとの多スキル化と Rust 一本化による `run-daemon`・`salvage` 廃止）完了に伴い撤去した。

## 実行

```bash
Z3=/absolute/path/to/z3 python3 -I tests/formal/formal-method-skill/z3_streams.py
node --test tests/formal/formal-method-skill/verdict-oracle.test.mjs
```
