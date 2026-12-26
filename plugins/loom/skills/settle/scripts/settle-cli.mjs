// settle の CLI（docs/design/prd-spec-split.md「スキルの一覧」の settle、「settle の周」）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（triage と flow が complete のとき SETTLE_STATUS を作る）・begin（次の段の入力を返す。resolver の波・probe・完了か止まり）・
// ingest（resolver の結果を検査して SETTLE_RESOLUTIONS と probe の問いの束を書く）・absorb（probe の答えを項目の状態に写し、停止規則を当てる）・
// answer（needs_input の停止に回答か自律判断を流し、同じ stateDir で次の周へ戻る。形式モデルの Resume・RulingAnswer）。
// loom の next はこの CLI を呼ばない（SKILL.md が呼ぶ）。main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, NO_FLOW, decisionsDigest, goalQuotes, inputTexts, isPrdPlan, listContracts, openLedger, quoteFound, readContract } from '../../ledger/scripts/api.mjs'
import {
  ANSWER_BY, CAUSES, DEFAULT_LIMIT, answerProblems, applyAnswer, applyReplies, applyRulings, afterRound, canResume, resolutionAdvice, buildQuery, canonicalJson, coverKeys, digestOf, evidenceProblem, formOf, holdAllowed, itemBody, itemKey, listProblems,
  newItem, openTopics, ordersOf, relatedOf, renderSnapshot, sha256, supersededIds, syncItems, targetsOf, verifiedOf, fail as failItem,
} from './settle-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FILES = { resolutions: 'resolutions.json', status: 'status.json' }
const RESULT = 'result.json'
// settle の own の記録（共有の契約のスキーマに欄を足さない）。ADVICE は問いの推奨の 4 欄（#379）、ANSWERS は answer で受けた裁定と出どころ。
const ADVICE = 'advice.json'
const ANSWERS = 'answers.json'
const FLAGS = { init: ['state', 'limit'], begin: ['state'], ingest: ['state', 'result'], absorb: ['state', 'missing'], answer: ['state', 'answers', 'by', 'ref'] }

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
  limit, run: '', rounds: 0, gates: 0, bundles: 0, phase: 'rule', resolutions_digest: null, decisions_digest: null, bundle: null, items: [], reflect: [], integrity: [],
})

// 前段（triage・flow）の契約を読む。settle は前段の契約をスキーマで照らして読むだけで、前段の scripts は import しない（INV-1）。
function upstream(o) {
  const state = need(o, 'state')
  const tri = readContract(state, KIND.TRIAGE)
  const decs = readContract(state, KIND.TRIAGE_DECISIONS)
  if (!tri || !decs) throw failErr('前段の契約（TRIAGE・TRIAGE_DECISIONS）が無い')
  // PRD の段（plan の文書が要求文書だけ）は flow を通らない。仕様の段から差し戻したときに残る古い FLOW も読まない。
  if (isPrdPlan(tri.plan)) return { tri, decisions: decs.decisions, flow: NO_FLOW, prd: true }
  const flow = readContract(state, KIND.FLOW)
  if (!flow) throw failErr('前段の契約（FLOW）が無い（仕様の段は flow の後）')
  return { tri, decisions: decs.decisions, flow, prd: false }
}
const resolutionsOf = (o) => (readContract(need(o, 'state'), KIND.SETTLE_RESOLUTIONS) || { resolutions: [] }).resolutions
const readOwnJson = (H, f, empty) => (H.ownExists(f) ? JSON.parse(H.readOwn(f)) : empty)
// 推奨の記録は、裁定の中身（advice を除いた本体）の digest が今の裁定と合うときだけ使う（書き直された問いに古い推奨を付けない）。
const adviceOf = (H) => {
  const rec = readOwnJson(H, ADVICE, {})
  return (r) => (rec[r.id] && rec[r.id].digest === digestOf(r) ? rec[r.id].advice : null)
}
// answer で受けた、裁定に写していない回答（id → 回答の文と、問いへの自由記述なら元の問い・候補。同じ ID は最後の行）。次の周の orders と、書き直した裁定・その写しに載せる。
const repliesOf = (H) => Object.fromEntries(readOwnJson(H, ANSWERS, []).filter((a) => a.kind === 'ruling')
  .map((a) => [a.id, { answer: a.text, ...(a.question ? { question: a.question, options: a.options } : {}) }]))

