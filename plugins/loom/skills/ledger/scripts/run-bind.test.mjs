// ledger の境界の束縛の口（api.mjs の H.bindRun・H.init・H.continueRun・H.runBinding・H.runOf・H.setAttempt）、自分の run を持つ持ち主の口
// （H.ownRun・H.guard・H.settleOwn・runRepoOf）と公開の面（U2 の仕様「持ち主ごとの記録の規則」「束縛の口」「H.init」「他の口」
// 「自分の run を持つ持ち主の口」「公開」。受け入れ U2A1〜U2A11・U2A23 の loom 側・U2A30・U2A31・U2A33・U2A35〜U2A42・U2A44・U2A45）。
// 記録は rows.jsonl と out/run/*.json を node:fs で直に読んで照らす（runlog.mjs の口に頼らず、境界の観測だけで確かめる）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { LedgerError, RECORD_RULES, SURFACE, failureClass, listRuns, openLedger, readParentRef, readRun, readSelfRun, runRepoOf, runTransition, runsParent, scanRuns, unsettledOf, RUN_END_STATES, RUN_POLICIES, RUN_REQUESTS, RUN_ROW_CLASSES, RUN_ROW_KINDS } from './api.mjs'
import { bytesOf, frame, makeState, skillFile, tmpRoot, validStatus } from './test-harness.mjs'

// 置き場の根（LOOM_RUNS_ROOT）を一時ディレクトリに向け、本物のホームにも対象の repo にも書かない。境界は process.env を読む。
// ファイルの既定を先に向け（向け忘れた test の安全網）、各 test はその test の一時ディレクトリに向け直して終わりに戻す。
const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))
function useRunsRoot(t, root) {
  const T = path.join(root, 'runs-root')
  process.env.LOOM_RUNS_ROOT = T
  t.after(() => { process.env.LOOM_RUNS_ROOT = SAFE_ROOT })
  return T
}
// 仕様の共通の親: <根>/<repo の名前>-<sha256(realpath(<repo>/.git)) の 16 進の先頭 16 桁>。
const runsOf = (repo) => path.join(process.env.LOOM_RUNS_ROOT, `${path.basename(repo)}-${createHash('sha256').update(realpathSync(path.join(repo, '.git'))).digest('hex').slice(0, 16)}`)
// rows.jsonl をディレクトリに置き換える（在るのに読めも書けもしない記録の障害。U1 の分類では run_record_failed）。戻す関数を返す。
const breakRows = (dir) => {
  const f = path.join(dir, 'rows.jsonl')
  const keep = readFileSync(f)
  rmSync(f)
  mkdirSync(f)
  return () => { rmSync(f, { recursive: true, force: true }); writeFileSync(f, keep) }
}
const causeIs = (c) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra && e.extra.cause, c, `cause: ${e.message}`)
  return true
}
// .git ディレクトリを持つ一時の repo。記録の共通の親は repo の外の runsOf(repo)（置き場の根の直下）。
function repoOf(root, name = 'repo') {
  const r = path.join(root, name)
  mkdirSync(path.join(r, '.git'), { recursive: true })
  return r
}
const runDirs = (parent) => (existsSync(parent) ? readdirSync(parent).filter((n) => statSync(path.join(parent, n)).isDirectory()).sort() : [])
const rowsOf = (dir) => readFileSync(path.join(dir, 'rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const rowsText = (dir) => readFileSync(path.join(dir, 'rows.jsonl'), 'utf8')
const runFile = (state, f) => path.join(state, 'out', 'run', f)
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const textOrNull = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null)
const ledgerOf = (state, owner) => path.join(state, owner, 'ledger.json')

function board(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const T = useRunsRoot(t, root)
  const H = (owner) => openLedger(skillFile(root, owner), state, { lockWaitMs: 50 })
  return { root, state, H, T, repo: repoOf(root) }
}
// 自分の run の記録の場所（self-<owner>.json の run_dir）。
const selfOf = (state, owner) => readJson(runFile(state, `self-${owner}.json`))
const parentRef = (state) => readJson(runFile(state, 'parent.json'))
// loom の run を開いた黒板。
function loomBoard(t) {
  const b = board(t)
  const loom = b.H('loom')
  loom.init(frame(), { repo: b.repo })
  const self = selfOf(b.state, 'loom')
  return { ...b, loom, loomId: self.run_id, loomDir: self.run_dir }
}

// ---------------- own（loom・retro） ----------------

test('U2C1: loom の H.init(L, { repo }) は置き場の根の直下の runsOf(repo) に run を 1 つ開き、受付の行・self-loom.json・parent.json（attempt_id null）・台帳を書き、S.init の返り値を返す', (t) => {
  const { state, H, repo } = board(t)
  const ret = H('loom').init(frame(), { repo })
  assert.equal(ret, undefined, 'S.init の返り値（undefined）のまま')
  assert.equal(path.dirname(runsOf(repo)), path.resolve(process.env.LOOM_RUNS_ROOT), '共通の親は根の直下')
  const ids = runDirs(runsOf(repo))
  assert.equal(ids.length, 1)
  const dir = path.join(runsOf(repo), ids[0])
  const rows = rowsOf(dir)
  assert.equal(rows[0].kind, 'accept')
  assert.equal(rows[0].run_kind, 'loom')
  assert.equal(rows[0].run, ids[0])
  const self = selfOf(state, 'loom')
  assert.equal(self.schema, 1)
  assert.equal(self.owner, 'loom')
  assert.equal(self.run_id, ids[0])
  assert.equal(self.run_dir, dir)
  assert.deepEqual(parentRef(state), { schema: 1, owner: 'loom', run_id: ids[0], attempt_id: null, run_dir: dir })
  assert.ok(existsSync(ledgerOf(state, 'loom')))
})

for (const [id, ended] of [['U2C2', false], ['U2C3', true]]) {
  test(`${id}: loom の run が${ended ? '終わった' : '生きている'}黒板の retro の H.init（repo 無し）は、loom と同じ親の下に retro の run を開いて parent.json を移し、loom の rows.jsonl を変えない`, (t) => {
    const { state, H, repo, loom, loomDir } = loomBoard(t)
    if (ended) loom.finish({ stop: 'complete' })
    const loomRows = rowsText(loomDir)
    H('retro').init(frame())
    const ids = runDirs(runsOf(repo))
    assert.equal(ids.length, 2)
    const self = selfOf(state, 'retro')
    assert.equal(path.dirname(self.run_dir), runsOf(repo))
    assert.equal(rowsOf(self.run_dir)[0].run_kind, 'retro')
    const ref = parentRef(state)
    assert.equal(ref.run_id, self.run_id)
    assert.equal(ref.owner, 'retro')
    assert.equal(rowsText(loomDir), loomRows)
  })
}

test('U2C4: 参照も repo も無い retro の H.init は run_parent_unknown で、台帳・self-retro.json・parent.json を残さない', (t) => {
  const { state, H } = board(t)
  assert.throws(() => H('retro').init(frame()), causeIs('run_parent_unknown'))
  assert.equal(existsSync(ledgerOf(state, 'retro')), false)
  assert.equal(existsSync(runFile(state, 'self-retro.json')), false)
  assert.equal(existsSync(runFile(state, 'parent.json')), false)
})

test('U2C5: LOOM_RUNS_ROOT が通常のファイルなら loom の H.init は run_record_failed で、台帳・self-loom.json・parent.json を残さない', (t) => {
  const { state, H, T, repo } = board(t)
  writeFileSync(T, 'not a dir')
  assert.throws(() => H('loom').init(frame(), { repo }), causeIs('run_record_failed'))
  assert.equal(existsSync(ledgerOf(state, 'loom')), false)
  assert.equal(existsSync(runFile(state, 'self-loom.json')), false)
  assert.equal(existsSync(runFile(state, 'parent.json')), false)
  assert.equal(readFileSync(T, 'utf8'), 'not a dir')
})

test('U2C6: parent.json の run_dir が消えた黒板では、retro の H.init と design の H.bindRun・H.runBinding・claim・submit・ingest・H.record が run_ref_broken で、run が増えず台帳も参照も変わらない', (t) => {
  const { state, H, repo, loomDir } = loomBoard(t)
  const design = H('design')
  design.init(frame({ pending: pendingOf() }))
  const designLedger = readFileSync(ledgerOf(state, 'design'), 'utf8')
  rmSync(loomDir, { recursive: true, force: true })
  const refBefore = textOrNull(runFile(state, 'parent.json'))
  const count = runDirs(runsOf(repo)).length
  assert.throws(() => H('retro').init(frame()), causeIs('run_ref_broken'))
  assert.equal(existsSync(ledgerOf(state, 'retro')), false)
  assert.throws(() => design.bindRun({}), causeIs('run_ref_broken'))
  assert.throws(() => design.runBinding(), causeIs('run_ref_broken'))
  assert.throws(() => design.claim(ARGV, { validate: noIssues, take: () => ({ tasks: [] }) }), causeIs('run_ref_broken'))
  assert.throws(() => design.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) }), causeIs('run_ref_broken'))
  assert.throws(() => design.ingest({ call: 'c1', resultFile: resultFile(state) }, INGEST_HOOKS), causeIs('run_ref_broken'))
  assert.throws(() => design.record({ kind: 'start', stage: 'design', round: 1, subject: 'x', state: 'started' }), causeIs('run_ref_broken'))
  assert.equal(runDirs(runsOf(repo)).length, count)
  assert.equal(textOrNull(runFile(state, 'parent.json')), refBefore)
  assert.equal(readFileSync(ledgerOf(state, 'design'), 'utf8'), designLedger)
})

