// ledger の公開 API（references/api.md「公開 API」）。兄弟のスキルが import してよいのはこの file だけで、名前つきの静的な import で読む。
// export は SURFACE の 4 つの類（bind・read・kinds・pure）のどれか 1 つに入る。
import { LedgerError, checkRel, makeStore, readLatestOwn } from './store.mjs'
import {
  MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, claim, claimRow, closeCall, freshFile, hashFiles, ingest, launchMismatches, lineOf, noProgress,
  outsideChanges, packUnitsTo, query, recordCall, sq, submit, submitCmd, unwrap, waveProgress, workflowSource,
} from './calls.mjs'
import { CRITERION_KINDS, KIND, checkContract, entryFor, listContracts, readContract } from './contracts.mjs'
import { readLog, retractLog, writeLog } from './log.mjs'
import { AUDIT_LAYERS, LAYER_MAP, QUOTE_MIN, QUOTE_RULE, ROUTE_LAYERS, canon, fenceMask, norm, quoteProblem } from './canon.mjs'

// 持ち主（metaUrl から導く）の置き場に結んだ手がかり。持ち主の名前と置き場の path は出さない。
export function openLedger(metaUrl, stateDir, opts = {}) {
  const S = makeStore(metaUrl, stateDir, opts)
  const now = opts.now === undefined ? Date.now : opts.now
  if (typeof now !== 'function') throw new LedgerError('opts.now が関数でない')
  const outFile = (file) => {
    const e = entryFor(S.owner, file)
    checkRel(file)
    return e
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
    writeContract: (file, data) => {
      const e = outFile(file)
      checkContract(e, data, `契約ファイル ${file}`)
      S.writeOut(file, JSON.stringify(data, null, 1))
    },
    removeContract: (file) => { outFile(file); S.removeOut(file) },
    log: (entry) => writeLog(S, now, entry),
    retract: (seq, reason) => retractLog(S, now, seq, reason),
  })
}

export { readContract, listContracts, readLog, readLatestOwn, KIND }
export const goalVerified = (goal, status) => !!goal && status?.stopped?.stop === 'complete' && status.verified_goal_version === goal.version
export {
  LedgerError, MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo, launchMismatches, unwrap, claimRow, sq, submitCmd, recordCall, closeCall,
  waveProgress, noProgress, hashFiles, outsideChanges, freshFile, workflowSource,
  canon, norm, fenceMask, quoteProblem, QUOTE_MIN, QUOTE_RULE, AUDIT_LAYERS, ROUTE_LAYERS, LAYER_MAP, CRITERION_KINDS,
}

// export の分類。静的な検査は書き込みの口（bind）・読み出しの口（read）・種類の定数（kinds）の名前をここから取る。
export const SURFACE = Object.freeze({
  bind: Object.freeze(['openLedger', 'readLatestOwn']),
  read: Object.freeze(['readContract', 'listContracts', 'readLog']),
  kinds: Object.freeze(['KIND']),
  pure: Object.freeze([
    'goalVerified', 'LedgerError', 'MAX_ATTEMPTS', 'UNIT_MAX_BYTES', 'addEvent', 'lineOf', 'packUnitsTo',
    'launchMismatches', 'unwrap', 'claimRow', 'sq', 'submitCmd', 'recordCall', 'closeCall', 'waveProgress', 'noProgress',
    'hashFiles', 'outsideChanges', 'freshFile', 'workflowSource',
    'canon', 'norm', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE', 'AUDIT_LAYERS', 'ROUTE_LAYERS', 'LAYER_MAP', 'CRITERION_KINDS',
  ]),
})
