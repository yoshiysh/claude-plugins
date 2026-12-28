// Issue #528: prd・spec の草稿を、外から 1 手ずつ（single-hand の begin・record）流し、独立の監査の後だけに確定（finalize）する。
// loom は本物の CLI を別のプロセスで流す（再起動は毎回別のプロセスであることで模す）。triage・flow・settle・draft は本物の CLI の main、役は固定の応答。
// 期待値は Issue の完了の確認から導く: 一手が内側で別の手やワークフローを流さない。監査の後に変わった版・別の段の状態は確定しない。
// 前の段を保存する前に次の段を開始しない。再開しても case_coverage と段の文書の全体の検査を飛ばせない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, findingsFile, readContract, readSelfRun, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as draft } from '../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { main as settle } from '../plugins/loom/skills/settle/scripts/settle-cli.mjs'
import { auditBindingProblem, finalizeProblem, pendingFinalize, wholeDocProblem } from '../plugins/loom/skills/loom/scripts/single-hand.mjs'
import { DOC_KEYS } from './helpers/doc-design.mjs'
import { intakeResult, requestQuote, runDesign, runDraft, runSettle, writeUnit } from './helpers/doc-stage-cli.mjs'
import { main as triage } from '../plugins/loom/skills/triage/scripts/triage-cli.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { run, setup } from './helpers/loom-run.mjs'
import { isComputed } from './helpers/test-design.mjs'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugins/loom/skills/loom/scripts/loom-cli.mjs')
function cli(...argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
  let output
  try { output = JSON.parse(r.stdout) } catch { output = { raw: r.stdout, stderr: r.stderr } }
  return { code: r.status, output }
}
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r.output)); return r.output }
const refused = (r, reason) => {
  assert.equal(r.code, 2, JSON.stringify(r.output))
  assert.equal(r.output.class, 'refused', JSON.stringify(r.output))
  assert.equal(r.output.reason, reason, JSON.stringify(r.output))
  return r.output
}

const MAKER = 'maker-a'
const CHECKER = 'checker-b'
const advance = (s) => cli('next', '--state', s.state, '--advance-only')
const begin = (s, actor, at) => cli('single-hand', 'begin', '--state', s.state, '--actor', actor, ...(at ? ['--stage', at.stage, '--hand', String(at.hand), '--subkind', at.subkind] : []))
const record = (s, b, actor, ...extra) => cli('single-hand', 'record', '--state', s.state, '--session', b.session, '--actor', actor, ...extra)
const resume = (s, b) => cli('single-hand', 'resume', '--state', s.state, '--session', b.session)
const finalize = (s, stage) => cli('single-hand', 'finalize', '--state', s.state, '--stage', stage)
const rowsOf = (s) => readSelfRun(s.state, 'loom').run.rows
const actorFor = (hand) => (hand === 1 || hand === 3 ? MAKER : CHECKER)

const DOCS = {
  prd: '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n',
  spec: [
    '# 認証の仕様', '', '## 状態', '', '```mermaid', 'stateDiagram-v2', '    [*] --> 待機', '    待機 --> 認証中 : 送信', '    認証中 --> 完了 : 成功',
    '    認証中 --> 待機 : 失敗', '    完了 --> [*]', '```', '', '## 仕様項目', '', '#### SP-AUTH-001 ログイン', '', 'システムは利用者を認証する。', '',
  ].join('\n'),
}
const META = { prd: { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: '機能 A' }] }, spec: { tbd: [], trace: [{ item_id: 'SP-AUTH-001', kind: 'input', quote: '機能 A' }] } }
const docFile = (s, stage) => path.join(s.repo, 'docs', `${DOC_KEYS[stage]}.md`)

// 文書の段だけの run（test・impl は外す）。照らす先を持たない新しい依頼。
function docRun(t, { skipSpec = false } = {}) {
  const s = setup(t, { expand: false, layers: !skipSpec ? false : true })
  ok(run(['expand-todo', '--state', s.state, '--skip', 'test:既存を使う', '--skip', 'impl:既存を使う', ...(skipSpec ? ['--skip', 'spec:既存を使う'] : [])]))
  return s
}