test('U2C7: loom の H.init の after が Error を投げると、同じ message の cause init_failed の LedgerError に包んで投げ、run の行は accept と end（failed・refs に error:）で、台帳と self-loom.json を消し parent.json を呼ぶ前（無い）に戻す', (t) => {
  const { state, H, repo } = board(t)
  const boom = new Error('after が落ちた')
  assert.throws(() => H('loom').init(frame(), { repo, after: () => { throw boom } }), (e) => causeIs('init_failed')(e) && e.message.includes('after が落ちた'))
  const ids = runDirs(runsOf(repo))
  assert.equal(ids.length, 1)
  const rows = rowsOf(path.join(runsOf(repo), ids[0]))
  assert.deepEqual(rows.map((r) => r.kind), ['accept', 'end'])
  assert.equal(rows[1].state, 'failed')
  assert.ok(rows[1].refs.some((r) => r.startsWith('error:')), JSON.stringify(rows[1].refs))
  assert.equal(existsSync(ledgerOf(state, 'loom')), false)
  assert.equal(existsSync(runFile(state, 'self-loom.json')), false)
  assert.equal(existsSync(runFile(state, 'parent.json')), false)
})

test('U2A4: after が投げたとき parent.json は呼ぶ前の中身（別の run の参照）に戻る', (t) => {
  const { state, H, repo, loomId } = loomBoard(t)
  const before = readFileSync(runFile(state, 'parent.json'), 'utf8')
  assert.throws(() => H('retro').init(frame(), { repo, after: () => { throw new Error('x') } }))
  assert.equal(readFileSync(runFile(state, 'parent.json'), 'utf8'), before)
  assert.equal(parentRef(state).run_id, loomId)
  assert.equal(existsSync(runFile(state, 'self-retro.json')), false)
  assert.equal(existsSync(ledgerOf(state, 'retro')), false)
})

test('U2C8: loom の H.init を済ませた stateDir でもう 1 回 loom の H.init は台帳が既にある LedgerError で、台帳・self-loom.json・run の数が変わらない', (t) => {
  const { state, H, repo } = board(t)
  const loom = H('loom')
  loom.init(frame(), { repo })
  assert.equal(runDirs(runsOf(repo)).length, 1, '1 回目で run がちょうど 1 つ')
  const ledger = readFileSync(ledgerOf(state, 'loom'), 'utf8')
  const self = readFileSync(runFile(state, 'self-loom.json'), 'utf8')
  const rows = rowsText(selfOf(state, 'loom').run_dir)
  assert.throws(() => loom.init(frame({ cycle: 2 }), { repo }), (e) => e instanceof LedgerError)
  assert.equal(readFileSync(ledgerOf(state, 'loom'), 'utf8'), ledger)
  assert.equal(readFileSync(runFile(state, 'self-loom.json'), 'utf8'), self)
  assert.equal(runDirs(runsOf(repo)).length, 1)
  assert.equal(rowsText(selfOf(state, 'loom').run_dir), rows, '開いていない run に end を足さない')
})

