// triage の検査（plan の検査・単位の検査・先例の集め方・CLI の流れ）のテスト。
// 旧 prd-spec の doc_check plan（wsPlan）・stage1・resetEntry・precedent.py の振る舞いを、新しい口（契約ファイル）で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import * as core from './triage-core.mjs'
import { DOC_KEY, MAX_CHECK_REWORK, docsProblems, domainAspects, planCheck, stageProblems, unitWaves, unitsFault } from './triage-core.mjs'
import { collectPrecedent } from './precedent.mjs'

const HERE = import.meta.dirname
const CLI = path.join(HERE, 'triage-cli.mjs')
const ASPECTS = ['life', 'money', 'personal_data', 'legal', 'audit', 'availability', 'external', 'irreversible', 'audience', 'retention']

const tmp = (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'triage-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
// goal の契約（loom:goal の出力）。triage は同じ stateDir の goal を読む。
const GOAL = {
  schema: 1, text: '認証の要求文書を書く', version: 'gv1',
  goal: [{ id: 'G1', text: '認証の要求が決まる', cites: [{ source: 'request', quote: '依頼' }] }],
  criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
}
const putGoal = (state, goal = GOAL) => {
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify(goal))
}
// init は既定で段 prd・goal ありで流す（段と goal を照らすテストは rawRun で直に渡す）。
const rawRun = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null }
}
const run = (...args) => {
  if (args[0] === 'init') {
    const i = args.indexOf('--state')
    if (i > 0 && existsSync(args[i + 1]) && !existsSync(path.join(args[i + 1], 'out', 'goal', 'goal.json'))) putGoal(args[i + 1])
    if (!args.includes('--stage')) args = [...args, '--stage', 'prd']
  }
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null }
}

// 全 10 観点を非該当にした、通る plan と決定の組。
function goodPlan() {
  const decisions = [{ id: 'D-001', topic: 'docs', value: '要求文書を 1 つ', why: '小さい案件', source: 'input', quote: '認証の要求文書' }]
  const domain = ASPECTS.map((aspect) => ({ aspect, verdict: '非該当', decision: 'D-001' }))
  const plan = {
    targets: ['requirements'],
    docs: [{ key: 'requirements/auth', concern: '認証', covers: [], fixed: false }],
    units: [{ id: 'U-1', docs: ['requirements/auth'], depends_on: [] }],
    domain,
    required_categories: [],
    self_containment: { inline: ['本文'], reference: [] },
  }
  return { plan, decisions, open: [] }
}
const codes = (r) => r.findings.map((f) => f.c).sort()

// ---------------- 単位 ----------------

test('unitsFault: 形が正しければ null。空・id 欠け・docs 空・depends_on の型違いは理由を返す', () => {
  assert.equal(unitsFault({ units: [{ id: 'U-1', docs: ['requirements/a'], depends_on: [] }] }), null)
  for (const units of [undefined, [], [{ docs: ['x'], depends_on: [] }], [{ id: 'U', docs: [], depends_on: [] }], [{ id: 'U', docs: ['x'], depends_on: 'U-0' }], 'u']) {
    assert.match(unitsFault({ units }), /units/, JSON.stringify(units))
  }
  assert.match(unitsFault(null), /units/)
})

// UI3（loom P1 の設計「単位の ID の型」）: 役の出力の id が ledger の UNIT_ID（^[A-Za-z0-9_-]+$）に合わなければ、契約を書く時に止まらず PLAN_UNITS の不備として返す。
for (const id of ['単位1', 'U.1']) {
  test(`UI3 unitsFault（異常・id が ${id}）: 単位の ID の型に合わない id は不備の文を返す`, () => {
    assert.equal(typeof unitsFault({ units: [{ id, docs: ['requirements/a'], depends_on: [] }] }), 'string')
  })
}
test('UI3 unitsFault（正常・id が U-1）: 型に合う id は null', () => {
  assert.equal(unitsFault({ units: [{ id: 'U-1', docs: ['requirements/a'], depends_on: [] }] }), null)
})

test('unitWaves: 依存の順に波を作る。循環・未知の依存・重複 ID は止める', () => {
  const u = (id, ...dep) => ({ id, docs: [`requirements/${id}`], depends_on: dep })
  assert.deepEqual(unitWaves([u('b', 'a'), u('a'), u('c', 'a')]), [['a'], ['b', 'c']])
  assert.throws(() => unitWaves([u('a', 'b'), u('b', 'a')]), /循環/)
  assert.throws(() => unitWaves([u('a', 'zz')]), /依存先 zz がありません/)
  assert.throws(() => unitWaves([u('a'), u('a')]), /重複/)
})

test('DOC_KEY: requirements/・specifications/ の英数字始まりだけ', () => {
  for (const k of ['requirements/auth', 'specifications/a.b-c_1']) assert.ok(DOC_KEY.test(k), k)
  for (const k of ['requirements/', 'docs/auth', 'requirements/-a', 'requirements/a/b', 'specifications']) assert.ok(!DOC_KEY.test(k), k)
})

test('docsProblems: 文書のキーの形・固定の文書が単位に入る・既存文書が単位に入らない', () => {
  const units = [{ id: 'U-1', docs: ['requirements/a', 'bad key'], depends_on: [] }]
  assert.match(docsProblems(units, []).join('\n'), /文書のキーの形.*bad key/)
  const ok = [{ id: 'U-1', docs: ['requirements/a'], depends_on: [] }]
  assert.deepEqual(docsProblems(ok, []), [])
  assert.match(docsProblems(ok, [{ key: 'requirements/a', fixed: true }]).join('\n'), /固定の文書が.*requirements\/a/)
  assert.match(docsProblems(ok, [{ key: 'requirements/old', fixed: false }]).join('\n'), /既存文書がどの.*requirements\/old/)
  assert.deepEqual(docsProblems(ok, [{ key: 'requirements/old', fixed: true }]), [])
})

// ---------------- 観点の読み取り ----------------

