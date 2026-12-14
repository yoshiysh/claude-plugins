// usage.mjs（旧 prd-spec の usage.py の移し先）の契約: 母集団・ターン・時間・agent と run ごとの行・倍率・audit の指摘の件数。
// 倍率はテスト用の合成の値で、実際の料金表の値ではない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { main, summarize } from './usage.mjs'
import { auditStatusFixture, makeState } from './test-harness.mjs'

const run = (...argv) => { const r = main(argv); return { code: r.code, ...r.output } }

function line(ts, mid = null, usage = null, text = '', model = 'opus') {
  const d = { type: usage ? 'assistant' : 'user', timestamp: ts, message: { content: text } }
  if (usage) Object.assign(d.message, { id: mid, model, usage })
  return JSON.stringify(d)
}
function writeLines(dir, name, lines) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), lines.join('\n'))
}

const U = { input_tokens: 1, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 10 }

// 母集団の基本形: a と b は stateDir を参照する、other は別の案件、empty は応答が無い。
function basic(t, contracts = {}) {
  const { d, state } = makeState(t, contracts)
  const tr = path.join(d, 'tr')
  writeLines(tr, 'agent-a.jsonl', [
    line('2026-01-01T00:00:00Z', null, null, `Read ${state}/input.md`),
    line('2026-01-01T00:00:10Z', 'm1', U),
    line('2026-01-01T00:00:10Z', 'm1', { ...U, output_tokens: 30 }),
    line('2026-01-01T00:01:00Z', 'm2', U),
  ])
  writeLines(tr, 'agent-b.jsonl', [line('2026-01-01T00:00:30Z', null, null, `${state}/flow.json`), line('2026-01-01T00:02:00Z', 'm3', U)])
  writeLines(tr, 'agent-other.jsonl', [line('2026-01-01T00:00:00Z', null, null, '/elsewhere/W2/input.md'), line('2026-01-01T00:00:05Z', 'm9', U)])
  writeLines(tr, 'agent-empty.jsonl', [line('2026-01-01T00:00:00Z', null, null, `${state}/input.md`)])
  return { d, state, tr }
}

test('母集団: 空の transcript と別の案件を理由つきで除き、state は絶対パス（末尾 / なし）', (t) => {
  const { state, tr } = basic(t)
  const s = summarize({ state: `${state}/`, paths: [tr], weights: null })
  assert.equal(s.state, state)
  assert.equal(s.agents, 2)
  assert.deepEqual(s.excluded.map((e) => [e.file, e.reason]).sort(), [['agent-empty.jsonl', 'empty'], ['agent-other.jsonl', 'other_case']])
  assert.equal(Object.hasOwn(s, 'workspace'), false)
})

test('同じ message id は 1 ターンに数え、欄ごとに最大値を取る', (t) => {
  const { state, tr } = basic(t)
  const s = summarize({ state, paths: [tr], weights: null })
  const a = s.per_agent.find((r) => r.file === 'agent-a.jsonl')
  assert.equal(a.turns, 2)
  assert.equal(a.output, 40)
  assert.equal(a.first_turn_input, 1101)
  assert.equal(s.total.input_all, 3 * 1101)
})

test('busy_seconds は区間の和集合で、待ちを数えない', (t) => {
  const { state, tr } = basic(t)
  const s = summarize({ state, paths: [tr], weights: null })
  // a: 0〜60 秒、b: 30〜120 秒 → 和集合は 0〜120 秒
  assert.equal(s.busy_seconds, 120)
  assert.equal(s.span_seconds, 120)
})

function split(i, read, c5, c1, out, total = null) {
  const u = { input_tokens: i, cache_read_input_tokens: read, cache_creation_input_tokens: total === null ? c5 + c1 : total, output_tokens: out }
  if (c5 !== null) u.cache_creation = { ephemeral_5m_input_tokens: c5, ephemeral_1h_input_tokens: c1 }
  return u
}

const W = { opus: [2.0, 3.0, 7.0], haiku: [0.5, 1.5, 4.0] }

