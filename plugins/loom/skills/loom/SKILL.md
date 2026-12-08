---
name: loom
description: >
  文書でもプログラムでも、目標の固定から設計・設計レビュー・テスト先行・実装・検証・実装レビュー・振り返りと層への差し戻しまでを通しで回す router スキル。
  依頼を create（新規作成）・update（目標に合わせた修正）・review（作らずに確かめて戻す層を返す）の 3 つの mode に振り分け、
  各段の実行は単一責務の兄弟スキル（goal・design・test・implement・verify・audit・retro）へ委ね、差し戻しと受理を静的に制御する。
  「この機能を設計からレビューまで通して作って」「このスキルや実装を目標に合わせて直して（文書とコードが混ざってよい）」
  「この実装が目標を満たすか確かめて、直すならどの層からかを返して」のような通しの依頼で使うこと
  （Use when building, updating, or reviewing documents or code end-to-end across goal, design, test, implementation, verification, audit, and layer-routed rework）。
  対象外: 目標に照らした網羅的な検査だけで振り返りや修正が要らない依頼（loom:audit）、目標の固定だけ（loom:goal）、
  用語からファイルを探す依頼（loom:locate）、1 体で 1 回で済む小さな変更、このリポジトリの差分・PR のレビュー（repo-review）。
---

# loom

目標の固定から設計・テスト・実装・検証・網羅検査・振り返りと層への差し戻しまでを、単一責務のスキル群で通し実行する minimal router。
司令塔は依頼から mode を選び、CLI の `next` が返すスキルを順に呼ぶだけで、成果物を自分で書かない。

CLI の実体は `[SKILL_DIR]/scripts/loom-cli.mjs`（以下 `CLI` は `node [SKILL_DIR]/scripts/loom-cli.mjs` の略）。詳細は [references/design.md](references/design.md)。

## 呼ぶ

| 呼ぶスキル | 役割 |
|---|---|
| `loom:goal` | 目標・受け入れ基準・制約の固定と照合（`out/goal/goal.json`） |
| `loom:design` | 方式設計・詳細設計の作成と差し戻しのやり直し（`out/design/design.json`） |
| `loom:test` | 設計に基づくテストの先行執筆とやり直し（`out/test/status.json`） |
| `loom:implement` | 設計とテストに基づく依存順の実装とやり直し（`out/implement/status.json`） |
| `loom:verify` | 固定 check 実行・通し実行（e2e）・テストの検出力（`--test` のときの実装の前の実行と変異）・振る舞い指摘の再現（`out/verify/status.json`） |
| `loom:audit` | 固定した目標と観点に基づく段ごとの網羅検査（`out/audit/status-<phase>.json`） |
| `loom:retro` | 悪かった出来事の収集・原因探索・戻す先の層と単位の決定（`out/retro/routes.json`） |

## mode と並び

| mode | 並び |
|---|---|
| `create` | `goal` → `design` → `audit(design)` → `test` → `verify(before)`（`--test` があるときだけ）→ `implement` → `verify(full)` → `audit(impl)` → `verify(repro)` |
| `update` | `goal` → `audit(baseline)` → `design` → `audit(design)` → `test` → `verify(before)`（`--test` があるときだけ）→ `implement` → `verify(full)` → `audit(impl)` → `verify(repro)` |
| `review` | `goal` → `audit(review)` → `verify(repro)`（実行可能な対象のとき）→ `retro` |

