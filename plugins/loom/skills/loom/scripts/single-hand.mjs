// 外から 1 手ずつ流す single-hand（begin・record・resume）の判断。台帳への書き込みは loom-cli が持ち、ここは行と入力から決める。
// 記録の正本は runlog の行の refs（single:<id>・actor:<名>・payload:<指紋>）。再起動しても行から同じ判断に戻る。
import { canon } from '../../ledger/scripts/api.mjs'
import { sha16 } from './loom-core.mjs'
import { HEAVY_SEVERITIES } from './playbooks.mjs'
import { CHECK_VERSION_KEYS, MAKER_VERSION_KEYS } from './stage-driver.mjs'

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
})

const arr = (x) => (Array.isArray(x) ? x : [])
const refVal = (refs, p) => { const x = arr(refs).find((r) => typeof r === 'string' && r.startsWith(p)); return x === undefined ? null : x.slice(p.length) }

export const sessionId = ({ run_id, stage, entry, round, hand, subkind, subject }) => sha16(canon({ run_id, stage, entry, round, hand, subkind, subject }))
export const sessionRefs = ({ id, actor }) => [`single:${id}`, `actor:${actor}`]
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
  const mine = arr(rows).filter((r) => arr(r.refs).includes(`single:${id}`))
  return { start: mine.find((r) => r.kind === 'start') || null, settle: mine.find((r) => r.kind === 'settle') || null }
}

export function sessionView(start) {
  const m = /^e(\d+):hand(\d+):/.exec(start.subject || '')
  return {
    stage: start.stage,
    entry: m ? Number(m[1]) : null,
    round: start.round,
    hand: m ? Number(m[2]) : null,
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
  const made = arr(rows).filter((r) => r.kind === 'settle' && r.stage === stage && r.round === round && typeof r.subject === 'string' && r.subject.startsWith(`e${entry}:hand${maker}:`))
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
