// Issue #442（loom C15）: router の最終確認。全ての段が合格か外した後、要求から届く事項・依る前提・証拠の版を照らし直し、
// 正常なものだけを complete にする。docs/design/loom-playbook.md「未解決事項と完了」の R2・R5 と run の判定を、loom-cli の main を通して確かめる。
// 証明済みのモデル（plugins/loom/crates/formal-method-core/tests/fixtures/isabelle-convergence/Loom_Convergence.thy）との対応:
// - Done ⇒ u = 0 ∧ d = n: 正常（C1）だけが complete、未解決（M-unresolved）は complete にならない。
// - evsafe（Done ⇒ 解決の証拠の版が今の版）のうち goal の版: 古い goal の版の証拠（M-stale）・未確認の前提（M-unverified）は complete にならない。
//   照らす先・対象・検査条件（basis・target・check）の版は事項に今の版の正本が無いので比べない（呼び手の版の文字列のまま）。
// - 予算切れは成功でない: 予算を使い切れば limit（M-budget。今の driver が上限を完了より先に見る挙動で、最終確認の前に止まる）。
// - R2（証拠の無い解決）: 自律判断か未確認の前提だけを照らした解決（M-assumption）、流れていない・判定できなかった検査（M-notrun）を拒む。
// - R5: 子が残る親の解決（M-r5）と、子より前の親の解決（M-r5b）を拒む。
// - 条件付きの完了: 自律判断に依る事項は complete だが、見出しと開示の先頭で条件付きと言う（C2）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { RUN_ROW_CLASSES, followupsFile, openLedger, readFindings, readSelfRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { REPORT_SCHEMA, check } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { staleAuditFor } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { LOOM_CLI_URL, OBS, V, driveToStop, expandTodo, run, setup as setupRun } from './helpers/loom-run.mjs'

function setup(t) {
  const s = setupRun(t)
  assert.equal(run(['next', '--state', s.state]).output.action, 'hand')
  const H = openLedger(LOOM_CLI_URL, s.state)
  s.rec = (row) => { const r = H.record({ stage: 'loom', round: null, ...row }); assert.equal(r.ok, true, JSON.stringify(r)); return r }
  s.item = (id, extra = {}) => s.rec({ kind: 'item', subject: id, item: { requirement: 'G1', quote: '機能 A が動く', case: id, ...extra } })
  s.resolve = (id, r = {}) => s.rec({ kind: 'resolve', subject: id, versions: V, refs: [`test:${id}`], item: { evidence: OBS(id) }, ...r })
  return s
}

// 全ての段を終えて、最終確認の結果を返す。before は driveToStop と同じ。
function finish(s, before) {
  const end = driveToStop(s, before)
  assert.deepEqual(check(REPORT_SCHEMA, end.report), [])
  return end
}

const policy = (s, id, affects) => {
  const r = run(['record-hand', '--state', s.state, '--judgment', JSON.stringify({
    id, question: `${affects} の方針`, step: 'judgment', chosen: '例外を投げる', rejected: ['null を返す'], grounds: ['指定が無い'],
    assumptions: ['呼び手が try で受ける'], impact: `${affects} をやり直す`, affects: [affects],
  })])
  assert.equal(r.code, 0, JSON.stringify(r))
}
const blockedBy = (end, re) => {
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.equal(end.cause, 'insufficient_evidence')
  assert.ok(end.reasons.some((r) => re.test(r)), JSON.stringify(end.reasons))
}

test('#442-C1: 必須の事項が全て今の版を直に確かめた証拠で解決し、前提が全て確かめた事実なら、無条件の complete', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  const end = finish(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.headline, '完了した。利用者の判断が要る項目は無い')
  assert.ok(!end.report.disclosures.some((l) => /条件付き/.test(l)))
})

test('#442-C2: 自律判断に依る事項は complete だが、見出しで条件付きと言い、判断と依る事項を開示の先頭に出す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.item('I:b')
  policy(s, 'J:err', 'I:a')
  s.resolve('I:a')
  s.resolve('I:b')
  const end = finish(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.match(end.report.headline, /^条件付きで完了した。事項 I:a は自律判断に依り/)
  assert.doesNotMatch(end.report.headline, /I:b/)
  assert.equal(end.report.disclosures[0], '条件付きで完了した事項 I:a: 自律判断 J:err が外れれば満たさない')
  assert.match(end.report.disclosures[1], /^自律判断（条件付き） J:err: .*仮定: 呼び手が try で受ける/)
})