function cmdInit(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  const tst = readContract(state, KIND.TRIAGE_STATUS)
  if (!tst || !tst.stopped || tst.stopped.stop !== 'complete') throw failErr('triage が complete でない（settle は triage の後）')
  const tri = readContract(state, KIND.TRIAGE)
  // PRD の段は FLOW_STATUS を読まない（仕様の段から戻したときに残る古い・壊れた契約で止めない）。
  const fst = tri && isPrdPlan(tri.plan) ? null : readContract(state, KIND.FLOW_STATUS)
  if (!(tri && isPrdPlan(tri.plan)) && (!fst || !fst.stopped || fst.stopped.stop !== 'complete')) throw failErr('flow が complete でない（仕様の段の settle は flow の後）')
  const limit = o.limit === undefined ? DEFAULT_LIMIT : Number(o.limit)
  if (!Number.isInteger(limit) || limit < 1) throw failErr('--limit は 1 以上の整数')
  const up = upstream(o)
  return H.withLock(() => {
    H.removeContract(FILES.resolutions)
    for (const q of listContracts(state, KIND.SETTLE_QUERY)) H.removeContract(q.file)
    for (const f of [RESULT, ADVICE, ANSWERS]) if (H.ownExists(f)) H.removeOwn(f)
    const items = syncItems([], { decisions: up.decisions, flow: up.flow })
    H.writeContract(FILES.status, { ...statusBase(limit), run: randomBytes(4).toString('hex'), items, decisions_digest: decisionsDigest(up.decisions) })
    // targets の無い決定は組を作れない。矛盾を見ていないことを返す。
    return { ok: true, items: items.length, limit, untargeted: up.decisions.filter((d) => targetsOf(d).length === 0).map((d) => d.id) }
  })
}

// 今の入力から導く resolver の仕事: 裁定の無い open と、失敗した項目の指定（hold・変換・直し）。
function workOf(o, st, H) {
  const up = upstream(o)
  const resolutions = resolutionsOf(o)
  const topics = openTopics({ triageOpen: up.tri.open, flowOpen: up.flow.open, resolutions })
  const replies = repliesOf(H)
  const orders = ordersOf(st.items, resolutions, replies)
  return { up, resolutions, topics, orders, replies }
}

function cmdBegin(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw failErr('init が先（SETTLE_STATUS が無い）')
  if (st.stopped) return { step: null, stop: st.stopped.stop, cause: st.stopped.cause ?? null, reasons: st.stopped.reasons }
  if (st.phase === 'verify') return { step: 'probe', bundle: st.bundle.id, query: `probe-query-${st.bundle.id}.json` }
  const w = workOf(o, st, H)
  if (w.topics.length === 0 && w.orders.length === 0) {
    // 裁定する物が無い周は、resolver を起こさず検証に進める。
    return H.withLock(() => ingestList(o, H, statusOf(o), []))
  }
  const goal = readContract(o.state, KIND.GOAL)
  return {
    step: 'resolver', result: H.ownPath(RESULT), round: st.rounds, limit: st.limit,
    topics: w.topics, orders: w.orders, resolutions: w.resolutions, decisions: w.up.decisions, plan: w.up.tri.plan, flow: w.up.flow,
    sources: w.up.tri.sources, goal_quotes: goalQuotes(goal), goal_file: goal ? path.resolve(o.state, 'out', 'goal', 'goal.json') : null, answers_file: H.ownPath(ANSWERS),
  }
}

