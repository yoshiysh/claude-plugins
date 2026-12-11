// settle の CLI（docs/design/prd-spec-split.md「スキルの一覧」の settle、「settle の周」）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（triage と flow が complete のとき SETTLE_STATUS を作る）・begin（次の段の入力を返す。resolver の波・probe・完了か止まり）・
// ingest（resolver の結果を検査して SETTLE_RESOLUTIONS と probe の問いの束を書く）・absorb（probe の答えを項目の状態に写し、停止規則を当てる）。
// loom の next はこの CLI を呼ばない（SKILL.md が呼ぶ）。main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, listContracts, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import {
  DEFAULT_LIMIT, applyAnswer, afterRound, buildQuery, canonicalJson, digestOf, evidenceProblem, formOf, holdAllowed, itemBody, itemKey, listProblems,
  newItem, openTopics, ordersOf, renderSnapshot, sha256, supersededIds, syncItems, fail as failItem,
} from './settle-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FILES = { resolutions: 'resolutions.json', status: 'status.json' }
const RESULT = 'result.json'
const FLAGS = { init: ['state', 'limit'], begin: ['state'], ingest: ['state', 'result'], absorb: ['state', 'missing'] }

const failErr = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw failErr(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw failErr(`--${m[1]} に値が無い`)
    if (Object.hasOwn(o, m[1])) throw failErr(`--${m[1]} が 2 つある`)
    o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => {
  if (typeof o[k] !== 'string' || !o[k]) throw failErr(`--${k} が要る`)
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
// 入力ファイルが stateDir の中にあれば（path か realpath で）拒む。stateDir は path.resolve だけで比べる（node:fs に渡さない）。
function rejectInside(stateArg, files) {
  const root = path.resolve(stateArg)
  const bad = files.filter((f) => inside(root, path.resolve(f)) || inside(root, realOr(path.resolve(f))))
  if (bad.length) throw failErr('入力ファイルが stateDir の中にある（stateDir の外に置く。何も書いていない）', { inside: bad })
}
const readJson = (f, what) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch (e) {
    throw failErr(`${what} を JSON として読めない: ${f}（${e.message}）`)
  }
}
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const statusOf = (o) => readContract(need(o, 'state'), KIND.SETTLE_STATUS)
const statusBase = (limit) => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  limit, rounds: 0, gates: 0, bundles: 0, phase: 'rule', resolutions_digest: null, decisions_digest: null, bundle: null, items: [], reflect: [], integrity: [],
})

// 前段（triage・flow）の契約を読む。settle は前段の契約をスキーマで照らして読むだけで、前段の scripts は import しない（INV-1）。
function upstream(o) {
  const state = need(o, 'state')
  const tri = readContract(state, KIND.TRIAGE)
  const decs = readContract(state, KIND.TRIAGE_DECISIONS)
  const flow = readContract(state, KIND.FLOW)
  if (!tri || !decs || !flow) throw failErr('前段の契約（TRIAGE・TRIAGE_DECISIONS・FLOW）が無い')
  return { tri, decisions: decs.decisions, flow }
}
const resolutionsOf = (o) => (readContract(need(o, 'state'), KIND.SETTLE_RESOLUTIONS) || { resolutions: [] }).resolutions

function cmdInit(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  const tst = readContract(state, KIND.TRIAGE_STATUS)
  const fst = readContract(state, KIND.FLOW_STATUS)
  if (!tst || !tst.stopped || tst.stopped.stop !== 'complete') throw failErr('triage が complete でない（settle は triage の後）')
  if (!fst || !fst.stopped || fst.stopped.stop !== 'complete') throw failErr('flow が complete でない（settle は flow の後）')
  const limit = o.limit === undefined ? DEFAULT_LIMIT : Number(o.limit)
  if (!Number.isInteger(limit) || limit < 1) throw failErr('--limit は 1 以上の整数')
  const up = upstream(o)
  return H.withLock(() => {
    H.removeContract(FILES.resolutions)
    for (const q of listContracts(state, KIND.SETTLE_QUERY)) H.removeContract(q.file)
    if (H.ownExists(RESULT)) H.removeOwn(RESULT)
    const items = syncItems([], { decisions: up.decisions, flow: up.flow })
    H.writeContract(FILES.status, { ...statusBase(limit), items, decisions_digest: sha256(canonicalJson(up.decisions)) })
    return { ok: true, items: items.length, limit }
  })
}

// 今の入力から導く resolver の仕事: 裁定の無い open と、失敗した項目の指定（hold・変換・直し）。
function workOf(o, st) {
  const up = upstream(o)
  const resolutions = resolutionsOf(o)
  const topics = openTopics({ triageOpen: up.tri.open, flowOpen: up.flow.open, resolutions })
  const orders = ordersOf(st.items)
  return { up, resolutions, topics, orders }
}