test('#442-M-unresolved: 未解決の事項が残れば complete にしない', (t) => {
  const s = setup(t)
  s.item('I:a')
  blockedBy(finish(s), /^I:a が未解決/)
})

test('#442-M-assumption: 照らした記録が自律判断か未確認の前提の id だけの解決は R2 で拒み、complete にしない', (t) => {
  const s = setup(t)
  s.item('I:a')
  policy(s, 'J:err', 'I:a')
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '呼び手が try で受ける' } })
  s.resolve('I:a', { refs: ['J:err', 'P:u'] })
  blockedBy(finish(s), /^I:a の解決は自律判断か未確認の前提（J:err, P:u）だけを照らし、直に確かめた証拠が無い（R2）$/)
})

test('#442-M-notrun: 解決が照らした検査が流れていないか判定できなかった（follow-up の undetermined）なら R2 で拒む', (t) => {
  const s = setup(t)
  s.item('I:a')
  const dir = path.join(s.state, 'out', 'audit', 'stages', 'impl')
  mkdirSync(dir, { recursive: true })
  const item = { key: 'impl/fu#1', class: 'undetermined', claim: '再現の手が流れていない', layer: 'impl', severity: null, path: null, quote: '', basis: null, cause: 'not_run', command: null }
  writeFileSync(path.join(dir, 'followups-1-1-1-4-llm.json'), JSON.stringify({ schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', items: [item], reproduced: [] }))
  s.resolve('I:a', { refs: ['impl/fu#1'] })
  blockedBy(finish(s), /^I:a の解決が照らした検査 impl\/fu#1 は流れていないか判定できなかった（R2）$/)
})

test('#442-M-stale: 証拠を確かめた goal の版が今の版と違えば、古い版の証拠として R2 で拒む', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a', { versions: { ...V, goal: 'gv0' } })
  blockedBy(finish(s), /^I:a の証拠は goal の版 gv0 で確かめ、今の版 gv1 と違う（R2/)
})

test('#442-M-unverified: 未確認の前提に依る解決は R2 で拒む', (t) => {
  const s = setup(t)
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '本番の DB は 1 台' } })
  s.item('I:a', { needs: ['P:u'] })
  s.resolve('I:a')
  blockedBy(finish(s), /^I:a が未確認の前提 P:u（本番の DB は 1 台）に依る（R2）$/)
})

test('#442-M-r5: 子が解決する前に親を解決にしても、子が残る間は complete にせず R5 で拒む', (t) => {
  const s = setup(t)
  s.item('I:ship')
  s.rec({ kind: 'split', subject: 'I:ship', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }, { id: 'C:b', quote: '機能 A が動く', case: 'b' }] } })
  s.resolve('C:a')
  s.resolve('I:ship')
  const end = finish(s)
  blockedBy(end, /^I:ship は子 C:b が解決する前に解決した（R5）$/)
  assert.ok(end.reasons.some((r) => /^C:b が未解決/.test(r)), JSON.stringify(end.reasons))
})

test('#442-M-r5b: 子が全て解決した後でも、親の解決が子の解決より前なら R5 で拒む', (t) => {
  const s = setup(t)
  s.item('I:ship')
  s.rec({ kind: 'split', subject: 'I:ship', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }, { id: 'C:b', quote: '機能 A が動く', case: 'b' }] } })
  s.resolve('C:a')
  s.resolve('I:ship')
  s.resolve('C:b')
  blockedBy(finish(s), /^I:ship は子 C:b が解決する前に解決した（R5）$/)
})

test('#442-M-budget: 予算を使い切れば、未解決が残っても完了と言わずに limit で止まる', (t) => {
  const s = setup(t)
  s.item('I:a')
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '1']).code, 0)
  const n = run(['next', '--state', s.state]).output
  assert.equal(n.stop, 'limit', JSON.stringify(n))
  assert.notEqual(n.report.stop, 'complete')
})

