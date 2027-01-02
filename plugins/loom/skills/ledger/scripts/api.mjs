// ledger の公開 API（references/api.md「公開 API」）。兄弟のスキルが import してよいのはこの file だけで、名前つきの静的な import で読む。
// export は SURFACE の 4 つの類（bind・read・kinds・pure）のどれか 1 つに入る。
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { makeWorkspace } from './workspace.mjs'
import { LedgerError, causeError, causeOf, checkRel, contentHash, makeStore, readLatestOwn, sha16, writeAtomic } from './store.mjs'
import {
  RUN_END_STATES, RUN_POLICIES, RUN_REQUESTS, RUN_ROW_CLASSES, RUN_ROW_KINDS, appendRun, checkRunRow, failureClass, listRuns, openRun, readParentRef, readRun, readSelfRun,
  removeRunContract, runTransition, runsParent, scanRuns, childRowsOf, openHandsOf, unsettledOf, writeRunContract,
} from './runlog.mjs'
import {
  MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, claim, claimRow, closeCall, freshFile, hashFiles, ingest, launchMismatches, lineOf, noProgress,
  outsideChanges, packUnitsTo, query, readInputs, recordCall, runTest, snapshotFile, sq, submit, submitCmd, unwrap, waveProgress, workflowSource, pendingWorker,
} from './calls.mjs'
import {
  advice, adviceOf, attemptsAdvice, adviceProblems, noAdvice, reworkLimitAdvice, roleAdvice, CRITERION_KINDS, REQUEST_ROLES, GOAL_JUDGMENT_FIELDS, GOAL_INPUT_KEYS, LOOM_CHECKS, PREVENTION_FIELDS, TEST_DESIGN_SOURCES, UNCERTAINTY, KIND, TODO_STATES, UNIT_ID, VERIFY_CHECKS,
  afterFile, attachedEntry, beforeFile, checkContract, checkName, checkSequence, entryFor, followupsFile, listContracts, placement, probeQueryKinds, readAttached, readContract, readFindings, readFmRuns, readTodo,
} from './contracts.mjs'
import { decide, readLog, retractLog, writeLog } from './log.mjs'
import { FINDING_SEVERITIES, LAYER_IDS, LAYER_STAGE, PREVENT_LEVELS, QUOTE_MIN, QUOTE_RULE, STAGE_DOC_KIND, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, canon, fenceMask, goalQuotes, isRel, norm, quoteFound, quoteProblem } from './canon.mjs'
import { reopenGroundOf } from './items.mjs'
import { CORE_INSTALL, assertProcessOk, crateTargetDir, resolveCoreBin, resolveCrateBin } from './core-bin.mjs'
import { BOUNDARY_MARK, boundaryProblems, boundaryRulesOf, boundaryTestOf, isBoundaryTest, mergeBoundaryRules } from './boundaries.mjs'
import { afterRound, boardProblems, findingKey, findingsFile, openFindings, reordersSince, stageEntry, stageResets, stageRounds } from './board.mjs'

// ---------------- run の記録の境界（references/api.md「run の記録」） ----------------

// 持ち主ごとの記録の規則。親の参照の 1 つの種類（KIND.RUN_PARENT）の state だけを読み、親が誰かは見分けない。
// owners が null の行は、他の行に名前の無い全ての持ち主（単体スキル）。request は自分の run を開く遷移の求め。
const ALL_REFS = Object.freeze(['absent', 'self', 'live', 'ended'])
export const RECORD_RULES = Object.freeze([
  Object.freeze({ owners: Object.freeze(['loom']), refs: ALL_REFS, mode: 'own', policy: 'stop', request: 'accept' }),
  Object.freeze({ owners: Object.freeze(['retro']), refs: ALL_REFS, mode: 'own', policy: 'stop', request: 'init' }),
  Object.freeze({ owners: null, refs: Object.freeze(['live']), mode: 'child', policy: 'stop', request: null }),
  Object.freeze({ owners: null, refs: Object.freeze(['absent', 'self', 'ended']), mode: 'self', policy: 'try', request: 'init' }),
])
// own の持ち主と、記録の障害でも記録無しで続ける束縛は表から導く（持ち主の名前を表の外に置かない）。
const OWN_OWNERS = Object.freeze(RECORD_RULES.filter((r) => r.mode === 'own').flatMap((r) => r.owners))
const SELF_RULE = RECORD_RULES.find((r) => r.policy === 'try')
const GUARD_CAUSES = Object.freeze(['run_record_failed', 'run_ref_broken', 'run_ref_missing', 'ledger_load'])
const ruleOf = (owner, refState) => RECORD_RULES.find((r) => (r.owners ? r.owners.includes(owner) : !OWN_OWNERS.includes(owner)) && r.refs.includes(refState))
const STOP_ROWS = Object.freeze({ needs_input: 'wait', blocked: 'block', limit: 'limit' })
const RECORD_KINDS = Object.freeze([...RUN_ROW_CLASSES.hand, ...RUN_ROW_CLASSES.event, ...RUN_ROW_CLASSES.item])
const RECORD_FIELDS = Object.freeze(['kind', 'stage', 'round', 'subject', 'state', 'versions', 'refs', 'item'])
const rowInvalid = (message) => causeError('run_row_invalid', message)
const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
// 記録のための repo の照合（loom・retro の --repo、probe の --run-repo）。無ければ null、実在するディレクトリなら realpath。
export function runRepoOf(raw, { flag = '--repo' } = {}) {
  if (raw === undefined || raw === null) return null
  const p = typeof raw === 'string' && raw ? path.resolve(raw) : null
  if (!p || !isDir(p)) throw new LedgerError(`${flag} が実在するディレクトリでない: ${raw}`)
  return realpathSync(p)
}
// 事項の要求が、黒板の goal の項目か受け入れ基準で、引用がその文に逐語であること。
function checkRequirement(state, { requirement, quote }) {
  const goal = readContract(state, KIND.GOAL)
  if (!goal) throw rowInvalid('goal の契約が無いので、事項を要求に結び付けられない')
  const found = [...goal.goal, ...goal.criteria].find((x) => x.id === requirement)
  if (!found) throw rowInvalid(`goal の項目にも受け入れ基準にも無い要求: ${requirement}`)
  const problem = quoteProblem(quote, found.text)
  if (problem !== null) throw rowInvalid(`要求 ${requirement} の引用が合わない: ${problem}`)
}
const RUN_FILE_RE = /^[a-z0-9_-]+\.json$/
// 親の手の試行に結んだ子の試行の鍵（references/api.md「試行の導き方」）。
export const childAttempt = (attemptId, base) => `${attemptId === null ? '-' : attemptId}/${base}`
const textList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string')

