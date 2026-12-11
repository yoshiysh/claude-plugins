// loom の Workflow source が持つ写しの区間（<wave-loop>・<ledger-checks>）が ledger の正本（ledger/scripts/canon.mjs）と同じ文であることを照らす
// （.agents/skills/ledger/references/api.md「写しの正本と一致のテスト」、完了の条件 5）。
// 複数のスキルのファイルを読むので、配布物に入らないリポジトリ直下の tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const CANON = path.join(ROOT, '.agents', 'skills', 'ledger', 'scripts', 'canon.mjs')
// loom.md の決定 3 の 11 と決定 9 の issue と、prd-spec 分割の内部スキル triage・flow・settle・draft（S3・S4・S6・S7）。
const LOOM_NAMES = ['loom', 'ledger', 'goal', 'design', 'test', 'implement', 'verify', 'audit', 'probe', 'retro', 'locate', 'issue', 'triage', 'flow', 'settle', 'draft']
const WAVE = ['// <wave-loop>', '// </wave-loop>']
const CHECKS = ['// <ledger-checks>', '// </ledger-checks>']

// 区間の印の行をちょうど 1 つずつ、始まりを先に持つかを照らし、区間の行（印の行は含めない）と始まりの行の番号（0 始まり）を返す。
function region(text, [open, close], where) {
  const lines = text.split('\n')
  const starts = lines.flatMap((l, i) => (l.trim() === open ? [i] : []))
  const ends = lines.flatMap((l, i) => (l.trim() === close ? [i] : []))
  if (starts.length !== 1 || ends.length !== 1) return { problem: `${where}: 「${open}」が ${starts.length} 個、「${close}」が ${ends.length} 個（ちょうど 1 つずつ要る）` }
  if (!(starts[0] < ends[0])) return { problem: `${where}: 「${open}」が「${close}」より前に無い` }
  return { start: starts[0], lines: lines.slice(starts[0] + 1, ends[0]), all: lines, end: ends[0] }
}
// <wave-loop> の照らす本文: 行全体が // の注釈の行と、rowsOk の宣言の文（「const rowsOk =」の行と続く字下げの継続の行）を除く。行の番号（1 始まり）を保つ。
function waveBody(r) {
  const out = []
  for (let i = 0; i < r.lines.length; i++) {
    if (/^\s*\/\//.test(r.lines[i])) continue
    if (/^const rowsOk\s*=/.test(r.lines[i])) {
      while (i + 1 < r.lines.length && /^\s+\S/.test(r.lines[i + 1])) i++
      continue
    }
    out.push({ n: r.start + 2 + i, text: r.lines[i] })
  }
  return out
}
// 最初に違う行（source の行番号）。同じなら null。
function firstDiff(src, canon) {
  const n = Math.max(src.length, canon.length)
  for (let i = 0; i < n; i++) {
    if (!src[i] || !canon[i] || src[i].text !== canon[i].text) return src[i] ? src[i].n : src.length ? src[src.length - 1].n + 1 : 0
  }
  return null
}
// 区間の中で宣言する名前（行頭の const・let・var・function・class）。
const declared = (lines) => lines.flatMap((l) => { const m = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(l); return m ? [m[1]] : [] })

// 1 つの Workflow source の写しの違反を { path, region, line, why } の配列で返す（api.md の一致のテストの 3 つ目まで）。
function copyProblems(srcText, canonText, where) {
  const out = []
  const cw = region(canonText, WAVE, 'canon.mjs')
  const cc = region(canonText, CHECKS, 'canon.mjs')
  if (cw.problem || cc.problem) return [{ path: 'canon.mjs', region: cw.problem ? 'wave-loop' : 'ledger-checks', line: 0, why: cw.problem || cc.problem }]
  const sw = region(srcText, WAVE, where)
  if (sw.problem) out.push({ path: where, region: 'wave-loop', line: 0, why: sw.problem })
  else {
    const d = firstDiff(waveBody(sw), waveBody(cw))
    if (d !== null) out.push({ path: where, region: 'wave-loop', line: d, why: '<wave-loop> の本文が正本と違う' })
  }
  const names = new Set(declared(cc.lines))
  const lines = srcText.split('\n')
  const hasChecks = lines.some((l) => l.trim() === CHECKS[0] || l.trim() === CHECKS[1])
  let inside = () => false
  if (hasChecks) {
    const sc = region(srcText, CHECKS, where)
    if (sc.problem) out.push({ path: where, region: 'ledger-checks', line: 0, why: sc.problem })
    else {
      const toRows = (r) => r.lines.map((text, i) => ({ n: r.start + 2 + i, text }))
      const d = firstDiff(toRows(sc), toRows(cc))
      if (d !== null) out.push({ path: where, region: 'ledger-checks', line: d, why: '<ledger-checks> の区間が正本と違う' })
      inside = (i) => i > sc.start && i < sc.end
    }
  }
  lines.forEach((l, i) => {
    if (inside(i)) return
    for (const n of declared([l])) if (names.has(n)) out.push({ path: where, region: 'ledger-checks', line: i + 1, why: `区間の外のトップレベルに正本の区間の名前 ${n} を宣言する` })
  })
  return out
}

// loom の Workflow source（未公開は scripts/*.js の export const meta を持つもの、公開後は plugins/loom/workflows/<loom の名前>-run.js）と、役を持つスキル。
// plugin loom には台帳を使わないスキル（prd-spec など）の Workflow source も同居するので、workflows/ からは loom の名前のものだけを拾う。
function loomSkills() {
  return LOOM_NAMES.filter((n) => n !== 'ledger' && existsSync(path.join(ROOT, '.agents', 'skills', n)))
}
function loomSources() {
  const out = []
  for (const n of loomSkills()) {
    const dir = path.join(ROOT, '.agents', 'skills', n)
    if (lstatSync(dir).isSymbolicLink()) continue
    const scripts = path.join(dir, 'scripts')
    if (!existsSync(scripts)) continue
    for (const f of readdirSync(scripts).filter((x) => x.endsWith('.js')).sort()) {
      const p = path.join(scripts, f)
      if (/^export const meta\b/m.test(readFileSync(p, 'utf8'))) out.push(p)
    }
  }
  return [...out, ...ownWorkflowSources(path.join(ROOT, 'plugins', 'loom', 'workflows'))]
}
// plugin の workflows/ のうち loom の名前の <name>-run.js（ledger を除く）だけを path の配列で返す。
function ownWorkflowSources(wf) {
  const own = new Set(LOOM_NAMES.filter((n) => n !== 'ledger').map((n) => `${n}-run.js`))
  return existsSync(wf) ? readdirSync(wf).filter((x) => own.has(x)).sort().map((f) => path.join(wf, f)) : []
}

test('役を持つ loom のスキル（scripts/roles.json が在る）は、未公開の間は scripts/ に Workflow source を 1 つ以上持つ', () => {
  for (const n of loomSkills()) {
    const dir = path.join(ROOT, '.agents', 'skills', n)
    if (lstatSync(dir).isSymbolicLink() || !existsSync(path.join(dir, 'scripts', 'roles.json'))) continue
    const own = loomSources().filter((p) => p.startsWith(path.join(dir, 'scripts') + path.sep))
    assert.ok(own.length > 0, `${n} は roles.json を持つが scripts/ に Workflow source が無い`)
  }
})

test('全ての loom の Workflow source の写しの区間は正本と同じ文（違反は path・区間・最初に違う行番号で返す）', () => {
  const canon = readFileSync(CANON, 'utf8')
  const problems = loomSources().flatMap((p) => copyProblems(readFileSync(p, 'utf8'), canon, path.relative(ROOT, p)))
  assert.deepEqual(problems, [])
})

test('probe-run.js と audit-run.js の共有検査（SEVERITIES・CLAIM_KINDS・AUDIT_EVIDENCE_LEVELS・checkGroups）が同じ文・同じ値', () => {
  const auditPath = path.join(ROOT, 'plugins', 'loom', 'workflows', 'audit-run.js')
  const probePath = path.join(ROOT, 'plugins', 'loom', 'workflows', 'probe-run.js')
  const extract = (p) => {
    const s = readFileSync(p, 'utf8')
    const body = s.slice(s.indexOf('// <checks>'), s.indexOf('// </checks>'))
    return new Function(`${body}\nreturn { SEVERITIES, CLAIM_KINDS, AUDIT_EVIDENCE_LEVELS, checkGroups }`)()
  }
  const a = extract(auditPath)
  const p = extract(probePath)
  assert.deepEqual(p.SEVERITIES, a.SEVERITIES)
  assert.deepEqual(p.CLAIM_KINDS, a.CLAIM_KINDS)
  assert.deepEqual(p.AUDIT_EVIDENCE_LEVELS, a.AUDIT_EVIDENCE_LEVELS)
  assert.equal(String(p.checkGroups), String(a.checkGroups))
})

test('const LIMITS を持つ全ての loom Workflow source で meta.limits と LIMITS が一致する', () => {
  for (const p of loomSources()) {
    const s = readFileSync(p, 'utf8')
    if (!/^const LIMITS\s*=/m.test(s)) continue
    const metaMatch = /^export const meta\s*=\s*(\{[\s\S]*?\n\})/m.exec(s)
    assert.ok(metaMatch, `${path.relative(ROOT, p)}: export const meta が見つからない`)
    const meta = new Function(`return (${metaMatch[1]})`)()
    const limitsLine = s.split('\n').find((l) => /^const LIMITS\s*=/.test(l))
    const limits = new Function(`${limitsLine}; return LIMITS`)()
    assert.deepEqual(limits, meta.limits, `${path.relative(ROOT, p)}: LIMITS と meta.limits が食い違っている`)
  }
})

// ---------------- 照合の道具自身の負例（docs/guidelines/testing.md「検査ツール自身にも負例」） ----------------

// 正本から作った source の見本。<wave-loop> は正本の区間をそのまま、rowsOk の宣言と注釈だけを足す。
function sampleSource(canon, { withChecks = false } = {}) {
  const cw = region(canon, WAVE, 'canon.mjs')
  const cc = region(canon, CHECKS, 'canon.mjs')
  return [
    "export const meta = { name: 'fixture' }",
    ...(withChecks ? [CHECKS[0], ...cc.lines, CHECKS[1]] : []),
    WAVE[0],
    '// 写しの注釈は違ってよい',
    'const rowsOk = (rows) => Array.isArray(rows)',
    '  && rows.length > 0',
    ...cw.lines,
    WAVE[1],
    'return {}',
  ].join('\n')
}

test('照合の道具: 正本から作った source は違反 0 件で、<wave-loop> の 1 行を変えると path・区間・その行の番号で返す', () => {
  const canon = readFileSync(CANON, 'utf8')
  assert.deepEqual(copyProblems(sampleSource(canon), canon, 'x.js'), [])
  assert.deepEqual(copyProblems(sampleSource(canon, { withChecks: true }), canon, 'x.js'), [])
  const lines = sampleSource(canon).split('\n')
  const at = lines.findIndex((l, i) => i > lines.indexOf(WAVE[0]) + 4 && l.trim() && !/^\s*\/\//.test(l))
  lines[at] = `${lines[at]} // 足した`
  assert.deepEqual(copyProblems(lines.join('\n'), canon, 'x.js'), [{ path: 'x.js', region: 'wave-loop', line: at + 1, why: '<wave-loop> の本文が正本と違う' }])
})

test('照合の道具: 印が無い・2 つある・順が逆の <wave-loop> を違反にする', () => {
  const canon = readFileSync(CANON, 'utf8')
  const src = sampleSource(canon)
  for (const bad of [src.replace(WAVE[0], '// x'), `${src}\n${WAVE[0]}`, src.replace(WAVE[0], 'TMP').replace(WAVE[1], WAVE[0]).replace('TMP', WAVE[1])]) {
    const ps = copyProblems(bad, canon, 'x.js')
    assert.equal(ps.length >= 1, true)
    assert.equal(ps[0].region, 'wave-loop')
  }
})

test('照合の道具: <ledger-checks> の区間が正本と違う source と、区間の外のトップレベルに正本の名前を宣言する source を違反にする', () => {
  const canon = readFileSync(CANON, 'utf8')
  const name = declared(region(canon, CHECKS, 'canon.mjs').lines)[0]
  assert.ok(name, '正本の区間は名前を宣言する')
  const changed = sampleSource(canon, { withChecks: true }).replace(CHECKS[1], `const extra = 1\n${CHECKS[1]}`)
  assert.ok(copyProblems(changed, canon, 'x.js').some((p) => p.region === 'ledger-checks' && p.line > 0))
  for (const withChecks of [false, true]) {
    const outside = `${sampleSource(canon, { withChecks })}\nconst ${name} = null`
    const ps = copyProblems(outside, canon, 'x.js')
    assert.ok(ps.some((p) => p.region === 'ledger-checks' && p.why.includes(name)), JSON.stringify(ps))
  }
})

test('照合の道具: 一時ディレクトリの source のファイルを読んでも同じ結果を返す（ファイルの読み方に依らない）', (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-copies-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const canon = readFileSync(CANON, 'utf8')
  mkdirSync(path.join(d, 'scripts'))
  writeFileSync(path.join(d, 'scripts', 'goal.js'), sampleSource(canon))
  assert.deepEqual(copyProblems(readFileSync(path.join(d, 'scripts', 'goal.js'), 'utf8'), canon, 'goal.js'), [])
})

test('選別: workflows/ からは loom の名前の <name>-run.js だけを拾い、同居する prd-spec.js・ledger-run.js・他のファイルを拾わない', (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-copies-wf-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  for (const f of ['prd-spec.js', 'goal-run.js', 'ledger-run.js', 'other.js', 'audit-run.mjs']) writeFileSync(path.join(d, f), '')
  assert.deepEqual(ownWorkflowSources(d), [path.join(d, 'goal-run.js')])
  assert.deepEqual(ownWorkflowSources(path.join(d, 'missing')), [])
})

// ---------------- 正本の構造確認 ----------------

test('<wave-loop> と <ledger-checks> の正本（canon.mjs）が区間の印と必須の定義を持つ', () => {
  const text = readFileSync(CANON, 'utf8')
  const cw = region(text, WAVE, 'canon.mjs')
  const cc = region(text, CHECKS, 'canon.mjs')
  assert.equal(cw.problem, undefined, cw.problem)
  assert.equal(cc.problem, undefined, cc.problem)
  const wLines = waveBody(cw).map((x) => x.text)
  assert.ok(wLines.some((l) => l.startsWith('const ROW_SCHEMA = ')) && wLines.some((l) => l.includes('for (;;) {')), '<wave-loop> 正本に ROW_SCHEMA と波のループがある')
  const c = new Function(`${cc.lines.join('\n')}\nreturn { AUDIT_LAYERS, ROUTE_LAYERS, LAYER_MAP, quoteProblem }`)()
  assert.equal(c.AUDIT_LAYERS.length, 5)
  assert.equal(c.ROUTE_LAYERS.length, 4)
  assert.equal(typeof c.quoteProblem, 'function')
})