// 合格した段の検査が古い版のままなら complete にしない（evsafe: 監査した成果物の版が今の版）。
// 段 test が合格した後、段 impl の最初の手の前に test の成果物を書き換える。最終確認は test の検査を今の版と照らし直して止まる。
test('#442-M-stale-audit: 合格した段の検査の後にその成果物が変われば complete にせず、古くなった段を示す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  let mutated = false
  const hook = (h) => {
    if (!mutated && h.stage === 'impl') {
      writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(2, 2), 4)\n')
      mutated = true
    }
  }
  const end = finish(s, hook)
  assert.ok(mutated, '段 impl に届かなかった')
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.equal(end.cause, 'insufficient_evidence')
  assert.equal(end.resume.stage, 'test', JSON.stringify(end.resume))
  assert.ok(end.reasons.some((r) => /^段 test（.*）の手 4 .*合格の後に .*target.* の版が変わった$/.test(r)), JSON.stringify(end.reasons))
})

// 正の対照: 段の設計（手 1）と生成（手 3）が自分の段の成果物を書き換える普通の流れは、前に合格した段の検査を古くしないので complete のまま。
// 段ごとに別の設計の文書を書く（同じ文書を後の段が書き換えれば、前の段が照らした成果物が変わるので M-stale-audit と同じく止まる）。
test('#442-C1-rewrite: 各段が手 1 で自分の設計を、impl が手 3 で実装を書き換えても complete', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  const hook = (h) => {
    if (h.hand === 1) {
      s.designFile = path.join(s.dir, 'docs', `design-${h.stage}.md`)
      writeFileSync(s.designFile, `# Design ${h.stage}\nU1 implements SPEC-1\n`)
    }
    if (h.hand === 3 && h.stage === 'impl') writeFileSync(s.implFile, 'export const add = (a, b) => b + a\n')
  }
  const end = finish(s, hook)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
})

// 合格した段の後の手が確定していなければ、前の手が確定していても complete にしない（seen > 0 の欠け）。
// 追記専用の ledger では欠けを作れないので、正常に終えた記録から段 test の手 4 llm:audit の行だけを外して照らす。
const dropTestAudit4 = (r) => !(r.stage === 'test' && typeof r.subject === 'string' && /^e\d+:hand4:llm:audit#/.test(r.subject))
test('#442-M-missing-hand: 合格した段の必須の手が後ろで欠ければ complete にせず、欠けた手を示す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  assert.equal(finish(s).stop, 'complete')
  assert.equal(staleAuditFor(s.state), null)
  const end = staleAuditFor(s.state, dropTestAudit4)
  assert.ok(end, '欠けた手を見逃した')
  assert.equal(end.stop, 'blocked')
  assert.equal(end.cause, 'insufficient_evidence')
  assert.deepEqual([end.resume.stage, end.resume.hand, end.resume.subkind], ['test', 4, 'llm:audit'], JSON.stringify(end.resume))
  assert.ok(end.reasons.some((r) => /^段 test（.*）は合格したが、手 4 llm:audit が確定していない$/.test(r)), JSON.stringify(end.reasons))
})

