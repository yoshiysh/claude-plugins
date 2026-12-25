// #441: checkDesignEvidence を、本物の formal-method-core と z3 が作る二重返金防止の証拠で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkDesignEvidence, sanityRequired, stdoutConsistent } from '../plugins/loom/skills/loom/scripts/design-evidence.mjs'
import { CORE_BIN } from './helpers/verification-core.mjs'
import { runRefundFm } from './helpers/refund-fm.mjs'

const RF1 = '同じ返金要求に対して外部の返金は高々 1 回'
const SPEC = `# 返金の仕様\n\n- RF-1 [不変条件] ${RF1}\n- RF-2 [不変条件] 返金の受付は要求ごとに 1 件だけ記録する\n`

const tools = () => {
  if (!existsSync(CORE_BIN)) return `formal-method-core が無い: ${CORE_BIN}`
  try { execFileSync('z3', ['-version']) } catch { return 'z3 が PATH に無い' }
  return null
}

function make(t, { spec = SPEC, ...opts } = {}) {
  const d = mkdtempSync(path.join(tmpdir(), 'loom-ev-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ws = path.join(d, 'ws'); const st = path.join(d, 'st')
  mkdirSync(ws)
  writeFileSync(path.join(ws, 'spec.md'), spec)
  writeFileSync(path.join(ws, 'U2.md'), '# U2\n外部の返金を冪等キーで呼ぶ\n')
  writeFileSync(path.join(ws, 'U1.md'), '# U1\n受付の記録\n')
  const r = runRefundFm({ workspace: ws, stateDir: st, specRel: 'spec.md', unitRels: ['U2.md'], quote: RF1, idempotent: true, ...opts })
  const args = { dir: st, property: 'p1', unitFile: path.join(ws, 'U2.md'), specFile: path.join(ws, 'spec.md'), specId: 'RF-1', specLine: 3 }
  return { ws, st, r, args, check: (over = {}) => checkDesignEvidence({ ...args, ...over }) }
}

const has = (res, re) => res.problems.some((p) => re.test(p))
const editJson = (f, fn) => { const j = JSON.parse(readFileSync(f, 'utf8')); fn(j); writeFileSync(f, JSON.stringify(j)) }

test('#441 修正版（冪等）の証拠は問題 0 件、version は 2 回で同じ', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  const a = e.check(); const b = e.check()
  assert.deepEqual(a.problems, [])
  assert.equal(a.version, b.version)
})

test('#441 前提を落とした版（冪等でない）は反例で戻る', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const res = make(t, { idempotent: false }).check()
  assert.ok(has(res, /反例/), res.problems.join('\n'))
})

test('#441 前提が矛盾する版は sanity で落ちる（空虚な成功を通さない）', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const res = make(t, { vacuous: true }).check()
  assert.ok(has(res, /sanity.*成功でない/), res.problems.join('\n'))
})

test('#441 検査の後に query を変えると digest の不一致', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  const v0 = e.check().version
  appendFileSync(path.join(e.st, 'q', `${e.r.propExec.check_id.replace(/^prop-/, '')}.smt2`), '; edit\n')
  const res = e.check()
  assert.ok(has(res, /digest が違う/), res.problems.join('\n'))
  assert.notEqual(res.version, v0)
})

test('#441 仕様や単位を変えると古い証拠になり version も変わる。無関係な単位の変更は version に効かない', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  const v0 = e.check().version
  appendFileSync(path.join(e.ws, 'U1.md'), '変更\n')
  assert.equal(e.check().version, v0)
  appendFileSync(path.join(e.ws, 'U2.md'), '変更\n')
  const u = e.check()
  assert.ok(has(u, /古い: 単位/), u.problems.join('\n'))
  assert.notEqual(u.version, v0)
  appendFileSync(path.join(e.ws, 'spec.md'), '- RF-9 追加\n')
  assert.ok(has(e.check(), /古い: 仕様/))
})

