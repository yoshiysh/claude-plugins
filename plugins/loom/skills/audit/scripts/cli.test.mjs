// audit-cli.mjs の単体テスト: init（goal 契約の性質照合）・reframe・config・hint・status・answer・判断ログ・--context。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, crateTargetDir, readContract, readLog } from '../../ledger/scripts/api.mjs'
import { cli, putContract, putFile, setup, validGoalContract } from './test-harness.mjs'

test('init: out/goal/goal.json が無ければ拒み、unmet が残る goal.json も拒む', (t) => {
  const s1 = setup(t, { goal: null, init: false })
  const r1 = cli(...s1.initArgv)
  assert.equal(r1.code, 2)
  assert.match(r1.error, /goal\.json/)

  const s2 = setup(t, {
    goal: validGoalContract({ unmet: [{ id: 'O1', outcome: '未対応の成果', quotes: [{ source: 'request', quote: '仕様どおりに動くか確かめて' }] }] }),
    init: false,
  })
  const r2 = cli(...s2.initArgv)
  assert.equal(r2.code, 2)
  assert.match(r2.error, /unmet/)
})

test('旧契約は Lean の照合結果があるまで init・next で使えない', (t) => {
  const goal = validGoalContract()
  const s = setup(t, { goal, verified: false, init: false })
  const init = cli(...s.initArgv)
  assert.equal(init.code, 2)
  assert.match(init.error, /(?<![:\w])goal の next/)
  assert.doesNotMatch(init.error, /loom:goal/)
  s.putGoal(goal)
  assert.equal(cli(...s.initArgv).code, 0)
  s.putGoal(goal, false)
  const next = cli('next', '--state', s.state)
  assert.equal(next.code, 2)
  assert.match(next.error, /(?<![:\w])goal の next/)
  assert.doesNotMatch(next.error, /loom:goal/)
  s.putGoal(goal)
  assert.equal(cli('next', '--state', s.state).code, 0)
})

for (const [condition, statusChange] of [
  ['Lean の照合済み版がない場合', { verified_goal_version: undefined, verified_inputs: undefined }],
  ['Goal が未完了の場合', { stopped: null }],
]) {
  test(`reframe: ${condition}は枠を変えずに拒む`, (t) => {
    const s = setup(t, { phase: 'design' })
    assert.equal(s.r.code, 0)
    const phase = readContract(s.state, KIND.AUDIT_PHASE)
    const status = readContract(s.state, KIND.GOAL_STATUS)
    putContract(s.state, 'goal', 'status.json', { ...status, ...statusChange })

    const argv = ['reframe', '--state', s.state, '--phase', 'impl', '--target', s.targetPaths[0]]
    const refused = cli(...argv)
    assert.equal(refused.code, 2)
    assert.match(refused.error, /(?<![:\w])goal の next/)
    assert.doesNotMatch(refused.error, /loom:goal/)
    assert.deepEqual(readContract(s.state, KIND.AUDIT_PHASE), phase)

    putContract(s.state, 'goal', 'status.json', status)
    assert.equal(cli(...argv).code, 0)
    assert.equal(readContract(s.state, KIND.AUDIT_PHASE).phase, 'impl')
  })
}

test('init: goal.json が unmet 0 件なら受理し、phase.json と status-<label>.json を契約スキーマどおりに書く', (t) => {
  const s = setup(t, { phase: 'design' })
  assert.equal(s.r.code, 0)
  assert.equal(s.r.phase, 'design')
  const ph = readContract(s.state, KIND.AUDIT_PHASE)
  assert.equal(ph.phase, 'design')
  assert.equal(ph.phase_start.cycle, 1)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-design.json' })
  assert.equal(st.goal_version, 'goal-v1')
  assert.equal(st.units.length, 1)
  assert.equal(st.coverage.total, 1)
})

test('init: --phase 未指定なら status-default.json に書き、不正な --phase や --link は拒む', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-default.json' })
  assert.equal(st.phase, null)

  const badPhase = setup(t, { phase: 'Bad/Phase', init: false })
  assert.equal(cli(...badPhase.initArgv).code, 2)

  const badLink = setup(t, { args: ['--link', '[unclosed'], init: false })
  assert.equal(cli(...badLink.initArgv).code, 2)
})