test('domainAspects: 観点の文書の「## 2.」の節から番号つきのキーを読む。irreversible が無ければ止まる', () => {
  const md = ['# x', '## 1. a', '1. `zzz`: 無関係', '## 2. 分析の観点', '', ...ASPECTS.map((k, i) => `${i + 1}. \`${k}\`: ${k}`), '## 3. 後', '1. `after`: x'].join('\n')
  assert.deepEqual(domainAspects(md), ASPECTS)
  assert.throws(() => domainAspects('## 2. x\n1. `life`: a\n'), /irreversible/)
  assert.throws(() => domainAspects('nothing'), /irreversible/)
})

test('domainAspects: 同梱の doc-principles/domain-check.md から 10 観点を読める', () => {
  const found = [path.resolve(HERE, '../../../references/doc-principles')]
  const f = found.map((d) => path.join(d, 'domain-check.md')).find((p) => existsSync(p))
  assert.ok(f, 'domain-check.md が見つかる')
  assert.deepEqual(domainAspects(readFileSync(f, 'utf8')), ASPECTS)
})

// ---------------- plan の検査（旧 wsPlan の指摘の符号） ----------------

test('planCheck: 全観点が非該当で単位の形が正しければ指摘 0 件。covers は specifications/ の文書だけ、units を返す', () => {
  const g = goodPlan()
  g.plan.docs.push({ key: 'specifications/auth', concern: '認証の仕様', covers: ['requirements/auth'], fixed: false })
  const r = planCheck({ ...g, aspects: ASPECTS })
  assert.deepEqual(r.findings, [])
  assert.deepEqual(r.covers, [{ key: 'specifications/auth', covers: ['requirements/auth'] }])
  assert.deepEqual(r.units, g.plan.units)
})

test('planCheck: PLAN_UNITS・PLAN_ASPECT_UNKNOWN・PLAN_ASPECT_MISSING・PLAN_ASPECT_DUP', () => {
  const g = goodPlan()
  g.plan.units = []
  g.plan.domain = [...g.plan.domain.filter((d) => d.aspect !== 'life'), { aspect: 'bogus', verdict: '非該当', decision: 'D-001' }, { ...g.plan.domain[1] }]
  const r = planCheck({ ...g, aspects: ASPECTS })
  assert.deepEqual(codes(r), ['PLAN_ASPECT_DUP', 'PLAN_ASPECT_MISSING', 'PLAN_ASPECT_UNKNOWN', 'PLAN_UNITS'])
  const byCode = Object.fromEntries(r.findings.map((f) => [f.c, f.a]))
  assert.deepEqual(byCode.PLAN_ASPECT_MISSING, ['life'])
  assert.deepEqual(byCode.PLAN_ASPECT_DUP, ['money'])
  assert.deepEqual(byCode.PLAN_ASPECT_UNKNOWN, ['bogus'])
})

test('planCheck: PLAN_VERDICT（三値以外）・PLAN_REF（決定が無い）・PLAN_UNASSESSED（revisit_when 無し、または決定つき）', () => {
  const g = goodPlan()
  const set = (aspect, d) => { g.plan.domain = g.plan.domain.map((x) => (x.aspect === aspect ? { aspect, ...d } : x)) }
  set('life', { verdict: 'たぶん', decision: 'D-001' })
  set('money', { verdict: '該当', decision: 'D-999' })
  set('legal', { verdict: '未評価' })
  set('audit', { verdict: '未評価', revisit_when: '契約が決まったとき', decision: 'D-001' })
  set('retention', { verdict: '未評価', revisit_when: '保持の要件が出たとき' })
  const r = planCheck({ ...g, aspects: ASPECTS })
  const hit = (c) => r.findings.filter((f) => f.c === c).map((f) => f.a[0])
  assert.deepEqual(hit('PLAN_VERDICT'), ['life'])
  assert.deepEqual(hit('PLAN_REF'), ['money'])
  assert.deepEqual(hit('PLAN_UNASSESSED').sort(), ['audit', 'legal'])
  assert.equal(r.findings.length, 4)
})

test('planCheck: irreversible が該当で、生きている不変条件の決定も不変条件の open も無ければ PLAN_INVARIANT_MISSING。どちらかあれば通る', () => {
  const base = () => {
    const g = goodPlan()
    g.plan.domain = g.plan.domain.map((d) => (d.aspect === 'irreversible' ? { ...d, verdict: '該当' } : d))
    return g
  }
  assert.deepEqual(codes(planCheck({ ...base(), aspects: ASPECTS })), ['PLAN_INVARIANT_MISSING'])
  const withDecision = base()
  withDecision.decisions.push({ id: 'D-002', topic: 'del', value: '削除は取り消せない', why: 'x', source: 'input', quote: '削除', kind: 'invariant' })
  assert.deepEqual(planCheck({ ...withDecision, aspects: ASPECTS }).findings, [])
  const withOpen = base()
  withOpen.open = [{ id: 'O-T001', text: '削除の扱い', searched: '依頼文', kind: 'invariant' }]
  assert.deepEqual(planCheck({ ...withOpen, aspects: ASPECTS }).findings, [])
})

test('planCheck: 該当の決定が open を指すことはできない（決定の ID だけが参照先）', () => {
  const g = goodPlan()
  g.open = [{ id: 'O-T001', text: 'x', searched: 'y' }]
  g.plan.domain = g.plan.domain.map((d) => (d.aspect === 'life' ? { ...d, decision: 'O-T001' } : d))
  assert.deepEqual(codes(planCheck({ ...g, aspects: ASPECTS })), ['PLAN_REF'])
})

test('MAX_CHECK_REWORK は 3', () => assert.equal(MAX_CHECK_REWORK, 3))

// ---------------- 先例（precedent.py の Node 版） ----------------

// dir は呼び側が mkdirSync で作っておく（stateDir を node:fs に渡さない INV-2）。
function seedPast(dir, decisions) {
  openLedger(import.meta.url, dir).writeContract('decisions.json', { schema: 1, decisions })
}