// ---------------- 単体スキル: child ----------------

test('U2C9: 生きた loom の参照（attempt_id A1）の黒板で、design の H.bindRun は自分の run を開かず loom の rows.jsonl に子の受付の行を 1 行足して mode child を返し、H.init でも同じ行は増えない', (t) => {
  const { state, H, repo, loom, loomId, loomDir } = loomBoard(t)
  loom.setAttempt('A1')
  const n = rowsOf(loomDir).length
  const design = H('design')
  const b = design.bindRun({})
  assert.equal(b.mode, 'child')
  assert.equal(b.run_id, loomId)
  assert.equal(b.attempt_id, 'A1')
  const rows = rowsOf(loomDir)
  assert.equal(rows.length, n + 1)
  const c = rows.at(-1)
  assert.equal(c.kind, 'child')
  assert.equal(c.subject, 'design:accept')
  assert.equal(c.attempt, 'A1/design')
  assert.equal(c.state, 'accepted')
  assert.deepEqual(c.parent, { run: loomId, attempt: 'A1' })
  design.init(frame())
  assert.equal(rowsOf(loomDir).filter((r) => r.kind === 'child' && r.subject === 'design:accept').length, 1)
  assert.equal(runDirs(runsOf(repo)).length, 1)
  assert.equal(existsSync(runFile(state, 'self-design.json')), false)
  assert.equal(parentRef(state).run_id, loomId, '子は parent.json を変えない')
})

test('U2C10: 生きた親の rows.jsonl がディレクトリ（記録の障害）のとき、design の H.bindRun と H.init は run_record_failed で、design の台帳を作らない', (t) => {
  const { state, H, loom, loomDir } = loomBoard(t)
  loom.setAttempt('A1')
  breakRows(loomDir)
  const design = H('design')
  assert.throws(() => design.bindRun({}), causeIs('run_record_failed'))
  assert.throws(() => design.init(frame()), causeIs('run_record_failed'))
  assert.equal(existsSync(ledgerOf(state, 'design')), false)
  assert.equal(existsSync(runFile(state, 'self-design.json')), false)
})

// ---------------- 単体スキル: self ----------------

test('U2C11: 参照の無い黒板で probe の H.bindRun({ repo }) は置き場の根の直下の runsOf(repo) に run_kind probe の run を開き、self-probe.json と parent.json がそれを指し、mode self・opened true', (t) => {
  const { state, H, repo } = board(t)
  const b = H('probe').bindRun({ repo })
  assert.equal(b.mode, 'self')
  assert.equal(b.opened, true)
  const ids = runDirs(runsOf(repo))
  assert.equal(ids.length, 1)
  assert.equal(b.run_id, ids[0])
  assert.equal(rowsOf(path.join(runsOf(repo), ids[0]))[0].run_kind, 'probe')
  assert.equal(selfOf(state, 'probe').run_id, ids[0])
  const ref = parentRef(state)
  assert.equal(ref.run_id, ids[0])
  assert.equal(ref.owner, 'probe')
  assert.equal(ref.attempt_id, null)
})

test('U2C12: 終わった loom の run を指す parent.json の黒板で、repo 無しの audit の H.init は loom と同じ親の下に run_kind audit の run を開き、loom の rows.jsonl を変えない', (t) => {
  const { state, H, repo, loom, loomDir } = loomBoard(t)
  loom.finish({ stop: 'complete' })
  const loomRows = rowsText(loomDir)
  H('audit').init(frame())
  const self = selfOf(state, 'audit')
  assert.equal(path.dirname(self.run_dir), runsOf(repo))
  assert.equal(rowsOf(self.run_dir)[0].run_kind, 'audit')
  assert.equal(rowsText(loomDir), loomRows)
  assert.equal(parentRef(state).run_id, self.run_id)
})

test('U2C13: 単独の audit の run を指す parent.json の黒板で、audit の H.bindRun をもう 1 回呼んでも run は増えず opened false・mode self', (t) => {
  const { H, repo } = board(t)
  const audit = H('audit')
  const first = audit.bindRun({ repo })
  assert.equal(first.opened, true)
  const again = audit.bindRun({ repo })
  assert.equal(again.mode, 'self')
  assert.equal(again.opened, false)
  assert.equal(again.run_id, first.run_id)
  assert.equal(runDirs(runsOf(repo)).length, 1)
})

test('U2C14: 単独の probe の run を complete で終えた後の H.bindRun（前の台帳がある再初期化）は同じ親の下に新しい run を開いて self-probe.json と parent.json を移し、前の rows.jsonl を変えない', (t) => {
  const { state, H, repo } = board(t)
  const probe = H('probe')
  const first = probe.bindRun({ repo })
  probe.init(frame())
  probe.finish({ stop: 'complete' })
  const oldDir = selfOf(state, 'probe').run_dir
  const oldRows = rowsText(oldDir)
  const again = probe.bindRun({})
  assert.equal(again.mode, 'self')
  assert.equal(again.opened, true)
  assert.notEqual(again.run_id, first.run_id)
  assert.equal(runDirs(runsOf(repo)).length, 2)
  assert.equal(selfOf(state, 'probe').run_id, again.run_id)
  assert.equal(parentRef(state).run_id, again.run_id)
  assert.equal(rowsText(oldDir), oldRows)
})

