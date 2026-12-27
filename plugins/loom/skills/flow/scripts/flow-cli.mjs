// flow の CLI（docs/design/prd-spec-split.md「スキルの一覧」の flow）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（前段の triage が complete のとき FLOW_STATUS を作る）・begin（flowFramer の波の入力を返す。完了か止まりなら step が null）・
// check（flowFramer の結果の検査と契約への書き出し）。loom の next はこの CLI を呼ばない（SKILL.md が呼ぶ）。
// main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, decisionsDigest, goalQuotes, inputTexts, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import { canonicalJson, checkFlow, invariantsOf, lintScope, reflectFindings, reflectionOf, rewrittenIds, routeOf, sha256, stopOf, usableOf } from './flow-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FILES = { flow: 'flow.json', status: 'status.json' }
const FINDINGS = 'findings.json'
const DRAFT = 'draft.json'
const LINT = 'lint.json'
const RESULT = 'result.json'
const WAVE = 'wave.json'
// init の時点に残っていた settle の run（前の PRD の段や前の仕様の run の記録）。これと同じ run の settle は今の flow の後の settle でない。
const STALE = 'stale-settle.json'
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
const statusBase = () => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  flow_digest: null, decisions_digest: null, resolutions_digest: null, rewritten: [], restored: false, notices: [],
  findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'draft', reflected: [],
})
const statusOf = (o) => readContract(need(o, 'state'), KIND.FLOW_STATUS)

// 前段（triage）の契約を読む。flow は triage の契約をスキーマで照らして読むだけで、triage の scripts は import しない（INV-1）。
function currentSettle(state, H) {
  const ss = readContract(state, KIND.SETTLE_STATUS)
  if (!ss || !H || !H.ownExists(STALE)) return null
  const stale = JSON.parse(H.readOwn(STALE)).run
  if (!ss.run || ss.run === stale) return null
  const sr = readContract(state, KIND.SETTLE_RESOLUTIONS)
  if (sr && sr.resolutions_digest !== ss.resolutions_digest) return null
  return { ss, sr }
}
function upstream(o, H) {
  const state = need(o, 'state')
  const tri = readContract(state, KIND.TRIAGE)
  const decs = readContract(state, KIND.TRIAGE_DECISIONS)
  if (!tri || !decs) throw fail('前段の契約（TRIAGE・TRIAGE_DECISIONS）が無い')
  const decisions = decs.decisions
  // 検証の記録（settle の契約）は、あれば読む。無ければ（settle の前）全要素を未検証として扱う。flow は settle の scripts を import しない（INV-1）。
  // 読むのは今の flow の後に init された settle だけ: init の時点に残っていた run と違い、裁定の digest が状態と合うもの。
  // それ以外（前の PRD の段・前の仕様の run の SETTLE_*）は無いものとして扱う（古い RS-* を出典や再計数に使わない）。
  const cur = currentSettle(state, H)
  const sr = cur && cur.sr
  const ss = cur && cur.ss
  const settle = { resolutions: sr ? sr.resolutions : [], digest: sr ? sr.resolutions_digest : null, items: ss ? ss.items : [] }
  const u = usableOf(settle)
  return {
    tri, decisions, settle, usable: u.usable, superseded: u.superseded,
    // 仕様書を書く run かは、triage の単位が持つ文書のキー（specifications/...）で決まる。要求文書だけの run は may_fail の失敗の扱いを求めない。
    writesSpec: tri.units.some((u) => u.docs.some((k) => k.startsWith('specifications/'))),
    // 出典に使える ID は、決定と、検証に通って覆されていない裁定。検証前の裁定を出典にすると FLOW_SOURCE_UNKNOWN になる。
    ids: [...decisions.map((d) => d.id), ...u.usable.map((r) => r.id)],
    inv: invariantsOf({ decisions, resolutions: u.verified, open: tri.open, failed: u.failed }),
  }
}

