// 直近の複数の run の振り返りの、ファイルを読まない処理（references/design.md）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import path from 'node:path'
import { PREVENT_LEVELS, findingKey, openHandsOf, preventionProblems } from '../../ledger/scripts/api.mjs'

export const PROCESS_KINDS = [
  'agent_missing', 'rejected_output', 'not_seen', 'write_outside', 'test_modified', 'import_mismatch',
  'input_not_read', 'unit_removed', 'audit_internal', 'launch_mismatch',
]
export const FAILURE_EVENT_KINDS = [
  ...PROCESS_KINDS,
  'check_failed', 'test_failed', 'verify_failed', 'build_failed', 'full_review_failed',
  'missing_test', 'missing_impl',
  'missing_exam', 'missing_plan', // probe の探索の失敗
]
export const DECISION_PREFIX = 'decision_' // 司令塔の判断の出来事の種類の前置き（ledger の decide が付ける）
export const PREVENTION_GUIDE = `支持した原因ごとに、同じ誤りを構造で止める提案 prevention を 1 つ添える。層は ${PREVENT_LEVELS.join(' > ')} の順で、上で止められるなら上を選び、下を選ぶときは why_not_higher に上で止められない理由を書く。level が lint のときは、書けなければ直し方を名指すエラーにする。evidence_event は、その検査が落ちたはずの過去の出来事（facts の id）。決め手の事実を見つけるのに深掘りが要ったなら deep_dig を真にし、最初の一目で分かったはずの安くて常に出ている信号を cheap_signal に書く。形は { level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }。`

const DEFAULT_COUNT = 2
const MIN_RUNS = 2 // 比べるのに要る、読めた run の数
const TEXT_MAX = 2000
const REJECTED = 'rejected_output' // reject の行と同じ出来事なので、件数でなく証拠にする
const BAD_ROWS = ['reject', 'block', 'limit', 'rework', 'redo']
const BAD_CHILD = ['failed', 'blocked', 'limit']

const arr = (a) => (Array.isArray(a) ? a : [])
const uniq = (xs) => [...new Set(xs)]
const lastSeq = (rows) => rows.reduce((m, r) => Math.max(m, r.seq), 0)

// 件数の指定。受けない値は null。
export function countOf(raw) {
  if (raw === undefined) return DEFAULT_COUNT
  const n = /^[1-9]\d*$/.test(raw) ? Number(raw) : 0
  return Number.isSafeInteger(n) && n >= MIN_RUNS ? n : null
}

// ---------------- 対象 ----------------

// scanRuns の結果から、retro を除いた新しい順の先頭 count 件。読めない記録も枠を使う（除くと、対象と読めた件数の差が開示できない）。
export function selectTargets({ runs, unreadable }, count) {
  const order = (a, b) => (a.started_at !== b.started_at ? (a.started_at < b.started_at ? 1 : -1) : a.run_id < b.run_id ? -1 : 1)
  return [...runs, ...unreadable].filter((r) => r.run_kind !== 'retro').sort(order).slice(0, count)
}
export const unreadableOf = (t, { cause, reason }) => ({ run_id: t.run_id, run_kind: t.run_kind, started_at: t.started_at, cause, reason })

const absoluteRefs = (rows) => uniq(rows.flatMap((r) => arr(r.refs)).filter((x) => path.isAbsolute(x)))
// 黒板の候補: 行の refs の絶対 path の祖先。
export function boardCandidates(rows) {
  const out = new Set()
  for (const ref of absoluteRefs(rows)) {
    for (let d = path.dirname(ref); !out.has(d); d = path.dirname(d)) out.add(d)
  }
  return [...out]
}
// この run が書いた持ち主: run の種類と、子の行の subject の先頭。
export const ownersOf = (run) => uniq([run.run_kind, ...run.rows.filter((r) => r.kind === 'child').map((r) => r.subject.split(':')[0])])

const isBadRow = (r) => BAD_ROWS.includes(r.kind) || (r.kind === 'child' && BAD_CHILD.includes(r.state)) || (r.kind === 'end' && r.state === 'failed')
// 悪かった出来事の行が指すファイル（在るかは呼び手が見る）。
export const evidenceFiles = (rows) => absoluteRefs(rows.filter(isBadRow))