// 正の対照: 前の手（手 4 の機械検査 before）が今の段を止める指摘を出した周は stage-driver がそこで閉じ、後の手を流さないので、欠けを咎めない。
test('#442-C-early-close: 機械検査が段を止める指摘で周を閉じたなら、後の手の欠けは正当', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  assert.equal(finish(s).stop, 'complete')
  const f = readFindings(s.state).find((r) => r.stage === 'test' && r.data && r.data.hand === 4 && r.data.check === 'before')
  assert.ok(f, '段 test の手 4 before の記録が無い')
  const p = ['audit', 'verify'].map((k) => path.join(s.state, 'out', k, 'stages', 'test', path.basename(f.file))).find((q) => existsSync(q))
  assert.ok(p, f.file)
  const doc = JSON.parse(readFileSync(p, 'utf8'))
  doc.findings = [{ id: 'F1', layer: 'test', severity: 'high', claim: '前の版で落ちない', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }]
  writeFileSync(p, JSON.stringify(doc))
  assert.equal(staleAuditFor(s.state, (r) => dropTestAudit4(r) && !(r.stage === 'test' && typeof r.subject === 'string' && /^e\d+:hand4:machine:repro#/.test(r.subject))), null)
})

// ---------------- 止まった後の出口 ----------------

const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
const next = (s) => ok(run(['next', '--state', s.state]))
const itemOp = (s, flag, v) => run(['record-hand', '--state', s.state, `--${flag}`, JSON.stringify(v)])
const resolveBy = (s, id, at, extra = {}) => itemOp(s, 'resolve', { id, refs: [`test:${at}`], versions: V, evidence: OBS(at), ...extra })
const runNow = (s) => readSelfRun(s.state, 'loom').run
const stateOf = (s, id) => runNow(s).tracked.items.find((n) => n.id === id).state
const itemRows = (s) => runNow(s).rows.filter((r) => RUN_ROW_CLASSES.item.includes(r.kind))
  .map(({ kind, stage, round, subject, versions, refs, item }) => ({ kind, stage, round, subject, versions, refs, item }))
// seq を除いた事項と前提の関係。
const relations = (s) => JSON.parse(JSON.stringify(runNow(s).tracked, (k, v) => (k === 'seq' ? undefined : v)))
// 要求に結び付く未解決の事項を CLI の口だけで足す。
function openItem(s, id) {
  ok(itemOp(s, 'hold', { id, requirement: 'G1', quote: '機能 A が動く', case: id, waits: 'evidence', action: '測る', resume: '環境が揃う' }))
  ok(itemOp(s, 'release', { id, arrived: '環境', refs: [`env:${id}`] }))
}
// 段 test が合格した後、段 impl の最初の手の前に test の成果物を書き換えて止める。
function driftStop(s) {
  let mutated = false
  const end = finish(s, (h) => {
    if (mutated || h.stage !== 'impl') return
    writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(2, 2), 4)\n')
    mutated = true
  })
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.equal(end.resume.stage, 'test')
  return end
}
function restart(s) {
  const old = runNow(s).run_id
  assert.equal(ok(run(['record-hand', '--state', s.state, '--cancel'])).stop, 'cancelled')
  const e = ok(expandTodo(s))
  assert.notEqual(e.run_id, old)
  return e
}

test('版ずれの停止は next を流し直しても同じで、reasons と報告が cancel と expand-todo の出口を示す', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a'))
  const end = driftStop(s)
  for (const n of [end, next(s)]) {
    assert.deepEqual([n.stop, n.cause, n.reasons], ['blocked', 'insufficient_evidence', end.reasons])
    const [action] = n.report.actions
    for (const text of [n.reasons.join('\n'), action.answer_with]) {
      for (const w of ['--cancel', 'expand-todo', '--skip', '--artifact']) assert.ok(text.includes(w), `${w}: ${text}`)
      assert.doesNotMatch(text, /検査をやり直す/)
    }
    assert.doesNotMatch(Object.values(action).join('\n'), /同じ run/)
  }
})

