// #441: 仕様 ID → 設計単位 → 性質 → 証拠 の照合（loom の design_trace）を、二重返金防止の例で本物の design skill・formal-method-core・z3 に流す。
// 設計は design skill の実物の run が書いた out/design/design.json と添付（arch_file・units[].file・files の hash）を使う。
// 外部の返金の後・結果の保存の前の失敗と再試行を含むモデルで、冪等性の前提を落とした版は反例で戻り、修正版は検証済みで通る。
// 差し戻しは照合が返す rework（{ arch, units, causes }）を design-cli rework --file にそのまま渡し、原因の単位と依存元だけを再生成する。
// RF-2（受付件数）は精緻化の印を持たない無関係な要求で、受け持つ U1 は証拠を要さず、差し戻しでも再生成されない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { cli as designCli, defaultArch, defaultSpec, setup as setupDesign } from '../plugins/loom/skills/design/scripts/test-harness.mjs'
import * as loomCli from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { skipUnlessTools } from './helpers/verification-core.mjs'
import { runRefundFm } from './helpers/refund-fm.mjs'
import { formalModelOf } from '../plugins/loom/skills/draft/scripts/formal-model.mjs'

const { TRACE_SCHEMA, designTraceFor, traceRequiredIds } = loomCli
const RF1 = '同じ返金要求に対して外部の返金は高々 1 回'
const SPEC = [
  '# 返金の仕様',
  '',
  `- RF-1 [不変条件] ${RF1}（外部の返金の後・結果の保存の前に失敗し、再試行しても）`,
  '- RF-2 返金の受付は要求ごとに 1 件だけ記録する',
  '- RF-3 返金の結果を利用者に表示する',
  '',
].join('\n')

// U1 は受付の記録（RF-2）、U2 は外部の返金の呼び出しと再試行（RF-1）、U3 は U2 の結果の表示（U2 に依る）。
function refundArch(inputs) {
  const a = defaultArch(inputs)
  const unit = (id, title, responsibility, depends_on, covers) => ({ id, kind: 'code', title, responsibility, paths: [`src/${id}.mjs`], tests: [`src/${id}.test.mjs`], pins: [], repros: [], test_uses: [], depends_on, covers, uncertainty: 'low', uncertain_about: '' })
  return {
    ...a,
    alternatives: { ...a.alternatives, options: [{ ...a.alternatives.options[0], units: ['U1', 'U2', 'U3'] }, a.alternatives.options[1]] },
    units: [
      unit('U1', '受付の記録', '返金の要求を要求 ID ごとに 1 件だけ記録する', [], ['AC1']),
      unit('U2', '外部の返金と再試行', '外部の返金を呼び、結果の保存の前に失敗したら再試行する', [], ['D1']),
      unit('U3', '結果の表示', 'U2 の返金の結果を利用者に表示する', ['U2'], ['AC1']),
    ],
    contracts: [{ id: 'X1', subject: '返金の結果', producer: 'U2', consumers: ['U3'], rows: [{ value: 'refunded', producer_does: '返金済みを返す', handling: [{ unit: 'U3', does: '返金済みと表示する' }] }] }],
    landings: [{ id: 'L1', purpose: '受付と返金を入れる', depends_on: [], units: ['U1', 'U2'] }, { id: 'L2', purpose: '表示を入れる', depends_on: ['L1'], units: ['U3'] }],
  }
}

async function makeRun(t) {
  const s = setupDesign(t)
  assert.equal(s.r.code, 0, s.r.error)
  const root = realpathSync(s.d)
  const state = path.join(root, 'state')
  mkdirSync(path.join(root, 'ws'), { recursive: true })
  const spec = path.join(root, 'ws', 'spec.md')
  writeFileSync(spec, SPEC)
  const specCalls = []
  let u2Spec = '外部の返金を呼び、結果の保存の前に失敗したら同じ要求をもう一度返金する（冪等キーを持たない）'
  const handlers = {
    arch: ({ inputs }) => refundArch(inputs),
    spec: ({ inputs }) => { specCalls.push(inputs.unit.id); return { ...defaultSpec(inputs), ...(inputs.unit.id === 'U2' ? { spec: u2Spec } : {}) } },
  }
  const dr = await s.drive(handlers)
  assert.equal(dr.stop.stop, 'complete', JSON.stringify(dr.stop))
  const design = () => readContract(state, KIND.DESIGN)
  const unitDoc = (id) => path.relative(root, path.join(state, 'out', 'design', design().units.find((u) => u.id === id).file))
  return { s, root, state, spec, specCalls, handlers, design, unitDoc, setU2Spec: (x) => { u2Spec = x } }
}