// ---------------- 出来事と証拠 ----------------

function rowText(run, r, seqs) {
  const at = [r.stage && `段 ${r.stage}`, r.round !== null && `周 ${r.round}`, r.subject && `対象 ${r.subject}`, r.refs.length && `参照 ${r.refs.join('、')}`].filter(Boolean)
  return `${run.run_kind} の run の連番 ${seqs.join('・')} に ${r.kind} の行（状態 ${r.state}）${at.length ? `: ${at.join('、')}` : ''}`
}
// 再開の後の同じ停止を二重に数えないよう、同じ手の行は 1 件に畳んで連番を並べる。
function rowEvents(run) {
  const groups = new Map()
  for (const r of run.rows.filter(isBadRow)) {
    const key = JSON.stringify([r.kind, r.attempt, r.stage, r.round, r.subject, r.state])
    groups.set(key, [...(groups.get(key) || []), r])
  }
  return [...groups.values()].map((rs) => {
    const [r] = rs
    const seqs = rs.map((x) => x.seq)
    return { id: `${run.run_id}#${r.seq}`, source: 'row', run_id: run.run_id, seqs, kind: r.kind, stage: r.stage, round: r.round, subject: r.subject, state: r.state, text: rowText(run, r, seqs) }
  })
}
// 1 つの status が持つ、失敗・判断の出来事と確定した指摘と止まった理由。確定した指摘を持たない契約もある。
function statusItems({ owner, name, data }) {
  const stopped = data.stopped && data.stopped.stop !== 'complete' ? data.stopped : null
  return [
    ...data.events.filter((e) => FAILURE_EVENT_KINDS.includes(e.kind) || e.kind.startsWith(DECISION_PREFIX))
      .map((e) => ({ counted: e.kind !== REJECTED && !e.kind.startsWith(DECISION_PREFIX), id: e.id, kind: e.kind, stage: e.stage, round: e.cycle, subject: e.unit, text: e.text })),
    ...arr(data.findings?.confirmed).map((f) => ({ counted: true, id: f.id, kind: 'finding', stage: data.phase, round: data.cycle, subject: f.paths[0] ?? null, text: f.claim })),
    ...(stopped ? stopped.reasons.map((text) => ({ counted: false, id: null, kind: `stopped_${stopped.stop}`, text })) : []),
  ].map((x) => ({ ...x, owner, name }))
}
const cut = (text) => { const cs = [...text]; return cs.length > TEXT_MAX ? `${cs.slice(0, TEXT_MAX).join('')}（${TEXT_MAX} 字で切った。全 ${cs.length} 字）` : text }
function evidenceOf(run, items) {
  const seen = new Map()
  for (const x of items) {
    const key = JSON.stringify([x.owner, x.kind, x.text])
    if (seen.has(key)) seen.get(key).count += 1
    else seen.set(key, { run_id: run.run_id, seq: x.seq, owner: x.owner, kind: x.kind, text: x.text, count: 1 })
  }
  return [...seen.values()].map((e, i) => ({ id: `${run.run_id}!${i + 1}`, ...e, text: cut(e.text) }))
}
function reworkFindings(run, findings) {
  const byKey = new Map(findings.flatMap((r) => r.data.findings.map((f) => [findingKey(r.stage, r.file, f.id), f])))
  return run.rows.filter((r) => r.kind === 'rework').flatMap((r) => r.refs.filter((x) => byKey.has(x)).map((x) => {
    const f = byKey.get(x)
    return { owner: run.run_kind, kind: 'finding', seq: r.seq, text: `${f.claim}（${f.path}「${f.quote}」）` }
  }))
}