test('U2C15: 参照も repo も無い design の H.init と、LOOM_RUNS_ROOT が通常のファイルの黒板の repo つきの goal の H.init は、投げずに台帳を作り S.init の返り値を返し、mode self・run_id null', (t) => {
  const { root, state, H } = board(t)
  const design = H('design')
  assert.equal(design.init(frame()), undefined)
  assert.ok(existsSync(ledgerOf(state, 'design')))
  const b1 = design.runBinding()
  assert.equal(b1.mode, 'self')
  assert.equal(b1.run_id, null)
  const repo2 = repoOf(root, 'repo2')
  const T = process.env.LOOM_RUNS_ROOT
  assert.equal(existsSync(T), false, 'design は記録を開いていない')
  writeFileSync(T, 'not a dir')
  const goal = H('goal')
  assert.equal(goal.init(frame(), { repo: repo2 }), undefined)
  assert.ok(existsSync(ledgerOf(state, 'goal')))
  const b2 = goal.runBinding()
  assert.equal(b2.mode, 'self')
  assert.equal(b2.run_id, null)
  assert.equal(readFileSync(T, 'utf8'), 'not a dir')
})

test('U2A10: 単独の束縛の H.bindRun で親を導けないとき、投げずに mode self・run_id null を返す', (t) => {
  const { H } = board(t)
  const b = H('probe').bindRun({})
  assert.equal(b.mode, 'self')
  assert.equal(b.run_id, null)
})

test('H.bindRun の repo が実在するディレクトリでなければ、何も書かずに LedgerError', (t) => {
  const { root, state, H } = board(t)
  assert.throws(() => H('probe').bindRun({ repo: path.join(root, 'nope') }), (e) => e instanceof LedgerError)
  assert.throws(() => H('loom').init(frame(), { repo: 42 }), (e) => e instanceof LedgerError)
  assert.equal(existsSync(path.join(state, 'out', 'run')), false)
  assert.equal(existsSync(ledgerOf(state, 'loom')), false)
})

// ---------------- H.setAttempt（loom 側）・H.continueRun・H.runBinding・H.runOf ----------------

test('U2C29: loom の H.setAttempt(A2) の後に retro の H.init が parent.json を書き換えても、loom の H.setAttempt(A3) で loom の run・attempt_id A3 に戻る', (t) => {
  const { state, H, loom, loomId, loomDir } = loomBoard(t)
  loom.setAttempt('A2')
  assert.deepEqual(parentRef(state), { schema: 1, owner: 'loom', run_id: loomId, attempt_id: 'A2', run_dir: loomDir })
  H('retro').init(frame())
  assert.notEqual(parentRef(state).run_id, loomId)
  loom.setAttempt('A3')
  assert.deepEqual(parentRef(state), { schema: 1, owner: 'loom', run_id: loomId, attempt_id: 'A3', run_dir: loomDir })
})

test('U2C40: 終わった loom の run の黒板の H.continueRun は同じ親の下に新しい run を開いて self-loom.json と parent.json を移し、前の rows.jsonl を変えない。終わっていない run では opened false', (t) => {
  const { state, repo, loom, loomId, loomDir } = loomBoard(t)
  assert.deepEqual(loom.continueRun(), { opened: false })
  assert.equal(runDirs(runsOf(repo)).length, 1)
  loom.finish({ stop: 'complete' })
  const oldRows = rowsText(loomDir)
  const r = loom.continueRun()
  assert.equal(r.opened, true)
  assert.notEqual(r.run_id, loomId)
  assert.equal(runDirs(runsOf(repo)).length, 2)
  const self = selfOf(state, 'loom')
  assert.equal(self.run_id, r.run_id)
  assert.equal(path.dirname(self.run_dir), runsOf(repo))
  assert.equal(parentRef(state).run_id, r.run_id)
  assert.equal(rowsText(loomDir), oldRows)
})

test('U2A9・X1-17: 終わった loom の run の黒板で loom の H.bindRun（accept）は新しい run を開かず ended: true を返す', (t) => {
  const { repo, loom } = loomBoard(t)
  loom.finish({ stop: 'complete' })
  const b = loom.bindRun({ repo })
  assert.equal(b.ended, true)
  assert.equal(b.opened, false)
  assert.equal(runDirs(runsOf(repo)).length, 1)
})

test('U2C41: H.runBinding は参照の無い design で self、生きた loom の参照の design で child（参照の run_id・attempt_id）、loom で own を返し、ended と stopped を持つ', (t) => {
  const alone = board(t)
  const b1 = alone.H('design').runBinding()
  assert.equal(b1.mode, 'self')
  const { H, loom, loomId } = loomBoard(t)
  loom.setAttempt('A1')
  const b2 = H('design').runBinding()
  assert.equal(b2.mode, 'child')
  assert.equal(b2.run_id, loomId)
  assert.equal(b2.attempt_id, 'A1')
  assert.equal(b2.ended, false)
  assert.equal(b2.stopped, false)
  const b3 = loom.runBinding()
  assert.equal(b3.mode, 'own')
  assert.equal(b3.run_id, loomId)
  assert.equal(b3.ended, false)
  assert.equal(b3.stopped, false)
  loom.finish({ stop: 'blocked' })
  assert.equal(loom.runBinding().stopped, true)
})

test('U2C41（runOf）: loom の黒板で retro の run を開いた後、H.runOf(retro) は retro の run を返し、H.runOf(probe) は null', (t) => {
  const { state, H, loom } = loomBoard(t)
  H('retro').init(frame())
  const retroId = selfOf(state, 'retro').run_id
  const r = loom.runOf('retro')
  assert.equal(r.run_id, retroId)
  assert.equal(r.run_kind, 'retro')
  assert.equal(loom.runOf('probe'), null)
})

test('U2C48・U2A35: loom の H.init と、子の design の H.init・claim・submit・ingest・complete の H.finish を流しても、repo の下のファイルの一覧と中身が変わらず、.git/loom-runs も .loom-runs も無い', (t) => {
  const { state, H, repo } = board(t)
  writeFileSync(path.join(repo, 'README.md'), 'x')
  writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const before = bytesOf(repo)
  const loom = H('loom')
  loom.init(frame(), { repo })
  const design = H('design')
  design.init(frame({ pending: pendingOf() }), { repo })
  design.claim(ARGV, { validate: noIssues, take: (D) => ({ tasks: [{ id: 't1', result_path: design.resultPath('c1', 'w1', 't1') }] }) })
  writeFileSync(design.resultPath('c1', 'w1', 't1'), JSON.stringify({ ok: 1 }))
  design.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  design.ingest({ call: 'c1', resultFile: resultFile(state) }, INGEST_HOOKS)
  design.finish({ stop: 'complete' })
  assert.ok(runDirs(runsOf(repo)).length >= 1, '記録は根の下にある')
  assert.deepEqual(bytesOf(repo), before)
  assert.equal(existsSync(path.join(repo, '.git', 'loom-runs')), false)
  assert.equal(existsSync(path.join(repo, '.loom-runs')), false)
})

