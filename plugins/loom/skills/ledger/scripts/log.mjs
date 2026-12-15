// 判断ログ <stateDir>/log.tsv（references/api.md「判断ログ」）: 追記・打ち消し・読み出しとポインタの照合。
// 1 行 1 判断、7 列のタブ区切り、行末は \n、見出しの行は無い（file の n 行目が seq n の行）。追記と打ち消しは <stateDir>/log.lock の中で行う。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { addEvent } from './calls.mjs'
import { STAGE_IDS } from './canon.mjs'
import { LedgerError, OWNER_RE, appendNoFollow, realState, regularOrMissing } from './store.mjs'

const LOG = 'log.tsv'
// skip は段の流れの expand が外した段（P2）。
const ENTRY_KINDS = ['mode', 'answer', 'limit', 'dismiss', 'skip']
const ENTRY_KEYS = ['kind', 'decision', 'pointers', 'repo']
const KINDS = [...ENTRY_KINDS, 'retract']
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
// ポインタの 4 つの形（読むときは形だけを照らす）。
const POINTER = { id: /^id:\S+$/, path: /^path:\/\S*$/, commit: /^commit:[0-9a-f]{40}$/, log: /^log:[1-9]\d*$/ }
// 表計算で式として読まれる先頭の文字（pstack の log.sh と同じ 4 つ）。書くときに ' を前置し、読むとき前置の無い行を拒む。
const FORMULA = /^[=+\-@]/
const neutralize = (d) => (FORMULA.test(d) ? `'${d}` : d)
const formOf = (p) => Object.keys(POINTER).find((k) => POINTER[k].test(p)) || null
// 3 列目は書いた手がかりの持ち主と段（平らなら <owner>、段なら <owner>/<stage>）。段の行を区別し、打ち消しと id: のポインタの解き先を段ごとに決めるため。
const WRITER = new RegExp(`^(${OWNER_RE.source.slice(1, -1)})(?:/(${STAGE_IDS.join('|')}))?$`)
const writerOf = (S) => (S.stage === undefined ? S.owner : `${S.owner}/${S.stage}`)
const sameWriter = (row, skill, stage) => row.skill === skill && row.stage === stage

function decisionProblem(d) {
  if (typeof d !== 'string' || !d) return 'decision が空'
  if (/[\t\n\r]/.test(d)) return 'decision がタブか改行を含む'
  if ([...d].length > 200) return 'decision が 200 字を超える'
  return null
}

// 1 行の照合。rows は前の行（照らし済み）、n は file の行番号（1 始まり）。行の値か、理由の文を投げる。
function parseRow(line, n, rows) {
  const fail = (why) => { throw new LedgerError(`判断ログの ${n} 行目: ${why}`) }
  const c = line.split('\t')
  if (c.length !== 7) fail(`列が 7 つでない（${c.length} 列）`)
  const [seqText, at, writer, kind, decision, ptrText, retractsText] = c
  if (!/^[1-9]\d*$/.test(seqText) || Number(seqText) !== rows.length + 1) fail(`seq が 1 から欠けずに増えていない（${rows.length + 1} のはずが ${seqText}）`)
  const seq = Number(seqText)
  if (!ISO.test(at) || Number.isNaN(Date.parse(at))) fail(`at が ISO 8601 の時刻でない: ${at}`)
  const w = WRITER.exec(writer)
  if (!w) fail(`3 列目が <持ち主> か <持ち主>/<段> の形でない: ${writer}`)
  const skill = w[1]
  const stage = w[2] ?? null
  if (!KINDS.includes(kind)) fail(`kind が ${KINDS.join('・')} のどれでもない: ${kind}`)
  if (!decision) fail('decision が空')
  if (FORMULA.test(decision)) fail(`decision が表計算の式文字（= + - @）で始まり、引用符の前置が無い: ${decision.slice(0, 20)}`)
  const pointers = ptrText ? ptrText.split(' ') : []
  if (!pointers.length || pointers.some((p) => !formOf(p))) fail(`pointers が 1 つ以上の id:・path:・commit:・log: の形でない: ${ptrText}`)
  let retracts = null
  if (kind === 'retract') {
    if (!/^[1-9]\d*$/.test(retractsText)) fail('retract の行に retracts が無い')
    retracts = Number(retractsText)
    const target = retracts < seq ? rows[retracts - 1] : null
    if (!target) fail(`retracts が前の在る行を指さない: ${retractsText}`)
    if (target.kind === 'retract') fail(`retracts が打ち消しの行を指す: ${retracts}`)
    if (!sameWriter(target, skill, stage)) fail(`打ち消す行（${retracts}）の書き手 ${target.skill}${target.stage ? `/${target.stage}` : ''} が、この行の書き手 ${writer} と違う`)
    if (target.retracted_by !== null) fail(`行 ${retracts} は既に ${target.retracted_by} で打ち消された`)
  } else if (retractsText !== '') fail('retract でない行に retracts がある')
  const row = { seq, at, skill, stage, kind, decision, pointers, retracts, retracted_by: null }
  if (retracts !== null) rows[retracts - 1].retracted_by = seq
  return row
}
function readRows(state) {
  const f = path.join(state, LOG)
  if (!regularOrMissing(f)) return []
  const lines = readFileSync(f, 'utf8').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const rows = []
  lines.forEach((l, i) => rows.push(parseRow(l, i + 1, rows)))
  return rows
}
// 判断ログを読み、行の照合を通った行を返す（打ち消された行に retracted_by。行は消さない）。log.tsv が無ければ []。
export function readLog(stateDir) {
  return readRows(realState(stateDir))
}