const JUDGED = (s) => { openItem(s, 'I:a'); policy(s, 'J:x', 'I:a'); ok(resolveBy(s, 'I:a', 'a')) }
const followupItem = (over) => ({ key: 'impl/fu#1', class: 'awaiting_repro', claim: 'c', layer: 'impl', severity: null, path: null, quote: '', basis: null, cause: null, command: null, ...over })
const undeterminedFollowup = (s) => {
  const dir = path.join(s.state, 'out', 'audit', 'stages', 'impl')
  mkdirSync(dir, { recursive: true })
  const doc = { schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', items: [followupItem({ class: 'undetermined', cause: 'unverifiable' })], reproduced: [] }
  writeFileSync(path.join(dir, followupsFile(doc)), JSON.stringify(doc))
}
for (const [name, record, verify] of [
  ['全て解決なら complete', (s) => { openItem(s, 'I:a'); ok(resolveBy(s, 'I:a', 'a')) }, (end) => {
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    assert.equal(end.report.headline, '完了した。利用者の判断が要る項目は無い')
  }],
  ['未解決が残れば blocked', (s) => openItem(s, 'I:a'), (end) => blockedBy(end, /^I:a が未解決/)],
  ['承認待ちが残れば needs_input で、新しい token で承認できる', (s) => {
    ok(itemOp(s, 'hold', { id: 'I:a', requirement: 'G1', quote: '機能 A が動く', waits: 'approval', action: '公開', resume: '承認' }))
  }, (end, s) => {
    assert.equal(end.stop, 'needs_input', JSON.stringify(end))
    assert.deepEqual(end.questions.map((q) => q.id), ['I:a'])
    ok(run(['approve', '--state', s.state, '--id', 'I:a', '--hold', String(end.questions[0].hold)]))
    ok(resolveBy(s, 'I:a', 'a'))
    assert.equal(next(s).stop, 'complete')
  }],
  ['自律判断に依る解決は条件付きの complete', JUDGED, (end) => {
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    assert.match(end.report.headline, /^条件付きで完了した。事項 I:a/)
  }],
  ['判定できなかった検査を照らした解決は R2 の blocked のまま', (s) => {
    openItem(s, 'I:a')
    undeterminedFollowup(s)
    ok(resolveBy(s, 'I:a', 'a', { refs: ['impl/fu#1'] }))
  }, (end) => blockedBy(end, /^I:a の解決が照らした検査 impl\/fu#1 .*（R2）/)],
]) {
  test(`版ずれの後に取り消して開いた run は最後まで進み、事項の関係を引き継ぐ: ${name}`, (t) => {
    const s = setup(t)
    record(s)
    driftStop(s)
    const before = relations(s)
    restart(s)
    assert.deepEqual(relations(s), before)
    verify(finish(s), s)
  })
}

test('引き継いだ判断の correct は、依る事項を新しい run で未解決に戻す', (t) => {
  const s = setup(t)
  JUDGED(s)
  driftStop(s)
  restart(s)
  assert.deepEqual(ok(run(['correct', '--state', s.state, '--id', 'J:x', '--text', 'null を返す'])).reopened, ['I:a'])
  blockedBy(finish(s), /^I:a が未解決/)
})

const REOPENED = (s) => {
  s.item('I:a')
  s.resolve('I:a')
  s.rec({ kind: 'reopen', subject: 'I:a', versions: V, refs: ['f'], item: { reason: 'evidence', evidence: OBS('反例') } })
  s.resolve('I:a')
}
// 新しい run を開いて、引き継ぐ行の先頭 k 行だけを書いた所で終わった expand-todo と同じ記録にする。
function interruptedCarry(s, rows, k) {
  ok(run(['record-hand', '--state', s.state, '--cancel']))
  const H = openLedger(LOOM_CLI_URL, s.state)
  H.withLock(() => {
    H.continueRun()
    for (const r of rows.slice(0, k)) H.record(r)
  })
  return H
}
for (const [name, record, n] of [['自律判断に依る解決', JUDGED, 6], ['解決 → 開き直し → 同じ中身の解決', REOPENED, 4]]) {
  for (let k = 0; k <= n; k++) {
    test(`引き継ぎが ${k}/${n} 行で中断しても、expand-todo が残りだけを足す: ${name}`, (t) => {
      const s = setup(t)
      record(s)
      const rows = itemRows(s)
      const before = relations(s)
      assert.equal(rows.length, n)
      interruptedCarry(s, rows, k)
      const e = ok(expandTodo(s))
      assert.equal(e.run_id, runNow(s).run_id)
      assert.deepEqual(itemRows(s), rows)
      assert.deepEqual(relations(s), before)
    })
  }
}

test('引き継ぎの途中の run の行が写し元の先頭と違えば、expand-todo は何も書かずに拒む', (t) => {
  const s = setup(t)
  JUDGED(s)
  interruptedCarry(s, itemRows(s), 1)
  s.item('I:other')
  const before = itemRows(s)
  const r = expandTodo(s)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.deepEqual(itemRows(s), before)
  assert.equal(next(s).action, 'expand_todo')
})

// 事項の関係を動かす口。id は PENDING が作る事項と判断。
const PENDING = (s) => {
  openItem(s, 'I:a')
  policy(s, 'J:x', 'I:a')
  for (const [id, waits] of [['I:ap', 'approval'], ['I:ev', 'evidence']]) {
    ok(itemOp(s, 'hold', { id, requirement: 'G1', quote: '機能 A が動く', case: id, waits, action: '操作', resume: '揃う' }))
  }
}
const holdSeq = (s) => runNow(s).tracked?.items.find((n) => n.id === 'I:ap')?.hold.seq ?? 1
const JUDGMENT = { id: 'J:new', question: 'q', step: 'decision', chosen: 'c', grounds: ['g'] }
const RELATION_OPS = [
  ['record-hand --judgment', (s) => itemOp(s, 'judgment', JUDGMENT)],
  ['record-hand --hold', (s) => itemOp(s, 'hold', { id: 'I:new', requirement: 'G1', quote: '機能 A が動く', case: 'new', waits: 'approval', action: '公開', resume: '承認' })],
  ['record-hand --release', (s) => itemOp(s, 'release', { id: 'I:ev', arrived: '環境', refs: ['env:1'] })],
  ['record-hand --resolve', (s) => resolveBy(s, 'I:a', 'a')],
  ['correct', (s) => run(['correct', '--state', s.state, '--id', 'J:x', '--text', 'null を返す'])],
  ['approve', (s) => run(['approve', '--state', s.state, '--id', 'I:ap', '--hold', String(holdSeq(s))])],
]
const ledgerBytes = (s) => readFileSync(path.join(s.state, 'loom', 'ledger.json'), 'utf8')
function refusedBeforeExpand(s, op) {
  const before = [runNow(s)?.rows ?? [], ledgerBytes(s)]
  const r = op(s)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.match(r.output.error, /expand-todo/)
  assert.deepEqual([runNow(s)?.rows ?? [], ledgerBytes(s)], before)
}
for (const [name, op] of RELATION_OPS) {
  test(`todo の展開前の ${name} は、何も書かずに拒む: 1 回目の run`, (t) => {
    const s = setupRun(t, { expand: false })
    refusedBeforeExpand(s, op)
    ok(expandTodo(s))
    PENDING(s)
    ok(op(s))
  })
  test(`todo の展開前の ${name} は、何も書かずに拒む: 引き継ぎが途中で中断した run`, (t) => {
    const s = setup(t)
    PENDING(s)
    const rows = itemRows(s)
    interruptedCarry(s, rows, rows.length)
    refusedBeforeExpand(s, op)
    ok(expandTodo(s))
    ok(op(s))
  })
}

test('todo の展開前でも、取り消しと証拠不足は記録できる', (t) => {
  const s = setupRun(t, { expand: false })
  assert.equal(ok(run(['record-hand', '--state', s.state, '--insufficient-evidence'])).stop, 'blocked')
  assert.equal(ok(run(['record-hand', '--state', s.state, '--cancel'])).stop, 'cancelled')
})

for (const k of [0, 1, 3]) {
  test(`引き継ぎが ${k} 行で中断した run を取り消しても、次の expand-todo で元の run の事項が全て揃う`, (t) => {
    const s = setup(t)
    PENDING(s)
    const rows = itemRows(s)
    const before = relations(s)
    interruptedCarry(s, rows, k)
    restart(s)
    assert.deepEqual(itemRows(s), rows)
    assert.deepEqual(relations(s).items.map(({ id, state }) => [id, state]), before.items.map(({ id, state }) => [id, state]))
    assert.equal(finish(s).stop, 'blocked')
  })
}

test('complete した run の後の新しい run は事項を引き継がない', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a'))
  assert.equal(finish(s).stop, 'complete')
  ok(expandTodo(s))
  assert.deepEqual(itemRows(s), [])
})

const EXIT = /record-hand --resolve/
test('判断だけを照らした解決は、新しい観測の --resolve で条件付きの complete になる', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  policy(s, 'J:x', 'I:a')
  ok(resolveBy(s, 'I:a', 'a', { refs: ['J:x'] }))
  const end = finish(s)
  blockedBy(end, /（R2）/)
  blockedBy(end, EXIT)
  ok(resolveBy(s, 'I:a', '新しい観測'))
  const done = next(s)
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  assert.match(done.report.headline, /^条件付きで完了した。事項 I:a/)
})

test('未確認の前提に依る解決の停止は、直せない出口を案内しない', (t) => {
  const s = setup(t)
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '本番の DB は 1 台' } })
  s.item('I:a', { needs: ['P:u'] })
  s.resolve('I:a')
  const end = finish(s)
  blockedBy(end, /この run の記録では直せない/)
  assert.doesNotMatch(end.reasons.join('\n'), /cancel|expand-todo|--resolve/)
})

