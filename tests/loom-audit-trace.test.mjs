// #597: audit の呼び出しの記録（audit-cli.mjs trace）が、手 → 呼び出し → 起動を既存の識別で結び、消費を呼び出しの単位だけに結ぶこと。
// 本物の audit の CLI と audit-run.js を偽の役で流す（実モデルは呼ばない）。消費は偽の budget.spent() の値で決める。
// 期待値は場合の定義（下の表と各テストの assert）から決め、tests/fixtures/loom-audit-trace.json は同じ流れの記録を正規化したもの（連携側の照合用）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openLedger, readRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { frame as ledgerFrame, skillFile } from '../plugins/loom/skills/ledger/scripts/test-harness.mjs'
import { claimArgv, cli, defaultFile, defaultPlan, fakeAgent, fakeBudget, putFile, runWorkflow, setup, words } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'

const FIXTURE = new URL('./fixtures/loom-audit-trace.json', import.meta.url)
// 本文・出来事の文に入りうる印。記録に現れてはならない。
const SECRET = 'SENTINEL-7f3a-本文'
const doc = (h, c) => `# ${h}\n\n${SECRET} ${c.repeat(50)}\n`
const ONE = { 'a.md': doc('A', 'a') }
const TWO = { 'a.md': doc('A', 'a'), 'b.md': doc('B', 'b') }
const CTX = { 'ctx.md': `# C\n\n${'c'.repeat(90)}\n` }
// 文脈の線を狭め、2 つの対象を別の読み手に分ける（同じ波に 2 体が同時に起動する）。
const NARROW = { file_reader: { context_tokens: 400 }, full_reviewer: { context_tokens: 400 } }

// ---------------- 道具 ----------------
function board(t, { files = ONE, contexts = {}, roles = null, parent = null } = {}) {
  const s = setup(t, { init: false, files, contexts })
  if (parent) parent(s)
  const extra = roles ? ['--roles', putFile(s.d, 'roles.json', JSON.stringify(roles))] : []
  const r = cli(...s.initArgv, ...extra)
  assert.equal(r.code, 0, JSON.stringify(r))
  return s
}
const trace = (s) => {
  const r = cli('trace', '--state', s.state)
  assert.equal(r.code, 0, JSON.stringify(r))
  const { code: _code, ...out } = r
  return out
}
const ingest = (s, n, res, tag) => {
  const f = path.join(s.d, `wf-${n.call_id}-${tag}.json`)
  writeFileSync(f, JSON.stringify(res))
  return { f, g: cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f) }
}
const callNo = (n) => Number(n.call_id.slice(1))
// probe か停止まで、呼び出しを開いて流して閉じる。agent(n)・budget(n) は呼び出しごとに役と偽の budget を返す。
async function run(s, { agent = () => fakeAgent(), budget = () => undefined, maxCalls = 8 } = {}) {
  const seen = []
  for (let i = 0; i < maxCalls; i++) {
    const n = cli('next', '--state', s.state)
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.stop || n.step === 'probe') return { end: n, seen }
    const res = await runWorkflow(n.args, agent(n), budget(n))
    const { f, g } = ingest(s, n, res, i)
    assert.equal(g.code, 0, JSON.stringify(g))
    seen.push({ n, f })
  }
  return assert.fail(`${maxCalls} 回の呼び出しで probe か停止に届かない`)
}
// 担当を取り、mode に従って提出せずに返る役（取らない・取って返る・拒まれる結果を出して返る・落ちる）。
function misbehave(mode, prompt) {
  if (mode === 'lost') throw new Error('役が返らなかった')
  if (mode === 'not_claimed') return { notes: [] }
  const c = cli(...claimArgv(prompt))
  assert.equal(c.code, 0, JSON.stringify(c))
  if (mode === 'rejected') {
    // 拒まれる提出の後、同じ起動が同じ担当を取り直して受理される。
    const submit = (task, rep) => {
      writeFileSync(task.result_path, JSON.stringify(rep))
      const sw = words(c.submit_cmd)
      return cli(...sw.slice(sw.indexOf('submit')), '--task', task.id)
    }
    const [task] = c.tasks
    const bad = submit(task, { seen: [{ lens: 'S1', answer: 'checked', quote: `${SECRET} 本文に無い引用` }], findings: [], references: [], guarantees: [], premises: [] })
    assert.equal(bad.ok, false, `前提: 提出が拒まれない: ${JSON.stringify(bad)}`)
    const c2 = cli(...claimArgv(prompt))
    assert.deepEqual(c2.tasks.map((x) => x.id), [task.id], `前提: 拒まれた担当を取り直せない: ${JSON.stringify(c2)}`)
    assert.equal(submit(c2.tasks[0], defaultFile(c2.tasks[0])).ok, true)
  }
  return { notes: [] }
}
// 最初の読み手の起動だけを mode で振る舞わせ、ほかは偽の役のまま流す。
const firstReader = (mode) => {
  let used = false
  return () => async (prompt, opts) => {
    if (opts.phase === 'file' && !used) { used = true; return misbehave(mode, prompt) }
    return fakeAgent()(prompt, opts)
  }
}
const launchesOf = (tr, step) => tr.calls.flatMap((c) => c.launches.filter((l) => l.step === step).map((l) => ({ ...l, call: c.call_id })))
const sum = (xs) => xs.reduce((n, x) => n + x, 0)