test('collectPrecedent: 渡した過去の stateDir の TRIAGE_DECISIONS を、どれも選ばずに全部並べる。契約の無い stateDir は数えない', (t) => {
  const root = tmp(t)
  const a = path.join(root, 'a')
  const b = path.join(root, 'b')
  const none = path.join(root, 'none')
  mkdirSync(none)
  mkdirSync(a)
  mkdirSync(b)
  seedPast(a, [{ id: 'D-001', topic: 'docs', value: 'v', why: 'w', source: 'input', quote: 'q' }])
  seedPast(b, [{ id: 'D-007', topic: 'x', value: 'v2', why: 'w', source: 'default' }])
  const r = collectPrecedent([b, none, a])
  assert.deepEqual(r.rows.map((x) => [x.from, x.id, x.kind]), [[a, 'D-001', 'decision'], [b, 'D-007', 'decision']])
  assert.deepEqual(r.skipped, [none])
  assert.equal(r.rows[0].topic, 'docs')
})

test('collectPrecedent: 今回の stateDir 自身は先例にしない（自分の決定を自分で追認しない）', (t) => {
  const root = tmp(t)
  const a = path.join(root, 'a')
  mkdirSync(a)
  seedPast(a, [{ id: 'D-001', topic: 't', value: 'v', why: 'w', source: 'input', quote: 'q' }])
  const r = collectPrecedent([a], { self: a })
  assert.deepEqual(r.rows, [])
  assert.deepEqual(r.skipped, [])
})

// ---------------- CLI: init → next → ingest ----------------

function setup(t, extra = []) {
  const root = tmp(t)
  const state = path.join(root, 'state')
  mkdirSync(state)
  const request = path.join(root, 'request.md')
  writeFileSync(request, '認証の要求文書を作る。\n')
  return { root, state, request, extra }
}
const resultFile = (root, body, n = 1) => {
  const f = path.join(root, `result-${n}.json`)
  writeFileSync(f, JSON.stringify(body))
  return f
}
const sha = (s) => createHash('sha256').update(s).digest('hex')

test('CLI init: TRIAGE_STATUS を作る（周 1・止まりなし・固定の文書の sha256・空の open_tbd/new_tbd・check_rework 0）。同じ引数で流し直せる', (t) => {
  const { root, state, request } = setup(t)
  const fixed = path.join(root, 'fixed.md')
  writeFileSync(fixed, '# 固定\n')
  const r = run('init', '--state', state, '--request', request, '--fixed', `requirements/old=${fixed}`)
  assert.equal(r.code, 0, r.err)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.equal(st.cycle, 1)
  assert.equal(st.stopped, null)
  assert.deepEqual(st.fixed_sha, [{ key: 'requirements/old', sha256: sha('# 固定\n') }])
  assert.deepEqual([st.open_tbd, st.new_tbd, st.units, st.covers], [[], [], [], []])
  assert.equal(st.entry_digest, null)
  assert.equal(st.check_rework, 0)
  assert.equal(run('init', '--state', state, '--request', request, '--fixed', `requirements/old=${fixed}`).code, 0)
})

test('CLI init: 依頼の無い・固定の文書が無い・キーの形が違う・stateDir の中の依頼は拒む（何も書かない）', (t) => {
  const { root, state, request } = setup(t)
  assert.notEqual(run('init', '--state', state, '--request', path.join(root, 'nope.md')).code, 0)
  assert.notEqual(run('init', '--state', state, '--request', request, '--fixed', `requirements/x=${path.join(root, 'nope.md')}`).code, 0)
  const f = path.join(root, 'f.md')
  writeFileSync(f, 'x')
  assert.notEqual(run('init', '--state', state, '--request', request, '--fixed', `bad=${f}`).code, 0)
  const L = openLedger(import.meta.url, state)
  L.writeOwn('request.md', 'x')
  const inside = L.ownPath('request.md')
  assert.notEqual(run('init', '--state', state, '--request', inside).code, 0)
  assert.equal(readContract(state, KIND.TRIAGE_STATUS), null)
})

test('CLI init --past: 過去の stateDir の決定を先例として集め、ingest の後の TRIAGE.precedent に載る', (t) => {
  const { root, state, request } = setup(t)
  const past = path.join(root, 'past')
  mkdirSync(past)
  seedPast(past, [{ id: 'D-001', topic: 'docs', value: 'v', why: 'w', source: 'input', quote: 'q' }])
  assert.equal(run('init', '--state', state, '--request', request, '--past', past).code, 0)
  const n = run('next', '--state', state)
  assert.equal(n.json.step, 'intake')
  assert.deepEqual(n.json.precedent, [{ from: past, id: 'D-001', kind: 'decision', topic: 'docs', value: 'v', source: 'input' }])
  const g = goodPlan()
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, g)).code, 0)
  const tri = readContract(state, KIND.TRIAGE)
  assert.deepEqual(tri.precedent.map((p) => [p.from, p.id, p.source]), [[past, 'D-001', 'input']])
})

test('先例は決定の source を残す（default の決定は default のまま。intake が input だけを選べる）', (t) => {
  const root = tmp(t)
  const a = path.join(root, 'a')
  mkdirSync(a)
  seedPast(a, [{ id: 'D-001', topic: 't', value: 'v', why: 'w', source: 'default' }])
  assert.deepEqual(collectPrecedent([a]).rows.map((x) => x.source), ['default'])
})

test('OPEN_ID の接頭辞は契約の TRIAGE_OPEN.id の pattern と同じ（正本の 2 重化を照らす）', () => {
  const src = readFileSync(CLI, 'utf8')
  const m = /const OPEN_ID = (\/.+\/)$/m.exec(src)
  const c = readFileSync(path.join(HERE, '../../ledger/scripts/contracts.mjs'), 'utf8')
  const n = /const TRIAGE_OPEN = obj\(\{ id: \{ type: 'string', pattern: (\/.+?\/) \}/.exec(c)
  assert.ok(m && n)
  assert.equal(m[1], n[1])
})

test('CLI init: 読めない固定の文書（ディレクトリ）で落ちても、前の run の契約と status を壊さない。やり直すと契約と findings を消して status を取り直す', (t) => {
  const { root, state, request } = setup(t)
  assert.equal(run('init', '--state', state, '--request', request).code, 0)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan())).code, 0)
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.stop, 'complete')
  const dir = path.join(root, 'adir')
  mkdirSync(dir)
  assert.notEqual(run('init', '--state', state, '--request', request, '--fixed', `requirements/d=${dir}`).code, 0)
  assert.ok(readContract(state, KIND.TRIAGE))
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.stop, 'complete')
  assert.equal(run('init', '--state', state, '--request', request).code, 0)
  assert.equal(readContract(state, KIND.TRIAGE), null)
  assert.equal(readContract(state, KIND.TRIAGE_DECISIONS), null)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.deepEqual([st.stopped, st.check_rework], [null, 0])
  assert.equal(run('next', '--state', state).json.step, 'intake')
})