test('失効した前提に依る解決は、同じ id の --judgment と --resolve で直る', (t) => {
  const s = setup(t)
  const premise = (id, item, refs = [`note:${id}`]) => s.rec({ kind: 'premise', subject: id, refs, item: { source: 'decision', text: id, ...item } })
  premise('P:base', {})
  premise('P:x', { needs: ['P:base'] })
  s.item('I:a', { needs: ['P:x'] })
  premise('P:base', { text: '直した', reason: 'correction' }, ['correction:1'])
  s.resolve('I:a')
  const end = finish(s)
  blockedBy(end, /失効した前提 P:x に依る（R2/)
  blockedBy(end, /record-hand --judgment.*record-hand --resolve/)
  ok(itemOp(s, 'judgment', { id: 'P:x', question: 'x', step: 'decision', chosen: 'y', grounds: ['g'] }))
  ok(resolveBy(s, 'I:a', '確かめ直し'))
  assert.equal(next(s).stop, 'complete')
})

test('goal の版が違う解決は、新しい観測と今の版の --resolve で complete になる', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a', { versions: { ...V, goal: 'gv0' } }))
  const end = finish(s)
  blockedBy(end, /goal の版 gv0/)
  blockedBy(end, EXIT)
  ok(resolveBy(s, 'I:a', '新しい観測'))
  assert.equal(next(s).stop, 'complete')
})

