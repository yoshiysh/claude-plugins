// settle の静的な処理（docs/design/prd-spec-split.md「settle の周」「項目の状態」「停止規則」「hold の指定の出どころ」「probe への結合」）。
// 旧 prd-spec.js の resolver 周りの制御（holdOrders・holdFails・cycleKinds・wasQuestion・resolveCycle の再試行）と、doc_check の resolutions の
// 形の検査の移し先。台帳にも node:fs にも触れない純関数だけを持つ（文字列の照合に要る行の読み出しは呼ぶ側が関数で渡す）。
import { createHash } from 'node:crypto'
import { noAdvice, norm, roleAdvice } from '../../ledger/scripts/api.mjs'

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
// hold_failed・converted_failed は形式モデルの RulingAnswer（tests/formal/prd-spec-split/Design.tla）どおり、settle の周に余りがあるときだけ answer で再開できる（S9-2）。
// 周の上限に達していれば再開できない（RulingAnswer の SRetry）。question は Resume で、問う前に周の余りを確保している（CanAsk）。
export const CAUSES = Object.freeze({
  hold_failed: Object.freeze({ resumable: true, why: '保持規則が連続して 2 回、検証に落ちた', next: '落ちた項目の裁定（questions の各 id）を settle の answer に流し、同じ stateDir で次の周へ戻る。周の上限に達していれば再開できず、入力か決定を直して init からやり直す' }),
  converted_failed: Object.freeze({ resumable: true, why: '問いから変換した裁定が検証に落ちた', next: '落ちた項目の裁定（questions の各 id）を settle の answer に流し、同じ stateDir で次の周へ戻る。周の上限に達していれば再開できず、入力か決定を直して init からやり直す' }),
  cycle_limit: Object.freeze({ resumable: false, why: 'settle の周の上限に達してなお、検証を通っていない項目か聞くべき問いが残る', next: '残った項目（SETTLE_STATUS の items）を人が裁定するか入力を直し、上限を上げて settle の init からやり直す' }),
  question: Object.freeze({ resumable: true, why: '検証を通った問いが回答を待っている', next: '回答を settle の answer に流し、同じ stateDir で次の周へ戻る' }),
})
// 再開に使う周が残っているか（RulingAnswer・Resume の SRetry）。
export const canResume = (st) => st.rounds < st.limit
// 回答の出どころ。judgment は playbook の段の自律判断（docs/design/loom-playbook.md「利用者へ返すとき」、#438）で、利用者の回答として扱わない。
export const ANSWER_BY = Object.freeze(['user', 'judgment'])

