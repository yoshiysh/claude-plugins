---
name: dynamic-workflow-runner
user-invocable: false
description: >
  選択済み Claude 向け skill が到達した Workflow({scriptPath,args}) / Workflow({name,args}) の Codex 内部実行面。
  親が caller skill を読み、信頼済み JavaScript source が worker の役割・prompt・reference を所有する。
  native Workflow が存在する場合はそちらを使う。scriptPath と信頼済み plugin の名前から source を扱い、追加の LLM 変換担当は起動しない。
  未対応権限や未検証の caller を自動実行できるとは扱わない。通常の script 実行や hostile code には使わない。
---

# Dynamic Workflow Runner

親向けの内部入口。インストールだけで native tool を登録・横取りする仕組みではない。
caller が実際に到達した callsite から明示的に委譲する。direct mode は保守・移行検証用であり、
通常のユーザーに runner の指定を要求しない。

## 責務と読む範囲

- **親**: caller の SKILL.md とこの入口を読む。callsite、exact args、実行権限、上限、戻り値の扱いを確認する。
- **source**: `agent()` の役割・prompt・必要な入力・reference path、依存関係、レビューの要否を定義する。
- **runtime**: source を構文解析して実行し、並行数・呼出し数・期限・結果型・ログを管理する。
- **worker**: source が渡した prompt と指定 reference を読む。親会話、runner SKILL.md、全契約の読込を追加しない。

親が読んだ指示を全文で配布しない。reference は担当の実行時に必要なものだけ明示する。
source 自身が必要とするレビューは維持するが、runner 都合の translator・調整役・契約レビュアーは追加しない。
SDK worker は fresh thread だが、cwd の指示やホスト設定までゼロになるとは主張しない。

## Worker のコンテキストを決める

共通アダプターが既定のコンテキストを用意する。親が役割一覧や reference 一覧を
スキルごとに再作成する必要はない。既定は個人 Memory を抑制し、依存機能を落とさないよう
Apps／プラグインを保持する。source が必要な知識・reference を担当の prompt で指定する。
動的ラベルやラベルなしの担当も同じ明示的な host default で動く。
source に Codex 専用引数を足したり、ラベル名や自然文から必要機能を推測したりしない。

- 独立した役割に不要な個人 Memory は `off`。必要な知見は出典を持つ入力として source が渡す。
- Apps／プラグインを必要としない役割だけ `off`。必要な役割では `inherit` を明示する。
  `inherit` は利用可能性の保証ではない。必要な外部 tool allowlist 等は既存の未対応境界に従う。
- ホストが reference の同一性検査を追加する場合だけ、profile の `references` に絶対パスと SHA-256 を渡す。
  runtime が検査するのはファイルの存在と内容の同一性。読むべき順序・箇所は source の prompt が指定する。
- 親の SKILL 全文や会話を worker に追加しない。基本指示、適用される AGENTS 規則、権限、hook は削らない。

詳細は [コンテキスト仕様](scripts/runtime/CONTEXT.md) をホスト設定を変更するときだけ読む。
個別割当は高度な任意設定であり、共通経路の必須入力ではない。設定を渡しただけで「必要情報だけが入った」「トークン削減済み」
としない。個別 skill/tool の選別はまだ未対応であり、低い一覧上限で代用しない。

## 実行前の判断

1. native `Workflow` が実際に呼べるなら caller の native 経路を使う。設定フラグ名は能力の証明ではない。
2. native を一度でも試行した call をこちらで再実行しない。timeout は未実行の証明にならない。
3. caller が宣言した source と args を確認する。別 branch や例示から call を推測しない。
4. worker は既定で read-only。明示許可した `workspace-write` と独立 Git worktree は opt-in。
   厳密な tool allowlist、承認の転送、native saved-agent resume を必須とする
   caller は `unsupported_runtime` として止める。外部サービス権限を filesystem 制限で代用しない。
5. source の信頼性、worker cwd、利用するモデル対応表、実行上限を確認する。
   任意名・任意拡張子は許すが、Node vm は hostile source の強制 sandbox ではない。
