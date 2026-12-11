// issue の台帳と GitHub に触れない処理（references/design.md）。前提の照合、本文の描画、絶対 path の置き換え、下書きの指紋、
// 記録と今の描画・GitHub の今の状態からの次の操作の決定、台帳と契約の形。
import { GH_REPO_RE, adviceProblems, contentHash, goalVerified, noAdvice } from '../../ledger/scripts/api.mjs'

export const BODY_MAX = 65536
export const TITLE_MAX = 120
export const REPO_RE = GH_REPO_RE
export const PARENT = 'parent'
export const phaseKey = (id) => `phase:${id}`
export const isPhaseKey = (k) => k.startsWith('phase:')
export const markerLine = (marker, key) => `<!-- loom-issue ${marker} ${key} -->`
export const hashText = (s) => contentHash(Buffer.from(s, 'utf8'))

const KIND_LABEL = { repro: '再現', invariant: '振る舞い不変', numeric: '数値', none: '種類なし' }

// ---- 前提の照合（「前提の照合」） ----

// goal・design の契約と status、添付の読み出しの失敗（attachErrors: [文]）から、問題の文の配列を返す。
export function preconditionProblems({ goal, goalStatus, design, designStatus, attachErrors = [] }) {
  const p = []
  if (!goal) p.push('goal の契約が無い')
  else {
    if (!goalVerified(goal, goalStatus)) p.push('goal が照合済みでない（goalVerified が偽）')
    if ((goal.unmet || []).length) p.push(`goal の unmet が空でない: ${goal.unmet.length} 件`)
  }
  if (!design) p.push('design の契約が無い')
  if (!designStatus || !designStatus.stopped || designStatus.stopped.stop !== 'complete') p.push('design の status が complete でない')
  if (goal && design && design.goal_version !== goal.version) p.push(`design の goal_version（${design.goal_version}）が goal の version（${goal.version}）と違う`)
  for (const e of attachErrors) p.push(`設計の写しを読めない: ${e}`)
  if (design) p.push(...landingProblems(design))
  return p
}

function landingProblems(design) {
  const p = []
  const ls = design.landings || []
  if (!ls.length) p.push('design の landings が空')
  const ids = new Set(ls.map((l) => l.id))
  const units = new Set((design.units || []).map((u) => u.id))
  for (const l of ls) {
    for (const d of l.depends_on) if (!ids.has(d)) p.push(`phase ${l.id} の依存 ${d} が landings に無い`)
    for (const u of l.units) if (!units.has(u)) p.push(`phase ${l.id} の単位 ${u} が units に無い`)
  }
  if (!p.length && phaseOrder(ls) === null) p.push('landings の依存が輪になっている')
  return p
}

// landings を依存の位相順に並べる。同じ位置では landings に書かれた順。輪があれば null。
export function phaseOrder(landings) {
  const done = new Set()
  const out = []
  while (out.length < landings.length) {
    const next = landings.find((l) => !done.has(l.id) && l.depends_on.every((d) => done.has(d)))
    if (!next) return null
    done.add(next.id)
    out.push(next)
  }
  return out
}

// ---- 本文の描き方（「本文の描き方」） ----

// 作業ツリーの外の絶対 path とみなす root。root の後に 1 段以上続く語だけを拾い、root で始まらない / の語（API の経路 /api/v1/…、/healthz）と
// root だけの語（/run のようなコマンド名）は変えない。
const ROOTS = 'Users|home|private|tmp|var|root|Volumes|opt|mnt|etc|srv|workspaces|Library|media|run|nix'
// path の語の終わり。空白・引用符・括弧（全角を含む）・読点・句点で切る。
const STOP = '\\s`\'"()\\[\\]{}<>（）「」『』【】、。，：；！？'
const ABS_RE = new RegExp(`(?<![\\w.~-])(?:file://(?:localhost)?)?/(?:${ROOTS})/[^${STOP}]+`, 'g')
export const ABS_PLACEHOLDER = '（絶対 path）'
const HOME_ROOTS = new Set(['Users', 'home'])
// 本文の中の絶対 path の語を、最後の要素に置き換える。最後の要素が home の直下（/Users/alice、/mnt/c/Users/alice）なら利用者名なので決まった置き字にする。
export function scrubAbsolute(text) {
  return text.replace(ABS_RE, (m) => {
    const parts = m.replace(/^file:\/\/(?:localhost)?/, '').split('/').filter(Boolean)
    return parts.length >= 2 && HOME_ROOTS.has(parts[parts.length - 2]) ? ABS_PLACEHOLDER : parts[parts.length - 1]
  })
}
const ROOT_START_RE = new RegExp(`(?<![\\w.~-])/(?:${ROOTS})/[^${STOP}]`)
const RESIDUE_RE = new RegExp(`/(?:${ROOTS})/`)
// 置き換えの後に残った絶対 path の形。語の始まりの root と、http(s) 以外の scheme（file:・vscode: など）の中の root を拾う。
// 語の途中の root（API の経路 /api/home/feed）は拾わない。
export function absoluteResidue(text) {
  return text.replace(/https?:\/\/[^\s]+/g, ' ').split(new RegExp(`[${STOP}]+`))
    .filter((tok) => ROOT_START_RE.test(tok) || (tok.includes(':/') && RESIDUE_RE.test(tok)))
}
// 置き換えの前の本文で、home の直下の名前に空白が続く path（/Users/John Smith/…、/mnt/c/Users/John Smith）。置き換えると名前の後半が残るので止める。
const SPACED_RE = new RegExp(`(?<![\\w.~-])(?:file://(?:localhost)?)?/(?:(?:${ROOTS})(?:/[^${STOP}/]+)*?/)?(?:Users|home)/[^${STOP}/]+(?: [^${STOP}/]+)+`, 'g')
export const spacedAbsolute = (text) => text.match(SPACED_RE) || []