function makeRunBoundary(S, now, lockWaitMs, writeStatus) {
  const owner = S.owner
  const own = OWN_OWNERS.includes(owner)
  const needOwn = (what) => { if (!own) throw new LedgerError(`${what} は自分の run を持つ持ち主の口: ${owner}`) }
  // own の記録の失敗は 1 つの形（run_record_failed の LedgerError）にする。行の不正と参照の崩れは cause のまま。
  const ownFail = (e) => (causeOf(e) ? e : causeError('run_record_failed', `run の記録を書けない（${e.message}）`))
  const state = S.state
  const appendOpts = (policy) => (lockWaitMs === undefined ? { policy, now } : { policy, now, lockWaitMs })
  // 束縛は呼ぶたびに同じ順で読み直す（親の今の試行が変わるため）: 自分の束縛の run_id → 親の参照 → 要るときだけ自分の run の行。
  // 先が記録でない参照（run_ref_broken）は束縛を問わず投げる。単体スキルの自分の run の記録の障害（run_record_failed）だけは、
  // 記録無しの単独の束縛（target null）として呼び手を続けさせる。
  const unrecorded = (e) => !own && causeOf(e) === 'run_record_failed'
  const binding = () => {
    let me
    try { me = readContractSafe(state, KIND.RUN_SELF, `self-${owner}.json`) } catch (e) { throw causeError('run_ref_broken', `自分の run の束縛を読めない（${e.message}）`) }
    let ref
    try { ref = readParentRef(state, { self: me ? me.run_id : null }) } catch (e) {
      if (unrecorded(e) && e.extra.self === true) return { rule: SELF_RULE, mode: 'self', policy: 'try', mine: null, ref: { state: 'self' }, target: null, unrecorded: true }
      throw e
    }
    const rule = ruleOf(owner, ref.state)
    let mine = null
    if (rule.mode !== 'child') {
      try { mine = readSelfRun(state, owner) } catch (e) {
        if (unrecorded(e)) return { rule, mode: 'self', policy: 'try', mine: null, ref, target: null, unrecorded: true }
        throw e
      }
    }
    const target = rule.mode === 'child' ? ref.run_dir : mine && mine.run ? mine.run_dir : null
    return { rule, mode: rule.mode, policy: rule.policy, mine, ref, target }
  }
  const childPrefix = (b) => childAttempt(b.ref.attempt_id, '')
  const attemptOf = (b, base) => (b.mode === 'child' ? childAttempt(b.ref.attempt_id, base) : base)
  const parentOf = (b) => (b.mode === 'child' ? { run: b.ref.run_id, attempt: b.ref.attempt_id } : null)
  const put = (b, row, policy = b.policy) => appendRun(b.target, b.mode === 'child' ? { ...row, parent: parentOf(b) } : row, appendOpts(policy))

  // 行を足す。手の開始の前にだけ、停止した自分の run に再開の行を足す。try の失敗は { ok: false }。
  const putHand = (b, row, policy = b.policy) => {
    if (b.mode !== 'child' && row.kind === 'start' && b.mine.run.stopped) {
      const r = put(b, { kind: 'resume', state: 'resumed' }, policy)
      if (!r.ok) return r
    }
    return put(b, row, policy)
  }
  const snapshot = () => ({
    self: readContractSafe(state, KIND.RUN_SELF, `self-${owner}.json`),
    parent: readContractSafe(state, KIND.RUN_PARENT),
  })
  const restore = (snap) => {
    const back = (kind, data, file) => (data ? writeRunContract(state, kind, data, { file }) : removeRunContract(state, kind, { file }))
    back(KIND.RUN_SELF, snap.self, `self-${owner}.json`)
    back(KIND.RUN_PARENT, snap.parent, undefined)
  }
  // 開いた run を自分の束縛と親の参照に書く。書けなければ初期化の失敗を end の行で残し、束縛と参照を戻す。
  const adopt = (opened, repo, policy) => {
    const snap = snapshot()
    try {
      writeRunContract(state, KIND.RUN_SELF, { schema: 1, owner, run_id: opened.run_id, run_dir: opened.dir, repo })
      writeRunContract(state, KIND.RUN_PARENT, { schema: 1, owner, run_id: opened.run_id, attempt_id: null, run_dir: opened.dir })
      return true
    } catch (e) {
      appendRun(opened.dir, { kind: 'end', state: 'failed', refs: [`error:${e.message}`] }, appendOpts('try'))
      try { restore(snap) } catch { /* 元の例外を返す */ }
      if (policy === 'try') return false
      throw e
    }
  }

  const bindRun = ({ repo = null } = {}) => {
    if (repo !== null) runRepoOf(repo, { flag: 'repo' })
    const b = binding()
    const none = { mode: b.mode, run_id: null, attempt_id: null, run_dir: null, opened: false, ended: false }
    if (b.unrecorded) return none
    if (b.mode === 'child') {
      put(b, { kind: 'child', attempt: `${childPrefix(b)}${owner}`, subject: `${owner}:accept`, state: 'accepted' })
      return { mode: 'child', run_id: b.ref.run_id, attempt_id: b.ref.attempt_id, run_dir: b.ref.run_dir, opened: false, ended: false }
    }
    const run = b.mine && b.mine.run
    const t = runTransition(run, b.rule.request)
    if (t === 'append') return { ...none, run_id: b.mine.run_id, run_dir: b.mine.run_dir }
    if (t === 'ended') return { ...none, run_id: b.mine.run_id, run_dir: b.mine.run_dir, ended: true }
    const start = repo !== null ? path.resolve(repo) : b.mine ? b.mine.repo : null
    const opened = openRun({ start, ref: b.ref.state === 'absent' ? null : b.ref, owner, policy: b.policy, now })
    if (!opened || !adopt(opened, start, b.policy)) return none
    return { mode: b.mode, run_id: opened.run_id, attempt_id: null, run_dir: opened.dir, opened: true, ended: false }
  }

  // 終わりの口: 終えるなら end、止めるなら停止の行、子なら親の記録に子の終わりか停止の行。停止の行を書くのはここだけ。
  const finish = ({ stop, reasons = [], cause = null, refs = [], round = null } = {}, policyOver = null) => {
    if (!RUN_END_STATES.includes(stop) && !Object.hasOwn(STOP_ROWS, stop)) throw rowInvalid(`stop は ${[...RUN_END_STATES, ...Object.keys(STOP_ROWS)].join('・')} のどれか: ${stop}`)
    if (!textList(reasons) || !textList(refs) || !(cause === null || typeof cause === 'string') || !(round === null || (Number.isInteger(round) && round >= 1))) throw rowInvalid('finish の reasons・refs は文字列の配列、cause は文字列か null、round は 1 以上の整数か null')
    const b = binding()
    const policy = policyOver || b.policy
    if (!b.target) return { ok: true, recorded: false, seq: null, duplicate: false, ended: false }
    const h = sha16(JSON.stringify([stop, reasons, cause]))
    let row
    if (b.mode === 'child') row = { kind: 'child', attempt: `${childPrefix(b)}${owner}`, subject: `${owner}:${stop}:${h}`, state: stop, refs }
    else if (RUN_END_STATES.includes(stop)) row = { kind: 'end', state: stop, refs }
    else row = { kind: STOP_ROWS[stop], stage: S.stage === undefined ? owner : S.stage, round, subject: `${stop}:${h}`, state: stop, refs }
    const r = put(b, row, policy)
    return r.ok ? { ok: true, recorded: !r.ended, seq: r.seq, duplicate: r.duplicate, ended: !!r.ended } : { ok: false, recorded: false }
  }

  // 手を足す口: 試行は手の同一性（段・周・対象）から導き、呼び手から受けない。
  const record = (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw rowInvalid('行が object でない')
    if (Object.hasOwn(row, 'attempt')) throw rowInvalid('試行は境界が導くので、行に attempt を渡さない')
    const extra = Object.keys(row).filter((k) => !RECORD_FIELDS.includes(k))
    if (extra.length) throw rowInvalid(`手を足す口が受けない欄: ${extra.join(', ')}`)
    if (!RECORD_KINDS.includes(row.kind)) throw rowInvalid(`手を足す口の kind は ${RECORD_KINDS.join('・')} のどれか: ${row.kind}`)
    if (typeof row.stage !== 'string' || !row.stage || typeof row.subject !== 'string' || !row.subject) throw rowInvalid('手を足す口の行に stage か subject が無い')
    const base = `${row.stage}:${row.round === null || row.round === undefined ? '-' : row.round}:${row.subject}`
    const checked = checkRunRow({ ...row, attempt: base })
    if (checked.item && checked.item.requirement !== undefined) checkRequirement(state, checked.item)
    const b = binding()
    const attempt = attemptOf(b, base)
    if (!b.target) return { ok: true, recorded: false, seq: null, duplicate: false, ended: false, attempt }
    const r = putHand(b, { ...row, attempt })
    return r.ok ? { ok: true, recorded: !r.ended, seq: r.seq, duplicate: r.duplicate, ended: !!r.ended, attempt } : { ok: false, recorded: false, attempt }
  }

  // 呼び出しの枠の記録（calls.mjs が S.save の前に呼ぶ）。recover は、この呼び出しの未確定の担当のうち、
  // 結果のファイルが開始の行の後に書かれたものだけを確定する。
  const frame = (callId, rows, { recover = false } = {}) => {
    const b = binding()
    if (!b.target) return
    const attempt = attemptOf(b, callId)
    const go = () => {
      const all = []
      if (recover) {
        const run = readRun(b.target)
        if (!run.ended) {
          const bySeq = new Map(run.rows.map((x) => [x.seq, x]))
          const rejected = (u) => run.rows.some((x) => x.kind === 'reject' && x.seq > u.seq && x.attempt === u.attempt && x.subject === u.subject)
          for (const u of run.unsettled.filter((x) => x.attempt === attempt && !rejected(x))) {
            const f = (bySeq.get(u.seq).refs || [])[0]
            let st = null
            try { st = f ? statSync(f) : null } catch { st = null }
            if (st && st.isFile() && st.mtimeMs >= Date.parse(u.at)) all.push({ kind: 'settle', attempt, stage: u.stage, round: u.round, subject: u.subject, state: 'recovered', refs: [f] })
          }
        }
      }
      all.push(...rows.map((x) => ({ ...x, attempt })))
      for (const x of all) { const r = putHand(b, x); if (!r.ok) return }
    }
    if (b.policy === 'try') { try { go() } catch { /* 単独の記録の失敗で呼び手を止めない */ } } else go()
  }

  const runBinding = () => {
    const b = binding()
    if (b.mode === 'child') {
      const run = readRun(b.ref.run_dir)
      return { mode: 'child', run_id: b.ref.run_id, attempt_id: b.ref.attempt_id, run_dir: b.ref.run_dir, ended: run.ended, stopped: run.stopped }
    }
    const run = b.mine && b.mine.run
    return {
      mode: b.mode, run_id: run ? b.mine.run_id : null, attempt_id: run && b.ref.state === 'self' ? b.ref.attempt_id : null, run_dir: run ? b.mine.run_dir : null,
      ended: !!run && run.ended, stopped: !!run && run.stopped,
    }
  }
  // 子を呼ぶ手ごとに、親の参照を自分の run と今の試行に書く（他の持ち主が書き換えた後も自分の run に戻す）。
  const setAttempt = (attempt) => {
    if (typeof attempt !== 'string' || !attempt) throw rowInvalid('setAttempt の試行が空でない文字列でない')
    // own は親の参照に頼らず自分の束縛から書き戻す（壊れた参照も自分の run に戻す）。
    if (own) {
      const r = ownRun()
      try { writeRunContract(state, KIND.RUN_PARENT, { schema: 1, owner, run_id: r.run_id, attempt_id: attempt, run_dir: r.run_dir }) } catch (e) { throw ownFail(e) }
      return
    }
    const b = binding()
    if (b.mode === 'child' || !b.mine || !b.mine.run) return
    try { writeRunContract(state, KIND.RUN_PARENT, { schema: 1, owner, run_id: b.mine.run_id, attempt_id: attempt, run_dir: b.mine.run_dir }) } catch { /* 単独の記録の失敗で呼び手を止めない */ }
  }
  const unsettled = () => {
    const b = binding()
    if (!b.target) return []
    const list = readRun(b.target).unsettled
    return b.mode === 'child' ? list.filter((u) => u.attempt.startsWith(childPrefix(b))) : list
  }
  const runOf = (name) => { const r = readSelfRun(state, name); return r ? r.run : null }
  // 利用者が同じ黒板で続けると明示したときだけ、終わった run の後に同じ親の下へ新しい run を開く。
  const continueRun = () => {
    const b = binding()
    if (b.rule.request !== 'accept') throw new LedgerError(`続行の口を持たない持ち主: ${owner}`)
    const run = b.mine && b.mine.run
    const t = runTransition(run, 'continue')
    if (t === 'missing') throw new LedgerError('続ける run が無い（init で開く）')
    if (t === 'append') return { opened: false }
    const opened = openRun({ ref: { state: 'ended', parent: path.dirname(b.mine.run_dir) }, owner, policy: 'stop', now })
    adopt(opened, b.mine.repo, 'stop')
    return { opened: true, run_id: opened.run_id }
  }
  // 台帳を作る init: 束縛の口 → 台帳 → after → status と初期化の手の行。途中の失敗は、この呼び出しが作ったものを消して初期化の失敗を残す。
  const init = (L, { repo = null, after = null, status = null } = {}) => {
    if (after !== null && typeof after !== 'function') throw new LedgerError('init の after が関数か null でない')
    if (status !== null && (!status || typeof status !== 'object' || typeof status.file !== 'string' || typeof status.data !== 'function')) throw new LedgerError('init の status が { file, data: (L) => 中身 } か null でない')
    const snap = snapshot()
    const b = bindRun({ repo })
    let made = false
    let wrote = null
    try {
      const ret = S.init(L)
      made = true
      if (after) after(L)
      if (status) {
        const data = status.data(L)
        // 前から在った status は消さない。書き始めた後の失敗（保存の後の停止の行を含む）では、書いた status を消す。
        if (!S.outNames().includes(status.file)) wrote = status.file
        writeStatus(status.file, data)
        const hand = { stage: owner, round: Number.isInteger(L.cycle) && L.cycle >= 1 ? L.cycle : null, subject: 'init' }
        for (const row of [{ kind: 'start', ...hand, state: 'started' }, { kind: 'settle', ...hand, state: 'initialized' }]) {
          const r = record(row)
          if (!r.ok) break
        }
      }
      return ret
    } catch (e) {
      if (wrote) { try { S.removeOut(wrote) } catch { /* 元の例外を投げる */ } }
      if (made) S.removeOwn('ledger.json')
      if (b.opened) {
        appendRun(b.run_dir, { kind: 'end', state: 'failed', refs: [`error:${e.message}`] }, appendOpts('try'))
        try { restore(snap) } catch { /* 元の例外を投げる */ }
      } else if (b.mode === 'child') {
        try { finish({ stop: 'failed', reasons: [e.message] }, 'try') } catch { /* 元の例外を投げる */ }
      }
      // CLI の終了状態を 2 にするため、LedgerError でない失敗は同じ message の LedgerError に包む。
      throw e instanceof LedgerError ? e : causeError('init_failed', e && e.message !== undefined ? e.message : String(e))
    }
  }
  // 台帳の読み込みの失敗は持ち主を問わず復旧可能な停止（blocked）として記録を試み、元の失敗を投げる（run を終えない）。
  const loaded = (fn) => {
    try { return fn() } catch (e) {
      if (e instanceof LedgerError && !(e.extra && e.extra.busy)) {
        try { finish({ stop: failureClass({}), reasons: [e.message], cause: 'ledger_load' }, 'try') } catch { /* 元の失敗を投げる */ }
        if (own) throw causeError('ledger_load', e.message, e.extra)
      }
      throw e
    }
  }
  // 自分の run の束縛（親の参照に頼らない）。束縛が無ければ run_ref_missing、先が読めなければ U1 の cause のまま。
  function ownRun() {
    needOwn('ownRun')
    const me = readContractSafe(state, KIND.RUN_SELF, `self-${owner}.json`)
    if (!me || me.run_id === null) throw causeError('run_ref_missing', `自分の run の束縛が無い: ${owner}`)
    const mine = readSelfRun(state, owner)
    const run = mine.run
    return { run_id: run.run_id, run_dir: mine.run_dir, ended: run.ended, stopped: run.stopped, end_state: run.end ? run.end.state : null }
  }
  // 自分の run の記録の場所に、行の記録と名前の重ならないファイルを 1 つ置く。
  const writeRunFile = (name, text) => {
    needOwn('writeRunFile')
    if (typeof name !== 'string' || !RUN_FILE_RE.test(name)) throw new LedgerError(`記録の場所に書くファイルの名前が ${RUN_FILE_RE} に合わない: ${name}`)
    if (typeof text !== 'string') throw new LedgerError('記録の場所に書く中身が文字列でない')
    const r = ownRun()
    if (r.ended) throw new LedgerError(`終わった run の記録の場所には書かない: ${r.run_id}`)
    try { writeAtomic(path.join(r.run_dir, name), text) } catch (e) { throw ownFail(e) }
  }
  // 記録できない間は次の手に進まず、復旧可能な停止として返す。
  const guard = (fn) => {
    needOwn('guard')
    if (typeof fn !== 'function') throw new LedgerError('guard の fn が関数でない')
    try { return fn() } catch (e) {
      const cause = causeOf(e)
      if (GUARD_CAUSES.includes(cause)) return { ok: true, stop: 'blocked', cause, reasons: [e.message] }
      throw e
    }
  }
  // 開いている手の確定: 呼び手の childOf が選んだ子の行か、別の own の持ち主の run の complete で確定する。
  const settleOwn = ({ peerOf, childOf } = {}) => {
    needOwn('settleOwn')
    if (typeof peerOf !== 'function') throw new LedgerError('settleOwn の peerOf が関数でない')
    if (typeof childOf !== 'function') throw new LedgerError('settleOwn の childOf が関数でない')
    const r = ownRun()
    const run = readRun(r.run_dir)
    const bySeq = new Map(run.rows.map((x) => [x.seq, x]))
    for (const hand of openHandsOf(run.rows)) {
      const start = bySeq.get(hand.seq)
      const peer = peerOf(hand)
      let found = null
      if (peer !== null && peer !== undefined) {
        const pr = runOf(peer)
        if (pr && pr.started_at >= bySeq.get(hand.from).at && (pr.ended || pr.stopped)) {
          const last = pr.rows.filter((x) => x.kind === 'end' || RUN_ROW_CLASSES.stop.includes(x.kind)).at(-1)
          if (last && last.state === 'complete') found = { state: last.state, refs: [`run:${pr.run_id}`] }
        }
      } else {
        const rows = childRowsOf(run.rows, hand)
        const used = [...childOf({ hand, start, rows })].sort((a, b) => a.seq - b.seq)
        if (used.length) found = { state: used.at(-1).state, refs: used.map((x) => `child:${x.seq}`) }
      }
      if (!found) continue
      try { appendRun(r.run_dir, { kind: 'settle', attempt: hand.attempt, stage: hand.stage, round: hand.round, subject: hand.subject, state: found.state, versions: start.versions, refs: found.refs }, appendOpts('stop')) } catch (e) { throw ownFail(e) }
    }
  }
  return { bindRun, init, finish, record, frame, runBinding, setAttempt, unsettled, runOf, continueRun, loaded, ownRun, writeRunFile, guard, settleOwn }
}
function readContractSafe(stateDir, kind, file) {
  return file === undefined ? readContract(stateDir, kind) : readContract(stateDir, kind, { file })
}

