// api.mjs の公開の面: export の全てが SURFACE の 4 つの類のちょうど 1 つに入ること、KIND の鍵、手がかりの操作、
// 関数の引数にスキル名や「誰が」を受ける口が無いこと（references/api.md「公開 API」「INV-3(a) のスキーマのテスト」の API の側、完了の条件 4）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { KIND, LedgerError, SURFACE, coverIds, goalVerified, openLedger, openWorkspace, unitFileProblems } from './api.mjs'
import { makeState, skillFile, tmpRoot } from './test-harness.mjs'

// api.mjs の export の全て（名前・型・関数の文）。namespace import を置かないため（INV-1 の api.mjs の読み方）、子プロセスで読んで JSON で受ける。
function exportsOfApi() {
  const code = 'const m = await import(process.argv[1]); process.stdout.write(JSON.stringify(Object.entries(m).map(([name, v]) => ({ name, type: typeof v, src: typeof v === "function" ? String(v) : null }))))'
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, path.join(import.meta.dirname, 'api.mjs')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

// api.md の表のとおりの分類。
const EXPECTED = {
  bind: ['openLedger', 'openWorkspace', 'readLatestOwn'],
  read: ['readContract', 'listContracts', 'readLog', 'readAttached', 'readFindings', 'readFmRuns', 'readTodo', 'readRun', 'listRuns', 'scanRuns', 'readParentRef', 'readSelfRun', 'runsParent', 'runRepoOf', 'inputTexts'],
  kinds: ['KIND'],
  pure: [
    'goalVerified', 'probeQueryKinds', 'LedgerError', 'contentHash', 'MAX_ATTEMPTS', 'UNIT_MAX_BYTES', 'addEvent', 'lineOf', 'packUnitsTo',
    'launchMismatches', 'unwrap', 'claimRow', 'sq', 'submitCmd', 'recordCall', 'closeCall', 'waveProgress', 'noProgress',
    'hashFiles', 'outsideChanges', 'freshFile', 'workflowSource', 'pendingWorker',
    'canon', 'norm', 'isRel', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE',
    // 引用が triage の照合元に逐語で在るか（triage・flow・settle が共有する）。
    'quoteFound', 'goalQuotes',
    // テストの設計のケースと分け方（#414。test の design が形を、loom の test_design が網羅を照らす）。
    'caseId', 'caseFormProblems', 'caseCoverageProblems',
    // 層の引用の照合（audit と loom の段 driver が共有する。ledger の references/api.md「段・層・todo・指摘（P1）」）。
    'layerQuoteProblem',
    // goal の入力の指紋と、確定した goal の引用元の変化（goal の照合と loom の報告が共有する）。
    'GOAL_INPUT_KEYS', 'snapshotFile', 'readInputs', 'goalSourceChanges',
    // 受け入れ基準の種類の閉集合（goal の references/design.md「ledger の変更」）。
    'CRITERION_KINDS', 'REQUEST_ROLES', 'GOAL_JUDGMENT_FIELDS',
    // 振る舞いの固定の共有の判定（test の references/design.md「共有の判定（ledger の pure）」）。
    'pinSets', 'switchedTestFiles', 'invariantIds', 'unitInvariants',
    // 再現のテストの共有の判定（test の references/design.md「再現のテスト（#328）」の「共有の判定」）。
    'reproIds', 'reproSets', 'unitRepros',
    'TEST_DESIGN_SOURCES', 'testDesigned', 'stageReadsTestDesign', 'testDesignAsDesign', 'assignTests',
    // 実装の設計とテストの設計に共通の、効く先の id と、単位とファイルの割り当ての規則。
    'coverIds', 'unitFileProblems',
    // 仕様の ID の形と宣言行（design と test の設計の照合が共有する）、印の付いた宣言行（loom と draft が共有する）と、PRD の段の plan の判定（settle と draft と loom が共有する）、決定の版（flow と settle と loom が共有する）。
    'SPEC_ID', 'specIdsOf', 'TRACE_KINDS', 'specDeclaration', 'markedSpecIdsOf', 'isPrdPlan', 'repoDocOf', 'NO_FLOW', 'decisionsDigest',
    // 設計の依存と分離の照合（#261。design・implement と、生成するテストが共有する）。
    'BOUNDARY_MARK', 'isBoundaryTest', 'boundaryRulesOf', 'boundaryProblems', 'mergeBoundaryRules', 'boundaryTestOf',
    // repo のテストを子プロセスで流す口（implement と verify が共有する）。
    'runTest',
    // 数値の基準の共有の判定（verify の references/design.md「数値の判定（#329）」）。
    'numericIds', 'numericPasses', 'numericFailed', 'numericMeasureProblems', 'NUMERIC_MIN_RUNS', 'NUMERIC_MAX_RUNS', 'numericBaseState', 'numericAfterState',
    // 単位の不確かさの段（design の references/design.md「方式設計の対案と不確かな単位（#331）」）。
    'UNCERTAINTY',
    // formal-method-core の実行体の探し方（goal の引用の照合と loom の証拠の照合が共有する）。
    'CORE_INSTALL', 'assertProcessOk', 'crateTargetDir', 'resolveCoreBin', 'resolveCrateBin',
    // 再発を止める提案の層の順と形の照合（retro の references/design.md「再発を止める提案（#332）」）。
    'PREVENT_LEVELS', 'preventionProblems',
    // 子スキルの問いの推奨の 4 欄（ledger の references/api.md「問いの推奨（#379）」）。
    'advice', 'noAdvice', 'adviceProblems', 'adviceOf', 'attemptsAdvice', 'reworkLimitAdvice', 'roleAdvice',
    // 段・層・todo・指摘の語彙と導出（ledger の references/api.md「段・層・todo・指摘（P1）」）。
    'STAGE_IDS', 'STAGE_RANK', 'LAYER_IDS', 'LAYER_STAGE', 'STAGE_LAYERS', 'STAGE_DOC_KIND', 'FINDING_SEVERITIES', 'TODO_STATES', 'UNIT_ID', 'LOOM_CHECKS', 'VERIFY_CHECKS',
    'stageEntry', 'stageResets', 'stageRounds', 'openFindings', 'reordersSince', 'afterRound', 'findingsFile', 'followupsFile', 'beforeFile', 'afterFile', 'findingKey', 'boardProblems',
    // run の記録の語彙と判定（ledger の references/api.md「run の記録」）。
    'childAttempt', 'checkRunRow', 'unsettledOf', 'openHandsOf', 'childRowsOf', 'runTransition', 'failureClass', 'reopenGroundOf', 'RUN_ROW_KINDS', 'RUN_ROW_CLASSES', 'RUN_END_STATES', 'RUN_POLICIES', 'RUN_REQUESTS', 'RECORD_RULES',
  ],
}
const KIND_KEYS = ['GOAL', 'GOAL_REQUEST', 'LOOM_STATUS', 'GOAL_STATUS', 'DESIGN_STATUS', 'TEST_STATUS', 'TEST_DESIGN', 'IMPLEMENT_STATUS', 'VERIFY_STATUS', 'EXPERIMENT_RESULTS', 'PROBE_STATUS', 'RETRO_STATUS', 'LOCATE_STATUS', 'AUDIT_STATUS', 'AUDIT_PHASE', 'PROBE_QUERY', 'PROBE_ANSWER', 'RETRO_QUERY', 'DESIGN', 'TRIAGE', 'TRIAGE_DECISIONS', 'TRIAGE_STATUS', 'FLOW', 'FLOW_STATUS', 'SETTLE_RESOLUTIONS', 'SETTLE_STATUS', 'SETTLE_QUERY', 'DRAFT_STATUS', 'LOOM_TODO', 'LOOM_REVIEW', 'AUDIT_FINDINGS', 'VERIFY_FINDINGS', 'LOOM_FINDINGS', 'AUDIT_FOLLOWUPS', 'VERIFY_FOLLOWUPS', 'VERIFY_BEFORE', 'VERIFY_AFTER', 'RUN_PARENT', 'RUN_SELF']
const LEDGER_OPS = [
  'withLock', 'init', 'load', 'loadOrNull', 'save', 'writeSnap', 'ownPath', 'ownExists', 'readOwn', 'writeOwn', 'linkOwn', 'copyIn', 'removeOwn', 'appendOwn', 'ownDir', 'writeLauncher', 'resultPath',
  'addHint', 'hints', 'ingest', 'claim', 'query', 'submit', 'attach', 'writeContract', 'removeContract', 'log', 'decide', 'retract',
]

test('Goal の照合済み版は完了時に同じ契約版だけを受理する', () => {
  const goal = { version: 'v2' }
  const complete = { stopped: { stop: 'complete' }, verified_goal_version: 'v2' }
  assert.equal(goalVerified(goal, complete), true)
  assert.equal(goalVerified(goal, { ...complete, stopped: { stop: 'needs_input' } }), false)
  assert.equal(goalVerified(goal, { ...complete, verified_goal_version: 'v1' }), false)
  assert.equal(goalVerified(goal, { stopped: { stop: 'complete' } }), false)
  assert.equal(goalVerified(goal, null), false)
})

test('SURFACE は bind・read・kinds・pure の 4 つの類で、それぞれ api.md の表の名前と同じ集合', () => {
  assert.deepEqual(Object.keys(SURFACE).sort(), ['bind', 'kinds', 'pure', 'read'])
  for (const k of Object.keys(EXPECTED)) {
    assert.ok(Array.isArray(SURFACE[k]), `SURFACE.${k} は名前の配列`)
    assert.deepEqual([...SURFACE[k]].sort(), [...EXPECTED[k]].sort(), `SURFACE.${k}`)
  }
})

test('api.mjs の export は SURFACE 自身を除いて、どれも SURFACE の類のちょうど 1 つに入り、SURFACE の名前は全て export されている', () => {
  const all = exportsOfApi().map((x) => x.name)
  const exported = all.filter((n) => n !== 'SURFACE')
  assert.ok(all.includes('SURFACE'))
  for (const n of exported) {
    const homes = Object.keys(SURFACE).filter((k) => SURFACE[k].includes(n))
    assert.equal(homes.length, 1, `${n} は 1 つの類に入る（入る類: ${homes.join(',') || '無い'}）`)
  }
  for (const k of Object.keys(SURFACE)) for (const n of SURFACE[k]) assert.ok(all.includes(n), `SURFACE.${k} の ${n} が export されている`)
})

test('KIND は凍結した object で、登録簿の全ての種類の鍵を持つ', () => {
  assert.ok(Object.isFrozen(KIND))
  assert.deepEqual(Object.keys(KIND).sort(), [...KIND_KEYS].sort())
  assert.equal(new Set(Object.values(KIND)).size, KIND_KEYS.length, '値は重ならない')
})

const WORKSPACE_OPS = ['put', 'del', 'backup', 'restore', 'stash', 'unstash', 'sha', 'view']

test('openLedger が返す手がかりは api.md の表の操作を全て持つ', (t) => {
  const root = tmpRoot(t)
  const L = openLedger(skillFile(root, 'goal'), makeState(root))
  for (const op of LEDGER_OPS) assert.equal(typeof L[op], 'function', `Ledger.${op}`)
})

// 関数の文から引数の並びの文を取り、識別子を返す（文字列の literal と既定値の中の値は落とす）。class は constructor の引数。
function paramNames(fn) {
  let s = typeof fn === 'string' ? fn : String(fn)
  if (/^class\b/.test(s)) {
    const at = s.indexOf('constructor(')
    if (at < 0) return []
    s = s.slice(at + 'constructor'.length)
  }
  s = s.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
  const open = s.indexOf('(')
  const arrow = s.indexOf('=>')
  if (arrow >= 0 && (open < 0 || arrow < open)) return [s.slice(0, arrow).replace(/^async\s+/, '').trim()].filter(Boolean)
  let depth = 0
  let end = -1
  for (let i = open; i < s.length; i++) {
    if ('([{'.includes(s[i])) depth++
    else if (')]}'.includes(s[i])) { depth--; if (depth === 0) { end = i; break } }
  }
  const inside = s.slice(open + 1, end)
  // 既定値（= の右）は名前ではないので、同じ深さの , か閉じ括弧までを落とす。
  const names = []
  let d = 0
  let skipping = false
  let skipDepth = 0
  let word = ''
  const flush = () => { if (word && !skipping) names.push(word); word = '' }
  for (const ch of inside) {
    if ('([{'.includes(ch)) { flush(); d++; continue }
    if (')]}'.includes(ch)) { flush(); d--; if (skipping && d < skipDepth) skipping = false; continue }
    if (ch === '=') { flush(); skipping = true; skipDepth = d; continue }
    if (ch === ',' && skipping && d === skipDepth) { flush(); skipping = false; continue }
    if (/[\w$]/.test(ch)) word += ch
    else flush()
  }
  flush()
  return names.filter((n) => !/^\d/.test(n) && !['true', 'false', 'null', 'undefined'].includes(n))
}
const snake = (n) => n.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const WHO = /(^|_)(by|caller)(_|$)/

test('paramNames（このテストの道具）は、分割代入と既定値の引数から名前だけを取り、スキル名の引数を見つける', () => {
  assert.deepEqual(paramNames(function f(a, { b = 'x', c } = {}, d = 1) {}), ['a', 'b', 'c', 'd'])
  assert.deepEqual(paramNames((x) => x), ['x'])
  assert.deepEqual(paramNames(async (skillName, checkedBy) => 0), ['skillName', 'checkedBy'])
  assert.ok(paramNames((skillName) => 0).some((n) => /skill/i.test(n)))
  assert.ok(paramNames((checkedBy) => 0).some((n) => WHO.test(snake(n))))
})

test('api.mjs の全ての関数と手がかりの操作の引数の名前に、skill と「誰が」を表す語（by・caller）が無い', (t) => {
  const root = tmpRoot(t)
  const L = openLedger(skillFile(root, 'goal'), makeState(root))
  const W = openWorkspace(skillFile(root, 'design'), makeState(root, 'state2'))
  const fns = [
    ...WORKSPACE_OPS.map((op) => [`Workspace.${op}`, W[op]]),
    ...exportsOfApi().filter((x) => x.type === 'function').map((x) => [x.name, x.src]),
    ...LEDGER_OPS.map((op) => [`Ledger.${op}`, L[op]]),
  ]
  assert.ok(fns.length > LEDGER_OPS.length + WORKSPACE_OPS.length)
  for (const [name, fn] of fns) {
    for (const p of paramNames(fn)) {
      assert.ok(!/skill/i.test(p), `${name} の引数 ${p} がスキル名を受ける口に見える`)
      assert.ok(!WHO.test(snake(p)), `${name} の引数 ${p} が「誰が」を表す`)
    }
  }
})

test('ledger 自身の scripts の import.meta.url から開くと、予約の名前 ledger の持ち主として拒む', (t) => {
  const root = tmpRoot(t)
  assert.throws(() => openLedger(import.meta.url, makeState(root)), (e) => e instanceof LedgerError)
})

// ---------------- 振る舞いの固定の共有の判定（#327。test の references/design.md「共有の判定（ledger の pure）」） ----------------
// api.mjs の pure の関数を子プロセスで呼び、返り値を JSON で受ける（exportsOfApi と同じく namespace import を置かないため）。
// calls は引数の配列の配列。関数が export されていなければ { missing: true } を返す。
function callPure(name, calls) {
  const code = 'const m = await import(process.argv[1]); const f = m[process.argv[2]]; const calls = JSON.parse(process.argv[3]); process.stdout.write(JSON.stringify(typeof f === "function" ? { results: calls.map((a) => f(...a)) } : { missing: true }))'
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, path.join(import.meta.dirname, 'api.mjs'), name, JSON.stringify(calls)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.ok(!out.missing, `${name} が api.mjs の関数として export されていない`)
  return out.results
}
// JSON の引数に undefined を載せられないので、引数が undefined の呼び出しは子プロセスの側で作る。
function callPureUndefined(name) {
  const code = 'const m = await import(process.argv[1]); const f = m[process.argv[2]]; process.stdout.write(JSON.stringify(typeof f === "function" ? { result: f(undefined) } : { missing: true }))'
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, path.join(import.meta.dirname, 'api.mjs'), name], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.ok(!out.missing, `${name} が api.mjs の関数として export されていない`)
  return out.result
}