test('reframe: 同段・同枠なら kept: true で持ち越し、別段や目標変更なら phase_records に退避して kept: false', (t) => {
  const s = setup(t, { phase: 'design' })
  assert.equal(s.r.code, 0)
  const r1 = cli('reframe', '--state', s.state, '--phase', 'design', '--target', s.targetPaths[0])
  assert.equal(r1.code, 0)
  assert.equal(r1.kept, true)
  assert.equal(readContract(s.state, KIND.AUDIT_PHASE).phase_start.reframes, 1)

  const f2 = putFile(s.repo, 'impl.mjs', 'export const x = 1\n')
  const r2 = cli('reframe', '--state', s.state, '--phase', 'impl', '--target', f2)
  assert.equal(r2.code, 0)
  assert.equal(r2.kept, false)
  const ph = readContract(s.state, KIND.AUDIT_PHASE)
  assert.equal(ph.phase, 'impl')
  assert.equal(ph.phase_start.reframes, 0)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.phases.length, 1)
  assert.equal(st.phases[0].phase, 'design')
})

test('config と hint: 上限変更は判断ログに残り、hint は H<n> で足せる', (t) => {
  const s = setup(t, { phase: 'design' })
  const h = cli('hint', '--state', s.state, '--text', '境界条件を重点的に見る')
  assert.equal(h.code, 0)
  assert.equal(h.id, 'H1')

  const c = cli('config', '--state', s.state, '--max-cycles', '4', '--max-agents-total', '100')
  assert.equal(c.code, 0)
  assert.deepEqual(c.config, { max_cycles: 4, max_agents_total: 100 })
  const rows = readLog(s.state)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'limit')
  assert.equal(rows[0].skill, 'audit')
})

test('answer: 目標自体の修正（goal 等）は台帳に無い id として拒む', (t) => {
  const s = setup(t)
  const r = cli('answer', '--state', s.state, '--id', 'goal', '--text', '書き換え')
  assert.equal(r.code, 2)
})

test('--context: 参照ファイルは units / coverage に数えず context に載せる', (t) => {
  const s = setup(t, { contexts: { 'ref.md': '# 参照\n\n既存の規約。\n' } })
  assert.equal(s.r.code, 0)
  const st = cli('status', '--state', s.state)
  assert.equal(st.code, 0)
  assert.equal(st.units.length, 1)
  assert.equal(st.context.length, 1)
  assert.equal(st.coverage.total, 1)
})

test('init --seeds: 不正な要素（null・空 object・非文字列）は台帳を作らず終了状態 2 で拒む', (t) => {
  for (const bad of [[null], [{}], [{ id: 5 }], [{ path: '' }]]) {
    const s = setup(t, { init: false })
    const f = putFile(s.d, 'seeds.json', JSON.stringify(bad))
    const r = cli(...s.initArgv, '--seeds', f)
    assert.equal(r.code, 2, JSON.stringify(bad))
  }
  // 正しい seeds なら init と status 書出が通る
  const ok = setup(t, { init: false })
  const f = putFile(ok.d, 'seeds.json', JSON.stringify([{ id: 'S1', path: 'doc.md', substring: '終了状態' }]))
  const r = cli(...ok.initArgv, '--seeds', f)
  assert.equal(r.code, 0)
  const st = readContract(ok.state, KIND.AUDIT_STATUS, { file: 'status-default.json' })
  assert.equal(st.calibration.total, 1)
  assert.deepEqual(st.calibration.missed, ['S1'])
})