// probe にかける問いの verdict の閉集合（設計「probe への結合」。旧 verifier の fail の 5 種のうち not_reproduced は静的な検査 evidence_not_found に移した）。
export const VERDICT_PASS = 'pass'
export const SETTLE_VERDICTS = Object.freeze([VERDICT_PASS, 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping', 'conflict'])
export const STATIC_REASONS = Object.freeze(['evidence_not_found', 'unordered_hold'])
const VERDICT_TEXT = {
  insufficient_grounds: '出典が無い・実在しない・値が出典に無い',
  value_as_method: '価値の判断を方法論・先例・内部整合・実測として決めている',
  decidable: '入力・回答・合格した裁定で値が決まるのに、問いか保持規則にしている（決める出典を 1 つ示す）',
  mapping: '回答の当てはめが問いの範囲を超える',
  conflict: '同じ条件で両立しない',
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
  const labels = arr(r.options).map((o) => norm(String((o && o.label) ?? '')))
  if (new Set(labels).size !== labels.length) out.push(`${where}: 空白の違いを除いて label が同じ候補がある（どちらを選んだ回答か決まらない）`)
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
//   answer: answer で裁定を受けた項目を、その裁定どおりに書き直す（RulingAnswer の後の Settle）。
// answers は id → 回答の記録（answer と、問いへの自由記述なら question・options）。書き直しが落ちた後の指定にも付ける（付けないと、回答の文が resolver に渡らない）。
export function ordersOf(items, resolutions = [], answers = {}) {
  const out = []
  const cov = coveredIds(items, resolutions)
  for (const it of items) {
    if (it.state !== 'failed' || cov.has(itemKey(it))) continue
    if (it.kind !== 'resolution') { out.push({ ...pick(it), order: 'rework', ...(it.members ? { members: it.members } : {}) }); continue }
    const told = Object.hasOwn(answers, it.id) ? answers[it.id] : null
    const order = told && it.reason === RULED_BY_ANSWER ? 'answer'
      : it.form === 'hold' ? 'rehold'
      : it.form === 'question' && it.fails >= CONVERT_AT ? 'convert' : 'rework'
    out.push({ ...pick(it), order, ...told })
  }
  return out
}
const pick = (it) => ({ kind: it.kind, id: it.id, fails: it.fails, reason: it.reason })

// hold を書いてよい項目: 前の周も hold だった（書き直し）か、変換を指定された項目。指定の無い hold は取り込みが不合格に数える（旧 adopt・newHoldsInW の移し先）。
// 回答の文を持つ指定は、書き直しが落ちた後でも、その回答が保持規則でもよい（裁定の中身は利用者か自律判断が決めた）。
export const holdAllowed = (orders, id) => orders.some((o) => o.kind === 'resolution' && o.id === id && (o.order === 'rehold' || o.order === 'convert' || o.answer !== undefined))
// answer で裁定を受けた項目の reason（次の周の orders が answer を指す印）。
export const RULED_BY_ANSWER = 'answered'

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
  if (conv.length) return { ...stopOf('converted_failed', `変換した裁定が検証に落ちた: ${conv.map((x) => x.id).join(', ')}`), ids: conv.map((x) => x.id) }
  const holds = failed.filter((it) => it.kind === 'resolution' && it.form === 'hold' && it.fails >= HOLD_STOP_AT)
  if (holds.length) return { ...stopOf('hold_failed', `保持規則が連続 ${HOLD_STOP_AT} 回、検証に落ちた: ${holds.map((x) => x.id).join(', ')}`), ids: holds.map((x) => x.id) }
  return null
}

// hold・変換した問いの停止で、answer に裁定を求める問い。推奨は作れない（裁定の役の案が 2 回か変換の後に落ちている）ので noAdvice。
export function rulingQuestions(items, ids, cause) {
  return ids.map((id) => {
    const it = items.find((x) => x.kind === 'resolution' && x.id === id)
    return {
      id,
      text: `${CAUSES[cause].why}（${id}、落ちた理由: ${verdictText(it ? it.reason : '')}）。この論点の裁定（決める値か、次に何をしてよいかの規則）は何か？`,
      ...noAdvice('裁定の役の案が検証に落ち続けていて、コードは根拠なしに裁定を作れない（論点の値は利用者か段の自律判断が決める）', `out/settle/status.json の items の ${id}（reason）と out/settle/resolutions.json の ${id}`, '裁定が無い間、settle は needs_input で止まったままで、論点は閉じない'),
    }
  })
}
export function stopOf(cause, reason) {
  return { stop: 'needs_input', reasons: [`${reason}（${CAUSES[cause].next}）`], cause }
}

// 裁定で覆われた項目（落ちた決定・要素の出典を、検証を通った裁定が supersedes・about で扱っている）。再び裁定を求めない。
// 組は、about.pair でメンバの全てを扱う裁定があるか、覆された決定と検証に落ちた決定を除いた残りが 1 件以下なら覆われる。
export const coverKeys = (resolutions, items) => {
  const ids = new Set()
  for (const r of arr(resolutions)) {
    for (const s of arr(r.supersedes)) ids.add(`decision:${s}`)
    if (r.about && r.about.decision) ids.add(`decision:${r.about.decision}`)
    if (r.about && r.about.element) ids.add(`element:${r.about.element}`)
  }
  const pairs = new Set(arr(resolutions).filter((r) => r.about && r.about.pair).map((r) => pairId(r.about.pair)))
  const dead = supersededIds(arr(resolutions).filter((r) => r.ruling !== 'hold' && r.ruling !== 'question'))
  for (const it of items) if (it.kind === 'decision' && it.state === 'failed') dead.add(it.id)
  for (const it of items) if (it.kind === 'pair' && (pairs.has(it.id) || it.members.filter((m) => !dead.has(m)).length <= 1)) ids.add(itemKey(it))
  return ids
}
export const verifiedOf = (items, resolutions) => {
  const ok = new Set(items.filter((it) => it.kind === 'resolution' && it.state === 'verified').map((it) => it.id))
  return arr(resolutions).filter((r) => ok.has(r.id))
}
export const coveredIds = (items, resolutions) => coverKeys(verifiedOf(items, resolutions), items)
export const stillFailed = (items, resolutions) => {
  const cov = coveredIds(items, resolutions)
  return items.filter((it) => it.state === 'failed' && !cov.has(itemKey(it)))
}

// 検証を通った問いのうち、まだ回答の無いもの（質問の導出。設計「1 周の順序」の 3）。覆された裁定は問わない。
// 推奨の 4 欄は裁定の役が問いごとに出し（#379）、ingest が roleAdvice で照らして settle の own の記録に残す。adviceFor(r) はその 4 欄か null を返す。
// 記録が無い（この版の ingest を通っていない）問いは、理由つきの推奨なしにする（推奨を作らない）。
export function pendingQuestions(items, resolutions, adviceFor = () => null) {
  const ok = new Set(items.filter((it) => it.kind === 'resolution' && it.state === 'verified').map((it) => it.id))
  const dead = supersededIds(resolutions)
  return arr(resolutions)
    .filter((r) => r.ruling === 'question' && ok.has(r.id) && r.answer === undefined && !dead.has(r.id))
    .map((r) => ({ id: r.id, text: r.question.text, ...(adviceFor(r) || noAdvice('裁定の役の推奨の記録が無い（この版の settle の ingest を通っていない裁定）', `out/settle/resolutions.json の ${r.id}（options・searched）`, '回答が無い間、settle は needs_input で止まったままで、裁定は先へ進まない')) }))
}

// 問いの裁定が持つ推奨の 4 欄（役の提出 r.advice）を options の label と照らす。問い以外は推奨を持てない。
export function resolutionAdvice(r) {
  if (r.ruling !== 'question') return r.advice === undefined ? { advice: null, problems: [] } : { advice: null, problems: [`裁定 ${r.id}: 推奨（advice）は問いだけが持つ`] }
  const got = roleAdvice(r.advice, arr(r.options).map((o) => o && o.label))
  return { advice: got.advice, problems: got.problems.map((p) => `裁定 ${r.id}: ${p}`) }
}

// answer の行を照らす（Resume は回答の行を数え、欠けた id は拒む）。want は答えるべき id。返すのは問題の文の配列。
export function answerProblems(rows, want) {
  if (!Array.isArray(rows)) return ['answers の配列が無い']
  const out = []
  const ids = rows.map((r) => r && r.id)
  const dup = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))]
  if (dup.length) out.push(`同じ id の回答が複数ある: ${dup.join(', ')}`)
  for (const r of rows) if (!r || typeof r.id !== 'string' || typeof r.text !== 'string' || !r.text.trim()) out.push(`回答の行は { id, text }（text は空でない）: ${JSON.stringify(r)}`)
  const extra = ids.filter((x) => !want.includes(x))
  if (extra.length) out.push(`答える問いに無い id: ${extra.join(', ')}（答えるのは ${want.join(', ')}）`)
  const miss = want.filter((x) => !ids.includes(x))
  if (miss.length) out.push(`回答の欠けた問い: ${miss.join(', ')}（全ての問いに一度に答える）`)
  return out
}