test('CLI init: check_rework で止まったあとも、やり直すと findings を消して止まりを外す', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const bad = goodPlan()
  bad.plan.domain.pop()
  for (let i = 0; i <= MAX_CHECK_REWORK; i++) run('ingest', '--state', state, '--result', resultFile(root, bad, i + 1))
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.cause, 'check_rework')
  assert.equal(run('init', '--state', state, '--request', request).code, 0)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.deepEqual([st.stopped, st.check_rework, st.check_findings], [null, 0, 0])
  const n = run('next', '--state', state).json
  assert.equal(n.step, 'intake')
  assert.deepEqual(n.findings, [])
})

test('CLI ingest: planCheck を通ってもスキーマに合わない結果は PLAN_SCHEMA で差し戻し、回数を数え、上限で needs_input。契約は残さない', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const bad = goodPlan()
  delete bad.decisions[0].why
  const r = run('ingest', '--state', state, '--result', resultFile(root, bad))
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.json.codes, { PLAN_SCHEMA: 1 })
  assert.equal(r.json.rework, 1)
  assert.equal(readContract(state, KIND.TRIAGE), null)
  assert.equal(readContract(state, KIND.TRIAGE_DECISIONS), null)
  const n = run('next', '--state', state).json
  assert.equal(n.findings[0].c, 'PLAN_SCHEMA')
  for (let i = 2; i <= MAX_CHECK_REWORK + 1; i++) run('ingest', '--state', state, '--result', resultFile(root, bad, i))
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.cause, 'check_rework')
})

test('CLI next: init の直後は intake の 1 手（結果の置き場・今の差し戻し回数）を返す。init の前は止まる', (t) => {
  const { state, request } = setup(t)
  assert.notEqual(run('next', '--state', state).code, 0)
  run('init', '--state', state, '--request', request)
  const n = run('next', '--state', state).json
  assert.equal(n.step, 'intake')
  assert.equal(n.rework, 0)
  assert.equal(path.isAbsolute(n.result), true)
})

test('CLI ingest: 通る結果なら TRIAGE・TRIAGE_DECISIONS・TRIAGE_STATUS（complete・units・covers・plan_sha256）を書き、next は complete', (t) => {
  const { root, state, request } = setup(t)
  const prd = path.join(root, 'prd.md')
  writeFileSync(prd, '# auth\n')
  assert.equal(run('init', '--state', state, '--request', request, '--stage', 'spec', '--fixed', `requirements/auth=${prd}`).code, 0)
  const g = goodPlan()
  g.plan.targets = ['specifications']
  g.plan.docs = [{ key: 'requirements/auth', concern: '認証', covers: [], fixed: true }, { key: 'specifications/auth', concern: '仕様', covers: ['requirements/auth'], fixed: false }]
  g.plan.units[0].docs = ['specifications/auth']
  const r = run('ingest', '--state', state, '--result', resultFile(root, g))
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.findings, 0)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.deepEqual(st.stopped, { stop: 'complete', reasons: st.stopped.reasons })
  assert.deepEqual(st.units, g.plan.units)
  assert.deepEqual(st.covers, [{ key: 'specifications/auth', covers: ['requirements/auth'] }])
  assert.equal(st.plan_sha256.length, 64)
  assert.deepEqual(readContract(state, KIND.TRIAGE_DECISIONS).decisions, g.decisions)
  const tri = readContract(state, KIND.TRIAGE)
  assert.deepEqual(tri.plan, g.plan)
  assert.deepEqual(tri.units, st.units)
  assert.equal(tri.plan_sha256, st.plan_sha256)
  assert.equal(run('next', '--state', state).json.step, null)
  assert.equal(run('next', '--state', state).json.stop, 'complete')
})

test('CLI ingest: plan が検査に落ちたら契約を書かず check_rework を増やし、next は同じ intake を直し付きで返す', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const g = goodPlan()
  g.plan.domain = g.plan.domain.slice(1)
  const r = run('ingest', '--state', state, '--result', resultFile(root, g))
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.findings, 1)
  assert.deepEqual(r.json.codes, { PLAN_ASPECT_MISSING: 1 })
  assert.equal(readContract(state, KIND.TRIAGE), null)
  assert.equal(readContract(state, KIND.TRIAGE_DECISIONS), null)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.equal(st.check_rework, 1)
  assert.equal(st.stopped, null)
  const n = run('next', '--state', state).json
  assert.equal(n.step, 'intake')
  assert.equal(n.rework, 1)
  assert.match(JSON.stringify(n.findings), /PLAN_ASPECT_MISSING/)
})

test(`CLI ingest: 検査落ちが ${MAX_CHECK_REWORK} 回を超えたら needs_input（check_rework）で止まり、その後の next も止まったまま`, (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const bad = goodPlan()
  bad.plan.units = []
  for (let i = 1; i <= MAX_CHECK_REWORK; i++) {
    assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, i)).code, 0)
    assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped, null, `${i} 回目はまだ止まらない`)
  }
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 9)).code, 0)
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.equal(st.stopped.stop, 'needs_input')
  assert.equal(st.stopped.cause, 'check_rework')
  const n = run('next', '--state', state).json
  assert.equal(n.step, null)
  assert.equal(n.stop, 'needs_input')
  assert.equal(readContract(state, KIND.TRIAGE), null)
})

