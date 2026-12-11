// settle の静的な処理（docs/design/prd-spec-split.md「settle の周」「項目の状態」「停止規則」「hold の指定の出どころ」「probe への結合」）。
// 旧 prd-spec.js の resolver 周りの制御（holdOrders・holdFails・cycleKinds・wasQuestion・resolveCycle の再試行）と、doc_check の resolutions の
// 形の検査の移し先。台帳にも node:fs にも触れない純関数だけを持つ（文字列の照合に要る行の読み出しは呼ぶ側が関数で渡す）。
import { createHash } from 'node:crypto'
import { noAdvice } from '../../ledger/scripts/api.mjs'

const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v)
export const canonicalJson = (v) => JSON.stringify(sortDeep(v))
export const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const arr = (v) => (Array.isArray(v) ? v : [])

// settle の周の上限の既定（loom の config から渡される。設計の決定 12）。
export const DEFAULT_LIMIT = 2
// 連続した不合格の回数の境目（設計「項目の状態」）。問いは 2 回落ちたら変換を指定され、hold は 2 回落ちたら止まる。
export const CONVERT_AT = 2
export const HOLD_STOP_AT = 2

// 止まる理由ごとの再開の可否（共有の statusSchema に欄を足さず、止めたスキルの閉じた表が持つ）。
export const CAUSES = Object.freeze({
  hold_failed: Object.freeze({ resumable: false, why: '保持規則が連続して 2 回、検証に落ちた', next: '落ちた理由（SETTLE_STATUS の items）を読んで入力か決定を直し、settle の init からやり直す' }),
  converted_failed: Object.freeze({ resumable: false, why: '問いから変換した裁定が検証に落ちた', next: '落ちた理由を読み、入力か決定を直して settle の init からやり直す' }),
  cycle_limit: Object.freeze({ resumable: false, why: 'settle の周の上限に達してなお、検証を通っていない項目か聞くべき問いが残る', next: '残った項目（SETTLE_STATUS の items）を人が裁定するか入力を直し、上限を上げて settle の init からやり直す' }),
  question: Object.freeze({ resumable: true, why: '検証を通った問いが利用者の回答を待っている', next: '回答を settle の answer に流し、同じ stateDir で次へ戻る（answer は S9 で足す）' }),
})