// RulingAnswer の項目の写し: 落ちていた項目は連続失敗を 0 に戻し、裁定を受けた項目には answer の印を付ける（次の周の orders が answer を指す）。
// 落ちていない項目は変えない。
export function applyRulings(items, ids) {
  return items.map((it) => {
    if (it.state !== 'failed') return it
    const ruled = it.kind === 'resolution' && ids.includes(it.id)
    return { ...it, fails: 0, reason: ruled ? RULED_BY_ANSWER : it.reason }
  })
}

// Resume の写し: 候補の label（空白の違いは無視する）で答えた問いは、裁定に label と、その候補が覆す決定を写して閉じる。
// それ以外（自由記述）は裁定に写さず、項目を「裁定を受けた」に戻して次の周に resolver が当てはめ、probe が確かめる。
// 「保留」のような文を、検証なしに決まった値にしないため。freed は自由記述で答えた問いの裁定。
export function applyReplies(items, resolutions, rows) {
  const text = new Map(rows.map((r) => [r.id, r.text]))
  const freed = new Map()
  const next = resolutions.map((r) => {
    if (!text.has(r.id)) return r
    const picked = arr(r.options).find((o) => norm(o.label) === norm(text.get(r.id)))
    if (!picked) { freed.set(r.id, r); return r }
    const supersedes = [...new Set([...arr(r.supersedes), ...arr(picked.supersedes)])]
    return { ...r, answer: picked.label, ...(supersedes.length ? { supersedes } : {}) }
  })
  return {
    resolutions: next, freed,
    items: items.map((it) => (it.kind === 'resolution' && freed.has(it.id) ? { ...it, state: 'failed', fails: 0, reason: RULED_BY_ANSWER } : it)),
  }
}