const unit = (id, { tests = [], pins = [], repros = [], test_uses = [], covers = [] } = {}) => ({ id, tests, pins, repros, test_uses, covers })
const crit = (id, kind, text = `${id} の本文`) => ({ id, text, cites: [{ source: 'request', quote: `${id} の引用` }], kind })
const goalOf = (criteria) => ({ schema: 1, version: 'g1', text: 't', goal: [], criteria, constraints: [], decisions: [], unmet: [] })

test('#327 ledger pinSets: pins は全ての単位の pins の和で、重複を除き、文字列の既定の順', () => {
  const [r] = callPure('pinSets', [[[
    unit('U2', { tests: ['src/b.pin.test.mjs', 'src/a.pin.test.mjs'], pins: ['src/b.pin.test.mjs', 'src/a.pin.test.mjs'] }),
    unit('U1', { tests: ['src/a.pin.test.mjs'], pins: ['src/a.pin.test.mjs'] }),
  ]]])
  assert.deepEqual(r.pins, ['src/a.pin.test.mjs', 'src/b.pin.test.mjs'])
})

test('#327 ledger pinSets: T は自分の tests から、どれかの単位の test_uses にあるものを除いたもの（除いた残りが全て pins なら pin_only）', () => {
  const [r] = callPure('pinSets', [[[
    // U1 の helper は U2 の test_uses にあるので T から除く。残りの T は pins だけ。
    unit('U1', { tests: ['src/p.test.mjs', 'src/helper.mjs'], pins: ['src/p.test.mjs'] }),
    unit('U2', { tests: ['src/b.test.mjs'], test_uses: ['src/helper.mjs'] }),
  ]]])
  assert.deepEqual(r.pin_only, ['U1'])
  assert.deepEqual(r.pins, ['src/p.test.mjs'])
})