test('#441 検証の対象に無い単位・別の仕様 ID・別の性質は通らない', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  assert.ok(has(e.check({ unitFile: path.join(e.ws, 'U1.md') }), /manifest の対象に無い/))
  assert.ok(has(e.check({ specId: 'RF-2', specLine: 4 }), /出典が仕様 RF-2 の行でない/))
  assert.ok(has(e.check({ property: 'p9' }), /inventory に無い/))
})

test('#441 別 run の検査の混入を拒む', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  editJson(path.join(e.st, e.r.propExec.path), (j) => { j.meta.run_id = 'run-other' })
  assert.ok(has(e.check(), /別 run の混入/))
})

test('#441 反例の run の result を検証済みに書き換えても偽の結果として拒む', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t, { idempotent: false })
  editJson(path.join(e.st, 'out', 'result.json'), (j) => {
    j.payload.status = '完了'; j.payload.counterexamples = []
    j.payload.properties = j.payload.properties.map((p) => ({ ...p, verdict: ['検証済み'], is_success: true }))
    j.payload.checks = j.payload.checks.map((c) => ({ ...c, verdict: '成功' }))
  })
  const res = e.check()
  assert.ok(has(res, /偽の結果/), res.problems.join('\n'))
})

test('#441 検査の記録の判定だけ書き換えても、出力と終わり方から拒む', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t, { idempotent: false })
  const f = path.join(e.st, e.r.propExec.path)
  editJson(f, (j) => { j.payload.end.tool_result = '満たす'; j.payload.verdict = '成功' })
  const res = e.check()
  assert.ok(has(res, /出力が終わり方.*合わない|偽の結果/), res.problems.join('\n'))
})

test('#441 sanity の記録を消すと問題（z3 は sanity を要する）', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  unlinkSync(path.join(e.st, e.r.sanExec.path))
  assert.ok(has(e.check(), /sanity/))
})

test('#441 壊れた JSON・無い dir・欠けた引数でも例外で止まらず問題にする', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  const f = path.join(e.st, 'out', 'result.json')
  writeFileSync(f, readFileSync(f, 'utf8').slice(0, 40))
  const res = e.check()
  assert.ok(res.problems.length > 0)
  assert.match(res.version, /^sha256:/)
  assert.ok(checkDesignEvidence({ dir: path.join(e.st, 'none'), property: 'p1', specId: 'RF-1' }).problems.length > 0)
  assert.ok(checkDesignEvidence({}).problems.length > 0)
  for (const n of readdirSync(path.join(e.st, 'out', 'checks'))) writeFileSync(path.join(e.st, 'out', 'checks', n), '{')
  assert.ok(e.check().problems.length > 0)
})

test('#441 sanity を要するのは Z3 だけ（TLC・Isabelle は求めない）、出力と終わり方の整合', () => {
  assert.equal(sanityRequired('z3'), true)
  assert.equal(sanityRequired('tlc'), false)
  assert.equal(sanityRequired('isabelle'), false)
  assert.equal(stdoutConsistent('unsat\n', 'unsat', { tool_result: '満たす' }), true)
  assert.equal(stdoutConsistent('sat\n', 'unsat', { tool_result: '満たす' }), false)
  assert.equal(stdoutConsistent('sat\n', 'unsat', { tool_result: '満たさない' }), true)
  assert.equal(stdoutConsistent('', 'unsat', { tool_result: '満たす' }), false)
})

test('#441 検査の取り違え（plan の model_id・記録の check_id/adapter）を拒み、version も変わる', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  const v0 = e.check().version
  const plan = path.join(e.st, 'out', 'plan.json')
  const orig = readFileSync(plan, 'utf8')
  editJson(plan, (j) => { j.payload.checks[0].model_id = 'm-other' })
  const sw = e.check()
  assert.ok(has(sw, /モデル m-other|一意/), sw.problems.join('\n'))
  assert.notEqual(sw.version, v0)
  writeFileSync(plan, orig)
  const rec = path.join(e.st, e.r.propExec.path)
  editJson(rec, (j) => { j.payload.check_id = 'prop-other' })
  assert.ok(has(e.check(), /check_id.*取り違え/))
  editJson(rec, (j) => { j.payload.check_id = e.r.propExec.check_id; j.payload.adapter = 'isabelle' })
  const isa = e.check()
  assert.ok(has(isa, /adapter.*取り違え/), isa.problems.join('\n'))
  assert.ok(has(isa, /proved でない/), isa.problems.join('\n'))
})