- `create`・`update` では、`audit(design)`・`audit(impl)` の後と `verify(full)` の失敗後に悪かった出来事があれば `retro` を呼び、戻す先を当ててから並びを続ける。`verify(before)` が実装の前に通ったテストの新しい出来事を残せば、`implement` へ進まず `retro`（`gate: "verify:before"`）を呼ぶ（同じ中身のまま通り続けるテストは retro を呼び直さずに進み、報告に開示する）（この差し戻しは周を使わない。「落ちた」の読み分けは [references/design.md](references/design.md#verify-が落ちたの読み分け)）。
- `update` の `audit(baseline)` は `retro` に通さず、目標・方針の層の指摘が出た場合は `design` に進まず `needs_input` で利用者へ返し、それ以外の指摘は `baseline_file` として `design` へ渡す。
- `review` は直さず、`retro` の戻す先（`routes`）と未実証の指摘を報告して完了する。

## 手順

1. 依頼から `mode`（`create` / `update` / `review`）・対象 repo・依頼文（`request.md`）・目標（`goal.md`）・対象ファイル（`--target`。`update` / `review` では必須、`create` では任意）・任意入力（`--decisions` / `--spec` / `--criteria` / `--constraints` / `--input` / `--check` / `--test`）と作業ツリー外の `stateDir` を定める。
   - `--test '<JSON 配列>'` はテストの argv を 1 つだけ固定する（任意）。渡すと verify がテストの検出力を確かめる。流す回数と時間は `loom:verify` の SKILL.md の手順の `--test` の文を見て、渡すかを決める。渡すとき `stateDir` が repo の中なら `init` が拒む。
2. `CLI init --state <stateDir> --mode <mode> --repo <repo> --request <request.md> --goal <goal.md> [--target <file> ...] [任意オプション]` を流す（判断ログに mode 選択が記録される）。
   - 主な任意オプション: `--audit-phases baseline,design,impl`（外した段は `skipped_audits` に開示される）、`--no-exec`（実行できない対象で `verify(repro)` を省き未実証として開示）、`--max-cycles <N>`、`--max-agents-total <N>`、`--max-unit-rounds <N>`、`--audit-max-cycles <N>`、`--audit-max-agents-total <N>`。一覧は [references/design.md](references/design.md)。
3. `CLI next --state <stateDir>` を流し、`stop` が返るまで繰り返す（現在の全体状態は `CLI status --state <stateDir>` で参照できる）。
   - `action: "call"`:
     - `pre_check`（`audit`・`design` の前）がある場合は先に `loom:goal` の `next` を 1 回流す。`goal next` が `complete` 以外（引用元変更による再照合・停止など）を返した場合は、返された `skill`（`audit` / `design`）を実行せず `CLI next` に戻って `goal` を先に完了させる。
     - 返された `max_agents_total`（`design`・`test`・`implement`・`verify`・`audit` に付与。`goal`・`retro` はこの引数を持たない）を、子スキルの `init --max-agents-total <N>`（初期化済みなら `config --max-agents-total <N>`）で反映したうえで、対応するスキルを実行する。`verify(mode: "repro")` を終えたら `CLI mark-repro --state <stateDir> --phase <phase> --key <repro_key>` を流す。
     - `verify` は返された `command` で始める。`init` なら `--mode <mode>`・`--repo`・`checks` の各 `--check`・`test` があれば `--test` を渡し、`before`・`full` なら verify の CLI のその名前のコマンドを流してから、verify の手順のとおり `next` を `complete` まで回す（中断の後も同じ `command` が返り、verify は開いている段から再開する）。
   - `action: "rework"`: 返された `skill` の CLI に `rework --state <stateDir> --file <file>` を流し、成功したら `CLI mark-reworked --state <stateDir> --skill <skill>` を流す。
   - `stop: "needs_input"`:
     - `halted_skill` がある場合は、止まったスキルの CLI へ利用者の回答（`answer` / `dismiss`）を流してから `CLI next` に戻る。
     - `loom` 自身の項目では、`baseline:*`・`route:*`（目標・方針の層）は先に `loom:goal` の CLI（例: `goal answer --id decisions ...`）で利用者の判断を引用元へ反映してから `CLI answer` を流し、続く `goal next` で再照合させる。`cycles#<n>` は続けるなら `CLI answer`、打ち切るなら `CLI dismiss` を流して `CLI next` に戻る。
   - `stop: "limit"`: 利用者が上限を引き上げて続ける場合は `CLI config --state <stateDir> --max-agents-total <N>`（必要に応じて `--max-cycles`・`--audit-max-*` も更新。`halted_skill` がある場合は止まった子スキルの `config` も更新して再開する）を流してから `CLI next` に戻る。続けない場合は `out/loom/status.json` とここまでの成果・`skipped_audits`・`notes` を報告して終える。
   - `stop: "complete"` / `"blocked"`: `out/loom/status.json` と各スキルの成果・未実証の指摘・`skipped_audits`・`notes` を利用者へ報告して終える。
