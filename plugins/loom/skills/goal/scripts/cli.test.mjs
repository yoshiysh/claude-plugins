// goal の CLI のテスト（references/design.md「CLI」「次の 1 手」「回答」「契約ファイル」「テストの置き場」）。
// 振る舞いは CLI の出力と読み出しの口（readContract・readLog）だけで照らし、台帳の中を開かない。名前の頭の [file:line] は写した移設元のケース。
// INV-2: 読み出しの口に渡す stateDir の束縛は、CLI の引数と読み出しの口にだけ渡す（node:fs と道具の関数に渡さない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CRITERION_KINDS, KIND, canon, readContract, readLog } from '../../ledger/scripts/api.mjs'
import { C, KIND_MEANINGS, framePathProblems } from './goal-core.mjs'
import { DEFAULT_FILES, REAL, REQUEST, checkerInput, cli, defaultResult, fakeAgent, fakeChecker, kindsAll, linkIntoState, newState, put, putInState, setEnv, setup, useRealRuntime } from './test-harness.mjs'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const gapAgent = (outcomes) => fakeAgent((q) => ({ outcomes, kinds: kindsAll(q) }))
const GAP = [
  { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
  { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] },
]

// ---------------- init ----------------

test('init: 台帳と status.json を作り { ok, state } を返す。status は共通の欄だけで、目標の契約はまだ無い', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.equal(s.r.ok, true)
  assert.equal(typeof s.r.state, 'string')
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.ok(st, 'init が status.json を書く')
  assert.equal(st.cycle, 1)
  assert.deepEqual(st.unseen, [])
  assert.equal(st.pending, null)
  assert.equal(st.agents_total, 0)
  assert.equal(readContract(s.state, KIND.GOAL), null, '照合の前は goal.json が無い')
  const status = cli('status', '--state', s.state)
  assert.equal(status.code, 0)
  const { code, ...rest } = status
  assert.deepEqual(rest, st, 'status は status.json と同じ中身')
})

test('init: stateDir が無い・既に台帳がある stateDir を拒む（終了状態 2、{ ok: false, error }）', (t) => {
  const s = setup(t)
  const again = cli(...s.initArgv)
  assert.equal(again.code, 2, JSON.stringify(again))
  assert.equal(again.ok, false)
  assert.equal(typeof again.error, 'string')
  const missing = cli(...s.initArgv.map((x) => (x === s.state ? path.join(s.d, 'none') : x)))
  assert.equal(missing.code, 2, JSON.stringify(missing))
  assert.equal(missing.ok, false)
})

test('init: --goal か --request が無ければ拒む', (t) => {
  const s = setup(t, { init: false })
  const drop = (flag) => { const a = [...s.initArgv]; const i = a.indexOf(flag); a.splice(i, 2); return a }
  for (const flag of ['--goal', '--request']) {
    const r = cli(...drop(flag))
    assert.equal(r.code, 2, `${flag}: ${JSON.stringify(r)}`)
  }
  assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない（同じ stateDir の正しい init が通る）')
})

test('init: 入力・対象・参照のファイルが読めなければ blocked（cause: input）と missing で拒み、台帳を作らない', (t) => {
  const s = setup(t, { init: false })
  const none = path.join(s.dir, 'none.md')
  for (const [flag, replaced] of [['--decisions', s.p('decisions.md')], ['--goal', s.p('goal.md')], ['--target', null], ['--context', null]]) {
    const a = replaced ? s.initArgv.map((x) => (x === replaced ? none : x)) : [...s.initArgv, flag, none]
    const r = cli(...a)
    assert.equal(r.code, 2, `${flag}: ${JSON.stringify(r)}`)
    assert.equal(r.stop, 'blocked', flag)
    assert.equal(r.cause, 'input', flag)
    assert.ok(JSON.stringify(r.missing).includes(none), `${flag}: missing に読めないファイル: ${JSON.stringify(r)}`)
  }
  assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない')
})

test('init: stateDir の中の入力ファイル（path と、外の symlink から realpath で中に解けるもの）を拒み、台帳を作らない', (t) => {
  const s = setup(t, { init: false })
  for (const [name, flag] of [['goal.md', '--goal'], ['request.md', '--request'], ['decisions.md', '--decisions'], ['criteria.md', '--criteria'], ['constraints.md', '--constraints']]) {
    const inside = putInState(s.state, `inputs/${name}`, DEFAULT_FILES[name])
    const r = cli(...s.initArgv.map((x) => (x === s.p(name) ? inside : x)))
    assert.equal(r.code, 2, `${flag}: ${JSON.stringify(r)}`)
  }
  const spec = putInState(s.state, 'inputs/spec.md', '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n')
  assert.equal(cli(...s.initArgv, '--spec', spec).code, 2, '--spec も stateDir の中を拒む')
  putInState(s.state, 'inputs/goal-link-target.md', DEFAULT_FILES['goal.md'])
  const link = linkIntoState(s.state, 'inputs/goal-link-target.md', path.join(s.dir, 'goal-link.md'))
  const viaLink = cli(...s.initArgv.map((x) => (x === s.p('goal.md') ? link : x)))
  assert.equal(viaLink.code, 2, `realpath が stateDir の中なら拒む: ${JSON.stringify(viaLink)}`)
  assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない')
})

test('[coverage-build/scripts/build.test.mjs:285] init: 引用の無い項目と、依頼文・決定の記録に無い引用を拒否し、台帳を作らない', (t) => {
  const s = setup(t, { init: false })
  const cases = [
    ['no-cite', '- G1: 値を計算する関数と、その使い方の文書\n', /G1: 引用が無い/],
    ['fake', '- G1: 値を計算する関数と、その使い方の文書 〔request: 依頼文のどこにも無い架空の一文である〕\n', /request に逐語で無い/],
    ['bad-src', '- G1: 値を計算する関数 〔memo: 値を計算する関数を作り、使い方を書いてほしい〕\n', /引用元が/],
    ['prose', '値を計算する関数と、その使い方の文書\n', /「- 」で始まらない/],
  ]
  for (const [name, text, re] of cases) {
    const g = put(s.dir, `goal-${name}.md`, text)
    const r = cli('init', '--state', s.state, '--repo', s.repo, '--request', s.p('request.md'), '--decisions', s.p('decisions.md'), '--goal', g)
    assert.equal(r.code, 2, name)
    assert.match(JSON.stringify(r.problems || r.error), re, name)
  }
  const cBad = put(s.dir, 'c-bad.md', '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n')
  const r = cli('init', '--state', s.state, '--repo', s.repo, '--request', s.p('request.md'), '--goal', s.p('goal.md'), '--constraints', cBad)
  assert.equal(r.code, 2, '決定の記録を渡さずに decisions を引けない')
  assert.match(JSON.stringify(r.problems), /D1: 引用元が/)
  assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない')
})

test('[coverage-build/scripts/build.test.mjs:388] init: 依頼文の空でない 1 行の全体は短くても引ける（前後の空白を除く）', (t) => {
  const s = setup(t, { files: { 'request.md': '値を計算する関数を作り、使い方を書いてほしい。\n\n  直してやり直す  \nなお依存は足さない\n', 'goal.md': '- G1: 直してやり直す 〔request: 直してやり直す〕\n', 'decisions.md': null, 'criteria.md': null, 'constraints.md': null } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
})

// ---------------- 仕様（--spec） ----------------

const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
const SPEC_CRITERIA = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 入力が負の数なら 0 を返す 〔spec: 入力が負の数なら 0 を返す〕\n- AC3: 結果は整数 〔spec: 結果は整数で返す〕\n'
const withSpec = (t, { spec = SPEC, criteria = SPEC_CRITERIA, init = true } = {}) => setup(t, { files: { 'spec.md': spec, 'criteria.md': criteria }, init })

test('[coverage-build/scripts/goal-spec.test.mjs:25] init --spec: 〔spec: …〕の逐語の引用を受け、短い引用は仕様の 1 行の全体（「- 」と ID を除く）なら受ける。照合の後の契約に仕様の指紋が載る', async (t) => {
  const s = withSpec(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const g = readContract(s.state, KIND.GOAL)
  assert.deepEqual(g.criteria.find((c) => c.id === 'AC2').cites, [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }])
  assert.equal(g.sources.spec, sha(SPEC.trim()))
})

test('[coverage-build/scripts/goal-spec.test.mjs:33] init --spec: ハイフンや小文字を含む ID（RS-004:・sp-auth-1:）の箇条も、ID を除いた本文の全体なら 12 字未満で引ける', async (t) => {
  const spec = '# 仕様\n\n- RS-004: 結果は整数で返す\n- sp-auth-1: 負なら 0 を返す\n'
  const criteria = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 整数 〔spec: 結果は整数で返す〕\n- AC3: 負なら 0 〔spec: 負なら 0 を返す〕\n'
  const s = withSpec(t, { spec, criteria })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).criteria.slice(1).map((c) => c.cites), [[{ source: 'spec', quote: '結果は整数で返す' }], [{ source: 'spec', quote: '負なら 0 を返す' }]])
})