6. caller の必要機能を request の `requirements` に列挙する。source の meta にも宣言できる。
   既定の対応値は `read-only`、`fresh-thread`。host の workspace 設定に応じて
   `workspace-write`、`worktree` を追加する。未提供の機能は最初の呼出し前に拒否する。
   動的に構成する option も宣言対象。source 全体の静的推定が完成したとは扱わない。
   skill-creator の `review` / `audit` は caller が bounded frozen snapshot を準備し、完了後に再検証する経路で対応する。
   runner 自体は snapshot の準備・post-run validation を代行しない。`update` は common caller の静的 `updatePolicy`
   と runtime capability が揃う場合だけ execution 前の検証を通し、承認後は caller の
   hash-bound apply helper で適用する。詳細は caller の Codex 互換契約を正とする。

## JavaScript 実行経路

共通ホストは [アダプター](scripts/runtime/ADAPTER.md) の `createWorkflow(host)` を一度設定する。
以後、受け取る呼出しは `Workflow({scriptPath,args})` または `Workflow({name,args})` のまま。スキル名ごとの分岐や
caller の専用改修を加えない。CLI も同じ `executeWorkflow` に合流する。
これは呼出し先の関数を提供する実装であり、Codex の未登録 tool を自動捕捉する機能ではない。

初回 setup と request 作成時だけ [実行仕様](scripts/runtime/README.md) を読む。
名前の callsite は [名前付き実行契約](scripts/runtime/NAMED.md) に従い、信頼済み plugin root の namespace と source の literal `meta.name` を一意に照合する。
名前の許可リストや Codex 専用登録表は要求しない。source の返り値は変えずに返し、続行は caller の契約に従う。
source が明示的 checkpoint を持つ場合は共通 checkpoint protocol を使える。native `resumeFromRunId` は未対応であり、返り値の `resumable` を能力の証明にしない。
request JSON に `scriptPath` または `name`、`args`、新規 `runDir`、worker `cwd` と必要なモデル設定・上限を記録する。
モデル指定のある source には明示的な `modelMap` が必要。対応表の品質同等性は推測しない。
推論先を Codex の既定から変えるのは host が `endpoint` を明示したときだけ。設定と制約は
[推論先の指定](scripts/runtime/README.md#explicit-inference-endpoint) を読む。失敗しても別の接続先へ切り替えない。
書込許可は host が決め、source の要求だけでは昇格しない。worktree は host が指定した
完全 commit hash から作り、元 checkout の未コミット変更は含めない。成果物の引継ぎは source が設計する。
worktree は独立 checkout であり厳密な読取隔離ではない。作成物は失敗時も残し、自動 merge・削除しない。

Codex backend が `prepare()` から `cwd` を返す場合、各 run に
`<cwd>/dynamic-workflows/workspace/<workflow-slug>/<run-id>` を作成し、source に
`workspace.path` として渡す。source VM に filesystem API はないため、host sandbox が
`workspace-write` を許可する agent/tool にファイルを書かせ、各 prompt には担当に必要な
path を渡す。内容は自動で prompt に載らず、共有 workspace に role-level read ACL はない。
`workspace-write` と `isolation: "worktree"` は併用できず、dispatch 前に拒否する。
live smoke の実証範囲と snapshot/security の制限は [runtime README](scripts/runtime/README.md)
を参照する。

```bash
node [SKILL_DIR]/scripts/runtime/cli.mjs <request.json> --live --trusted-source
```

source は JavaScript として実行する。LLM に manifest へ翻訳させない。source の固定ファイル名を要求しない。
プロセス完了を待ち、CLI の status と run のログを確認する。タスクごとのモデル駆動ポーリングはしない。
`completed` は source が正常に return したという意味であり、独立レビューや投資判断の合格を意味しない。
`agent()` の失敗は null。null を許容するか停止するかは source が決める。上限超過は run 全体を失敗させる。
caller の post-success phase と human gate は caller が所有し、runtime が代替しない。

## 失敗・検証・移行

- 失敗時だけ run の `events.jsonl` と [既知の検証範囲](scripts/runtime/VALIDATION.md) を読む。
  同じ runDir の再利用・自動再試行・失敗した native call の fallback はしない。
- token 使用量は完了 turn の実測を示す。agent 数や timeout を token 上限と言い換えない。
- 現在の実証は mock tests と小さな live smoke。既存 caller 全体の無変更 E2E は未検証。
  既存 caller の旧 manifest receipt 指示を新 request と混ぜない。caller の移行前は自動切替しない。
- 既存 manifest run の保守を明示的に求められた場合だけ [旧手順](LEGACY.md) を読む。
  新規 JS run では旧契約・変換 prompt・旧最終レビューを読まない。

設計変更時の責務・受入基準は [設計](references/runtime-design.md) を参照する。通常実行では不要。