// 持ち主（metaUrl から導く）の置き場に結んだ手がかり。持ち主の名前と置き場の path は出さない。opts.stage を渡すと、その段の置き場に結ぶ。
export function openLedger(metaUrl, stateDir, opts = {}) {
  const S = makeStore(metaUrl, stateDir, opts)
  const now = opts.now === undefined ? Date.now : opts.now
  if (typeof now !== 'function') throw new LedgerError('opts.now が関数でない')
  let H = null
  const R = makeRunBoundary(S, now, opts.lockWaitMs, (file, data) => H.writeContract(file, data))
  const outFile = (file) => {
    const e = entryFor(S.owner, file)
    checkRel(file)
    placement(e, S.stage)
    return e
  }
  H = Object.freeze({
    withLock: (fn, o) => S.withLock(fn, o),
    // run の記録の口（references/api.md「run の記録」）。init は束縛の口を内で呼ぶ。
    init: (L, o) => R.init(L, o),
    bindRun: (o) => R.bindRun(o),
    record: (row) => R.record(row),
    finish: (o) => R.finish(o),
    runBinding: () => R.runBinding(),
    setAttempt: (attempt) => R.setAttempt(attempt),
    unsettled: () => R.unsettled(),
    runOf: (name) => R.runOf(name),
    continueRun: () => R.continueRun(),
    ownRun: () => R.ownRun(),
    writeRunFile: (name, text) => R.writeRunFile(name, text),
    guard: (fn) => R.guard(fn),
    settleOwn: (o) => R.settleOwn(o),
    load: (validate) => R.loaded(() => S.load(validate)),
    loadOrNull: (validate) => R.loaded(() => S.loadOrNull(validate)),
    save: (L, o) => S.save(L, o),
    writeSnap: (text) => S.writeSnap(text),
    ownPath: (rel) => S.ownPath(rel),
    ownExists: (rel) => S.ownExists(rel),
    readOwn: (rel, o) => S.readOwn(rel, o),
    writeOwn: (rel, text) => S.writeOwn(rel, text),
    linkOwn: (srcRel, dstRel) => S.linkOwn(srcRel, dstRel),
    copyIn: (srcAbs, dstRel, o) => S.copyIn(srcAbs, dstRel, o),
    removeOwn: (rel) => S.removeOwn(rel),
    appendOwn: (rel, line) => S.appendOwn(rel, line),
    ownDir: (rel) => S.ownDir(rel),
    writeLauncher: (cliPath, name) => S.writeLauncher(cliPath, name),
    resultPath: (call, worker, taskId) => S.resultPath(call, worker, taskId),
    addHint: (text) => S.addHint(text),
    hints: () => S.hints(),
    ingest: (args, hooks) => ingest(S, args || {}, hooks, R.frame),
    claim: (argv, hooks) => claim(S, argv, hooks, R.frame),
    query: (argv, hooks) => query(S, argv, hooks),
    submit: (argv, hooks) => submit(S, argv, hooks, R.frame),
    // 添付（references/api.md「添付」）: 添付を先に書き、契約は添付の指紋を照らしてから書く。
    attach: (name, text) => {
      const e = attachedEntry(S.owner)
      if (!e) throw new LedgerError(`添付を持たない持ち主: ${S.owner}`)
      placement(e, S.stage)
      if (typeof text !== 'string') throw new LedgerError('添付の中身が文字列でない')
      return { name, hash: S.attachOut(name, text) }
    },
    writeContract: (file, data) => {
      const e = outFile(file)
      checkContract(e, data, `契約ファイル ${file}`)
      checkName(e, file, data)
      if (e.sequence) checkSequence(e, file, S.outNames())
      if (e.attached) {
        const names = data.files.map((f) => f.name)
        if (new Set(names).size !== names.length) throw new LedgerError(`契約ファイル ${file} の files に同じ名前が重なる`)
        for (const f of data.files) S.checkAttached(f.name, f.hash)
      }
      S.writeOut(file, JSON.stringify(data, null, 1))
      // status の保存の後に終わりの口を通す（停止の行を書くのは終わりの口だけ）。追記の失敗でも status は保存されたまま。
      if (e.status && data.stopped) {
        R.finish({ stop: data.stopped.stop, reasons: data.stopped.reasons, cause: data.stopped.cause ?? null, refs: [`status:${file}`], round: Number.isInteger(data.cycle) && data.cycle >= 1 ? data.cycle : null })
      }
    },
    removeContract: (file) => {
      // 番号つきの種類を消すと番号の抜けを作る。
      if (outFile(file).sequence) throw new LedgerError(`番号つきの契約ファイルは消せない: ${file}`)
      S.removeOut(file)
    },
    log: (entry) => writeLog(S, now, entry),
    decide: (L, entry) => decide(S, now, L, entry),
    retract: (seq, reason) => retractLog(S, now, seq, reason),
  })
  return H
}