// answered_by の裁定が、照合元（渡された入力・goal の引用・これまでの回答の文）に逐語で在る引用を 1 件も持たない誤り。
// 検証の不合格に数えないのは、写し間違い 1 つで周を使わせないため。
function quoteProblems(o, H, list) {
  const claims = list.filter((r) => r && r.ruling === 'answered_by')
  if (!claims.length) return []
  const texts = [...inputTexts(o.state), ...readOwnJson(H, ANSWERS, []).map((a) => a.text)]
  const quotes = (r) => (Array.isArray(r.evidence) ? r.evidence : []).map((e) => e && e.quote)
  return claims.filter((r) => !quotes(r).some((q) => quoteFound(q, texts)))
    .map((r) => `裁定 ${r.id}: answered_by の evidence の引用が、依頼文にも渡した文書にも回答にも逐語で無い（${quotes(r).map((q) => `「${q ?? ''}」`).join('') || '引用が無い'}）`)
}

// ingest: resolver の結果（resolutions の配列）を検査し、台帳と問いの束を書く。形の誤りは何も書かずに拒む（検証落ちに数えない）。
function cmdIngest(o) {
  const H = ledgerOf(o)
  const resultFile = need(o, 'result')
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


function ingestList(o, H, st, submitted) {
  const w = workOf(o, st, H)
  const known = new Set(w.resolutions.map((x) => x.id))
  const orderedIds = new Set(w.orders.filter((x) => x.kind === 'resolution').map((x) => x.id))
  // 問いの推奨の 4 欄（advice）は役の提出にだけ載る。照らしてから外し、契約には本体だけを書く（SETTLE_RESOLUTION は閉じた形）。
  const adviceProblems = []
  const advised = {}
  const written = submitted.map((r) => {
    if (!r || typeof r !== 'object') return r
    const got = resolutionAdvice(r)
    adviceProblems.push(...got.problems)
    const { advice, ...body } = r
    if (got.advice) advised[body.id] = got.advice
    return body
  })
  const problems = [...adviceProblems, ...listProblems(written, { known, orderedIds, topics: [], existing: w.resolutions }), ...quoteProblems(o, H, written)]
  // 候補が覆せるのは今ある決定だけ（裁定を覆すと、その裁定が閉じていた未決が誰にも閉じられずに残る）。
  const decisionIds = new Set(w.up.decisions.map((d) => d.id))
  for (const r of written) for (const opt of Array.isArray(r && r.options) ? r.options : []) {
    const bad = [].concat((opt && opt.supersedes) ?? []).filter((id) => !decisionIds.has(id))
    if (bad.length) problems.push(`裁定 ${r.id}: 候補「${opt.label}」の supersedes が今ある決定の ID でない: ${bad.join(', ')}`)
  }
  for (const x of w.orders) if (x.answer !== undefined && written.some((r) => r && r.id === x.id && r.ruling === 'question')) problems.push(`裁定 ${x.id}: 回答を受けた問いを、もう一度問いにしている（回答の文どおりの値か保持規則にする）`)
  // 指された論点の裁定が揃っているかは、既存の裁定と合わせて見る（直しだけの周は topics が空）。
  for (const t of w.topics) if (!written.some((x) => x.about && x.about.open === t.id)) problems.push(`裁定が無い open: ${t.id}`)
  for (const id of orderedIds) if (!written.some((x) => x.id === id)) problems.push(`直しの指定された裁定 ${id} が結果に無い`)
  // 落ちた決定・要素の出典・組は、書き直さず裁定で覆す（supersedes か about）。覆う裁定が無ければ、同じ項目が検証に出ないまま残る。
  // 組は、前の周に合格した裁定と今回の裁定を合わせて覆うことがある。
  const rewritten = new Set(written.map((x) => x && x.id))
  const covered = coverKeys([...verifiedOf(st.items, w.resolutions).filter((x) => !rewritten.has(x.id)), ...written.filter(Boolean)], st.items)
  for (const o of w.orders) if (o.kind !== 'resolution' && !covered.has(`${o.kind}:${o.id}`)) problems.push(`落ちた ${o.kind} ${o.id} を覆す裁定が無い（supersedes か about.${o.kind} で指す）`)
  if (problems.length) throw failErr(`resolver の結果の形が違う（何も書いていない）: ${problems.join(' / ')}`, { problems })
  const readLines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n') : null)
  const orderOf = (id) => w.orders.find((x) => x.kind === 'resolution' && x.id === id)
  let items = st.items.map((x) => ({ ...x }))
  const failedNow = []
  // 回答を当てはめた裁定に、回答の文を残す（flow はこの answer を回答として組み直しに使う）。値を決めない保持規則には載せない。
  const stamped = written.map((x) => (w.replies[x.id] && x.ruling !== 'hold' ? { ...x, answer: w.replies[x.id].answer } : x))
  const merged = [...w.resolutions.filter((x) => !written.some((y) => y.id === x.id)), ...stamped.map((x) => ({ ...x, cycle: st.rounds }))]
  for (const res of stamped) {
    const k = `resolution:${res.id}`
    const prior = items.find((x) => itemKey(x) === k)
    const ord = orderOf(res.id)
    const form = ord && ord.order === 'convert' ? 'conv' : formOf(res.ruling)
    let it = prior
      ? { ...prior, state: 'ruled', prev_kind: prior.form, form, fails: prior.form === form ? prior.fails : 0, reason: '', cycle: st.rounds, digest: digestOf(res) }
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
  // 推奨は契約に書いた行（cycle の印を付けたあと）の digest に結ぶ。
  const stored = Object.fromEntries(Object.entries(advised).map(([id, adv]) => [id, { digest: digestOf(merged.find((x) => x.id === id)), advice: adv }]))
  if (Object.keys(stored).length) H.writeOwn(ADVICE, JSON.stringify({ ...readOwnJson(H, ADVICE, {}), ...stored }))
  const base = { ...st, items, resolutions_digest: sha256(canonicalJson(merged)), decisions_digest: decisionsDigest(w.up.decisions) }
  if (bundleItems.length === 0) {
    // 検証に出す物が無い（静的な落ちだけ、または全て検証済み）: 取り込みの終わりと同じ遷移に進める。
    return settle(H, base, items, merged, failedNow, null)
  }
  const inputs = { resolutions: merged, decisions: w.up.decisions, flow: w.up.flow, open: [...w.up.tri.open, ...w.up.flow.open] }
  const bodies = Object.fromEntries(bundleItems.map((x) => {
    const body = itemBody(x, inputs)
    const reply = (x.kind === 'resolution' && w.replies[x.id]) || null
    const related = relatedOf(x, body, { ...inputs, reply })
    return [itemKey(x), { ...body, ...(reply ? { reply } : {}), ...(related ? { related } : {}) }]
  }))
  const snap = renderSnapshot(bundleItems, bodies)
  const bundleId = `${st.run}r${st.rounds}b${st.bundles + 1}`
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
  const next = afterRound(st, items, resolutions, failedNow, adviceOf(H))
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
    if (decisionsDigest(up.decisions) !== st.bundle.decisions_digest) throw failErr('問いの束を作ったあとに triage の決定が変わった（取り込まない。init からやり直す）')
    const file = `answer-${st.bundle.id}.json`
    const answer = readContract(state, KIND.PROBE_ANSWER, { file })
    if (!answer && o.missing !== 'true') throw failErr(`probe の答えが無い（${file}）。probe を流すか、答え無しの不合格として数えるなら --missing true`)
    if (answer && answer.bundle_id !== st.bundle.id) throw failErr(`答えの bundle_id（${answer.bundle_id}）が束（${st.bundle.id}）と違う（取り込まない）`)
    const applied = applyAnswer(st.items, st.bundle.items, answer || null)
    return settle(H, st, applied.items, resolutions, [...applied.failedNow, ...st.bundle.static_failed], st.bundle.items)
  })
}