function cmdBegin(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw failErr('init が先（SETTLE_STATUS が無い）')
  if (st.stopped) return { step: null, stop: st.stopped.stop, cause: st.stopped.cause ?? null, reasons: st.stopped.reasons }
  if (st.phase === 'verify') return { step: 'probe', bundle: st.bundle.id, query: `probe-query-${st.bundle.id}.json` }
  const w = workOf(o, st)
  if (w.topics.length === 0 && w.orders.length === 0) {
    // 裁定する物が無い周は、resolver を起こさず検証に進める。
    return H.withLock(() => ingestList(o, H, statusOf(o), []))
  }
  return {
    step: 'resolver', result: H.ownPath(RESULT), round: st.rounds, limit: st.limit,
    topics: w.topics, orders: w.orders, resolutions: w.resolutions, decisions: w.up.decisions, plan: w.up.tri.plan, flow: w.up.flow,
  }
}

// ingest: resolver の結果（resolutions の配列）を検査し、台帳と問いの束を書く。形の誤りは何も書かずに拒む（検証落ちに数えない）。
function cmdIngest(o) {
  const H = ledgerOf(o)
  const resultFile = need(o, 'result')
  rejectInside(need(o, 'state'), [resultFile])
  const r = readJson(resultFile, '結果')
  if (!r || typeof r !== 'object' || !Array.isArray(r.resolutions)) throw failErr('resolver の結果の形が違う（resolutions の配列が無い。何も書いていない）')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw failErr('init が先（SETTLE_STATUS が無い）')
    if (st.stopped) throw failErr(`settle は止まっている（${st.stopped.stop}）。init からやり直す`)
    if (st.phase !== 'rule') throw failErr(`今は裁定の段でない（phase: ${st.phase}）。absorb が先`)
    return ingestList(o, H, st, r.resolutions)
  })
}

const coveredByWritten = (written) => new Set(written.flatMap((r) => [...(r.supersedes || []).map((d) => `decision:${d}`), ...(r.about && r.about.decision ? [`decision:${r.about.decision}`] : []), ...(r.about && r.about.element ? [`element:${r.about.element}`] : [])]))

function ingestList(o, H, st, written) {
  const w = workOf(o, st)
  const known = new Set(w.resolutions.map((x) => x.id))
  const orderedIds = new Set(w.orders.filter((x) => x.kind === 'resolution').map((x) => x.id))
  const problems = listProblems(written, { known, orderedIds, topics: [] })
  // 指された論点の裁定が揃っているかは、既存の裁定と合わせて見る（直しだけの周は topics が空）。
  for (const t of w.topics) if (!written.some((x) => x.about && x.about.open === t.id)) problems.push(`裁定が無い open: ${t.id}`)
  for (const id of orderedIds) if (!written.some((x) => x.id === id)) problems.push(`直しの指定された裁定 ${id} が結果に無い`)
  // 落ちた決定・要素の出典は、書き直さず裁定で覆す（supersedes か about）。覆う裁定が無ければ、同じ項目が検証に出ないまま残る。
  const covered = coveredByWritten(written)
  for (const o of w.orders) if (o.kind !== 'resolution' && !covered.has(`${o.kind}:${o.id}`)) problems.push(`落ちた ${o.kind} ${o.id} を覆す裁定が無い（supersedes か about.${o.kind} で指す）`)
  if (problems.length) throw failErr(`resolver の結果の形が違う（何も書いていない）: ${problems.join(' / ')}`, { problems })
  const readLines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n') : null)
  const orderOf = (id) => w.orders.find((x) => x.kind === 'resolution' && x.id === id)
  let items = st.items.map((x) => ({ ...x }))
  const failedNow = []
  const merged = [...w.resolutions.filter((x) => !written.some((y) => y.id === x.id)), ...written.map((x) => ({ ...x, cycle: st.rounds }))]
  for (const res of written) {
    const k = `resolution:${res.id}`
    const prior = items.find((x) => itemKey(x) === k)
    const ord = orderOf(res.id)
    const form = ord && ord.order === 'convert' ? 'conv' : formOf(res.ruling)
    let it = prior
      ? { ...prior, state: 'ruled', prev_kind: prior.form, form, reason: '', cycle: st.rounds, digest: digestOf(res) }
      : newItem('resolution', res.id, { form, cycle: st.rounds, digest: digestOf(res) })
    // 静的な検査（検証の起動を使わない）: 指定の無い hold・開けない evidence。落ちた項目は連続失敗に足す。
    let reason = null
    if (res.ruling === 'hold' && !holdAllowed(w.orders, res.id) && !(prior && prior.form === 'hold')) reason = 'unordered_hold'
    else {
      const ev = evidenceProblem(res, readLines)
      if (ev) reason = 'evidence_not_found'
    }
    if (reason) {
      it = failItem(it, reason, it.form)
      failedNow.push(k)
    }
    items = prior ? items.map((x) => (itemKey(x) === k ? it : x)) : [...items, it]
  }
  // 決定・要素は今の入力に合わせる（digest が変わったものは検証前に戻す）。
  items = syncItems(items, { decisions: w.up.decisions, flow: w.up.flow })
  const dead = supersededIds(merged)
  const bundleItems = items.filter((x) => x.state === 'ruled' && !dead.has(x.id) && !failedNow.includes(itemKey(x)))
  H.writeContract(FILES.resolutions, { schema: 1, resolutions: merged, resolutions_digest: sha256(canonicalJson(merged)) })
  const base = { ...st, items, resolutions_digest: sha256(canonicalJson(merged)), decisions_digest: sha256(canonicalJson(w.up.decisions)) }
  if (bundleItems.length === 0) {
    // 検証に出す物が無い（静的な落ちだけ、または全て検証済み）: 取り込みの終わりと同じ遷移に進める。
    return settle(H, base, items, merged, failedNow, null)
  }
  const bodies = Object.fromEntries(bundleItems.map((x) => [itemKey(x), itemBody(x, { resolutions: merged, decisions: w.up.decisions, flow: w.up.flow })]))
  const snap = renderSnapshot(bundleItems, bodies)
  const bundleId = `r${st.rounds}b${st.bundles + 1}`
  const snapName = `snapshot-${bundleId}.md`
  H.writeOwn(snapName, snap.text)
  const query = buildQuery({ bundleId, items: bundleItems, bodies, snapFile: H.ownPath(snapName), lineRanges: snap.ranges })
  H.writeContract(`probe-query-${bundleId}.json`, query)
  H.writeContract(FILES.status, {
    ...base, phase: 'verify', bundles: st.bundles + 1,
    // 静的な落ちは項目の状態に書き済み。停止の判定は absorb がまとめて行うので、束に控える。
    bundle: { id: bundleId, resolutions_digest: sha256(canonicalJson(merged)), decisions_digest: base.decisions_digest, items: bundleItems.map(itemKey), static_failed: failedNow },
  })
  return { step: 'probe', bundle: bundleId, query: `probe-query-${bundleId}.json`, items: bundleItems.length, static_failed: failedNow }
}