test('子より先に解決した親は、新しい観測の --resolve で complete になる', (t) => {
  const s = setup(t)
  s.item('I:p')
  s.rec({ kind: 'split', subject: 'I:p', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }] } })
  ok(resolveBy(s, 'I:p', 'p'))
  ok(resolveBy(s, 'C:a', 'a'))
  const end = finish(s)
  blockedBy(end, /（R5）/)
  blockedBy(end, EXIT)
  ok(resolveBy(s, 'I:p', '新しい観測'))
  assert.equal(next(s).stop, 'complete')
})

for (const [name, extra, code] of [
  ['根拠の無い（refs だけ違う）--resolve は拒む', { refs: ['other'] }, 2],
  ['同じ中身の再送は通す', {}, 0],
  ['版だけ違って evidence が空の --resolve は拒む', { versions: { ...V, target: 'impl@2' }, evidence: [] }, 2],
  ['evidence の無い --resolve は拒む', { versions: { ...V, target: 'impl@2' }, evidence: undefined }, 2],
  ['versions の無い --resolve は拒む', { evidence: OBS('新しい観測'), versions: undefined }, 2],
]) {
  test(`解決済みの事項への --resolve: ${name}。行も、依る事項の状態も変えない`, (t) => {
    const s = setup(t)
    openItem(s, 'I:a')
    ok(resolveBy(s, 'I:a', 'a'))
    s.item('I:dep', { needs: ['I:a'] })
    ok(resolveBy(s, 'I:dep', 'dep'))
    const rows = runNow(s).rows
    const r = resolveBy(s, 'I:a', 'a', extra)
    assert.equal(r.code, code, JSON.stringify(r))
    assert.deepEqual(runNow(s).rows, rows)
    assert.deepEqual([stateOf(s, 'I:a'), stateOf(s, 'I:dep')], ['resolved', 'resolved'])
  })
}

test('新しい証拠の --resolve は依る事項を失効させ、返り値に並べ、次の next がその未解決で止まる', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a'))
  s.item('I:dep', { needs: ['I:a'] })
  ok(resolveBy(s, 'I:dep', 'dep'))
  const r = ok(resolveBy(s, 'I:a', '新しい観測'))
  assert.deepEqual(r.resolved, { id: 'I:a', state: 'resolved', reopened: ['I:dep'] })
  assert.deepEqual([stateOf(s, 'I:a'), stateOf(s, 'I:dep')], ['resolved', 'open'])
  const end = finish(s)
  assert.equal(end.reasons.length, 1, JSON.stringify(end.reasons))
  blockedBy(end, /^I:dep が未解決/)
})

for (const [name, verify, stop] of [
  ['再現した', { reproduced: ['impl/fu#1'] }, 'complete'],
  ['再現しなかった', { items: [followupItem({ class: 'not_reproduced', command: 'node x' })] }, 'complete'],
  ['verify の記録が無い', null, 'blocked'],
  ['verify も判定できなかった', { items: [followupItem({ class: 'undetermined', cause: 'exhausted' })] }, 'blocked'],
  ['verify で流れていない', { items: [followupItem({ class: 'undetermined', cause: 'not_run' })] }, 'blocked'],
  ['別の周の verify の記録だけ', { round: 2, reproduced: ['impl/fu#1'] }, 'blocked'],
]) {
  test(`再現待ちの follow-up を照らした解決: ${name}なら ${stop}`, (t) => {
    const s = setup(t)
    openItem(s, 'I:a')
    const write = (owner, over) => {
      const doc = { schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', items: [], reproduced: [], ...over }
      const dir = path.join(s.state, 'out', owner, 'stages', 'impl')
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, followupsFile(doc)), JSON.stringify(doc))
    }
    write('audit', { items: [followupItem({})] })
    if (verify) write('verify', { check: 'repro', ...verify })
    ok(resolveBy(s, 'I:a', 'a', { refs: ['impl/fu#1'] }))
    const end = finish(s)
    if (stop === 'complete') assert.equal(end.stop, 'complete', JSON.stringify(end))
    else blockedBy(end, /^I:a の解決が照らした検査 impl\/fu#1 .*（R2）/)
  })
}