function writeTrace(dir, rows) {
  const f = path.join(dir, 'trace.json')
  writeFileSync(f, JSON.stringify({ schema: TRACE_SCHEMA, rows }))
  return f
}

test('formal-model が挙げる不変条件の ID は、design_trace が証拠を求める ID と一致する', (t) => {
  const f = path.join(realpathSync('/tmp'), `loom-marks-${process.pid}.md`)
  t.after(() => rmSync(f, { force: true }))
  const items = ['- SP-A-1 の概要', '#### SP-A-1 [不変条件] 二重にしない', '```', '#### SP-A-2 [不変条件] 例', '```', '#### SP-A-3 [状態遷移] 移る', '#### SP-A-4 題 [不変条件]', '- SP-A-5 [不変条件] 残高']
  const markdown = ['# 仕様', '## 状態', '```mermaid', 'stateDiagram-v2', '[*] --> A', 'A --> [*]', '```', '## 機能仕様', ...items, ''].join('\n')
  writeFileSync(f, markdown)
  const required = traceRequiredIds([f]).filter((x) => x.kind === '不変条件').map((x) => x.id)
  assert.deepEqual(required, ['SP-A-1', 'SP-A-2', 'SP-A-5'])
  const readme = formalModelOf({ key: 'specifications/a', topic: 'a', markdown }).files['README.md']
  assert.deepEqual([...new Set(readme.match(/SP-A-\d/g))], required)
})

const hashOf = (r, id) => r.design().units.find((u) => u.id === id).design_hash

test('#441 仕様の印のある ID だけを照らす（印の無い RF-2・RF-3 は対象外、印が無ければ照らす ID は 0 で指摘も 0）', (t) => {
  const r = { dir: path.join(realpathSync('/tmp')) }
  const f = path.join(r.dir, `loom-441-spec-${process.pid}.md`)
  t.after(() => rmSync(f, { force: true }))
  writeFileSync(f, SPEC)
  assert.deepEqual(traceRequiredIds([f]).map((x) => [x.id, x.kind]), [['RF-1', '不変条件']])
  writeFileSync(f, '- RF-9 返金する\n')
  assert.deepEqual(traceRequiredIds([f]), [])
  assert.deepEqual(designTraceFor({ required: [], traceFiles: [] }).findings, [])
})