// ポインタが今解けるか（書くときに照らす）。
function resolvePointer(p, S, repo, extra = []) {
  const form = formOf(p)
  const v = p.slice(p.indexOf(':') + 1)
  if (form === 'id') return extra.some((doc) => hasId(doc, v)) || S.ownJson().some((doc) => hasId(doc, v))
  if (form === 'path') return existsSync(v)
  if (form === 'commit') return spawnSync('git', ['-C', repo, 'cat-file', '-e', `${v}^{commit}`], { stdio: 'ignore' }).status === 0
  return false
}
function hasId(v, id) {
  if (Array.isArray(v)) return v.some((x) => hasId(x, id))
  if (!v || typeof v !== 'object') return false
  if (v.id === id) return true
  return Object.values(v).some((x) => hasId(x, id))
}

function appendRow(S, now, { kind, decision, pointers, retracts }) {
  const rows = readRows(S.state)
  const seq = rows.length + 1
  appendNoFollow(path.join(S.state, LOG), `${[seq, new Date(now()).toISOString(), writerOf(S), kind, neutralize(decision), pointers.join(' '), retracts ?? ''].join('\t')}\n`)
  return seq
}

// ポインタの形と、書けるか（解けるか）の照合。pointers の要素が 1 つ以上の文字列であることは呼ぶ側が先に照らす。
function checkPointers(S, pointers, repo, { extra = [] } = {}) {
  for (const p of pointers) {
    if (typeof p !== 'string' || /\s/.test(p)) throw new LedgerError(`ポインタが空白を含まない文字列でない: ${JSON.stringify(p)}`)
    const form = formOf(p)
    if (!form) throw new LedgerError(`ポインタが id:・path:・commit: の形でない: ${p}`)
    if (form === 'log') throw new LedgerError(`log: のポインタは retract だけが書く: ${p}`)
  }
  const hasCommit = pointers.some((p) => formOf(p) === 'commit')
  if (hasCommit && (typeof repo !== 'string' || !path.isAbsolute(repo))) throw new LedgerError('commit: のポインタには絶対 path の repo が要る')
  if (!hasCommit && repo !== undefined) throw new LedgerError('repo は commit: のポインタがあるときだけ渡す')
  const unresolved = pointers.filter((p) => !resolvePointer(p, S, repo, extra))
  if (unresolved.length) throw new LedgerError(`解けないポインタ: ${unresolved.join(' ')}`)
}

