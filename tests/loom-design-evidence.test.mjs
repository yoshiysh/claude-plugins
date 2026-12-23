// #441: checkDesignEvidence を、本物の formal-method-core と z3 が作る二重返金防止の証拠で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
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

function make(t, opts = {}) {
  const d = mkdtempSync(path.join(tmpdir(), 'loom-ev-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ws = path.join(d, 'ws'); const st = path.join(d, 'st')
  mkdirSync(ws)
  writeFileSync(path.join(ws, 'spec.md'), SPEC)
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