// 計画と記録を、定理を証明する道具の検査の形（core.schema.json の ProofReport。sanity は持たない）へ揃えて書き換える。
// end と verdict は成功のままなので、証明の内訳を見なければ拒めない。
function asProof(e, adapter, result) {
  const plan = path.join(e.st, 'out', 'plan.json')
  editJson(plan, ({ payload: P }) => {
    P.selection[0].chosen.tool = adapter
    P.selection[0].chosen.formalism = { lean: 'lean4', isabelle: 'isabelle-hol' }[adapter]
    for (const c of P.checks) c.adapter = adapter
    P.sanity = []
  })
  editJson(path.join(e.st, e.r.propExec.path), ({ meta, payload: p }) => {
    meta.input_digests.find((d) => d.path === 'out/plan.json').digest = `sha256:${createHash('sha256').update(readFileSync(plan)).digest('hex')}`
    p.adapter = adapter
    p.proof = result && { result, detail: '', session: null, theorem: 'goal', statement: 'goal : 1 = 1', target_digest: `sha256:${'0'.repeat(64)}`, tool_version: '4.36.0', receipt: "'Loom_Check_Target' does not depend on any axioms" }
  })
}
for (const adapter of ['lean', 'isabelle']) {
  test(`証明の内訳: ${adapter} の検査は proved の記録だけを通す`, (t) => {
    const skip = tools(); if (skip) return t.skip(skip)
    const e = make(t)
    asProof(e, adapter, 'proved')
    assert.deepEqual(e.check().problems, [])
    for (const result of ['proof_omitted', 'axiom_added', 'proof_failed', 'no_evidence', null]) {
      asProof(e, adapter, result)
      const { problems } = e.check()
      assert.equal(problems.length, 1, `${result}: ${problems.join('\n')}`)
      assert.match(problems[0], new RegExp(`${e.r.propExec.check_id} の証明が proved でない（${result ?? '証明無し'}）`))
    }
  })
}

test('#441 未実行の検査と verified_scope.property_ids に無い性質は成功にしない', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  editJson(path.join(e.st, 'out', 'result.json'), (j) => { j.payload.verified_scope.property_ids = [] })
  assert.ok(has(e.check(), /verified_scope.property_ids に無い/))
  editJson(path.join(e.st, e.r.propExec.path), (j) => { j.payload.end.started = false })
  assert.ok(has(e.check(), /実行されていない/))
})