// 記録の正規化（時刻と run ID だけを置き換える。ほかは決定的）と fixture の照合。
const normalize = (tr) => JSON.parse(JSON.stringify(tr, (k, v) => {
  if ((k === 'opened_at' || k === 'closed_at') && typeof v === 'string') return '<TIME>'
  if (k === 'run_id' && typeof v === 'string') return '<RUN_ID>'
  return v
}))
function checkFixture(name, tr) {
  const want = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const got = normalize(tr)
  if (process.env.LOOM_UPDATE_FIXTURE === '1') {
    want.traces[name] = got
    writeFileSync(FIXTURE, `${JSON.stringify(want, null, 2)}\n`)
  } else assert.deepEqual(got, want.traces[name], `fixture ${name} と違う（LOOM_UPDATE_FIXTURE=1 で書き直す）`)
}
// 本文・引用・出来事の文・黒板と repo の path を持たない。
function assertNoBody(s, tr) {
  const text = JSON.stringify(tr)
  for (const x of [SECRET, s.state, s.repo, 'a.md', 'ctx.md', '本文']) assert.ok(!text.includes(x), `記録に ${x} がある`)
}

// ---------------- 同時起動・消費の欠落・二重の取り込み ----------------
test('#597-1 同じ波に同時に起動した 2 体は別の起動の id を持ち、消費は呼び出しごとに 1 度だけ数え、起動に割らない。消費の無い呼び出しは 0 にせず分ける', async (t) => {
  const s = board(t, { files: TWO, contexts: CTX, roles: NARROW })
  // C1 は実測 0、C2 以降は budget.spent() の無い実行面（tokens null）。
  const fed = { 1: [500, 500] }
  const r = await run(s, { agent: firstReader('unsubmitted'), budget: (n) => (fed[callNo(n)] ? fakeBudget([...fed[callNo(n)]]) : undefined) })
  assert.equal(r.end.step, 'probe', JSON.stringify(r.end))
  const tr = trace(s)
  const readers = launchesOf(tr, 'file').filter((l) => l.call === 'C1')
  assert.deepEqual(readers.map((l) => [l.wave, l.label]), [[readers[0].wave, 'file_reader-W1'], [readers[0].wave, 'file_reader-W2']], '同じ波の 2 体の読み手がいない')
  assert.equal(new Set(readers.map((l) => l.id)).size, 2, '同時の起動が同じ id')
  assert.deepEqual(new Set(readers.map((l) => `${l.role}/${l.model}/${l.effort}`)).size, 1, '前提: 2 体が同じ役・モデル')
  for (const l of tr.calls.flatMap((c) => c.launches)) assert.equal(l.usage, null, `起動 ${l.id} に消費が割られた`)
  const c1 = tr.calls.find((c) => c.call_id === 'C1')
  assert.deepEqual(c1.usage, { scope: 'call', covers: 'ingested_execution', tokens: 0, source: 'budget_spent', unknown: [] }, '実測 0 を不明にした')
  const rest = tr.calls.filter((c) => c.call_id !== 'C1')
  assert.ok(rest.length >= 1, '前提: 2 回目の呼び出しが無い')
  for (const c of rest) assert.deepEqual([c.usage.tokens, c.usage.source, c.usage.unknown], [null, null, ['not_reported']], `${c.call_id} の欠けた消費を 0 か既知にした`)
  assert.deepEqual(tr.totals, {
    calls: tr.calls.length,
    launches: sum(tr.calls.map((c) => c.launches.length)),
    tokens_known: 0,
    calls_with_tokens: ['C1'],
    calls_without_tokens: rest.map((c) => c.call_id),
    calls_partial: [],
  })
  // 推定の人数（最初の波の行）と起動の実績は別に持つ。
  assert.deepEqual([c1.agents.estimated, c1.agents.launched], [1, c1.launches.length])
  assert.ok(c1.agents.launched > c1.agents.estimated, '前提: 呼び出しの中で波が続かない')

  // 閉じた呼び出しの取り込み直しは拒まれ、記録を変えない。
  const last = r.seen.at(-1)
  const again = cli('ingest', '--state', s.state, '--call', last.n.call_id, '--result', last.f)
  assert.equal(again.code, 2, JSON.stringify(again))
  assert.deepEqual(trace(s), tr, '取り込み直しで記録が変わった')
  assertNoBody(s, tr)
  checkFixture('concurrent', tr)
})