// 検査の手の証拠（LLM は audit の記録、loom が計算しない機械の検査は指摘のファイル）。手 2・4 の record の引数を返す。
function checkEvidence(s, b, findings = []) {
  if (b.method === 'llm') {
    const d = path.join(s.state, 'out', 'audit', 'stages', b.stage)
    mkdirSync(d, { recursive: true })
    const doc = { schema: 1, run: b.todo_run, entry: b.entry, round: b.round, hand: b.hand, check: b.check, method: b.method, findings, ...goalRows(s.state, b) }
    writeFileSync(path.join(d, findingsFile(doc)), JSON.stringify(doc, null, 1))
    return []
  }
  if (isComputed(b.check)) return []
  const p = path.join(s.dir, `f-${b.stage}-${b.round}-${b.hand}-${b.check}.json`)
  writeFileSync(p, JSON.stringify(findings))
  return ['--findings-file', p]
}

// 手 b の外の仕事（設計・生成・検査）をして、record の引数を返す。生成の手は書いた文書の全てを対象にする。
function work(s, b, { findings = [] } = {}) {
  if (b.hand === 1) {
    runDesign(s, b.stage, { values: ['文書を 1 つにする'], fixed: b.stage === 'spec' ? { [DOC_KEYS.prd]: docFile(s, 'prd') } : {} })
    return []
  }
  if (b.hand === 3) {
    const files = runDraft(s, b.stage, { md: DOCS[b.stage], meta: META[b.stage] })
    return ['--target-files', JSON.stringify(files), '--layer-files', JSON.stringify({ [b.stage]: files })]
  }
  return checkEvidence(s, b, findings)
}

// 要求文書を 2 つ（a・b）持つ prd の手 1 と手 3。部分の修正で片方だけを対象にする記録を作るのに使う。
const TWO = { 'requirements/a': DOCS.prd, 'requirements/b': '# 監査の要求\n\n## 要求一覧\n\n#### PR-AUD-001 記録\n\nシステムは操作を記録しなければならない。\n' }
const TWO_META = { 'requirements/a': META.prd, 'requirements/b': { tbd: [], trace: [{ item_id: 'PR-AUD-001', kind: 'input', quote: '機能 A' }] } }
function workTwo(s, b, opts) {
  if (b.hand === 1) {
    const intake = intakeResult(DOC_KEYS.prd, { quote: requestQuote(s.request) })
    intake.plan.docs.push({ key: 'requirements/b', concern: '対象', covers: [], fixed: false })
    intake.plan.units[0].docs.push('requirements/b')
    ok(triage(['init', '--state', s.state, '--request', s.request, '--stage', 'prd']))
    ok(triage(['next', '--state', s.state]))
    const file = path.join(s.dir, 'intake-two.json')
    writeFileSync(file, JSON.stringify(intake))
    assert.equal(ok(triage(['ingest', '--state', s.state, '--result', file])).stop, 'complete')
    runSettle(s)
    return []
  }
  if (b.hand === 3) {
    const files = s.drafted ?? draftTwo(s)
    delete s.drafted
    return ['--target-files', JSON.stringify(files), '--layer-files', JSON.stringify({ prd: files })]
  }
  return work(s, b, opts)
}
function draftTwo(s) {
  ok(draft(['init', '--state', s.state, '--repo', s.repo, '--request', s.request, '--stage', 'prd']))
  const written = []
  for (let i = 0; i < 5; i++) {
    const b = ok(draft(['begin', '--state', s.state]))
    if (b.step !== 'writer') break
    for (const u of b.units) {
      const key = (doc) => Object.keys(TWO).find((k) => doc.path.endsWith(`${k}.md`))
      ok(draft(['ingest', '--state', s.state, '--unit', u.unit, '--result', writeUnit(s.dir, u, (doc) => ({ md: TWO[key(doc)], meta: TWO_META[key(doc)] }))]))
      written.push(...u.docs.map((doc) => doc.path))
    }
  }
  return written
}