test('#441 RF-1 を参照するだけの別行（RF-2 の宣言行）の証明を RF-1 に流用させない・宣言行の指定が要る', (t) => {
  const why = tools(); if (why) { t.skip(why); return }
  const d = mkdtempSync(path.join(tmpdir(), 'loom-ev-ref-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ws = path.join(d, 'ws'); const st = path.join(d, 'st')
  mkdirSync(ws)
  const ref = '返金の受付は 1 件（RF-1 を参照）'
  writeFileSync(path.join(ws, 'spec.md'), `# 返金の仕様\n\n- RF-1 [不変条件] ${RF1}\n- RF-2 [不変条件] ${ref}\n`)
  writeFileSync(path.join(ws, 'U2.md'), '# U2\n外部の返金を冪等キーで呼ぶ\n')
  runRefundFm({ workspace: ws, stateDir: st, specRel: 'spec.md', unitRels: ['U2.md'], quote: ref, idempotent: true })
  const args = { dir: st, property: 'p1', unitFile: path.join(ws, 'U2.md'), specFile: path.join(ws, 'spec.md'), specId: 'RF-1', specLine: 3 }
  assert.ok(has(checkDesignEvidence(args), /出典が仕様 RF-1 の行でない/))
  // 宣言行でない行番号を渡しても通らない。宣言行の指定が無ければ問題にする。
  assert.ok(has(checkDesignEvidence({ ...args, specLine: 4 }), /出典が仕様 RF-1 の行でない/))
  assert.ok(has(checkDesignEvidence({ ...args, specLine: undefined }), /宣言行（specLine）が指定されていない/))
  assert.deepEqual(checkDesignEvidence({ ...args, specId: 'RF-2', specLine: 4 }).problems, [])
})

// ---------------- formal-method-core の実行体の解決 ----------------
// 配布物と同じ配置（<plugin>/skills/loom/scripts と <plugin>/crates）を一時 dir に作り、照合をそこから読む。
// 作業ツリーの target/release と利用者の PATH に左右されずに、どの候補が呼ばれたかを印で見分ける。
async function coreSandbox(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-core-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const scripts = path.join(d, 'loom', 'skills', 'loom', 'scripts')
  mkdirSync(scripts, { recursive: true })
  const copy = path.join(scripts, 'design-evidence.mjs')
  copyFileSync(new URL('../plugins/loom/skills/loom/scripts/design-evidence.mjs', import.meta.url), copy)
  // symlink では、ledger の module が自分の場所を作業ツリーと読み、作業ツリーの crate を候補にする
  cpSync(new URL('../plugins/loom/skills/ledger', import.meta.url), path.join(d, 'loom', 'skills', 'ledger'), { recursive: true })
  const saved = { FORMAL_METHOD_CORE_BIN: process.env.FORMAL_METHOD_CORE_BIN, PATH: process.env.PATH }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  delete process.env.FORMAL_METHOD_CORE_BIN
  const empty = path.join(d, 'empty')
  mkdirSync(empty)
  process.env.PATH = empty
  const marks = path.join(d, 'marks')
  const fake = (dir, label, { mode = 0o755, exit = 0 } = {}) => {
    mkdirSync(dir, { recursive: true })
    const f = path.join(dir, 'formal-method-core')
    writeFileSync(f, `#!/bin/sh\n/bin/cat >/dev/null\necho ${label} >> '${marks}'\necho '{"spaces":[]}'\nexit ${exit}\n`)
    chmodSync(f, mode)
    return f
  }
  const evidence = path.join(d, 'evidence')
  mkdirSync(evidence)
  const mod = await import(pathToFileURL(copy).href)
  return {
    d, fake,
    crate: path.join(d, 'loom', 'crates', 'formal-method-core'),
    check: () => mod.checkDesignEvidence({ dir: evidence, property: 'p1', specId: 'RF-1', specLine: 1 }),
    called: () => (existsSync(marks) ? [...new Set(readFileSync(marks, 'utf8').trim().split('\n'))] : []),
  }
}

test('#460 core の解決: 環境変数が無ければ PATH の実行できる formal-method-core を crate の target/release より先に使う', async (t) => {
  const c = await coreSandbox(t)
  c.fake(path.join(c.crate, 'target', 'release'), 'crate')
  c.check()
  assert.deepEqual(c.called(), ['crate'], 'PATH に無ければ crate を使う')
  c.fake(path.join(c.d, 'noexec'), 'noexec', { mode: 0o644 })
  c.fake(path.join(c.d, 'bin'), 'path')
  // 読み込みの後に変えた PATH が効く（呼び出し時に解決する）。先頭の実行できない同名ファイルは選ばない。
  process.env.PATH = [path.join(c.d, 'noexec'), path.join(c.d, 'bin')].join(path.delimiter)
  c.check()
  assert.deepEqual(c.called(), ['crate', 'path'])
  process.env.FORMAL_METHOD_CORE_BIN = c.fake(path.join(c.d, 'env'), 'env')
  c.check()
  assert.deepEqual(c.called(), ['crate', 'path', 'env'], '環境変数が PATH より先')
})

test('#460 core の解決: 環境変数の指す実体が無ければ、PATH にも crate にも落ちず問題にする', async (t) => {
  const c = await coreSandbox(t)
  c.fake(path.join(c.crate, 'target', 'release'), 'crate')
  c.fake(path.join(c.d, 'bin'), 'path')
  process.env.PATH = path.join(c.d, 'bin')
  process.env.FORMAL_METHOD_CORE_BIN = path.join(c.d, 'gone', 'core')
  const res = c.check()
  assert.deepEqual(c.called(), [])
  assert.ok(has(res, /formal-method-core/), res.problems.join('\n'))
})

test('#460 core の解決: どこにも無ければ、探した場所と cargo install の案内を持つ問題にする', async (t) => {
  const c = await coreSandbox(t)
  const res = c.check()
  const p = res.problems.find((x) => x.includes('formal-method-core が無い'))
  assert.ok(p, res.problems.join('\n'))
  assert.ok(p.includes(`cargo install --locked --path ${c.crate}`), p)
  assert.ok(p.includes('PATH'), p)
  assert.ok(p.includes(path.join(c.crate, 'target', 'release')), p)
})

test('#460 core の解決: 呼び出しが失敗したら、使った実行体のパスを問題に載せる', async (t) => {
  const c = await coreSandbox(t)
  c.fake(path.join(c.crate, 'target', 'release'), 'crate')
  const used = c.fake(path.join(c.d, 'bin'), 'path', { exit: 3 })
  process.env.PATH = path.dirname(used)
  const res = c.check()
  assert.deepEqual(c.called(), ['path'])
  assert.ok(res.problems.some((p) => p.includes(used)), res.problems.join('\n'))
})

// ---------------- 検証を妨げる構造（#409） ----------------
const gapOf = (handling, over = {}) => ({
  code: 'effects_mixed', layer: 'impl', source: { target_id: 't2', file: 'U2.md', span: 'L2-L2' },
  detail: '返金の判断と外部の呼び出しが混ざる', improvement: '判断を純粋な関数に分ける', handling: { kind: handling, reason: '扱いの理由' }, ...over,
})
const SPEC_GAP = gapOf('blocked', { code: 'invariant_missing', layer: 'spec', source: { target_id: 't1', file: 'spec.md', span: 'L3-L3' }, improvement: '返金の上限を不変条件に書く' })
const names = (g) => (p) => [g.layer, g.source.file, g.source.span, g.improvement].every((x) => p.includes(x))
const mentions = (res, g) => res.problems.some((p) => p.includes(g.improvement))

test('#409 止まった run の証拠（計画も結果も無い）でも、対象の性質の blocked の gap ごとに層・箇所・改善案が出る', async (t) => {
  const c = await coreSandbox(t)
  process.env.FORMAL_METHOD_CORE_BIN = c.fake(path.join(c.d, 'env'), 'env')
  const out = path.join(c.d, 'evidence', 'out')
  mkdirSync(out)
  const put = (kind, payload) => writeFileSync(path.join(out, `${kind}.json`), JSON.stringify({ meta: { schema_version: '1', contract_kind: kind, run_id: 'run-1', input_digests: [], created_at: '2026-12-25T00:00:00Z' }, payload }))
  put('manifest', { targets: [], document_rules_digest: `sha256:${'0'.repeat(64)}` })
  const diagnose = (p1, p2) => put('inventory', {
    elements: [], external_dependencies: [], questions: [], scanned: [],
    properties: ['p1', 'p2'].map((id) => ({ id, source_ids: ['e1'], statement: '性質', formalizable: true, nonformal_reason: null })),
    verifiability: [{ property_id: 'p2', gaps: p2 }, { property_id: 'p1', gaps: p1 }],
  })
  const blocked = gapOf('blocked')
  diagnose([blocked, SPEC_GAP], [])
  const res = c.check()
  assert.ok(res.problems.some((p) => p.includes('証拠の連鎖が揃わない')), res.problems.join('\n'))
  for (const g of [blocked, SPEC_GAP]) assert.ok(res.problems.some(names(g)), res.problems.join('\n'))
  // 扱える gap と、別の性質の gap は、この性質の証拠の問題にしない。
  for (const [p1, p2] of [[[gapOf('split')], []], [[gapOf('method')], []], [[], [blocked]]]) {
    diagnose(p1, p2)
    const quiet = c.check()
    assert.ok(!mentions(quiet, blocked), quiet.problems.join('\n'))
  }
})

test('#409 最後まで揃った証拠でも、対象の性質が blocked なら層・箇所・改善案が出る', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  assert.deepEqual(e.check().problems, [])
  const blocked = gapOf('blocked')
  editJson(path.join(e.st, 'out', 'inventory.json'), (j) => { j.payload.verifiability = [{ property_id: 'p1', gaps: [blocked] }] })
  const res = e.check()
  assert.ok(res.problems.some(names(blocked)), res.problems.join('\n'))
})

// ---------------- 計画の規則（core の check-plan の selection-count・adapter-mismatch・missing-sanity） ----------------
const NO_SANITY = /前提の充足（sanity）の検査が無い/
const TAKEOVER = /adapter.*取り違え/
const count = (n) => (p) => /selection/.test(p) && new RegExp(`(?<![\\w.])${n}(?![\\w.])`).test(p)
const PLAN_CASES = [
  { name: 'selection も sanity も無く、検査に adapter の欄が無い（既定の z3）', edit: (P) => { P.selection = []; P.sanity = []; for (const c of P.checks) delete c.adapter }, selection: count(0), sanity: true },
  { name: '選んだ道具が検査の z3 と違い、sanity が無い', edit: (P) => { P.selection[0].chosen.tool = 'tlc'; P.sanity = [] }, selection: (p) => /selection/.test(p) && /tlc/.test(p) && /z3/.test(p), sanity: true },
  { name: '選んだ道具が違い、検査と sanity に adapter の欄が無い（既定の z3）', edit: (P) => { P.selection[0].chosen.tool = 'tlc'; for (const c of [...P.checks, ...P.sanity]) delete c.adapter }, selection: (p) => /selection/.test(p) && /tlc/.test(p) && /z3/.test(p), sanity: false },
  { name: '同じ性質の selection が 2 件', edit: (P) => { P.selection.push(structuredClone(P.selection[0])) }, selection: count(2), sanity: false },
]
for (const c of PLAN_CASES) {
  test(`#460 計画の規則: ${c.name}`, (t) => {
    const skip = tools(); if (skip) return t.skip(skip)
    const e = make(t)
    editJson(path.join(e.st, 'out', 'plan.json'), (j) => c.edit(j.payload))
    const res = e.check()
    // 契約の鮮度の問題（core の status の写し）は、この規則の証拠に数えない。
    const own = res.problems.filter((p) => !p.startsWith('契約 '))
    assert.ok(own.some(c.selection), res.problems.join('\n'))
    assert.equal(own.some((p) => NO_SANITY.test(p)), c.sanity, res.problems.join('\n'))
    // 検査の実効 adapter は z3 のままで記録と一致する（選んだ道具から推さない）。
    assert.ok(!own.some((p) => TAKEOVER.test(p)), res.problems.join('\n'))
  })
}

test('#460 計画の規則: 検査が z3 以外で selection と一致すれば、sanity が無くても sanity と selection の問題を出さない', (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t)
  editJson(path.join(e.st, 'out', 'plan.json'), ({ payload: P }) => { P.selection[0].chosen.tool = 'tlc'; for (const c of P.checks) c.adapter = 'tlc'; P.sanity = [] })
  const own = e.check().problems.filter((p) => !p.startsWith('契約 '))
  // 記録は z3 のままなので取り違えは出る（計画の adapter の書き換えが照合に届いている）。
  assert.ok(own.some((p) => TAKEOVER.test(p)), own.join('\n'))
  assert.ok(!own.some((p) => NO_SANITY.test(p) || /selection/.test(p)), own.join('\n'))
})