// 周の終わりの遷移を status に書く。answer が無い（検証する物が無かった）周は failedNow だけで停止規則を当てる。
function settle(H, st, items, resolutions, failedNow, bundleKeys) {
  const next = afterRound(st, items, resolutions, failedNow)
  const questions = next.questions || []
  H.writeContract(FILES.status, {
    ...st, items: next.items, phase: next.phase, rounds: next.rounds ?? st.rounds, gates: next.gates ?? st.gates,
    questions, stopped: next.stopped, bundle: null,
  })
  return { ok: true, step: next.phase === 'rule' ? 'resolver' : null, stop: next.stopped ? next.stopped.stop : null, cause: next.stopped ? next.stopped.cause ?? null : null, failed: failedNow, bundle: bundleKeys }
}

function cmdAbsorb(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw failErr('init が先（SETTLE_STATUS が無い）')
    if (st.stopped) throw failErr(`settle は止まっている（${st.stopped.stop}）。init からやり直す`)
    if (st.phase !== 'verify' || !st.bundle) throw failErr('検証の段でない（ingest が先）')
    const up = upstream(o)
    const resolutions = resolutionsOf(o)
    // 束を作ったあとに台帳や入力が変わっていたら、取り込まない（照合の連鎖）。
    if (sha256(canonicalJson(resolutions)) !== st.bundle.resolutions_digest) throw failErr('問いの束を作ったあとに SETTLE_RESOLUTIONS が変わった（取り込まない。ingest からやり直す）')
    if (sha256(canonicalJson(up.decisions)) !== st.bundle.decisions_digest) throw failErr('問いの束を作ったあとに triage の決定が変わった（取り込まない。init からやり直す）')
    const file = `answer-${st.bundle.id}.json`
    const answer = readContract(state, KIND.PROBE_ANSWER, { file })
    if (!answer && o.missing !== 'true') throw failErr(`probe の答えが無い（${file}）。probe を流すか、答え無しの不合格として数えるなら --missing true`)
    if (answer && answer.bundle_id !== st.bundle.id) throw failErr(`答えの bundle_id（${answer.bundle_id}）が束（${st.bundle.id}）と違う（取り込まない）`)
    const applied = applyAnswer(st.items, st.bundle.items, answer || null)
    return settle(H, st, applied.items, resolutions, [...applied.failedNow, ...st.bundle.static_failed], st.bundle.items)
  })
}

const COMMANDS = { init: cmdInit, begin: cmdBegin, ingest: cmdIngest, absorb: cmdAbsorb }

// 終了状態: 成功 0、拒否 2（{ ok: false, error, ...extra }）、lock の待ち切れ 3、それ以外 1。
export function main(argv) {
  const [command, ...rest] = argv
  try {
    if (!Object.hasOwn(COMMANDS, command)) throw failErr(`知らないコマンド: ${command}（${Object.keys(COMMANDS).join('・')}）`)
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
