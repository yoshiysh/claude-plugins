// triage の CLI（docs/design/prd-spec-split.md「スキルの一覧」の triage）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（入口の基準と先例を決めて TRIAGE_STATUS を作る）・next（次の 1 手）・ingest（intake の結果の検査と契約への書き出し）。
// main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, goalQuotes, openLedger, readContract, readInputs } from '../../ledger/scripts/api.mjs'
import { DOC_KEY, MAX_CHECK_REWORK, STAGES, codesOf, docsProblems, domainAspects, planCheck, quoteFindings, sha256, stageProblems } from './triage-core.mjs'
import { collectPrecedent } from './precedent.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const FILES = { triage: 'triage.json', decisions: 'decisions.json', status: 'status.json' }
const INPUT = 'input.json'
const FINDINGS = 'findings.json'
const RESULT = 'result.json'
const LAUNCH = 'launch-open'
const OPEN_ID = /^O-T\d+$/
const REPEAT = new Set(['fixed', 'existing', 'past'])
const FLAGS = { init: ['state', 'stage', 'request', 'fixed', 'existing', 'past'], next: ['state'], ingest: ['state', 'result'] }

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (REPEAT.has(m[1])) (o[m[1]] = o[m[1]] || []).push(argv[i + 1])
    else if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    else o[m[1]] = argv[i + 1]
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

// 原則の文書（doc-principles/）は同じ plugin の references/ から読む（実体が plugins/loom/skills/ にあるので開発中も install 先も同じ相対）。
function principlesDir() {
  const roots = [path.resolve(HERE, '../../../references/doc-principles')]
  const d = roots.find((r) => existsSync(path.join(r, 'domain-check.md')))
  if (!d) throw fail(`原則の文書（doc-principles/domain-check.md）が無い: ${roots.join(' / ')}`)
  return d
}
const aspectsOf = () => domainAspects(readFileSync(path.join(principlesDir(), 'domain-check.md'), 'utf8'))

// 入力ファイルが stateDir の中にあれば（path か realpath で）拒む。stateDir は path.resolve だけで比べる（node:fs に渡さない）。
function rejectInside(stateArg, files) {
  const root = path.resolve(stateArg)
  const bad = files.filter((f) => inside(root, path.resolve(f)) || inside(root, realOr(path.resolve(f))))
  if (bad.length) throw fail('入力ファイルが stateDir の中にある（stateDir の外に置く。何も書いていない）', { inside: bad })
}

const statusBase = () => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  units: [], covers: [], plan_sha256: null, fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0,
})
const statusOf = (o) => readContract(need(o, 'state'), KIND.TRIAGE_STATUS)

// goal の契約（同じ stateDir の goal の出力）を読む。triage は goal で固定した目標・基準・制約・決定から論点を仕分ける。
// 未達（unmet）が残る goal は固定していないので受けない。intake へ渡すのは本文の項目と版だけ（引用の出典の写しは持たない）。
function goalOf(stateArg) {
  const g = readContract(stateArg, KIND.GOAL)
  if (!g) throw fail('goal の契約（out/goal/goal.json）が無い。triage は goal の後に流す')
  if (g.unmet.length) throw fail(`goal に未達が残る（${g.unmet.map((u) => u.id).join(', ')}）。goal を固定してから流す`)
  return { version: g.version, text: g.text, goal: g.goal, criteria: g.criteria, constraints: g.constraints, decisions: g.decisions }
}