test("#460 計画の規則: expected を 'sat' にして反例を成功と記録させた証拠と、expected の省略を拒む", (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t, { idempotent: false, expected: 'sat' })
  // 二重返金の反例（sat）が、検査の記録・result まで成功として揃っている。
  assert.match(e.r.rawOutput, /^sat\b/m)
  assert.equal(e.r.propExec.verdict, '成功')
  assert.equal(e.r.aggregate.status, '完了')
  const bad = (p) => /expected/.test(p) && p.includes(e.r.propExec.check_id)
  const { problems } = e.check()
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.ok(bad(problems[0]), problems[0])
  editJson(path.join(e.st, 'out', 'plan.json'), (j) => { for (const c of j.payload.checks) delete c.expected })
  const omitted = e.check().problems.filter((p) => !p.startsWith('契約 '))
  assert.ok(omitted.some(bad), omitted.join('\n'))
})

// ---------------- 出典の範囲（見出しの項目は本文、箇条書きは宣言行だけ） ----------------
const B1 = '同じ要求の外部の返金は 1 回まで'
const B2 = '受付は要求ごとに 1 件だけ記録する'
const HEADED_LF = ['# 返金の仕様', '', '### SP-PAY-001 [不変条件] 返金の回数', '', B1, '', '### SP-PAY-002 [不変条件] 受付', '', B2, ''].join('\n')
const lineOf = (spec, text) => spec.split('\n').findIndex((l) => l.includes(text)) + 1
const cite = (id) => new RegExp(`出典が仕様 ${id} の行でない`)