test('#327 ledger pinSets: T が空の単位と、T の一部だけが pins の単位は pin_only に入らない。pin_only は id の文字列の既定の順', () => {
  const [r] = callPure('pinSets', [[[
    unit('U9', { tests: ['src/u9.pin.test.mjs'], pins: ['src/u9.pin.test.mjs'] }),
    // T の一部だけが pins。
    unit('U3', { tests: ['src/u3.test.mjs', 'src/u3.pin.test.mjs'], pins: ['src/u3.pin.test.mjs'] }),
    // tests が全て test_uses にあり、T が空（pins も無い）。
    unit('U4', { tests: ['src/shared.mjs'], test_uses: ['src/shared.mjs'] }),
    // tests が空。
    unit('U5'),
    unit('U10', { tests: ['src/u10.pin.test.mjs'], pins: ['src/u10.pin.test.mjs'] }),
  ]]])
  assert.deepEqual(r.pin_only, ['U10', 'U9'])
  assert.deepEqual(r.pins, ['src/u10.pin.test.mjs', 'src/u3.pin.test.mjs', 'src/u9.pin.test.mjs'])
})

test('#327 ledger pinSets: units が null か undefined なら空。無い配列の欄は空と読む', () => {
  const [fromNull, fromBare] = callPure('pinSets', [[null], [[{ id: 'U1' }]]])
  assert.deepEqual(fromNull, { pins: [], pin_only: [] })
  assert.deepEqual(fromBare, { pins: [], pin_only: [] })
  assert.deepEqual(callPureUndefined('pinSets'), { pins: [], pin_only: [] })
})