test('[coverage-build/scripts/goal-spec.test.mjs:41] init: --spec が無いのに〔spec: …〕を書いた行と、仕様に逐語で無い引用・12 字未満の部分の引用を拒否し、台帳を作らない', (t) => {
  const s = setup(t, { init: false, files: { 'criteria.md': SPEC_CRITERIA } })
  const a = cli(...s.initArgv)
  assert.equal(a.code, 2)
  assert.match(JSON.stringify(a.problems), /AC2: 引用元が request・decisions のどれでもない: spec（spec は --spec で仕様を渡したときだけ引ける）/)
  const spec = put(s.dir, 'spec.md', SPEC)
  for (const [name, criteria, re] of [
    ['fake', '- AC2: 負の数 〔spec: 仕様のどこにも無い架空の一文である〕\n', /AC2: 引用が spec に逐語で無い/],
    ['short', '- AC2: 負の数 〔spec: 負の数なら 0〕\n', /AC2: 引用が 12 字未満/],
  ]) {
    const c = put(s.dir, `criteria-${name}.md`, criteria)
    const b = cli(...s.initArgv.map((x) => (x === s.p('criteria.md') ? c : x)), '--spec', spec)
    assert.equal(b.code, 2, name)
    assert.match(JSON.stringify(b.problems), re, name)
  }
  const ok = cli(...s.initArgv.map((x) => (x === s.p('criteria.md') ? put(s.dir, 'criteria-ok.md', DEFAULT_FILES['criteria.md']) : x)))
  assert.equal(ok.code, 0, '拒んだ init は台帳を作らない')
})

test('[coverage-audit/scripts/goal-spec.test.mjs:29・37・101] init --spec: 監査の依頼の形でも、仕様の 1 行の全体は受け、--spec の無い〔spec: …〕と逐語で無い引用は拒む', (t) => {
  const AUDIT_REQUEST = '対象の文書を観点ごとにレビューしてほしい'
  const AUDIT_SPEC = '# 仕様\n\n- R1: 指摘ごとに本文の逐語の引用を付ける\n- R2: 節ごとに読む\n'
  const goal = `- G1: 対象の文書を観点ごとに確かめた指摘の一覧 〔request: ${AUDIT_REQUEST}〕\n`
  const criteria = '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n'
  const base = { 'request.md': AUDIT_REQUEST, 'goal.md': goal, 'criteria.md': criteria, 'decisions.md': null, 'constraints.md': null }
  const a = setup(t, { files: { ...base, 'spec.md': AUDIT_SPEC } })
  assert.equal(a.r.code, 0, JSON.stringify(a.r))
  const b = setup(t, { files: base })
  assert.equal(b.r.code, 2)
  assert.match(JSON.stringify(b.r.problems), /AC1: 引用元が request のどれでもない: spec（spec は --spec で仕様を渡したときだけ引ける）/)
  const c = setup(t, { files: { ...base, 'spec.md': AUDIT_SPEC, 'criteria.md': '- AC1: 引用 〔spec: 仕様のどこにも無い架空の一文である〕\n' } })
  assert.equal(c.r.code, 2)
  assert.match(JSON.stringify(c.r.problems), /AC1: 引用が spec に逐語で無い/)
  const spec2 = '# 仕様\n\n- RS-004: 節ごとに読む\n- sp-auth-1: 指摘を返す\n'
  const d = setup(t, { files: { ...base, 'spec.md': spec2, 'criteria.md': '- AC1: 節ごとに読む 〔spec: 節ごとに読む〕\n- AC2: 指摘を返す 〔spec: 指摘を返す〕\n' } })
  assert.equal(d.r.code, 0, JSON.stringify(d.r))
})

// ---------------- path の照合 ----------------

// coverage-audit の frame-paths.test.mjs の repo の形: src/doc.md（対象）・src/extra.md（対象でない実在のファイル）・ref/decision.md（参照）。
const FP_REQUEST = '対象の文書を観点ごとにレビューしてほしい'
const fpCite = (text) => text.split('\n').filter((l) => l.trim()).map((l) => `${l} 〔request: ${FP_REQUEST}〕`).join('\n') + '\n'
function fpRepo(t) {
  const s = setup(t, { init: false, files: { 'request.md': FP_REQUEST, 'decisions.md': null, 'criteria.md': null, 'constraints.md': null, 'material.md': null } })
  const doc = put(path.join(s.repo, 'src'), 'doc.md', '# 文書\n\n## 節\nこの節は対象の文書の主張を一つだけ述べる本文の行である。\n')
  const extra = put(path.join(s.repo, 'src'), 'extra.md', '# 別\n\nこの文書は対象に渡さない別の文書の本文の行である。\n')
  const ref = put(path.join(s.repo, 'ref'), 'decision.md', '# 参照\n\n## 決定\n参照の文書は、書き込みの前に必ず lock を取ると決めている。\n')
  let n = 0
  const init = ({ goal = '- G1: 対象の文書を観点ごとに確かめた指摘の一覧', criteria = null, constraints = null, extra: more = [], repoArg = true } = {}) => {
    n++
    const argv = ['init', '--state', newState(s.d, `fp-${n}`), '--goal', put(s.dir, `goal-${n}.md`, fpCite(goal)), '--request', s.p('request.md'),
      ...(criteria ? ['--criteria', put(s.dir, `criteria-${n}.md`, fpCite(criteria))] : []),
      ...(constraints ? ['--constraints', put(s.dir, `constraints-${n}.md`, fpCite(constraints))] : []),
      '--target', doc, ...(repoArg ? ['--repo', s.repo] : []), ...more]
    return { argv, out: cli(...argv) }
  }
  return { s, doc, extra, ref, init }
}
const mentions = (out, word) => JSON.stringify(out.problems || []).includes(word)

test('[coverage-audit/scripts/frame-paths.test.mjs:53] path の照合（init）: 目標の本文が、repo に実在し --target にも --context にも無い path を挙げれば problems で拒む', (t) => {
  const r = fpRepo(t)
  const { out } = r.init({ goal: '- G1: src/extra.md の手順も確かめた指摘の一覧' })
  assert.equal(out.code, 2, JSON.stringify(out))
  assert.ok(mentions(out, 'src/extra.md'), JSON.stringify(out))
})

test('[coverage-audit/scripts/frame-paths.test.mjs:61] path の照合（init）: 基準・制約の本文の path も照らす', (t) => {
  const r = fpRepo(t)
  const a = r.init({ criteria: '- AC1: 指摘は src/extra.md の規則にも結ぶ' })
  assert.equal(a.out.code, 2, JSON.stringify(a.out))
  assert.ok(mentions(a.out, 'src/extra.md'))
  const c = r.init({ constraints: '- D1: src/extra.md の形を変えない' })
  assert.equal(c.out.code, 2, JSON.stringify(c.out))
  assert.ok(mentions(c.out, 'src/extra.md'))
})

test('[coverage-audit/scripts/frame-paths.test.mjs:71] path の照合（init）: 実在しない path は照らさず、--target か --context にある path は受け付ける', (t) => {
  const r = fpRepo(t)
  assert.equal(r.init({ goal: '- G1: src/none.md の手順も確かめた指摘の一覧' }).out.code, 0, '実在しない path は照らさない')
  assert.equal(r.init({ goal: '- G1: src/doc.md の手順を確かめた指摘の一覧' }).out.code, 0, '対象の path は受け付ける')
  assert.equal(r.init({ goal: '- G1: ref/decision.md の決定に照らした指摘の一覧', extra: ['--context', r.ref] }).out.code, 0, '参照に渡した path は受け付ける')
  assert.equal(r.init({ goal: '- G1: src/extra.md の手順も確かめた指摘の一覧', extra: ['--context', r.extra] }).out.code, 0)
})

test('[coverage-audit/scripts/frame-paths.test.mjs:79] path の照合（init）: --repo が無ければ cwd を基準にする', (t) => {
  const r = fpRepo(t)
  const g = put(r.s.dir, 'goal-cwd.md', fpCite('- G1: src/extra.md の手順も確かめた指摘の一覧'))
  const p = spawnSync(process.execPath, [path.join(import.meta.dirname, 'goal-cli.mjs'), 'init', '--state', newState(r.s.d, 'state-cwd'), '--goal', g, '--request', r.s.p('request.md'), '--target', r.doc], { cwd: r.s.repo, encoding: 'utf8' })
  assert.equal(p.status, 2, p.stdout + p.stderr)
  assert.match(p.stdout, /src\/extra\.md/)
})

// coverage-build の waves-audit.test.mjs の形（目標の本文に repo の path を書く。--input は --context に置き換える）。
function pathGoal(s, word, { criteria = false } = {}) {
  put(s.dir, 'request-p.md', `${word} の値を直してほしい`)
  put(s.dir, 'goal-p.md', criteria ? `- G1: 依頼の値を直す 〔request: ${word} の値を直してほしい〕\n` : `- G1: ${word} の値を直す 〔request: ${word} の値を直してほしい〕\n`)
  if (criteria) put(s.dir, 'criteria-p.md', `- AC1: ${word} の値を直す 〔request: ${word} の値を直してほしい〕\n`)
  return ['--repo', s.repo, '--goal', s.p('goal-p.md'), '--request', s.p('request-p.md'), ...(criteria ? ['--criteria', s.p('criteria-p.md')] : [])]
}
const linesOf = (text) => text.split('\n').filter((l) => l.startsWith('- ')).map((l) => { const m = /^- (\w+): (.*?)\s*〔/.exec(l); return { id: m[1], text: m[2] } })

test('[coverage-build/scripts/waves-audit.test.mjs:108] path の照合（init）: 本文の path が repo に実在するのに --target・--context に無ければ拒み、問題の文は framePathProblems と同じ', (t) => {
  for (const criteria of [false, true]) {
    const s = setup(t, { init: false })
    const argv = pathGoal(s, 'src/old.mjs', { criteria })
    const r = cli('init', '--state', s.state, ...argv)
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.ok(Array.isArray(r.problems) && r.problems.some((p) => p.includes('src/old.mjs')), JSON.stringify(r))
    const goal = linesOf(`- G1: ${criteria ? '依頼の値を直す' : 'src/old.mjs の値を直す'} 〔x〕\n`)
    const want = framePathProblems({ goal, criteria: criteria ? linesOf('- AC1: src/old.mjs の値を直す 〔x〕\n') : [], constraints: [] }, { repo: s.repo, targets: [], contexts: [] })
    assert.ok(want.length && want.every((p) => r.problems.includes(p)), `framePathProblems の文をそのまま返す: ${JSON.stringify({ want, got: r.problems })}`)
    assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない')
  }
})

