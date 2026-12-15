// ledger の公開 API（references/api.md「公開 API」）。兄弟のスキルが import してよいのはこの file だけで、名前つきの静的な import で読む。
// export は SURFACE の 4 つの類（bind・read・kinds・pure）のどれか 1 つに入る。
import { makeWorkspace } from './workspace.mjs'
import { LedgerError, checkRel, contentHash, makeStore, readLatestOwn } from './store.mjs'
import {
  MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, claim, claimRow, closeCall, freshFile, hashFiles, ingest, launchMismatches, lineOf, noProgress,
  outsideChanges, packUnitsTo, query, recordCall, sq, submit, submitCmd, unwrap, waveProgress, workflowSource, pendingWorker,
} from './calls.mjs'
import {
  advice, adviceOf, attemptsAdvice, adviceProblems, noAdvice, reworkLimitAdvice, roleAdvice, CRITERION_KINDS, GH_REPO_RE, PREVENTION_FIELDS, UNCERTAINTY, KIND, TODO_STATES, UNIT_ID,
  attachedEntry, checkContract, checkName, checkSequence, entryFor, listContracts, placement, probeQueryKinds, readAttached, readContract, readFindings, readTodo,
  FINDING_CHECKS, NUMERIC_MAX_RUNS, NUMERIC_MIN_RUNS, PART_METHOD, numericMeasureProblems, specIds,
} from './contracts.mjs'
import { decide, readLog, retractLog, writeLog } from './log.mjs'
import { AUDIT_LAYERS, FINDING_SEVERITIES, LAYER_IDS, LAYER_MAP, LAYER_STAGE, PREVENT_LEVELS, QUOTE_MIN, QUOTE_RULE, ROUTE_LAYERS, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, canon, fenceMask, norm, quoteProblem } from './canon.mjs'
import { afterRound, boardProblems, findingKey, findingsFile, openFindings, reorderCount, stageEntry, stageRounds } from './board.mjs'