test('#529 ledger switchedTestFiles: test の契約のファイルから、どれかの単位の test_uses にあるものを除き、単位と指紋を付けて path の順に返す', () => {
  const units = [unit('U1', { tests: ['src/z.test.mjs', 'src/helper.mjs'] }), unit('U2', { tests: ['src/a.test.mjs'], test_uses: ['src/helper.mjs'] })]
  const status = { units: [
    { id: 'U1', tests_hash: [{ path: 'src/z.test.mjs', hash: 'hz' }, { path: 'src/helper.mjs', hash: 'hh' }] },
    { id: 'U2', tests_hash: [{ path: 'src/a.test.mjs', hash: 'ha' }] },
  ] }
  const [files, noStatus, noUnits] = callPure('switchedTestFiles', [[units, status], [units, null], [null, { units: [{ id: 'U3' }] }]])
  assert.deepEqual(files, [{ unit: 'U2', path: 'src/a.test.mjs', hash: 'ha' }, { unit: 'U1', path: 'src/z.test.mjs', hash: 'hz' }])
  assert.deepEqual([noStatus, noUnits], [[], []])
})

test('#327 ledger invariantIds: goal が null なら空の配列', () => {
  assert.deepEqual(callPure('invariantIds', [[null]]), [[]])
})

test('#327 ledger invariantIds: invariant 以外の種類を除き、criteria の順', () => {
  const goal = goalOf([crit('AC3', 'invariant'), crit('AC1', 'none'), crit('AC2', 'invariant')])
  assert.deepEqual(callPure('invariantIds', [[goal]]), [['AC3', 'AC2']])
})