// 持ち主（metaUrl から導く）の置き場の workspace（references/api.md「bind」の openWorkspace）。openLedger と同じ持ち主・同じ stateDir を開く。
export function openWorkspace(metaUrl, stateDir, opts = {}) {
  return makeWorkspace(makeStore(metaUrl, stateDir, opts))
}

// 再発を止める提案の層の順（上ほど強い）と形の照合（retro の references/design.md「再発を止める提案（#332）」）。
export { PREVENT_LEVELS }
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
export function preventionProblems(prev) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return ['prevention が object でない']
  const p = []
  const known = Object.keys(PREVENTION_FIELDS)
  for (const k of Object.keys(prev)) if (!known.includes(k)) p.push(`prevention に知らない鍵: ${k}`)
  if (!PREVENT_LEVELS.includes(prev.level)) p.push(`prevention.level が ${PREVENT_LEVELS.join('・')} のどれでもない: ${prev.level}`)
  if (!nonEmpty(prev.proposal)) p.push('prevention.proposal が空')
  if (!nonEmpty(prev.evidence_event)) p.push('prevention.evidence_event が空（落ちる過去の出来事の id を書く）')
  if (PREVENT_LEVELS.includes(prev.level) && prev.level !== PREVENT_LEVELS[0] && !nonEmpty(prev.why_not_higher)) p.push('prevention.why_not_higher が空（structure より下は上の層で止められない理由を要る）')
  if (prev.deep_dig !== undefined && typeof prev.deep_dig !== 'boolean') p.push('prevention.deep_dig が真偽値でない')
  if (prev.deep_dig === true && !nonEmpty(prev.cheap_signal)) p.push('prevention.cheap_signal が空（深掘りが要ったときは安い常時信号を要る）')
  for (const k of ['why_not_higher', 'cheap_signal']) if (prev[k] != null && typeof prev[k] !== 'string') p.push(`prevention.${k} が文字列か null でない`)
  return p
}