// ---------------- 自分の run を持つ持ち主の口（H.ownRun・H.guard・H.settleOwn・runRepoOf・own の失敗の形） ----------------

const loomStatus = (extra = {}) => validStatus({ stopped: null, questions: [], playbook: 'create', cycle_limit: 2, skills: [], unverified: [], notes: [], ...extra })
const retroStatus = () => validStatus({ stopped: null, questions: [] })
const outOf = (state, owner, f) => path.join(state, 'out', owner, f)
// 根の下の全ての run の記録の場所（<根>/<親>/<run_id>）。
const allRuns = (T) => runDirs(T).flatMap((p) => runDirs(path.join(T, p)).map((id) => path.join(T, p, id)))
// 同じ ms の at を避ける（受付の at と手の at の前後をはっきりさせる）。
const pause = (ms = 5) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

test('U2C49・U2A36: own の run の rows.jsonl がディレクトリなら、loom の H.record・H.finish(needs_input)・claim はどれも run_record_failed を投げ、ok: false を返さない', (t) => {
  const b = board(t)
  const loom = b.H('loom')
  loom.init(frame({ pending: pendingOf() }), { repo: b.repo })
  breakRows(selfOf(b.state, 'loom').run_dir)
  assert.throws(() => loom.record({ kind: 'start', stage: 'goal', round: 1, subject: 's', state: 'started' }), causeIs('run_record_failed'))
  assert.throws(() => loom.finish({ stop: 'needs_input' }), causeIs('run_record_failed'))
  assert.throws(() => loom.claim(ARGV, { validate: noIssues, take: () => ({ tasks: [{ id: 't1', result_path: loom.resultPath('c1', 'w1', 't1') }] }) }), causeIs('run_record_failed'))
})

test('U2C50・U2A36: own の黒板で parent.json の位置がディレクトリなら、loom の H.setAttempt は run_record_failed', (t) => {
  const { state, loom } = loomBoard(t)
  rmSync(runFile(state, 'parent.json'))
  mkdirSync(runFile(state, 'parent.json'))
  assert.throws(() => loom.setAttempt('A1'), causeIs('run_record_failed'))
})

test('U2C51・U2A37: loom の H.ownRun は束縛の run を返し、self-loom.json が無ければ run_ref_missing、run_dir が無ければ run_ref_broken。単体スキルの H.ownRun・H.guard・H.settleOwn は LedgerError', (t) => {
  const { state, loom, H } = loomBoard(t)
  const self = selfOf(state, 'loom')
  assert.deepEqual(loom.ownRun(), { run_id: self.run_id, run_dir: self.run_dir, ended: false, stopped: false, end_state: null })
  const design = H('design')
  assert.throws(() => design.ownRun(), (e) => e instanceof LedgerError)
  assert.throws(() => design.guard(() => 1), (e) => e instanceof LedgerError)
  assert.throws(() => design.settleOwn({ peerOf: () => null, childOf: allRows }), (e) => e instanceof LedgerError)
  rmSync(runFile(state, 'self-loom.json'))
  assert.throws(() => loom.ownRun(), causeIs('run_ref_missing'))
  const other = loomBoard(t)
  rmSync(other.loomDir, { recursive: true, force: true })
  assert.throws(() => other.loom.ownRun(), causeIs('run_ref_broken'))
})

test('U2C52・U2A38: loom の H.guard は記録の 4 つの cause の LedgerError を { ok: true, stop: blocked, cause, reasons } にし、他の LedgerError と Error は同じものを投げ直し、投げなければ fn の返り値を返す', (t) => {
  const { loom } = loomBoard(t)
  for (const cause of ['run_record_failed', 'run_ref_broken', 'run_ref_missing', 'ledger_load']) {
    const m = `落ちた: ${cause}`
    assert.deepEqual(loom.guard(() => { throw new LedgerError(m, { cause }) }), { ok: true, stop: 'blocked', cause, reasons: [m] })
  }
  for (const err of [new LedgerError('cause の無い失敗'), new Error('ふつうの失敗')]) {
    assert.throws(() => loom.guard(() => { throw err }), (e) => e === err)
  }
  assert.deepEqual(loom.guard(() => ({ x: 1 })), { x: 1 })
})

test('U2C53・U2A39: 台帳が JSON でないとき、loom の H.load は extra.cause ledger_load、単独の design の H.load は extra.cause の無い LedgerError で、message の形が同じ', (t) => {
  const { state, loom, H } = loomBoard(t)
  const design = H('design')
  design.init(frame())
  const msg = {}
  for (const [owner, L] of [['loom', loom], ['design', design]]) {
    writeFileSync(ledgerOf(state, owner), 'not json')
    try { L.load(noIssues); assert.fail(`${owner} の load が投げない`) } catch (e) {
      assert.ok(e instanceof LedgerError, `${owner}: ${e && e.stack}`)
      msg[owner] = e
    }
  }
  assert.equal(msg.loom.extra && msg.loom.extra.cause, 'ledger_load')
  assert.equal(msg.design.extra && msg.design.extra.cause, undefined)
  const shape = (e, owner) => e.message.split(path.join(state, owner)).join('<D>')
  assert.equal(shape(msg.loom, 'loom'), shape(msg.design, 'design'))
})