test('#441 二重返金: 冪等性の前提を落とした版は z3 の反例で戻り、照合の rework を design-cli rework --file に渡すと U2 と依存元 U3 だけを再生成し、修正版は検証済みで通る', async (t) => {
  if (skipUnlessTools(t)) return
  const r = await makeRun(t)
  const required = traceRequiredIds([r.spec])
  assert.deepEqual(required.map((x) => x.id), ['RF-1'])
  const before = r.design()
  const u1Before = { hash: hashOf(r, 'U1'), doc: readFileSync(path.join(r.state, 'out', 'design', before.units.find((u) => u.id === 'U1').file), 'utf8') }

  // 前提を落とした U2 の設計を検証する（本物の z3）。外部の返金が 2 回（r2 = 2）、保存は無い、冪等キーは無い。
  const broken = runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-u2'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U2')], quote: RF1, idempotent: false, runId: 'run-u2' })
  assert.equal(broken.propExec.verdict, '反例')
  assert.equal(broken.sanExec.verdict, '成功')
  const w = Object.fromEntries(broken.propCheck.counterexample.witness.asserts.map((a) => [a.symbol, a.term]))
  assert.deepEqual({ r1: w.r1, r2: w.r2, saved: w.saved, idem: w.idem }, { r1: '1', r2: '2', saved: 'false', idem: 'false' })

  const row = { spec_id: 'RF-1', unit: 'U2', property: 'p1', evidence: '../fm-u2', design_hash: hashOf(r, 'U2') }
  let trace = writeTrace(path.join(r.root, 'ws'), [row])
  let res = designTraceFor({ required, traceFiles: [trace], stateDir: r.state })
  assert.ok(res.findings.length > 0)
  for (const x of res.findings) {
    assert.equal(x.layer, 'design')
    assert.equal(x.severity, 'block')
    // 指摘は原因の単位（U2）の添付の文書を指す。
    assert.equal(x.path, path.join(r.state, 'out', 'design', 'docs', 'U2.md'), x.claim)
    assert.match(x.claim, /RF-1 → 単位 U2/)
  }
  assert.ok(res.findings.some((x) => /反例がある/.test(x.claim) && /"r2","term":"2"/.test(x.claim)), JSON.stringify(res.findings))
  // 差し戻しは照合が機械的に導いた単位だけ（U1・U3 は名指さない。依存元は design が辿る）。
  assert.equal(res.rework.arch, false)
  assert.deepEqual(res.rework.units, ['U2'])
  assert.ok(res.rework.causes.U2.some((c) => /反例がある/.test(c)))

  // そのまま design-cli rework --file に渡す（JSON の往復だけで手を加えない）。
  const rwFile = path.join(r.root, 'rework.json')
  writeFileSync(rwFile, JSON.stringify(res.rework))
  const rw = designCli('rework', '--state', r.state, '--file', rwFile)
  assert.equal(rw.code, 0, rw.error)
  assert.deepEqual(rw.touched.sort(), ['U2', 'U3'])

  // 再設計（U2 に冪等キーを足す）。再生成されるのは U2 と U3 だけで、U1 の設計と文書は変わらない。
  r.setU2Spec('外部の返金を冪等キー付きで呼び、結果の保存の前に失敗したら同じキーで再試行する')
  r.specCalls.length = 0
  const dr2 = await r.s.drive(r.handlers)
  assert.equal(dr2.stop.stop, 'complete', JSON.stringify(dr2.stop))
  assert.deepEqual([...new Set(r.specCalls)].sort(), ['U2', 'U3'])
  assert.equal(hashOf(r, 'U1'), u1Before.hash)
  assert.equal(readFileSync(path.join(r.state, 'out', 'design', 'docs', 'U1.md'), 'utf8'), u1Before.doc)
  assert.notEqual(hashOf(r, 'U2'), row.design_hash)

  // 古い証拠（再設計の前の U2 の版と文書）で合格させない。
  res = designTraceFor({ required, traceFiles: [trace], stateDir: r.state })
  assert.ok(res.findings.some((x) => /証拠が古い: 単位 U2 の設計/.test(x.claim)), JSON.stringify(res.findings))
  assert.ok(res.findings.some((x) => /証拠が古い: 単位 .*U2\.md/.test(x.claim)), JSON.stringify(res.findings))
  assert.deepEqual(res.rework.units, ['U2'])

  // 修正版を流し直すと、z3 は反例を見つけず（unsat）検証済みになり、指摘は 0 件。
  rmSync(path.join(r.root, 'fm-u2'), { recursive: true, force: true })
  const fixed = runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-u2'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U2')], quote: RF1, idempotent: true, runId: 'run-u2b' })
  assert.equal(fixed.propExec.verdict, '成功')
  assert.equal(fixed.sanExec.verdict, '成功')
  assert.equal(fixed.aggregate.status, '完了')
  trace = writeTrace(path.join(r.root, 'ws'), [{ ...row, design_hash: hashOf(r, 'U2') }])
  res = designTraceFor({ required, traceFiles: [trace], stateDir: r.state })
  assert.deepEqual(res.findings, [])
  assert.deepEqual(res.rework, { arch: false, units: [], causes: {} })
  const v0 = res.version

  // 検証の後に仕様が変わると証拠は古くなり、版も変わる。
  appendFileSync(r.spec, '- RF-4 返金の上限は要求額\n')
  res = designTraceFor({ required: traceRequiredIds([r.spec]), traceFiles: [trace], stateDir: r.state })
  assert.ok(res.findings.some((x) => /証拠が古い: 仕様/.test(x.claim)), JSON.stringify(res.findings))
  assert.notEqual(res.version, v0)
})