// 外の呼び手: 位置を advance-only で知り、その手を begin し、仕事をして record する。保存の待ちは finalize してから begin し直す。
// onBegin(b) が false を返したら止まる。findingsOf(b) は検査の手の指摘。
function drive(s, { onBegin = () => true, findingsOf = () => [], limit = 40, doWork = work } = {}) {
  const log = []
  for (let i = 0; i < limit; i++) {
    const pos = ok(advance(s))
    if (pos.stop || pos.ended) return { end: pos, log }
    assert.equal(pos.action, 'advanced', JSON.stringify(pos))
    const before = rowsOf(s).filter((r) => r.kind === 'start').length
    let r = begin(s, actorFor(pos.hand), pos)
    if (r.code === 2 && r.output.reason === 'needs_finalize') {
      const unsaved = log.findLast((x) => x.hand === 4).stage
      log.push({ refused: 'needs_finalize', stage: pos.stage, unsaved, starts: rowsOf(s).filter((x) => x.kind === 'start').length - before })
      ok(finalize(s, unsaved))
      r = begin(s, actorFor(pos.hand), pos)
    }
    const b = ok(r)
    assert.equal(b.action, 'hand', JSON.stringify(b))
    const startsAdded = rowsOf(s).filter((x) => x.kind === 'start').length - before
    if (onBegin(b) === false) return { stopped: b, log }
    const args = doWork(s, b, { findings: findingsOf(b) })
    const rec = ok(record(s, b, actorFor(b.hand), ...args))
    log.push({ stage: b.stage, entry: b.entry, round: b.round, hand: b.hand, subkind: b.subkind, check: b.check, session: b.session, startsAdded, class: rec.class, audit: b.audit })
  }
  return assert.fail(`${limit} 手で止まらない`)
}

// 会話 session の開始の行から確定の行までの子の行のスキル（attempt の <試行>/<スキル>）。
function childSkillsOf(s, session) {
  const rows = rowsOf(s)
  const start = rows.find((r) => r.kind === 'start' && r.refs.includes(`single:${session}`))
  const settleRow = rows.find((r) => r.kind === 'settle' && r.refs.includes(`single:${session}`))
  return [...new Set(rows.filter((r) => r.kind === 'child' && r.seq > start.seq && r.seq < settleRow.seq && String(r.attempt).startsWith(`${start.attempt}/`))
    .map((r) => String(r.attempt).slice(start.attempt.length + 1)))].sort()
}
const OWNERS = { 1: { prd: ['settle', 'triage'], spec: ['flow', 'settle', 'triage'] }, 3: { prd: ['draft'], spec: ['draft'] } }
// 手 1 は契約のスキルの全てが complete になって確定するので一致を、draft は loom の run に子の行を書かないので含まれることを見る。
function assertOwnChildren(s, x) {
  const got = childSkillsOf(s, x.session)
  if (x.hand === 1) assert.deepEqual(got, OWNERS[1][x.stage], `${x.stage} の手 1`)
  else assert.ok(got.every((k) => OWNERS[3][x.stage].includes(k)), `${x.stage} の手 3: ${got}`)
}

// ---------------- 通し（初稿） ----------------