const firstLine = (s) => Array.from(String(s).split('\n')[0].trim()).slice(0, TITLE_MAX).join('')
const bullets = (xs, f) => (xs.length ? xs.map((x) => `- ${f(x)}`).join('\n') : 'なし')
const code = (xs) => (xs.length ? xs.map((x) => `\`${x}\``).join('、') : 'なし')
const placeholder = (id) => `{{phase:${id}}}`

function criterionLine(c) {
  let extra = ''
  if (c.kind === 'repro') extra = ` — 症状: ${c.symptom.text}`
  if (c.kind === 'numeric') extra = ` — 落ちる条件: ${c.fail.op} ${c.fail.value} ${c.fail.unit}`
  return `${c.id}（${KIND_LABEL[c.kind] || c.kind}）: ${c.text}${extra}`
}

function phaseSections(goal, design, docs, landing, { withPurpose }) {
  const byId = new Map(design.units.map((u) => [u.id, u]))
  const units = landing.units.map((id) => byId.get(id))
  const crit = new Map(goal.criteria.map((c) => [c.id, c]))
  const covered = new Set(units.flatMap((u) => u.covers || []))
  const checks = goal.criteria.filter((c) => covered.has(c.id))
  const tests = [...new Set(units.flatMap((u) => u.tests || []))]
  const out = []
  if (withPurpose) out.push('## 目的', '', landing.purpose, '')
  out.push('## 依存する phase', '', bullets(landing.depends_on, (d) => placeholder(d)), '')
  out.push('## 単位', '')
  for (const u of units) {
    out.push(`### ${u.id}: ${u.title}`, '',
      `- 責務: ${u.responsibility}`,
      `- paths: ${code(u.paths || [])}`,
      `- tests: ${code(u.tests || [])}`,
      `- 受け入れ基準: ${(u.covers || []).map((id) => (crit.has(id) ? `${id}（${crit.get(id).text}）` : id)).join('、') || 'なし'}`, '')
  }
  out.push('## 詳細設計', '')
  for (const u of units) {
    const text = u.file ? docs[u.file] : null
    out.push(`### ${u.id}`, '', text ? text.trimEnd() : '（写しなし）', '')
  }
  out.push('## 確かめ方', '')
  out.push(checks.length ? checks.map((c) => `- [ ] ${criterionLine(c)}`).join('\n') : 'なし', '')
  out.push('テスト:', '', bullets(tests, (t) => `\`${t}\``), '')
  if (checks.some((c) => c.kind === 'numeric')) out.push('数値の基準の測り方と基準値は、この phase の run で固定し、verify が測る。', '')
  return out
}