test('U2C54・U2A40: retro の H.init(L, { repo, status }) は out/retro/status.json を data(L) で書き、rows.jsonl の 2・3 行目が stage retro・subject init の start（started）と settle（initialized）', (t) => {
  const { state, H, repo } = board(t)
  const want = retroStatus()
  let seen = null
  H('retro').init(frame(), { repo, status: { file: 'status.json', data: (L) => { seen = L; return want } } })
  assert.ok(seen && seen.version === 1, 'data は L を受ける')
  assert.deepEqual(readJson(outOf(state, 'retro', 'status.json')), want)
  const rows = rowsOf(selfOf(state, 'retro').run_dir)
  assert.equal(rows[0].kind, 'accept')
  assert.deepEqual([rows[1].kind, rows[1].stage, rows[1].subject, rows[1].state], ['start', 'retro', 'init', 'started'])
  assert.deepEqual([rows[2].kind, rows[2].stage, rows[2].subject, rows[2].state], ['settle', 'retro', 'init', 'initialized'])
  assert.equal(rows[2].attempt, rows[1].attempt)
})

test('U2C55・U2A40: out/retro/status.json の位置がディレクトリなら、status つきの retro の H.init は LedgerError で、台帳と self-retro.json が無く、run の行が accept と end（failed）', (t) => {
  const { state, H, T, repo } = board(t)
  mkdirSync(outOf(state, 'retro', 'status.json'), { recursive: true })
  assert.throws(() => H('retro').init(frame(), { repo, status: { file: 'status.json', data: () => retroStatus() } }), (e) => e instanceof LedgerError)
  assert.equal(existsSync(ledgerOf(state, 'retro')), false)
  assert.equal(existsSync(runFile(state, 'self-retro.json')), false)
  const runs = allRuns(T)
  assert.equal(runs.length, 1)
  const rows = rowsOf(runs[0])
  assert.deepEqual(rows.map((r) => r.kind), ['accept', 'end'])
  assert.equal(rows[1].state, 'failed')
})

test('U2C56・U2A40: status の data の中で run の rows.jsonl を壊すと、loom の H.init は LedgerError で、out/loom/status.json・台帳・self-loom.json が残らない', (t) => {
  const { state, H, T, repo } = board(t)
  const data = () => {
    const runs = allRuns(T)
    assert.equal(runs.length, 1)
    breakRows(runs[0])
    return loomStatus()
  }
  assert.throws(() => H('loom').init(frame(), { repo, status: { file: 'status.json', data } }), (e) => e instanceof LedgerError)
  assert.equal(existsSync(outOf(state, 'loom', 'status.json')), false)
  assert.equal(existsSync(ledgerOf(state, 'loom')), false)
  assert.equal(existsSync(runFile(state, 'self-loom.json')), false)
})

test('U2C57・U2A40: status の data が Error(x) を投げると、loom の H.init は message に x を含む cause init_failed の LedgerError で、台帳と self-loom.json が無く rows.jsonl に end（failed）がある', (t) => {
  const { state, H, T, repo } = board(t)
  assert.throws(() => H('loom').init(frame(), { repo, status: { file: 'status.json', data: () => { throw new Error('x') } } }), (e) => causeIs('init_failed')(e) && e.message.includes('x'))
  assert.equal(existsSync(ledgerOf(state, 'loom')), false)
  assert.equal(existsSync(runFile(state, 'self-loom.json')), false)
  const runs = allRuns(T)
  assert.equal(runs.length, 1)
  assert.ok(rowsOf(runs[0]).some((r) => r.kind === 'end' && r.state === 'failed'))
})

// settleOwn の見本: loom の手 call:goal:-:-#1（stage goal・round 1）。
const HAND = { kind: 'start', stage: 'goal', round: 1, subject: 'call:goal:-:-#1', state: 'started' }
const HAND_ATTEMPT = 'goal:1:call:goal:-:-#1'
const childStops = (b, attempt) => {
  b.loom.setAttempt(attempt)
  const goal = b.H('goal')
  goal.bindRun({})
  goal.finish({ stop: 'complete' })
}
// 確定に使う行を選ばず、ledger が絞った子の行を全て返す childOf。
const allRows = ({ rows }) => rows
const settlesOf = (dir) => rowsOf(dir).filter((r) => r.kind === 'settle' && r.subject === HAND.subject)

test('U2C58・U2A41: 手の start の後の子の終わりの行を childOf が返せば、loom の H.settleOwn はその state・refs [child:<seq>]・start と同じ versions の settle を 1 行足し、unsettled から消す', (t) => {
  const b = loomBoard(t)
  const r = b.loom.record(HAND)
  assert.equal(r.attempt, HAND_ATTEMPT)
  childStops(b, r.attempt)
  const stop = rowsOf(b.loomDir).filter((x) => x.kind === 'child' && x.attempt === `${r.attempt}/goal` && !x.subject.endsWith(':accept')).at(-1)
  assert.ok(stop, '子の終わりの行がある')
  b.loom.settleOwn({ peerOf: () => null, childOf: allRows })
  const start = rowsOf(b.loomDir).find((x) => x.kind === 'start' && x.subject === HAND.subject)
  const got = settlesOf(b.loomDir)
  assert.equal(got.length, 1)
  assert.equal(got[0].attempt, r.attempt)
  assert.equal(got[0].state, 'complete')
  assert.deepEqual(got[0].refs, [`child:${stop.seq}`])
  assert.deepEqual(got[0].versions, start.versions)
  assert.deepEqual([got[0].stage, got[0].round], [start.stage, start.round])
  assert.ok(!b.loom.unsettled().some((u) => u.subject === HAND.subject))
})

for (const [what, arrange] of [
  ['子が受付（:accept）だけ', (b) => { const r = b.loom.record(HAND); b.loom.setAttempt(r.attempt); b.H('goal').bindRun({}) }],
  ['子の終わりの行が start より前', (b) => { childStops(b, HAND_ATTEMPT); assert.equal(b.loom.record(HAND).attempt, HAND_ATTEMPT) }],
  ['別の試行の子の終わりの行だけ', (b) => { b.loom.record(HAND); childStops(b, 'other') }],
]) {
  test(`U2C59・U2A41（${what}）: loom の H.settleOwn は settle を足さず、その手が unsettled に残る`, (t) => {
    const b = loomBoard(t)
    arrange(b)
    b.loom.settleOwn({ peerOf: () => null, childOf: allRows })
    assert.deepEqual(settlesOf(b.loomDir), [])
    assert.ok(b.loom.unsettled().some((u) => u.subject === HAND.subject))
  })
}

