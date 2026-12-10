// flow の CLI（docs/design/prd-spec-split.md「スキルの一覧」の flow）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（前段の triage が complete のとき FLOW_STATUS を作る）・begin（flowFramer の波の入力を返す。完了か止まりなら step が null）・
// check（flowFramer の結果の検査と契約への書き出し）。loom の next はこの CLI を呼ばない（SKILL.md が呼ぶ）。
// main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import { CAUSES, MAX_CHECK_REWORK, canonicalJson, checkFlow, invariantsOf, rewrittenIds, routeOf, sha256 } from './flow-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FILES = { flow: 'flow.json', status: 'status.json' }
const FINDINGS = 'findings.json'
const DRAFT = 'draft.json'
const LINT = 'lint.json'
const RESULT = 'result.json'
const OPEN_ID = /^O-F\d+$/
const FLAGS = { init: ['state'], begin: ['state'], check: ['state', 'result'] }

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => {
  if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`)
  return o[k]
}
const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const realOr = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const readJson = (f, what) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch (e) {
    throw fail(`${what} を JSON として読めない: ${f}（${e.message}）`)
  }
}
function rejectInside(stateArg, files) {
  const root = path.resolve(stateArg)
  const bad = files.filter((f) => inside(root, path.resolve(f)) || inside(root, realOr(path.resolve(f))))
  if (bad.length) throw fail('入力ファイルが stateDir の中にある（stateDir の外に置く。何も書いていない）', { inside: bad })
}

const statusBase = () => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  flow_digest: null, decisions_digest: null, resolutions_digest: null, rewritten: [], restored: false, notices: [],
  findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'draft',
})
const statusOf = (o) => readContract(need(o, 'state'), KIND.FLOW_STATUS)

// 前段（triage）の契約を読む。flow は triage の契約をスキーマで照らして読むだけで、triage の scripts は import しない（INV-1）。
function upstream(o) {
  const state = need(o, 'state')
  const tri = readContract(state, KIND.TRIAGE)
  const decs = readContract(state, KIND.TRIAGE_DECISIONS)
  if (!tri || !decs) throw fail('前段の契約（TRIAGE・TRIAGE_DECISIONS）が無い')
  const decisions = decs.decisions
  return {
    tri, decisions,
    // 仕様書を書く run かは、triage の単位が持つ文書のキー（specifications/...）で決まる。要求文書だけの run は may_fail の失敗の扱いを求めない。
    writesSpec: tri.units.some((u) => u.docs.some((k) => k.startsWith('specifications/'))),
    ids: decisions.map((d) => d.id),
    inv: invariantsOf({ decisions, resolutions: [], open: tri.open }),
  }
}

// init: 前段が complete のときだけ始める。前の run の契約と控えを消して作り直す。
function cmdInit(o) {
  const H = ledgerOf(o)
  const tst = readContract(need(o, 'state'), KIND.TRIAGE_STATUS)
  if (!tst || !tst.stopped || tst.stopped.stop !== 'complete') throw fail('triage が complete でない（flow は triage の後）')
  const up = upstream(o)
  return H.withLock(() => {
    H.removeContract(FILES.flow)
    for (const f of [FINDINGS, DRAFT, LINT, RESULT]) if (H.ownExists(f)) H.removeOwn(f)
    H.writeContract(FILES.status, { ...statusBase(), decisions_digest: sha256(canonicalJson(up.decisions)) })
    return { ok: true, decisions: up.decisions.length }
  })
}

// begin: flowFramer の波の入力。purpose は draft（初稿）・rework（検査落ちの直し）・lint（閉じた後の自己点検の直し）。
function cmdBegin(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw fail('init が先（FLOW_STATUS が無い）')
  if (st.stopped) return { step: null, stop: st.stopped.stop, cause: st.stopped.cause ?? null, reasons: st.stopped.reasons }
  const up = upstream(o)
  const findings = H.ownExists(FINDINGS) ? JSON.parse(H.readOwn(FINDINGS)) : []
  const lint = st.phase === 'lint' && H.ownExists(LINT) ? JSON.parse(H.readOwn(LINT)) : []
  const purpose = st.phase === 'lint' ? 'lint' : findings.length ? 'rework' : 'draft'
  const current = purpose === 'lint' ? readContract(o.state, KIND.FLOW) : H.ownExists(DRAFT) ? JSON.parse(H.readOwn(DRAFT)) : null
  return {
    step: 'flowFramer', purpose, result: H.ownPath(RESULT), rework: st.check_rework,
    plan: up.tri.plan, decisions: up.decisions, open: up.tri.open, writes_spec: up.writesSpec,
    findings, lint, flow: current && { kinds: current.kinds, closure: current.closure, elements: current.elements, open: current.open },
  }
}

// 結果の形の誤り（検査落ちに数えない。flowFramer の直しでなく呼ぶ側の誤り）。
function shapeProblems(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['結果が object でない']
  const out = []
  if (!Array.isArray(r.open)) out.push('open の配列が無い')
  else {
    const ids = r.open.map((x) => x && x.id)
    const bad = ids.filter((id) => !OPEN_ID.test(String(id)))
    if (bad.length) out.push(`open の ID は O-F<数字>（flow の接頭辞）: ${bad.join(', ')}`)
    if (ids.some((x, i) => ids.indexOf(x) !== i)) out.push('open の ID が重複している')
  }
  return out
}

const routesOf = (codes) => Object.entries(codes).map(([code, ids]) => ({ code, route: routeOf(code), ids: [...new Set(ids)] }))

function cmdCheck(o) {
  const H = ledgerOf(o)
  const resultFile = need(o, 'result')
  rejectInside(need(o, 'state'), [resultFile])
  const r = readJson(resultFile, '結果')
  const shape = shapeProblems(r)
  if (shape.length) throw fail(`flowFramer の結果の形が違う（何も書いていない）: ${shape.join(' / ')}`)
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（FLOW_STATUS が無い）')
    if (st.stopped) throw fail(`flow は止まっている（${st.stopped.stop}）。init からやり直す`)
    const up = upstream(o)
    const flow = { schema: 1, kinds: r.kinds, closure: r.closure, elements: r.elements, open: r.open }
    const linting = st.phase === 'lint'
    const before = linting ? readContract(o.state, KIND.FLOW) : null
    const checked = checkFlow({ flow, triageOpen: up.tri.open.map((x) => x.id), decisionIds: up.ids, inv: up.inv, writesSpec: up.writesSpec, lint: true })
    const findings = [...checked.findings]
    // 契約のスキーマに合わない結果（余分な欄・型の違い）も検査落ちとして差し戻す。flowFramer が直せる誤りで、回数と上限が効く。
    // 閉じていれば先に控えを兼ねて書く（lint の差し戻しで閉じなくなった版は書かないので、書いた版がそのまま控えになる）。
    if (!findings.length) {
      try {
        H.writeContract(FILES.flow, flow)
      } catch (e) {
        if (!(e instanceof LedgerError) || !e.extra || !Array.isArray(e.extra.problems)) throw e
        if (before) H.writeContract(FILES.flow, before)
        else H.removeContract(FILES.flow)
        findings.push({ code: 'FLOW_SHAPE', id: 'ST-FLOW-SHAPE-schema', location: '工程の流れ（flow）', quote: 'schema', issue: `契約のスキーマに合わない: ${e.extra.problems.join(' / ')}`, fix: 'FLOW の形（SKILL.md「出力」）に直す。' })
        checked.codes.FLOW_SHAPE = [...(checked.codes.FLOW_SHAPE || []), 'schema']
      }
    }
    if (findings.length && !linting) {
      const unknown = Object.keys(checked.codes).filter((c) => routeOf(c) === 'unknown')
      const rework = st.check_rework + 1
      const over = rework > MAX_CHECK_REWORK
      const stopped = unknown.length
        ? { stop: 'needs_input', reasons: [`符号の行き先の表に無い符号: ${unknown.join(', ')}（${CAUSES.unknown_code.next}）`], cause: 'unknown_code' }
        : over ? { stop: 'needs_input', reasons: [`flow の検査が ${MAX_CHECK_REWORK} 回の直しでも通らない（${findings.length} 件。${CAUSES.check_rework.next}）`], cause: 'check_rework' } : null
      H.writeOwn(FINDINGS, JSON.stringify(findings, null, 1))
      H.writeOwn(DRAFT, JSON.stringify(flow, null, 1))
      H.writeContract(FILES.status, { ...st, check_rework: rework, findings: findings.length, routes: routesOf(checked.codes), lint: 0, stopped })
      return { ok: true, findings: findings.length, codes: checked.codes, routes: routesOf(checked.codes), rework, stop: stopped ? stopped.stop : null, lint: 0, restored: false }
    }
    if (H.ownExists(FINDINGS)) H.removeOwn(FINDINGS)
    if (H.ownExists(DRAFT)) H.removeOwn(DRAFT)
    // lint の直しが検査に通らなければ、直す前の版（FLOW にある）をそのまま残す。
    const restored = findings.length > 0
    const kept = restored ? before : flow
    const lintNow = restored ? [] : checked.lint
    const notices = restored
      ? ['lint の直しが検査に通らなかったので、直す前の版に戻した']
      : lintNow.map((x) => `${x.id}: ${x.issue}`)
    const again = !linting && lintNow.length > 0
    if (again) H.writeOwn(LINT, JSON.stringify(lintNow, null, 1))
    else if (H.ownExists(LINT)) H.removeOwn(LINT)
    H.writeContract(FILES.status, {
      ...st, findings: 0, routes: [], lint: lintNow.length, restored, notices: again ? [] : notices, phase: again ? 'lint' : 'done',
      flow_digest: sha256(canonicalJson(kept)), rewritten: restored ? [] : rewrittenIds(before, flow),
      stopped: again ? null : { stop: 'complete', reasons: ['flow が閉じた'] },
    })
    return { ok: true, findings: 0, codes: {}, routes: [], rework: st.check_rework, stop: again ? null : 'complete', lint: lintNow.length, restored }
  })
}

const COMMANDS = { init: cmdInit, begin: cmdBegin, check: cmdCheck }

// 終了状態: 成功 0、拒否 2（{ ok: false, error, ...extra }）、lock の待ち切れ 3、それ以外 1。
export function main(argv) {
  const [command, ...rest] = argv
  try {
    if (!Object.hasOwn(COMMANDS, command)) throw fail(`知らないコマンド: ${command}（${Object.keys(COMMANDS).join('・')}）`)
    return { code: 0, output: COMMANDS[command](parse(command, rest)) }
  } catch (e) {
    if (e instanceof LedgerError) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}
export function runMain(argv) {
  const r = main(argv)
  if (r.code === 0) process.stdout.write(`${JSON.stringify(r.output)}\n`)
  else {
    process.stderr.write(`${r.output.error}\n`)
    process.stdout.write(`${JSON.stringify(r.output)}\n`)
  }
  process.exitCode = r.code
}
if (process.argv[1] && realOr(process.argv[1]) === CLI_PATH) runMain(process.argv.slice(2))