test('[coverage-build/scripts/waves-audit.test.mjs:122] path の照合（init）: --context にある path・--target にある path・repo に実在しない path は拒まない', (t) => {
  for (const [name, mk] of [
    ['context', (s) => [...pathGoal(s, 'src/old.mjs'), '--context', path.join(s.repo, 'src', 'old.mjs')]],
    ['target', (s) => [...pathGoal(s, 'src/old.mjs'), '--target', path.join(s.repo, 'src', 'old.mjs')]],
    ['missing', (s) => pathGoal(s, 'src/none.mjs')],
  ]) {
    const s = setup(t, { init: false })
    const r = cli('init', '--state', s.state, ...mk(s))
    assert.equal(r.code, 0, `${name}: ${JSON.stringify(r)}`)
  }
})

test('[coverage-build/scripts/waves-audit.test.mjs:136] path の照合（answer --file）: 直した目標の本文の path が repo に実在するのに --target・--context に無ければ拒み、台帳を変えない', (t) => {
  const s = setup(t)
  const before = cli('status', '--state', s.state)
  const g = put(s.dir, 'goal-new.md', `- G1: 値を計算する関数と、その使い方の文書 〔request: ${REQUEST}〕\n- G2: src/old.mjs も直す 〔request: ${REQUEST}〕\n`)
  const r = cli('answer', '--state', s.state, '--id', 'goal', '--file', g)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.ok(Array.isArray(r.problems) && r.problems.some((p) => p.includes('src/old.mjs')), JSON.stringify(r))
  assert.deepEqual(cli('status', '--state', s.state), before)
})

// ---------------- 決定の記録（契約の decisions） ----------------

test('契約の decisions: 行頭の id はそのまま、無い行は利用者の id と重ならない最小の K<n> を行の順に振り、本文が空の行（「- 」だけ・id だけ）は載せない。末尾の〔…〕は本文に残す', async (t) => {
  const decisions = [
    '- K1: 利用者が id を付けた決定の行',
    '- 入力が 1 なら 2 を返す',
    '- K2: 二つ目の id つきの決定の行',
    '- 依存を足さない',
    '- 末尾に括弧の引用を持つ利用者の言葉 〔memo: 利用者の言葉の末尾〕',
    '- ',
    '- K9:',
  ].join('\n') + '\n'
  const s = setup(t, { files: { 'decisions.md': decisions } })
  assert.equal(s.r.code, 0, `本文が空の行があっても init は拒まない: ${JSON.stringify(s.r)}`)
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).decisions, [
    { id: 'K1', text: '利用者が id を付けた決定の行', cites: [] },
    { id: 'K3', text: '入力が 1 なら 2 を返す', cites: [] },
    { id: 'K2', text: '二つ目の id つきの決定の行', cites: [] },
    { id: 'K4', text: '依存を足さない', cites: [] },
    { id: 'K5', text: '末尾に括弧の引用を持つ利用者の言葉 〔memo: 利用者の言葉の末尾〕', cites: [] },
  ])
})

test('契約の decisions: 決定の記録が無ければ []、sources.decisions は null', async (t) => {
  const s = setup(t, { files: { 'decisions.md': null, 'criteria.md': null, 'constraints.md': null } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const g = readContract(s.state, KIND.GOAL)
  assert.deepEqual(g.decisions, [])
  assert.equal(g.sources.decisions, null)
  assert.equal(g.sources.spec, null)
})

// ---------------- 契約ファイルの形 ----------------

test('契約ファイル: complete で goal.json を書き、text・項目・sources・version（canon の指紋）・unmet を持つ。status は stopped・calls・agents_total を持つ', async (t) => {
  const s = setup(t)
  const { stop, steps } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.equal(steps.length, 1, '照合の呼び出しは 1 回')
  const g = readContract(s.state, KIND.GOAL)
  assert.equal(g.schema, 1)
  assert.equal(g.text, DEFAULT_FILES['goal.md'].trim())
  assert.deepEqual(g.goal, [{ id: 'G1', text: '値を計算する関数と、その使い方の文書', cites: [{ source: 'request', quote: REQUEST }] }])
  assert.deepEqual(g.criteria, [{ id: 'AC1', text: '入力が 1 なら 2 を返す', cites: [{ source: 'decisions', quote: '入力が 1 なら 2 を返す' }], kind: 'none' }], '基準は照合役が付けた種類（既定の偽の照合役は none）を持つ')
  assert.deepEqual(g.constraints, [{ id: 'D1', text: '依存を足さない', cites: [{ source: 'decisions', quote: '依存を足さない' }] }])
  assert.deepEqual(g.sources, { request: sha(REQUEST.trim()), decisions: sha(DEFAULT_FILES['decisions.md'].trim()), spec: null })
  assert.deepEqual(g.unmet, [])
  const { text, goal, criteria, constraints, decisions, sources } = g
  assert.equal(g.version, sha(canon({ text, goal, criteria, constraints, decisions, sources })), 'version は sha256(canon({ text, goal, criteria, constraints, decisions, sources }))')
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.equal(st.stopped.stop, 'complete')
  assert.equal(st.verified_goal_version, g.version)
  assert.equal(st.pending, null)
  assert.deepEqual(st.questions, [])
  assert.deepEqual(st.unseen, [])
  assert.equal(st.cycle, 1)
  assert.equal(st.calls.length, 1)
  assert.equal(st.calls[0].call_id, steps[0].call)
  assert.equal(st.agents_total, 1)
})

test('next: 開いた呼び出しがあれば同じ call_id の args を返す（Workflow が落ちたら next からやり直せる）', (t) => {
  const s = setup(t)
  const a = cli('next', '--state', s.state)
  assert.equal(a.code, 0, JSON.stringify(a))
  assert.equal(a.step, 'goal')
  assert.equal(a.estimate_agents, 1)
  assert.equal(a.args.state, s.state)
  assert.equal(a.args.callId, a.call_id)
  assert.equal(a.args.wave.id, 1)
  assert.deepEqual(a.args.wave.rows.map((w) => [w.id, w.role, w.stage]), [['W1', 'goal_checker', 'goal']])
  assert.match(a.args.cli, /goal-cli\.mjs$/)
  const b = cli('next', '--state', s.state)
  assert.equal(b.call_id, a.call_id)
  assert.deepEqual(b.args, a.args)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).pending.call_id, a.call_id, 'status の pending に開いた呼び出し')
})

test('roles: 照合役の行の model と effort は roles.json（sonnet・medium）の値で、--roles で上書きできる', (t) => {
  const s = setup(t)
  const row = cli('next', '--state', s.state).args.wave.rows[0]
  assert.deepEqual([row.model, row.effort], ['sonnet', 'medium'])
  const roles = put(path.join(path.dirname(s.dir), 'roles'), 'roles.json', JSON.stringify({ goal_checker: { model: 'opus', effort: 'high', why: 'テストで上書きする' } }))
  const o = setup(t, { args: ['--roles', roles] })
  assert.equal(o.r.code, 0, JSON.stringify(o.r))
  const row2 = cli('next', '--state', o.state).args.wave.rows[0]
  assert.deepEqual([row2.model, row2.effort], ['opus', 'high'])
})

// ---------------- 回答 ----------------

test('[coverage-build/scripts/build.test.mjs:337] answer: 基準・制約・決定の記録を直せ、直したら照合からやり直す。引用が合わない直しは台帳を変えずに拒否する', async (t) => {
  const s = setup(t)
  let gap = true
  const agent = fakeAgent((q) => (gap ? { outcomes: [{ outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] }], kinds: kindsAll(q) } : undefined))
  const first = await s.drive(agent)
  assert.equal(first.stop.stop, 'needs_input')
  const bad = put(s.dir, 'bad.md', '- D1: 依存を足さない 〔decisions: 決定の記録に無い架空の決定の文〕\n')
  const before = cli('status', '--state', s.state)
  const goalBefore = readContract(s.state, KIND.GOAL)
  const r = cli('answer', '--state', s.state, '--id', 'constraints', '--file', bad)
  assert.equal(r.code, 2)
  assert.deepEqual(cli('status', '--state', s.state), before, '拒否した直しは台帳を変えない')
  assert.deepEqual(readContract(s.state, KIND.GOAL), goalBefore, '拒否した直しは契約を消さない')
  const c2 = put(s.dir, 'c2.md', '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n- D2: 標準のモジュールだけを使う 〔decisions: 標準のモジュールだけを使う〕\n')
  const dec2 = put(s.dir, 'dec2.md', '- 入力が 1 なら 2 を返す\n- 依存を足さない\n- 標準のモジュールだけを使う\n')
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--file', c2).code, 2, '決定の記録に無い引用は、決定の記録を先に直すまで拒否する')
  const okDec = cli('answer', '--state', s.state, '--id', 'decisions', '--file', dec2)
  assert.equal(okDec.code, 0, JSON.stringify(okDec))
  assert.equal(okDec.ok, true)
  assert.equal(okDec.next, 'next を流す')
  assert.equal(readContract(s.state, KIND.GOAL), null, '受け付けた回答は goal.json を消す')
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--file', c2).code, 0)
  const ac2 = put(s.dir, 'ac2.md', '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n')
  assert.equal(cli('answer', '--state', s.state, '--id', 'criteria', '--file', ac2).code, 0)
  gap = false
  const second = await s.drive(agent)
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.ok(second.steps.length >= 1, '直した後は照合の呼び出しからやり直す')
  assert.deepEqual(readContract(s.state, KIND.GOAL).constraints.map((c) => c.id), ['D1', 'D2'])
})