// 持ち主（metaUrl から導く）の置き場に結んだ手がかり。持ち主の名前と置き場の path は出さない。opts.stage を渡すと、その段の置き場に結ぶ。
export function openLedger(metaUrl, stateDir, opts = {}) {
  const S = makeStore(metaUrl, stateDir, opts)
  const now = opts.now === undefined ? Date.now : opts.now
  if (typeof now !== 'function') throw new LedgerError('opts.now が関数でない')
  const outFile = (file) => {
    const e = entryFor(S.owner, file)
    checkRel(file)
    placement(e, S.stage)
    return e
  }
  const writeContract = (file, data) => {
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
  }
  return Object.freeze({
    withLock: (fn, o) => S.withLock(fn, o),
    init: (L) => S.init(L),
    load: (validate) => S.load(validate),
    loadOrNull: (validate) => S.loadOrNull(validate),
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
    writeLauncher: (cliPath, name) => S.writeLauncher(cliPath, name),
    resultPath: (call, worker, taskId) => S.resultPath(call, worker, taskId),
    addHint: (text) => S.addHint(text),
    hints: () => S.hints(),
    ingest: (args, hooks) => ingest(S, args || {}, hooks),
    claim: (argv, hooks) => claim(S, argv, hooks),
    query: (argv, hooks) => query(S, argv, hooks),
    submit: (argv, hooks) => submit(S, argv, hooks),
    // 添付（references/api.md「添付」）: 添付を先に書き、契約は添付の指紋を照らしてから書く。
    attach: (name, text) => {
      const e = attachedEntry(S.owner)
      if (!e) throw new LedgerError(`添付を持たない持ち主: ${S.owner}`)
      placement(e, S.stage)
      if (typeof text !== 'string') throw new LedgerError('添付の中身が文字列でない')
      return { name, hash: S.attachOut(name, text) }
    },
    writeContract,
    // 段の流れの指摘の記録（references/api.md「指摘の記録を書く口」）。欄は driver が振った呼び出しの項と今の todo から導き、書き手に渡させない。
    writeFindings: ({ call, method, findings } = {}) => {
      if (S.stage === undefined) throw new LedgerError('writeFindings は段に結んだ手がかりだけが呼べる')
      const todo = readTodo(S.state)
      if (!todo) throw new LedgerError('todo が無いので指摘の記録を書かない')
      const run = readContract(S.state, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
      if (!run) throw new LedgerError(`run ${todo.run} の LOOM_RUN が無いので指摘の記録を書かない`)
      const c = run.calls.find((x) => x.id === call)
      // driver が頼んでいない記録を書かせない。
      if (!c) throw new LedgerError(`呼び出し ${call} が run ${todo.run} の LOOM_RUN.calls に無い`)
      if (c.stage !== S.stage) throw new LedgerError(`呼び出し ${call} は段 ${c.stage} の項で、手がかりの段 ${S.stage} のものでない`)
      if (!Object.hasOwn(PART_METHOD, c.part)) throw new LedgerError(`呼び出し ${call} の部分 ${c.part} は記録を書く部分でない`)
      if (method !== PART_METHOD[c.part]) throw new LedgerError(`呼び出し ${call} の部分 ${c.part} の記録の method は ${PART_METHOD[c.part]}: ${method}`)
      if (!Array.isArray(findings)) throw new LedgerError('findings が配列でない')
      const data = {
        schema: 1, run: todo.run, entry: c.entry, round: c.round, hand: c.hand, check: c.check, method, call,
        findings: findings.map((f, i) => ({ ...f, id: `F${i + 1}` })),
      }
      writeContract(findingsFile(data), data)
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

export { readContract, listContracts, readAttached, readLog, readFindings, readTodo, readLatestOwn, KIND, probeQueryKinds }
// 段・層・todo・指摘の語彙と導出（references/api.md「段・層・todo・指摘（P1）」）。
export { STAGE_IDS, STAGE_RANK, LAYER_IDS, LAYER_STAGE, STAGE_LAYERS, FINDING_SEVERITIES, TODO_STATES, UNIT_ID, stageEntry, stageRounds, openFindings, reorderCount, afterRound, findingsFile, findingKey, boardProblems }
export const goalVerified = (goal, status) => !!goal && status?.stopped?.stop === 'complete' && status.verified_goal_version === goal.version
// 振る舞いの固定の共有の判定（#327。test の references/design.md「共有の判定（ledger の pure）」）。引数だけを読み、投げない。
const listOf = (a) => (Array.isArray(a) ? a : [])
// TEST_DESIGN の files のうち role のファイルの path（段の流れでは固定・再現のファイルは TEST_DESIGN が持つ）。
const rolePaths = (testDesign, role) => listOf(testDesign && testDesign.files).filter((f) => f && f.role === role).map((f) => f.path)
// 設計の契約の units と TEST_DESIGN から、固定のファイルの和（pins）と、T が空でなく全て pins にある単位の id（pin_only）。
export function pinSets(units, testDesign = null) {
  const us = listOf(units).filter((u) => u && typeof u === 'object')
  const uses = new Set(us.flatMap((u) => listOf(u.test_uses)))
  const pins = [...new Set([...us.flatMap((u) => listOf(u.pins)), ...rolePaths(testDesign, 'pin')])].sort()
  const pinSet = new Set(pins)
  const pin_only = us.filter((u) => {
    const T = listOf(u.tests).filter((f) => !uses.has(f))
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
// 再現の基準を、症状が起きた・起きなかった・今の goal の版の行が無いに分ける。
export function symptomState(goal, verifyStatus) {
  const rows = new Map(symptomRows(goal, verifyStatus).map((r) => [r.criterion, r.verdict]))
  const out = { reproduced: [], unreproduced: [], missing: [] }
  for (const c of reproCriteria(goal)) {
    const v = rows.get(c.id)
    if (v === undefined) out.missing.push(c.id)
    else (v === 'reproduced' ? out.reproduced : out.unreproduced).push(c.id)
  }
  return out
}
// 設計の契約の units と TEST_DESIGN の、再現のファイル（repros）の和。
export const reproSets = (units, testDesign = null) => ({
  repros: [...new Set([...listOf(units).filter((u) => u && typeof u === 'object').flatMap((u) => listOf(u.repros)), ...rolePaths(testDesign, 'repro')])].sort(),
})
// 再現のファイルを持つ単位の、covers にある再現の基準の { id, text, symptom }。
export function unitRepros(goal, unit) {
  if (!goal || !unit || !listOf(unit.repros).length) return []
  const covers = listOf(unit.covers)
  return reproCriteria(goal).filter((c) => covers.includes(c.id)).map((c) => ({ id: c.id, text: c.text, symptom: c.symptom && c.symptom.text }))
}
// 数値の基準の共有の判定（#329。verify の references/design.md「数値の判定（#329）」）。引数だけを読み、投げない。
const numericRows = (status) => listOf(status && status.numeric).filter((r) => r && typeof r === 'object')
export const numericIds = (goal) => listOf(goal && goal.criteria).filter((c) => c && c.kind === 'numeric').map((c) => c.id)
// 失敗: 閾値を満たさないか、基準側より悪化した。loom の関門・numericAfterState・verify の出来事が同じ式を使う。
export const numericFailed = (row) => !!row && (row.threshold === 'failed' || row.verdict === 'regressed')
export { NUMERIC_MIN_RUNS, NUMERIC_MAX_RUNS, numericMeasureProblems }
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
// 実装の指紋（docs/design/loom-p2-stage-driver.md「子の入力の前提」）。verify の impl_key と loom の手 4 の照らすものの指紋が同じ式を使う。
export const implKey = ({ design_version, files }) => contentHash(Buffer.from(canon({ design_version, files })))

// 受理の判定（loom の references/design.md「受理の判定（classifyFindings）」）。audit の確定の指摘を、claim_kind・evidence_level と verify の再現の結果から
// required（必須の欠陥）・needsRepro（再現待ち）・unverified（未実証）・refuted（解消）に分ける。loom の mode の流れと段の流れ、audit の record が同じ 1 つを使う。
export function classifyFindings(auditStatus, verifyStatus = null) {
  const confirmed = listOf(auditStatus && auditStatus.findings && auditStatus.findings.confirmed)
  const reproMap = new Map(listOf(verifyStatus && verifyStatus.repro).map((r) => [r.finding_id, r]))
  const required = []
  const needsRepro = []
  const unverified = []
  const refuted = []
  for (const f of confirmed) {
    if (f.claim_kind === 'doc_mismatch') {
      if (f.evidence_level >= 2) required.push(f)
      else unverified.push(f)
      continue
    }
    const r = reproMap.get(f.id)
    if (r) {
      if (r.verdict === 'reproduced') required.push({ ...f, evidence_level: r.evidence_level })
      else if (r.verdict === 'not_reproduced') refuted.push(f)
      else unverified.push({ ...f, evidence_level: r.evidence_level })
      continue
    }
    if (f.evidence_level >= 4 && !f.unverified) required.push(f)
    else {
      needsRepro.push(f)
      unverified.push(f)
    }
  }
  return { required, needsRepro, unverified, refuted }
}

export { FINDING_CHECKS, specIds }
export {
  LedgerError, contentHash, MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo, launchMismatches, unwrap, claimRow, sq, submitCmd, recordCall, closeCall,
  waveProgress, noProgress, hashFiles, outsideChanges, freshFile, workflowSource, pendingWorker,
  canon, norm, fenceMask, quoteProblem, QUOTE_MIN, QUOTE_RULE, AUDIT_LAYERS, ROUTE_LAYERS, LAYER_MAP, CRITERION_KINDS, GH_REPO_RE, UNCERTAINTY,
  advice, adviceOf, adviceProblems, attemptsAdvice, noAdvice, reworkLimitAdvice, roleAdvice,
}

// export の分類。静的な検査は書き込みの口（bind）・読み出しの口（read）・種類の定数（kinds）の名前をここから取る。
export const SURFACE = Object.freeze({
  bind: Object.freeze(['openLedger', 'openWorkspace', 'readLatestOwn']),
  read: Object.freeze(['readContract', 'listContracts', 'readAttached', 'readLog', 'readFindings', 'readTodo']),
  kinds: Object.freeze(['KIND']),
  pure: Object.freeze([
    'goalVerified', 'probeQueryKinds', 'pinSets', 'invariantIds', 'unitInvariants', 'reproIds', 'symptomState', 'numericIds', 'numericPasses', 'numericFailed', 'numericMeasureProblems', 'NUMERIC_MIN_RUNS', 'NUMERIC_MAX_RUNS', 'numericBaseState', 'numericAfterState', 'reproSets', 'unitRepros', 'LedgerError', 'contentHash', 'MAX_ATTEMPTS', 'UNIT_MAX_BYTES', 'addEvent', 'lineOf', 'packUnitsTo',
    'launchMismatches', 'unwrap', 'claimRow', 'sq', 'submitCmd', 'recordCall', 'closeCall', 'waveProgress', 'noProgress',
    'hashFiles', 'outsideChanges', 'freshFile', 'workflowSource', 'pendingWorker',
    'canon', 'norm', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE', 'AUDIT_LAYERS', 'ROUTE_LAYERS', 'LAYER_MAP', 'CRITERION_KINDS', 'GH_REPO_RE', 'UNCERTAINTY',
    'PREVENT_LEVELS', 'preventionProblems',
    'advice', 'noAdvice', 'adviceProblems', 'adviceOf', 'attemptsAdvice', 'reworkLimitAdvice', 'roleAdvice',
    'STAGE_IDS', 'STAGE_RANK', 'LAYER_IDS', 'LAYER_STAGE', 'STAGE_LAYERS', 'FINDING_SEVERITIES', 'TODO_STATES', 'UNIT_ID',
    'stageEntry', 'stageRounds', 'openFindings', 'reorderCount', 'afterRound', 'findingsFile', 'findingKey', 'boardProblems',
    'FINDING_CHECKS', 'specIds', 'implKey', 'classifyFindings',
  ]),
})
