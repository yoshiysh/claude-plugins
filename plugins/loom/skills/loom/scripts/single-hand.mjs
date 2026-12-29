// 外から 1 手ずつ流す single-hand（begin・record・resume・finalize）の判断。台帳への書き込みは loom-cli が持ち、ここは行と入力から決める。
// 記録の正本は runlog の行の refs（single:<id>・actor:<名>・payload:<指紋>）。再起動しても行から同じ判断に戻る。
import path from 'node:path'
import { STAGE_DOC_KIND, canon, isPrdPlan, repoDocOf } from '../../ledger/scripts/api.mjs'
import { sha16 } from './loom-core.mjs'
import { HEAVY_SEVERITIES } from './playbooks.mjs'
import { CHECK_VERSION_KEYS, MAKER_VERSION_KEYS, handPrefix, parseHandSubject, refVal } from './stage-driver.mjs'

export const REFUSALS = Object.freeze({
  conflict: 'conflict',
  stale: 'stale',
  selfAudit: 'self_audit',
  mismatch: 'mismatch',
  roundEnd: 'round_end_pending',
  probe: 'probe_unsupported',
  notReady: 'needs_next',
  notFound: 'not_found',
  superseded: 'superseded',
  recorded: 'already_recorded',
  finalize: 'needs_finalize',
})

const arr = (x) => (Array.isArray(x) ? x : [])

export const sessionId = ({ run_id, stage, entry, round, hand, subkind, subject }) => sha16(canon({ run_id, stage, entry, round, hand, subkind, subject }))
export const sessionRefs = ({ id, actor }) => [`single:${id}`, `actor:${actor}`]
export const sessionOf = (row) => refVal(row && row.refs, 'single:')
export const actorOf = (row) => refVal(row && row.refs, 'actor:')
export const payloadOf = (row) => refVal(row && row.refs, 'payload:')

// 呼び手の入力の指紋。ファイルは path でなく中身で数える（同じ中身の別ファイルは同じ記録）。
export function payloadDigest(fields, readText) {
  const files = {}
  for (const k of ['findings-file']) if (fields[k] !== undefined) files[k] = sha16(readText(fields[k]))
  const plain = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== undefined && !(k in files)))
  return sha16(canon({ ...plain, ...files }))
}

// その会話の開始の行と確定の行。
export function sessionRows(rows, id) {
  const mine = arr(rows).filter((r) => sessionOf(r) === id)
  return { start: mine.find((r) => r.kind === 'start') || null, settle: mine.find((r) => r.kind === 'settle') || null }
}

export function sessionView(start) {
  const at = parseHandSubject(start.subject)
  return {
    stage: start.stage,
    entry: at ? at.entry : null,
    round: start.round,
    hand: at ? at.hand : null,
    subkind: refVal(start.refs, 'subkind:'),
    subject: start.subject,
    attempt: start.attempt,
    actor: actorOf(start),
    versions: start.versions,
  }
}

export const versionKeysFor = (hand) => (hand === 2 || hand === 4 ? CHECK_VERSION_KEYS : MAKER_VERSION_KEYS)

// 開始の時の版と今の版で違う鍵（同じなら空）。
export function staleKeys(begun, current, hand) {
  return versionKeysFor(hand).filter((k) => (begun && begun[k]) !== (current && current[k]))
}

// 検査の手（2・4）を、同じ段・入り・周で作った手（1・3）と同じ担い手が記録しようとしたら、その理由。作り手の記録に担い手が無ければそれも拒む。
export function selfAuditProblem(rows, { stage, entry, round, hand, actor }) {
  if (hand !== 2 && hand !== 4) return null
  const maker = hand - 1
  const made = arr(rows).filter((r) => r.kind === 'settle' && r.stage === stage && r.round === round && typeof r.subject === 'string' && r.subject.startsWith(handPrefix({ entry, hand: maker })))
  if (!made.length) return null
  const actors = made.map(actorOf)
  if (actors.some((a) => a === null)) return `手 ${maker} の担い手が記録に無いので、手 ${hand} が自分の成果物を検査していないと確かめられない`
  if (actors.includes(actor)) return `手 ${hand} の担い手 ${actor} は同じ周の手 ${maker} を作った担い手と同じ（自分の成果物を検査しない）`
  return null
}

// 結果の分類。問い・反例・基盤の失敗・明示の停止を分ける。
export function classify(out, findings = []) {
  if (!out || typeof out !== 'object') return 'infra_error'
  if (Array.isArray(out.questions) && out.questions.length) return 'question'
  if (out.stop) {
    if (out.cause === 'board_inconsistent' || out.cause === 'insufficient_evidence' || out.cause === 'unknown_stage') return 'infra_error'
    return 'stop'
  }
  if (arr(findings).some((f) => HEAVY_SEVERITIES.includes(String(f && f.severity).toLowerCase()))) return 'counterexample'
  return 'ok'
}