test('CLI ingest: 結果の形の誤り（JSON でない・decisions の欠け・open の ID が O-T 接頭辞でない・決定の ID の重複）は契約を書かずに拒む', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const notJson = path.join(root, 'bad.json')
  writeFileSync(notJson, '{')
  assert.notEqual(run('ingest', '--state', state, '--result', notJson).code, 0)
  const noDecisions = goodPlan()
  delete noDecisions.decisions
  assert.notEqual(run('ingest', '--state', state, '--result', resultFile(root, noDecisions, 2)).code, 0)
  const badOpen = goodPlan()
  badOpen.open = [{ id: 'O-001', text: 'x', searched: 'y' }]
  const r = run('ingest', '--state', state, '--result', resultFile(root, badOpen, 3))
  assert.notEqual(r.code, 0)
  assert.match(r.err, /O-T/)
  const dup = goodPlan()
  dup.decisions.push({ ...dup.decisions[0] })
  assert.match(run('ingest', '--state', state, '--result', resultFile(root, dup, 4)).err, /重複/)
  assert.equal(readContract(state, KIND.TRIAGE), null)
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).check_rework, 0, '形の誤りは検査落ちの回数に数えない')
})

// agents_total は loom の max_agents_total の合計に入る（loom-core.mjs の totalAgents）。数えるのは intake の起動 1 つにつき 1 回。
// next が intake の手を返すと起動の印を控え、印があるときの ingest だけが +1 して印を消す（拒否・検査落ち・complete のどれでも同じ）。
// 拒否のあと next を呼ばずに直した結果を流し直しても、intake は起動し直していないので数えない。
const next = (state) => run('next', '--state', state)
const totalOf = (state) => readContract(state, KIND.TRIAGE_STATUS).agents_total
// 印のファイルは triage の own 領域（next が返す result と同じ置き場）の launch-open。
const launchOf = (nextOut) => path.join(path.dirname(nextOut.result), 'launch-open')

test('CLI ingest: agents_total は next で開いた intake の起動を ingest が 1 つずつ数える（印が無い ingest・止まった後の ingest は数えない）', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  assert.equal(totalOf(state), 0, 'init 直後は intake を起動していないので 0')

  const noDecisions = goodPlan()
  delete noDecisions.decisions
  assert.equal(next(state).json.step, 'intake')
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, noDecisions, 1)).code, 2, '形の誤りは拒否（終了コード 2）のまま')
  assert.equal(totalOf(state), 1, '0 + next で開いた起動 1 つの ingest（形の誤りで拒否）= 1')
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).check_rework, 0, '形の誤りは検査落ちの回数に数えない（agents_total だけ増える）')

  const bad = goodPlan()
  bad.plan.units = []
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 2)).code, 0)
  assert.equal(totalOf(state), 1, '1 + 印の無い ingest（next を呼ばず直して流し直し）0 = 1。intake を起動し直していない')

  next(state)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 3)).code, 0)
  assert.equal(totalOf(state), 2, '1 + next で開いた起動 1 つの ingest（検査落ち）= 2')

  next(state)
  next(state)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan(), 4)).json.stop, 'complete')
  assert.equal(totalOf(state), 3, '2 + 印は 1 つのまま（next を 2 回呼んでも 1 つ）の ingest（complete）= 3')

  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan(), 5)).code, 2, 'complete で止まっているので拒む')
  assert.equal(totalOf(state), 3, '止まっていて拒んだ ingest は数えないので 3 のまま')
})

test('CLI ingest: 読めない JSON・無いファイルの拒否も、next で開いた起動なら 1 つ数える。同じ起動の流し直しは数えない', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const notJson = path.join(root, 'bad.json')
  writeFileSync(notJson, '{')

  next(state)
  assert.equal(run('ingest', '--state', state, '--result', notJson).code, 2)
  assert.equal(totalOf(state), 1, '0 + next で開いた起動 1 つの ingest（読めない JSON で拒否）= 1')

  next(state)
  assert.equal(run('ingest', '--state', state, '--result', path.join(root, 'missing.json')).code, 2)
  assert.equal(totalOf(state), 2, '1 + next で開いた起動 1 つの ingest（ファイルが無くて拒否）= 2')

  assert.equal(run('ingest', '--state', state, '--result', notJson).code, 2)
  assert.equal(totalOf(state), 2, '2 + 印の無い ingest 0 = 2')
})

test(`CLI ingest: 検査落ちが ${MAX_CHECK_REWORK} 回を超えて needs_input で止まった後は、next が印を立てず、ingest は拒んで数えない`, (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const bad = goodPlan()
  bad.plan.units = []
  let launch = null
  for (let i = 1; i <= MAX_CHECK_REWORK + 1; i++) {
    const n = next(state).json
    assert.equal(n.step, 'intake')
    launch = launchOf(n)
    assert.ok(existsSync(launch), `intake の手を返した next は印（${launch}）を立てる`)
    assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, i)).code, 0)
    assert.ok(!existsSync(launch), '数えた ingest は印を消す')
  }
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.cause, 'check_rework')
  assert.equal(totalOf(state), MAX_CHECK_REWORK + 1, `next と検査落ちの ingest を ${MAX_CHECK_REWORK + 1} 回（上限 ${MAX_CHECK_REWORK} を超えた回を含む）= ${MAX_CHECK_REWORK + 1}`)

  assert.equal(next(state).json.step, null, '止まっているので next は手を返さない')
  assert.ok(!existsSync(launch), '止まった triage の next は印のファイルを作らない')
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan(), 9)).code, 2, '止まっているので拒む')
  assert.equal(totalOf(state), MAX_CHECK_REWORK + 1, '止まった triage の next は印を立てず、ingest も数えないので増えない')
})

test('CLI init: やり直しは agents_total を引き継ぎ（0 に戻さない）、開いた起動の印だけを消す。init の前の ingest は拒んで何も書かない', (t) => {
  const { root, state, request } = setup(t)
  const bad = goodPlan()
  bad.plan.units = []
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 1)).code, 2, 'init が無いので拒む')
  assert.equal(readContract(state, KIND.TRIAGE_STATUS), null)

  run('init', '--state', state, '--request', request)
  next(state)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 2)).code, 0)
  assert.equal(totalOf(state), 1, '0 + next で開いた起動 1 つの ingest = 1')

  next(state)
  assert.equal(run('init', '--state', state, '--request', request).code, 0)
  assert.equal(totalOf(state), 1, 'init のやり直しは前の agents_total 1 を引き継ぐ')
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).check_rework, 0, 'ほかの欄は取り直す')
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, bad, 3)).code, 0)
  assert.equal(totalOf(state), 1, '1 + init が印を消したので next 無しの ingest 0 = 1')
})