test('#441 未証明・すり替えで合格させない: 証拠の欠け・行の欠け・単位の欠け・空虚な成功・別 ID の性質・添付の改変・方式の文書の欠け・設計の無い run', async (t) => {
  if (skipUnlessTools(t)) return
  const r = await makeRun(t)
  r.setU2Spec('外部の返金を冪等キー付きで呼び、結果の保存の前に失敗したら同じキーで再試行する')
  const required = traceRequiredIds([r.spec])
  const ws = path.join(r.root, 'ws')
  const ok = { spec_id: 'RF-1', unit: 'U2', property: 'p1', evidence: '../fm-ok', design_hash: hashOf(r, 'U2') }
  runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-ok'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U2')], quote: RF1, idempotent: true, runId: 'run-ok' })
  assert.deepEqual(designTraceFor({ required, traceFiles: [writeTrace(ws, [ok])], stateDir: r.state }).findings, [])

  // trace が無い・行が無い・単位が設計に無い（単位に帰せないので方式に帰す）。
  let res = designTraceFor({ required, traceFiles: [], stateDir: r.state })
  assert.ok(res.findings.some((x) => /RF-1.*対応.*が設計に無い/.test(x.claim)))
  assert.equal(res.rework.arch, true)
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, unit: 'U9' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /単位 U9 が run の設計に無い/.test(x.claim)))
  assert.deepEqual([res.rework.arch, res.rework.units], [true, []])
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, spec_id: 'RF-2' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /RF-1.*行が無い/.test(x.claim)))
  // 証拠の置き場が空。
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, evidence: '../none' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /state dir が無い/.test(x.claim)), JSON.stringify(res.findings))
  assert.deepEqual(res.rework.units, ['U2'])

  // 前提が矛盾する（r1 = 1 かつ r1 = 2）と、性質は unsat で成功しても前提の充足が成功でない。空虚な成功を通さない。
  runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-vac'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U2')], quote: RF1, idempotent: true, vacuous: true, runId: 'run-vac' })
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, evidence: '../fm-vac' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /前提の充足（sanity）.*成功でない/.test(x.claim)), JSON.stringify(res.findings))

  // 別の仕様 ID の行（印の無い RF-2）を出典に持つ性質を、RF-1 の証拠にしない。
  runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-other'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U2')], quote: '返金の受付は要求ごとに 1 件だけ記録する', idempotent: true, runId: 'run-other' })
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, evidence: '../fm-other' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /出典が仕様 RF-1 の行でない/.test(x.claim)), JSON.stringify(res.findings))

  // 無関係な単位の文書を検証した証拠（U1 の文書を対象にした run）を U2 の行に付けても通らない。
  runRefundFm({ workspace: r.root, stateDir: path.join(r.root, 'fm-u1doc'), specRel: 'ws/spec.md', unitRels: [r.unitDoc('U1')], quote: RF1, idempotent: true, runId: 'run-u1doc' })
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, evidence: '../fm-u1doc' }])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /単位 .*U2\.md が証拠の manifest の対象に無い/.test(x.claim)), JSON.stringify(res.findings))

  // 添付の中身を後で書き換えると、files の hash と合わず単位の文書を照らせない。
  const u2Doc = path.join(r.state, 'out', 'design', 'docs', 'U2.md')
  const u2Text = readFileSync(u2Doc, 'utf8')
  writeFileSync(u2Doc, `${u2Text}改変\n`)
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [ok])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /単位 U2: 単位の文書を照らせない/.test(x.claim)), JSON.stringify(res.findings))
  writeFileSync(u2Doc, u2Text)

  // 方式の文書（arch_file）を files から外すと、設計を照らせない。
  const dj = path.join(r.state, 'out', 'design', 'design.json')
  const orig = readFileSync(dj, 'utf8')
  const d = JSON.parse(orig)
  writeFileSync(dj, JSON.stringify({ ...d, files: d.files.filter((f) => f.name !== d.arch_file) }))
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [ok])], stateDir: r.state })
  assert.ok(res.findings.length > 0 && res.findings.every((x) => /方式の文書を照らせない/.test(x.claim)), JSON.stringify(res.findings))
  assert.equal(res.rework.arch, true)
  writeFileSync(dj, orig)

  // 同じ spec_id:unit:property の行の重複は拒む（先の行の証拠の変化を見落とさない）。
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [{ ...ok, evidence: '../none' }, ok])], stateDir: r.state })
  assert.ok(res.findings.some((x) => /行が trace に重複している/.test(x.claim)), JSON.stringify(res.findings))
  assert.ok(res.findings.some((x) => /state dir が無い/.test(x.claim)))
  // 壊れた rows（配列でない・null の要素）は TypeError で落とさず block にする。
  for (const rows of [null, 'x', { a: 1 }, [null], [null, ok], [1, ok], [[], ok]]) {
    res = designTraceFor({ required, traceFiles: [writeTrace(ws, rows)], stateDir: r.state })
    assert.ok(res.findings.some((x) => x.severity === 'block' && /rows/.test(x.claim)), `${JSON.stringify(rows)}: ${JSON.stringify(res.findings)}`)
  }

  // run に設計が無い（trace の行と証拠が揃っていても、別の場所の設計では合格しない）。
  rmSync(dj)
  res = designTraceFor({ required, traceFiles: [writeTrace(ws, [ok])], stateDir: r.state })
  assert.ok(res.findings.length > 0 && res.findings.every((x) => /run の設計.*が無い/.test(x.claim)), JSON.stringify(res.findings))
})

