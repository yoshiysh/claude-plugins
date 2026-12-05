// 判断ログ <stateDir>/log.tsv（references/api.md「判断ログ」）: 追記・打ち消し・読み出しとポインタの照合。
// 1 行 1 判断、7 列のタブ区切り、行末は \n、見出しの行は無い（file の n 行目が seq n の行）。追記と打ち消しは <stateDir>/log.lock の中で行う。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { LedgerError, OWNER_RE, appendNoFollow, realState, regularOrMissing } from './store.mjs'

const LOG = 'log.tsv'
const ENTRY_KINDS = ['mode', 'answer', 'limit', 'dismiss']
const KINDS = [...ENTRY_KINDS, 'retract']
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
// ポインタの 4 つの形（読むときは形だけを照らす）。
const POINTER = { id: /^id:\S+$/, path: /^path:\/\S*$/, commit: /^commit:[0-9a-f]{40}$/, log: /^log:[1-9]\d*$/ }
const formOf = (p) => Object.keys(POINTER).find((k) => POINTER[k].test(p)) || null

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
  const [seqText, at, skill, kind, decision, ptrText, retractsText] = c
  if (!/^[1-9]\d*$/.test(seqText) || Number(seqText) !== rows.length + 1) fail(`seq が 1 から欠けずに増えていない（${rows.length + 1} のはずが ${seqText}）`)
  const seq = Number(seqText)
  if (!ISO.test(at) || Number.isNaN(Date.parse(at))) fail(`at が ISO 8601 の時刻でない: ${at}`)
  if (!OWNER_RE.test(skill)) fail(`skill が持ち主の名前の形でない: ${skill}`)
  if (!KINDS.includes(kind)) fail(`kind が ${KINDS.join('・')} のどれでもない: ${kind}`)
  if (!decision) fail('decision が空')
  const pointers = ptrText ? ptrText.split(' ') : []
  if (!pointers.length || pointers.some((p) => !formOf(p))) fail(`pointers が 1 つ以上の id:・path:・commit:・log: の形でない: ${ptrText}`)
  let retracts = null
  if (kind === 'retract') {
    if (!/^[1-9]\d*$/.test(retractsText)) fail('retract の行に retracts が無い')
    retracts = Number(retractsText)
    const target = retracts < seq ? rows[retracts - 1] : null
    if (!target) fail(`retracts が前の在る行を指さない: ${retractsText}`)
    if (target.kind === 'retract') fail(`retracts が打ち消しの行を指す: ${retracts}`)
    if (target.skill !== skill) fail(`打ち消す行（${retracts}）の skill ${target.skill} が、この行の skill ${skill} と違う`)
    if (target.retracted_by !== null) fail(`行 ${retracts} は既に ${target.retracted_by} で打ち消された`)
  } else if (retractsText !== '') fail('retract でない行に retracts がある')
  const row = { seq, at, skill, kind, decision, pointers, retracts, retracted_by: null }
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
function resolvePointer(p, S, repo) {
  const form = formOf(p)
  const v = p.slice(p.indexOf(':') + 1)
  if (form === 'id') return S.ownJson().some((doc) => hasId(doc, v))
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
  appendNoFollow(path.join(S.state, LOG), `${[seq, new Date(now()).toISOString(), S.owner, kind, decision, pointers.join(' '), retracts ?? ''].join('\t')}\n`)
  return seq
}

// log(entry): { kind, decision, pointers, repo? } だけを受け、全てのポインタが解けたら 1 行足して seq を返す。
export function writeLog(S, now, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new LedgerError('log の entry が object でない')
  const extra = Object.keys(entry).filter((k) => !['kind', 'decision', 'pointers', 'repo'].includes(k))
  if (extra.length) throw new LedgerError(`log の entry に知らない鍵: ${extra.join('・')}`)
  const { kind, decision, pointers, repo } = entry
  if (!ENTRY_KINDS.includes(kind)) throw new LedgerError(`log の kind は ${ENTRY_KINDS.join('・')} のどれか（打ち消しは retract で書く）: ${kind}`)
  const dp = decisionProblem(decision)
  if (dp) throw new LedgerError(`log の ${dp}`)
  if (!Array.isArray(pointers) || !pointers.length) throw new LedgerError('log の pointers が 1 つ以上の配列でない')
  for (const p of pointers) {
    if (typeof p !== 'string' || /\s/.test(p)) throw new LedgerError(`ポインタが空白を含まない文字列でない: ${JSON.stringify(p)}`)
    const form = formOf(p)
    if (!form) throw new LedgerError(`ポインタが id:・path:・commit: の形でない: ${p}`)
    if (form === 'log') throw new LedgerError(`log: のポインタは retract だけが書く: ${p}`)
  }
  const hasCommit = pointers.some((p) => formOf(p) === 'commit')
  if (hasCommit && (typeof repo !== 'string' || !path.isAbsolute(repo))) throw new LedgerError('commit: のポインタには絶対 path の repo が要る')
  if (!hasCommit && repo !== undefined) throw new LedgerError('repo は commit: のポインタがあるときだけ渡す')
  const unresolved = pointers.filter((p) => !resolvePointer(p, S, repo))
  if (unresolved.length) throw new LedgerError(`解けないポインタ: ${unresolved.join(' ')}`)
  return S.logLock(() => appendRow(S, now, { kind, decision, pointers }))
}

// retract(seq, reason): 同じ持ち主が書いた、打ち消されていない、打ち消しでない行を打ち消す行を足す。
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
    if (target.skill !== S.owner) throw new LedgerError(`行 ${seq} は他の持ち主が書いた`)
    return appendRow(S, now, { kind: 'retract', decision: reason, pointers: [`log:${seq}`], retracts: seq })
  })
}