test('#597-2 実測の消費は、呼び出しごとの差をそのまま持ち、合計は実測のある呼び出しだけを 1 度ずつ足す', async (t) => {
  const s = board(t, { files: ONE })
  const fed = { 1: [1000, 1250], 2: [40, 40 + 75] }
  const r = await run(s, { agent: firstReader('unsubmitted'), budget: (n) => (fed[callNo(n)] ? fakeBudget([...fed[callNo(n)]]) : undefined) })
  assert.equal(r.end.step, 'probe', JSON.stringify(r.end))
  const tr = trace(s)
  assert.deepEqual(tr.calls.map((c) => [c.call_id, c.usage.tokens]), [['C1', 250], ['C2', 75]])
  assert.deepEqual([tr.totals.tokens_known, tr.totals.calls_with_tokens, tr.totals.calls_without_tokens], [325, ['C1', 'C2'], []])
  checkFixture('measured', tr)
})

// ---------------- 同じモデルの再起動と、その理由 ----------------
// 最初の読み手の終わり方ごとに、次の呼び出しで同じ役・同じモデルの読み手が同じ担当を取り直し、その理由を前の起動の終わりから持つ。
// 拒まれた提出は別の起動で取り直されない（拒みと波の締めが 1 回ずつ試行に数え、上限 2 で開示する）ので、下の #597-3b で同じ起動の中の取り直しを見る。
const RESTARTS = [
  { mode: 'unsubmitted', first: 'returned', state: 'unsubmitted' },
  { mode: 'not_claimed', first: 'returned', state: 'not_claimed' },
  { mode: 'lost', first: 'lost', state: 'lost' },
]
for (const c of RESTARTS) {
  test(`#597-3 ${c.mode}: 同じ役・モデルの読み手の再起動は別の起動の id を持ち、担当の取り直しは前の起動と理由 ${c.state} に結ぶ`, async (t) => {
    const s = board(t, { files: ONE })
    const r = await run(s, { agent: firstReader(c.mode) })
    assert.equal(r.end.step, 'probe', JSON.stringify(r.end))
    const tr = trace(s)
    const [first, second, ...more] = launchesOf(tr, 'file')
    assert.deepEqual(more, [], '読み手の起動が 2 体を超えた')
    assert.ok(first && second, '前提: 読み手が再起動されていない')
    assert.notEqual(first.call, second.call, '再起動が別の呼び出しでない')
    assert.deepEqual([first.label, first.model, first.effort], [second.label, second.model, second.effort], '前提: 同じ行・同じモデルの再起動でない')
    assert.notEqual(first.id, second.id, '同じモデルの再起動が同じ id')
    assert.equal(first.outcome, c.first)
    assert.deepEqual(first.tasks.map((x) => [x.state, x.retry]), [[c.state, null]])
    assert.deepEqual(second.tasks.map((x) => [x.task, x.state, x.retry]), [[first.tasks[0].task, 'accepted', { of: first.id, reason: c.state }]])
    assertNoBody(s, tr)
    checkFixture(`restart_${c.mode}`, tr)
  })
}