// probe にかける問いの verdict の閉集合（設計「probe への結合」。旧 verifier の fail の 5 種のうち not_reproduced は静的な検査 evidence_not_found に移した）。
export const VERDICT_PASS = 'pass'
export const SETTLE_VERDICTS = Object.freeze([VERDICT_PASS, 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping'])
export const STATIC_REASONS = Object.freeze(['evidence_not_found', 'unordered_hold'])
const VERDICT_TEXT = {
  insufficient_grounds: '出典が無い・実在しない・値が出典に無い',
  value_as_method: '価値の判断を方法論・先例・内部整合・実測として決めている',
  decidable: '入力・回答・合格した裁定で値が決まるのに、問いか保持規則にしている（決める出典を 1 つ示す）',
  mapping: '回答の当てはめが問いの範囲を超える',
}
export const verdictText = (v) => VERDICT_TEXT[v] || v

// ---------------- 裁定の形 ----------------

const OTHER = { must: ['value', 'why'], never: ['question', 'options', 'answer', 'hold'] }
// ruling ごとに持つ欄・持てない欄（旧 doc_check の resolutions の cases の移し先）。
const ROWS = {
  question: { must: ['question', 'options'], never: ['value', 'answer', 'hold'] },
  hold: { must: ['hold'], never: ['question', 'options', 'answer', 'value'] },
  answered_by: { must: ['value', 'evidence'], never: ['question', 'options', 'answer', 'hold'] },
  precedent: { must: ['value', 'evidence'], never: ['question', 'options', 'answer', 'hold'] },
  measured: { must: ['value', 'evidence'], never: ['question', 'options', 'answer', 'hold'] },
  internal: OTHER,
  method: OTHER,
}
const ABOUT_KEYS = ['open', 'element', 'decision', 'pair', 'finding']

// 1 つの裁定の形の誤り（問題の文の配列）。スキーマ（欄の型・enum）は契約の照合が見る。ここは ruling と欄の対応と、論点の指し方。
export function resolutionProblems(r) {
  const out = []
  const where = `裁定 ${r && r.id}`
  const row = ROWS[r && r.ruling]
  if (!row) return [`${where}: ruling が表に無い`]
  for (const k of row.must) if (r[k] === undefined) out.push(`${where}: ruling ${r.ruling} は ${k} を持つ`)
  for (const k of row.never) if (r[k] !== undefined) out.push(`${where}: ruling ${r.ruling} は ${k} を持てない（欄ごと消す）`)
  const about = r.about && typeof r.about === 'object' ? r.about : {}
  const keys = ABOUT_KEYS.filter((k) => about[k] !== undefined)
  if (keys.length !== 1) out.push(`${where}: about は論点を 1 つだけ指す（${ABOUT_KEYS.join('・')} のどれか）`)
  if (r.ruling === 'question' && arr(r.options).length === 0) out.push(`${where}: 問いは候補（options）を 1 つ以上持つ`)
  if (r.ruling === 'hold' && arr(r.hold && r.hold.item_ids).length === 0) out.push(`${where}: 保持規則は触れる項目の ID（hold.item_ids）を持つ`)
  return out
}

// 論点の鍵（about の指す先）。同じ論点に有効な裁定が 2 つできないことの照合に使う。
export function topicOf(r) {
  const a = (r && r.about) || {}
  for (const k of ABOUT_KEYS) if (a[k] !== undefined) return `${k}:${Array.isArray(a[k]) ? [...a[k]].sort().join('+') : a[k]}`
  return null
}

// 覆された裁定・決定の ID の集合（supersedes）。
export const supersededIds = (resolutions) => new Set(arr(resolutions).flatMap((r) => arr(r && r.supersedes).map(String)))

// 結果の裁定の一覧の形の誤り（検査落ちに数えない。resolver の直しでなく呼ぶ側の誤り）。
export function listProblems(list, { known, orderedIds, topics, existing = [] }) {
  const out = []
  if (!Array.isArray(list)) return ['resolutions の配列が無い']
  const ids = list.map((r) => r && r.id)
  const dup = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))]
  if (dup.length) out.push(`裁定の ID が重複している: ${dup.join(', ')}`)
  for (const r of list) {
    if (!r || typeof r !== 'object') { out.push('裁定が object でない'); continue }
    if (known.has(r.id) && !orderedIds.has(r.id)) out.push(`裁定 ${r.id}: 既にある裁定を指定なしに書き直している（書き直せるのは直しの指定された ID だけ）`)
    out.push(...resolutionProblems(r))
  }
  // 同じ論点の重複は、既存と今回をまとめた有効な裁定（supersedes で覆われていないもの）で数える。
  const merged = [...arr(existing).filter((x) => !list.some((y) => y && y.id === x.id)), ...list.filter((r) => r && typeof r === 'object')]
  const dead = supersededIds(merged)
  const seen = new Map()
  for (const r of merged) { const t = topicOf(r); if (t && !dead.has(r.id)) seen.set(t, [...(seen.get(t) || []), r.id]) }
  for (const [t, who] of seen) if (who.length > 1) out.push(`同じ論点 ${t} に有効な裁定が複数ある: ${who.join(', ')}`)
  for (const t of topics) if (!seen.has(t)) out.push(`裁定が無い論点: ${t}`)
  return out
}

// measured の evidence を実物に照らす（旧 verifier の not_reproduced の移し先。命令を実行せず、行を開いて文字列を照らすだけの静的な検査）。
// readLines(file) は行の配列か null（読めない）を返す。照らせない evidence があれば理由の文を返す（無ければ null）。
export function evidenceProblem(r, readLines) {
  if (r.ruling !== 'measured') return null
  for (const e of arr(r.evidence)) {
    const lines = readLines(e.file)
    if (!lines) return `${e.file} を開けない`
    if (e.line === undefined || !e.quote) return `${e.file} の行と逐語（line・quote）が無い`
    const at = lines[e.line - 1]
    if (at === undefined || !at.includes(e.quote)) return `${e.file}:${e.line} に「${e.quote}」が無い`
  }
  return null
}