export { readContract, listContracts, readAttached, readLog, readFindings, readFmRuns, readTodo, readLatestOwn, KIND, probeQueryKinds }
// run の記録の読む口と語彙（references/api.md「run の記録」）。書く口（openRun・appendRun・writeRunContract・removeRunContract）は出さない。
export { readRun, listRuns, scanRuns, readParentRef, readSelfRun, runsParent, checkRunRow, unsettledOf, openHandsOf, childRowsOf, runTransition, failureClass, reopenGroundOf, RUN_ROW_KINDS, RUN_ROW_CLASSES, RUN_END_STATES, RUN_POLICIES, RUN_REQUESTS }
// 段・層・todo・指摘の語彙と導出（references/api.md「段・層・todo・指摘（P1）」）。
export { STAGE_IDS, STAGE_RANK, LAYER_IDS, LAYER_STAGE, STAGE_LAYERS, STAGE_DOC_KIND, FINDING_SEVERITIES, TODO_STATES, UNIT_ID, LOOM_CHECKS, VERIFY_CHECKS, stageEntry, stageResets, stageRounds, openFindings, reordersSince, afterRound, findingsFile, followupsFile, beforeFile, afterFile, findingKey, boardProblems }
// 指摘の引用が、その層の生成物のファイルに逐語であるかの照合。照らすのは書き出す組（引用元の 1 つのファイルと引用）で、audit の指摘の全ての入口
// （ファイルの段・全文レビュー・probe の足した指摘の取り込みと write-findings）がこの 1 つを使う。layerFiles が無ければ照らさない。
// readText は文字列か null（読めない）を返す。読めない引用元は通さない。それ以外の値と例外は呼び手の誤りなので、握らずに投げる。
export function layerQuoteProblem(layer, quote, filePath, layerFiles, readText) {
  if (!layerFiles) return null
  if (!LAYER_IDS.includes(layer)) return `指摘の層が LAYER_IDS に無い: ${layer}`
  const files = layerFiles[layer]
  if (!Array.isArray(files) || !files.length) return `層 ${layer} の生成物のファイルが登録されていない`
  if (typeof filePath !== 'string' || !filePath) return `層 ${layer} の指摘に引用元のファイルが無い`
  if (!files.includes(filePath)) return `層 ${layer} の指摘の引用元 ${filePath} がその層の生成物のファイルに無い`
  const text = readText(filePath)
  if (text !== null && typeof text !== 'string') throw new LedgerError(`layerQuoteProblem の readText は文字列か null を返す: ${filePath}`)
  if (text === null) return `層 ${layer} の引用元 ${filePath} が読めない`
  return quoteProblem(quote, text) === null ? null : `引用が層 ${layer} の生成物のファイル ${filePath} に逐語で無い`
}
// 引用の照合元の文: triage が控えた入力（TRIAGE の sources）の本文と、GOAL の引用（goalQuotes）。控えた後に変わった入力は、どの版と照らしたかが決まらないので拒む。
export function inputTexts(stateDir) {
  const triage = readContract(stateDir, KIND.TRIAGE)
  if (!triage) throw new LedgerError('triage の契約（TRIAGE）が無いので、引用の照合元を読めない')
  const { texts, changes, missing } = readInputs(triage.sources.map((s) => ({ path: s.path, sha: s.sha256 })))
  const bad = [...changes, ...missing].map((x) => x.path)
  if (bad.length) throw new LedgerError(`triage の後に入力が変わった: ${bad.join(', ')}（triage の init からやり直す）`)
  return [...Object.values(texts), ...goalQuotes(readContract(stateDir, KIND.GOAL))]
}
export const goalVerified = (goal, status) => !!goal && status?.stopped?.stop === 'complete' && status.verified_goal_version === goal.version
// 確定した goal の引用元のうち、確定した時点の指紋（goal の status の verified_inputs）から変わったもの。読めなくなった入力は new_sha を null にする。
// 確定していない goal は比べない（空）。確定した goal の status は指紋を必ず持つ（GOAL_STATUS のスキーマ）ので、無ければ変化なしにせず投げる。
export function goalSourceChanges(goal, status) {
  if (!goalVerified(goal, status)) return []
  if (!status.verified_inputs) throw new LedgerError('確定した goal の status に確定した時点の指紋（verified_inputs）が無い（引用元の変化を比べられない）')
  const r = readInputs(status.verified_inputs)
  return [...r.changes, ...r.missing.map((m) => ({ ...m, old_sha: status.verified_inputs[m.key].sha, new_sha: null }))]
}
// 振る舞いの固定の共有の判定（#327。test の references/design.md「共有の判定（ledger の pure）」）。引数だけを読み、投げない。
const listOf = (a) => (Array.isArray(a) ? a : [])
const testUsesOf = (units) => new Set(units.flatMap((u) => listOf(u.test_uses)))
// 単位から T（実装の前に流すファイル。tests から全単位の test_uses の和を除いたもの）を返す関数を作る。
const switchedFilesOf = (units) => {
  const uses = testUsesOf(units)
  return (u) => listOf(u.tests).filter((f) => !uses.has(f))
}
// test の契約（status）の tests_hash のうち T に入るファイルの { unit, path, hash }（path の順）。verify が流す集合と loom が before の証拠に求める集合を、この 1 つから得る。
export function switchedTestFiles(units, testStatus) {
  const uses = testUsesOf(listOf(units).filter((u) => u && typeof u === 'object'))
  return listOf(testStatus && testStatus.units)
    .flatMap((u) => listOf(u.tests_hash).filter((x) => !uses.has(x.path)).map((x) => ({ unit: u.id, path: x.path, hash: x.hash })))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
// 設計の契約の units から、固定のファイルの和（pins）と、T が空でなく全て pins にある単位の id（pin_only）。
export function pinSets(units) {
  const us = listOf(units).filter((u) => u && typeof u === 'object')
  const switchedOf = switchedFilesOf(us)
  const pins = [...new Set(us.flatMap((u) => listOf(u.pins)))].sort()
  const pinSet = new Set(pins)
  const pin_only = us.filter((u) => {
    const T = switchedOf(u)
    return T.length > 0 && T.every((f) => pinSet.has(f))
  }).map((u) => u.id).sort()
  return { pins, pin_only }
}
// goal の契約の振る舞い不変（kind: 'invariant'）の基準の id（criteria の順）。
export const invariantIds = (goal) => listOf(goal && goal.criteria).filter((c) => c && c.kind === 'invariant').map((c) => c.id)
// 固定のファイルを持つ単位の、covers にある振る舞い不変の基準の { id, text }（criteria の順）。
export function unitInvariants(goal, unit) {
  if (!goal || !unit || !listOf(unit.pins).length) return []
  const covers = listOf(unit.covers)
  return listOf(goal.criteria).filter((c) => c && c.kind === 'invariant' && covers.includes(c.id)).map((c) => ({ id: c.id, text: c.text }))
}
// 再現のテストの共有の判定（#328。test の references/design.md「再現のテスト（#328）」）。引数だけを読み、投げない。
const symptomRows = (goal, status) => listOf(status && status.symptom).filter((r) => r && goal && r.goal_version === goal.version)
const reproCriteria = (goal) => listOf(goal && goal.criteria).filter((c) => c && c.kind === 'repro')
// 引数が goal だけなら goal の再現の基準の id。verifyStatus があれば、今の goal の版の行で reproduced の基準の id だけ。
export function reproIds(goal, verifyStatus = null) {
  const ids = reproCriteria(goal).map((c) => c.id)
  if (!verifyStatus) return ids
  const ok = new Set(symptomRows(goal, verifyStatus).filter((r) => r.verdict === 'reproduced').map((r) => r.criterion))
  return ids.filter((id) => ok.has(id))
}
// 設計の契約の units の、再現のファイル（repros）の和。
export const reproSets = (units) => ({ repros: [...new Set(listOf(units).filter((u) => u && typeof u === 'object').flatMap((u) => listOf(u.repros)))].sort() })
// テストの設計から始めた run の共有の判定（test の references/design.md「テストの設計の契約」）。
// 段と出どころの名前を比べるのはここだけで、呼ぶスキルは真偽だけを受ける（自分の名前と比べる test 自身を除く）。
export const testDesigned = (testStatus) => !!testStatus && testStatus.design_from === 'test'
export const stageReadsTestDesign = (stage) => stage === 'test'
// テストの設計を、実装の設計と同じ形（code の単位で、成果物と依存と方式設計の文書を持たない）で読む。
export const testDesignAsDesign = (testDesign) => (testDesign
  ? { ...testDesign, arch_file: null, units: testDesign.units.map((u) => ({ ...u, kind: 'code', paths: [], depends_on: [] })) }
  : null)
// テストの設計と test の status を、実装の設計の units に path で結ぶ。割り当ての食い違いは problems に返し、黙って外さない。
// 出どころが実装の設計の status は、id と design_hash で既に結ばれているのでそのまま返す。testStatus が null なら割り当てだけを照らす。
export function assignTests(units, testDesign, testStatus = null) {
  if (testStatus && !testDesigned(testStatus)) return { status: testStatus, problems: [] }
  if (!testDesign) return { status: null, problems: testStatus ? ['テストの設計の契約（out/test/design.json）が無い'] : [] }
  const us = listOf(units)
  const all = (xs, k) => new Set(listOf(xs).flatMap((u) => listOf(u[k])))
  const want = all(testDesign.units, 'tests')
  const have = all(us, 'tests')
  const problems = []
  for (const f of want) if (!have.has(f)) problems.push(`テストの契約のファイルがどの単位の tests にも無い: ${f}`)
  for (const f of have) if (!want.has(f)) problems.push(`テストの契約に無いファイルが tests にある: ${f}`)
  for (const k of ['pins', 'repros', 'test_uses']) {
    // test_uses は、切り替えるファイルの集合が決まる「テストの契約の tests にあるもの」だけを比べる。
    const pick = (xs) => new Set([...all(xs, k)].filter((f) => k !== 'test_uses' || want.has(f)))
    const a = pick(testDesign.units)
    const b = pick(us)
    for (const f of a) if (!b.has(f)) problems.push(`テストの契約の ${k} が設計の ${k} に無い: ${f}`)
    for (const f of b) if (!a.has(f)) problems.push(`設計の ${k} がテストの契約の ${k} に無い: ${f}`)
  }
  if (!testStatus) return { status: null, problems }
  const current = !!testStatus.stopped && testStatus.stopped.stop === 'complete' && testStatus.design_version === testDesign.version
  const hashes = new Map(testStatus.units.flatMap((u) => u.tests_hash).map((x) => [x.path, x]))
  const done = new Set(current ? testStatus.units.filter((u) => u.tests_for === u.design_hash).flatMap((u) => u.tests_hash.map((x) => x.path)) : [])
  return {
    status: {
      ...testStatus,
      units: us.map((u) => {
        const tests = listOf(u.tests)
        return { id: u.id, design_hash: u.design_hash, tests_for: current && tests.every((f) => done.has(f)) ? u.design_hash : null, tests_hash: tests.filter((f) => hashes.has(f)).map((f) => hashes.get(f)), rounds: 0 }
      }),
    },
    problems,
  }
}
// 単位の covers に挙げられる id: 基準と制約、どちらも無ければ目標の項。
export function coverIds(goal) {
  const cs = [...listOf(goal && goal.criteria), ...listOf(goal && goal.constraints)]
  return (cs.length ? cs : listOf(goal && goal.goal)).map((x) => x.id)
}
// 仕様の ID の形（正規表現の断片）。宣言行の規則は下の specIdsOf と、印が必須の specDeclaration が組む。
export const SPEC_ID = '[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\\d+'
// 仕様の ID の宣言行（行頭か箇条書き・見出しの記号の直後の ID。例「- SP-PAY-001 [不変条件] …」「## RF-2 …」）。
// 記号の無い行頭は、印（[状態遷移] 等）が続くときだけ宣言とする（本文の行頭の「PR-AUTH-001 を実現する」を宣言と読まない）。コードフェンスの中は読まない。
const SPEC_ID_RE = new RegExp(`^\\s*(?:(?:[-*]|#{1,6})\\s+(${SPEC_ID})(?=[\\s:：\\[]|$)|(${SPEC_ID})\\s*\\[)`)
export function specIdsOf(files, read = (f) => readFileSync(f, 'utf8')) {
  const out = []
  for (const f of files) {
    let fence = false
    read(f).split('\n').forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return }
      const m = fence ? null : SPEC_ID_RE.exec(line)
      const id = m && (m[1] || m[2])
      if (id && !out.some((x) => x.id === id)) out.push({ id, path: f, line: i + 1, quote: line.trim() })
    })
  }
  return out
}
// 印（精緻化の要る性質の種類）の付いた宣言行。行頭か箇条書き・見出しの記号の直後の ID に、印が続く形だけを読む。
export const TRACE_KINDS = Object.freeze(['状態遷移', '組み合わせ', '不変条件'])
const DECLARATION_RE = new RegExp(`^\\s*(?:([-*]|#{1,6})\\s+)?(${SPEC_ID})\\s*\\[(${TRACE_KINDS.join('|')})\\]`)
// 印付きの宣言行なら { id, kind, heading }、そうでなければ null。
export function specDeclaration(line) {
  const m = line.match(DECLARATION_RE)
  return m && { id: m[2], kind: m[3], heading: (m[1] || '').startsWith('#') }
}
// 印の付いた ID（同じ ID は印の付いた最初の行）。コードフェンスは解析せず、中の宣言行も数える（証拠を求める側に倒す）。
export function markedSpecIdsOf(files, read = (f) => readFileSync(f, 'utf8')) {
  const out = []
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      const d = specDeclaration(line)
      if (d && !out.some((x) => x.id === d.id)) out.push({ id: d.id, kind: d.kind, path: f, line: i + 1, quote: line.trim() })
    })
  }
  return out
}
// PRD の段の plan: 文書が要求文書（requirements/）だけ。triage の stageProblems が、段 prd の plan だけをこの形に限る。
// この段は flow を通らないので、読む側は FLOW・FLOW_STATUS を読まず、要素の無い flow（NO_FLOW）として扱う。
export const isPrdPlan = (plan) => {
  const docs = listOf(plan && plan.docs)
  return docs.length > 0 && docs.every((d) => d && typeof d.key === 'string' && d.key.startsWith(`${STAGE_DOC_KIND.prd}/`))
}
// 文書のキー（<種類>/<topic>）の、repo の中の path。
export const repoDocOf = (key) => `docs/${key}.md`
export const NO_FLOW = Object.freeze({ elements: Object.freeze([]), open: Object.freeze([]) })
// 決定の版（FLOW_STATUS・SETTLE_STATUS の decisions_digest）。
export const decisionsDigest = (decisions) => createHash('sha256').update(canon(decisions)).digest('hex')
// 実装の設計とテストの設計に共通の、単位とファイルの割り当ての規則（references/api.md「pure」）。引数だけを読み、壊れた形でも投げない。
// invariants・repros は pins・repros を求める基準の id。id の壊れた単位は、id だけを拒んで中身を見ない。
const DESIGN_UNIT_ID = /^U[1-9]\d*$/
const PROOF_FILES = [
  { key: 'pins', kind: '振る舞い不変', alone: '固定のファイル', missing: (c) => `振る舞い不変の基準 ${c} を固定するテストのファイル（pins）を持つ単位が無い` },
  { key: 'repros', kind: '再現', alone: '再現のファイル', missing: (c) => `再現の基準 ${c} の症状を再現するテストのファイル（repros）を持つ単位が無い` },
]
export function unitFileProblems(units, { coverIds: known, invariants, repros } = {}) {
  const p = []
  const us = []
  const ids = new Set()
  const owned = new Map()
  for (const u of listOf(units)) {
    const id = u && u.id
    if (typeof id !== 'string' || !DESIGN_UNIT_ID.test(id)) { p.push(`単位の id が U<数> でない: ${typeof id === 'string' ? id : JSON.stringify(id)}`); continue }
    if (ids.has(id)) p.push(`単位の id の重複: ${id}`)
    ids.add(id)
    us.push(u)
    for (const f of [...listOf(u.paths), ...listOf(u.tests)]) {
      if (!isRel(f)) p.push(`${id}: repo からの相対 path でない: ${f}`)
      else if (owned.has(f)) p.push(`${f} を ${owned.get(f)} と ${id} の 2 つが持つ`)
      else owned.set(f, id)
    }
    if (!listOf(u.covers).length) p.push(`${id}: covers が空（どの基準・制約に効くかが無い）`)
    for (const c of listOf(u.covers)) if (!listOf(known).includes(c)) p.push(`${id}: 実在しない基準・制約: ${c}`)
    for (const f of listOf(u.repros)) if (listOf(u.pins).includes(f)) p.push(`${id}: repros と pins の両方に挙がっている: ${f}`)
  }
  for (const [f, o] of owned) for (const [g, q] of owned) if (g.startsWith(`${f}/`)) p.push(`${o} の ${f} は ${q} の ${g} の祖先（ファイルの下に path を置けない）`)
  const criteria = { pins: listOf(invariants), repros: listOf(repros) }
  for (const { key, kind, alone, missing } of PROOF_FILES) {
    for (const u of us) {
      const files = listOf(u[key])
      for (const f of files) {
        if (!listOf(u.tests).includes(f)) p.push(`${u.id}: ${key} が tests に無い: ${f}`)
        for (const v of us) if (listOf(v.test_uses).includes(f)) p.push(`${u.id}: ${key} の ${f} が ${v.id} の test_uses にある（${alone}は単独で流すため test_uses に置かない）`)
      }
      if (files.length && !listOf(u.covers).some((c) => criteria[key].includes(c))) p.push(`${u.id}: ${key} を持つが、${kind}の基準を covers に持たない`)
    }
    for (const c of criteria[key]) if (!us.some((u) => u.kind !== 'doc' && listOf(u.covers).includes(c) && listOf(u[key]).length)) p.push(missing(c))
  }
  return p
}
// ---------------- テストの設計のケースと分け方（test の references/design.md「テストの設計の契約」） ----------------
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const blank = (v) => typeof v !== 'string' || !v.trim()
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
// 数値として読める値の数。読めなければ null。
const numberOf = (v) => { const n = blank(v) ? NaN : Number(v); return Number.isFinite(n) ? n : null }