test('candidates は比較位置だけを返し、台帳・判定を持たず、解析失敗を空の成功にしない', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const pr = putFile(repo, 'pr.md', 'PR-A01 保管期間は90日')
  const sp = putFile(repo, 'sp.md', 'SP-B01 PR-A01 60日')
  const old = putFile(repo, 'old.md', 'PR-A01 保管期間は60日\nSP-B01 PR-A01 60日')
  const args = ['candidates', '--target', pr, '--target', sp, '--previous', old]
  const r = cli(...args)
  assert.equal(r.code, 0, r.error)
  assert.equal(r.mode, 'candidates_only')
  assert.deepEqual(r.pairs, [['changed_pr_unchanged_sp', 0, 1]])
  assert.equal(r.sites[1].name, 'SP-B01')
  for (const k of ['stop', 'findings', 'coverage']) assert.equal(Object.hasOwn(r, k), false)
  assert.equal(cli(...args, '--state', repo).code, 2)
  assert.equal(cli('candidates').code, 2)
  assert.notEqual(cli('candidates', '--target', putFile(repo, 'bad.rs', 'fn bad(')).code, 0)
})

for (const [eol, name] of [['\n', 'LF'], ['\r\n', 'CRLF']]) {
  for (const last of ['', eol]) {
    test(`candidates は code fence の後ろの変更を見落とさない（${name}・末尾改行${last ? 'あり' : 'なし'}）`, (t) => {
      const { repo } = setup(t, { init: false, goal: null })
      const pr = (days) => ['#### PR-AUTH-01 復元', '```sh', '# 期限の確認', '```', `復元期限は${days}日にしなければならない`].join(eol) + last
      const sp = putFile(repo, 'sp.md', ['#### SP-AUTH-01 復元', '```sh', '# 確認', '```', 'PR-AUTH-01'].join(eol) + last)
      const r = cli('candidates', '--target', putFile(repo, 'new.md', pr(7)), '--target', sp, '--previous', putFile(repo, 'old.md', pr(30)), '--previous', sp)
      assert.equal(r.code, 0, r.error)
      assert.deepEqual(r.pairs, [['changed_pr_unchanged_sp', 0, 1]])
      assert.deepEqual([r.sites[0].end, r.sites[1].end], [5, 5])
    })
  }
}

test('candidates はビルド済みバイナリを再利用し、相対 CARGO_TARGET_DIR・古い実行体の作り直し・失敗理由を扱う', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const small = putFile(repo, 'pr.md', 'PR-A01 保管期間は90日')
  const big = putFile(repo, 'big.md', 'x\n'.repeat(500_000))
  const bin = path.join(repo, 'bin')
  mkdirSync(bin)
  const beforePath = process.env.PATH
  const beforeTarget = process.env.CARGO_TARGET_DIR
  const beforeCwd = process.cwd()
  t.after(() => {
    process.chdir(beforeCwd)
    process.env.PATH = beforePath
    if (beforeTarget === undefined) delete process.env.CARGO_TARGET_DIR
    else process.env.CARGO_TARGET_DIR = beforeTarget
  })

  // 初回ビルド済みの既定 target で 1 回実行した後、PATH から cargo を消してもバイナリ直接実行で通る
  assert.equal(cli('candidates', '--target', small).code, 0)
  process.env.PATH = bin
  const reused = cli('candidates', '--target', small)
  assert.equal(reused.code, 0, reused.error)
  assert.equal(reused.mode, 'candidates_only')

  // crateDir 以外の cwd から相対 CARGO_TARGET_DIR を渡しても、build 先と実行先が一致して成功する
  process.env.PATH = beforePath
  process.chdir(repo)
  process.env.CARGO_TARGET_DIR = 'rel-target'
  const relOk = cli('candidates', '--target', small)
  assert.equal(relOk.code, 0, relOk.error)
  assert.equal(relOk.mode, 'candidates_only')

  // 未ビルドの CARGO_TARGET_DIR で cargo が無ければ ENOENT を返す
  process.env.PATH = bin
  const freshTarget = path.join(repo, 'target')
  process.env.CARGO_TARGET_DIR = freshTarget
  const missing = cli('candidates', '--target', small)
  assert.equal(missing.code, 1)
  assert.match(missing.error, /ENOENT/)

  // バイナリが stdin を読まずに落ちたときは EPIPE と stderr の理由を両方返す
  const releaseDir = path.join(crateTargetDir('audit-graph'), 'release')
  mkdirSync(releaseDir, { recursive: true })
  const fakeBin = path.join(releaseDir, process.platform === 'win32' ? 'audit-graph.exe' : 'audit-graph')
  writeFileSync(fakeBin, '#!/bin/sh\necho "stdin を読まない理由" >&2\nexit 1\n', { mode: 0o755 })
  const unread = cli('candidates', '--target', big)
  assert.equal(unread.code, 1)
  assert.match(unread.error, /EPIPE/)
  assert.match(unread.error, /stdin を読まない理由/)

  // 実行体がソースより古ければ作り直し、cargo の失敗理由を返す（古い実行体は起動しない）
  writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\necho "build の失敗理由" >&2\nexit 101\n', { mode: 0o755 })
  writeFileSync(fakeBin, '#!/bin/sh\necho \'{"mode":"stale_binary"}\'\n', { mode: 0o755 })
  utimesSync(fakeBin, 0, 0)
  const failed = cli('candidates', '--target', small)
  assert.equal(failed.code, 1)
  assert.match(failed.error, /build の失敗理由/)
})