// answer: needs_input の停止に答えを流す。答えの出どころは user（利用者の回答）か judgment（playbook の段の自律判断、--ref に判断の記録の参照）。
// 再開に使う周が無ければ拒む（RulingAnswer・Resume の SRetry）。全ての問いに一度に答える（欠けた id・知らない id は拒む）。何かを拒むときは何も書かない。
function cmdAnswer(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  const file = need(o, 'answers')
  rejectInside(state, [file])
  const by = o.by === undefined ? 'user' : o.by
  if (!ANSWER_BY.includes(by)) throw failErr(`--by は ${ANSWER_BY.join('・')} のどれか`)
  if (by === 'judgment' && (typeof o.ref !== 'string' || !o.ref)) throw failErr('--by judgment には --ref（自律判断の記録の参照）が要る（利用者の回答として扱わない）')
  if (by === 'user' && o.ref !== undefined) throw failErr('--ref は --by judgment のときだけ')
  const body = readJson(file, '回答')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw failErr('init が先（SETTLE_STATUS が無い）')
    if (!st.stopped || st.stopped.stop !== 'needs_input') throw failErr('回答を待つ停止でない（answer は needs_input の停止だけに流す）')
    const cause = st.stopped.cause
    if (!cause || !CAUSES[cause] || !CAUSES[cause].resumable) throw failErr(`この停止（${cause ?? '理由なし'}）は answer で再開できない（init からやり直す）`)
    if (!canResume(st)) throw failErr(`settle の周の上限（${st.limit}）に達していて、再開に使える周が無い（init からやり直す）`)
    const want = st.questions.map((q) => q.id)
    if (want.length === 0) throw failErr('答える問いが無い（status の questions が空）')
    const rows = body && body.answers
    const problems = answerProblems(rows, want)
    if (problems.length) throw failErr(`回答の形が違う（何も書いていない）: ${problems.join(' / ')}`, { problems })
    const source = by === 'judgment' ? { by, ref: o.ref } : { by }
    let resolutions = resolutionsOf(o)
    let items = st.items
    let freed = new Map()
    if (cause === 'question') {
      ({ items, resolutions, freed } = applyReplies(items, resolutions, rows))
      H.writeContract(FILES.resolutions, { schema: 1, resolutions, resolutions_digest: sha256(canonicalJson(resolutions)) })
    } else {
      // RulingAnswer: 落ちていた項目の連続失敗を 0 に戻し、裁定を受けた項目を次の周の answer の指定にする。
      items = applyRulings(st.items, want)
    }
    // 自由記述は元の問いと候補も控える（書き直すと裁定からは消える）。
    const record = (r) => {
      const asked = freed.get(r.id)
      return { id: r.id, text: r.text, kind: cause === 'question' && !asked ? 'question' : 'ruling', cause, round: st.rounds, ...source, ...(asked ? { question: asked.question, options: asked.options } : {}) }
    }
    const prev = readOwnJson(H, ANSWERS, [])
    H.writeOwn(ANSWERS, JSON.stringify([...prev, ...rows.map(record)]))
    H.writeContract(FILES.status, {
      ...st, items, rounds: st.rounds + 1, phase: 'rule', stopped: null, questions: [], bundle: null,
      resolutions_digest: sha256(canonicalJson(resolutions)),
    })
    return { ok: true, step: 'resolver', cause, answered: want, ...source, round: st.rounds + 1, limit: st.limit }
  })
}

const COMMANDS = { init: cmdInit, begin: cmdBegin, ingest: cmdIngest, absorb: cmdAbsorb, answer: cmdAnswer }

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