test('#597-3b 拒まれた提出の後に同じ起動が取り直して受理されると、1 つの起動の id に取りと拒みと受理の回数が残り、別の起動の再試行にしない', async (t) => {
  const s = board(t, { files: ONE })
  const r = await run(s, { agent: firstReader('rejected') })
  assert.equal(r.end.step, 'probe', JSON.stringify(r.end))
  const tr = trace(s)
  const readers = launchesOf(tr, 'file')
  assert.deepEqual(readers.map((l) => [l.outcome, l.tasks.map((x) => [x.state, x.claims, x.rejected, x.accepted, x.retry])]), [['returned', [['accepted', 2, 1, 1, null]]]])
  assert.equal(tr.calls.find((c) => c.call_id === readers[0].call).events.rejected_output, 1, '拒みの出来事の種類が数えられていない')
  assertNoBody(s, tr)
  checkFixture('rejected_in_launch', tr)
})

// ---------------- 中断 ----------------
test('#597-4 閉じていない呼び出しは open として現れ、消費を不明にする。流し直して閉じると、取り込んだ実行の消費だけを持つ', async (t) => {
  const s = board(t, { files: ONE })
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'plan', JSON.stringify(n))
  // 1 回目の実行: 計画役が担当を取ったまま、結果を返さずに止まる（取り込まない）。
  await runWorkflow(n.args, async (prompt) => misbehave('unsubmitted', prompt), fakeBudget([0, 900]))
  const open = trace(s)
  assert.deepEqual(open.calls.map((c) => [c.call_id, c.state, c.closed_at, c.usage.tokens, c.usage.unknown]), [['C1', 'open', null, null, ['open']]])
  assert.deepEqual(open.calls[0].launches.map((l) => [l.outcome, l.tasks.map((x) => [x.state, x.claims])]), [['open', [['open', 1]]]])
  assert.deepEqual([open.totals.tokens_known, open.totals.calls_without_tokens], [0, ['C1']])
  checkFixture('interrupted_open', open)

  // next は同じ呼び出しと同じ試行を返し直す。流し直しの実行だけを取り込む。
  const again = cli('next', '--state', s.state)
  assert.deepEqual([again.call_id, again.attempt, again.hand], [n.call_id, n.attempt, n.hand])
  const res = await runWorkflow(again.args, fakeAgent(), fakeBudget([2000, 2030]))
  assert.equal(ingest(s, again, res, 'redo').g.code, 0)
  const closed = trace(s)
  const c1 = closed.calls[0]
  assert.deepEqual([c1.state, c1.usage.tokens], ['closed', 30], '中断した実行の消費を足した')
  assert.deepEqual(c1.launches[0].tasks.map((x) => [x.state, x.claims, x.accepted]), [['accepted', 2, 1]], '同じ起動の行の 2 回の担当の取りが残らない')
  // 同じ波の流し直しは前の波の claim が無いので redrive に数えないが、閉じない取りが残るので消費の欠けとして分ける。
  assert.deepEqual([c1.redrives, c1.usage.unknown], [0, ['unmatched_claims']], '中断した前の実行の消費を欠けにしない')
  assert.deepEqual([closed.totals.tokens_known, closed.totals.calls_partial], [30, ['C1']])
  checkFixture('interrupted_closed', closed)
})

test('#597-4b 中断した実行の後、流し直しの役が拒まれた提出を取り直さずに出し直して受理されても、前の実行の消費の欠けを分ける', async (t) => {
  const s = board(t, { files: ONE })
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'plan', JSON.stringify(n))
  await runWorkflow(n.args, async (prompt) => misbehave('unsubmitted', prompt), fakeBudget([0, 900]))
  // 2 回目の実行: 取る → 拒まれる提出 → 取り直さずに同じ submit_cmd で出し直す（役の手順どおり）。
  const rejected = []
  const plan = ({ task, inputs, claim }) => {
    writeFileSync(task.result_path, '{}')
    const sw = words(claim.submit_cmd)
    rejected.push(cli(...sw.slice(sw.indexOf('submit')), '--task', task.id))
    return defaultPlan(inputs)
  }
  const res = await runWorkflow(cli('next', '--state', s.state).args, fakeAgent({ plan }), fakeBudget([2000, 2030]))
  assert.deepEqual(rejected.map((x) => [x.ok, x.dropped]), [[false, false]], `前提: 1 回だけ拒まれない: ${JSON.stringify(rejected)}`)
  assert.equal(ingest(s, n, res, 'redo').g.code, 0)
  const tr = trace(s)
  const c1 = tr.calls[0]
  assert.deepEqual(c1.launches[0].tasks.map((x) => [x.state, x.claims, x.rejected, x.accepted]), [['accepted', 2, 1, 1]])
  assert.deepEqual([c1.redrives, c1.usage.tokens, c1.usage.unknown], [0, 30, ['unmatched_claims']], '中断した前の実行の消費を欠けにしない')
  assert.deepEqual(tr.totals.calls_partial, ['C1'])
})