// init: 段 1 から始める run は、前の run や止まった段の契約を消して基準を取り直す（旧 resetEntry）。固定の文書は sha256 を控える（後の段が
// 書き換えを見つける）。entry_digest と carried TBD は既存文書の項目の読み取りが要るので、文書を読む draft の段で足す（今は null・空）。
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const request = need(o, 'request')
  const keyed = (flag) => (o[flag] || []).map((s) => {
    const i = s.indexOf('=')
    if (i < 1) throw fail(`--${flag} は <文書のキー>=<ファイル> の形: ${s}`)
    return { key: s.slice(0, i), file: s.slice(i + 1) }
  })
  const fixed = keyed('fixed')
  const revise = keyed('existing')
  const past = o.past || []
  const stage = need(o, 'stage')
  if (!Object.hasOwn(STAGES, stage)) throw fail(`--stage は ${Object.keys(STAGES).join('・')} のどれか: ${stage}`)
  // spec の段の writer の単位は仕様書だけなので（stageProblems）、改稿する要求文書を入れられる plan が無い。
  const reviseReq = stage === 'spec' ? revise.filter((f) => f.key.startsWith(STAGES.prd)).map((f) => f.key) : []
  if (reviseReq.length) throw fail(`--stage spec の --existing は ${STAGES.prd} の文書を受けない: ${reviseReq.join(', ')}（照らす先の要求文書は --fixed で渡す。改稿は --stage prd の run で行う。何も書いていない）`)
  // spec の段は PRD に照らすので、改稿しない要求文書（照らす先）を 1 つ以上要る。
  if (stage === 'spec' && !fixed.some((f) => f.key.startsWith(STAGES.prd))) throw fail('--stage spec は照らす先の要求文書を --fixed requirements/<topic>=<ファイル> で 1 つ以上要る')
  // prd の段は要求文書だけを扱う（ほかの段の文書は plan.docs にも入れない。stageProblems）。
  const outside = stage === 'prd' ? [...fixed, ...revise].filter((f) => !f.key.startsWith(STAGES.prd)).map((f) => f.key) : []
  if (outside.length) throw fail(`--stage prd の --fixed・--existing は ${STAGES.prd} の文書だけを受ける: ${outside.join(', ')}（外して init をやり直す。仕様書は --stage spec の run に渡す。何も書いていない）`)
  const goal = goalOf(stateArg)
  rejectInside(stateArg, [request, ...fixed.map((f) => f.file), ...revise.map((f) => f.file), ...past])
  if (!existsSync(request)) throw fail(`--request のファイルが無い: ${request}`)
  for (const f of [...fixed, ...revise]) {
    if (!DOC_KEY.test(f.key)) throw fail(`文書のキー（${DOC_KEY.source}）でない: ${f.key}`)
    if (!existsSync(f.file)) throw fail(`既存の文書のファイルが無い: ${f.file}`)
  }
  const dupKeys = [...fixed, ...revise].map((f) => f.key).filter((k, i, a) => a.indexOf(k) !== i)
  if (dupKeys.length) throw fail(`既存の文書のキーが重なる（--fixed と --existing は別々）: ${dupKeys.join(', ')}`)
  const H = ledgerOf(o)
  const prec = collectPrecedent(past.map((p) => path.resolve(p)), { self: path.resolve(stateArg) })
  // 何かを消す前に読む（読めない入力で止まったとき、前の run の契約と status を半端に残さない。入力は stateDir の外）。
  // sources は引用の照合元。ingest と後の段が、同じ版の入力と照らしていることを sha256 で確かめる。
  const byKey = (a, b) => (a.key < b.key ? -1 : 1)
  const read = (kind, file) => ({ kind, path: path.resolve(file), sha256: sha256(readFileSync(file)) })
  const keyedSources = (kind, list) => list.map((f) => ({ ...read(kind, f.file), key: f.key })).sort(byKey)
  const sources = [read('request', request), ...keyedSources('fixed', fixed), ...keyedSources('existing', revise)]
  const fixed_sha = sources.filter((s) => s.kind === 'fixed').map((s) => ({ key: s.key, sha256: s.sha256 }))
  return H.withLock(() => {
    let prev
    try {
      prev = statusOf(o)
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e
      throw fail(`前の status が読めない（起動数を引き継げない。何も書いていない）。新しい stateDir でやり直す: ${e.message}`)
    }
    for (const f of [FILES.triage, FILES.decisions]) H.removeContract(f)
    for (const f of [FINDINGS, RESULT, LAUNCH]) if (H.ownExists(f)) H.removeOwn(f)
    H.writeOwn(INPUT, JSON.stringify({ stage, goal, request: path.resolve(request), existing: sources.filter((s) => s.kind !== 'request').map((s) => ({ key: s.key, fixed: s.kind === 'fixed', path: s.path })).sort(byKey), sources, precedent: prec.rows, skipped: prec.skipped }, null, 1))
    H.writeContract(FILES.status, { ...statusBase(), agents_total: prev ? prev.agents_total : 0, fixed_sha })
    return { ok: true, stage, goal_version: goal.version, fixed: fixed_sha.length, precedent: prec.rows.length, skipped: prec.skipped.length }
  })
}

// next: 次の 1 手。完了か止まりなら step が null で stop を返す。それ以外は intake の 1 手（直しのときは前回の指摘つき）。
function cmdNext(o) {
  const H = ledgerOf(o)
  const st = H.withLock(() => {
    const cur = statusOf(o)
    if (!cur) throw fail('init が先（TRIAGE_STATUS が無い）')
    if (!cur.stopped) H.writeOwn(LAUNCH, '')
    return cur
  })
  if (st.stopped) return { step: null, stop: st.stopped.stop, cause: st.stopped.cause ?? null, reasons: st.stopped.reasons }
  const input = JSON.parse(H.readOwn(INPUT))
  return {
    step: 'intake',
    result: H.ownPath(RESULT),
    stage: input.stage,
    goal: input.goal,
    principles: principlesDir(),
    request: input.request,
    existing: input.existing,
    precedent: input.precedent,
    rework: st.check_rework,
    findings: H.ownExists(FINDINGS) ? JSON.parse(H.readOwn(FINDINGS)) : [],
  }
}