// prompt cache の形: wf_ の Run が 2 つ（agent に meta の label あり）、外に haiku の solo が 1 本。
function cache(t) {
  const { d, state } = makeState(t)
  const tr = path.join(d, 'subagents')
  const runs = {
    wf_run1: [['a1', 'resolver:3', '2026-01-01T00:00:00Z', [split(2, 0, 60000, 0, 5), split(1, 60000, 500, 0, 7)]]],
    wf_run2: [
      ['b1', 'resolver:3a', '2026-01-01T01:00:00Z', [split(2, 40000, 20000, 100, 3)]],
      ['b2', 'verifier:3av', '2026-01-01T01:00:05Z', [split(2, 0, null, null, 4, 900), split(1, 900, 30, 20, 1, 80)]],
    ],
  }
  for (const [name, agents] of Object.entries(runs)) {
    const dir = path.join(tr, 'workflows', name)
    for (const [aid, label, ts, turns] of agents) {
      writeLines(dir, `agent-${aid}.jsonl`, [line(ts, null, null, `Read ${state}/input.md`), ...turns.map((u, i) => line(ts, `${aid}-m${i}`, u))])
      writeFileSync(path.join(dir, `agent-${aid}.meta.json`), JSON.stringify({ description: label }))
    }
  }
  writeLines(tr, 'agent-solo.jsonl', [line('2026-01-01T02:00:00Z', null, null, state), line('2026-01-01T02:00:01Z', 's1', split(1, 20, 0, 10, 1), '', 'haiku')])
  return { d, state, tr }
}
const agent = (s, label) => s.per_agent.find((r) => r.label === label)

test('agent ごとに label・run・5 分と 1 時間の内訳を出し、meta も wf_ も無ければ null', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: null })
  const a = agent(s, 'resolver:3')
  assert.deepEqual([a.run, a.cache_creation, a.cache_creation_5m, a.cache_creation_1h, a.cache_creation_unsplit], ['wf_run1', 60500, 60500, 0, 0])
  const solo = s.per_agent.find((r) => r.file === 'agent-solo.jsonl')
  assert.deepEqual([solo.label, solo.run, solo.cache_creation_1h], [null, null, 10])
})

test('最初のターンを同じ欄で分ける', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: null })
  assert.deepEqual(agent(s, 'resolver:3').first_turn, { input: 2, cache_read: 0, cache_creation: 60000, cache_creation_5m: 60000, cache_creation_1h: 0, cache_creation_unsplit: 0, output: 5 })
  assert.equal(agent(s, 'resolver:3a').first_turn.cache_read, 40000)
})

test('内訳が無いか足りない分は unsplit に出し、5 分にも 1 時間にも寄せない', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: null })
  const v = agent(s, 'verifier:3av')
  assert.equal(v.first_turn.cache_creation_unsplit, 900)
  assert.deepEqual([v.cache_creation, v.cache_creation_5m, v.cache_creation_1h, v.cache_creation_unsplit], [980, 30, 20, 930])
  const tot = s.total
  assert.equal(tot.cache_creation, tot.cache_creation_5m + tot.cache_creation_1h + tot.cache_creation_unsplit)
})

test('run ごとの合計と最初の agent（最初の行の時刻の順）', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: null })
  assert.deepEqual(s.per_run.map((r) => r.run), ['wf_run1', 'wf_run2', null])
  const r2 = s.per_run[1]
  assert.deepEqual([r2.agents, r2.turns, r2.cache_read, r2.cache_creation_5m, r2.cache_creation_1h], [2, 3, 40900, 20030, 120])
  assert.deepEqual([r2.first_agent.label, r2.first_agent.first_turn.cache_creation_1h], ['resolver:3a', 100])
  assert.equal(s.per_run.reduce((n, r) => n + r.cache_read, 0), s.total.cache_read)
})

test('倍率を渡さなければ重みの欄を出さない', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: null })
  assert.equal(Object.hasOwn(s.total, 'weighted_input'), false)
  assert.equal(Object.hasOwn(s, 'weights'), false)
  assert.deepEqual([...s.per_agent, ...s.per_run, ...Object.values(s.by_model)].filter((r) => Object.hasOwn(r, 'weighted_input')), [])
})

test('倍率を渡すと通常の入力に換算し、unsplit があれば null', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: W })
  const a = agent(s, 'resolver:3')
  assert.equal(a.weighted_input, 3 + 60000 * 2.0 + 60500 * 3.0)
  assert.equal(a.first_turn.weighted_input, 2 + 60000 * 3.0)
  assert.equal(agent(s, 'resolver:3a').weighted_input, 2 + 40000 * 2.0 + 20000 * 3.0 + 100 * 7.0)
  assert.equal(agent(s, 'verifier:3av').weighted_input, null)
  assert.equal(s.per_run[1].first_agent.first_turn.weighted_input, 2 + 40000 * 2.0 + 20000 * 3.0 + 100 * 7.0)
})