test('candidates は一般見出しのリンク切れ・数値齟齬・同一ファイル重複・多段ドリフトを返す', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const prOld = putFile(repo, 'old/prd.md', '#### PR-AUTH-01 復元\nアカウントの復元期限は 30 日とする。\n')
  const prNew = putFile(repo, 'cur/prd.md', '#### PR-AUTH-01 復元\nアカウントの復元期限は 7 日とする。\n#### PR-AUTH-02 猶予\nアカウントの復元期限は 30 日とする。\n')
  const sp = putFile(repo, 'cur/spec.md', '#### SP-AUTH-01 仕様\nPR-AUTH-01 に従い 30 日保持する。\n')
  const design = putFile(repo, 'cur/design.md', '## 認証設計\nSP-AUTH-01 を実装する設計。\n')
  const readme = putFile(repo, 'cur/README.md', '## 運用\n[認証設計](design.md#認証設計) と [欠落](missing.md) を参照。\n')
  const r = cli(
    'candidates',
    '--target', prNew, '--target', sp, '--target', design, '--target', readme,
    '--previous', prOld, '--previous', sp, '--previous', design, '--previous', readme,
  )
  assert.equal(r.code, 0, r.error)
  assert.deepEqual(r.unresolved, [])
  assert.deepEqual(r.unresolved_links, [{ file: 3, line: 2, target: 'missing.md', reason: 'file_not_in_targets' }])
  assert.deepEqual(r.uncompared_files, [])
  assert.deepEqual(r.same_file_overlaps, [[0, 1]])
  assert.ok(r.numeric_conflicts.some((c) => c.unit === '日' && c.value_a === '7' && c.value_b === '30'))
  assert.ok(r.drift_paths.some((d) => d.from === 0 && d.to === 4 && d.path.length === 4))
  assert.ok(r.pairs.some(([kind, a, b]) => kind === 'stale_downstream' && a === 0 && b === 4))
})

test('candidates は TypeScript コードと文書↔コードの橋・多段ドリフトを抽出し、構文エラーを拒む', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const prOld = putFile(repo, 'old/prd.md', '#### PR-AUTH-01 復元\n復元期限は 30 日。\n')
  const prNew = putFile(repo, 'cur/prd.md', '#### PR-AUTH-01 復元\n復元期限は 7 日。\n')
  const sp = putFile(repo, 'cur/spec.md', '#### SP-AUTH-01 仕様\nPR-AUTH-01 を `verify_token` で実装する。\n')
  const authTs = putFile(repo, 'cur/src/auth.ts', '// SP-AUTH-01\nexport function verify_token(d: number) { return d <= 30; }\n')
  const testTs = putFile(repo, 'cur/src/auth.test.ts', "import { verify_token } from './auth';\ntest('expiry', () => { verify_token(30); });\n")
  const r = cli(
    'candidates',
    '--target', prNew, '--target', sp, '--target', authTs, '--target', testTs,
    '--previous', prOld, '--previous', sp, '--previous', authTs, '--previous', testTs,
  )
  assert.equal(r.code, 0, r.error)
  assert.ok(r.pairs.some(([kind, a, b]) => kind === 'bridge' && a === 1 && b === 2))
  assert.ok(r.pairs.some(([kind, a, b]) => kind === 'call' && a === 2 && b === 3))
  assert.ok(r.drift_paths.some((d) => d.from === 0 && d.to === 3 && d.path.length === 4))
  assert.notEqual(cli('candidates', '--target', putFile(repo, 'bad.ts', 'function broken( {')).code, 0)
})