const dup = (ids) => ids.filter((x, i) => ids.indexOf(x) !== i)
// 結果の形の誤り（検査落ちに数えない。intake の直しでなく呼ぶ側の誤り）。
function shapeProblems(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['結果が object でない']
  const out = []
  if (!Array.isArray(r.decisions)) out.push('decisions の配列が無い')
  if (!Array.isArray(r.open)) out.push('open の配列が無い')
  if (!r.plan || typeof r.plan !== 'object' || Array.isArray(r.plan)) out.push('plan の object が無い')
  if (out.length) return out
  const ids = r.decisions.map((d) => d && d.id)
  if (dup(ids).length) out.push(`決定の ID が重複している: ${[...new Set(dup(ids))].join(', ')}`)
  const bad = r.open.map((x) => x && x.id).filter((id) => !OPEN_ID.test(String(id)))
  if (bad.length) out.push(`open の ID は O-T<数字>（triage の接頭辞）: ${bad.join(', ')}`)
  const oids = r.open.map((x) => x && x.id)
  if (dup(oids).length) out.push(`open の ID が重複している: ${[...new Set(dup(oids))].join(', ')}`)
  return out
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  const resultFile = need(o, 'result')
  return H.withLock(() => {
    const cur = statusOf(o)
    if (!cur) throw fail('init が先（TRIAGE_STATUS が無い）')
    if (cur.stopped) throw fail(`triage は止まっている（${cur.stopped.stop}）。init からやり直す`)
    // 起動数は next が開いた intake の 1 つにつき 1 回。結果が読めない・形が違う拒否でも intake は動いたので数え、直した結果の流し直し（印なし）は数えない。
    const launched = H.ownExists(LAUNCH)
    const st = launched ? { ...cur, agents_total: cur.agents_total + 1 } : cur
    const record = (status) => {
      H.writeContract(FILES.status, status)
      if (launched) H.removeOwn(LAUNCH)
    }
    const reject = (message) => {
      if (launched) record(st)
      throw fail(message)
    }
    let r
    try {
      r = readJson(resultFile, '結果')
    } catch (e) {
      reject(e.message)
    }
    const shape = shapeProblems(r)
    if (shape.length) reject(`intake の結果の形が違う（契約は書いていない）: ${shape.join(' / ')}`)
    const input = JSON.parse(H.readOwn(INPUT))
    const { texts, changes, missing } = readInputs(input.sources.map((s) => ({ path: s.path, sha: s.sha256 })))
    const moved = [...changes, ...missing].map((x) => x.path)
    if (moved.length) reject(`init の後に入力が変わった（契約は書いていない）: ${moved.join(', ')}（init からやり直す）`)
    const checked = planCheck({ plan: r.plan, decisions: r.decisions, open: r.open, aspects: aspectsOf() })
    const findings = [...checked.findings]
    if (!findings.some((f) => f.c === 'PLAN_UNITS')) for (const m of docsProblems(checked.units, input.existing)) findings.push({ c: 'PLAN_DOCS', d: 'plan', a: [m] })
    if (!findings.some((f) => f.c === 'PLAN_UNITS')) for (const m of stageProblems(r.plan, input.stage)) findings.push({ c: 'PLAN_STAGE', d: 'plan', a: [m] })
    findings.push(...quoteFindings(r.decisions, [...Object.values(texts), ...goalQuotes(input.goal)]))
    const planSha = sha256(JSON.stringify(r.plan))
    const tri = { schema: 1, plan: r.plan, open: r.open, precedent: input.precedent, units: checked.units, covers: checked.covers, plan_sha256: planSha, sources: input.sources }
    // 契約のスキーマに合わない結果（欠けた欄・enum 違い・余分な欄）も検査落ちとして差し戻す。intake が直せる誤りで、回数と上限が効く。
    if (!findings.length) {
      try {
        H.writeContract(FILES.triage, tri)
        H.writeContract(FILES.decisions, { schema: 1, decisions: r.decisions })
      } catch (e) {
        for (const f of [FILES.triage, FILES.decisions]) H.removeContract(f)
        if (!(e instanceof LedgerError) || !e.extra || !Array.isArray(e.extra.problems)) throw e
        findings.push({ c: 'PLAN_SCHEMA', d: 'plan', a: e.extra.problems })
      }
    }
    if (findings.length) {
      const rework = st.check_rework + 1
      const over = rework > MAX_CHECK_REWORK
      H.writeOwn(FINDINGS, JSON.stringify(findings, null, 1))
      record({
        ...st, check_rework: rework, check_findings: findings.length,
        stopped: over ? { stop: 'needs_input', reasons: [`plan の検査が ${MAX_CHECK_REWORK} 回の直しでも通らない（${findings.length} 件）`], cause: 'check_rework' } : null,
      })
      return { ok: true, findings: findings.length, codes: codesOf(findings), rework, stop: over ? 'needs_input' : null }
    }
    if (H.ownExists(FINDINGS)) H.removeOwn(FINDINGS)
    record({ ...st, units: checked.units, covers: checked.covers, plan_sha256: planSha, check_findings: 0, stopped: { stop: 'complete', reasons: ['plan の検査が通った'] } })
    return { ok: true, findings: 0, codes: {}, rework: st.check_rework, stop: 'complete' }
  })
}

const COMMANDS = { init: cmdInit, next: cmdNext, ingest: cmdIngest }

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