// ---------------- 項目の状態 ----------------

export const itemKey = (it) => `${it.kind}:${it.id}`
export const formOf = (ruling) => (ruling === 'question' ? 'question' : ruling === 'hold' ? 'hold' : 'value')
export const newItem = (kind, id, o = {}) => ({ kind, id, state: 'ruled', fails: 0, form: 'value', prev_kind: null, reason: '', cycle: 0, digest: null, ...o })

// 連続失敗の回数から導く指定（設計「hold の指定の出どころ」。状態に持たず、毎周の入力として導く）。
//   rework: 落ちた項目を 1 回直す。 rehold: 落ちた hold を書き直す（値を決めない）。 convert: 2 回落ちた問いを保持規則か別の問いに変える。
export function ordersOf(items, resolutions = []) {
  const out = []
  const cov = coveredIds(items, resolutions)
  for (const it of items) {
    if (it.state !== 'failed' || cov.has(itemKey(it))) continue
    if (it.kind !== 'resolution') { out.push({ ...pick(it), order: 'rework' }); continue }
    if (it.form === 'hold') out.push({ ...pick(it), order: 'rehold' })
    else if (it.form === 'question' && it.fails >= CONVERT_AT) out.push({ ...pick(it), order: 'convert' })
    else out.push({ ...pick(it), order: 'rework' })
  }
  return out
}
const pick = (it) => ({ kind: it.kind, id: it.id, fails: it.fails, reason: it.reason })

// hold を書いてよい項目: 前の周も hold だった（書き直し）か、変換を指定された項目。指定の無い hold は取り込みが不合格に数える（旧 adopt・newHoldsInW の移し先）。
export const holdAllowed = (orders, id) => orders.some((o) => o.kind === 'resolution' && o.id === id && (o.order === 'rehold' || o.order === 'convert'))

// 1 つの項目の不合格を数える。
export function fail(it, reason, form = it.form) {
  return { ...it, state: 'failed', fails: it.fails + 1, reason, form }
}
export const pass = (it) => ({ ...it, state: 'verified', fails: 0, reason: '' })

// ---------------- 取り込み（probe の答えの機械的な適用） ----------------

// 問いの意図の ID（項目の鍵から決まる）。
export const intentIdOf = (it) => `I-${it.kind}-${it.id}`
// 意図の鍵は項目の中身（digest）から決まる。古い run の答えが、同じ束の ID で残っていても、中身が違えば合わない。
export const intentKeyOf = (it) => sha256(canonicalJson([it.kind, it.id, it.digest])).slice(0, 16)

// probe の答えを項目の状態に写す（設計「probe への結合」）。判断は無い: verdict が pass なら合格、それ以外は不合格として連続失敗に足す。
// undecided・判定の欠け・確認役の不一致・答えのファイルが無い停止（answer が null）も不合格として数え、合格にしない。理由を reason に残す。
// 返す { items, failedNow }: failedNow はこの取り込みで落ちた項目の鍵。
export function applyAnswer(items, bundleKeys, answer) {
  const keys = new Set(bundleKeys)
  const judgments = arr(answer && answer.judgments)
  const undecided = new Map(arr(answer && answer.undecided).map((u) => [u.intent_id, u.reason || 'undecided']))
  const failedNow = []
  const next = items.map((it) => {
    const k = itemKey(it)
    if (!keys.has(k)) return it
    const iid = intentIdOf(it)
    const j = judgments.find((x) => x.intent_id === iid)
    let reason = null
    if (!answer) reason = 'no_answer'
    else if (undecided.has(iid) && !j) reason = 'undecided'
    else if (!j) reason = 'no_answer'
    else if (j.key !== intentKeyOf(it)) reason = 'stale_answer'
    else if (j.confirm && j.confirm.verdict !== 'agree') reason = 'unconfirmed'
    else if (j.verdict !== VERDICT_PASS) reason = SETTLE_VERDICTS.includes(j.verdict) ? j.verdict : 'unknown_verdict'
    if (reason === null) return pass(it)
    failedNow.push(k)
    return fail(it, reason)
  })
  return { items: next, failedNow }
}