test('[coverage-build/scripts/goal-spec.test.mjs:58] answer --id spec: 仕様を置き換えて引用を照らし直し、通らなければ台帳を変えない。通れば照合からやり直し、契約の指紋が新しい仕様になる', async (t) => {
  const s = withSpec(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  const before = cli('status', '--state', s.state)
  const bad = cli('answer', '--state', s.state, '--id', 'spec', '--file', put(s.dir, 'spec-bad.md', '# 仕様\n\n- R2: 結果は整数で返す\n'))
  assert.equal(bad.code, 2)
  assert.match(JSON.stringify(bad.problems), /AC2: 引用が spec に逐語で無い/)
  assert.deepEqual(cli('status', '--state', s.state), before, '台帳を変えない')
  assert.ok(readContract(s.state, KIND.GOAL), '拒んだ回答は契約を消さない')
  const next = `${SPEC}- R3: 入力が 100 を超えたら 100 を返す\n`
  const ok = cli('answer', '--state', s.state, '--id', 'spec', '--file', put(s.dir, 'spec-new.md', next))
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(readContract(s.state, KIND.GOAL), null)
  const again = await s.drive(fakeAgent())
  assert.equal(again.stop.stop, 'complete', JSON.stringify(again.stop))
  assert.equal(again.steps.length, 1, '目標の照合からやり直す')
  const g = readContract(s.state, KIND.GOAL)
  assert.equal(g.sources.spec, sha(next.trim()))
  assert.deepEqual(g.criteria.map((c) => c.id), ['AC1', 'AC2', 'AC3'], '基準はそのまま残る')
})

test('[coverage-audit/scripts/goal-spec.test.mjs:48] answer --id spec: 監査の依頼の形でも、引いている行を消した仕様は拒み、行を足した仕様は受ける', (t) => {
  const AUDIT_REQUEST = '対象の文書を観点ごとにレビューしてほしい'
  const AUDIT_SPEC = '# 仕様\n\n- R1: 指摘ごとに本文の逐語の引用を付ける\n- R2: 節ごとに読む\n'
  const s = setup(t, { files: { 'request.md': AUDIT_REQUEST, 'goal.md': `- G1: 対象の文書を観点ごとに確かめた指摘の一覧 〔request: ${AUDIT_REQUEST}〕\n`, 'criteria.md': '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n', 'spec.md': AUDIT_SPEC, 'decisions.md': null, 'constraints.md': null } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const before = cli('status', '--state', s.state)
  const bad = cli('answer', '--state', s.state, '--id', 'spec', '--file', put(s.dir, 'spec-bad.md', '# 仕様\n\n- R2: 節ごとに読む\n'))
  assert.equal(bad.code, 2)
  assert.match(JSON.stringify(bad.problems), /AC1: 引用が spec に逐語で無い/)
  assert.deepEqual(cli('status', '--state', s.state), before)
  assert.equal(cli('answer', '--state', s.state, '--id', 'spec', '--file', put(s.dir, 'spec-new.md', `${AUDIT_SPEC}- R3: 見ていない所を返す\n`)).code, 0)
})

test('answer: --file と --text はどちらか 1 つ。両方・どちらも無い回答は台帳を変えずに拒む', (t) => {
  const s = setup(t)
  const before = cli('status', '--state', s.state)
  const f = put(s.dir, 'c-same.md', DEFAULT_FILES['constraints.md'])
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--file', f, '--text', DEFAULT_FILES['constraints.md']).code, 2)
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints').code, 2)
  assert.deepEqual(cli('status', '--state', s.state), before)
})

test('answer: 受け付けた回答だけを判断ログに 1 行（kind answer・decision answer <id>・pointers id:N<n>）書く', (t) => {
  const s = setup(t)
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--file', put(s.dir, 'bad.md', '- D1: x 〔decisions: 決定の記録に無い架空の決定の文〕\n')).code, 2)
  assert.deepEqual(readLog(s.state), [], '拒んだ回答は書かない')
  assert.equal(cli('answer', '--state', s.state, '--id', 'criteria', '--file', put(s.dir, 'ac-new.md', DEFAULT_FILES['criteria.md'])).code, 0)
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--text', DEFAULT_FILES['constraints.md']).code, 0)
  const rows = readLog(s.state)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((r) => [r.skill, r.kind, r.decision]), [['goal', 'answer', 'answer criteria'], ['goal', 'answer', 'answer constraints']])
  for (const r of rows) {
    assert.equal(r.pointers.length, 1)
    assert.match(r.pointers[0], /^id:N\d+$/)
  }
  assert.notEqual(rows[0].pointers[0], rows[1].pointers[0])
})

test('answer --text: 本文は台帳のものになり、元のファイルを後で直しても next は照らさない', async (t) => {
  const s = setup(t)
  assert.equal(cli('answer', '--state', s.state, '--id', 'criteria', '--text', DEFAULT_FILES['criteria.md']).code, 0)
  writeFileSync(s.p('criteria.md'), '- AC1: 入力が 1 なら 2 を返す 〔decisions: 決定の記録に無い架空の決定の文〕\n')
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', `--text で直した本文の元ファイルは照らさない: ${JSON.stringify(stop)}`)
  assert.ok(!readContract(s.state, KIND.GOAL_STATUS).events.some((e) => e.kind === 'sources_changed'))
})

test('[coverage-build/scripts/build.test.mjs:365 を O<n> への回答に置き換え] answer --id O<n>: 回答を決定の記録の行に足し、その行の全体を引く制約にする（引用の無い項目を作らない）', async (t) => {
  const s = setup(t)
  const first = await s.drive(gapAgent(GAP))
  assert.equal(first.stop.stop, 'needs_input', JSON.stringify(first.stop))
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['O1'])
  const r = cli('answer', '--state', s.state, '--id', 'O1', '--text', '依存は足さない\nと決めた')
  assert.equal(r.code, 0, JSON.stringify(r))
  const second = await s.drive(fakeAgent())
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  const g = readContract(s.state, KIND.GOAL)
  const line = 'O1 への利用者の回答: 依存は足さない と決めた'
  assert.ok(g.decisions.some((x) => x.text === line), `決定の記録に回答の行（改行は空白に）: ${JSON.stringify(g.decisions)}`)
  const a = g.constraints.find((c) => c.id === 'A1')
  assert.ok(a, `回答から制約 A1 を作る: ${JSON.stringify(g.constraints)}`)
  assert.ok(a.cites.length && a.cites.every((c) => c.source === 'decisions'))
  assert.deepEqual(C.checkCited(g.constraints, C.citeSources({ request: REQUEST, decisions: `${DEFAULT_FILES['decisions.md'].trim()}\n- ${line}` })), [], '制約の引用は回答の行を逐語で引く')
})

test('[coverage-build/scripts/build.test.mjs:468 を O<n> への回答に置き換え] answer --id O<n>: 回答から作る制約の id は、既にある目標・基準・制約の id と重ならない', async (t) => {
  const s = setup(t)
  const c = put(s.dir, 'c-a1.md', '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n- A1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n')
  assert.equal(cli('answer', '--state', s.state, '--id', 'constraints', '--file', c).code, 0)
  const first = await s.drive(gapAgent(GAP))
  assert.equal(first.stop.stop, 'needs_input', JSON.stringify(first.stop))
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1', '--text', 'check を直す').code, 0)
  const second = await s.drive(fakeAgent())
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).constraints.map((x) => x.id), ['D1', 'A1', 'A2'])
})

test('answer --id O<n>: 今の unmet に無い id と、--text の無い回答を拒む', async (t) => {
  const s = setup(t)
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1', '--text', 'まだ問いが無い').code, 2, '照合の前は O<n> が無い')
  const first = await s.drive(gapAgent(GAP))
  assert.equal(first.stop.stop, 'needs_input')
  assert.equal(cli('answer', '--state', s.state, '--id', 'O2', '--text', '無い問い').code, 2)
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1').code, 2, '--text が要る')
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1', '--file', put(s.dir, 'o1.md', '回答')).code, 2, '--file では受けない')
})

// ---------------- Lean の受理検査 ----------------

// 既定の偽の検証器は照合をしない。ここでは、検証器に何を渡し、答えをどう読むかを見る。照合の正しさは `real: ` と plugins/loom/lean が確かめる。

function executable(s, name, body) {
  const binary = put(s.dir, name, `#!${process.execPath}\n${body}\n`)
  chmodSync(binary, 0o755)
  return binary
}

const MULTILINE = {
  'request.md': '1| 多言語の資料を読み取る\r\n2| 結果を日本語で返す',
  'goal.md': '- G1: 多言語の資料から日本語で結果を返す 〔request: 多言語の資料を読み取る 結果を日本語で返す〕',
}

test('next: 全ての項目の引用を、正規化した本文と、本文から計算した版と一緒に検証器へ渡す', async (t) => {
  const s = setup(t, { files: MULTILINE })
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, stop.version)
  const { sources, items } = checkerInput()
  const goal = readContract(s.state, KIND.GOAL)
  assert.deepEqual(items.map((i) => i.id), ['G1', 'AC1', 'D1'])
  const quote = '多言語の資料を読み取る 結果を日本語で返す'
  assert.deepEqual(items[0].cites, [{ source: 'request', version: goal.sources.request, quote }])
  for (const { id, version, text } of sources) {
    assert.equal(version, goal.sources[id], `${id} の版は契約の版と同じ`)
    for (const c of items.flatMap((i) => i.cites).filter((x) => x.source === id)) assert.ok(text.includes(c.quote), `${id}: ${c.quote}`)
  }
  assert.ok(sources.some((x) => x.id === 'request'))
})