for (const [name, HEADED] of [['LF', HEADED_LF], ['CRLF', HEADED_LF.replaceAll('\n', '\r\n')]]) test(`#460 出典: 見出しの項目は本文だけを出典にした証拠で通り、隣の項目の本文では通らない（${name}）`, (t) => {
  const skip = tools(); if (skip) return t.skip(skip)
  const e = make(t, { spec: HEADED, quote: B1 })
  const first = { specId: 'SP-PAY-001', specLine: lineOf(HEADED, 'SP-PAY-001') }
  const second = { specId: 'SP-PAY-002', specLine: lineOf(HEADED, 'SP-PAY-002') }
  assert.deepEqual(e.check(first).problems, [])
  assert.ok(has(e.check(second), cite('SP-PAY-002')))
  const e2 = make(t, { spec: HEADED, quote: B2 })
  assert.deepEqual(e2.check(second).problems, [])
  assert.ok(has(e2.check(first), cite('SP-PAY-001')))
  // 本文から次の見出しへはみ出す span は、項目の範囲に丸ごと収まらない。
  editJson(path.join(e.st, 'out', 'inventory.json'), (j) => { j.payload.elements[0].source.span = `L${lineOf(HEADED, B1)}-L${second.specLine}` })
  assert.ok(has(e.check(first), cite('SP-PAY-001')))
})