// ---------------- 文書の段（prd・spec）の草稿を監査した版だけで確定する ----------------
// 封印（mark-audited）は段の合格の前に loom が流し、L.sealed に段ごとに残す。保存（put）と事後報告（report）は single-hand finalize が流し、L.finalized に残す。

const docsOf = (st, stage) => arr(st && st.docs).filter((d) => d && !d.fixed && typeof d.key === 'string' && d.key.startsWith(`${STAGE_DOC_KIND[stage]}/`))
  .map((d) => path.join(st.work, repoDocOf(d.key)))

// 手 3 を single-hand で記録し、封印して合格した段のうち、同じ封印の保存と報告がまだ無い段。手 3 を通常の口で記録した段は、保存も呼び手が通常の口で行う。次の手を begin すると、次の段の init が前の段の裁定と報告を消す。
export function pendingFinalize(sealed, finalized, todo) {
  return Object.entries(sealed || {}).filter(([stage, s]) => {
    const item = arr(todo && todo.items).find((i) => i.stage === stage)
    const f = finalized && finalized[stage]
    return s.single && item && item.state === 'passed' && !(f && f.entry === s.entry && f.round === s.round && f.digest === s.digest)
  }).map(([stage]) => stage)
}

// 手 3 の対象が、draft がこの段で書いた文書の全てを覆わない理由（覆えば null）。部分の修正でも手 4 は段の文書の全体を検査する。
export function wholeDocProblem(st, stage, targets) {
  if (!st || st.stage !== stage) return `draft の status が段 ${stage} のものでない（${st ? st.stage ?? '段の印が無い' : 'status が無い'}）`
  const all = docsOf(st, stage)
  if (!all.length) return `draft の status に段 ${stage} の文書が無い`
  const missing = all.filter((f) => !arr(targets).includes(f))
  return missing.length ? `--target-files に draft がこの段で書いた文書 ${missing.join('、')} が無い（手 4 は段の文書の全体を検査する）` : null
}

// 手 3 で結んだ版がこの入り・周のものか、draft の版がそのままか。封印と single-hand の両方がこの条件で照らす。
export const boundAt = (bound, { entry, round }) => Boolean(bound) && bound.entry === entry && bound.round === round
export const boundVersion = (bound, st) => st.tree_digest === bound.tree_digest && st.work === bound.work

// 検査の手を記録する時の draft の版が、手 3 でこの入り・周に結んだ版と違う理由（同じなら null）。監査した版と封印する版を同じにする。
export function auditBindingProblem(bound, st, { stage, entry, round }) {
  if (!boundAt(bound, { entry, round })) return `手 3 で入り ${entry}・周 ${round} の draft の版を結んでいない`
  if (!st || st.stage !== stage) return `draft の status が段 ${stage} のものでない（${st ? st.stage ?? '段の印が無い' : 'status が無い'}）`
  if (st.phase !== 'audit' || !boundVersion(bound, st)) return `draft の版が手 3 で結んだ版（${bound.tree_digest}）から変わった（${st.phase}・${st.tree_digest}）`
  return null
}

// 封印した段を保存してよくない理由（よければ null）。plan は今の triage の plan、resolutions は今の settle の裁定の版（次の段の triage・settle が始まっていれば変わる）。
// put は固定の文書を plan から決めるので、次の段の plan のまま流すと、この段の TBD を保存せずに通る。
export function finalizeProblem({ stage, seal, item, st, plan, resolutionsDigest }) {
  if (!seal) return `段 ${stage} は監査した版を控えていない（段の合格の前に next --advance-only が控える）`
  if (!item || item.state !== 'passed') return `段 ${stage} が合格していない（${item ? item.state : '段が無い'}）`
  if (!st || st.stage !== stage) return `draft の status が段 ${stage} のものでない（${st ? st.stage ?? '段の印が無い' : 'status が無い'}）。次の段の draft の init が先に流れた`
  if (st.audited_digest !== seal.digest || st.tree_digest !== seal.digest) return `draft の版（${st.tree_digest}・控え ${st.audited_digest}）が段の合格で控えた版（${seal.digest}）と違う`
  if (!plan || isPrdPlan(plan) !== (stage === 'prd')) return `今の triage の plan が段 ${stage} のものでない（次の段の triage が先に始まった）`
  if (st.resolutions_digest !== resolutionsDigest) return '今の settle の裁定が draft の書いた時の裁定と違う（次の段の settle が先に始まった）'
  return null
}