// 今の試行の下に、owner の終わりか停止の行を足す。
const childEnds = (b, owner, stop) => { const H = b.H(owner); H.bindRun({}); H.finish({ stop }) }

test('H.settleOwn の childOf が空の配列を返せば、子の complete の行があっても settle を足さず、その手が unsettled に残る', (t) => {
  const b = loomBoard(t)
  childStops(b, b.loom.record(HAND).attempt)
  b.loom.settleOwn({ peerOf: () => null, childOf: () => [] })
  assert.deepEqual(settlesOf(b.loomDir), [])
  assert.ok(b.loom.unsettled().some((u) => u.subject === HAND.subject))
})

test('H.settleOwn の childOf は、開いている手ごとに hand・最後の start の行・手の最初の start より後のその試行の子の行（accept を除く）を受け、返した行の全てを refs に、最後の start の versions を settle に持つ', (t) => {
  const b = loomBoard(t)
  childStops(b, HAND_ATTEMPT)
  const V = (goal) => ({ goal, basis: null, target: null, check: null })
  const { attempt } = b.loom.record({ ...HAND, versions: V('v1') })
  b.loom.setAttempt(attempt)
  childEnds(b, 'goal', 'needs_input')
  b.loom.finish({ stop: 'needs_input' })
  b.loom.record({ ...HAND, versions: V('v2') })
  childEnds(b, 'goal', 'complete')
  childEnds(b, 'design', 'complete')
  b.loom.setAttempt('other')
  childEnds(b, 'goal', 'complete')
  const starts = rowsOf(b.loomDir).filter((r) => r.kind === 'start' && r.subject === HAND.subject)
  assert.equal(starts.length, 2, '前提: 再開の前後の start の行')
  const got = []
  b.loom.settleOwn({ peerOf: () => null, childOf: (x) => { got.push(x); return x.rows.filter((r) => r.state === 'complete') } })
  assert.equal(got.length, 1, '開いている手は 1 つ')
  const [{ hand, start, rows }] = got
  assert.deepEqual(hand, { attempt, subject: HAND.subject, stage: 'goal', round: 1, at: starts[1].at, seq: starts[1].seq, from: starts[0].seq })
  assert.deepEqual(start, starts[1])
  assert.deepEqual(rows.map((r) => [r.attempt, r.state]), [[`${attempt}/goal`, 'needs_input'], [`${attempt}/goal`, 'complete'], [`${attempt}/design`, 'complete']])
  const settles = settlesOf(b.loomDir)
  assert.equal(settles.length, 1)
  assert.deepEqual([settles[0].state, settles[0].refs, settles[0].versions], ['complete', rows.slice(1).map((r) => `child:${r.seq}`), V('v2')])
  b.loom.settleOwn({ peerOf: () => null, childOf: () => assert.fail('前の start だけが未確定の手は閉じているので childOf を呼ばない') })
  assert.equal(settlesOf(b.loomDir).length, 1)
})

const PEER_HAND = { kind: 'start', stage: 'retro', round: 1, subject: 'call:retro:-:-#1', state: 'started' }
for (const [what, order, settles] of [
  ['start の後に開いて終えた retro', ['start', 'retro', 'end'], true],
  ['start の前に開いて終えた retro', ['retro', 'end', 'start'], false],
  ['start の後に開いて終えていない retro', ['start', 'retro'], false],
  ['start の後に開いて needs_input で止まった retro', ['start', 'retro', 'ask'], false],
  ['start の後に開いて needs_input で止まった後に終えた retro', ['start', 'retro', 'ask', 'end'], true],
]) {
  test(`U2C60・U2A41（${what}）: peerOf が retro を返す手の H.settleOwn は${settles ? ' state complete・refs [run:<retro の run_id>] の settle を足す' : ' settle を足さない'}`, (t) => {
    const b = loomBoard(t)
    const retro = b.H('retro')
    for (const step of order) {
      pause()
      if (step === 'start') b.loom.record(PEER_HAND)
      if (step === 'retro') retro.init(frame())
      if (step === 'ask') retro.finish({ stop: 'needs_input' })
      if (step === 'end') retro.finish({ stop: 'complete' })
    }
    b.loom.settleOwn({ peerOf: (u) => (u.subject === PEER_HAND.subject ? 'retro' : null), childOf: () => [] })
    const got = rowsOf(b.loomDir).filter((r) => r.kind === 'settle' && r.subject === PEER_HAND.subject)
    if (!settles) return assert.deepEqual(got, [])
    assert.equal(got.length, 1)
    assert.equal(got[0].state, 'complete')
    assert.deepEqual(got[0].refs, [`run:${selfOf(b.state, 'retro').run_id}`])
  })
}

test('U2C61・U2A42: runRepoOf は undefined と null で null、ディレクトリとそれを指す symlink で realpath、無い path と通常のファイルで flag を message に持つ LedgerError', (t) => {
  const root = tmpRoot(t)
  const D = path.join(root, 'D')
  mkdirSync(D)
  const S = path.join(root, 'S')
  symlinkSync(D, S)
  const F = path.join(root, 'f.txt')
  writeFileSync(F, 'x')
  assert.equal(runRepoOf(undefined, { flag: '--run-repo' }), null)
  assert.equal(runRepoOf(null, { flag: '--run-repo' }), null)
  assert.equal(runRepoOf(D, { flag: '--run-repo' }), realpathSync(D))
  assert.equal(runRepoOf(S, { flag: '--run-repo' }), realpathSync(D))
  for (const bad of [path.join(root, 'nope'), F]) {
    assert.throws(() => runRepoOf(bad, { flag: '--run-repo' }), (e) => e instanceof LedgerError && e.message.includes('--run-repo'))
  }
})