// ---------------- 仕様の ID と印の形 ----------------
function specFile(t, text) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-mark-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const f = path.join(d, 'spec.md')
  writeFileSync(f, text)
  return f
}

const ACCEPTED = [
  ['RF-1 [不変条件] 返金', 'RF-1', '不変条件'],
  ['  RF-1 [不変条件] 返金', 'RF-1', '不変条件'],
  ['- RF-1 [状態遷移] 返金', 'RF-1', '状態遷移'],
  ['* RF-1[組み合わせ] 返金', 'RF-1', '組み合わせ'],
  ['# SP-PAY-001 [不変条件] 返金', 'SP-PAY-001', '不変条件'],
  ['###### SP-PAY-001 [不変条件] 返金', 'SP-PAY-001', '不変条件'],
  ['- SP-A-B-1 [不変条件] 返金', 'SP-A-B-1', '不変条件'],
  ['- RF-1 [不変条件] RF-2 [状態遷移] に依る', 'RF-1', '不変条件'],
]
// 2 つ目の値は、印を含むので読めない印として開示する行か（意図は推さず、印の無い行だけを除く）。
const REJECTED = [
  ['| SP-PAY-001 | [不変条件] |', true],
  ['**SP-PAY-001** [不変条件]', true],
  ['#### SP-PAY-001 返金 [不変条件]', true],
  ['####### SP-PAY-001 [不変条件]', true],
  ['#### SP-PAY-001 SHA-256 の照合 [不変条件]', true],
  ['__SP-PAY-001__ [不変条件]', true],
  ['1. SP-PAY-005 [不変条件]', true],
  ['2) SP-PAY-006 [状態遷移]', true],
  ['1. **SP-PAY-001** [不変条件]', true],
  ['- RF-3 は RF-1 [不変条件] に依る', true],
  ['1. RF-3 は RF-1 [不変条件] に依る', true],
  ['精緻化の要る行には [不変条件] の印を付ける', true],
  ['- RF-2 返金の受付は 1 件だけ記録する', false],
  ['- RF-2 [任意] 返金の受付', false],
  ['- RF [不変条件] 連番が無い', true],
]
for (const [line, id, kind] of ACCEPTED) {
  test(`#460 印の形: 受ける「${line}」`, (t) => {
    const f = specFile(t, `前置き\n${line}\n`)
    assert.deepEqual(traceRequiredIds([f]).map((x) => [x.id, x.kind, x.line]), [[id, kind, 2]])
    assert.deepEqual(loomCli.traceUnreadableMarks([f]), [])
  })
}
for (const [line, unreadable] of REJECTED) {
  test(`#460 印の形: 受けない「${line}」（読めない印: ${unreadable ? '開示する' : '含めない'}）`, (t) => {
    const f = specFile(t, `前置き\n${line}\n`)
    assert.deepEqual(traceRequiredIds([f]), [])
    assert.deepEqual(loomCli.traceUnreadableMarks([f]), unreadable ? [{ path: f, line: 2, quote: line }] : [])
  })
}