test('next: 完了済みの Goal も検証器で再検査し、拒否や実行障害時は契約と検査済みの版を消す。直せば同じ版で完了に戻る', async (t) => {
  const answer = (a) => (child) => fakeChecker(child, a)
  const core = (body) => (child, s) => setEnv(child, 'FORMAL_METHOD_CORE_BIN', executable(s, 'core', body))
  const cases = [
    ['拒否', answer({ stdout: '{"ok":false,"item":"G1","reason":"source version mismatch"}', code: 1 }), 'input', [/G1: source version mismatch/]],
    ['ok でも終了コードが 0 でない', answer({ code: 70 }), 'failure', [/異常終了/]],
    ['JSON でない答え', answer({ stdout: 'not JSON' }), 'failure', [/応答が不正/]],
    ['項目の無い拒否', answer({ stdout: '{"ok":false}', code: 1 }), 'failure', [/応答が不正/]],
    ['image が無い', answer({ image: false }), 'failure', [/prepare-image/, /check-evidence/]],
    ['コンテナの実行環境が無い', (child, s) => setEnv(child, 'LOOM_CONTAINER_RUNTIME', s.p('no-runtime')), 'failure', [/LOOM_CONTAINER_RUNTIME/]],
    ['formal-method-core が無い', (child, s) => setEnv(child, 'FORMAL_METHOD_CORE_BIN', s.p('no-core')), 'failure', [/formal-method-core/, /cargo install/]],
    ['formal-method-core の異常終了', core('process.stderr.write("core exploded"); process.exit(3)'), 'failure', [/core exploded/, /cargo install --locked --path \S*formal-method-core/]],
  ]
  for (const [name, broken, cause, reasons] of cases) {
    await t.test(name, async (child) => {
      const s = setup(child)
      const first = await s.drive(fakeAgent())
      assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
      assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, first.stop.version, '対照: 引用元の変わっていない確定済みの goal から始める')
      await child.test('使えない検証器', (grandchild) => {
        broken(grandchild, s)
        const result = cli('next', '--state', s.state)
        assert.equal(result.stop, 'blocked', JSON.stringify(result))
        assert.equal(result.cause, cause, JSON.stringify(result))
        for (const re of reasons) assert.match(result.reasons.join(' '), re)
        assert.equal(readContract(s.state, KIND.GOAL), null)
        assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
      })
      const retry = cli('next', '--state', s.state)
      assert.equal(retry.stop, 'complete', JSON.stringify(retry))
      assert.equal(retry.version, first.stop.version)
      assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, first.stop.version)
    })
  }
})

test('real: 複数行の引用元と既存の規則で正規化した日本語の引用を Lean が受ける', REAL, async (t) => {
  useRealRuntime(t)
  const s = setup(t, { files: MULTILINE })
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, stop.version)
})

// 引用の食い違いは init と next の照合が先に見つけるので、Lean に届くところで引用元の版を書き換える。
test('real: 引用元の版が違えば Lean が拒み、契約を書かない', REAL, async (t) => {
  useRealRuntime(t)
  const s = setup(t)
  const core = process.env.FORMAL_METHOD_CORE_BIN || fileURLToPath(new URL('../../../crates/formal-method-core/target/release/formal-method-core', import.meta.url))
  setEnv(t, 'FORMAL_METHOD_CORE_BIN', executable(s, 'core', `
    const { spawnSync } = require('node:child_process')
    const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
    input.sources.find(({ id }) => id === 'request').version = 'wrong version'
    const r = spawnSync(${JSON.stringify(core)}, process.argv.slice(2), { input: JSON.stringify(input), stdio: ['pipe', 'inherit', 'inherit'] })
    process.exit(r.status ?? 70)
  `))
  const { stop } = await s.drive(fakeAgent())
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.equal(stop.cause, 'input', JSON.stringify(stop))
  assert.match(stop.reasons.join(' '), /G1: source version mismatch/)
  assert.equal(readContract(s.state, KIND.GOAL), null)
})

// 確定後に引用元が変わったとき、照らし直さずに開示するのは loom の run の中だけ（loom が goal を呼ばない。docs/design/loom-playbook.md の「版」）。
// goal を単独で使う next は、確定の後でも照合からやり直す。
test('next: 確定後に引用元が変わり照合を通れば、complete を返さず、契約と照合済み版を消して sources_changed を足し、照合を開き直す', async (t) => {
  const s = setup(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  writeFileSync(s.p('criteria.md'), '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 依存を足さない 〔decisions: 依存を足さない〕\n')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.step, 'goal', `確定後でも照合を開き直す: ${JSON.stringify(n)}`)
  assert.equal(n.source_changes, undefined, JSON.stringify(n))
  assert.equal(readContract(s.state, KIND.GOAL), null, '変化を見つけたら goal.json を消す')
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.equal(st.verified_goal_version, undefined)
  assert.equal(st.verified_inputs, undefined)
  assert.ok(st.events.some((e) => e.kind === 'sources_changed'))
  const again = await s.drive(fakeAgent())
  assert.equal(again.stop.stop, 'complete', JSON.stringify(again.stop))
  assert.notEqual(again.stop.version, first.stop.version)
  assert.deepEqual(readContract(s.state, KIND.GOAL).criteria.map((c) => c.id), ['AC1', 'AC2'], '本文と項目を差し替える')
})

test('next: 検証器が検査した直後に引用元が変わった場合は契約を公開せず照合を開き直す', async (t) => {
  const s = setup(t)
  const firstCall = cli('next', '--state', s.state)
  assert.equal(firstCall.step, 'goal', JSON.stringify(firstCall))
  await s.drive(fakeAgent(), { maxSteps: 1 })
  // まだ検査の前（match.done の直後、verifiedGoalVersion 未設定）の状態で、検査中に入力が変わる場合を再現する
  const changed = put(s.dir, 'request-changed.md', `${REQUEST}\n\n新しい条件も決める`)
  await t.test('検査中に入力が変更される', (child) => {
    fakeChecker(child, { during: `/bin/cp '${changed}' '${s.p('request.md')}'` })
    const next = cli('next', '--state', s.state)
    assert.equal(next.step, 'goal', JSON.stringify(next))
    assert.equal(readContract(s.state, KIND.GOAL), null)
    assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
  })
  const retry = await s.drive(fakeAgent())
  assert.equal(retry.stop.stop, 'complete', JSON.stringify(retry.stop))
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, retry.stop.version)
})

test('next: 旧実行の入力指紋が一致していても、保存した依頼本文が異なれば古い契約を公開しない', async (t) => {
  const s = setup(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  writeFileSync(s.p('request.md'), '依頼文の変更で元の引用がなくなった')
  s.saveLegacyInputDigest('request')
  const next = cli('next', '--state', s.state)
  assert.equal(next.stop, 'blocked', JSON.stringify(next))
  assert.equal(next.cause, 'input')
  assert.deepEqual(next.inconsistent, [s.p('request.md')])
  assert.equal(readContract(s.state, KIND.GOAL), null)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
})

test('next: 旧実行の基準の指紋が一致していても、保存した項目が異なれば契約を公開しない', async (t) => {
  const s = setup(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  writeFileSync(s.p('criteria.md'), '## 基準\n- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 依存を足さない 〔decisions: 依存を足さない〕')
  s.saveLegacyInputDigest('criteria')
  const next = cli('next', '--state', s.state)
  assert.equal(next.stop, 'blocked', JSON.stringify(next))
  assert.equal(next.cause, 'input')
  assert.deepEqual(next.inconsistent, [s.p('criteria.md')])
  assert.equal(readContract(s.state, KIND.GOAL), null)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
})

test('next: 完了済み Goal の引用元をファイルとして読めなくなった場合は契約を消す', async (t) => {
  const s = setup(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  rmSync(s.p('request.md'))
  mkdirSync(s.p('request.md'))
  const next = cli('next', '--state', s.state)
  assert.equal(next.stop, 'blocked', JSON.stringify(next))
  assert.equal(next.cause, 'input')
  assert.deepEqual(next.missing, [s.p('request.md')])
  assert.equal(readContract(s.state, KIND.GOAL), null)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
})

// ---------------- 引用元の変化（next の 2・3） ----------------

test('next: 受け付けた入力ファイルが読めなければ blocked（cause: input）', (t) => {
  const s = setup(t)
  rmSync(s.p('request.md'))
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.stop, 'blocked')
  assert.equal(n.cause, 'input')
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).stopped.stop, 'blocked')
})

test('next: 確定前に引用元が変わり照合を通れば、出来事 sources_changed を足して照合の呼び出しを開き直す', async (t) => {
  const s = setup(t)
  // 確定前（init 直後）に引用元を変更する
  writeFileSync(s.p('criteria.md'), '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 依存を足さない 〔decisions: 依存を足さない〕\n')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.step, 'goal', JSON.stringify(n))
  assert.ok(readContract(s.state, KIND.GOAL_STATUS).events.some((e) => e.kind === 'sources_changed'))
  const again = await s.drive(fakeAgent())
  assert.equal(again.stop.stop, 'complete', JSON.stringify(again.stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).criteria.map((c) => c.id), ['AC1', 'AC2'], '本文と項目を差し替える')
})

test('next: 確定前に引用元が変わり照合を通らなければ blocked（cause: input・problems）。元に戻せば照合へ進める', async (t) => {
  const s = setup(t)
  writeFileSync(s.p('request.md'), '依頼文を書き換えて、目標の引用が逐語で無くなる')
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'blocked', JSON.stringify(n))
  assert.equal(n.cause, 'input')
  assert.match(JSON.stringify(n.problems), /G1: 引用が request に逐語で無い/)
  assert.equal(readContract(s.state, KIND.GOAL), null)
  writeFileSync(s.p('request.md'), REQUEST)
  const back = await s.drive(fakeAgent())
  assert.equal(back.stop.stop, 'complete', `元に戻せば照合して complete: ${JSON.stringify(back.stop)}`)
})