test('CLI init: 壊れた前の status では拒否（終了コード 2）し、input・印・status のどれも書き換えない', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const n = next(state).json
  const launch = launchOf(n)
  const inputFile = path.join(path.dirname(n.result), 'input.json')
  const statusFile = path.join(state, 'out', 'triage', 'status.json')
  const inputBefore = readFileSync(inputFile, 'utf8')
  assert.ok(existsSync(launch), 'next が印を立てた')
  const broken = '{"schema":1,"broken":true}'
  writeFileSync(statusFile, broken)

  const other = path.join(root, 'other-request.md')
  writeFileSync(other, '別の依頼文。\n')
  assert.equal(run('init', '--state', state, '--request', other).code, 2, '前の status が読めないので init は拒否')
  assert.equal(readFileSync(inputFile, 'utf8'), inputBefore, 'input.json は前の依頼文のまま（拒否の前に書き換えない）')
  assert.ok(existsSync(launch), '印は残る（拒否の前に消さない）')
  assert.equal(readFileSync(statusFile, 'utf8'), broken, 'status は壊したときのまま')
})

test('CLI ingest: 既存の固定の文書が単位に入る・既存文書が単位に入らない plan は検査落ちとして数える', (t) => {
  const { root, state, request } = setup(t)
  const fixed = path.join(root, 'fixed.md')
  writeFileSync(fixed, 'x')
  run('init', '--state', state, '--request', request, '--fixed', `requirements/old=${fixed}`)
  const g = goodPlan()
  g.plan.units[0].docs.push('requirements/old')
  const r = run('ingest', '--state', state, '--result', resultFile(root, g))
  assert.equal(r.json.findings, 1)
  assert.deepEqual(r.json.codes, { PLAN_DOCS: 1 })
})

test('CLI: 知らないコマンド・知らない引数は拒む', (t) => {
  const { state } = setup(t)
  assert.notEqual(run('nope', '--state', state).code, 0)
  assert.notEqual(run('next', '--state', state, '--bogus', 'x').code, 0)
})

test('CLI init --existing: 改稿する既存文書は fixed: false で控え、next が existing に挙げる。--fixed と同じキーは拒む', (t) => {
  const { root, state, request } = setup(t)
  const f = path.join(root, 'old.md')
  writeFileSync(f, 'x')
  assert.equal(run('init', '--state', state, '--request', request, '--existing', `requirements/old=${f}`).code, 0)
  const n = run('next', '--state', state).json
  assert.deepEqual(n.existing, [{ key: 'requirements/old', fixed: false, path: f }])
  assert.ok(path.isAbsolute(n.principles) && existsSync(path.join(n.principles, 'domain-check.md')))
  // 改稿の既存文書がどの単位にも入らない plan は PLAN_DOCS で落ちる。
  const miss = run('ingest', '--state', state, '--result', resultFile(root, goodPlan()))
  assert.deepEqual(miss.json.codes, { PLAN_DOCS: 1 })
  assert.notEqual(run('init', '--state', state, '--request', request, '--existing', `requirements/old=${f}`, '--fixed', `requirements/old=${f}`).code, 0)
})

test('stageProblems: writer の単位と plan.docs は段の種類の文書だけ。spec の段だけが固定の要求文書を plan.docs に持てる', () => {
  const doc = (key, fixed = false) => ({ key, concern: 'c', covers: [], fixed })
  const plan = (docs, units) => ({ docs, units: [{ id: 'U-1', docs: units, depends_on: [] }] })
  const REQ = 'requirements/a'
  const SPEC = 'specifications/a'
  for (const [name, p, stage, want] of [
    ['prd: 要求文書だけ', plan([doc(REQ)], [REQ]), 'prd', null],
    ['prd: 固定の要求文書', plan([doc(REQ), doc('requirements/b', true)], [REQ]), 'prd', null],
    ['prd: 単位に仕様書', plan([doc(REQ), doc(SPEC)], [REQ, SPEC]), 'prd', /specifications\/a/],
    ['prd: 固定の仕様書が docs だけに入る', plan([doc(REQ), doc(SPEC, true)], [REQ]), 'prd', /specifications\/a/],
    ['prd: docs が空（PRD の段と判定されない形）', plan([], [REQ]), 'prd', /requirements\/ の文書が無い/],
    ['spec: 仕様書と固定の要求文書', plan([doc(REQ, true), doc(SPEC)], [SPEC]), 'spec', null],
    ['spec: 固定でない要求文書', plan([doc(REQ), doc(SPEC)], [SPEC]), 'spec', /requirements\/a/],
    ['spec: 単位に要求文書', plan([doc(REQ, true), doc(SPEC)], [SPEC, REQ]), 'spec', /requirements\/a/],
    ['spec: docs に仕様書が無い（PRD の段と判定される形）', plan([doc(REQ, true)], [SPEC]), 'spec', /specifications\/ の文書が無い/],
    ['知らない段', plan([doc(REQ)], [REQ]), 'x', /知らない段/],
  ]) {
    const got = stageProblems(p, stage)
    if (want === null) assert.deepEqual(got, [], name)
    else {
      assert.equal(got.length, 1, `${name}: ${got.join(' / ')}`)
      assert.match(got[0], want, name)
    }
  }
})