// 周の終わりの遷移（設計「settle の周」の表の AfterProbe → Settle）。st は SETTLE_STATUS、failedNow はこの取り込みで落ちた項目の鍵。
// 返すのは status に重ねる差分。
export function afterRound(st, items, resolutions, failedNow, adviceFor) {
  const stop = failStop(items, failedNow)
  if (stop) {
    const { ids, ...stopped } = stop
    // 周の余りが無ければ answer でも再開できない（RulingAnswer の SRetry）。問いを返さず、理由に書く。
    if (!canResume(st)) return { items, stopped: { ...stopped, reasons: [...stopped.reasons, `settle の周の上限（${st.limit}）に達していて、answer の後の再開に使える周が無い（init からやり直す）`] }, phase: 'done' }
    return { items, questions: rulingQuestions(items, ids, stopped.cause), stopped, phase: 'done' }
  }
  const failed = stillFailed(items, resolutions)
  if (failed.length) {
    if (st.rounds >= st.limit) return { items, stopped: stopOf('cycle_limit', `settle の周の上限（${st.limit}）に達しても検証を通っていない項目が残る: ${failed.map((x) => x.id).join(', ')}`), phase: 'done' }
    return { items, rounds: st.rounds + 1, phase: 'rule', stopped: null }
  }
  const qs = pendingQuestions(items, resolutions, adviceFor)
  if (qs.length) {
    // 最後の周で問わない（回答のあとの再開が周を 1 つ使えるときだけ問う）。
    if (st.rounds >= st.limit) return { items, stopped: stopOf('cycle_limit', `settle の周の上限（${st.limit}）に達していて、回答のあとの再開に使える周が無い（問い: ${qs.map((q) => q.id).join(', ')}）`), phase: 'done' }
    return { items, questions: qs, gates: st.gates + 1, stopped: { stop: 'needs_input', reasons: [`検証を通った問いが回答を待っている: ${qs.map((q) => q.id).join(', ')}`], cause: 'question' }, phase: 'done' }
  }
  return { items, stopped: { stop: 'complete', reasons: ['全ての項目が検証を通った'] }, phase: 'done' }
}

// ---------------- 問いの束（probe にかける） ----------------