// ---------------- 停止規則（設計「停止規則」の表） ----------------

// 落ちた項目に対する停止。優先は hold の 2 回連続 → 変換した問いの不合格（設計の表どおり。変換先が hold でも問いでも、conv が落ちたら止める）。
export function failStop(items, failedNow) {
  const failed = items.filter((it) => failedNow.includes(itemKey(it)))
  const conv = failed.filter((it) => it.kind === 'resolution' && it.form === 'conv')
  if (conv.length) return stopOf('converted_failed', `変換した裁定が検証に落ちた: ${conv.map((x) => x.id).join(', ')}`)
  const holds = failed.filter((it) => it.kind === 'resolution' && it.form === 'hold' && it.fails >= HOLD_STOP_AT)
  if (holds.length) return stopOf('hold_failed', `保持規則が連続 ${HOLD_STOP_AT} 回、検証に落ちた: ${holds.map((x) => x.id).join(', ')}`)
  return null
}
export function stopOf(cause, reason) {
  return { stop: 'needs_input', reasons: [`${reason}（${CAUSES[cause].next}）`], cause }
}

// 裁定で覆われた項目（落ちた決定・要素の出典を、検証を通った裁定が supersedes・about で扱っている）。再び裁定を求めない。
export const coverKeys = (resolutions) => {
  const ids = new Set()
  for (const r of arr(resolutions)) {
    for (const s of arr(r.supersedes)) ids.add(`decision:${s}`)
    if (r.about && r.about.decision) ids.add(`decision:${r.about.decision}`)
    if (r.about && r.about.element) ids.add(`element:${r.about.element}`)
  }
  return ids
}
export function coveredIds(items, resolutions) {
  const ok = new Set(items.filter((it) => it.kind === 'resolution' && it.state === 'verified').map((it) => it.id))
  return coverKeys(arr(resolutions).filter((r) => ok.has(r.id)))
}
export const stillFailed = (items, resolutions) => {
  const cov = coveredIds(items, resolutions)
  return items.filter((it) => it.state === 'failed' && !cov.has(itemKey(it)))
}

// 検証を通った問いのうち、まだ回答の無いもの（質問の導出。設計「1 周の順序」の 3）。覆された裁定は問わない。
export function pendingQuestions(items, resolutions) {
  const ok = new Set(items.filter((it) => it.kind === 'resolution' && it.state === 'verified').map((it) => it.id))
  const dead = supersededIds(resolutions)
  return arr(resolutions)
    .filter((r) => r.ruling === 'question' && ok.has(r.id) && r.answer === undefined && !dead.has(r.id))
    // 裁定の役の出力（resolutions.json の question）には推奨の欄が無く、コードは根拠なしに推奨を作れない。だから noAdvice にして理由を残す暫定
    // （ledger api.md「問いの推奨（#379）」）。役に 4 欄を出させる変更（SETTLE_RESOLUTION・settle の resolver.md・probe の GUIDES.question）は S9 で決める（prd-spec-split.md の S9 の行）。
    .map((r) => ({ id: r.id, text: r.question.text, ...noAdvice('裁定の役の出力に推奨の欄が無く、コードは根拠なしに推奨を作れない（候補のどれを採るかは利用者の判断）', `out/settle/resolutions.json の ${r.id}（options・searched）`, '回答が無い間、settle は needs_input で止まったままで、裁定は先へ進まない') }))
}