test('#597-5 返り値を失って流し直した Workflow が前の波を取り直すと、前の実行の消費は不明として分ける', async (t) => {
  const s = board(t, { files: ONE })
  const n = cli('next', '--state', s.state)
  // 1 回目の実行: 計画は受理され、次の波の検証役が担当を取ったまま止まる（返り値は失う）。
  let verifier = true
  await runWorkflow(n.args, async (prompt, opts) => {
    if (opts.phase === 'unit_verify' && verifier) { verifier = false; return misbehave('unsubmitted', prompt) }
    return fakeAgent()(prompt, opts)
  }, fakeBudget([0, 600]))
  const res = await runWorkflow(cli('next', '--state', s.state).args, fakeAgent(), fakeBudget([100, 180]))
  assert.equal(ingest(s, n, res, 'redrive').g.code, 0)
  const tr = trace(s)
  const c1 = tr.calls[0]
  assert.ok(c1.redrives >= 1, '前の波の取り直しを数えない')
  // 前の実行の検証役が取ったまま止まった担当は、閉じない取りとしても残る。
  assert.deepEqual([c1.usage.tokens, c1.usage.unknown], [80, ['earlier_execution', 'unmatched_claims']])
  assert.deepEqual([tr.totals.tokens_known, tr.totals.calls_partial], [80, ['C1']])
  checkFixture('redrive', tr)
})

// ---------------- 手との結び付き ----------------
// 親の run（loom）を同じ黒板に開き、手の start の行を書く。attempt が真なら、子を呼ぶ手として親の参照にその試行を書く。
const HAND = { stage: 'prd', round: 1, subject: 'prd-1-h4', versions: { goal: 'g1', basis: 'b1', target: 't1', check: 'c1' } }
function loomParent(t, { attempt }) {
  const prev = process.env.LOOM_RUNS_ROOT
  t.after(() => { if (prev === undefined) delete process.env.LOOM_RUNS_ROOT; else process.env.LOOM_RUNS_ROOT = prev })
  const out = {}
  return Object.assign((s) => {
    process.env.LOOM_RUNS_ROOT = path.join(s.d, 'runs')
    mkdirSync(path.join(s.repo, '.git'), { recursive: true })
    const loom = () => openLedger(skillFile(s.d, 'loom'), s.state)
    loom().init(ledgerFrame(), { repo: s.repo })
    const r = loom().record({ kind: 'start', ...HAND, state: 'started', refs: ['hand:4', 'subkind:llm:audit'] })
    if (attempt) loom().setAttempt(r.attempt)
    out.attempt = r.attempt
    out.run = loom().ownRun()
  }, { out })
}
for (const c of [{ name: 'linked', attempt: true }, { name: 'linked_unknown_hand', attempt: false }]) {
  test(`#597-6 ${c.name}: 呼び出しは親の手の試行に結び、run の記録の子の行と同じ試行の鍵を持つ（親の試行が無ければ手を不明のまま残す）`, async (t) => {
    const parent = loomParent(t, { attempt: c.attempt })
    const s = board(t, { files: ONE, parent })
    const { attempt, run } = parent.out
    const n = cli('next', '--state', s.state)
    const key = `${c.attempt ? attempt : '-'}/${n.call_id}`
    assert.deepEqual([n.attempt, n.hand], [key, { owner: 'loom', run_id: run.run_id, attempt: c.attempt ? attempt : null }])
    const res = await runWorkflow(n.args, fakeAgent(), fakeBudget([0, 10]))
    assert.equal(ingest(s, n, res, 0).g.code, 0)
    const tr = trace(s)
    assert.deepEqual(tr.calls.map((x) => [x.link, x.attempt, x.hand, x.usage.tokens]), [['child', key, n.hand, 10]])
    // run の記録: 手の開始の行の試行が呼び出しの手の試行で、子の行（claim・submit・ingest の枠）は呼び出しの試行の鍵を持つ。
    const rows = readRun(run.run_dir).rows
    const start = rows.find((x) => x.kind === 'start' && x.subject === HAND.subject)
    assert.equal(start.attempt, attempt)
    const framed = rows.filter((x) => x.attempt === key)
    assert.ok(framed.some((x) => x.kind === 'settle' && x.subject === 'call'), `呼び出しの試行の鍵の行が run の記録に無い: ${JSON.stringify(rows.map((x) => x.attempt))}`)
    assert.deepEqual(new Set(framed.map((x) => JSON.stringify(x.parent))), new Set([JSON.stringify({ run: run.run_id, attempt: c.attempt ? attempt : null })]))
    assertNoBody(s, tr)
    checkFixture(c.name, tr)
  })
}

