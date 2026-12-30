// 同じ run を、通常の口（next・record-hand）と外部の口（single-hand の begin・record）の両方で、同じ固定の応答で流して比べる道具（Issue #531）。
// 応答 work(s, h, ctx) は手の外の仕事（子の CLI・役の提出・検査の記録）をして、確定に渡す引数を返す。どちらの口でも同じ work を呼ぶ。
// 跡（trace）は口に依らない記録だけから作る: runlog の手の開始と確定、台帳の指摘の記録、todo、停止。
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { readFindings, readSelfRun, readTodo } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { HEAVY_SEVERITIES } from '../../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { main } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { handArgs } from './loom-run.mjs'
import { cli } from './loom-single-hand.mjs'

export const MAKER = 'maker-a'
export const CHECKER = 'checker-b'
const actorFor = (hand) => (hand === 2 || hand === 4 ? CHECKER : MAKER)
// work がこれを返したら、子が問いで止まっている（呼び手は止まりを読み、answer で答えてから同じ手を続ける）。
export const QUESTION = Symbol('question')
// 外部の口だけが持つ runlog の印。通常の口の runlog に漏れていないことを見る。
export const SINGLE_REFS = ['single:', 'actor:', 'payload:', 'single-result:']

const at = (h) => ({ stage: h.stage, entry: h.entry, round: h.round, hand: h.hand, subkind: h.subkind })

// 通常の口。next が返す手に work をして record-hand で確定する。beforeHand(s, h) は口に固有の手前の作業（文書の段の保存など）。
// onHand(s, h, { next }) は手の開始の後・仕事の前に呼ぶ（版の変更などを差し込む）。until(h) が真の手に着いたら、開始せずに止める。
// 問いでは next の停止を記録し、answer の後の next が同じ手を返せば record-hand で、確定済みなら次の手として続ける。
export async function standalone(s, work, { findingsOf = () => [], answer, beforeHand = () => {}, onHand = () => {}, until = () => false, limit = 80 } = {}) {
  const log = { calls: { next: 0, record: 0 }, questions: [] }
  const next = () => { log.calls.next += 1; const r = main(['next', '--state', s.state]); assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
  const record = (h, args) => { log.calls.record += 1; const r = main([...handArgs(s, h), ...args]); assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
  let h = next()
  for (let i = 0; i < limit; i++) {
    if (h.stop) return { end: h, log }
    if (h.action === 'round_end') { h = next(); continue }
    assert.equal(h.action, 'hand', JSON.stringify(h))
    if (until(h)) return { end: h, log }
    beforeHand(s, h)
    await onHand(s, h, { next })
    let args = await work(s, h, { findings: findingsOf(h) })
    if (args === QUESTION) {
      const stop = next()
      log.questions.push({ ...at(h), stop: stop.stop, halted_skill: stop.halted_skill, questions: (stop.questions || []).length })
      args = await answer(s, h)
      const again = next()
      if (again.subject !== h.subject || again.stage !== h.stage) { h = again; continue }
    }
    record(h, args)
    h = next()
  }
  return assert.fail(`${limit} 手で停止しない`)
}

// 外部の口。本物の CLI を毎回別のプロセスで流す（台帳と runlog だけが手の状態を運ぶ）。位置を next --advance-only で知り、その手を single-hand begin で開始し、work をして record する。
// 担い手は作る手と検査の手で分ける。保存の待ち（needs_finalize）は finalize してから begin し直す。
// onBegin(s, b, { record, resume }) は begin の後・仕事の前に呼ぶ。until は standalone と同じ。
export async function external(s, work, { findingsOf = () => [], answer, onBegin = () => {}, until = () => false, limit = 80 } = {}) {
  const log = { calls: { advance: 0, begin: 0, record: 0, resume: 0, finalize: 0 }, questions: [], refused: [], classes: [] }
  const call = (name, ...argv) => { log.calls[name] += 1; return cli(...argv) }
  const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r.output)); return r.output }
  const lastPassed = () => readTodo(s.state).items.findLast((i) => i.state === 'passed').stage
  for (let i = 0; i < limit; i++) {
    const pos = ok(call('advance', 'next', '--state', s.state, '--advance-only'))
    if (pos.stop) return { end: pos, log }
    assert.equal(pos.action, 'advanced', JSON.stringify(pos))
    if (until(pos)) return { end: pos, log }
    const begin = () => call('begin', 'single-hand', 'begin', '--state', s.state, '--actor', actorFor(pos.hand), '--stage', pos.stage, '--hand', String(pos.hand), '--subkind', pos.subkind)
    let r = begin()
    if (r.code === 2 && r.output.reason === 'needs_finalize') {
      log.refused.push({ reason: 'needs_finalize', stage: pos.stage })
      ok(call('finalize', 'single-hand', 'finalize', '--state', s.state, '--stage', lastPassed()))
      r = begin()
    }
    const b = ok(r)
    assert.equal(b.action, 'hand', JSON.stringify(b))
    const record = (args) => call('record', 'single-hand', 'record', '--state', s.state, '--session', b.session, '--actor', b.actor, ...args)
    const resume = () => call('resume', 'single-hand', 'resume', '--state', s.state, '--session', b.session)
    await onBegin(s, b, { record, resume })
    let args = await work(s, b, { findings: findingsOf(b) })
    if (args === QUESTION) {
      const q = ok(record([]))
      log.questions.push({ ...at(b), class: q.class, halted_skill: q.halted_skill, questions: (q.questions || []).length })
      args = await answer(s, b)
    }
    const rec = ok(record(args))
    log.classes.push({ ...at(b), check: b.check ?? null, class: rec.class })
  }
  return assert.fail(`${limit} 手で停止しない`)
}