test('倍率は model ごとに当て、model をまたぐ合計には付けない', (t) => {
  const { state, tr } = cache(t)
  const s = summarize({ state, paths: [tr], weights: W })
  const solo = s.per_agent.find((r) => r.file === 'agent-solo.jsonl')
  assert.deepEqual([solo.model, solo.weighted_input], ['haiku', 1 + 20 * 0.5 + 10 * 4.0])
  assert.equal(solo.first_turn.weighted_input, 1 + 20 * 0.5 + 10 * 4.0)
  assert.equal(s.by_model.haiku.weighted_input, 1 + 20 * 0.5 + 10 * 4.0)
  assert.equal(s.by_model.opus.weighted_input, null)
  assert.equal(s.by_model.opus.turns + s.by_model.haiku.turns, s.total.turns)
  assert.equal(Object.hasOwn(s.total, 'weighted_input'), false)
  assert.deepEqual(s.per_run.filter((r) => Object.hasOwn(r, 'weighted_input')), [])
  assert.deepEqual(s.weights.haiku, { cache_read: 0.5, cache_creation_5m: 1.5, cache_creation_1h: 4.0 })
})

test('倍率の無い model が母集団にあれば例外', (t) => {
  const { state, tr } = cache(t)
  assert.throws(() => summarize({ state, paths: [tr], weights: { opus: W.opus } }), /haiku/)
})

test('1 本の中で model が変わった agent は model を null にし、重みを付けない（最初のターンはその model の倍率）', (t) => {
  const { state, tr } = cache(t)
  writeLines(tr, 'agent-mix.jsonl', [
    line('2026-01-01T03:00:00Z', null, null, state),
    line('2026-01-01T03:00:01Z', 'x1', split(1, 0, 10, 0, 1), '', 'haiku'),
    line('2026-01-01T03:00:02Z', 'x2', split(1, 0, 10, 0, 1), '', 'opus'),
  ])
  const s = summarize({ state, paths: [tr], weights: W })
  const mix = s.per_agent.find((r) => r.file === 'agent-mix.jsonl')
  assert.deepEqual([mix.model, mix.mixed_models, mix.weighted_input], [null, ['haiku', 'opus'], null])
  assert.equal(mix.first_turn.weighted_input, 1 + 10 * 1.5)
  assert.equal(s.by_model.haiku.turns, 2)
})

test('CLI: 出力は summarize の結果（run と agent の行）、位置引数は transcript のディレクトリ', (t) => {
  const { state, tr } = cache(t)
  const r = run('--state', state, tr)
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.state, state)
  assert.deepEqual([r.per_run[1].run, r.per_run[1].agents, r.per_run[1].first_agent.label], ['wf_run2', 2, 'resolver:3a'])
  assert.ok(r.per_agent.some((x) => x.run === 'wf_run1' && x.label === 'resolver:3'))
  assert.equal(r.by_model.haiku.turns, 1)
})

test('CLI: 位置引数に transcript のファイルを渡せる', (t) => {
  const { state, tr } = cache(t)
  const r = run('--state', state, path.join(tr, 'agent-solo.jsonl'))
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.agents, 1)
})

test('CLI: --weights を model ごとに繰り返し、使わない model の倍率があってもよい', (t) => {
  const { state, tr } = cache(t)
  const r = run('--state', state, '--weights', 'opus=2,3,7', '--weights', 'haiku=0.5,1.5,4', '--weights', 'unused=1,1,1', tr)
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.by_model.haiku.weighted_input, 51)
  assert.deepEqual(r.weights.haiku, { cache_read: 0.5, cache_creation_5m: 1.5, cache_creation_1h: 4 })
})

// code 0 になる倍率の組（BASE）に、欠陥を 1 つだけ足す。
const BASE = ['--weights', 'opus=2,3,7', '--weights', 'haiku=1,1,1']
test('CLI: 負例の土台（母集団の model の倍率が揃う）は code 0', (t) => {
  const { state, tr } = cache(t)
  assert.equal(run('--state', state, ...BASE, tr).code, 0)
})

const BAD_CLI = [
  ...['2,3,4', '=2,3,4', 'x=2,3', 'x=a,b,c', 'x=2,-1,3', 'x=nan,1,1', 'x=1,inf,1', 'x=1,1,-inf'].map((bad) => [`--weights の形が不正（${bad}）`, [...BASE, '--weights', bad]]),
  ['--weights の model が重複', [...BASE, '--weights', 'opus=2,3,7']],
  ['倍率の無い model が母集団にある', ['--weights', 'opus=2,3,7']],
  ['知らない引数', [...BASE, '--bogus', 'x']],
  ['--weights の値が欠ける', [...BASE, '--weights']],
]
for (const [name, args] of BAD_CLI) {
  test(`CLI: ${name}なら code 2`, (t) => {
    const { state, tr } = cache(t)
    // 値の欠けを末尾で作るため、transcript のディレクトリを先に置く。
    const r = run('--state', state, tr, ...args)
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.equal(r.ok, false)
  })
}