test('#327 ledger unitInvariants: goal が null なら空の配列', () => {
  assert.deepEqual(callPure('unitInvariants', [[null, unit('U1', { tests: ['p'], pins: ['p'], covers: ['AC1'] })]]), [[]])
})

test('#327 ledger unitInvariants: unit.pins が空なら、covers に振る舞い不変の基準があっても空の配列', () => {
  const goal = goalOf([crit('AC1', 'invariant')])
  assert.deepEqual(callPure('unitInvariants', [[goal, unit('U1', { tests: ['t'], covers: ['AC1'] })]]), [[]])
})

test('#327 ledger unitInvariants: covers に無い基準と invariant 以外の基準を除き、criteria の順', () => {
  const goal = goalOf([crit('AC1', 'invariant'), crit('AC2', 'invariant'), crit('AC3', 'none'), crit('AC4', 'invariant')])
  const u = unit('U1', { tests: ['p'], pins: ['p'], covers: ['AC4', 'AC3', 'AC1'] })
  assert.deepEqual(callPure('unitInvariants', [[goal, u]]), [[{ id: 'AC1', text: 'AC1 の本文' }, { id: 'AC4', text: 'AC4 の本文' }]])
})

test('#327 ledger unitInvariants: 返す要素は id と text だけで、cites・kind などの欄を持たない', () => {
  const goal = goalOf([{ ...crit('AC1', 'invariant'), extra: 'x' }])
  const [[only]] = callPure('unitInvariants', [[goal, unit('U1', { tests: ['p'], pins: ['p'], covers: ['AC1'] })]])
  assert.deepEqual(Object.keys(only).sort(), ['id', 'text'])
})

// ---------------- #328 再現のテスト（test の references/design.md「再現のテスト（#328）」の「共有の判定」） ----------------
const rcrit = (id, kind = 'repro') => ({ id, kind, text: `${id} の本文`, ...(kind === 'repro' ? { symptom: { text: `${id} の症状`, cites: [] } } : {}) })
const rgoal = (criteria, version = 'gv1') => ({ version, criteria })
const srow = (criterion, verdict, goal_version = 'gv1') => ({ criterion, goal_version, verdict })