test('next: 確定後に引用元が変わり照合を通らなければ、goal.json と照合済み版を消して blocked（cause: input・problems）。元に戻せば前の照合で complete', async (t) => {
  const s = setup(t)
  const first = await s.drive(fakeAgent())
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  writeFileSync(s.p('request.md'), '確定後に依頼文を書き換えて、目標の引用が逐語で無くなる')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.stop, 'blocked', `確定後でも照らし直す: ${JSON.stringify(n)}`)
  assert.equal(n.cause, 'input')
  assert.match(JSON.stringify(n.problems), /G1: 引用が request に逐語で無い/)
  assert.equal(n.source_changes, undefined, JSON.stringify(n))
  assert.equal(readContract(s.state, KIND.GOAL), null)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, undefined)
  writeFileSync(s.p('request.md'), REQUEST)
  const back = cli('next', '--state', s.state)
  assert.equal(back.stop, 'complete', `本文と照合の結果は残っている: ${JSON.stringify(back)}`)
  assert.equal(back.version, first.stop.version)
})

// ---------------- 複数の O<n> への回答・引用元の変化の後の回答 ----------------

test('answer --id O<n>: 2 件の問い O1・O2 に続けて答えられ、同じ id への 2 回目の回答は拒む。次の next は照合を 1 回やり直し、2 つの回答から作った制約が契約に入る', async (t) => {
  const s = setup(t)
  const two = [...GAP, { outcome: '入力が 1 なら 2', quotes: [{ source: 'decisions', quote: '入力が 1 なら 2 を返す' }], items: [] }]
  const first = await s.drive(gapAgent(two))
  assert.equal(first.stop.stop, 'needs_input', JSON.stringify(first.stop))
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['O1', 'O2'])
  const a1 = cli('answer', '--state', s.state, '--id', 'O1', '--text', '依存は足さないと決めた')
  assert.equal(a1.code, 0, JSON.stringify(a1))
  const a2 = cli('answer', '--state', s.state, '--id', 'O2', '--text', '入力が 1 なら 2 を返すと決めた')
  assert.equal(a2.code, 0, `O1 に答えた後も O2 に答えられる: ${JSON.stringify(a2)}`)
  const again = cli('answer', '--state', s.state, '--id', 'O1', '--text', 'もう一度答える')
  assert.equal(again.code, 2, `同じ id への 2 回目の回答は拒む: ${JSON.stringify(again)}`)
  const second = await s.drive(fakeAgent())
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.equal(second.steps.length, 1, '照合を 1 回やり直す')
  const g = readContract(s.state, KIND.GOAL)
  const l1 = 'O1 への利用者の回答: 依存は足さないと決めた'
  const l2 = 'O2 への利用者の回答: 入力が 1 なら 2 を返すと決めた'
  for (const line of [l1, l2]) assert.ok(g.decisions.some((x) => x.text === line), `決定の記録に回答の行: ${line}`)
  const made = g.constraints.filter((c) => /^A\d+$/.test(c.id))
  assert.equal(made.length, 2, `2 つの回答から制約を 2 つ作る: ${JSON.stringify(g.constraints)}`)
  assert.deepEqual(made.map((c) => c.id), ['A1', 'A2'])
  assert.ok(made.every((c) => c.cites.length && c.cites.every((x) => x.source === 'decisions')))
  const decisions = `${DEFAULT_FILES['decisions.md'].trim()}\n- ${l1}\n- ${l2}`
  assert.deepEqual(C.checkCited(made, C.citeSources({ request: REQUEST, decisions })), [], '制約の引用は回答の行を逐語で引く')
})

const NEW_REQUEST = '値を計算する関数を作り、使い方の例も書いてほしい'
const NEW_GOAL = `- G1: 値を計算する関数と、使い方の例の文書 〔request: ${NEW_REQUEST}〕\n`
for (const owned of [false, true]) {
  test(`answer --id goal --text: 確定前に引用元の request が変わって next が blocked になった後、新しい依頼文を引く目標の回答が通り、次の next は complete に進む${owned ? '（目標の本文が --text で台帳の持ち物になった後）' : ''}`, async (t) => {
    const s = setup(t)
    if (owned) assert.equal(cli('answer', '--state', s.state, '--id', 'goal', '--text', DEFAULT_FILES['goal.md']).code, 0)
    writeFileSync(s.p('request.md'), NEW_REQUEST)
    const n = cli('next', '--state', s.state)
    assert.equal(n.stop, 'blocked', JSON.stringify(n))
    assert.equal(n.cause, 'input')
    const r = cli('answer', '--state', s.state, '--id', 'goal', '--text', NEW_GOAL)
    assert.equal(r.code, 0, `新しい依頼文を引く目標の回答が通る: ${JSON.stringify(r)}`)
    const second = await s.drive(fakeAgent())
    assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
    const g = readContract(s.state, KIND.GOAL)
    assert.equal(g.text, NEW_GOAL.trim())
    assert.deepEqual(g.goal[0].cites, [{ source: 'request', quote: NEW_REQUEST }])
    assert.equal(g.sources.request, sha(NEW_REQUEST))
  })
}

// ---------------- --roles の崩れ ----------------

test('init --roles: 役の値が object でない（文字列・null）か、ファイル全体が null・配列なら終了状態 2 で拒み、台帳を作らず roles も変えない', (t) => {
  const s = setup(t, { init: false })
  const dir = path.join(path.dirname(s.dir), 'roles')
  const cases = [
    ['役の値が文字列', { goal_checker: 'opus' }],
    ['役の値が null', { goal_checker: null }],
    ['ファイル全体が null', null],
    ['ファイル全体が配列', [{ goal_checker: { model: 'opus', effort: 'high' } }]],
  ]
  cases.forEach(([what, value], i) => {
    const f = put(dir, `roles-${i}.json`, JSON.stringify(value))
    const r = cli(...s.initArgv, '--roles', f)
    assert.equal(r.code, 2, `${what}: ${JSON.stringify(r)}`)
    assert.equal(r.ok, false, what)
  })
  assert.equal(cli(...s.initArgv).code, 0, '拒んだ init は台帳を作らない（同じ stateDir の正しい init が通る）')
  const row = cli('next', '--state', s.state).args.wave.rows[0]
  assert.deepEqual([row.model, row.effort], ['sonnet', 'medium'], 'roles は roles.json の値のまま')
})

// ---------------- 受け入れ基準の種類（design.md「受け入れ基準の種類」の「負例のテスト」の cli.test.mjs の行） ----------------
// 種類ごとの欄（design.md「閉集合と欄」）。期待は設計の表から値で書き、実装の定数から作らない。
const KINDS = ['repro', 'invariant', 'numeric', 'none']
const FIELDS_OF = { repro: ['symptom'], invariant: [], numeric: ['fail'], none: [] }
const K_REQUEST = `${REQUEST}\n入力が 1 のとき 0 が返ってくる不具合がある\n計算は 200 ms 以内に終えてほしい`
const SYMPTOM_QUOTE = '入力が 1 のとき 0 が返ってくる不具合がある'
const FAIL_QUOTE = '計算は 200 ms 以内に終えてほしい'
const AC1_LINE = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕'
const AC1_ITEM = { id: 'AC1', text: '入力が 1 なら 2 を返す', cites: [{ source: 'decisions', quote: '入力が 1 なら 2 を返す' }] }
const FIELD_LINE = {
  symptom: `  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`,
  fail: `  - fail: > 200 ms 〔request: ${FAIL_QUOTE}〕`,
}
// 契約での欄の形（design.md「閉集合と欄」の 2 つ目の表）。
const FIELD_CONTRACT = {
  symptom: { text: '入力が 1 のとき 0 を返す', cites: [{ source: 'request', quote: SYMPTOM_QUOTE }] },
  fail: { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: FAIL_QUOTE }] },
}
const criteriaWith = (names, head = AC1_LINE) => `${head}\n${names.map((n) => `${FIELD_LINE[n]}\n`).join('')}`
const kSetup = (t, criteria, opts = {}) => setup(t, { ...opts, files: { 'request.md': K_REQUEST, 'criteria.md': criteria, ...(opts.files || {}) } })
// 偽の照合役: 全ての基準に kind を付け、gap が真なら受け止められていない成果を 1 つ足す。
const GAP_OUTCOME = { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] }
const kindAgent = (kind, { gap = false, log } = {}) => fakeAgent((q) => {
  const r = defaultResult(q)
  return { outcomes: gap ? [...r.outcomes, GAP_OUTCOME] : r.outcomes, kinds: kindsAll(q, kind) }
}, log ? { log } : {})
const rejectedCount = (state) => readContract(state, KIND.GOAL_STATUS).events.filter((e) => e.kind === 'rejected_output').length

// 種類（4）× 書かれた欄（4 通り）の 16 通り（全数列挙）。期待: ok は受理、4'' は next の 4'' の needs_input、init は init で拒む。
const KIND_TABLE = [
  [[], 'repro', "4''"], [[], 'invariant', 'ok'], [[], 'numeric', "4''"], [[], 'none', 'ok'],
  [['symptom'], 'repro', 'ok'], [['symptom'], 'invariant', "4''"], [['symptom'], 'numeric', "4''"], [['symptom'], 'none', "4''"],
  [['fail'], 'repro', "4''"], [['fail'], 'invariant', "4''"], [['fail'], 'numeric', 'ok'], [['fail'], 'none', "4''"],
  [['symptom', 'fail'], 'repro', 'init'], [['symptom', 'fail'], 'invariant', 'init'], [['symptom', 'fail'], 'numeric', 'init'], [['symptom', 'fail'], 'none', 'init'],
]