test('初稿: prd・spec の各手を 1 つずつ流し、手ごとに子は自分のスキルだけ、前の段を保存するまで次の段を開始しない', (t) => {
  const s = docRun(t)
  const { end, log } = drive(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  const hands = log.filter((x) => x.hand)
  // 一手は開始の行を 1 つだけ足し、同じ手を 2 度開始しない（内側で別の手を流さない）。
  assert.ok(hands.every((x) => x.startsAdded === 1), JSON.stringify(hands.map((x) => x.startsAdded)))
  const seen = hands.map((x) => `${x.stage}:${x.round}:${x.hand}:${x.subkind}`)
  assert.deepEqual(seen, [...new Set(seen)])
  // 設計と生成の手の子は、その手のスキルだけ（手 1 の間に draft を、手 3 の間に triage・settle・flow を流さない）。
  for (const x of hands.filter((h) => h.hand === 1 || h.hand === 3)) assertOwnChildren(s, x)
  // 一括のワークフロー（旧 prd-spec）を起動した記録が無い。
  assert.doesNotMatch(JSON.stringify(rowsOf(s)), /prd-spec|workflow/)
  // 両方の段の手 2・4 に場合の照合がある。
  for (const stage of ['prd', 'spec']) for (const hand of [2, 4]) assert.ok(hands.some((x) => x.stage === stage && x.hand === hand && x.check === 'case_coverage'), `${stage} の手 ${hand}`)
  // 手 4 の LLM の対象は段の文書の全体（draft がこの段で書いた全て）。
  for (const stage of ['prd', 'spec']) {
    const h4 = hands.find((x) => x.stage === stage && x.hand === 4 && x.check === 'llm')
    assert.deepEqual(h4.audit.stage_hand.targets[stage].map((f) => path.resolve(s.state, f)), [docFile(s, stage)])
  }
  // spec の手 1 は prd の保存の前に断られ、断りは開始の行を足さない。
  const gate = log.find((x) => x.refused)
  assert.deepEqual([gate.stage, gate.unsaved, gate.starts], ['spec', 'prd', 0])
  assert.ok(existsSync(path.join(s.repo, 'docs', 'requirements', 'INDEX.md')), 'prd の保存で INDEX が書かれる')
  // 最後の段は run が終わった後に確定する。再送は記録した結果を返し、put と report を流し直さない。
  const fin = ok(finalize(s, 'spec'))
  assert.equal(fin.action, 'finalized')
  assert.ok(existsSync(path.join(s.repo, 'docs', 'specifications', 'INDEX.md')))
  assert.ok(fin.formal_models.length >= 1, JSON.stringify(fin))
  assert.match(readFileSync(fin.report.path, 'utf8'), /^# 事後報告/)
  assert.equal(createHash('sha256').update(readFileSync(fin.report.path)).digest('hex'), fin.report.sha256)
  const again = ok(finalize(s, 'spec'))
  assert.equal(again.replay, true)
  assert.equal(again.digest, fin.digest)
  // prd の報告の写しは、spec の draft init が draft の報告を消した後も残る。
  const prd = ok(finalize(s, 'prd'))
  assert.equal(prd.replay, true)
  assert.ok(existsSync(prd.report.path))
})

// ---------------- 部分修正（差し戻しの周） ----------------

test('部分修正: 手 4 の重い指摘で差し戻した周も手を 1 つずつ流し、手 3 は段の文書の全体を対象にしないと記録できない', (t) => {
  const s = docRun(t, { skipSpec: true })
  let wrongTried = false
  const { end, log } = drive(s, {
    doWork: workTwo,
    findingsOf: (b) => (b.hand === 4 && b.check === 'llm' && b.round === 1
      ? [{ id: 'F1', severity: 'high', layer: 'prd', claim: 'PR-AUTH-001 の条件が足りない', path: docFile(s, 'prd'), quote: 'システムは利用者を認証しなければならない。' }] : []),
    onBegin: (b) => {
      if (b.hand !== 3 || b.round !== 2 || wrongTried) return true
      wrongTried = true
      // 書いた版を workTwo の記録が使う（同じ周で draft を 2 度流さない）。
      s.drafted = draftTwo(s)
      const [a] = s.drafted.filter((f) => f.endsWith('requirements/a.md'))
      // 直した文書だけを対象にした記録は断る（手 4 が段の文書の片方だけを検査しないように）。
      const out = refused(record(s, b, MAKER, '--target-files', JSON.stringify([a]), '--layer-files', JSON.stringify({ prd: [a] })), 'mismatch')
      assert.match(out.error, /requirements\/b\.md/)
      return true
    },
  })
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.ok(wrongTried)
  const r2 = log.filter((x) => x.hand && x.round === 2)
  assert.deepEqual(r2.filter((x) => x.hand === 1 || x.hand === 3).map((x) => x.hand), [1, 3])
  assert.ok(r2.every((x) => x.startsAdded === 1))
  for (const x of r2.filter((h) => h.hand === 1 || h.hand === 3)) assertOwnChildren(s, x)
  assert.ok(r2.some((x) => x.hand === 4 && x.check === 'case_coverage'))
  const audited = r2.find((x) => x.hand === 4 && x.check === 'llm').audit.stage_hand.targets.prd.map((f) => path.resolve(s.state, f)).sort()
  assert.deepEqual(audited, Object.keys(TWO).map((k) => path.join(s.repo, 'docs', `${k}.md`)))
  assert.equal(log.find((x) => x.hand === 4 && x.round === 1 && x.check === 'llm').class, 'counterexample')
  assert.doesNotMatch(JSON.stringify(rowsOf(s)), /prd-spec|workflow/)
  assert.equal(ok(finalize(s, 'prd')).round, 2)
})

// ---------------- 監査中の改変 ----------------

// prd の手 3 を記録し、手 4 の最初の検査を開始したところで止める。
function toAudit(t) {
  const s = docRun(t, { skipSpec: true })
  const { stopped } = drive(s, { onBegin: (b) => b.hand !== 4 })
  return { s, h4: stopped }
}

test('監査中に draft の版が変わると、外の記録は手 4 を stale で断る。通常の口で記録しても封印が断り、finalize もしない', (t) => {
  const { s, h4 } = toAudit(t)
  // 文書は同じままで draft の meta だけを書き換え、draft の書き終わりの版を変える。
  ok(draft(['rework', '--state', s.state, '--unit', 'U-1']))
  runDraft(s, 'prd', { md: DOCS.prd, meta: { ...META.prd, trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: '機能 A を実装する' }] } })
  const b = h4
  const out = refused(record(s, b, CHECKER, ...checkEvidence(s, b)), 'stale')
  assert.match(out.error, /draft の版が手 3 で結んだ版/)
  // 外の口を使わずに全ての検査を通常の record-hand で確定しても、段は合格せず封印もしない。
  let blocked = null
  for (let i = 0; i < 10 && !blocked; i++) {
    const n = ok(cli('next', '--state', s.state))
    if (n.stop) {
      blocked = n
      break
    }
    ok(cli('record-hand', '--state', s.state, '--stage', n.stage, '--entry', String(n.entry), '--round', String(n.round), '--hand', String(n.hand), '--subkind', n.subkind,
      ...(n.check ? ['--check', n.check] : []), ...(n.method ? ['--method', n.method] : []), ...checkEvidence(s, n)))
  }
  assert.deepEqual([blocked?.stop, blocked?.cause, blocked?.seal?.command], ['blocked', 'insufficient_evidence', 'mark-audited'], JSON.stringify(blocked))
  refused(finalize(s, 'prd'), 'needs_next')
  assert.ok(!existsSync(path.join(s.repo, 'docs', 'requirements', 'INDEX.md')))
})