const HAND = /^e\d+:hand\d/
// 手の開始の行。until で止めた手（通常の口の next は返すときに開始の行を書き、外部の口の advance-only は書かない）は比べない。
function handStarts(rows, end) {
  const cut = end && end.action === 'hand' ? end : null
  return rows.filter((r) => r.kind === 'start' && HAND.test(r.subject) && !String(r.attempt).includes('/')
    && !(cut && r.stage === cut.stage && r.round === cut.round && r.subject === cut.subject))
}
// 口に依らない跡。dir（一時の置き場）は <dir> に置き換える。
export function trace(s, end) {
  const rows = readSelfRun(s.state, 'loom').run.rows
  const hands = handStarts(rows, end)
  const settled = rows.filter((r) => r.kind === 'settle' && HAND.test(r.subject) && !String(r.attempt).includes('/'))
  const visits = []
  for (const r of hands) {
    const v = `${r.stage}:${r.subject.split(':')[0]}:r${r.round}`
    if (visits.at(-1) !== v) visits.push(v)
  }
  const rounds = {}
  for (const r of hands) rounds[r.stage] = Math.max(rounds[r.stage] ?? 0, r.round)
  const verdicts = readFindings(s.state).map(({ stage, data }) => ({
    at: `${stage}:e${data.entry}:r${data.round}:h${data.hand}:${data.check}`,
    findings: data.findings.map((f) => ({ layer: f.layer ?? null, severity: f.severity, claim: f.claim })),
  }))
  const todo = readTodo(s.state)
  // until で止めた手の段は、通常の口の next だけが開始済みにする。その段の手を比べないので、段の状態も始める前（pending）として比べる。
  const cut = end.action === 'hand' && !hands.some((r) => r.stage === end.stage) ? end.stage : null
  const stateOf = (x) => (x.stage === cut && x.state === 'in_progress' ? 'pending' : x.state)
  // 検査の証拠: 書き手（verify・audit）が段ごとに置いた記録のファイル。
  const evidence = ['verify', 'audit'].flatMap((owner) => {
    const root = path.join(s.state, 'out', owner, 'stages')
    return existsSync(root) ? readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => `${owner}/${f}`) : []
  }).sort()
  const out = {
    hands: hands.map((r) => r.attempt),
    // next の自動確定（子の complete を読んで確定する。行の状態は complete）と、record での確定（settled）は同じ確定として数える。
    settled: settled.map((r) => `${r.attempt}=${r.state === 'complete' ? 'settled' : r.state}`),
    evidence,
    visits,
    rounds,
    verdicts,
    todo: { items: todo.items.map((x) => `${x.stage}=${stateOf(x)}`), reorders: todo.reorders },
    stop: end.stop ?? null,
    reasons: end.reasons ?? null,
    report: end.report ? { headline: end.report.headline ?? null, findings: end.report.review ? end.report.review.findings : null } : null,
  }
  return JSON.parse(JSON.stringify(out).replaceAll(s.dir, '<dir>'))
}

// 起動の数: 手の開始の行（同じ手の開始し直しも数える）、異なる手の数（確定した手の開き直しが付ける連番 #N は同じ手とみなす）、子の役の起動の合計（停止の agents_total）。
export function launches(s, end) {
  const starts = handStarts(readSelfRun(s.state, 'loom').run.rows, end)
  return { hand_starts: starts.length, hands: new Set(starts.map((r) => `${r.stage}:${r.round}:${r.subject.replace(/#\d+$/, '')}`)).size, agents_total: end.agents_total ?? null }
}

// 指摘の記録（trace の verdicts）と、外部の口が record で返した class（log.classes）が合わない手。空なら一致。
// block か high の指摘を記録した手だけが counterexample を、それ以外の手は ok を返す。どの手にも対応しない重い指摘も返す。
export function classMismatches(verdicts, classes) {
  const heavy = new Set(verdicts.filter((v) => v.findings.some((f) => HEAVY_SEVERITIES.includes(f.severity))).map((v) => v.at))
  const seen = classes.map((c) => ({ at: `${c.stage}:e${c.entry}:r${c.round}:h${c.hand}:${c.check}`, class: c.class }))
  return [
    ...seen.filter((c) => c.class !== (heavy.has(c.at) ? 'counterexample' : 'ok')),
    ...[...heavy].filter((at) => !seen.some((c) => c.at === at)).map((at) => ({ at, class: null })),
  ]
}

// runlog の行のうち、外部の口だけの印を持つもの。
export const singleRefRows = (s) => readSelfRun(s.state, 'loom').run.rows.filter((r) => (r.refs || []).some((ref) => SINGLE_REFS.some((p) => String(ref).startsWith(p))))

// 2 つの跡の食い違い（必須の判定・周・差し戻し先・todo・停止）を、欄ごとに返す。空なら一致。
export function differences(a, b) {
  return Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => ({ key: k, standalone: a[k], external: b[k] }))
}
