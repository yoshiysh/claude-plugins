// api.mjs の公開の面: export の全てが SURFACE の 4 つの類のちょうど 1 つに入ること、KIND の鍵、手がかりの操作、
// 関数の引数にスキル名や「誰が」を受ける口が無いこと（references/api.md「公開 API」「INV-3(a) のスキーマのテスト」の API の側、完了の条件 4）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { KIND, LedgerError, SURFACE, goalVerified, openLedger } from './api.mjs'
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
  bind: ['openLedger', 'readLatestOwn'],
  read: ['readContract', 'listContracts', 'readLog'],
  kinds: ['KIND'],
  pure: [
    'goalVerified', 'LedgerError', 'MAX_ATTEMPTS', 'UNIT_MAX_BYTES', 'addEvent', 'lineOf', 'packUnitsTo',
    'launchMismatches', 'unwrap', 'claimRow', 'sq', 'submitCmd', 'recordCall', 'closeCall', 'waveProgress', 'noProgress',
    'hashFiles', 'outsideChanges', 'freshFile', 'workflowSource',
    'canon', 'norm', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE', 'AUDIT_LAYERS', 'ROUTE_LAYERS', 'LAYER_MAP',
    // 受け入れ基準の種類の閉集合（goal の references/design.md「ledger の変更」）。
    'CRITERION_KINDS',
  ],
}
const KIND_KEYS = ['GOAL', 'LOOM_STATUS', 'GOAL_STATUS', 'DESIGN_STATUS', 'TEST_STATUS', 'IMPLEMENT_STATUS', 'VERIFY_STATUS', 'PROBE_STATUS', 'RETRO_STATUS', 'LOCATE_STATUS', 'AUDIT_STATUS', 'AUDIT_PHASE', 'PROBE_QUERY', 'PROBE_ANSWER', 'RETRO_QUERY', 'RETRO_ROUTES', 'DESIGN']
const LEDGER_OPS = [
  'withLock', 'init', 'load', 'loadOrNull', 'save', 'writeSnap', 'ownPath', 'ownExists', 'readOwn', 'writeOwn', 'linkOwn', 'appendOwn', 'writeLauncher', 'resultPath',
  'addHint', 'hints', 'ingest', 'claim', 'query', 'submit', 'writeContract', 'removeContract', 'log', 'retract',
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
  const fns = [
    ...exportsOfApi().filter((x) => x.type === 'function').map((x) => [x.name, x.src]),
    ...LEDGER_OPS.map((op) => [`Ledger.${op}`, L[op]]),
  ]
  assert.ok(fns.length > LEDGER_OPS.length)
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