test('別の段の draft の状態では手 4 を記録できない', (t) => {
  const { s, h4 } = toAudit(t)
  const st = readContract(s.state, KIND.DRAFT_STATUS)
  // 次の段の draft が status を置き換えた状態（段の印だけが違う）。
  writeFileSync(path.join(s.state, 'out', 'draft', 'status.json'), JSON.stringify({ ...st, stage: 'spec' }))
  const out = refused(record(s, h4, CHECKER, ...checkEvidence(s, h4)), 'stale')
  assert.match(out.error, /段 prd のものでない/)
})

// ---------------- 保存の前の次の段・封印の後の改変 ----------------

test('保存の前に spec の triage・settle を init すると、prd の finalize は断り何も保存しない。封印の後に文書を変えても保存しない', (t) => {
  for (const tamper of ['settle', 'doc']) {
    const s = docRun(t)
    // prd を合格まで流す（spec の手 1 の begin で止まる直前まで）。
    for (let i = 0; i < 20; i++) {
      const pos = ok(advance(s))
      if (pos.stage === 'spec') break
      const b = ok(begin(s, actorFor(pos.hand), pos))
      ok(record(s, b, actorFor(b.hand), ...work(s, b)))
    }
    assert.equal(readTodo(s.state).items.find((i) => i.stage === 'prd').state, 'passed')
    refused(begin(s, MAKER), 'needs_finalize')
    if (tamper === 'settle') {
      ok(settle(['init', '--state', s.state]))
    } else {
      writeFileSync(docFile(s, 'prd'), `${DOCS.prd}\n追記\n`)
    }
    const out = refused(finalize(s, 'prd'), 'stale')
    assert.match(out.error, tamper === 'settle' ? /settle/ : /put が拒んだ/, out.error)
    assert.ok(!existsSync(path.join(s.repo, 'docs', 'requirements', 'INDEX.md')), tamper)
    // 断った後も spec は begin できない（保存を飛ばして次の段の init へ進めない）。
    refused(begin(s, MAKER), 'needs_finalize')
  }
})

// 通常の next の口は、外の口の保存の関門を持たない（単体の制御に混ぜない）。
test('通常の next は保存の関門を持たず、prd の合格の後に spec の手 1 を返す', (t) => {
  const s = docRun(t)
  for (let i = 0; i < 20; i++) {
    const pos = ok(advance(s))
    if (pos.stage === 'spec') break
    const b = ok(begin(s, actorFor(pos.hand), pos))
    ok(record(s, b, actorFor(b.hand), ...work(s, b)))
  }
  const n = ok(cli('next', '--state', s.state))
  assert.deepEqual([n.action, n.stage, n.hand], ['hand', 'spec', 1])
})

// ---------------- 再開 ----------------