// goal・design・写し（files の名前 → 中身）から、鍵ごとの題と置き場のままの本文を描く。
// 返す: { items: [{ key, title, body, depends: [phase id] }], problems: [{ cause, detail }] }
export function render(goal, design, docs, marker) {
  const order = phaseOrder(design.landings)
  const single = order.length === 1
  const parent = []
  parent.push('## 目標', '', bullets(goal.goal, (g) => `${g.id}: ${g.text}`), '')
  parent.push('## 受け入れ基準', '', bullets(goal.criteria, criterionLine), '')
  parent.push('## 制約', '', bullets(goal.constraints || [], (c) => `${c.id}: ${c.text}`), '')
  parent.push('## phase', '', order.map((l, i) => `${i + 1}. ${l.id}: ${l.purpose}（依存する phase: ${l.depends_on.join('、') || 'なし'}）`).join('\n'), '')
  parent.push('## 境界の約束', '', bullets(design.contracts || [], (k) => `${k.id} ${k.subject}（作り手: ${k.producer}、使い手: ${(k.consumers || []).join('、') || 'なし'}）`), '')
  if (single) parent.push(...phaseSections(goal, design, docs, order[0], { withPurpose: false }))
  const items = [{ key: PARENT, title: firstLine(goal.text), lines: parent, depends: [] }]
  if (!single) {
    for (const l of order) {
      items.push({ key: phaseKey(l.id), title: Array.from(`${l.id}: ${l.purpose}`).slice(0, TITLE_MAX).join(''), lines: phaseSections(goal, design, docs, l, { withPurpose: true }), depends: [...l.depends_on] })
    }
  }
  const problems = []
  const out = items.map(({ key, title, lines, depends }) => {
    const raw = lines.join('\n').trimEnd()
    for (const r of spacedAbsolute(`${title}\n${raw}`)) problems.push({ cause: 'absolute_path', detail: `${key}: 空白を含む絶対 path ${r}` })
    const body = `${scrubAbsolute(raw)}\n\n${markerLine(marker, key)}\n`
    const t = scrubAbsolute(title)
    for (const r of absoluteResidue(`${t}\n${body}`)) problems.push({ cause: 'absolute_path', detail: `${key}: ${r}` })
    if (body.length > BODY_MAX) problems.push({ cause: 'too_long', detail: `${key}: ${body.length} 字` })
    return { key, title: t, body, depends }
  })
  return { items: out, problems }
}

// 置き場 {{phase:<id>}} を #<番号> に置き換える。番号の無い置き場があれば null。
export function fillBody(body, numberOf) {
  let missing = false
  const out = body.replace(/\{\{phase:([^}]+)\}\}/g, (_, id) => {
    const n = numberOf(phaseKey(id))
    if (!n) { missing = true; return '' }
    return `#${n}`
  })
  return missing ? null : out
}

// 下書きの指紋。鍵・題・本文と、拠った goal・design・landings の版から作る（版が変われば中身が同じでも承認を取り直す）。
export const draftHash = (items, versions) => hashText(JSON.stringify({
  versions: [versions.goal_version, versions.design_version, versions.landings_version],
  items: items.map(({ key, title, body }) => ({ key, title, body })),
}))

// sub-issue の今の並び（id の列）を、desired（phase の id の位相順）の相対順に直す動きの列。1 つ目は先頭へ、2 つ目からは 1 つ前の後ろへ。
// 動かすたびに手元の並びも同じに動かし、既にそうなっている phase は動かさない。desired の id は全て ids にあること。
// 返す: [{ id, before_id } | { id, after_id }]
export function orderMoves(ids, desired) {
  const cur = [...ids]
  const moves = []
  const move = (id, at) => { cur.splice(cur.indexOf(id), 1); cur.splice(at, 0, id) }
  desired.forEach((id, i) => {
    if (i === 0) {
      if (cur.indexOf(id) !== 0) { moves.push({ id, before_id: cur[0] }); move(id, 0) }
      return
    }
    const prev = desired[i - 1]
    if (cur.indexOf(id) !== cur.indexOf(prev) + 1) { moves.push({ id, after_id: prev }); move(id, cur.indexOf(prev) + 1) }
  })
  return moves
}

// ---- 台帳と契約の形 ----