// log(entry): { kind, decision, pointers, repo? } だけを受け、全てのポインタが解けたら 1 行足して seq を返す。
export function writeLog(S, now, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new LedgerError('log の entry が object でない')
  const extra = Object.keys(entry).filter((k) => !ENTRY_KEYS.includes(k))
  if (extra.length) throw new LedgerError(`log の entry に知らない鍵: ${extra.join('・')}`)
  const { kind, decision, pointers, repo } = entry
  if (!ENTRY_KINDS.includes(kind)) throw new LedgerError(`log の kind は ${ENTRY_KINDS.join('・')} のどれか（打ち消しは retract で書く）: ${kind}`)
  const dp = decisionProblem(decision)
  if (dp) throw new LedgerError(`log の ${dp}`)
  if (!Array.isArray(pointers) || !pointers.length) throw new LedgerError('log の pointers が 1 つ以上の配列でない')
  checkPointers(S, pointers, repo)
  return S.logLock(() => appendRow(S, now, { kind, decision, pointers }))
}

// retract(seq, reason): 同じ持ち主かつ同じ段の手がかりが書いた、打ち消されていない、打ち消しでない行を打ち消す行を足す。
export function retractLog(S, now, seq, reason) {
  const dp = decisionProblem(reason)
  if (dp) throw new LedgerError(`retract の理由の ${dp.replace('decision ', '')}`)
  if (!Number.isInteger(seq) || seq < 1) throw new LedgerError(`retract の seq が 1 以上の整数でない: ${seq}`)
  return S.logLock(() => {
    const rows = readRows(S.state)
    const target = rows[seq - 1]
    if (!target) throw new LedgerError(`打ち消す行が無い: ${seq}`)
    if (target.kind === 'retract') throw new LedgerError(`打ち消しの行は打ち消せない: ${seq}`)
    if (target.retracted_by !== null) throw new LedgerError(`行 ${seq} は既に ${target.retracted_by} で打ち消された`)
    if (!sameWriter(target, S.owner, S.stage ?? null)) throw new LedgerError(`行 ${seq} は他の持ち主か他の段の手がかりが書いた`)
    return appendRow(S, now, { kind: 'retract', decision: reason, pointers: [`log:${seq}`], retracts: seq })
  })
}

// decide(L, entry): 司令塔の判断を台帳の出来事（種類 decision_<kind>、段 decision）と判断ログの行の両方に載せる（references/api.md「判断ログ」）。
// 順は 出来事を足す → 台帳を保存 → 行を書く（行の最初のポインタは id:<出来事の id>）。出来事を足す前に、拒まれる入力を全て照らす。
export function decide(S, now, L, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new LedgerError('decide の entry が object でない')
  const extra = Object.keys(entry).filter((k) => ![...ENTRY_KEYS, 'ref'].includes(k))
  if (extra.length) throw new LedgerError(`decide の entry に知らない鍵: ${extra.join('・')}`)
  const { kind, decision, ref = null, repo } = entry
  const pointers = entry.pointers === undefined ? [] : entry.pointers
  if (!ENTRY_KINDS.includes(kind)) throw new LedgerError(`decide の kind は ${ENTRY_KINDS.join('・')} のどれか: ${kind}`)
  const dp = decisionProblem(decision)
  if (dp) throw new LedgerError(`decide の ${dp}`)
  if (!Array.isArray(pointers)) throw new LedgerError('decide の pointers が配列でない')
  if (ref !== null && typeof ref !== 'string') throw new LedgerError('decide の ref が文字列か null でない')
  // 出来事より先に、渡されたポインタが全て書ける形で解けることを照らす（id: は保存前の L の中の id も解ける）。
  checkPointers(S, pointers, repo, { extra: [L] })
  // 行の持ち主のロックの中で、log.tsv の読み直し → 出来事を足す → 台帳を保存 → 行を書く、を行う。
  // ロックを取れない・log.tsv が読めない失敗は、台帳を何も変えない前に出る（呼び出し元の変更が保存されない）。
  return S.logLock(() => {
    const seq = readRows(S.state).length + 1
    const event = addEvent(L, { stage: 'decision', kind: `decision_${kind}`, text: decision, ref })
    S.save(L)
    appendRow(S, now, { kind, decision, pointers: [`id:${event.id}`, ...pointers] })
    return { event, seq }
  })
}