const ncrit = (id) => ({ id, kind: 'numeric', text: `${id} の本文`, fail: { op: '>', value: 200, unit: 'ms', cites: [] } })
const nrow = (criterion, phase, key, over = {}) => ({ criterion, phase, key, verdict: null, threshold: 'met', reasons: [], unit: 'ms', base: null, after: null, review: { verdict: 'sound', limiter: 'cpu', checks: {}, summary: 's' }, ...over })

test('#329 ledger numericIds・numericPasses: 数値の基準の id と、合格の式（吟味 sound・閾値 met・悪化と判断不能でない）', () => {
  assert.deepEqual(callPure('numericIds', [[rgoal([ncrit('N1'), rcrit('R1'), ncrit('N2')])], [null]]), [['N1', 'N2'], []])
  const ok = nrow('N1', 'after', 'k', { verdict: 'improved' })
  const rows = [ok, { ...ok, verdict: null }, { ...ok, verdict: 'no_difference' }, { ...ok, verdict: 'regressed' }, { ...ok, verdict: 'inconclusive' }, { ...ok, threshold: 'failed' }, { ...ok, threshold: 'inconclusive' }, { ...ok, review: null }, { ...ok, review: { verdict: 'inconclusive' } }]
  assert.deepEqual(callPure('numericPasses', rows.map((r) => [r])), [true, true, true, false, false, false, false, false, false])
})

test('#329 ledger numericBaseState: 今の goal の版の base の行を sound・inconclusive・missing に分ける', () => {
  const goal = rgoal([ncrit('N1'), ncrit('N2'), ncrit('N3'), ncrit('N4')])
  const st = { numeric: [nrow('N1', 'base', 'gv1'), nrow('N2', 'base', 'gv1', { verdict: 'inconclusive', reasons: ['errors'] }), nrow('N3', 'base', 'old'), nrow('N4', 'after', 'gv1')] }
  const [r] = callPure('numericBaseState', [[goal, st]])
  assert.deepEqual([r.sound, r.inconclusive.map((x) => [x.id, x.reasons]), r.missing], [['N1'], [['N2', ['errors']]], ['N3', 'N4']])
})

test('#329 ledger numericFailed: 閾値を満たさないか悪化した行だけが失敗。判断不能・合格・null は失敗でない', () => {
  const f = (row) => callPure('numericFailed', [[row]])[0]
  assert.equal(f({ threshold: 'failed', verdict: null }), true)
  assert.equal(f({ threshold: 'met', verdict: 'regressed' }), true)
  for (const row of [{ threshold: 'met', verdict: 'improved' }, { threshold: 'inconclusive', verdict: 'inconclusive' }, { threshold: 'met', verdict: null }, null, undefined]) assert.equal(f(row), false)
})

test('#329 ledger numericMeasureProblems: goal に依らない形（空・非配列・非 object・criterion・argv・runs の範囲・知らない欄）を拒む', () => {
  const p = (raw) => callPure('numericMeasureProblems', [[raw]])[0]
  const ok = { criterion: 'N1', argv: ['node', 'b.mjs'], runs: 5 }
  assert.deepEqual(p([ok, { criterion: 'N2', argv: ['x'] }]), [])
  for (const raw of [null, {}, [], [1], [{ argv: ['x'] }], [{ criterion: 'N1' }], [{ ...ok, argv: [] }], [{ ...ok, argv: ['x', ''] }], [{ ...ok, runs: 4 }], [{ ...ok, runs: 31 }], [{ ...ok, runs: 5.5 }], [{ ...ok, extra: 1 }]]) assert.ok(p(raw).length, JSON.stringify(raw))
})

test('#329 ledger numericAfterState: 今の実装の指紋の after の行を failed・inconclusive・passed・missing に分ける', () => {
  const goal = rgoal([ncrit('N1'), ncrit('N2'), ncrit('N3'), ncrit('N4'), ncrit('N5')])
  const st = { impl_key: 'k1', numeric: [nrow('N1', 'after', 'k1', { verdict: 'improved' }), nrow('N2', 'after', 'k1', { verdict: 'regressed' }), nrow('N3', 'after', 'k1', { threshold: 'failed' }), nrow('N4', 'after', 'k1', { verdict: 'inconclusive' }), nrow('N5', 'after', 'old')] }
  const [r] = callPure('numericAfterState', [[goal, st]])
  assert.deepEqual([r.passed, r.failed.map((x) => x.id), r.inconclusive.map((x) => x.id), r.missing], [['N1'], ['N2', 'N3'], ['N4'], ['N5']])
})