const RELATED_CANDIDATE = 'related の決定と同じ条件で両立しない候補があり、supersedes にも decision_text の条件にも書かれていなければ conflict。'
const REPLY_FIT = 'reply（回答の文と、元の問い・候補）が載っていれば、値か保持規則がその文のとおりか確かめる。文に無い条件を足す・条件を落とす・決めていない文を値にするのは mapping。related の決定と両立せず、supersedes も無ければ conflict。'
const GUIDES = {
  question: '問いが質問条件を満たすか確かめる: 入力・回答・合格済みの裁定で値が決まる論点を問いにしていないか（decidable。決める出典を 1 つ示す）、方法論の論点を問いにしていないか、候補が根拠にある内容だけか、値を決めない候補（「保留」「未定」など）が無いか（insufficient_grounds）。' + RELATED_CANDIDATE,
  hold: '保持規則が、決まっていない事実を隠さず次に何をしてよいかだけを確定しているか。入力・回答・合格済みの裁定で決まる論点を保持規則にしていないか（decidable）。値を決めていたら value_as_method。' + REPLY_FIT,
  value: '裁定の分類を確かめる: プロダクトの価値の判断を method・precedent・internal・measured として決めていないか（value_as_method）。先例・内部整合の両側・回答の行の出典が実在し、値を支えるか（insufficient_grounds）。answered_by は回答の文面から値が言えるか（mapping）。value と options の decision_text が根拠に無い値を含まないか。' + REPLY_FIT,
  conv: '変換した裁定（問いを保持規則か別の問いにしたもの）が、質問条件・保持規則の条件を満たすか確かめる。' + RELATED_CANDIDATE,
  decision: 'intake の既定・先例・不変条件の決定が、方法論の範囲に収まるか（案件の要求そのもの・外部に波及する値・依頼者が保留した事項を既定にしていないか）。先例は実在し合格済みか。invariant は規範の文が振る舞いを縛るか。',
  element: '流れの要素の出典を確かめる: {input} の引用が要素を支えるか（逐語の実在は検査済み）、{decision} が指す決定がその要素を支えるか、related の決定・裁定と同じ条件で両立するか（しなければ conflict）、{open} の内容が要素と関係するか、constraints の決定が実際に縛るか、obtain と effect が定義に合うか。',
  pair: '決定の組に、同じ条件で同時に満たせないメンバがあるか確かめる（あれば conflict）。片方が他方の例外・条件の限定・詳細化なら矛盾ではない。満たせない 2 件の ID と、両方が当てはまる条件を理由に書く。',
}
export const guideOf = (it) => (it.kind === 'resolution' ? GUIDES[it.form] || GUIDES.value : GUIDES[it.kind])

// 項目の本文（probe が読む写しと、事実の claim の元）。
export function itemBody(it, { resolutions, decisions, flow }) {
  if (it.kind === 'resolution') return arr(resolutions).find((r) => r.id === it.id) || null
  if (it.kind === 'decision') return arr(decisions).find((d) => d.id === it.id) || null
  if (it.kind === 'pair') {
    const g = conflictGroups(decisions).find((x) => x.id === it.id)
    return g ? { targets: g.targets, members: g.members.map((id) => arr(decisions).find((d) => d.id === id)) } : null
  }
  return arr(flow && flow.elements).find((e) => e.id === it.id) || null
}
export const digestOf = (body) => sha256(canonicalJson(body))

// 項目と並べて見る決定（と、要素の出典が指す裁定）の本文。覆す裁定がある決定には、その裁定の ID を添える。見ない種類の項目は null。
// 写しだけに載せ、項目の digest に混ぜない: flow が要素そのものの digest と比べていて、混ぜると裁定の反映が黙って止まる。
export function relatedOf(it, body, { decisions, resolutions, flow, open, reply = null }) {
  const elements = arr(flow && flow.elements)
  const ids = new Set()
  const touched = new Set()
  if (it.kind === 'element') {
    const sources = [body.source, body.obtain_source, body.on_fail && body.on_fail.source, ...arr(body.cases).map((c) => c && c.source)].flat()
    for (const id of [...arr(body.constraints), ...sources.map((s) => s && s.decision)]) if (id) ids.add(id)
    for (const t of [body.id, body.label]) touched.add(t)
  } else if (it.kind === 'resolution') {
    const pair = body.about.pair
    if (!pair && !reply && it.form !== 'question' && it.form !== 'conv') return null
    for (const id of arr(pair)) ids.add(id)
    if (reply || it.form === 'question' || it.form === 'conv') {
      const about = arr(open).find((o) => o.id === body.about.open)
      const options = [...arr(body.options), ...arr(reply && reply.options)]
      for (const t of [...targetsOf(body), ...targetsOf(about), ...options.flatMap((o) => arr(o.flow_refs))]) touched.add(t)
      // flow の要素は、決定の targets が ID でも label でも指せる。
      for (const e of elements) if (touched.has(e.id) || touched.has(e.label)) { touched.add(e.id); touched.add(e.label) }
    }
  } else return null
  const over = (id) => arr(resolutions).filter((r) => arr(r.supersedes).includes(id)).map((r) => r.id)
  return [
    ...arr(decisions).filter((d) => ids.has(d.id) || targetsOf(d).some((t) => touched.has(t)))
      .map((d) => ({ ...d, ...(over(d.id).length ? { superseded_by: over(d.id) } : {}) })),
    ...arr(resolutions).filter((r) => ids.has(r.id)),
  ]
}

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