// 番号だけの ID に、ケースの意味（確かめる ID・条件・期待・性質）の hash を付ける。
export function caseId(c) {
  const p = c.property
  const of = {
    spec_ids: [...new Set(c.spec_ids.map(squash))].sort(),
    condition: squash(c.condition),
    expect: squash(c.expect),
    property: p ? { statement: squash(p.statement), range: squash(p.range), runs: p.runs, seed: squash(p.seed) } : null,
  }
  return `${c.id}-${contentHash(Buffer.from(canon(of))).slice(0, 6)}`
}

const RANGE_TYPES = ['integer', 'count', 'number']
function rangeProblems(r) {
  if (!plainObject(r)) return ['range が null でも object でもない']
  const p = []
  const known = RANGE_TYPES.includes(r.type)
  if (!known) p.push(`range の type が ${RANGE_TYPES.join('・')} のどれでもない: ${JSON.stringify(r.type)}`)
  const ends = [['min', r.min], ['max', r.max]].filter(([, v]) => v !== null)
  if (!ends.length) p.push('range の min・max が両方 null')
  const bad = ends.filter(([, v]) => typeof v !== 'number' || !Number.isFinite(v))
  for (const [k, v] of bad) p.push(`range の ${k} が数値でない: ${JSON.stringify(v)}`)
  if (!bad.length) {
    if (ends.length === 2 && r.min > r.max) p.push(`range の min が max より大きい: ${r.min} > ${r.max}`)
    if (known && r.type !== 'number') for (const [k, v] of ends) if (!Number.isInteger(v)) p.push(`range の ${k} が整数でない（type は ${r.type}）: ${v}`)
    if (r.type === 'count') for (const [k, v] of ends) if (v < 0) p.push(`range の ${k} が負（type は count）: ${v}`)
  }
  // 照合と同じ正規化で空になる quote は、どの出典にも一致してしまう。
  if (blank(r.quote) || !norm(r.quote)) p.push('range の quote が空')
  return p
}
function propertyProblems(x) {
  if (x === null) return []
  if (!plainObject(x)) return ['property が null でも object でもない']
  return [
    ...['statement', 'range', 'seed'].filter((k) => blank(x[k])).map((k) => `property の ${k} が空`),
    ...(Number.isInteger(x.runs) && x.runs >= 1 ? [] : [`property の runs が 1 以上の整数でない: ${JSON.stringify(x.runs)}`]),
  ]
}
// covers の 1 項を、最初の = で分け方の名前と値に分ける（値は = を含んでよい）。
const splitCover = (cv) => { const i = String(cv).indexOf('='); return i < 0 ? [String(cv), null] : [cv.slice(0, i), cv.slice(i + 1)] }