for (const [what, rootOf] of [['相対の rel/runs', () => 'rel/runs'], ['repo の中の <R>/runs', (repo) => path.join(repo, 'runs')]]) {
  test(`U2C63・U2A44（${what}）: 置き場の根を拒まれると、loom の H.init は LedgerError で台帳と self-loom.json を残さず、design の H.init は投げずに記録無しで台帳を作る。R の下に runs も rel も無い`, (t) => {
    const lb = board(t)
    const db = board(t)
    const W = path.join(lb.root, 'cwd')
    mkdirSync(W)
    const back = process.cwd()
    process.chdir(W)
    t.after(() => process.chdir(back))
    for (const b of [lb, db]) {
      process.env.LOOM_RUNS_ROOT = rootOf(b.repo)
      if (b === lb) {
        assert.throws(() => b.H('loom').init(frame(), { repo: b.repo }), (e) => e instanceof LedgerError)
        assert.equal(existsSync(ledgerOf(b.state, 'loom')), false)
        assert.equal(existsSync(runFile(b.state, 'self-loom.json')), false)
      } else {
        const design = b.H('design')
        design.init(frame(), { repo: b.repo })
        assert.equal(existsSync(ledgerOf(b.state, 'design')), true)
        assert.equal(design.runBinding().run_id, null)
      }
      assert.equal(existsSync(path.join(b.repo, 'runs')), false)
      assert.equal(existsSync(path.join(b.repo, 'rel')), false)
    }
    assert.equal(existsSync(path.join(W, 'rel')), false)
  })
}

// ---------------- 公開の面（SURFACE） ----------------

const NEW_READ = ['readRun', 'listRuns', 'scanRuns', 'readParentRef', 'readSelfRun', 'runsParent', 'runRepoOf']
const NEW_PURE = ['unsettledOf', 'runTransition', 'failureClass', 'RUN_ROW_KINDS', 'RUN_ROW_CLASSES', 'RUN_END_STATES', 'RUN_POLICIES', 'RUN_REQUESTS', 'RECORD_RULES']
const WRITE_PORTS = ['openRun', 'appendRun', 'writeRunContract', 'removeRunContract']
// 新しい名前は先頭で名前つきで静的に import する（無ければこのファイルの読み込みが落ちる）。ここでは import した値と SURFACE の類を照らす。
// 書く口は import できないので、export の集合と一致する SURFACE（surface.test.mjs が照らす）のどの類にも無いことで照らす。
const IMPORTED = { readRun, listRuns, scanRuns, readParentRef, readSelfRun, runsParent, runRepoOf, unsettledOf, runTransition, failureClass, RUN_ROW_KINDS, RUN_ROW_CLASSES, RUN_END_STATES, RUN_POLICIES, RUN_REQUESTS, RECORD_RULES }

test('U2C43: api.mjs は新しい read と pure の名前を export して SURFACE のちょうど 1 つの類に入れ、書く口（openRun・appendRun・writeRunContract・removeRunContract）を SURFACE のどの類にも入れない', () => {
  const classesOf = (n) => Object.keys(SURFACE).filter((k) => SURFACE[k].includes(n))
  for (const n of NEW_READ) {
    assert.equal(typeof IMPORTED[n], 'function', `export に ${n}`)
    assert.deepEqual(classesOf(n), ['read'], n)
  }
  for (const n of NEW_PURE) {
    assert.notEqual(IMPORTED[n], undefined, `export に ${n}`)
    assert.deepEqual(classesOf(n), ['pure'], n)
  }
  for (const n of WRITE_PORTS) assert.deepEqual(classesOf(n), [], n)
})

test('U2A33: 新しい手がかりの口（bindRun・record・finish・runBinding・setAttempt・unsettled・runOf・continueRun・writeRunFile）は関数で、引数の名前に skill・by・caller を使わない', (t) => {
  const { H } = board(t)
  const L = H('goal')
  const WHO = /(^|_)(by|caller)(_|$)/
  for (const op of ['bindRun', 'record', 'finish', 'runBinding', 'setAttempt', 'unsettled', 'runOf', 'continueRun', 'writeRunFile']) {
    assert.equal(typeof L[op], 'function', `Ledger.${op}`)
    const params = String(L[op]).slice(0, String(L[op]).indexOf(')') + 1)
    assert.ok(!/skill/i.test(params), `${op}: ${params}`)
    for (const p of params.replace(/[(){}=\s]/g, ' ').split(/[ ,]+/).filter(Boolean)) assert.ok(!WHO.test(p), `${op} の引数 ${p}`)
  }
})

test('RECORD_RULES を api.mjs が export し、凍っている（表の形は仕様が決めていないので、規則そのものは束縛の口のテストで照らす）', () => {
  assert.ok(RECORD_RULES, 'RECORD_RULES を export する')
  assert.equal(Object.isFrozen(RECORD_RULES), true)
})

test('U2C64・U2A45: api.mjs の本文で RECORD_RULES の定義の外に loom・retro の文字列の値が無い（own の持ち主の集合は表から導く）', () => {
  const lines = readFileSync(path.join(import.meta.dirname, 'api.mjs'), 'utf8').split('\n')
  const start = lines.findIndex((l) => /^export const RECORD_RULES\b/.test(l))
  assert.ok(start >= 0, 'RECORD_RULES の定義がある')
  // 定義は宣言の行から、字下げの行と閉じ括弧だけの行が続く所まで（次の最上位の文の前まで）。
  const next = lines.findIndex((l, i) => i > start && /^[^\s\])}]/.test(l))
  const end = next < 0 ? lines.length : next
  const rest = [...lines.slice(0, start), ...lines.slice(end)]
  const hits = rest.map((l, i) => [i, l]).filter(([, l]) => /(['"`])(loom|retro)\1/.test(l))
  assert.deepEqual(hits, [])
})

// ---------------- 呼び出しの枠の見本（U2C6 で使う） ----------------

const ROW = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
function pendingOf(extra = {}) {
  return { call_id: 'c1', step: 'read', wave_id: 1, workers: [{ ...ROW }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }] }], next: null, claims: 0, submits: 1, accepted: 0, prev_submits: 0, hints: [], reported: [], ...extra }
}
const ARGV = { call: 'c1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }
const noIssues = () => []
const INGEST_HOOKS = { validate: noIssues, progressOf: () => 'always', promote: () => {}, closeWave: () => {}, derive: () => {} }
function resultFile(state) {
  const f = path.join(path.dirname(state), 'call-result.json')
  writeFileSync(f, JSON.stringify({ agents: [], tokens: 1 }))
  return f
}