// 周の終わりの遷移（設計「settle の周」の表の AfterProbe → Settle）。st は SETTLE_STATUS、failedNow はこの取り込みで落ちた項目の鍵。
// 返すのは status に重ねる差分。
export function afterRound(st, items, resolutions, failedNow) {
  const stop = failStop(items, failedNow)
  if (stop) return { items, stopped: stop, phase: 'done' }
  const failed = stillFailed(items, resolutions)
  if (failed.length) {
    if (st.rounds >= st.limit) return { items, stopped: stopOf('cycle_limit', `settle の周の上限（${st.limit}）に達しても検証を通っていない項目が残る: ${failed.map((x) => x.id).join(', ')}`), phase: 'done' }
    return { items, rounds: st.rounds + 1, phase: 'rule', stopped: null }
  }
  const qs = pendingQuestions(items, resolutions)
  if (qs.length) {
    // 最後の周で問わない（回答のあとの再開が周を 1 つ使えるときだけ問う）。
    if (st.rounds >= st.limit) return { items, stopped: stopOf('cycle_limit', `settle の周の上限（${st.limit}）に達していて、回答のあとの再開に使える周が無い（問い: ${qs.map((q) => q.id).join(', ')}）`), phase: 'done' }
    return { items, questions: qs, gates: st.gates + 1, stopped: { stop: 'needs_input', reasons: [`検証を通った問いが回答を待っている: ${qs.map((q) => q.id).join(', ')}`], cause: 'question' }, phase: 'done' }
  }
  return { items, stopped: { stop: 'complete', reasons: ['全ての項目が検証を通った'] }, phase: 'done' }
}

// ---------------- 問いの束（probe にかける） ----------------

const GUIDES = {
  question: '問いが質問条件を満たすか確かめる: 入力・回答・合格済みの裁定で値が決まる論点を問いにしていないか（decidable。決める出典を 1 つ示す）、方法論の論点を問いにしていないか、候補が根拠にある内容だけか（insufficient_grounds）。',
  hold: '保持規則が、決まっていない事実を隠さず次に何をしてよいかだけを確定しているか。入力・回答・合格済みの裁定で決まる論点を保持規則にしていないか（decidable）。値を決めていたら value_as_method。',
  value: '裁定の分類を確かめる: プロダクトの価値の判断を method・precedent・internal・measured として決めていないか（value_as_method）。先例・内部整合の両側・回答の行の出典が実在し、値を支えるか（insufficient_grounds）。answered_by は回答の文面から値が言えるか（mapping）。value と options の decision_text が根拠に無い値を含まないか。',
  conv: '変換した裁定（問いを保持規則か別の問いにしたもの）が、質問条件・保持規則の条件を満たすか確かめる。',
  decision: 'intake の既定・先例・不変条件の決定が、方法論の範囲に収まるか（案件の要求そのもの・外部に波及する値・依頼者が保留した事項を既定にしていないか）。先例は実在し合格済みか。invariant は規範の文が振る舞いを縛るか。',
  element: '流れの要素の出典を確かめる: {input} の引用が入力に逐語で実在し要素を支えるか、{decision} が指す決定がその要素を支え矛盾しないか、{open} の内容が要素と関係するか、constraints の決定が実際に縛るか、obtain と effect が定義に合うか。',
}
export const guideOf = (it) => (it.kind === 'resolution' ? GUIDES[it.form] || GUIDES.value : GUIDES[it.kind])

// 項目の本文（probe が読む写しと、事実の claim の元）。
export function itemBody(it, { resolutions, decisions, flow }) {
  if (it.kind === 'resolution') return arr(resolutions).find((r) => r.id === it.id) || null
  if (it.kind === 'decision') return arr(decisions).find((d) => d.id === it.id) || null
  return arr(flow && flow.elements).find((e) => e.id === it.id) || null
}
export const digestOf = (body) => sha256(canonicalJson(body))