test('CLI: --state の値が欠ければ code 2', (t) => {
  cache(t)
  const r = run('--state')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
})

const FINDING = {
  id: 'F1', ids: ['F1'], verdict: 'keep', claim: 'c', quote: 'q', layer: '設計', obligation: null, severity: 'HIGH', confidence: 'high', origin: 'file', provenance: null,
  claim_kind: 'doc_mismatch', evidence_level: 1, paths: ['src/app.mjs'], groups: [], unverified: false, restored: false, dropped: false,
}
const finding = (id, layer) => ({ ...FINDING, id, ids: [id], layer })

test('findings: audit の status ごとに phase・confirmed の件数・layer ごとの件数・verdict_counts・saturation を file 名の順に並べる', (t) => {
  const verdicts = [{ verdict: 'keep', count: 2 }, { verdict: 'drop', count: 1 }]
  const sat = [{ cycle: 1, confirmed: 2, groups: 1 }, { cycle: 2, confirmed: 2, groups: 1 }]
  const { state, tr } = basic(t, {
    audits: [
      auditStatusFixture({ phase: 'impl', confirmed: [finding('F3', '実装'), finding('F4', '実装'), finding('F5', '設計')] }),
      auditStatusFixture({ phase: 'design', confirmed: [finding('F1', '設計'), finding('F2', null)], verdict_counts: verdicts, saturation: sat }),
    ],
  })
  const s = summarize({ state, paths: [tr], weights: null })
  assert.deepEqual(s.findings, [
    { phase: 'design', confirmed: 2, layers: { 設計: 1, '(none)': 1 }, verdict_counts: verdicts, saturation: sat },
    { phase: 'impl', confirmed: 3, layers: { 実装: 2, 設計: 1 }, verdict_counts: [], saturation: [] },
  ])
})

test('findings: audit の status が無ければ []', (t) => {
  const { state, tr } = basic(t)
  assert.deepEqual(summarize({ state, paths: [tr], weights: null }).findings, [])
})

test('stateDir が無ければ summarize は例外、CLI は code 2（--state の書き損じを黙って 0 件にしない）', (t) => {
  const { d, tr } = basic(t)
  const missing = path.join(d, 'no-such-state')
  assert.throws(() => summarize({ state: missing, paths: [tr], weights: null }))
  const r = run('--state', missing, tr)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.ok, false)
})

test('schema に合わない AUDIT_STATUS があれば summarize は例外、CLI は code 2', (t) => {
  const { state, tr } = basic(t, { audits: [{ ...auditStatusFixture({ phase: 'impl' }), saturation: 'x' }] })
  assert.throws(() => summarize({ state, paths: [tr], weights: null }))
  const r = run('--state', state, tr)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.ok, false)
})

test('母集団: 接頭辞を共有する兄弟の stateDir だけを参照する transcript は other_case', (t) => {
  const { state, tr } = basic(t)
  writeLines(tr, 'agent-s0.jsonl', [line('2026-01-01T00:00:00Z', null, null, `${state}0/input.md`), line('2026-01-01T00:00:05Z', 'n1', U)])
  writeLines(tr, 'agent-old.jsonl', [line('2026-01-01T00:00:00Z', null, null, `${state}-old/input.md`), line('2026-01-01T00:00:05Z', 'n2', U)])
  writeLines(tr, 'agent-ext.jsonl', [line('2026-01-01T00:00:00Z', null, null, `${state}.bak/input.md`), line('2026-01-01T00:00:05Z', 'n3', U)])
  writeLines(tr, 'agent-dot.jsonl', [line('2026-01-01T00:00:00Z', null, null, `see ${state}.`), line('2026-01-01T00:00:05Z', 'n4', U)])
  const s = summarize({ state, paths: [tr], weights: null })
  const reasons = Object.fromEntries(s.excluded.map((e) => [e.file, e.reason]))
  assert.equal(reasons['agent-s0.jsonl'], 'other_case')
  assert.equal(reasons['agent-old.jsonl'], 'other_case')
  assert.equal(reasons['agent-ext.jsonl'], 'other_case')
  assert.equal(reasons['agent-dot.jsonl'], undefined)
  assert.equal(s.agents, 3)
})

test('存在しない transcript のパスは summarize が例外、CLI は code 2', (t) => {
  const { d, state } = basic(t)
  const missing = path.join(d, 'no-such-transcript.jsonl')
  assert.throws(() => summarize({ state, paths: [missing], weights: null }), /存在しない/)
  const r = run('--state', state, missing)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.ok, false)
})