test('#597-6b 親の参照を読めなければ、呼び出しは開き、手を null、試行を call_id、link を unreadable にする', async (t) => {
  const s = board(t, { files: ONE, parent: loomParent(t, { attempt: true }) })
  writeFileSync(path.join(s.state, 'out', 'run', 'parent.json'), '{')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.deepEqual([n.attempt, n.hand], [n.call_id, null])
  assert.deepEqual(trace(s).calls.map((x) => [x.link, x.state, x.attempt, x.hand]), [['unreadable', 'open', n.call_id, null]])
})

// 記録を持たない前の版の台帳（traces が無い・開いた呼び出しに trace が無い）は読まずに拒み、init からのやり直しを案内する（移行は書かない）。
const OLD_LEDGERS = [
  { name: 'traces が無い', open: false, strip: (L) => { delete L.traces }, why: /traces が配列でない/ },
  { name: '開いた呼び出しに trace が無い', open: true, strip: (L) => { delete L.pending.trace }, why: /開いた呼び出しに trace が無い/ },
]
for (const c of OLD_LEDGERS) {
  test(`#597-8 ${c.name}台帳は、next も trace も終了状態 2 で拒み、新しい stateDir の init を案内する`, (t) => {
    const s = board(t, { files: ONE })
    if (c.open) assert.equal(cli('next', '--state', s.state).code, 0)
    const file = path.join(s.state, 'audit', 'ledger.json')
    const L = JSON.parse(readFileSync(file, 'utf8'))
    c.strip(L)
    writeFileSync(file, JSON.stringify(L))
    for (const r of [cli('next', '--state', s.state), cli('trace', '--state', s.state)]) {
      assert.equal(r.code, 2, JSON.stringify(r))
      assert.match(r.error, c.why)
      assert.match(r.error, /新しい stateDir で init からやり直す/)
    }
  })
}

test('#597-7 単独の audit（親が無い）は手を null、試行を call_id にし、連携先なしで記録を返す', async (t) => {
  const s = board(t, { files: ONE })
  const r = await run(s)
  assert.equal(r.end.step, 'probe', JSON.stringify(r.end))
  const tr = trace(s)
  assert.deepEqual(tr.calls.map((x) => [x.link, x.attempt, x.hand]), [['standalone', 'C1', null]])
  // 対象の版は呼び出しを開いた時のもの。対象の本文が変わった後の呼び出しは別の版を持ち、前の呼び出しの版は変わらない。
  const before = tr.calls[0].versions
  assert.deepEqual([before.goal, before.frame], ['goal-v1', null])
  assert.match(before.target, /^[0-9a-f]{16}$/)
  writeFileSync(s.targetPaths[0], doc('A', 'z'))
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.ok(n.call_id, `前提: 対象の変更の後に呼び出しが開かない: ${JSON.stringify(n)}`)
  const after = trace(s)
  assert.deepEqual(after.calls[0].versions, before)
  assert.notEqual(after.calls[1].versions.target, before.target)
  assert.equal(after.calls[1].versions.goal, before.goal)
})