test('CLI init: prd の段は要求文書でない --fixed・--existing を、前の run の契約を残したまま拒む。spec の段の固定の要求文書は通る', (t) => {
  const { root, state, request } = setup(t)
  const f = path.join(root, 'x.md')
  writeFileSync(f, 'x')
  assert.equal(run('init', '--state', state, '--request', request, '--stage', 'prd').code, 0)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan())).json.stop, 'complete')
  const contracts = () => [readContract(state, KIND.TRIAGE), readContract(state, KIND.TRIAGE_DECISIONS), readContract(state, KIND.TRIAGE_STATUS)]
  const before = contracts()
  assert.ok(before.every(Boolean))
  for (const flag of ['--fixed', '--existing']) {
    const r = run('init', '--state', state, '--request', request, '--stage', 'prd', flag, `specifications/x=${f}`)
    assert.equal(r.code, 2, flag)
    assert.match(r.err, /specifications\/x/)
    assert.deepEqual(contracts(), before, `${flag}: 前の run の契約は消えない`)
  }
  assert.equal(run('init', '--state', state, '--request', request, '--stage', 'prd', '--fixed', `requirements/x=${f}`).code, 0)
  assert.equal(run('init', '--state', state, '--request', request, '--stage', 'spec', '--fixed', `requirements/x=${f}`).code, 0)
})

test('CLI init: spec の段は要求文書の --existing を、前の run の契約を残したまま拒み、--fixed を案内する。仕様書の --existing は通る', (t) => {
  const { root, state, request } = setup(t)
  const f = path.join(root, 'x.md')
  writeFileSync(f, 'x')
  assert.equal(run('init', '--state', state, '--request', request, '--stage', 'prd').code, 0)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan())).json.stop, 'complete')
  const contracts = () => [readContract(state, KIND.TRIAGE), readContract(state, KIND.TRIAGE_DECISIONS), readContract(state, KIND.TRIAGE_STATUS)]
  const before = contracts()
  assert.ok(before.every(Boolean))
  const spec = (...args) => run('init', '--state', state, '--request', request, '--stage', 'spec', ...args)
  for (const fixed of [[], ['--fixed', `requirements/y=${f}`]]) {
    const r = spec(...fixed, '--existing', `requirements/x=${f}`)
    assert.equal(r.code, 2)
    assert.match(r.err, /--existing .*requirements\/x.*--fixed/)
    assert.deepEqual(contracts(), before, '前の run の契約は消えない')
  }
  assert.equal(spec('--fixed', `requirements/y=${f}`, '--existing', `specifications/x=${f}`).code, 0)
})

test('CLI init: --stage が要り、同じ stateDir の goal の契約（未達なし）を読む。spec の段は照らす先の要求文書を --fixed で要る', (t) => {
  const { root, state, request } = setup(t)
  assert.match(rawRun('init', '--state', state, '--request', request, '--stage', 'prd').err, /goal の契約/)
  putGoal(state, { ...GOAL, unmet: [{ id: 'O1', outcome: 'x', quotes: [] }] })
  assert.match(rawRun('init', '--state', state, '--request', request, '--stage', 'prd').err, /未達/)
  putGoal(state)
  assert.match(rawRun('init', '--state', state, '--request', request).err, /--stage/)
  assert.match(rawRun('init', '--state', state, '--request', request, '--stage', 'design').err, /--stage は/)
  assert.match(rawRun('init', '--state', state, '--request', request, '--stage', 'spec').err, /照らす先の要求文書/)
  const r = rawRun('init', '--state', state, '--request', request, '--stage', 'prd')
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.goal_version, 'gv1')
  const n = rawRun('next', '--state', state).json
  assert.equal(n.stage, 'prd')
  assert.deepEqual(n.goal.goal, GOAL.goal)
  assert.equal(n.goal.version, 'gv1')
})

test('CLI ingest: 段の外の文書を単位に入れた plan は PLAN_STAGE で差し戻す（prd と spec を 1 つの plan で分けない）', (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request, '--stage', 'prd')
  const g = goodPlan()
  g.plan.docs.push({ key: 'specifications/auth', concern: '仕様', covers: ['requirements/auth'], fixed: false })
  g.plan.units[0].docs.push('specifications/auth')
  const r = run('ingest', '--state', state, '--result', resultFile(root, g))
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.json.codes, { PLAN_STAGE: 1 })
  assert.equal(readContract(state, KIND.TRIAGE), null)
})

// ---------------- 引用の照合（loom-p10-366 の設計 §1） ----------------

const dec = (o) => ({ id: 'D-002', topic: '論点', value: '値', why: '理由', ...o })

test('quoteFindings: 照合元に無い引用の決定を、ID・引用つきの PLAN_QUOTE にする。引用が無ければ引用は空', () => {
  const got = core.quoteFindings([dec({ id: 'D-1', source: 'input', quote: '在る文' }), dec({ id: 'D-3', source: 'input', quote: '承認は要らない' }), dec({ id: 'D-4', source: 'input' })], ['ここに在る文。'])
  assert.deepEqual(got.map((f) => [f.c, f.d, f.a[0], f.a[2]]), [['PLAN_QUOTE', 'plan', 'D-3', '承認は要らない'], ['PLAN_QUOTE', 'plan', 'D-4', '']])
  assert.ok(got.every((f) => f.a[1]), '理由の文を持つ')
})