test('candidates は DRY・SSoT・KISS・YAGNI の原則検出結果（principles）を返す', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const pr = putFile(repo, 'docs/prd.md', '#### PR-TTL-01 期限\nキャッシュ期限は 3600 秒。\n')
  const rs = putFile(
    repo,
    'src/cache.rs',
    [
      'pub fn api(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32) -> i32 { let _ = (a, b, c, d, e, f); 60 * 60 }',
      'pub fn other() -> i32 { 3600 }',
      'fn unused_internal() -> i32 { 3600 }',
    ].join('\n'),
  )
  const r = cli('candidates', '--target', pr, '--target', rs)
  assert.equal(r.code, 0, r.error)
  const rules = new Set(r.principles.map((p) => p.rule))
  assert.ok(rules.has('dry_magic_number'))
  assert.ok(rules.has('ssot_scattered_value'))
  assert.ok(rules.has('kiss_parameter_count'))
  assert.ok(rules.has('yagni_unreferenced'))
})

test('candidates は文書に書いたリポジトリ相対のコードパスと、コメントだけの ID 参照から橋を張る', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const design = putFile(repo, 'docs/design.md', '## 認証\n実装は `src/auth.ts` に置く。\n')
  const spec = putFile(repo, 'docs/spec.md', '#### SP-AUTH-01 仕様\n期限を検証する。\n')
  const authTs = putFile(repo, 'src/auth.ts', '// SP-AUTH-01\nexport function verify(d: number) { return d <= 30; }\n')
  const r = cli('candidates', '--target', design, '--target', spec, '--target', authTs)
  assert.equal(r.code, 0, r.error)
  assert.deepEqual(r.pairs, [['bridge', 0, 2], ['bridge', 1, 2]])
})

test('candidates は循環依存・境界違反・ボトルネック・層間孤立の構造診断（structure）を返す', (t) => {
  const { repo } = setup(t, { init: false, goal: null })
  const files = {
    'docs/design.md': '## 設計\n`alpha_fn` を提供する。\n',
    'src/a.ts': "import { beta_fn } from './b';\nexport function alpha_fn() { return beta_fn(); }\n",
    'src/b.ts': "import { alpha_fn } from './a';\nimport { fixture } from './b.test';\nexport function beta_fn() { return alpha_fn() + fixture(); }\n",
    'src/b.test.ts': 'export function fixture() { return 1; }\n',
  }
  const targets = Object.entries(files).flatMap(([name, text]) => ['--target', putFile(repo, name, text)])
  const r = cli('candidates', ...targets)
  assert.equal(r.code, 0, r.error)
  const { cycles, boundary_violations: violations, bottlenecks, layer_orphans: orphans } = r.structure
  assert.deepEqual(cycles, [
    { scope: 'file', certainty: 'fact', members: [1, 2] },
    { scope: 'node', certainty: 'fact', members: [1, 2] },
  ])
  assert.deepEqual(violations.map(({ detail, ...rest }) => rest), [
    { dependent: 2, dependency: 3, certainty: 'fact', rule: 'builtin:impl_depends_on_test' },
  ])
  assert.deepEqual(bottlenecks[0], { node: 0, fan_in: 1, fan_out: 0, downstream_reach: 2, downstream_layers: 2 })
  assert.deepEqual(orphans.map(({ detail, ...rest }) => rest), [
    { kind: 'impl_without_doc', node: 2 },
    { kind: 'impl_without_test', node: 1 },
    { kind: 'impl_without_test', node: 2 },
  ])
  for (const { detail } of [...violations, ...orphans]) assert.equal(typeof detail, 'string')
})