// init: 前段が complete のときだけ始める。前の run の契約と控えを消して作り直す。
function cmdInit(o) {
  const H = ledgerOf(o)
  const tst = readContract(need(o, 'state'), KIND.TRIAGE_STATUS)
  if (!tst || !tst.stopped || tst.stopped.stop !== 'complete') throw fail('triage が complete でない（flow は triage の後）')
  const up = upstream(o, null)
  // flow は create の spec の段だけに置く（外から観測できる工程の流れは仕様の層）。prd の段の triage（要求文書の単位）の後には流さない。
  const offStage = [...new Set(up.tri.units.flatMap((u) => u.docs).filter((k) => !k.startsWith('specifications/')))]
  if (offStage.length) throw fail(`flow は spec の段だけ（triage の単位に仕様書でない文書がある: ${offStage.join(', ')}）`)
  return H.withLock(() => {
    H.removeContract(FILES.flow)
    const prev = readContract(need(o, 'state'), KIND.SETTLE_STATUS)
    H.writeOwn(STALE, JSON.stringify({ run: prev ? prev.run : null }))
    for (const f of [FINDINGS, DRAFT, LINT, RESULT, WAVE]) if (H.ownExists(f)) H.removeOwn(f)
    H.writeContract(FILES.status, { ...statusBase(), decisions_digest: decisionsDigest(up.decisions) })
    return { ok: true, decisions: up.decisions.length }
  })
}

// begin: flowFramer の波の入力。purpose は draft（初稿）・rework（検査落ちの直し）・lint（閉じた後の自己点検の直し）・
// reflect（裁定の反映）・reframe（回答での組み直し。reflect を含む）。complete の flow は、先に静的に再計数する（recount）。
function cmdBegin(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw fail('init が先（FLOW_STATUS が無い）')
  if (st.stopped && st.stopped.stop === 'complete') return H.withLock(() => recount(o, H))
  if (st.stopped) return { step: null, stop: st.stopped.stop, cause: st.stopped.cause ?? null, reasons: st.stopped.reasons }
  return waveInput(o, H, st)
}

const isWave = (st) => st.phase === 'reflect' || st.phase === 'reframe'
function waveInput(o, H, st) {
  const up = upstream(o, H)
  const findings = H.ownExists(FINDINGS) ? JSON.parse(H.readOwn(FINDINGS)) : []
  const lint = st.phase === 'lint' && H.ownExists(LINT) ? JSON.parse(H.readOwn(LINT)) : []
  const current = H.ownExists(DRAFT) ? JSON.parse(H.readOwn(DRAFT)) : st.phase === 'lint' || isWave(st) ? readContract(o.state, KIND.FLOW) : null
  const reflect = isWave(st) && current ? reflectionOf({ flow: current, resolutions: up.settle.resolutions, items: up.settle.items, reflected: st.reflected }) : null
  const purpose = st.phase === 'lint' ? 'lint'
    : isWave(st) ? (st.check_rework > 0 || !reflect.needed ? 'rework' : st.phase)
    : findings.length ? 'rework' : 'draft'
  return {
    step: 'flowFramer', purpose, result: H.ownPath(RESULT), rework: st.check_rework,
    plan: up.tri.plan, decisions: up.decisions, open: up.tri.open, writes_spec: up.writesSpec,
    findings, lint, flow: current && { kinds: current.kinds, closure: current.closure, elements: current.elements, open: current.open },
    reflect, resolutions: reflect ? up.usable : [],
    sources: up.tri.sources, goal_quotes: goalQuotes(readContract(o.state, KIND.GOAL)),
  }
}