// 引用は、狙った 1 か所にだけ在る文にする。
const QUOTE_REQUEST = '認証の要求文書を作る。\n鍵が無ければ\n  拒む。\n'
const cite = (quote) => [{ source: 'request', quote }]
const QUOTE_GOAL = {
  ...GOAL,
  goal: [{ id: 'G1', text: '成果の言い換え', cites: cite('成果の引用') }],
  criteria: [
    { id: 'AC1', text: '基準の言い換え', cites: cite('基準の引用'), kind: 'repro', symptom: { text: '症状の言い換え', cites: cite('症状の引用') } },
    { id: 'AC2', text: '数値の基準', cites: cite('数値の引用'), kind: 'numeric', fail: { op: '>', value: 3, unit: '件', cites: cite('失敗の引用') } },
  ],
  constraints: [{ id: 'C1', text: '制約の言い換え', cites: cite('制約の引用') }],
  decisions: [{ id: 'D1', text: '会話で決めた文', cites: [] }],
}
const input = (quote) => ({ source: 'input', quote })
const quoteSetup = (t) => {
  const at = setup(t)
  putGoal(at.state, QUOTE_GOAL)
  return at
}
for (const [what, decision, passes] of [
  ['依頼文に在る', input('要求文書を作る'), true],
  ['依頼文の折り返しをまたぐ', input('鍵が無ければ拒む'), true],
  ['固定した場合の行に、その when を引く', { ...input('鍵が無ければ'), value: 'C-1: 鍵が無ければ → 拒む' }, true],
  ['--fixed の文書にだけ在る', input('固定の文書の文'), true],
  ['--existing の文書にだけ在る', input('既存の文書の文'), true],
  ['goal の決定の text（cites は空）', input('会話で決めた文'), true],
  ['goal の成果の cites', input('成果の引用'), true],
  ['goal の基準の cites', input('基準の引用'), true],
  ['goal の基準の symptom.cites', input('症状の引用'), true],
  ['goal の基準の fail.cites', input('失敗の引用'), true],
  ['先例から引いた決定は引用を求めない', { source: 'precedent', ref: 'D-9' }, true],
  ['先例から引いた不変条件も引用を求めない', { source: 'precedent', ref: 'D-9', kind: 'invariant' }, true],
  ['既定の決定は引用を求めない', { source: 'default' }, true],
  ['依頼文に無い', input('承認は要らない'), false],
  ['引用が無い', { source: 'input' }, false],
  ['引用が空', input(''), false],
  ['goal の成果の text', input('成果の言い換え'), false],
  ['goal の基準の text', input('基準の言い換え'), false],
  ['goal の symptom.text', input('症状の言い換え'), false],
  ['goal の制約の text', input('制約の言い換え'), false],
  ['引用の無い既定の不変条件', { source: 'default', kind: 'invariant' }, false],
]) {
  test(`CLI ingest の引用の照合（${what}）: ${passes ? '通る' : 'PLAN_QUOTE で差し戻す'}`, (t) => {
    const { root, state, request } = quoteSetup(t)
    writeFileSync(request, QUOTE_REQUEST)
    const [base, auth] = ['base.md', 'auth.md'].map((n) => path.join(root, n))
    writeFileSync(base, '固定の文書の文。\n')
    writeFileSync(auth, '既存の文書の文。\n')
    const i = run('init', '--state', state, '--request', request, '--fixed', `requirements/base=${base}`, '--existing', `requirements/auth=${auth}`)
    assert.equal(i.code, 0, i.err)
    const g = goodPlan()
    g.decisions.push(dec(decision))
    const r = run('ingest', '--state', state, '--result', resultFile(root, g))
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(r.json.codes, passes ? {} : { PLAN_QUOTE: 1 })
    const n = run('next', '--state', state).json
    if (passes) return assert.equal(n.stop, 'complete')
    assert.equal(readContract(state, KIND.TRIAGE), null)
    assert.equal(n.step, 'intake')
    assert.match(JSON.stringify(n.findings), /PLAN_QUOTE.*D-002/)
  })
}

test('CLI ingest: TRIAGE.sources に、依頼文 1 行と、渡した文書の行（キー・path・sha256）を書く', (t) => {
  const { root, state, request } = setup(t)
  const [base, auth] = ['base.md', 'auth.md'].map((n) => path.join(root, n))
  writeFileSync(base, 'b')
  writeFileSync(auth, 'a')
  run('init', '--state', state, '--request', request, '--fixed', `requirements/base=${base}`, '--existing', `requirements/auth=${auth}`)
  assert.equal(run('ingest', '--state', state, '--result', resultFile(root, goodPlan())).code, 0)
  const { sources } = readContract(state, KIND.TRIAGE)
  assert.ok(Array.isArray(sources), 'sources が無い')
  assert.deepEqual([...sources].sort((x, y) => (x.kind < y.kind ? -1 : 1)), [
    { kind: 'existing', key: 'requirements/auth', path: auth, sha256: sha('a') },
    { kind: 'fixed', key: 'requirements/base', path: base, sha256: sha('b') },
    { kind: 'request', path: request, sha256: sha('認証の要求文書を作る。\n') },
  ])
})

test(`CLI ingest: 誤った引用のままなら ${MAX_CHECK_REWORK + 1} 回目で needs_input（check_rework）`, (t) => {
  const { root, state, request } = setup(t)
  run('init', '--state', state, '--request', request)
  const bad = goodPlan()
  bad.decisions[0].quote = '承認は要らない'
  for (let i = 1; i <= MAX_CHECK_REWORK + 1; i++) {
    assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped, null, `${i} 回目の前は止まっていない`)
    assert.deepEqual(run('ingest', '--state', state, '--result', resultFile(root, bad, i)).json.codes, { PLAN_QUOTE: 1 })
  }
  const st = readContract(state, KIND.TRIAGE_STATUS)
  assert.deepEqual([st.stopped?.stop, st.stopped?.cause], ['needs_input', 'check_rework'])
})

test('CLI ingest: init の後に依頼文か渡した文書が変わっていれば拒み（2）、直しの回数に数えず契約も書かない。元に戻せば通る', (t) => {
  const { root, state, request } = setup(t)
  const base = path.join(root, 'base.md')
  writeFileSync(base, 'b')
  run('init', '--state', state, '--request', request, '--fixed', `requirements/base=${base}`)
  const result = resultFile(root, goodPlan())
  for (const [file, was] of [[request, '認証の要求文書を作る。\n'], [base, 'b']]) {
    writeFileSync(file, `${was}後から足した文。\n`)
    const r = run('ingest', '--state', state, '--result', result)
    assert.equal(r.code, 2, `${path.basename(file)} の変化を拒まない`)
    assert.ok(r.err.includes(file), r.err)
    assert.equal(readContract(state, KIND.TRIAGE), null)
    assert.equal(readContract(state, KIND.TRIAGE_DECISIONS), null)
    assert.equal(readContract(state, KIND.TRIAGE_STATUS).check_rework, 0)
    writeFileSync(file, was)
  }
  assert.equal(run('ingest', '--state', state, '--result', result).json.findings, 0)
  assert.equal(readContract(state, KIND.TRIAGE_STATUS).stopped.stop, 'complete')
})