// 固定した対象（新しい順）から、run ごとの開示・出来事・証拠を作る。
// targets の項は { run（readRun の返り値）, board: { path, reasons, statuses, unread, findings }, lost（無くなったファイル） }。
export function collect(targets) {
  const seen = new Set()
  const out = { runs: [], events: [], evidence: [] }
  for (const { run, board, lost } of targets) {
    const last_seq = lastSeq(run.rows)
    // audit の段ごとの status と、同じ黒板を指す 2 つの対象は、同じ出来事を持つ。先に来たもの（開始の新しい run）にだけ数える。
    const items = board.statuses.flatMap(statusItems).filter((x) => {
      const key = JSON.stringify([board.path, x.owner, x.kind, x.id, x.text])
      return !seen.has(key) && seen.add(key)
    })
    const events = [
      ...rowEvents(run),
      ...items.filter((x) => x.counted).map((x) => ({ id: `${run.run_id}@${x.owner}/${x.name}:${x.id}`, source: 'board', run_id: run.run_id, seqs: [last_seq], kind: x.kind, stage: x.stage, round: x.round, subject: x.subject, state: null, text: x.text })),
    ]
    const have = new Set([...board.statuses.map((s) => s.owner), ...board.unread])
    const seqs = new Set(run.rows.map((r) => r.seq))
    out.events.push(...events)
    out.evidence.push(...evidenceOf(run, [...items.filter((x) => !x.counted).map((x) => ({ ...x, seq: last_seq })), ...reworkFindings(run, board.findings)]))
    out.runs.push({
      run_id: run.run_id, run_kind: run.run_kind, playbook: run.rows[0].playbook, started_at: run.started_at,
      state: run.ended ? run.end.state : run.stopped ? 'stopped' : 'open', last_seq, events: events.length,
      missing_seqs: Array.from({ length: last_seq }, (_, i) => i + 1).filter((n) => !seqs.has(n)),
      unsettled: openHandsOf(run.rows).map(({ seq, attempt, stage, round, subject }) => ({ seq, attempt, stage, round, subject })),
      board: board.reasons.length ? { state: 'missing', reason: board.reasons.join(' / ') } : { state: 'read', reason: null },
      missing_evidence: [
        ...(board.path ? ownersOf(run).filter((o) => !have.has(o)).map((o) => `${o} の status が無い`) : []),
        ...lost.map((f) => `悪かった出来事の行が指すファイルが無い: ${f}`),
      ],
    })
  }
  return out
}

// ---------------- 台帳 ----------------

export const newLedger = ({ requested, runs, unreadable, events, evidence }) => ({
  version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null,
  requested, targets: { runs, unreadable, events, evidence },
})
export const ledgerProblems = (L) => [
  ...(Number.isSafeInteger(L.requested) ? [] : ['requested が整数でない']),
  ...['runs', 'unreadable', 'events', 'evidence'].filter((k) => !Array.isArray(L.targets?.[k])).map((k) => `targets.${k} が配列でない`),
]
export const statusOf = (L) => ({ schema: 1, cycle: L.cycle, stopped: L.stopped, questions: [], pending: null, events: L.events, calls: [], agents_total: 0, unseen: [] })

// ---------------- 問い ----------------

export const isComparable = (T) => T.runs.length >= MIN_RUNS
export const needsProbe = (T) => isComparable(T) && T.events.length > 0

const BUNDLE = 'retro-runs-1' // 黒板は 1 回の振り返りの専用なので、問いは 1 つ
export const QUERY_REF = Object.freeze({ bundle_id: BUNDLE, query_file: `probe-query-${BUNDLE}.json`, answer_file: `answer-${BUNDLE}.json` })
export function buildQuery(T) {
  // 引用の照合に足りる長さにするため、短い本文にも種類と id を付ける。
  const fact = (type, x, claim) => ({
    id: x.id, type, origin: x.run_id, unit: null, claim, quote: claim, subject: null, obligation: null,
    layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
  })
  return {
    schema: 1,
    bundle_id: BUNDLE,
    stage_label: 'retro',
    plan_guide: '同じ repo の直近の複数の run で起きた悪かった出来事（facts の type が event）から、根本原因の仮説を立てる。run ごとに閉じず、複数の run に共通する原因を先に探す。type が evidence の事実（拒んだ提出・止まった理由・司令塔の判断・差し戻しの指摘）は、件数に数えない手がかりで、原因の根拠にしてよい。仮説の basis には、その原因が説明する出来事の id を全て入れる。結果の形が求める layer は埋めるだけでよい（この振り返りは戻す先を決めないので、layer を使わない）。',
    prevention_guide: PREVENTION_GUIDE,
    group: { enabled: false, guide: '', schema_hint: '{}' },
    units: [],
    facts: [
      ...T.events.map((e) => fact('event', e, `${e.kind}（${e.id}）: ${e.text}`)),
      ...T.evidence.map((e) => fact('evidence', e, `${e.owner} の ${e.kind}（${e.id}、${e.count} 回）: ${e.text}`)),
    ],
    intents: [],
  }
}
export const answerProblems = (answer) => (answer.bundle_id === BUNDLE ? [] : [`bundle_id が違う: 期待 ${BUNDLE}、実際 ${answer.bundle_id}`])