test('#329 ledger numericAfterState: 基準側が判断不能のまま進めた基準は、実装の後がきれいでも判断不能（base_inconclusive）', () => {
  const goal = rgoal([ncrit('N1'), ncrit('N2')])
  const st = { impl_key: 'k1', numeric: [nrow('N1', 'base', 'gv1', { verdict: 'inconclusive', review: null }), nrow('N1', 'after', 'k1', { verdict: 'improved' }), nrow('N2', 'base', 'gv1'), nrow('N2', 'after', 'k1', { verdict: 'improved' })] }
  const [r] = callPure('numericAfterState', [[goal, st]])
  assert.deepEqual([r.passed, r.inconclusive.map((x) => [x.id, x.reasons[0]])], [['N2'], [['N1', 'base_inconclusive']]])
  // 基準側が判断不能でも、実装の後が閾値に当たれば failed（判断不能に隠さない）
  const st2 = { impl_key: 'k1', numeric: [nrow('N1', 'base', 'gv1', { verdict: 'inconclusive', review: null }), nrow('N1', 'after', 'k1', { threshold: 'failed' })] }
  assert.deepEqual(callPure('numericAfterState', [[rgoal([ncrit('N1')]), st2]])[0].failed.map((x) => x.id), ['N1'])
})

test('#328 ledger reproIds: 引数が goal だけなら kind が repro の基準の id（criteria の順）。null は空', () => {
  const goal = rgoal([rcrit('AC2'), rcrit('AC1', 'invariant'), rcrit('AC3')])
  assert.deepEqual(callPure('reproIds', [[goal], [null]]), [['AC2', 'AC3'], []])
})

test('#328 ledger reproIds: verifyStatus があれば、今の goal の版の行で reproduced の基準だけ', () => {
  const goal = rgoal([rcrit('AC1'), rcrit('AC2'), rcrit('AC3')])
  const st = { symptom: [srow('AC1', 'reproduced'), srow('AC2', 'not_reproduced'), srow('AC3', 'reproduced', 'old')] }
  assert.deepEqual(callPure('reproIds', [[goal, st]]), [['AC1']])
})

test('#328 ledger reproSets: 全ての単位の repros の和（重複を除き既定の順）。無い欄・null は空', () => {
  assert.deepEqual(callPure('reproSets', [[[{ id: 'U1', repros: ['b', 'a'] }, { id: 'U2', repros: ['a'] }, { id: 'U3' }]], [null]]), [{ repros: ['a', 'b'] }, { repros: [] }])
})

test('#328 ledger unitRepros: repros を持つ単位の covers にある repro の基準の id・text・symptom だけ（criteria の順）', () => {
  const goal = rgoal([rcrit('AC1'), rcrit('AC2', 'invariant'), rcrit('AC3')])
  const u = { id: 'U1', repros: ['r.test.mjs'], covers: ['AC3', 'AC1', 'AC2'] }
  assert.deepEqual(callPure('unitRepros', [[goal, u], [goal, { id: 'U2', covers: ['AC1'] }], [null, u]]), [
    [{ id: 'AC1', text: 'AC1 の本文', symptom: 'AC1 の症状' }, { id: 'AC3', text: 'AC3 の本文', symptom: 'AC3 の症状' }], [], [],
  ])
})

// ---------------- 単位とファイルの割り当ての共通の規則（references/api.md「pure」の coverIds・unitFileProblems） ----------------
test('coverIds: 基準と制約の id。どちらも無ければ目標の項の id。goal が無ければ空', () => {
  const goal = { goal: [{ id: 'G1' }], criteria: [{ id: 'AC1' }], constraints: [{ id: 'D1' }] }
  assert.deepEqual(coverIds(goal), ['AC1', 'D1'])
  assert.deepEqual(coverIds({ ...goal, criteria: [] }), ['D1'])
  assert.deepEqual(coverIds({ ...goal, criteria: [], constraints: [] }), ['G1'])
  assert.deepEqual(coverIds(null), [])
})

const FILE_CTX = { coverIds: ['AC1', 'AC2', 'AC3'], invariants: ['AC2'], repros: ['AC3'] }
const PIN = 'src/pin.test.mjs'
const NEG = 'src/neg.test.mjs'
const u1 = (o = {}) => ({ id: 'U1', paths: ['src/a.mjs'], tests: ['src/a.test.mjs', PIN, NEG], pins: [PIN], repros: [NEG], test_uses: [], covers: ['AC1', 'AC2', 'AC3'], ...o })
const u2 = (o = {}) => ({ id: 'U2', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], covers: ['AC1'], ...o })

