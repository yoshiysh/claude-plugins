PYTHON ?= python3
NODE ?= node
NPM ?= npm
FIND ?= find
SKILLS_DIR := .agents/skills
VALIDATOR := $(SKILLS_DIR)/skill-creator-best-practices/scripts/quick_validate.py
PORTABILITY := $(SKILLS_DIR)/manage-marketplace-plugin/scripts/check_portability.py
REFERENCES := $(SKILLS_DIR)/manage-marketplace-plugin/scripts/check_references.py
TRACEABILITY := scripts/traceability/cli.mjs
TRACEABILITY_CONFIG := traceability.config.json
VERIFICATION_OUTPUT ?= .artifacts/verification
RUNTIME_DIR := $(SKILLS_DIR)/dynamic-workflow-runner/scripts/runtime
RUNTIME_STAMP := $(RUNTIME_DIR)/node_modules/.package-lock.stamp
LEAN_DIR := plugins/loom/lean

# スキル一覧・tests ディレクトリはどちらも毎回導出する。ハードコードすると、スキルの
# 追加・リネームのたびに検証対象から静かに漏れる（実例: worktree-sync → cleanup-branches の
# リネーム時、unittest の 2 行だけがハードコードのまま残り make test が壊れた）。
SKILLS := $(notdir $(patsubst %/,%,$(wildcard $(SKILLS_DIR)/*/)))
# plugins/*/tests の深さに限るのは、plugins/*/skills/*/tests を SKILLS_DIR 経由と二重に走らせないため。
# unittest は test_*.py を持つ dir だけに絞る（0 件の discover は Python 3.12 以降 exit 5 で失敗する）。
PLUGINS_DIR := plugins
PLUGIN_TEST_ROOTS := $(wildcard $(PLUGINS_DIR)/*/tests)
PLUGIN_TEST_DIRS := $(patsubst %/,%,$(sort $(dir $(wildcard $(PLUGINS_DIR)/*/tests/test_*.py))))
# リポジトリ直下の tests/test_*.py は、複数の plugin のファイルを読むので配布物に入れないテスト。
REPO_TEST_DIRS := $(patsubst %/,%,$(sort $(dir $(wildcard tests/test_*.py))))
TEST_DIRS := $(wildcard $(SKILLS_DIR)/*/tests) $(PLUGIN_TEST_DIRS) $(REPO_TEST_DIRS)
SKILL_NODE_TEST_FILES := $(shell $(FIND) -L $(SKILLS_DIR) -name node_modules -prune -o -type f -path '*/scripts/*.test.mjs' -print 2>/dev/null)
PLUGIN_NODE_TEST_FILES := $(if $(PLUGIN_TEST_ROOTS),$(shell $(FIND) $(PLUGIN_TEST_ROOTS) -name node_modules -prune -o -type f -name '*.test.mjs' -print 2>/dev/null))
REPO_NODE_TEST_FILES := $(shell $(FIND) tests -type f -name '*.test.mjs' -print 2>/dev/null)
NODE_TEST_FILES := $(SKILL_NODE_TEST_FILES) $(PLUGIN_NODE_TEST_FILES) $(REPO_NODE_TEST_FILES) $(wildcard $(LEAN_DIR)/*.test.mjs)
EVAL_RUNNERS := $(shell $(FIND) -L $(SKILLS_DIR) -type f -path '*/evals/run-fixtures.mjs' -print 2>/dev/null)

.PHONY: test test-static-and-python test-node-traceability test-node-other test-rust portability references check runtime-deps core-bin traceability traceability-complete

# plugin が同梱する Rust の crate（plugins/<plugin>/crates/<name>）。一覧は毎回導出する。
PLUGIN_CRATES := $(patsubst %/Cargo.toml,%,$(wildcard $(PLUGINS_DIR)/*/crates/*/Cargo.toml))
CARGO ?= cargo

# Pinned runtime dependencies are installed before discovery executes Node tests.
$(RUNTIME_STAMP): $(RUNTIME_DIR)/package-lock.json
	@cd $(RUNTIME_DIR) && $(NPM) ci --ignore-scripts --no-audit --no-fund
	@mkdir -p $(dir $@) && touch $@

runtime-deps: $(RUNTIME_STAMP)

# loom プラグインの formal-method の決定的な処理を担う実行体 formal-method-core（#264 / #291）。テストターゲットは前提に持つ。
# stamp は crate の src・Cargo.toml・Cargo.lock と、実行体が include_str! で読む core.schema.json・image の材料に依る。
CORE_CRATE := plugins/loom/crates/formal-method-core
CORE_SCHEMA_JSON := plugins/loom/skills/fm-run/references/core.schema.json
CORE_IMAGES := $(shell $(FIND) plugins/loom/containers -type f -print) $(LEAN_DIR)/lean-toolchain $(LEAN_DIR)/lakefile.toml $(wildcard $(LEAN_DIR)/*.lean)
CORE_STAMP := $(CORE_CRATE)/target/release/.core-bin.stamp
CORE_ENV := FORMAL_METHOD_CORE_BIN=$(abspath plugins/loom/crates/formal-method-core/target/release/formal-method-core)
$(CORE_STAMP): $(CORE_CRATE)/Cargo.toml $(CORE_CRATE)/Cargo.lock $(CORE_CRATE)/src/ $(wildcard $(CORE_CRATE)/src/*.rs) $(CORE_SCHEMA_JSON) $(CORE_IMAGES)
	@$(CARGO) build --release --locked --manifest-path $(CORE_CRATE)/Cargo.toml --target-dir $(CORE_CRATE)/target
	@mkdir -p $(dir $@) && touch $@

core-bin: $(CORE_STAMP)

test-static-and-python: runtime-deps references core-bin
	@set -e; for s in $(SKILLS); do \
		echo "── $$s"; \
		$(PYTHON) $(VALIDATOR) $(SKILLS_DIR)/$$s --verbose; \
	done
	@echo "── unittest"
	@$(TEST_ENV) $(PYTHON) scripts/parallel_unittest.py $(TEST_DIRS)
	@set -e; for e in $(EVAL_RUNNERS); do \
		echo "── eval preflight $$e"; \
		$(NODE) $$e; \
	done

# Node の段（とそこから起動される子の node）が、読み込んだモジュールのコンパイル結果を使い回す。
# 置き場は Node の文書の勧めに従い一時ディレクトリの下にする（テストの fixture は乱数の path にでき、cache が溜まり続けるため）。
# target-specific の export にしないのは、前提ターゲット（runtime-deps の npm ci）にまで効くため。
# traceability の段はカバレッジを測る子で無効にする（scripts/traceability/runner.mjs）。
# CLAUDE_PLUGINS_SKIP_FSYNC=1 は、テストの段の中だけ本番コードの fsync を省く（既定は fsync する。macOS の fsync は
# F_FULLFSYNC でマシン全体で 1 本ずつ進み、並列のテストの待ちの大半を占める。スイッチ自体は tests/fsync-switch.test.mjs で確かめる）。
NODE_COMPILE_CACHE_DIR ?= $(or $(TMPDIR),/tmp)/claude-plugins-node-compile-cache
# LOOM_RUNS_ROOT は loom の run の記録の置き場の根（既定は ~/.claude/loom-runs）。テストの段の全てのテストが本物のホームに記録を書かないよう、
# テストを起動するコマンドごとにシェルで mktemp した一時ディレクトリに向ける（make の解析時ではなく実行時に作るので、テストを流さない
# target では作られず、並列の make やテストの段どうしが互いの記録を混ぜない）。
TEST_ENV := CLAUDE_PLUGINS_SKIP_FSYNC=1 LOOM_RUNS_ROOT="$$(mktemp -d "$${TMPDIR:-/tmp}/claude-plugins-loom-runs.XXXXXX")" $(CORE_ENV)
NODE_FOR_TESTS := $(TEST_ENV) NODE_COMPILE_CACHE='$(NODE_COMPILE_CACHE_DIR)' $(NODE)

test-node-traceability: runtime-deps core-bin
	@echo "── Node tests (traceability)"
	@$(NODE_FOR_TESTS) $(TRACEABILITY) --config $(TRACEABILITY_CONFIG) --output $(VERIFICATION_OUTPUT)

test-rust:
	@set -e; for c in $(PLUGIN_CRATES); do \
		echo "── Rust $$c"; \
		$(CARGO) fmt --manifest-path $$c/Cargo.toml --check; \
		$(CARGO) clippy --manifest-path $$c/Cargo.toml --all-targets --locked -q -- -D warnings; \
		$(CARGO) test --manifest-path $$c/Cargo.toml --locked -q; \
	done

test-node-other: runtime-deps core-bin
	@if [ -n "$(NODE_TEST_FILES)" ]; then \
		echo "── Node tests (other)"; \
		$(NODE_FOR_TESTS) scripts/run_node_tests.mjs --config $(TRACEABILITY_CONFIG) -- $(NODE_TEST_FILES); \
	fi

# 合否ゲート。3 つを同時に走らせて全ての終了を待ち、1 つでも失敗したら失敗する。
# 共有の依存導入とビルドを先に済ませ、サブ make が同じディレクトリへ並列に書き込むのを防ぐ。
# レシピに $(MAKE) を字句どおり書くのは、make -n test でもこの行を実行してサブ make に -n を渡すため。
TEST_TARGETS := test-static-and-python test-node-traceability test-node-other test-rust
test: runtime-deps core-bin
	@$(SHELL) scripts/run_make_targets.sh '$(MAKE)' $(TEST_TARGETS)

traceability: runtime-deps core-bin
	@$(CORE_ENV) $(NODE) $(TRACEABILITY) --config $(TRACEABILITY_CONFIG) --output $(VERIFICATION_OUTPUT)

traceability-complete: runtime-deps core-bin
	@$(CORE_ENV) $(NODE) $(TRACEABILITY) --config $(TRACEABILITY_CONFIG) --output $(VERIFICATION_OUTPUT) --complete

# 参照先の実在チェック。こちらは portability と違い合否ゲートにする。
# 「install 先で壊れる書き方か」を分類する check_portability.py と違い、
# 「参照先が今このリポジトリに存在するか」だけを厳密に見るので誤検知が出ない
# （全スキルで 0 件になることを確認済み）。壊れた参照は書き方が正しくても壊れている。
references:
	@echo "── 参照先の実在チェック"
	@$(PYTHON) $(REFERENCES) --quiet && echo "   全スキル ok"

# 配布 portability の一覧。check_portability.py は blocker があっても exit 0 を返すため
# 合否ゲートにはせず、一覧を出して人が読む形にする（既知の false positive が
# 2 件あり、ゲートにすると恒常的に失敗する。詳細は skills-audit.md §4.1b）。
portability:
	@for s in $(SKILLS); do \
		$(PYTHON) $(PORTABILITY) --skill $$s 2>/dev/null | $(PYTHON) -c \
		"import json,sys; d=json.load(sys.stdin); print(('BLOCKER ' if d['has_blockers'] else 'ok      ') + d['skill'] + ('  ' + json.dumps(d['summary'], ensure_ascii=False) if d['summary'] else ''))"; \
	done

# リポジトリ自身の形式モデルの検査。TLC も z3 も image の中で動かす（tests/formal/in-image.sh）ので、要るのはコンテナの実行環境と
# Rust の toolchain（z3 の検査は python3 も）。正常・証人・変異のどれかが合わなければ落ちる。CI は、この FORMAL_CHECKS・bp-prd・method-z3 を流す。
FORMAL_CHECKS := loom-numeric loom-order loom-experiment loom-retro loom-audit-principles fm-tool-dispatch
# loom-unresolved は check にも CI にも載せない（#434 の範囲は個別の入口まで）。
FORMAL_TLC := $(addprefix formal-,$(FORMAL_CHECKS) loom-unresolved bp-prd)
.PHONY: $(FORMAL_TLC) formal-method-z3
$(FORMAL_TLC): formal-%: core-bin
	@$(CORE_ENV) tests/formal/$*/check.sh

# 要求の検査と、z3 の出力の流れ・終了コードの実測。片方が落ちても、もう片方の結果を出す。
formal-method-z3: core-bin
	@status=0; for s in formal-method-requirements/check.py formal-method-skill/z3_streams.py; do \
		$(CORE_ENV) $(PYTHON) -I tests/formal/$$s || status=1; \
	done; exit $$status

# 公開前にまとめて見たいときの入口。
check: test portability $(addprefix formal-,$(FORMAL_CHECKS))

.PHONY: test-isabelle
# 実物の Isabelle のコンテナで run-checks の判定を確かめ、結果の表を出す。image が無ければ作る。コンテナの実行環境が無ければ飛ばさずに失敗する。
test-isabelle:
	@echo '{"adapter":"isabelle"}' | $(CARGO) run --quiet --manifest-path $(CORE_CRATE)/Cargo.toml --locked -- prepare-image
	@LOOM_REQUIRE_CONTAINER=1 $(CARGO) test --manifest-path $(CORE_CRATE)/Cargo.toml --locked \
		--test isabelle_run --test isabelle_pipeline --test isabelle_convergence -- --nocapture --test-threads=1 real_

# 実物の Lean と引用の検証器のコンテナで、run-checks の判定・引用の照合・goal の next を確かめ、結果の表を出す。
# image が無ければ作る。コンテナの実行環境が無ければ飛ばさずに失敗する。
# node の実物のテストは、名前の頭が `real: `。
LEAN_NODE_TESTS := $(LEAN_DIR)/check-evidence.test.mjs plugins/loom/skills/goal/scripts/cli.test.mjs
.PHONY: test-lean
test-lean: core-bin
	@set -e; for tool in lean check-evidence; do \
		echo "{\"adapter\":\"$$tool\"}" | $(CORE_ENV) $(CORE_CRATE)/target/release/formal-method-core prepare-image; \
	done
	@LOOM_REQUIRE_CONTAINER=1 $(CARGO) test --manifest-path $(CORE_CRATE)/Cargo.toml --locked \
		--test lean_run -- --nocapture --test-threads=1 real_
	@LOOM_REQUIRE_CONTAINER=1 $(TEST_ENV) $(NODE) --test --test-name-pattern='^real: ' $(LEAN_NODE_TESTS)

# 実物の z3・TLC・Alloy・clingo・Verus・LemmaScript のコンテナで流すテスト。image が無ければ作る。コンテナの実行環境が無ければ飛ばさずに失敗する。
# crate の実物のテストは、名前の頭が `real_z3`・`real_tlc`・`real_alloy`・`real_clingo`・`real_verus`・`real_lemmascript`。node は、本物の z3 を使うファイルの全体を流す。
Z3_NODE_TESTS = $(shell grep -l skipUnlessTools $(REPO_NODE_TEST_FILES))
.PHONY: test-z3 test-tlc test-alloy test-clingo test-verus test-lemmascript
test-z3 test-tlc test-alloy test-clingo test-verus test-lemmascript: test-%: core-bin
	@echo '{"adapter":"$*"}' | $(CORE_CRATE)/target/release/formal-method-core prepare-image
	@LOOM_REQUIRE_CONTAINER=1 $(CARGO) test --manifest-path $(CORE_CRATE)/Cargo.toml --locked \
		--tests -- --nocapture --test-threads=1 real_$*
	$(if $(filter z3,$*),@LOOM_REQUIRE_CONTAINER=1 $(TEST_ENV) $(NODE) --test $(Z3_NODE_TESTS))