// 提案を採らない理由。形と、落ちるはずの過去の出来事が問いの事実（ids）の中にあることを照らす。
export function preventionRejections(prevention, ids) {
  const out = preventionProblems(prevention)
  if (typeof prevention.evidence_event === 'string' && !ids.has(prevention.evidence_event)) out.push(`prevention.evidence_event が問いの出来事・判断に無い: ${prevention.evidence_event}`)
  return out
}

// ---------------- 報告 ----------------

function judged(T, answer) {
  const ids = new Set([...T.events, ...T.evidence].map((x) => x.id))
  const out = { causes: [], improvements: [], rejected_improvements: [], undecided: [] }
  for (const j of answer.judgments) {
    if (j.verdict !== 'supported' || j.confirm?.verdict !== 'agree') {
      out.undecided.push({ intent_id: j.intent_id, reason: `判定 ${j.verdict}、確認 ${j.confirm ? `${j.confirm.verdict}（${j.confirm.reason}）` : '無し'}: ${j.summary}` })
      continue
    }
    const cause = `C${out.causes.length + 1}`
    out.causes.push({ id: cause, summary: j.summary, basis: arr(j.basis) })
    const p = j.prevention
    if (p == null) continue
    const reasons = preventionRejections(p, ids)
    if (reasons.length) out.rejected_improvements.push({ cause, reasons })
    else out.improvements.push({ level: p.level, proposal: p.proposal, evidence_event: p.evidence_event, why_not_higher: p.why_not_higher || null, cheap_signal: p.deep_dig === true ? p.cheap_signal : null, cause })
  }
  out.improvements.sort((a, b) => PREVENT_LEVELS.indexOf(a.level) - PREVENT_LEVELS.indexOf(b.level))
  out.undecided.push(...answer.undecided.map(({ intent_id, reason }) => ({ intent_id, reason })))
  return out
}
function conclusionOf(T, selected, result) {
  if (!isComparable(T)) return `比較不能: 対象 ${selected} 件のうち読めた run が ${T.runs.length} 件で、${MIN_RUNS} 件に満たない`
  if (T.events.length) return `悪かった出来事は ${T.events.length} 件。原因 ${result.causes.length} 件、改善案 ${result.improvements.length} 件、決まらなかった問い ${result.undecided.length} 件`
  const gaps = T.unreadable.length + T.runs.filter((r) => r.missing_seqs.length || r.board.state === 'missing' || r.missing_evidence.length).length
  return gaps ? `悪かった出来事の有無は確かめられない: 対象 ${selected} 件のうち ${gaps} 件の記録か証拠が欠けている` : `悪かった出来事は、読めた記録の範囲では無い（run ${T.runs.length} 件）`
}
// answer は probe を呼ばなかったとき null。時刻を入れない（流し直しで同じ中身を書くため）。
export function buildReport(run_id, L, answer) {
  const T = L.targets
  const selected = T.runs.length + T.unreadable.length
  const result = judged(T, answer || { judgments: [], undecided: [] })
  const explained = new Set(result.causes.flatMap((c) => c.basis))
  return {
    schema: 1, run_id, conclusion: conclusionOf(T, selected, result),
    requested: L.requested, selected, readable: T.runs.length, shortfall: L.requested - selected, comparable: isComparable(T),
    runs: T.runs, unreadable: T.unreadable, events: T.events.map((e) => ({ ...e, explained: explained.has(e.id) })), evidence: T.evidence, ...result,
  }
}