const OUTSIDE = [
  { name: '見出しの項目の後の印付きの箇条書き', spec: `### RF-1 [不変条件] 返金\n\n本文\n- RF-2 [不変条件] ${B2}\n`, quote: B2 },
  { name: '見出しの項目の後の印の無い下位の見出しの本文', spec: `### RF-1 [不変条件] 返金\n\n本文\n\n#### 補足\n\n${B2}\n`, quote: B2 },
  { name: 'コードフェンスの中の # の行の後ろの本文', spec: `### RF-1 [不変条件] 返金\n\n\`\`\`sh\n# 例\n\`\`\`\n${B1}\n`, quote: B1 },
  { name: '箇条書きの中のコードフェンスの後の、印の無い見出しの本文', spec: `### RF-1 [不変条件] 返金\n\n- \`\`\`sh\n  refund\n  \`\`\`\n\n### 補足\n\n${B2}\n`, quote: B2 },
  { name: 'CRLF の空の見出しの後', spec: `### RF-1 [不変条件] 返金\r\n\r\n本文\r\n####\r\n${B2}\r\n`, quote: B2 },
  { name: '箇条書きの宣言の次の行', spec: `- RF-1 [不変条件] 返金\n  ${B1}\n`, quote: B1 },
  { name: '行頭の宣言の次の行', spec: `RF-1 [不変条件] 返金\n${B1}\n`, quote: B1 },
]
for (const c of OUTSIDE) {
  test(`#460 出典: 項目の範囲の外を拒む（${c.name}）`, (t) => {
    const skip = tools(); if (skip) return t.skip(skip)
    const res = make(t, { spec: c.spec, quote: c.quote }).check({ specLine: 1 })
    assert.deepEqual(res.problems, ['性質 p1 の出典が仕様 RF-1 の行でない'])
  })
}