test('再開: 手 3 の中断の後は同じ会話で記録でき、手 4 は再開しても case_coverage を飛ばして LLM の検査へ進めない', (t) => {
  const s = docRun(t, { skipSpec: true })
  const { stopped: b3 } = drive(s, { onBegin: (b) => b.hand !== 3 })
  assert.equal(ok(resume(s, b3)).state, 'begun')
  const args = work(s, b3)
  // 別のプロセスからの確認。draft は loom の run に子の行を書かないので、生成の済みは記録で知らせる（begin は手 3 を開始し直さない）。
  assert.equal(ok(resume(s, b3)).state, 'begun')
  assert.equal(ok(begin(s, MAKER)).action, 'resume')
  ok(record(s, b3, MAKER, ...args))
  const pos = ok(advance(s))
  assert.deepEqual([pos.hand, pos.subkind], [4, 'machine:case_coverage'])
  refused(begin(s, CHECKER, { ...pos, subkind: 'llm:audit' }), 'mismatch')
  const b4 = ok(begin(s, CHECKER, pos))
  assert.equal(ok(resume(s, b4)).state, 'begun')
  ok(record(s, b4, CHECKER, ...checkEvidence(s, b4)))
  assert.equal(ok(resume(s, b4)).state, 'recorded')
  const next = ok(advance(s))
  assert.deepEqual([next.hand, next.subkind], [4, 'llm:audit'])
})

// ---------------- 判断の純関数 ----------------

test('pendingFinalize: 合格して封印した段のうち、同じ封印の確定が無い段だけを返す', () => {
  const seal = { entry: 1, round: 1, digest: 'd1' }
  const todo = (state) => ({ items: [{ stage: 'prd', state }, { stage: 'spec', state: 'pending' }] })
  assert.deepEqual(pendingFinalize({ prd: seal }, {}, todo('passed')), ['prd'])
  assert.deepEqual(pendingFinalize({ prd: seal }, { prd: { ...seal } }, todo('passed')), [])
  assert.deepEqual(pendingFinalize({ prd: { ...seal, entry: 2 } }, { prd: seal }, todo('passed')), ['prd'], '並べ直しでまた合格したら確定し直す')
  assert.deepEqual(pendingFinalize({ prd: seal }, {}, todo('pending')), [], '並べ直しで開き直した段は待たない')
  assert.deepEqual(pendingFinalize(undefined, undefined, todo('passed')), [])
})

test('wholeDocProblem・auditBindingProblem・finalizeProblem: 段の印と版の違いを断る', () => {
  const st = { stage: 'prd', work: '/r', phase: 'audit', tree_digest: 't', audited_digest: 't', resolutions_digest: 'r',
    docs: [{ key: 'requirements/a', fixed: false }, { key: 'requirements/b', fixed: false }, { key: 'requirements/x', fixed: true }, { key: 'specifications/a', fixed: false }] }
  assert.equal(wholeDocProblem(st, 'prd', ['/r/docs/requirements/a.md', '/r/docs/requirements/b.md']), null)
  assert.match(wholeDocProblem(st, 'prd', ['/r/docs/requirements/a.md']), /requirements\/b\.md/)
  assert.match(wholeDocProblem({ ...st, stage: undefined }, 'prd', []), /段の印が無い/)
  assert.match(wholeDocProblem(st, 'spec', []), /段 spec のものでない/)
  const bound = { entry: 1, round: 2, tree_digest: 't', work: '/r' }
  assert.equal(auditBindingProblem(bound, st, { stage: 'prd', entry: 1, round: 2 }), null)
  assert.match(auditBindingProblem(bound, st, { stage: 'prd', entry: 1, round: 1 }), /結んでいない/)
  assert.match(auditBindingProblem(bound, { ...st, tree_digest: 'u' }, { stage: 'prd', entry: 1, round: 2 }), /変わった/)
  assert.match(auditBindingProblem(bound, { ...st, phase: 'write' }, { stage: 'prd', entry: 1, round: 2 }), /変わった/)
  const seal = { entry: 1, round: 2, digest: 't' }
  const item = { stage: 'prd', state: 'passed' }
  assert.equal(finalizeProblem({ stage: 'prd', seal, item, st, resolutionsDigest: 'r' }), null)
  assert.match(finalizeProblem({ stage: 'prd', seal: undefined, item, st, resolutionsDigest: 'r' }), /控えていない/)
  assert.match(finalizeProblem({ stage: 'prd', seal, item: { ...item, state: 'in_progress' }, st, resolutionsDigest: 'r' }), /合格していない/)
  assert.match(finalizeProblem({ stage: 'prd', seal, item, st: { ...st, stage: 'spec' }, resolutionsDigest: 'r' }), /draft の init が先/)
  assert.match(finalizeProblem({ stage: 'prd', seal, item, st: { ...st, tree_digest: 'u' }, resolutionsDigest: 'r' }), /控えた版/)
  assert.match(finalizeProblem({ stage: 'prd', seal, item, st, resolutionsDigest: 'other' }), /settle/)
})
