// P5 の結合: PRD の段は flow を通らない（loom の playbook の prd は designer が triage・settle だけ）。本物の CLI の連鎖
// triage（段 prd）→ settle（init〜complete、FLOW 無し）→ draft（--repo --stage prd、writer・ingest・mark-audited・put）を流し、
// 仕様の段の settle は FLOW を要し続けること、仕様の段から PRD へ戻したとき古い FLOW を読まないことを確かめる。
// 前段の契約と probe の答えを持ち主の台帳に置くので tests/ に置く（INV-1）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KIND, openLedger, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { domainAspects } from '../plugins/loom/skills/triage/scripts/triage-core.mjs'
import { seedProbeAnswer } from './helpers/settle-seed.mjs'
import { baseFlow } from '../plugins/loom/skills/flow/scripts/flow-fixture.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = (s) => path.join(ROOT, `plugins/loom/skills/${s}/scripts/${s}-cli.mjs`)
const ASPECTS = domainAspects(readFileSync(path.join(ROOT, 'plugins/loom/references/doc-principles/domain-check.md'), 'utf8'))
const cli = (skill) => (...args) => {
  const r = spawnSync(process.execPath, [CLI(skill), ...args], { encoding: 'utf8' })
  return { code: r.status, err: r.stderr + r.stdout, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null }
}
const triage = cli('triage')
const settle = cli('settle')
const draft = cli('draft')
const ok = (r) => {
  assert.equal(r.code, 0, r.err)
  return r.json
}

const GOAL = {
  schema: 1, text: '認証の要求文書を書く', version: 'gv1',
  goal: [{ id: 'G1', text: '認証の要求が決まる', cites: [{ source: 'request', quote: '依頼' }] }],
  criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
}
const REQ = '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n'
const META = { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: 'ログイン' }] }
const decisions = [{ id: 'D-001', topic: 'docs', value: '要求文書を 1 つ', why: '小さい案件', source: 'input', quote: '依頼' }]
// fixedKeys: 照らす先の固定の文書（intake の規約どおり plan.docs に fixed: true で入れ、単位には入れない）。
const planOf = (key, fixedKeys = []) => ({
  targets: [key.split('/')[0]],
  docs: [{ key, concern: '認証', covers: [], fixed: false }, ...fixedKeys.map((k) => ({ key: k, concern: '認証', covers: [], fixed: true }))],
  units: [{ id: 'U-1', docs: [key], depends_on: [] }],
  domain: ASPECTS.map((aspect) => ({ aspect, verdict: '非該当', decision: 'D-001' })),
  required_categories: [],
  self_containment: { inline: ['本文'], reference: [] },
})

