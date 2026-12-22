// #332 の受け入れ: (a) 再発を止める提案が routes 契約に載る、(b) 判断ログの誤り（mode の選び違い）が出来事として集まる。
// loom の CLI が判断を台帳の出来事と判断ログの両方に書き、retro の CLI がその出来事を集めて原因の候補にする、通しの確認。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract, readLog } from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { preventNotes } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { main as retroMain } from '../.agents/skills/retro/scripts/retro-cli.mjs'

function env(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-retro-prevent-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // loom と retro の run の記録の置き場の根を、本物のホームに書かないようテストの間だけ一時ディレクトリに向ける。
  const had = Object.hasOwn(process.env, 'LOOM_RUNS_ROOT'); const old = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(root, 'runs')
  t.after(() => { if (had) process.env.LOOM_RUNS_ROOT = old; else delete process.env.LOOM_RUNS_ROOT })
  const repo = path.join(root, 'repo'); const state = path.join(root, 'state'); const docs = path.join(root, 'docs')
  for (const d of [repo, state, docs]) mkdirSync(d, { recursive: true })
  const request = path.join(docs, 'request.md'); const goal = path.join(docs, 'goal.md')
  writeFileSync(request, '既存の機能 A の誤りを直す。\n'); writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  writeFileSync(path.join(repo, 'app.mjs'), 'export const a = 1\n')
  const units = path.join(root, 'units.json')
  writeFileSync(units, JSON.stringify([{ id: 'U1', paths: ['app.mjs'], tests: ['app.test.mjs'] }]))
  const events = path.join(root, 'events.json')
  writeFileSync(events, JSON.stringify([{ id: 'F1', gate: 'audit', kind: 'finding', text: '終了状態の返り値が仕様と異なる', layer: '実装', unit: 'U1' }]))
  return { root, repo, state, request, goal, units, events }
}
const out = (r) => { assert.equal(r.code, 0, JSON.stringify(r.output)); return r.output }

// 既存の機能の修正なのに create を選んだ（mode の選び違い）。loom が判断を記録し、retro が集める。
function loomInitCreate(e) {
  return out(loomMain(['init', '--state', e.state, '--mode', 'create', '--repo', e.repo, '--request', e.request, '--goal', e.goal]))
}

const judgment = (extra) => ({
  intent_id: 'I-p-1', key: 'k1', verdict: 'supported', summary: '既存の機能の修正なのに create を選んだ', quote: '終了状態の返り値が仕様と異なる',
  support: ['F1'], basis: ['F1'], layer: '進め方', added_findings: [], confirm: { verdict: 'agree', quote: '終了状態の返り値が仕様と異なる', reason: '妥当' }, ...extra,
})
const putAnswer = (state, file, bundle, judgments) => {
  const f = path.join(state, 'out', 'probe', file)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ schema: 1, bundle_id: bundle, judgments, undecided: [], groups: null }))
}

test('受け入れ(b): loom の mode の選択が判断ログの行と台帳の出来事の両方に残り、retro が出来事として集めて原因の候補に出す', (t) => {
  const e = env(t)
  loomInitCreate(e)

  // loom の status は decision_mode の出来事を持ち、判断ログの行はその出来事を id: で指す。
  const status = readContract(e.state, KIND.LOOM_STATUS)
  const ev = status.events.find((x) => x.kind === 'decision_mode')
  assert.ok(ev, JSON.stringify(status.events))
  assert.equal(ev.stage, 'decision')
  assert.match(ev.text, /mode=create/)
  const rows = readLog(e.state)
  const row = (rows.rows || rows).find((r) => r.kind === 'mode')
  assert.ok(row.pointers.includes(`id:${ev.id}`), JSON.stringify(row))

  const init = out(retroMain(['init', '--state', e.state, '--units', e.units, '--events', e.events, '--repo', e.repo]))
  assert.equal(init.decisions, 1)
  assert.equal(init.collected, 1, '判断は悪かった出来事に数えない')

  const n1 = out(retroMain(['next', '--state', e.state]))
  const q = readContract(e.state, KIND.RETRO_QUERY, { file: n1.query_file })
  const did = `loom:c1:${ev.id}`
  assert.equal(q.facts.find((f) => f.type === 'decision').id, did)

  putAnswer(e.state, n1.answer_file, n1.bundle_id, [judgment({ basis: ['F1', did], support: ['F1', did] })])
  const n2 = out(retroMain(['next', '--state', e.state]))
  assert.equal(n2.stop, 'complete')
  const routes = readContract(e.state, KIND.RETRO_ROUTES)
  assert.deepEqual(routes.routes.map((r) => [r.target, r.layer, r.decisions]), [['notes', '進め方', [did]]])
})

test('受け入れ(a): 再発を止める提案が routes 契約の prevent に載り、loom は当てずに報告の notes へ出す', (t) => {
  const e = env(t)
  out(retroMain(['init', '--state', e.state, '--units', e.units, '--events', e.events, '--repo', e.repo]))
  const n1 = out(retroMain(['next', '--state', e.state]))
  const prevention = { level: 'type', proposal: '終了状態を列挙型にする', evidence_event: 'F1', why_not_higher: '構造では所有者を 1 つにできない', deep_dig: false, cheap_signal: null }
  putAnswer(e.state, n1.answer_file, n1.bundle_id, [judgment({ layer: '実装', prevention })])
  assert.equal(out(retroMain(['next', '--state', e.state])).stop, 'complete')
  const routes = readContract(e.state, KIND.RETRO_ROUTES)
  assert.deepEqual(routes.routes.map((r) => r.target), ['unit_impl'])
  assert.deepEqual(routes.prevent.map((p) => [p.event_id, p.level, p.proposal, p.recurrences]), [['F1', 'type', '終了状態を列挙型にする', 0]])
  const notes = preventNotes(routes)
  assert.equal(notes.length, 1)
  assert.match(notes[0], /type.*終了状態を列挙型にする/)
  assert.deepEqual(preventNotes(null), [])
})

test('loom の CLI は判断を H.log で直に書かず decide で出来事と行を対にして書く（出来事の源を取り零さない）', () => {
  const src = readFileSync(path.join(import.meta.dirname, '..', '.agents', 'skills', 'loom', 'scripts', 'loom-cli.mjs'), 'utf8')
  assert.equal(/\bH\.log\(/.test(src), false)
  // 用途ごとの内訳を数え、判断の源が増減したら気づけるようにする。
  // mode: mode の選択・段を外す・自律判断と根拠での決定（recordJudgment, #438）
  // answer: answered() の 1 か所。本人の回答・承認・後からの訂正（cmdAnswer・cmdApprove・cmdCorrect, #438）が通る
  // dismiss: 問いの取り下げ、limit: config の更新
  const kinds = [...src.matchAll(/\bH\.decide\(L,\s*\{\s*kind:\s*'([a-z_]+)'/g)].map((m) => m[1])
  assert.equal(kinds.length, (src.match(/\bH\.decide\(/g) || []).length, 'kind を直に書かない decide 呼び出しがある')
  const count = Object.fromEntries([...new Set(kinds)].sort().map((k) => [k, kinds.filter((x) => x === k).length]))
  assert.deepEqual(count, { answer: 1, dismiss: 1, limit: 1, mode: 3 })
})