// 静的な再計数（波を起こさない。設計「照合の連鎖」の再計数）。complete の flow の resolutions_digest が今の SETTLE_RESOLUTIONS と違うときだけ数える。
// 指摘も反映する箇所も無ければ digest だけ書いて complete のまま返す。あれば reflect（回答があれば reframe）の波に入る。
function recount(o, H) {
  const st = statusOf(o)
  const up = upstream(o, H)
  const complete = { step: null, stop: 'complete', cause: null, reasons: st.stopped.reasons }
  if (up.settle.digest === null || up.settle.digest === st.resolutions_digest) return complete
  const flow = readContract(o.state, KIND.FLOW)
  const checked = checkFlow({ flow, triageOpen: up.tri.open.map((x) => x.id), decisionIds: up.ids, inv: up.inv, writesSpec: up.writesSpec, inputs: inputTexts(o.state) })
  const refl = reflectionOf({ flow, resolutions: up.settle.resolutions, items: up.settle.items, reflected: st.reflected })
  if (!checked.findings.length && !refl.needed) {
    H.writeContract(FILES.status, { ...st, resolutions_digest: up.settle.digest, findings: 0, routes: [] })
    return { ...complete, recount: { findings: 0, reflect: false } }
  }
  const stopped = stopOf(checked.codes, 0, checked.findings.length)
  if (checked.findings.length) H.writeOwn(FINDINGS, JSON.stringify(checked.findings, null, 1))
  else if (H.ownExists(FINDINGS)) H.removeOwn(FINDINGS)
  H.writeOwn(WAVE, JSON.stringify({ resolutions_digest: up.settle.digest, answers: refl.answers.map((a) => a.id) }))
  const next = {
    ...st, phase: refl.answers.length ? 'reframe' : 'reflect', stopped, check_rework: 0, findings: checked.findings.length, routes: routesOf(checked.codes),
    lint: 0, rewritten: [], restored: false, notices: [],
  }
  H.writeContract(FILES.status, next)
  if (stopped) return { step: null, stop: stopped.stop, cause: stopped.cause, reasons: stopped.reasons }
  return waveInput(o, H, next)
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
  const r = readJson(resultFile, '結果')
  const shape = shapeProblems(r)
  if (shape.length) throw fail(`flowFramer の結果の形が違う（何も書いていない）: ${shape.join(' / ')}`)
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（FLOW_STATUS が無い）')
    if (st.stopped) throw fail(`flow は止まっている（${st.stopped.stop}）。init からやり直す`)
    const up = upstream(o, H)
    const flow = { schema: 1, kinds: r.kinds, closure: r.closure, elements: r.elements, open: r.open }
    const linting = st.phase === 'lint'
    const waving = isWave(st)
    const before = linting || waving ? readContract(o.state, KIND.FLOW) : null
    // lint は検証に通った要素を見ない（検証した版が今の版と同じ要素だけ外す）。検証の記録が無ければ全要素。
    const checked = checkFlow({
      flow, triageOpen: up.tri.open.map((x) => x.id), decisionIds: up.ids, inv: up.inv, writesSpec: up.writesSpec,
      lint: true, scope: lintScope(flow, up.settle.items), superseded: up.superseded, inputs: inputTexts(o.state),
    })
    // 反映・組み直しの波は、裁定が決めた内容を写し終えるまで閉じない（checkFlow は閉じた未決・覆された決定の出典を数えないので、ここで数える）。
    // 波が閉じて lint の差し戻しが続く間（WAVE が残る間）も波の延長で、lint の直しが閉じた未決・覆された決定を出典に戻した版は閉じない（restored で波の版が残る）。
    if (waving || (linting && H.ownExists(WAVE))) {
      const left = reflectFindings(reflectionOf({ flow, resolutions: up.settle.resolutions, items: up.settle.items, reflected: st.reflected }))
      checked.findings.push(...left.list)
      for (const [c, ids] of Object.entries(left.codes)) checked.codes[c] = [...(checked.codes[c] || []), ...ids]
    }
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
      const rework = st.check_rework + 1
      const stopped = stopOf(checked.codes, rework, findings.length)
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
    // 反映・組み直しの波が閉じたら、波の始めに読んだ SETTLE_RESOLUTIONS の digest と、写し終えた回答を記録する（波の途中で台帳が変われば、次の begin で再計数に戻る）。
    // 初稿は settle の前なので null。lint の差し戻しは直前の波の記録を持ち越す。
    const wave = waving && H.ownExists(WAVE) ? JSON.parse(H.readOwn(WAVE)) : null
    const resolutionsDigest = linting ? st.resolutions_digest : wave ? wave.resolutions_digest : null
    const reflected = wave ? [...new Set([...st.reflected, ...wave.answers])].sort() : st.reflected
    if (!again && H.ownExists(WAVE)) H.removeOwn(WAVE)
    // rewritten は 1 つの波の中で積む（反映の後に lint の差し戻しが続いても、反映で書き換えた要素を失わない）。
    H.writeContract(FILES.status, {
      ...st, findings: 0, routes: [], lint: lintNow.length, restored, notices: again ? [] : notices, phase: again ? 'lint' : 'done',
      flow_digest: sha256(canonicalJson(kept)), rewritten: restored ? st.rewritten : [...new Set([...st.rewritten, ...rewrittenIds(before, flow)])].sort(),
      resolutions_digest: resolutionsDigest, reflected,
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