// 矛盾しうる決定の組: target を共有する決定を 1 組にする（2 件ずつに分けると、組が件数の 2 乗で増える）。メンバの同じ組は 1 つにまとめる。
// 1 件ずつ見ると正しい決定どうしの矛盾は、並べないと見つからない。決定の並びに依らないよう、メンバも targets も並べ替える。
export const targetsOf = (x) => [...new Set(arr(x && x.targets).map((t) => String(t).trim()).filter(Boolean))]
const pairId = (ids) => [...new Set(ids)].sort().join('+')
export function conflictGroups(decisions) {
  const byTarget = new Map()
  for (const d of arr(decisions)) for (const t of targetsOf(d)) byTarget.set(t, [...(byTarget.get(t) || []), d.id])
  const groups = new Map()
  for (const [t, ids] of [...byTarget].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (ids.length < 2) continue
    const id = pairId(ids)
    if (groups.has(id)) groups.get(id).targets.push(t)
    else groups.set(id, { id, members: [...ids].sort(), targets: [t] })
  }
  return [...groups.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
}

// 決定・flow の要素・決定の組の項目を、今の内容に合わせる。内容（digest）が変わった項目は検証前に戻す（旧は flow が書き換えた要素の verdict を戻した。
// 書く前後の digest の比較は flow の rewritten と同じ事実で、settle の側でも digest から導ける）。消えた項目は落とす。裁定の項目はそのまま。
export function syncItems(items, { decisions, flow }) {
  const want = new Map()
  for (const d of verifiedDecisions(decisions)) want.set(`decision:${d.id}`, { kind: 'decision', id: d.id, digest: digestOf(d) })
  for (const e of arr(flow && flow.elements)) want.set(`element:${e.id}`, { kind: 'element', id: e.id, digest: digestOf(e) })
  for (const g of conflictGroups(decisions)) want.set(`pair:${g.id}`, { kind: 'pair', id: g.id, members: g.members, digest: digestOf(itemBody({ kind: 'pair', id: g.id }, { decisions })) })
  const have = new Map(items.filter((it) => it.kind !== 'resolution').map((it) => [itemKey(it), it]))
  const kept = items.filter((it) => it.kind === 'resolution')
  const next = []
  for (const [k, w] of want) {
    const cur = have.get(k)
    next.push(cur && cur.digest === w.digest ? cur : newItem(w.kind, w.id, { digest: w.digest, ...(w.members ? { members: w.members } : {}) }))
  }
  return [...kept, ...next]
}

// 論点: 裁定の無い open（TRIAGE の O-T と FLOW の O-F）。裁定の項目が落ちていても論点は埋まっている（直しは orders が持つ）。
export function openTopics({ triageOpen, flowOpen, resolutions }) {
  const ruled = new Set(arr(resolutions).map((r) => r && r.about && r.about.open).filter(Boolean))
  return [...arr(triageOpen), ...arr(flowOpen)].map((o) => ({ id: o.id, text: o.text, searched: o.searched ?? '', kind: o.kind ?? null })).filter((o) => !ruled.has(o.id))
}