function setup(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p5-int-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ctx = { d, state: path.join(d, 'state'), repo: path.join(d, 'repo'), request: path.join(d, 'request.md') }
  mkdirSync(path.join(ctx.state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(ctx.state, 'out', 'goal', 'goal.json'), JSON.stringify(GOAL))
  mkdirSync(ctx.repo)
  writeFileSync(ctx.request, '認証の要求文書を作る。ログインを作る。\n')
  return ctx
}
const file = (ctx, name, v) => {
  const p = path.join(ctx.d, name)
  writeFileSync(p, JSON.stringify(v))
  return p
}
// 本物の triage CLI で段の plan を作る（intake の結果は plan と決定。検査は triage の ingest が当てる）。
function runTriage(ctx, stage, key, extra = [], fixedKeys = []) {
  ok(triage('init', '--state', ctx.state, '--request', ctx.request, '--stage', stage, ...extra))
  assert.equal(ok(triage('next', '--state', ctx.state)).step, 'intake')
  const g = ok(triage('ingest', '--state', ctx.state, '--result', file(ctx, `intake-${stage}.json`, { plan: planOf(key, fixedKeys), decisions, open: [] })))
  assert.equal(g.stop, 'complete', JSON.stringify(g))
}
// 本物の settle CLI を init から complete まで流す（裁定する物が無いので resolver は起きず、probe の束だけを答える）。
function runSettle(ctx) {
  ok(settle('init', '--state', ctx.state))
  for (let i = 0; i < 5; i += 1) {
    const b = ok(settle('begin', '--state', ctx.state))
    if (b.step === null) return b
    assert.equal(b.step, 'probe', JSON.stringify(b))
    const st = readContract(ctx.state, KIND.SETTLE_STATUS)
    const q = readContract(ctx.state, KIND.SETTLE_QUERY, { file: `probe-query-${st.bundle.id}.json` })
    seedProbeAnswer(ctx.state, st.bundle.id, Object.fromEntries(q.intents.map((x) => [x.id, 'pass'])), { keys: Object.fromEntries(q.intents.map((x) => [x.id, x.key])) })
    ok(settle('absorb', '--state', ctx.state))
  }
  throw new Error('settle が 5 周で止まらない')
}
// 本物の draft CLI を init から put まで流す（writer は begin の返す path に書く）。
function runDraft(ctx, stage, texts) {
  ok(draft('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', stage))
  for (let i = 0; i < 5; i += 1) {
    const b = ok(draft('begin', '--state', ctx.state))
    if (b.step !== 'writer') break
    for (const u of b.units) {
      for (const doc of u.docs) {
        mkdirSync(path.dirname(doc.path), { recursive: true })
        writeFileSync(doc.path, texts[doc.key].md)
        mkdirSync(path.dirname(doc.meta), { recursive: true })
        writeFileSync(doc.meta, JSON.stringify(texts[doc.key].meta))
      }
      ok(draft('ingest', '--state', ctx.state, '--unit', u.unit, '--result', file(ctx, `result-${u.unit}.json`, { unit: u.unit, changed_items: [], resolutions_digest: u.resolutions_digest })))
    }
  }
  ok(draft('mark-audited', '--state', ctx.state))
  return ok(draft('put', '--state', ctx.state))
}
// flow の契約を持ち主（flow の台帳）に置く（仕様の段の後に PRD へ戻したとき残る姿）。digest は今の裁定の台帳と合わない古い版。
function seedStaleFlow(ctx) {
  const F = openLedger(pathToFileURL(CLI('flow')).href, ctx.state)
  const flow = { ...baseFlow(), open: [{ id: 'O-F1', text: '古い未決', searched: 'x' }] }
  assert.ok(flow.elements.length > 0)
  F.writeContract('flow.json', flow)
  F.writeContract('status.json', {
    schema: 1, cycle: 1, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
    stopped: { stop: 'complete', reasons: ['ok'] }, flow_digest: 'x', decisions_digest: 'x', resolutions_digest: 'stale', rewritten: [], restored: false, notices: [],
    findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'done', reflected: [],
  })
}

test('PRD の段: triage → settle（FLOW 無し）→ draft --repo --stage prd → mark-audited → put が本物の CLI で通る', (t) => {
  const ctx = setup(t)
  runTriage(ctx, 'prd', 'requirements/auth')
  assert.equal(readContract(ctx.state, KIND.FLOW), null)
  const s = runSettle(ctx)
  assert.equal(s.stop, 'complete', JSON.stringify(s))
  // settle の項目に flow の要素は無い（決定だけ）。
  assert.ok(readContract(ctx.state, KIND.SETTLE_STATUS).items.every((x) => x.kind !== 'element'))
  const p = runDraft(ctx, 'prd', { 'requirements/auth': { md: REQ, meta: META } })
  assert.ok(p.saved_digest, JSON.stringify(p))
  assert.equal(readFileSync(path.join(ctx.repo, 'docs/requirements/auth.md'), 'utf8'), REQ)
  assert.ok(existsSync(path.join(ctx.repo, 'docs/requirements/INDEX.md')))
  // 同じ stateDir での流し直し（init の繰り返し）も止まらない。
  ok(draft('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'prd'))
  ok(settle('init', '--state', ctx.state))
})

test('PRD の段: 固定の要求文書（triage --fixed requirements/…）を持つ plan でも、settle と draft は FLOW 無しで通る', (t) => {
  const ctx = setup(t)
  const base = path.join(ctx.repo, 'docs/requirements/base.md')
  mkdirSync(path.dirname(base), { recursive: true })
  writeFileSync(base, '# 基盤の要求\n')
  runTriage(ctx, 'prd', 'requirements/auth', ['--fixed', `requirements/base=${base}`], ['requirements/base'])
  assert.equal(runSettle(ctx).stop, 'complete')
  const p = runDraft(ctx, 'prd', { 'requirements/auth': { md: REQ, meta: META } })
  assert.ok(p.saved_digest, JSON.stringify(p))
  assert.equal(readContract(ctx.state, KIND.FLOW), null)
  assert.equal(readFileSync(base, 'utf8'), '# 基盤の要求\n')
})

test('仕様の段の settle と draft は FLOW を要し続ける（PRD の後に spec の plan へ進むと flow が先）', (t) => {
  const ctx = setup(t)
  runTriage(ctx, 'prd', 'requirements/auth')
  runSettle(ctx)
  runDraft(ctx, 'prd', { 'requirements/auth': { md: REQ, meta: META } })
  runTriage(ctx, 'spec', 'specifications/auth', ['--fixed', `requirements/auth=${path.join(ctx.repo, 'docs/requirements/auth.md')}`])
  const s = settle('init', '--state', ctx.state)
  assert.equal(s.code, 2)
  assert.match(s.err, /flow が complete でない/)
  const d = draft('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'spec')
  assert.equal(d.code, 2)
  assert.match(d.err, /FLOW|flow/)
})

test('仕様の段から PRD へ戻したとき、残った古い FLOW（要素・未決・digest の違う FLOW_STATUS）を settle と draft は読まない', (t) => {
  const ctx = setup(t)
  seedStaleFlow(ctx)
  // 残った FLOW_STATUS が壊れていても、PRD の段は読まないので止まらない。
  const flowStatus = path.join(ctx.state, 'out', 'flow', 'status.json')
  writeFileSync(flowStatus, '{ 壊れた')
  assert.throws(() => readContract(ctx.state, KIND.FLOW_STATUS))
  runTriage(ctx, 'prd', 'requirements/auth')
  const s = runSettle(ctx)
  assert.equal(s.stop, 'complete', JSON.stringify(s))
  assert.ok(readContract(ctx.state, KIND.SETTLE_STATUS).items.every((x) => x.kind !== 'element'))
  const p = runDraft(ctx, 'prd', { 'requirements/auth': { md: REQ, meta: META } })
  assert.ok(p.saved_digest, JSON.stringify(p))
  seedStaleFlow(ctx)
  // 同じ FLOW のまま spec の plan にすると、settle は FLOW を読む（flow の未決を裁定に回す）。draft は flow の数えた裁定の版を照らす。
  runTriage(ctx, 'spec', 'specifications/auth', ['--fixed', `requirements/auth=${path.join(ctx.repo, 'docs/requirements/auth.md')}`])
  ok(settle('init', '--state', ctx.state))
  assert.deepEqual(ok(settle('begin', '--state', ctx.state)).topics.map((x) => x.id), ['O-F1'])
  const d = draft('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'spec')
  assert.equal(d.code, 2)
})

const flow = cli('flow')
const SPEC = [
  '# 認証の仕様', '', '## 状態', '', '```mermaid', 'stateDiagram-v2', '    [*] --> 待機', '    待機 --> 認証中 : 送信', '    認証中 --> 完了 : 成功', '    認証中 --> 待機 : 失敗', '    完了 --> [*]', '```', '',
  '## 仕様項目', '', '#### SP-AUTH-001 ログイン', '', 'システムは利用者を認証する。', '',
].join('\n')
const SPEC_META = { tbd: [], trace: [{ item_id: 'SP-AUTH-001', kind: 'input', quote: 'ログイン' }] }
// 本物の flow CLI を init から complete まで流す（flowFramer は決まった FLOW を返す）。
function runFlow(ctx) {
  ok(flow('init', '--state', ctx.state))
  const b = ok(flow('begin', '--state', ctx.state))
  assert.equal(b.step, 'flowFramer', JSON.stringify(b))
  // fixture の決定の出典（D-1）を、この run の triage が記録した決定の ID に合わせる。
  const f = JSON.parse(JSON.stringify(baseFlow()).replaceAll('"D-1"', '"D-001"'))
  writeFileSync(b.result, JSON.stringify({ kinds: f.kinds, closure: f.closure, elements: f.elements, open: f.open }))
  const c = ok(flow('check', '--state', ctx.state, '--result', b.result))
  assert.equal(c.stop, 'complete', JSON.stringify(c))
}

test('PRD から仕様まで: 同じ stateDir で triage --fixed → flow → settle → draft --repo --stage spec → mark-audited → put が通り、両方の文書が残る', (t) => {
  const ctx = setup(t)
  runTriage(ctx, 'prd', 'requirements/auth')
  runSettle(ctx)
  runDraft(ctx, 'prd', { 'requirements/auth': { md: REQ, meta: META } })
  const reqPath = path.join(ctx.repo, 'docs/requirements/auth.md')
  runTriage(ctx, 'spec', 'specifications/auth', ['--fixed', `requirements/auth=${reqPath}`], ['requirements/auth'])
  runFlow(ctx)
  const s = runSettle(ctx)
  assert.equal(s.stop, 'complete', JSON.stringify(s))
  // 裁定の台帳が変わったので、flow の begin が静的に再計数して数えた版を今の台帳に揃える（波は起きない）。
  const r = ok(flow('begin', '--state', ctx.state))
  assert.equal(r.step, null, JSON.stringify(r))
  const p = runDraft(ctx, 'spec', { 'specifications/auth': { md: SPEC, meta: SPEC_META } })
  assert.ok(p.saved_digest, JSON.stringify(p))
  assert.equal(readFileSync(reqPath, 'utf8'), REQ)
  assert.equal(readFileSync(path.join(ctx.repo, 'docs/specifications/auth.md'), 'utf8'), SPEC)
  assert.ok(existsSync(path.join(ctx.repo, 'docs/requirements/INDEX.md')))
  assert.ok(existsSync(path.join(ctx.repo, 'docs/specifications/INDEX.md')))
})