test('種類と欄の表: 16 通りの全てを持ち、受理 4・4\'\' 8・init で拒む 4', () => {
  const keys = KIND_TABLE.map(([fields, kind]) => `${fields.join('+')}/${kind}`)
  assert.equal(new Set(keys).size, 16)
  for (const fields of [[], ['symptom'], ['fail'], ['symptom', 'fail']]) for (const kind of KINDS) assert.ok(keys.includes(`${fields.join('+')}/${kind}`), `${fields.join('+')}/${kind}`)
  const count = (e) => KIND_TABLE.filter((r) => r[2] === e).length
  assert.deepEqual([count('ok'), count("4''"), count('init')], [4, 8, 4])
})

for (const [fields, kind, expect] of KIND_TABLE) {
  test(`種類と欄（${fields.join('・') || '欄なし'} × ${kind}）: ${expect === 'ok' ? '受理して契約に種類と欄が出る' : expect === 'init' ? 'init で拒み台帳を作らない' : "4'' の needs_input（問い criteria の 1 件だけ、契約なし、attempts を増やさない）"}`, async (t) => {
    const s = kSetup(t, criteriaWith(fields), { init: expect !== 'init' ? true : false })
    if (expect === 'init') {
      const r = cli(...s.initArgv)
      assert.equal(r.code, 2, JSON.stringify(r))
      assert.ok(Array.isArray(r.problems) && r.problems.length > 0, `problems: ${JSON.stringify(r)}`)
      const ok = cli(...s.initArgv.map((x) => (x === s.p('criteria.md') ? put(s.dir, 'criteria-ok.md', criteriaWith([])) : x)))
      assert.equal(ok.code, 0, `拒んだ init は台帳を作らない: ${JSON.stringify(ok)}`)
      return
    }
    assert.equal(s.r.code, 0, `欄つきの基準で init が通る: ${JSON.stringify(s.r)}`)
    const { stop } = await s.drive(kindAgent(kind, { gap: expect !== 'ok' }))
    if (expect === 'ok') {
      assert.equal(stop.stop, 'complete', JSON.stringify(stop))
      const g = readContract(s.state, KIND.GOAL)
      assert.deepEqual(g.criteria, [{ ...AC1_ITEM, kind, ...Object.fromEntries(fields.map((n) => [n, FIELD_CONTRACT[n]])) }])
      return
    }
    assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
    assert.deepEqual(stop.questions.map((q) => q.id), ['criteria'], `問いは criteria の 1 件だけで、unmet の O<n> も attempts:goal も載らない: ${JSON.stringify(stop.questions)}`)
    const text = stop.questions[0].text
    const missing = FIELDS_OF[kind].filter((n) => !fields.includes(n))
    const extra = fields.filter((n) => !FIELDS_OF[kind].includes(n))
    assert.ok(missing.length + extra.length > 0)
    for (const w of ['AC1', kind, ...missing, ...extra]) assert.ok(text.includes(w), `問いの文に ${w}: ${text}`)
    assert.equal(readContract(s.state, KIND.GOAL), null, '契約を書かない')
    const st = readContract(s.state, KIND.GOAL_STATUS)
    assert.equal(st.stopped.stop, 'needs_input')
    assert.deepEqual(st.questions, stop.questions)
    assert.equal(st.verified_goal_version, undefined)
    assert.equal(rejectedCount(s.state), 0, '出来事 rejected_output が増えない（attempts を増やさない）')
  })
}

test("4'' の後に回答せずに next を 2 回流すと、照合の呼び出しを開かず（step が無く、起動の記録が増えない）同じ問い criteria を返す", async (t) => {
  const s = kSetup(t, criteriaWith([]))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const first = await s.drive(kindAgent('repro'))
  assert.equal(first.stop.stop, 'needs_input', JSON.stringify(first.stop))
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['criteria'])
  const before = readContract(s.state, KIND.GOAL_STATUS)
  for (let i = 0; i < 2; i++) {
    const n = cli('next', '--state', s.state)
    assert.equal(n.code, 0, JSON.stringify(n))
    assert.equal(n.step, undefined, `照合の呼び出しを開かない: ${JSON.stringify(n)}`)
    assert.equal(n.stop, 'needs_input')
    assert.deepEqual(n.questions, first.stop.questions)
    const st = readContract(s.state, KIND.GOAL_STATUS)
    assert.equal(st.agents_total, before.agents_total)
    assert.equal(st.calls.length, before.calls.length)
    assert.equal(st.pending, null)
  }
})

// fail の文法（design.md「書き方と照合の置き場」）に合う値は受け、unit は書いたままの文字列で契約に出る。値は { op, value, unit } に解く（contractOf の写し）。
test('欄 fail の文法に合う値（> 200 ms・< -5 °C・>= 0.5 s・> 200 ミリ秒）を受け、契約の fail は { op, value, unit, cites } に解かれ unit は書いたまま', async (t) => {
  const cases = [
    ['> 200 ms', { op: '>', value: 200, unit: 'ms' }],
    ['< -5 °C', { op: '<', value: -5, unit: '°C' }],
    ['>= 0.5 s', { op: '>=', value: 0.5, unit: 's' }],
    ['> 200 ミリ秒', { op: '>', value: 200, unit: 'ミリ秒' }],
  ]
  for (const [v, want] of cases) {
    const s = kSetup(t, `${AC1_LINE}\n  - fail: ${v} 〔request: ${FAIL_QUOTE}〕\n`)
    assert.equal(s.r.code, 0, `${v}: ${JSON.stringify(s.r)}`)
    const { stop } = await s.drive(kindAgent('numeric'))
    assert.equal(stop.stop, 'complete', `${v}: ${JSON.stringify(stop)}`)
    assert.deepEqual(readContract(s.state, KIND.GOAL).criteria[0].fail, { ...want, cites: [{ source: 'request', quote: FAIL_QUOTE }] }, v)
  }
})

// init・answer・next の読み直しが、閉集合の外の欄・重なり・symptom と fail の同居・fail の文法の崩れ・欄の本文の path を拒む。
const BAD_FIELDS = [
  ['閉集合の外の欄の名前 metric', `${AC1_LINE}\n  - metric: 計算にかかる時間 〔request: ${FAIL_QUOTE}〕\n`],
  ['閉集合の外の欄の名前 steps', `${AC1_LINE}\n  - steps: 入力に 1 を渡す 〔request: ${SYMPTOM_QUOTE}〕\n`],
  ['同じ欄の重なり', criteriaWith(['symptom', 'symptom'])],
  ['symptom と fail の同居', criteriaWith(['symptom', 'fail'])],
  // 文法に合っても、桁が多すぎて有限の数にならない値（契約のスキーマが拒むので、契約を書く前に拒む）。
  ...['200 ms', '> ms', '> 200', '> ２００ ms', '> 1,000 ms', '> 200 .ms', '> 200 -ms', `> ${'9'.repeat(400)} ms`].map((v) => [`fail の文法に合わない値 ${v}`, `${AC1_LINE}\n  - fail: ${v} 〔request: ${FAIL_QUOTE}〕\n`]),
  ['欄の本文の path が対象・参照の外', `${AC1_LINE}\n  - symptom: src/old.mjs が 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n`, 'src/old.mjs'],
]
for (const [what, criteria, word] of BAD_FIELDS) {
  test(`欄の静的な照合（${what}）: init は終了状態 2 と problems で拒み台帳を作らず、answer は台帳を変えずに拒み、next の読み直しは blocked（cause: input）で本文を変えない`, async (t) => {
    const mentions = (r) => !word || JSON.stringify(r.problems).includes(word)
    // init
    const a = kSetup(t, criteria, { init: false })
    const r = cli(...a.initArgv)
    assert.equal(r.code, 2, `init: ${JSON.stringify(r)}`)
    assert.ok(Array.isArray(r.problems) && r.problems.length > 0 && mentions(r), `init の problems: ${JSON.stringify(r)}`)
    assert.equal(cli(...a.initArgv.map((x) => (x === a.p('criteria.md') ? put(a.dir, 'criteria-ok.md', criteriaWith([])) : x))).code, 0, '拒んだ init は台帳を作らない')
    // answer
    const b = kSetup(t, criteriaWith([]))
    assert.equal(b.r.code, 0, JSON.stringify(b.r))
    const before = cli('status', '--state', b.state)
    const ans = cli('answer', '--state', b.state, '--id', 'criteria', '--file', put(b.dir, 'criteria-bad.md', criteria))
    assert.equal(ans.code, 2, `answer: ${JSON.stringify(ans)}`)
    assert.ok(Array.isArray(ans.problems) && ans.problems.length > 0 && mentions(ans), `answer の problems: ${JSON.stringify(ans)}`)
    assert.deepEqual(cli('status', '--state', b.state), before, 'answer は台帳を変えない')
    // next の読み直し（確定前の入力変更）
    const c = kSetup(t, criteriaWith([]))
    assert.equal(c.r.code, 0, JSON.stringify(c.r))
    writeFileSync(c.p('criteria.md'), criteria)
    const n = cli('next', '--state', c.state)
    assert.equal(n.stop, 'blocked', `next: ${JSON.stringify(n)}`)
    assert.equal(n.cause, 'input')
    assert.ok(Array.isArray(n.problems) && n.problems.length > 0 && mentions(n), `next の problems: ${JSON.stringify(n)}`)
    assert.equal(readContract(c.state, KIND.GOAL), null)
    writeFileSync(c.p('criteria.md'), criteriaWith([]))
    const back = await c.drive(fakeAgent())
    assert.equal(back.stop.stop, 'complete', `本文を変えていないので、元に戻せば照合して complete: ${JSON.stringify(back.stop)}`)
  })
}