// impl の入り 1 の設計レビューで test の層の欠陥を出して並べ直し、test の入り 2 で成果物を直す。
function reorderByTest(s, onImpl2 = () => {}) {
  let entry1 = false
  return finish(s, (h) => {
    if (h.stage === 'test' && h.entry === 2 && h.hand === 3) writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(2, 3), 5)\n')
    if (h.stage === 'impl' && h.entry === 2) onImpl2()
    if (h.stage !== 'impl' || h.entry !== 1 || h.hand !== 2 || h.method !== 'llm') return []
    entry1 = true
    return [{ id: 'F1', layer: 'test', severity: 'block', claim: '場合が足りない', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }]
  })
}
test('並べ直しで成果物を直した run は、前の入りの検査の版に依らず、解決済みの事項を持って complete になる', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a'))
  const runId = runNow(s).run_id
  const end = reorderByTest(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, runId)
  assert.equal(runNow(s).rows.filter((r) => r.kind === 'rework' && r.state === 'reorder').length, 1)
})
test('並べ直しの後の版ずれは、今の入りの検査だけを照らして止める', (t) => {
  const s = setup(t)
  openItem(s, 'I:a')
  ok(resolveBy(s, 'I:a', 'a'))
  const end = reorderByTest(s, () => writeFileSync(s.testFile, '// 後から変えた\n'))
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.deepEqual([end.resume.stage, end.resume.entry], ['test', 2])
  assert.ok(!end.reasons.some((r) => r.includes('入り 1')), JSON.stringify(end.reasons))
})

const unverifiedPremise = (s) => {
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '本番の DB は 1 台' } })
  s.item('I:a', { needs: ['P:u'] })
  s.resolve('I:a')
}
const refsOnlyJudgment = (s) => {
  openItem(s, 'I:a')
  policy(s, 'J:x', 'I:a')
  ok(resolveBy(s, 'I:a', 'a', { refs: ['J:x'] }))
}
const parentFirst = (s) => {
  s.item('I:p')
  s.rec({ kind: 'split', subject: 'I:p', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }] } })
  s.resolve('I:p')
}
for (const [name, record] of [
  ['R2', refsOnlyJudgment],
  ['R5', parentFirst],
  ['直せない前提', unverifiedPremise],
]) {
  test(`証拠不足の停止の報告は、next だけを流せと言わず、reasons の手を先に示す: ${name}`, (t) => {
    const s = setup(t)
    record(s)
    const end = finish(s)
    assert.equal(end.stop, 'blocked', JSON.stringify(end))
    const [action] = end.report.actions
    assert.doesNotMatch(Object.values(action).join('\n'), /再検証される/)
    assert.match(action.answer_with, /reasons.*CLI next/)
    assert.match(action.answer_with, /直せない/)
  })
}

test('要求に結び付かなくなった解決済みの事項は attached が false で、R2・R5 に当たっても complete を止めない', (t) => {
  const s = setup(t)
  const split = (id, child) => s.rec({ kind: 'split', subject: id, versions: V, item: { children: [{ id: child, quote: '機能 A が動く', case: child }] } })
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '本番の DB は 1 台' } })
  s.item('I:a')
  split('I:a', 'C:old')
  s.rec({ kind: 'item', subject: 'C:old', item: { needs: ['P:u'] } })
  split('C:old', 'C:kid')
  s.resolve('C:old')
  // 分解し直して、C:old を要求から外す。
  s.rec({ kind: 'reopen', subject: 'I:a', versions: V, refs: ['f'], item: { reason: 'evidence', evidence: OBS('分け方が違う') } })
  split('I:a', 'C:new')
  s.resolve('C:new')
  s.resolve('I:a')
  assert.deepEqual(runNow(s).tracked.items.map((n) => [n.id, n.state, n.attached]).sort(), [
    ['C:kid', 'open', false], ['C:new', 'resolved', true], ['C:old', 'resolved', false], ['I:a', 'resolved', true],
  ])
  const end = finish(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
})