// 提出されたテストの設計（番号だけの ID）の分け方とケースの、形と、手 4 で実現できない組み合わせの問題。
export function caseFormProblems(units) {
  const p = []
  const us = listOf(units)
  const numbers = new Set()
  const switchedOf = switchedFilesOf(us)
  for (const u of us) {
    const covers = listOf(u.covers)
    const parts = new Map()
    listOf(u.partitions).forEach((pt, i) => {
      const at = `${u.id} の分け方 ${blank(pt.name) ? `partitions[${i}]` : pt.name}`
      if (blank(pt.name)) p.push(`${at}: name が空`)
      else if (parts.has(pt.name)) p.push(`${at}: name が単位の中で重複`)
      else parts.set(pt.name, pt)
      if (String(pt.name).includes('=')) p.push(`${at}: name が = を含む`)
      if (!covers.includes(pt.spec_id)) p.push(`${at}: spec_id が単位の covers に無い: ${pt.spec_id}`)
      const values = listOf(pt.values)
      const filled = values.filter((v) => !blank(v))
      if (values.length < 2) p.push(`${at}: values が 2 件未満`)
      if (filled.length < values.length) p.push(`${at}: values に空の値`)
      const same = filled.map((v) => (plainObject(pt.range) ? numberOf(v) ?? v : v))
      if (new Set(same).size < same.length) p.push(`${at}: values の重複: ${filled.filter((_, k) => same.indexOf(same[k]) !== k).join('、')}`)
      if (pt.range !== null) p.push(...rangeProblems(pt.range).map((x) => `${at}: ${x}`))
    })
    for (const c of listOf(u.cases)) {
      const at = `${u.id} のケース ${c.id}`
      if (/^TC-[1-9]\d*-[0-9a-f]{6}$/.test(c.id)) p.push(`${at}: 番号だけを書く。hash は \`design\` が付ける`)
      else if (!/^TC-[1-9]\d*$/.test(c.id)) p.push(`${at}: id が TC-<1 以上の整数> でない`)
      else if (numbers.has(c.id)) p.push(`${at}: 番号が重複（全ての単位を通して一意にする）`)
      numbers.add(c.id)
      for (const k of ['condition', 'expect']) if (blank(c[k])) p.push(`${at}: ${k} が空`)
      if (!['fail', 'pass'].includes(c.before)) p.push(`${at}: before が fail・pass のどちらでもない: ${c.before}`)
      const ids = listOf(c.spec_ids)
      if (!ids.length) p.push(`${at}: spec_ids が空`)
      for (const s of ids) if (!covers.includes(s)) p.push(`${at}: spec_ids が単位の covers に無い: ${s}`)
      for (const cv of listOf(c.covers)) {
        const [name, value] = splitCover(cv)
        const pt = parts.get(name)
        if (!pt || !listOf(pt.values).includes(value)) p.push(`${at}: covers が単位の分け方に無い: ${cv}`)
        else if (!ids.includes(pt.spec_id)) p.push(`${at}: covers の ${cv} の分け方の spec_id ${pt.spec_id} が spec_ids に無い`)
      }
      p.push(...propertyProblems(c.property).map((x) => `${at}: ${x}`))
    }
    // 正しいテストを書いても before を通れない組み合わせ（流すファイルは tests から test_uses を除いたもの）。
    const files = switchedOf(u)
    const cases = listOf(u.cases)
    const pinned = files.filter((f) => listOf(u.pins).includes(f))
    const has = (before) => cases.some((c) => c.before === before)
    if (!files.length) {
      if (cases.length || listOf(u.partitions).length) p.push(`${u.id}: 流すテストのファイルが無い単位（tests が全て test_uses にある）は cases・partitions を持てない`)
    } else if (!cases.length) p.push(`${u.id}: cases が空（流すテストのファイル ${files.join('、')} にケースが要る）`)
    else {
      if (pinned.length < files.length && !has('fail')) p.push(`${u.id}: 固定でないテストのファイルがあるのに before: fail のケースが無い`)
      if (pinned.length && !has('pass')) p.push(`${u.id}: 固定のファイル（pins）があるのに before: pass のケースが無い`)
      if (pinned.length === files.length && has('fail')) p.push(`${u.id}: 流すファイルが全て固定（pins）なのに before: fail のケースがある`)
    }
  }
  if (us.length && us.every((u) => !switchedOf(u).length)) p.push('実装の前に流すテストのファイルが無い（全ての tests がどれかの単位の test_uses にある）')
  return p
}