test('欄つきの criteria で init し、入力を変えずに next を流しても inconsistent にならない（照合の前と complete の後）', async (t) => {
  const s = kSetup(t, criteriaWith(['symptom']))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.step, 'goal', `照合の呼び出しを開く: ${JSON.stringify(n)}`)
  assert.equal(n.inconsistent, undefined)
  const { stop } = await s.drive(kindAgent('repro'))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const again = cli('next', '--state', s.state)
  assert.equal(again.stop, 'complete', JSON.stringify(again))
  assert.equal(again.inconsistent, undefined)
  assert.equal(again.version, stop.version)
})

// 提出の形（design.md「書き方と照合の置き場」の表の submit の行）。期待: attempts が増え、上限で attempts:goal。
const BAD_KINDS = [
  ['kinds が無い', () => undefined],
  ['閉集合の外の種類', () => [{ id: 'AC1', kind: 'regression' }]],
  ['基準の id の抜け', () => []],
  ['基準の id の重なり', () => [{ id: 'AC1', kind: 'none' }, { id: 'AC1', kind: 'none' }]],
  ['目標の id への種類', () => [{ id: 'AC1', kind: 'none' }, { id: 'G1', kind: 'none' }]],
  ['制約の id への種類', () => [{ id: 'AC1', kind: 'none' }, { id: 'D1', kind: 'none' }]],
  ['実在しない id への種類', () => [{ id: 'AC1', kind: 'none' }, { id: 'AC9', kind: 'none' }]],
]
for (const [what, kindsOf] of BAD_KINDS) {
  test(`submit の種類の照合（${what}）: 提出は照合に落ちて attempts が増え、上限で attempts:goal の needs_input`, async (t) => {
    const s = setup(t)
    assert.equal(s.r.code, 0, JSON.stringify(s.r))
    const log = []
    const { stop } = await s.drive(fakeAgent((q) => {
      const r = { outcomes: defaultResult(q).outcomes }
      const k = kindsOf(q)
      return k === undefined ? r : { ...r, kinds: k }
    }, { log }))
    assert.deepEqual(log[0].submits.map((x) => [x.ok, x.dropped]), [[false, false], [false, true]], `提出は照合に落ちる: ${JSON.stringify(log[0].submits)}`)
    assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
    assert.deepEqual(stop.questions.map((q) => q.id), ['attempts:goal'])
    assert.equal(rejectedCount(s.state), 2, '照合に落ちた提出ごとに出来事 rejected_output')
    assert.equal(readContract(s.state, KIND.GOAL), null)
  })
}

// 欄が利用者の言葉に忠実か（design.md「欄が利用者の言葉に忠実か」）: 照合役が食い違う基準を成果の items から外すと、unmet の O<n> の経路で問う。
const MISMATCH_CRITERIA = `${AC1_LINE}\n- AC2: 計算にかかる時間を 200 ms 以内にする 〔request: ${FAIL_QUOTE}〕\n  - fail: > 20 ms 〔request: ${FAIL_QUOTE}〕\n`
const MISMATCH_OUTCOME = { outcome: '計算を 200 ms 以内に終える（基準 AC2 の欄 fail が > 20 ms で依頼と食い違う）', quotes: [{ source: 'request', quote: FAIL_QUOTE }] }
const mismatchAgent = (covered) => fakeAgent((q) => ({
  outcomes: [...defaultResult(q).outcomes.map((o) => ({ ...o, items: covered ? o.items : o.items.filter((id) => id !== 'AC2') })), { ...MISMATCH_OUTCOME, items: covered ? ['AC2'] : [] }],
  kinds: q.criteria.map((c) => ({ id: c.id, kind: c.id === 'AC2' ? 'numeric' : 'none' })),
}))

test('欄の食い違い: 偽の照合役が fail の食い違う基準を成果の items から外して返すと needs_input、問い O<n>、契約の unmet にその成果と引用が載る', async (t) => {
  const s = kSetup(t, MISMATCH_CRITERIA)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const { stop } = await s.drive(mismatchAgent(false))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['O1'])
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet, [{ id: 'O1', ...MISMATCH_OUTCOME }])
})

test('欄の食い違い: O<n> の問いの文が基準の id と欄の名前を含み、基準の fail を直して answer --id criteria --file すると、次の照合で complete に進み A<n> の制約が増えない', async (t) => {
  const s = kSetup(t, MISMATCH_CRITERIA)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const first = await s.drive(mismatchAgent(false))
  assert.equal(first.stop.stop, 'needs_input', JSON.stringify(first.stop))
  const q = first.stop.questions.find((x) => x.id === 'O1')
  assert.ok(q && q.text.includes('AC2') && q.text.includes('fail'), `問いの文に基準と欄: ${JSON.stringify(first.stop.questions)}`)
  const fixed = MISMATCH_CRITERIA.replace('fail: > 20 ms', 'fail: > 200 ms')
  const r = cli('answer', '--state', s.state, '--id', 'criteria', '--file', put(s.dir, 'criteria-fixed.md', fixed))
  assert.equal(r.code, 0, JSON.stringify(r))
  const second = await s.drive(mismatchAgent(true))
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  const g = readContract(s.state, KIND.GOAL)
  assert.ok(!g.constraints.some((c) => /^A\d+$/.test(c.id)), `A<n> の制約が増えない: ${JSON.stringify(g.constraints)}`)
  assert.deepEqual(g.criteria.find((c) => c.id === 'AC2').fail, { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: FAIL_QUOTE }] })
})

// 種類は照合ごとに付け直す（design.md「回答」の「どの回答も match を戻すので、種類は次の照合で付け直す」）。
test("種類の付け直し: 4'' の後に欄を足して answer --id criteria --file し、照合役が同じ種類を返すと、その種類と欄が契約に出る", async (t) => {
  const s = kSetup(t, criteriaWith([]))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const first = await s.drive(kindAgent('repro'))
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['criteria'], JSON.stringify(first.stop))
  const r = cli('answer', '--state', s.state, '--id', 'criteria', '--file', put(s.dir, 'criteria-fixed.md', criteriaWith(['symptom'])))
  assert.equal(r.code, 0, JSON.stringify(r))
  const second = await s.drive(kindAgent('repro'))
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).criteria, [{ ...AC1_ITEM, kind: 'repro', symptom: FIELD_CONTRACT.symptom }])
})

test('種類の付け直し: 受理の後の answer --id O<n> のあと、照合役が別の種類を返すと、次の照合の種類が契約に出る', async (t) => {
  const s = kSetup(t, criteriaWith([]))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const first = await s.drive(kindAgent('invariant', { gap: true }))
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['O1'], JSON.stringify(first.stop))
  assert.equal(readContract(s.state, KIND.GOAL).criteria[0].kind, 'invariant')
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1', '--text', '依存は足さないと決めた').code, 0)
  const second = await s.drive(kindAgent('none'))
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.equal(readContract(s.state, KIND.GOAL).criteria[0].kind, 'none')
})

test('種類の付け直し: answer での更新の後に、照合役が別の種類を返すと、次の照合の種類が契約に出る', async (t) => {
  const s = kSetup(t, criteriaWith([]))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const first = await s.drive(kindAgent('invariant'))
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  assert.equal(readContract(s.state, KIND.GOAL).criteria[0].kind, 'invariant')
  assert.equal(cli('answer', '--state', s.state, '--id', 'decisions', '--text', `${DEFAULT_FILES['decisions.md']}\n- 結果の型も揃えてほしい`).code, 0)
  const second = await s.drive(kindAgent('none'))
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.equal(second.steps.length, 1, 'answer での更新で照合をやり直す')
  assert.equal(readContract(s.state, KIND.GOAL).criteria[0].kind, 'none')
})

test('欄の引用も、項 AC<n>.symptom・AC<n>.fail として検証器に渡し、拒まれると blocked（cause: input）で契約を書かない', async (t) => {
  for (const [field, kind] of [['symptom', 'repro'], ['fail', 'numeric']]) {
    await t.test(field, async (child) => {
      const s = kSetup(child, criteriaWith([field]))
      assert.equal(s.r.code, 0, JSON.stringify(s.r))
      const id = `AC1.${field}`
      fakeChecker(child, { stdout: JSON.stringify({ ok: false, item: id, reason: '欄の引用を拒む' }), code: 1 })
      const { stop } = await s.drive(kindAgent(kind))
      assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
      assert.equal(stop.cause, 'input')
      assert.ok(stop.reasons.join(' ').includes(id), JSON.stringify(stop))
      assert.equal(readContract(s.state, KIND.GOAL), null)
      const { sources, items } = checkerInput()
      const cites = items.find((i) => i.id === id)?.cites ?? []
      assert.ok(cites.length > 0, `${id} の引用を渡す: ${JSON.stringify(items)}`)
      for (const c of cites) {
        const source = sources.find((x) => x.id === c.source)
        assert.equal(c.version, source.version)
        assert.ok(source.text.includes(c.quote), c.quote)
      }
    })
  }
})

test('種類だけが違う 2 つの照合は、契約の version が違う', async (t) => {
  const versions = []
  for (const kind of ['invariant', 'none']) {
    const s = kSetup(t, criteriaWith([]))
    assert.equal(s.r.code, 0, JSON.stringify(s.r))
    const { stop } = await s.drive(kindAgent(kind))
    assert.equal(stop.stop, 'complete', JSON.stringify(stop))
    const g = readContract(s.state, KIND.GOAL)
    assert.equal(g.criteria[0].kind, kind)
    versions.push(g.version)
  }
  assert.notEqual(versions[0], versions[1])
})

test('KIND_MEANINGS（goal-core.mjs）の鍵と CRITERION_KINDS（ledger の api.mjs）の鍵は同じ集合で、閉集合の 4 つ', () => {
  const ledgerKeys = Object.keys(CRITERION_KINDS)
  assert.deepEqual(Object.keys(KIND_MEANINGS).sort(), [...ledgerKeys].sort())
  assert.deepEqual([...ledgerKeys].sort(), [...KINDS].sort())
})