// probe の問いの束を作る。写し（<stateDir>/settle/ の下のファイルの絶対 path）は、項目ごとの本文を 1 ファイルに並べたもので、
// readable_files の範囲で項目ごとに指す。snapFile は絶対 path、lineRanges は項目の鍵 → { start, end }。
export function buildQuery({ bundleId, items, bodies, snapFile, lineRanges }) {
  const facts = items.map((it) => ({
    id: `${it.kind}-${it.id}`, type: it.kind, origin: 'settle', unit: null,
    claim: `${it.kind} ${it.id}`, quote: null, subject: null, obligation: null,
    layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
  }))
  const intents = items.map((it) => {
    const range = lineRanges[itemKey(it)]
    return {
      id: intentIdOf(it),
      key: intentKeyOf(it),
      kind: `settle_${it.kind}`,
      guide: `${guideOf(it)} verdict は ${SETTLE_VERDICTS.map((v) => (v === VERDICT_PASS ? `${v}（合格）` : `${v}（${verdictText(v)}）`)).join('、')}のどれか。合否は 2 値で、怪しいが直せば通りそうなものを合格にしない。裁定や決定を書き直さない。`,
      verdicts: [...SETTLE_VERDICTS],
      verify: { mode: 'none', confirm_guide: null },
      basis: [`${it.kind}-${it.id}`],
      related: [],
      omitted: 0,
      omitted_ids: [],
      omitted_more: 0,
      same_location: [],
      obligation: null,
      readable_files: [{ id: `${it.kind}-${it.id}`, file: snapFile, start: range.start, end: range.end }],
    }
  })
  return {
    schema: 1,
    bundle_id: bundleId,
    stage_label: 'settle',
    plan_guide: null,
    group: { enabled: false, guide: '', schema_hint: '{}' },
    units: [],
    facts,
    intents,
  }
}

// 写しのファイルの中身と、項目ごとの行の範囲。
export function renderSnapshot(items, bodies) {
  const lines = []
  const ranges = {}
  for (const it of items) {
    const start = lines.length + 1
    lines.push(`## ${it.kind} ${it.id}`)
    lines.push(...JSON.stringify(bodies[itemKey(it)], null, 1).split('\n'))
    ranges[itemKey(it)] = { start, end: lines.length }
    lines.push('')
  }
  return { text: lines.join('\n'), ranges }
}

// ---------------- 入力との同期 ----------------

// 検証にかける決定（intake の既定・先例と不変条件。入力から引いた決定は検証しない）。
export const verifiedDecisions = (decisions) => arr(decisions).filter((d) => d && (d.source === 'default' || d.source === 'precedent' || d.kind === 'invariant'))

// 決定と flow の要素の項目を、今の内容に合わせる。内容（digest）が変わった項目は検証前に戻す（旧は flow が書き換えた要素の verdict を戻した。
// 書く前後の digest の比較は flow の rewritten と同じ事実で、settle の側でも digest から導ける）。消えた項目は落とす。裁定の項目はそのまま。
export function syncItems(items, { decisions, flow }) {
  const want = new Map()
  for (const d of verifiedDecisions(decisions)) want.set(`decision:${d.id}`, { kind: 'decision', id: d.id, digest: digestOf(d) })
  for (const e of arr(flow && flow.elements)) want.set(`element:${e.id}`, { kind: 'element', id: e.id, digest: digestOf(e) })
  const have = new Map(items.filter((it) => it.kind !== 'resolution').map((it) => [itemKey(it), it]))
  const kept = items.filter((it) => it.kind === 'resolution')
  const next = []
  for (const [k, w] of want) {
    const cur = have.get(k)
    next.push(cur && cur.digest === w.digest ? cur : newItem(w.kind, w.id, { digest: w.digest }))
  }
  return [...kept, ...next]
}

// 論点: 裁定の無い open（TRIAGE の O-T と FLOW の O-F）。裁定の項目が落ちていても論点は埋まっている（直しは orders が持つ）。
export function openTopics({ triageOpen, flowOpen, resolutions }) {
  const ruled = new Set(arr(resolutions).map((r) => r && r.about && r.about.open).filter(Boolean))
  return [...arr(triageOpen), ...arr(flowOpen)].map((o) => ({ id: o.id, text: o.text, searched: o.searched ?? '', kind: o.kind ?? null })).filter((o) => !ruled.has(o.id))
}