// 範囲から要る値のうち、values に無いもの。
function lackingValues({ type, min, max }, values) {
  const has = new Set(values.map(numberOf).filter((n) => n !== null))
  const exact = type === 'number' ? [min, max] : [min === null || (type === 'count' && min < 1) ? null : min - 1, min, max, max === null ? null : max + 1]
  const out = [...new Set(exact.filter((n) => n !== null))].filter((n) => !has.has(n)).map(String)
  if (type === 'integer' && ![...has].some((n) => !Number.isInteger(n))) out.push('整数でない値')
  if (type === 'number' && min !== null && ![...has].some((n) => n < min)) out.push(`${min} より小さい値`)
  if (type === 'number' && max !== null && ![...has].some((n) => n > max)) out.push(`${max} より大きい値`)
  return out
}
// 形の正しい設計を仕様に照らした網羅の欠け（loom の references/design.md の test_design）。specIds は specIdsOf の行、specTexts は path → 本文、goalTexts は id → text の Map。
export function caseCoverageProblems(units, { specIds, specTexts, goalTexts, designPath }) {
  const p = []
  const at = (claim) => p.push({ claim, path: designPath, quote: '' })
  const specs = new Set(specIds.map((s) => s.id))
  const tested = new Set(units.flatMap((u) => u.cases.flatMap((c) => c.spec_ids)))
  for (const s of specIds) if (!tested.has(s.id)) p.push({ claim: `仕様の ID ${s.id} にケースが無い`, path: s.path, quote: s.quote })
  for (const u of units) {
    // 仕様から ID が消えた後に design を流し直していない設計を止める。
    for (const id of new Set(u.covers)) if (!specs.has(id) && !goalTexts.has(id)) at(`${u.id}: covers の ${id} が今の仕様と goal に無い`)
    const covered = new Set(u.cases.flatMap((c) => c.covers))
    for (const pt of u.partitions) {
      const name = `${u.id} の分け方 ${pt.name}`
      if (pt.range) {
        const sources = specs.has(pt.spec_id) ? [...specTexts.values()] : goalTexts.has(pt.spec_id) ? [goalTexts.get(pt.spec_id)] : []
        if (!sources.some((t) => norm(t).includes(norm(pt.range.quote)))) at(`${name}: range の quote が ${pt.spec_id} の出典に無い`)
        const lacking = lackingValues(pt.range, pt.values)
        if (lacking.length) at(`${name}: 範囲から要る値が無い: ${lacking.join('、')}`)
      } else if (pt.values.filter((v) => numberOf(v) !== null).length >= 2) at(`${name}: 数値の分け方に range が無い`)
      for (const v of pt.values) if (!covered.has(`${pt.name}=${v}`)) at(`${u.id} の分け方の値 ${pt.name}=${v} をどのケースも覆わない`)
    }
  }
  return p
}
// 再現のファイルを持つ単位の、covers にある再現の基準の { id, text, symptom }。
export function unitRepros(goal, unit) {
  if (!goal || !unit || !listOf(unit.repros).length) return []
  const covers = listOf(unit.covers)
  return reproCriteria(goal).filter((c) => covers.includes(c.id)).map((c) => ({ id: c.id, text: c.text, symptom: c.symptom && c.symptom.text }))
}
// 数値の基準の共有の判定（#329。verify の references/design.md「数値の判定（#329）」）。引数だけを読み、投げない。
const numericRows = (status) => listOf(status && status.numeric).filter((r) => r && typeof r === 'object')
export const numericIds = (goal) => listOf(goal && goal.criteria).filter((c) => c && c.kind === 'numeric').map((c) => c.id)
// 失敗: 閾値を満たさないか、基準側より悪化した。numericAfterState と verify が同じ式を使う。
export const numericFailed = (row) => !!row && (row.threshold === 'failed' || row.verdict === 'regressed')
// --measure の goal に依らない形の検査（loom の init と verify の parseMeasure が共有する）。problems を返す。
export const NUMERIC_MIN_RUNS = 5
export const NUMERIC_MAX_RUNS = 30
export function numericMeasureProblems(raw) {
  if (!Array.isArray(raw) || !raw.length) return ['--measure は { criterion, argv, runs? } の空でない配列']
  const p = []
  raw.forEach((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) { p.push(`measure[${i}] が object でない`); return }
    const extra = Object.keys(m).filter((k) => !['criterion', 'argv', 'runs'].includes(k))
    if (extra.length) p.push(`measure[${i}] に知らない欄: ${extra.join(', ')}`)
    if (typeof m.criterion !== 'string' || !m.criterion) p.push(`measure[${i}].criterion が文字列でない`)
    if (!Array.isArray(m.argv) || !m.argv.length || !m.argv.every((s) => typeof s === 'string' && s.length)) p.push(`measure[${i}].argv が空でない文字列の配列でない`)
    const runs = m.runs === undefined ? NUMERIC_MIN_RUNS : m.runs
    if (!Number.isInteger(runs) || runs < NUMERIC_MIN_RUNS || runs > NUMERIC_MAX_RUNS) p.push(`measure[${i}].runs は ${NUMERIC_MIN_RUNS} 以上 ${NUMERIC_MAX_RUNS} 以下の整数: ${m.runs}`)
  })
  return p
}
// 合格: 吟味が sound、閾値が met、悪化でも判断不能でもない（verdict が null の create は閾値だけ）。
export const numericPasses = (row) => !!row && !!row.review && row.review.verdict === 'sound' && row.threshold === 'met' && row.verdict !== 'regressed' && row.verdict !== 'inconclusive'
// 設計の前の基準側: 今の goal の版の base の行が、判断不能でなければ sound、判断不能なら inconclusive、行が無ければ missing。
export function numericBaseState(goal, status) {
  const rows = new Map(numericRows(status).filter((r) => r.phase === 'base' && goal && r.key === goal.version).map((r) => [r.criterion, r]))
  const out = { sound: [], inconclusive: [], missing: [] }
  for (const id of numericIds(goal)) {
    const r = rows.get(id)
    if (!r) out.missing.push(id)
    else if (r.verdict === 'inconclusive') out.inconclusive.push({ id, reasons: listOf(r.reasons), review: r.review })
    else out.sound.push(id)
  }
  return out
}
// 実装の後: 今の実装の指紋の after の行を、失敗（閾値を満たさないか悪化）・判断不能・合格・行が無いに分ける。
export function numericAfterState(goal, status) {
  const key = status && status.impl_key
  const rows = new Map(numericRows(status).filter((r) => r.phase === 'after' && key && r.key === key).map((r) => [r.criterion, r]))
  // 基準側が判断不能のまま進めた基準は、比べの意味が無いので実装の後も判断不能のままにする。
  const baseBad = new Set(numericRows(status).filter((r) => r.phase === 'base' && goal && r.key === goal.version && r.verdict === 'inconclusive').map((r) => r.criterion))
  const out = { failed: [], inconclusive: [], passed: [], missing: [] }
  for (const id of numericIds(goal)) {
    const r = rows.get(id)
    if (!r) out.missing.push(id)
    else if (numericFailed(r)) out.failed.push({ id, row: r })
    else if (baseBad.has(id)) out.inconclusive.push({ id, reasons: ['base_inconclusive', ...listOf(r.reasons)], row: r })
    else if (numericPasses(r)) out.passed.push(id)
    else out.inconclusive.push({ id, reasons: listOf(r.reasons), row: r })
  }
  return out
}
export {
  LedgerError, contentHash, MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo, launchMismatches, unwrap, claimRow, sq, submitCmd, recordCall, closeCall,
  waveProgress, noProgress, hashFiles, outsideChanges, freshFile, snapshotFile, readInputs, workflowSource, pendingWorker,
  canon, norm, isRel, fenceMask, quoteProblem, QUOTE_MIN, QUOTE_RULE, quoteFound, goalQuotes, CRITERION_KINDS, REQUEST_ROLES, GOAL_JUDGMENT_FIELDS, GOAL_INPUT_KEYS, TEST_DESIGN_SOURCES, UNCERTAINTY, CORE_INSTALL, assertProcessOk, crateTargetDir, resolveCoreBin, resolveCrateBin,
  advice, adviceOf, adviceProblems, attemptsAdvice, noAdvice, reworkLimitAdvice, roleAdvice,
  BOUNDARY_MARK, isBoundaryTest, boundaryRulesOf, boundaryProblems, mergeBoundaryRules, boundaryTestOf, runTest,
}

// export の分類。静的な検査は書き込みの口（bind）・読み出しの口（read）・種類の定数（kinds）の名前をここから取る。
export const SURFACE = Object.freeze({
  bind: Object.freeze(['openLedger', 'openWorkspace', 'readLatestOwn']),
  read: Object.freeze(['readContract', 'listContracts', 'readAttached', 'readLog', 'readFindings', 'readFmRuns', 'readTodo', 'readRun', 'listRuns', 'scanRuns', 'readParentRef', 'readSelfRun', 'runsParent', 'runRepoOf', 'inputTexts']),
  kinds: Object.freeze(['KIND']),
  pure: Object.freeze([
    'goalVerified', 'goalSourceChanges', 'layerQuoteProblem', 'probeQueryKinds', 'pinSets', 'switchedTestFiles', 'invariantIds', 'unitInvariants', 'reproIds', 'numericIds', 'numericPasses', 'numericFailed', 'numericMeasureProblems', 'NUMERIC_MIN_RUNS', 'NUMERIC_MAX_RUNS', 'numericBaseState', 'numericAfterState', 'reproSets', 'unitRepros', 'TEST_DESIGN_SOURCES', 'testDesigned', 'stageReadsTestDesign', 'testDesignAsDesign', 'assignTests', 'coverIds', 'SPEC_ID', 'specIdsOf', 'TRACE_KINDS', 'specDeclaration', 'markedSpecIdsOf', 'isPrdPlan', 'repoDocOf', 'NO_FLOW', 'decisionsDigest', 'BOUNDARY_MARK', 'isBoundaryTest', 'boundaryRulesOf', 'boundaryProblems', 'mergeBoundaryRules', 'boundaryTestOf', 'runTest', 'unitFileProblems', 'caseId', 'caseFormProblems', 'caseCoverageProblems', 'LedgerError', 'contentHash', 'MAX_ATTEMPTS', 'UNIT_MAX_BYTES', 'addEvent', 'lineOf', 'packUnitsTo',
    'launchMismatches', 'unwrap', 'claimRow', 'sq', 'submitCmd', 'recordCall', 'closeCall', 'waveProgress', 'noProgress',
    'hashFiles', 'outsideChanges', 'freshFile', 'snapshotFile', 'readInputs', 'workflowSource', 'pendingWorker',
    'canon', 'norm', 'isRel', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE', 'quoteFound', 'goalQuotes', 'CRITERION_KINDS', 'REQUEST_ROLES', 'GOAL_JUDGMENT_FIELDS', 'GOAL_INPUT_KEYS', 'UNCERTAINTY', 'CORE_INSTALL', 'assertProcessOk', 'crateTargetDir', 'resolveCoreBin', 'resolveCrateBin',
    'PREVENT_LEVELS', 'preventionProblems',
    'advice', 'noAdvice', 'adviceProblems', 'adviceOf', 'attemptsAdvice', 'reworkLimitAdvice', 'roleAdvice',
    'STAGE_IDS', 'STAGE_RANK', 'LAYER_IDS', 'LAYER_STAGE', 'STAGE_LAYERS', 'STAGE_DOC_KIND', 'FINDING_SEVERITIES', 'TODO_STATES', 'UNIT_ID', 'LOOM_CHECKS', 'VERIFY_CHECKS',
    'stageEntry', 'stageResets', 'stageRounds', 'openFindings', 'reordersSince', 'afterRound', 'findingsFile', 'followupsFile', 'beforeFile', 'afterFile', 'findingKey', 'boardProblems',
    'childAttempt', 'checkRunRow', 'unsettledOf', 'openHandsOf', 'childRowsOf', 'runTransition', 'failureClass', 'reopenGroundOf', 'RUN_ROW_KINDS', 'RUN_ROW_CLASSES', 'RUN_END_STATES', 'RUN_POLICIES', 'RUN_REQUESTS', 'RECORD_RULES',
  ]),
})