export function newLedger({ repo, marker, since }) {
  return {
    version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null,
    repo, marker, since,
    approved: null, // 承認した下書きの指紋
    draft: null, // 最後に描いて draft.json に書いた下書き { hash, goal_version, design_version, landings_version }
    synced: null, // 最後に complete まで同期した版 { goal_version, design_version, landings_version }
    issues: {}, // 鍵 → { number, id, body_hash, linked, ordered, state }
    questions: [], // { id, text, hash, 推奨の 4 欄 }
    dismissed: {}, // 問いの id → { hash, reason }
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  // repo・marker の形は契約のスキーマ（ISSUE_SCHEMA）が持ち、persist のたびに writeContract が照らす。ここは型だけを見る。
  if (typeof L.repo !== 'string') p.push('repo が文字列でない')
  if (typeof L.marker !== 'string') p.push('marker が文字列でない')
  if (typeof L.since !== 'string') p.push('since が文字列でない')
  if (!isObj(L.issues)) p.push('issues が object でない')
  if (!isObj(L.dismissed)) p.push('dismissed が object でない')
  if (!Array.isArray(L.questions)) p.push('questions が配列でない')
  else p.push(...issueQuestionProblems(L)) // 旧い台帳（推奨の欄が無い問い）は拒む（#379）
  return p
}

export function issueContract(L) {
  const d = L.synced || {}
  return {
    schema: 1, repo: L.repo, marker: L.marker,
    goal_version: d.goal_version || '-', design_version: d.design_version || '-', landings_version: d.landings_version || '-',
    approved: L.approved,
    issues: Object.entries(L.issues).map(([key, r]) => ({ key, ...r })),
  }
}

// 問いの推奨（#379）。Issue の操作の承認・人の手の変更・使わなくなった Issue は利用者の判断で、推奨を作らない。
const NO = {
  approve: noAdvice('作る・直す・結ぶ操作の承認は、下書きを利用者が確かめて決める', 'out/issue/draft.json'),
  closed: noAdvice('閉じた Issue を描画に合わせ直すかは、閉じた意図を知る利用者の判断', 'GitHub 上の Issue の状態と out/issue/draft.json'),
  edited: noAdvice('人の手の本文を描画で上書きするかは、手で直した意図を知る利用者の判断', 'GitHub 上の Issue 本文と out/issue/draft.json'),
  removed: noAdvice('今の landings に無い Issue を触らないか閉じるかは利用者の判断', '台帳の issues と out/issue/draft.json'),
}
export const questionOut = ({ id, text, recommendation, has_recommendation, evidence, risk }) => ({ id, text, recommendation, has_recommendation, evidence, risk })
export const issueQuestionProblems = (L) => L.questions.flatMap((q) => adviceProblems(q).map((x) => `問い ${q.id}: ${x}`))
export { NO as ISSUE_NO }
export function statusOf(L) {
  return {
    schema: 1, cycle: L.cycle, stopped: L.stopped, questions: L.questions.map(questionOut),
    pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  }
}

// ---- 同期の判定（「同期」） ----

// 記録のある 1 つの Issue と、GitHub の今の本文・状態、今の描画（番号を埋めた本文の指紋）から、操作か問いを決める。
// 返す: { op: 'keep'|'update'|'record', question?: { id, text, hash } }。record は「直さずに記録だけ合わせる」。
export function judgeRecorded(key, rec, remote, renderHash, dismissed) {
  const dismissedFor = (qid) => dismissed[qid] && dismissed[qid].hash === renderHash
  if (renderHash === rec.body_hash) return { op: 'keep' }
  if (remote.state === 'closed') {
    const id = `closed:${key}`
    return dismissedFor(id) ? { op: 'keep' } : { op: 'keep', question: { id, text: `閉じた Issue #${rec.number} の描画が変わった。直さない`, ...NO.closed, hash: renderHash } }
  }
  const remoteHash = hashText(remote.body || '')
  if (remoteHash === renderHash) return { op: 'record' }
  if (remoteHash === rec.body_hash) return { op: 'update' }
  const id = `edited:${key}`
  return dismissedFor(id) ? { op: 'keep' } : { op: 'keep', question: { id, text: `Issue #${rec.number} の本文が人の手で直されている。直さない`, ...NO.edited, hash: renderHash } }
}

// 受け流した removed の問いは、その phase が描画に戻っても問い直さない（指紋は描画でなくこの定数に結ぶ）。
export const REMOVED_HASH = 'removed'
// 記録にあり今の描画の鍵に無い Issue の問い。landingIds は今の landings の phase の id（phase が 1 つになって親へ入った場合の文を分ける）。
export function removedQuestions(L, keys, landingIds = []) {
  const now = new Set(keys)
  const inLandings = new Set(landingIds.map(phaseKey))
  return Object.keys(L.issues).filter((k) => !now.has(k)).map((k) => ({
    id: `removed:${k}`, ...NO.removed, hash: REMOVED_HASH,
    text: inLandings.has(k)
      ? `Issue #${L.issues[k].number}（${k}）は、phase が 1 つになり親の本文へ入ったので使わない。触らない`
      : `Issue #${L.issues[k].number}（${k}）は今の landings に無い。触らない`,
  })).filter((q) => !(L.dismissed[q.id] && L.dismissed[q.id].hash === REMOVED_HASH))
}