test('unitFileProblems: 規則に合う単位を通す。paths の無い単位（テストの設計）と、自分の tests を test_uses に挙げる単位も通す', () => {
  assert.deepEqual(unitFileProblems([u1(), u2()], FILE_CTX), [])
  assert.deepEqual(unitFileProblems([u1({ paths: undefined }), u2({ paths: undefined, test_uses: ['src/b.test.mjs'] })], FILE_CTX), [])
})

// 期待は返る問題の全て。1 つの規則だけに当たる入力にする。
const BAD_UNIT_FILES = {
  'id の形': [[u1(), u2({ id: 'U0' })], ['単位の id が U<数> でない: U0']],
  'id の重複': [[u1(), u2({ id: 'U1' })], ['単位の id の重複: U1']],
  'paths の絶対 path': [[u1({ paths: ['/a.mjs'] })], ['U1: repo からの相対 path でない: /a.mjs']],
  'tests の repo の外へ出る path': [[u1(), u2({ tests: ['../b.test.mjs'] })], ['U2: repo からの相対 path でない: ../b.test.mjs']],
  '. の区切りを持つ path': [[u1({ paths: ['./src/a.mjs'] })], ['U1: repo からの相対 path でない: ./src/a.mjs']],
  '\\ を含む path': [[u1({ paths: ['src\\a.mjs'] })], ['U1: repo からの相対 path でない: src\\a.mjs']],
  'paths と tests をまたぐ 2 つの持ち主': [[u1(), u2({ tests: ['src/a.mjs'] })], ['src/a.mjs を U1 と U2 の 2 つが持つ']],
  'path の祖先': [[u1(), u2({ tests: ['src/a.mjs/x.mjs'] })], ['U1 の src/a.mjs は U2 の src/a.mjs/x.mjs の祖先（ファイルの下に path を置けない）']],
  'covers が空': [[u1(), u2({ covers: [] })], ['U2: covers が空（どの基準・制約に効くかが無い）']],
  '実在しない covers': [[u1(), u2({ covers: ['AC9'] })], ['U2: 実在しない基準・制約: AC9']],
  'tests に無い pins': [[u1({ pins: [PIN, 'x.mjs'] })], ['U1: pins が tests に無い: x.mjs']],
  'tests に無い repros': [[u1({ repros: [NEG, 'x.mjs'] })], ['U1: repros が tests に無い: x.mjs']],
  'test_uses にある pins': [[u1(), u2({ test_uses: [PIN] })], [`U1: pins の ${PIN} が U2 の test_uses にある（固定のファイルは単独で流すため test_uses に置かない）`]],
  'test_uses にある repros': [[u1(), u2({ test_uses: [NEG] })], [`U1: repros の ${NEG} が U2 の test_uses にある（再現のファイルは単独で流すため test_uses に置かない）`]],
  'pins と repros の重なり': [[u1({ repros: [NEG, PIN] })], [`U1: repros と pins の両方に挙がっている: ${PIN}`]],
  '基準を covers に持たない pins': [[u1(), u2({ pins: ['src/b.test.mjs'] })], ['U2: pins を持つが、振る舞い不変の基準を covers に持たない']],
  '基準を covers に持たない repros': [[u1(), u2({ repros: ['src/b.test.mjs'] })], ['U2: repros を持つが、再現の基準を covers に持たない']],
  'pins の無い振る舞い不変の基準': [[u1({ pins: [] })], ['振る舞い不変の基準 AC2 を固定するテストのファイル（pins）を持つ単位が無い']],
  'repros の無い再現の基準': [[u1({ repros: [] })], ['再現の基準 AC3 の症状を再現するテストのファイル（repros）を持つ単位が無い']],
  'doc の単位だけが持つ pins と repros': [[u1({ kind: 'doc' })], ['振る舞い不変の基準 AC2 を固定するテストのファイル（pins）を持つ単位が無い', '再現の基準 AC3 の症状を再現するテストのファイル（repros）を持つ単位が無い']],
}
for (const [name, [units, want]] of Object.entries(BAD_UNIT_FILES)) {
  test(`unitFileProblems の拒否: ${name}`, () => assert.deepEqual(unitFileProblems(units, FILE_CTX), want))
}

test('unitFileProblems: 壊れた形でも投げずに拒む。units が配列でなければ、基準を受ける単位が無いことだけを返す', () => {
  for (const bad of [null, 1, 'U1', {}, { id: null }, { id: ['U1'] }, { id: 'U1' }, { id: 'U1', paths: 'a', tests: [null, 1], pins: 1, repros: {}, test_uses: 'x', covers: [null] }]) {
    assert.ok(unitFileProblems([bad], { coverIds: ['AC1'] }).length, JSON.stringify(bad))
  }
  assert.deepEqual(unitFileProblems(null), [])
  assert.equal(unitFileProblems(null, FILE_CTX).length, 2)
})
