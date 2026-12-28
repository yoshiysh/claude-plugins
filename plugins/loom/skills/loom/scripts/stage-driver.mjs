// 共通の段 driver の純関数群（docs/design/loom-playbook.md「共通の段」「利用者へ返すとき」「todo の展開」「差し戻し」）。
// ファイル I/O は持たない。段ごとの分岐を持たず、STAGE_SPECS[stage] の data 駆動で 4 手を回す。
import { createHash } from 'node:crypto'
import {
  FINDING_SEVERITIES, LAYER_STAGE, STAGE_LAYERS, VERIFY_CHECKS,
  afterRound, boardProblems, findingKey, openFindings, reordersSince, stageEntry, stageResets,
} from '../../ledger/scripts/api.mjs'
import { childHalt, childStatus, haltStop } from './loom-core.mjs'
import {
  HEAVY_SEVERITIES, MAX_REORDERS_PER_MEANS, MAX_STAGE_ROUNDS, PLAYBOOKS, STAGE_SPECS,
  playbookById, requiredStagesForGoal, validatePlaybooks,
} from './playbooks.mjs'

const arr = (x) => (Array.isArray(x) ? x : [])

// ---------------- todo の展開と機械検査 ----------------

// --skip の値 <stage>:<reason> を分ける。段の名前が無い形は null（reason の空は expandTodo が断る）。
export function parseSkip(raw) {
  const at = raw.indexOf(':')
  return at < 1 ? null : { stage: raw.slice(0, at), reason: raw.slice(at + 1) }
}

export function expandTodo({
  playbookId,
  goal,
  skips = [],
  existingArtifacts = [],
  run = 1,
  playbooks = PLAYBOOKS,
  stageSpecs = STAGE_SPECS,
}) {
  const problems = [...validatePlaybooks(playbooks, stageSpecs)]
  const pb = playbookById(playbookId, playbooks)
  if (!pb) {
    problems.push(`未知の playbook: ${playbookId}`)
    return { ok: false, problems }
  }
  if (!Number.isInteger(run) || run < 1) problems.push(`run は 1 以上の整数: ${run}`)
  if (!Array.isArray(skips)) {
    problems.push('skips が配列でない')
    return { ok: false, problems }
  }

  const skipMap = new Map()
  for (const s of skips) {
    if (!s || typeof s !== 'object') { problems.push('skips の要素が object でない'); continue }
    if (!pb.stages.includes(s.stage)) problems.push(`playbook ${playbookId} に無い段を外そうとした: ${s.stage}`)
    if (skipMap.has(s.stage)) problems.push(`外す段の指定が重複している: ${s.stage}`)
    if (stageSpecs[s.stage]?.verifyOnly) problems.push(`確かめるだけの段は外せない: ${s.stage}`)
    if (typeof s.reason !== 'string' || !s.reason.trim()) problems.push(`外す段 ${s.stage} の理由（reason）が空`)
    else skipMap.set(s.stage, s.reason.trim())
  }

  // 基準の種類が要る段の保護（段の data から導く）
  const required = requiredStagesForGoal(goal, stageSpecs)
  for (const [stage, criteria] of required.entries()) {
    if (skipMap.has(stage)) {
      const desc = criteria.map((c) => `${c.id}(${c.kind})`).join('・')
      problems.push(`段 ${stage} は基準 ${desc} が必要とするため外せない`)
    }
  }

  // goal からの連鎖に入る段（照らす先を持つ段）を全て外すと、goal を満たす成果が無い。
  const makers = pb.stages.filter((stage) => !stageSpecs[stage]?.verifyOnly && arr(stageSpecs[stage]?.basis).length)
  if (makers.length && makers.every((stage) => skipMap.has(stage))) problems.push(`goal を満たす成果を作る段（${makers.join('・')}）を全て外すことはできない`)

  // 照らす先の存在検査
  const available = new Set(['goal', ...arr(existingArtifacts)])
  const omittedBasis = []
  for (const stage of pb.stages) {
    if (skipMap.has(stage)) continue
    const spec = stageSpecs[stage]
    const absent = arr(spec && spec.basis).filter((layer) => !available.has(layer))
    const omitted = absent.filter((layer) => arr(spec.optionalBasis).includes(layer) && skipMap.has(LAYER_STAGE[layer]))
    omittedBasis.push(...omitted)
    const missing = absent.filter((layer) => !omitted.includes(layer))
    if (missing.length) {
      problems.push(`段 ${stage} の照らす先（${missing.join('・')}）が前の段でも黒板にも無い`)
    }
    for (const layer of arr(STAGE_LAYERS[stage])) available.add(layer)
  }

  if (problems.length) return { ok: false, problems }

  const items = pb.stages.map((stage) => (
    skipMap.has(stage)
      ? { stage, state: 'skipped', reason: skipMap.get(stage) }
      : { stage, state: 'pending' }
  ))
  const skipped = pb.stages.filter((stage) => skipMap.has(stage)).map((stage) => ({ stage, reason: skipMap.get(stage) }))
  return {
    ok: true,
    todo: { schema: 1, playbook: playbookId, run, items, reorders: [] },
    skipped,
    omitted_basis: omittedBasis,
  }
}

// ---------------- runlog からの subject 採番・版照合 ----------------

export const handPrefix = ({ entry, hand }) => `e${entry}:hand${hand}:`
// 手の subject を入りと手の番号に解く。段の手でなければ null。
export function parseHandSubject(subject) {
  const m = /^e(\d+):hand(\d+):/.exec(subject || '')
  return m ? { entry: Number(m[1]), hand: Number(m[2]) } : null
}
const subjectBase = ({ entry, hand, subkind }) => `${handPrefix({ entry, hand })}${subkind}#`

// 手 2・4 の subkind から検査の名前。機械の検査は machine:<check>、他は llm。
export const checkNameOf = (subkind) => (subkind.startsWith('machine:') ? subkind.slice('machine:'.length) : 'llm')

// その周に確定した手 2・4 の行を、手の番号と subkind を添えて返す。
export function settledReviewHands(rows, { stage, entry, round }) {
  return arr(rows)
    .filter((r) => r.kind === 'settle' && r.stage === stage && r.round === round && typeof r.subject === 'string')
    .flatMap((row) => [2, 4]
      .filter((hand) => row.subject.startsWith(handPrefix({ entry, hand })))
      .map((hand) => ({ hand, subkind: refVal(row.refs, 'subkind:') ?? 'llm', row })))
}

// その手の最初の開始の行の seq。開始の行が無ければ fallback。
export function firstStartSeq(rows, { stage, subject }, fallback) {
  const seqs = arr(rows).filter((r) => r.kind === 'start' && r.stage === stage && r.subject === subject && Number.isInteger(r.seq)).map((r) => r.seq)
  return seqs.length ? Math.min(...seqs) : fallback
}

export function handSubject(rows, openHands, { stage, entry, round, hand, subkind }) {
  const base = subjectBase({ entry, hand, subkind })
  const open = arr(openHands).find((u) => u.stage === stage && u.round === round && typeof u.subject === 'string' && u.subject.startsWith(base))
  if (open) return open.subject
  const settledSubjects = new Set(
    arr(rows)
      .filter((r) => r.kind === 'settle' && r.stage === stage && r.round === round && typeof r.subject === 'string' && r.subject.startsWith(base))
      .map((r) => r.subject),
  )
  return `${base}${settledSubjects.size + 1}`
}

export function latestSettledHand(rows, { stage, entry, round, hand, subkind }) {
  const base = subjectBase({ entry, hand, subkind })
  const matched = arr(rows).filter((r) => r.kind === 'settle' && r.stage === stage && r.round === round && typeof r.subject === 'string' && r.subject.startsWith(base))
  if (!matched.length) return null
  return matched.reduce((best, cur) => (cur.seq >= best.seq ? cur : best), matched[0])
}

export function settledHandVersions(rows, key) {
  const r = latestSettledHand(rows, key)
  return r && r.versions ? r.versions : null
}

// 手を流し直す版の鍵。設計・生成の手（1・3）は照らす先、検査の手（2・4）は basis・target・check を照合する。goal の変化は再検証のトリガにしない（開示のみ）。
export const MAKER_VERSION_KEYS = Object.freeze(['basis'])
export const CHECK_VERSION_KEYS = Object.freeze(['basis', 'target', 'check'])
const makerStale = (settled, current) => Boolean(settled.versions && current && MAKER_VERSION_KEYS.some((k) => settled.versions[k] !== current[k]))

export function versionsMatch(settledVersions, currentVersions) {
  if (!settledVersions || !currentVersions) return false
  return CHECK_VERSION_KEYS.every((k) => settledVersions[k] === currentVersions[k])
}

// ---------------- 実装後テスト失敗の層規則 ----------------

// 実装後にテストが落ちたときの層規則（docs/design/loom-playbook.md「差し戻し」）。機械検査（impl_tests）の指摘は層を impl・重さを block に固める。
// LLM が test の層を付けた指摘の引用の照合は、その指摘を書く audit の write-findings が ledger の layerQuoteProblem で持つ。
export function resolveTestFailureFinding(finding) {
  if (!finding || typeof finding !== 'object') return { ok: false, problem: '指摘が object でない' }
  return { ok: true, finding: { ...finding, layer: 'impl', severity: 'block' } }
}

const sealsGenerated = (spec) => Boolean(spec && spec.generator && typeof spec.generator === 'object' && spec.generator.seal)

// 段の data に、最後の段（外していない段のうち並びで最後）の完了の照合を足す。最後の段は todo で変わるので、段の data には書かない。
export function stageSpecsFor(todo, stageSpecs = STAGE_SPECS) {
  const last = todo.items.filter((i) => i.state !== 'skipped' && stageSpecs[i.stage] && !stageSpecs[i.stage].verifyOnly).at(-1)
  if (!last) return stageSpecs
  const spec = stageSpecs[last.stage]
  return { ...stageSpecs, [last.stage]: { ...spec, checks: { ...spec.checks, hand4: { ...spec.checks.hand4, goal_coverage: true } } } }
}
export const coversGoal = (spec) => spec?.checks?.hand4?.goal_coverage === true

export function isLightOnly(findings) {
  return arr(findings).length > 0 && arr(findings).every((f) => FINDING_SEVERITIES.includes(f.severity) && !HEAVY_SEVERITIES.includes(f.severity))
}

// ---------------- 共通の段 driver（4 手の遷移） ----------------

const stageIdx = (todo, stage) => todo.items.findIndex((i) => i.stage === stage)
const ownerOf = (todo, layer) => (Object.hasOwn(LAYER_STAGE, layer) && stageIdx(todo, LAYER_STAGE[layer]) >= 0 ? LAYER_STAGE[layer] : null)

// 今の段を止める指摘か（持ち主無し・今の段の層・前の段の層）。後の段の層の指摘は今の段の合否に数えず持ち越す。
export function blocksCurrentStage(todo, stage, finding) {
  const o = ownerOf(todo, finding.layer)
  if (o === null) return true
  return stageIdx(todo, o) <= stageIdx(todo, stage)
}

// 段の差し戻しの行の subject。周の数え（currentRoundFor）と書く側（loom-cli の rework の記録）がこの形だけを使う。
const reworkPrefix = ({ entry, stage }) => `e${entry}:${stage}:round-`
export const reworkSubject = ({ entry, stage, round }) => `${reworkPrefix({ entry, stage })}${round}`
// 並べ直しの行の subject。周の数えに入らないよう reworkPrefix で始めない。
export const reorderSubject = ({ entry, stage, round }) => `e${entry}:${stage}:reorder:round-${round}`

// 今の周: この段の差し戻しの数 + 1。driver の手の周と、record-hand が --round を省いたときの周が同じこの数え方を使う。
export function currentRoundFor(runRows, stage, entry) {
  const prefix = reworkPrefix({ entry, stage })
  const reworks = new Set(
    arr(runRows)
      .filter((r) => r.kind === 'rework' && r.stage === stage && typeof r.subject === 'string' && r.subject.startsWith(prefix))
      .map((r) => r.subject),
  )
  return 1 + reworks.size
}

// ---------------- 手段を変える（docs/design/loom-playbook.md「手段を変える」） ----------------

// 手段の有限の列（F2）。最初の手段の後は単純化 → 代替案 → 再分解の順に、まだ使っていない手段へ移る。
export const MEANS = Object.freeze(['initial', 'simplify', 'alternative', 'redecompose'])
// 手段を打ち切って probe の手を返す理由（決定の cut）。
export const PROBE_CUT = Object.freeze({ roundLimit: 'round_limit', sameState: 'same_state', reorderLimit: 'reorder_limit' })
// 打ち切った試行の共通の前提を probe で反証する手の subject。手の subject（e<n>:hand…）とも差し戻しの subject とも重ならない。
// 段の中の打ち切りと並べ直しの打ち切り（reorder）は、同じ入りと周でも別の subject になる。
export const probeSubject = ({ entry, stage, round, reorder = false }) => `e${entry}:${stage}:probe:${reorder ? 'reorder:' : ''}round-${round}`
export const isProbeSubject = (subject) => /^e\d+:[^:]+:probe:(?:reorder:)?round-\d+$/.test(subject)
export const refVal = (refs, p) => { const x = arr(refs).find((r) => typeof r === 'string' && r.startsWith(p)); return x === undefined ? null : x.slice(p.length) }
const refVals = (refs, p) => arr(refs).filter((r) => typeof r === 'string' && r.startsWith(p)).map((r) => r.slice(p.length))

// 反例の鍵（R3）。指摘の id や文面でなく、照らす先の層・場所・引用（引用が無い機械の指摘は観測した主張）で比べる。
export function counterexampleKey(f) {
  const quote = typeof f.quote === 'string' ? f.quote.trim() : ''
  return createHash('sha256').update(JSON.stringify([f.layer, f.path ?? null, quote || String(f.claim ?? '')])).digest('hex').slice(0, 16)
}

// 失敗した試行の状態（R3）。事項（段・入り）・手段・前提・照らす先の版・検査条件の版・反例の鍵の集合の組で、どれか 1 つでも違えば別の状態。
// 反例は集合として比べる（{A}・{B} の後の {A,B} は別の状態）。生成物の版（target）は入れない（生成物の版だけの変化は違う状態に数えない）。
export function trialState({ stage, entry, means, premise = null, ver = null, chk = [], cx = [] }) {
  return createHash('sha256')
    .update(JSON.stringify([stage, entry, means, premise ?? null, ver ?? null, [...new Set(arr(chk))].sort(), [...new Set(arr(cx))].sort()]))
    .digest('hex').slice(0, 16)
}

// 周の検査条件の版: その周で確定した手 2・手 4 の行の versions.check（照らした検査ごと。整列して重複を除く）。
export function roundCheckVersions(runRows, { stage, entry, round }) {
  return [...new Set(settledReviewHands(runRows, { stage, entry, round })
    .map(({ row }) => (row.versions && row.versions.check) || null)
    .filter((v) => typeof v === 'string' && v))].sort()
}

// probe の手が問いの束を作る id（answer-<id>.json の名前の型 [a-z0-9_-] に合う）。段・入り・周・最初の開始の行・照らす先と検査条件の版に結ぶので、
// 版が変われば別の束になり、古い版の答えも別の周の答えも同じ id にならない。
export function probeBundleId({ stage, entry, round, startSeq, basis = null, chk = [] }) {
  const h = createHash('sha256').update(JSON.stringify([stage, entry, round, startSeq, basis ?? null, [...arr(chk)].sort()])).digest('hex').slice(0, 12)
  return `loom-${stage}-e${entry}-r${round}-${h}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
}

// 段の手段の履歴を todo と runlog から復元する（中断・予算切れの後もこの導出だけで戻る）。履歴は入りをまたいで続き、周は入りごとに数え直す。
// 差し戻しの行の refs: 開いた指摘の鍵、cx:<反例の鍵>、ver:<照らす先の版>、chk:<検査条件の版>、段の中で手段を移したときだけ means:<次の手段>。
// probe の確定の行の refs: probe:<refuted|held>、premise:<1 文>、evidence:<答えの契約と指紋>、bundle:<束>、skip:<手段>:<理由>。
// 試行の前提は、その手段へ移る根拠にした probe の前提（最初の手段は null）。since は今の手段が始まった入り。
export function meansTrail({ todo, runRows, stage }) {
  const rows = arr(runRows).filter((r) => r.stage === stage && typeof r.subject === 'string')
  const probesOf = (entry, reorder) => rows
    .filter((r) => r.kind === 'settle' && r.subject === probeSubject({ entry, stage, round: r.round, reorder }))
    .map((r) => ({
      entry,
      round: r.round,
      reorder,
      result: refVal(r.refs, 'probe:'),
      premise: refVal(r.refs, 'premise:'),
      evidence: refVals(r.refs, 'evidence:'),
      bundle: refVal(r.refs, 'bundle:'),
      skipped: refVals(r.refs, 'skip:').map((s) => { const i = s.indexOf(':'); return i < 0 ? { means: s, reason: '' } : { means: s.slice(0, i), reason: s.slice(i + 1) } }),
    }))
  const trials = []
  const probes = []
  const used = () => [...new Set(trials.map((t) => t.means))]
  const skipped = () => probes.flatMap((p) => p.skipped)
  const left = () => MEANS.filter((m) => !used().includes(m) && !skipped().some((s) => s.means === m))
  const resets = stageResets(todo, stage)
  let next = { means: 'initial', premise: null }
  let since = 1
  for (let entry = 1; entry <= stageEntry(todo, stage); entry++) {
    trials.push({ ...next, rounds: [] })
    const inStage = probesOf(entry, false)
    const atReorder = probesOf(entry, true)
    // 同じ入りでは、段が合格した後にだけ並べ直しの probe が始まる。
    probes.push(...inStage, ...atReorder)
    const rp = reworkPrefix({ entry, stage })
    const reworks = rows.filter((r) => r.kind === 'rework' && r.subject.startsWith(rp)).sort((a, b) => a.round - b.round)
    for (const r of reworks) {
      const cur = trials.at(-1)
      const cx = refVals(r.refs, 'cx:')
      const ver = refVal(r.refs, 'ver:')
      const chk = refVals(r.refs, 'chk:')
      cur.rounds.push({ round: r.round, cx, ver, chk, state: trialState({ stage, entry, means: cur.means, premise: cur.premise, ver, chk, cx }) })
      const to = refVal(r.refs, 'means:')
      if (to) {
        const p = inStage.find((x) => x.round === r.round)
        trials.push({ means: to, premise: p ? p.premise : null, rounds: [] })
        since = entry
      }
    }
    next = { means: trials.at(-1).means, premise: trials.at(-1).premise }
    const made = todo.reorders[resets[entry - 1]]
    const probe = made && LAYER_STAGE[made.from] === stage && atReorder.find((x) => x.round === currentRoundFor(runRows, stage, entry))
    if (probe) {
      next = { means: left()[0], premise: probe.premise }
      since = entry + 1
    }
  }
  const cur = trials.at(-1)
  return { current: cur.means, since, premise: cur.premise, trials, probes, used: used(), skipped: skipped(), left: left() }
}

// 呼び手（設計の手・probe）へ渡す手段の見え方。前提と反証の結果は直前の probe のもの。
export function meansView(trail) {
  const last = trail.probes.at(-1) || null
  return {
    current: trail.current,
    used: trail.used,
    skipped: trail.skipped,
    left: trail.left,
    ...(last ? { premise: last.premise, probe: last.result } : {}),
  }
}

export function findCheckRecord(findings, { run, stage, entry, round, hand, check }) {
  return arr(findings).find(
    (r) => r.stage === stage
      && r.data
      && r.data.run === run
      && r.data.entry === entry
      && r.data.round === round
      && r.data.hand === hand
      && r.data.check === check,
  ) || null
}

// 段の検査の手（手 2・手 4）を流す順に返す。closesRound の手は、今の段を止める指摘が在ればそこで周を閉じ、後の手を流さない。
// 直す手の無い段（verifyOnly）は、指摘が在っても残りの検査を流す。
export function checkHandsOf(spec) {
  const of = (hand, c) => (c ? [
    ...arr(c.machine).map((check) => ({ hand, subkind: `machine:${check}`, method: 'machine', check, closesRound: !spec.verifyOnly })),
    ...(c.llm ? [{ hand, subkind: `llm:${c.llm}`, method: 'llm', check: 'llm', skill: c.llm, closesRound: hand === 2 }] : []),
    // 再現は LLM の指摘の有無にかかわらず流す（指摘が無くても記録を書く。docs/design/loom-playbook.md「変わるもの」20）。
    ...(hand === 4 && c.repro === true ? [{ hand, subkind: 'machine:repro', method: 'machine', check: 'repro', skill: 'verify', closesRound: false }] : []),
    ...(hand === 4 && c.goal_coverage ? [{ hand, subkind: 'machine:goal_coverage', method: 'machine', check: 'goal_coverage', closesRound: false }] : []),
  ] : [])
  const checks = (spec && spec.checks) || {}
  return [...(spec && spec.verifyOnly ? [] : of(2, checks.hand2)), ...of(4, checks.hand4)]
}

// 確定した検査の手の記録が黒板に無い: 指摘 0 件と読まず、証拠不足の一時停止にする（docs/design/loom-playbook.md「利用者へ返すとき」）。
// 書き手が記録を書いた後の next は、同じ run の同じ手の確定から先へ進む。
function missingRecord({ stage, entry, round, hand, check }) {
  return {
    action: 'stop',
    stop: 'blocked',
    cause: 'insufficient_evidence',
    reasons: [`段 ${stage} の手 ${hand} の検査 ${check}（入り ${entry}・周 ${round}）は確定したが、その指摘の記録が黒板に無い（書き手の CLI が記録を書いてから next を流す）`],
    stage, entry, round, hand, check,
  }
}

// ---------------- 手の確定と、子の停止 ----------------

// LLM の検査の手が audit に渡す phase。
export const auditPhaseOf = ({ stage, hand }) => `${stage}-h${hand}`

// 設計・生成の手と検査の手（checkHandsOf の要素）を担い、手の確定の前に終えるスキル。空なら loom の機械検査で、record-hand だけが確定する。
export const makerSkills = (maker) => (maker ? maker.skills || [maker.skill] : [])
export function checkSkills(c) {
  const skill = c && (VERIFY_CHECKS.includes(c.check) ? 'verify' : c.skill)
  return skill ? [skill] : []
}

// 手を担うスキルと、その audit の phase。goal の手は開始の行の skill:、段の手は段の data から導く。
// skills が空の手（loom の機械検査・probe）は record-hand だけが確定する。
function handOwners(start, stageSpecs) {
  const called = refVals(start.refs, 'skill:')
  if (called.length) return { skills: called, phase: start.stage }
  const spec = stageSpecs[start.stage] || {}
  const hand = Number(refVal(start.refs, 'hand:'))
  const phase = auditPhaseOf({ stage: start.stage, hand })
  const maker = { 1: spec.designer, 3: spec.generator }[hand]
  if (maker) return { skills: makerSkills(maker), phase }
  return { skills: checkSkills(checkHandsOf(spec).find((x) => x.hand === hand && x.subkind === refVal(start.refs, 'subkind:'))), phase }
}

// 手の確定に使う子の行（ledger の settleOwn の childOf）。担う全てのスキルが終えていなければ空。
// 台帳は同じ遷移を再送として捨てる（complete → needs_input → complete の 2 回目の行は足されない）ので、終えたかは status で決める。
// loom が status を読まないスキルは最後の行で決める。audit は phase の status が無ければ、その手の検査を終えていない。
export function settlingRows({ start, rows, snap, stageSpecs = STAGE_SPECS }) {
  const { skills, phase } = handOwners(start, stageSpecs)
  const used = skills.map((skill) => {
    const own = rows.filter((r) => r.attempt === `${start.attempt}/${skill}`)
    const st = childStatus(snap, skill, phase)
    if (!st) return skill === 'audit' ? undefined : own.slice(-1).find((r) => r.state === 'complete')
    return st.stopped && st.stopped.stop === 'complete' ? own.filter((r) => r.state === 'complete').at(-1) : undefined
  })
  return used.every(Boolean) ? used : []
}

// 開いている手 open の間に、skills のそれぞれが complete になった最後の子の行。1 つでも無ければ空。
export function completedRows({ open, rows, skills }) {
  const used = skills.map((skill) => rows.filter((r) => r.kind === 'child' && r.seq > open.from
    && r.attempt === `${open.attempt}/${skill}` && r.state === 'complete').at(-1))
  return used.every(Boolean) ? used : []
}

// decidePlaybook が返した手が既に開いていて、その手の間に担うスキルが止まったままなら、手の代わりに返す停止。無ければ null。
export function haltedHand(d, { openHands, runRows, snap, stageSpecs = STAGE_SPECS }) {
  if (d.action !== 'hand') return null
  const open = openHands.find((h) => h.stage === d.stage && h.round === d.round && h.subject === d.subject)
  if (!open) return null
  const { skills, phase } = handOwners(runRows.find((r) => r.seq === open.seq), stageSpecs)
  const stoppedHere = (skill) => runRows.some((r) => r.kind === 'child' && r.seq > open.from
    && r.attempt === `${open.attempt}/${skill}` && !['accepted', 'complete'].includes(r.state))
  const halt = skills.filter(stoppedHere).map((skill) => childHalt(snap, skill, phase)).find(Boolean)
  return halt ? { ...haltStop(halt), stage: d.stage, entry: d.entry, round: d.round, hand: d.hand, subject: d.subject } : null
}

// 再現の手の鍵。段・周・手・版が違えば別の鍵になり、verify は前の再現の結果を使わない（docs/design/loom-playbook.md「共通の段」の再現）。
const dash = (v) => (v === null || v === undefined ? '-' : v)
export const reproKey = ({ run, stage, entry, round, versions }) => `${run}:${stage}:${entry}:${round}:4:${dash(versions && versions.basis)}:${dash(versions && versions.target)}:${dash(versions && versions.check)}`

function resolveVersions(currentVersions, { stage, hand, subkind, check = null }) {
  if (typeof currentVersions === 'function') return currentVersions({ stage, hand, subkind, check })
  if (!currentVersions || typeof currentVersions !== 'object') return { goal: null, basis: null, target: null, check: null }
  const hKey = `hand${hand}`
  const byHand = currentVersions[hKey]
  if (byHand && typeof byHand === 'object') {
    if (check && byHand[check]) return byHand[check]
    if (byHand[subkind]) return byHand[subkind]
    if ('basis' in byHand || 'target' in byHand || 'check' in byHand) return byHand
  }
  return { goal: currentVersions.goal ?? null, basis: currentVersions.basis ?? null, target: currentVersions.target ?? null, check: currentVersions.check ?? null }
}

// 打ち切る手段の失敗した各周の反例（probe が共通の前提を探す材料）。前の周は差し戻しの行の cx: に載った反例の鍵を、その周の指摘の記録から復元し、
// 今の周の重い指摘を後に足す。同じ反例の鍵は周の古い順で最初の 1 件だけ残す。
function trialCounterexamples({ todo, findings, stage, entry, rounds, heavy }) {
  const cxOf = new Map(rounds.map((r) => [r.round, new Set(r.cx)]))
  const past = arr(findings)
    .filter((r) => r.stage === stage && r.data && r.data.run === todo.run && r.data.entry === entry && cxOf.has(r.data.round))
    .sort((a, b) => a.data.round - b.data.round)
    .flatMap((r) => arr(r.data.findings)
      .map((f) => ({ key: findingKey(r.stage, r.file, f.id), layer: f.layer, severity: f.severity, claim: f.claim, path: f.path, quote: f.quote }))
      .filter((f) => HEAVY_SEVERITIES.includes(f.severity) && cxOf.get(r.data.round).has(counterexampleKey(f))))
  return distinctCounterexamples([...past, ...heavy])
}

// 同じ反例の鍵は先に在る 1 件だけを残し、probe へ渡す形にする。
function distinctCounterexamples(findings) {
  const seen = new Set()
  return findings
    .filter((f) => { const k = counterexampleKey(f); if (seen.has(k)) return false; seen.add(k); return true })
    .map((f) => ({ key: f.key, layer: f.layer, severity: f.severity, claim: f.claim, path: f.path ?? null, quote: f.quote ?? '' }))
}

// 手段を使い切った run の理由。段の中の打ち切りと並べ直しの打ち切りが同じ形で書く。
const exhaustedReasons = (head, trail) => [
  `${head}、使える手段を使い切った`,
  `使った手段: ${trail.used.join('・')}${trail.skipped.length ? `。飛ばした手段: ${trail.skipped.map((s) => `${s.means}（${s.reason}）`).join('・')}` : ''}`,
  ...trail.probes.map((p) => `入り ${p.entry}・周 ${p.round} の probe: 前提「${p.premise}」は ${p.result === 'refuted' ? '反証された' : '反証されなかった'}`),
]

// 上の層の指摘で止まった周の後（references/design.md「段の並べ直し」）。欠陥の層を作る段の今の手段で上限まで並べ直していたら、
// 並べ直す前にその段の手段を打ち切る。
function evaluateReorder({ todo, findings, stage, entry, round, runRows, currentVersions, ar, revive }) {
  const { from, cause } = ar
  const base = { action: 'round_end', stage, entry, round, revive, after_round: ar }
  const reorder = { ...base, outcome: 'reorder', from, cause }
  const owner = LAYER_STAGE[from]
  const trail = meansTrail({ todo, runRows, stage: owner })
  const after = trail.since === 1 ? -1 : stageResets(todo, owner)[trail.since - 2]
  const counted = reordersSince(todo, from, after)
  if (counted.length < MAX_REORDERS_PER_MEANS) return reorder

  const at = { stage: owner, entry: stageEntry(todo, owner) }
  at.round = currentRoundFor(runRows, owner, at.entry)
  const probe = trail.probes.find((p) => p.reorder && p.entry === at.entry && p.round === at.round)
  if (!probe) {
    const byKey = new Map(arr(findings).flatMap((r) => r.data.findings.map((f) => {
      const key = findingKey(r.stage, r.file, f.id)
      return [key, { ...f, key, at: { stage: r.stage, entry: r.data.entry, round: r.data.round } }]
    })))
    const stops = [...counted.map((r) => r.cause), cause]
      .map((keys) => keys.map((k) => byKey.get(k)))
    return {
      action: 'hand',
      ...at,
      hand: 'probe',
      subkind: 'probe',
      skill: 'probe',
      subject: probeSubject({ ...at, reorder: true }),
      versions: resolveVersions(currentVersions, { stage: owner, hand: 1, subkind: 'design' }),
      chk: roundCheckVersions(runRows, at),
      cut: PROBE_CUT.reorderLimit,
      trial: {
        means: trail.current,
        premise: trail.premise,
        stopped: stops.map((fs) => fs[0].at),
        counterexamples: distinctCounterexamples(stops.flat().filter((f) => f.layer === from)),
      },
      means: meansView(trail),
    }
  }
  if (!trail.left.length) {
    return {
      ...base,
      outcome: 'stop',
      stop: 'failed',
      cause: 'means_exhausted',
      reasons: exhaustedReasons(`段 ${owner} が作る層 ${from} の指摘で段 ${stage} がまた止まり`, trail),
    }
  }
  return { ...reorder, switch: { from: trail.current, to: trail.left[0], premise: probe.premise, probe: probe.result } }
}

function evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds, runRows = [], currentVersions = null, verifyOnly = false }) {
  const probs = boardProblems(todo, findings)
  if (probs.length) {
    // 許容される例外: 問題が B6 のみで、その keys が全て今の周の指摘であるとき（revive で I6 を回復する直前）。
    const roundKeys = new Set(
      arr(findings)
        .filter((r) => r.stage === stage && r.data && r.data.run === todo.run && r.data.entry === entry && r.data.round === round)
        .flatMap((r) => arr(r.data.findings).map((f) => findingKey(r.stage, r.file, f.id))),
    )
    const onlyCurrentB6 = probs.every((p) => p.code === 'B6' && arr(p.keys).length > 0 && p.keys.every((k) => roundKeys.has(k)))
    if (!onlyCurrentB6) {
      return {
        action: 'stop',
        stop: 'blocked',
        cause: 'board_inconsistent',
        reasons: probs.map((p) => `${p.code}: ${p.text}`),
        problems: probs,
      }
    }
  }

  // 確かめるだけの段は、指摘の数・層・重さによらず 1 周で終える。指摘は合否でなく報告の中身になる。
  if (verifyOnly) return { action: 'round_end', outcome: 'pass', stage, entry, round, revive: [], disclosed_findings: [] }

  const ar = afterRound(todo, findings, stage)
  const revive = arr(ar.revive)

  if (ar.kind === 'unplaceable') {
    if (arr(ar.layers).includes('goal')) {
      return {
        action: 'round_end',
        outcome: 'stop',
        stop: 'failed',
        cause: 'goal_layer_finding',
        reasons: ['層 goal の指摘が出たため run を終える（goal を直して新しい黒板でやり直す）'],
        stage,
        entry,
        round,
        revive,
        after_round: ar,
      }
    }
    return {
      action: 'round_end',
      outcome: 'stop',
      stop: 'failed',
      cause: 'unplaceable_layer',
      reasons: [`playbook に持ち主の無い層（${ar.layers.join('・')}）の指摘が出たため run を終える`],
      stage,
      entry,
      round,
      revive,
      after_round: ar,
    }
  }

  if (ar.kind === 'reorder') return evaluateReorder({ todo, findings, stage, entry, round, runRows, currentVersions, ar, revive })

  // ar.kind === 'none'
  const ownOpen = openFindings(todo, findings, stage)
  if (!ownOpen.length) {
    return {
      action: 'round_end',
      outcome: 'pass',
      stage,
      entry,
      round,
      revive,
      disclosed_findings: [],
      after_round: ar,
    }
  }

  const trail = meansTrail({ todo, runRows, stage })
  const heavy = ownOpen.filter((f) => HEAVY_SEVERITIES.includes(f.severity))
  const ver = resolveVersions(currentVersions, { stage, hand: 1, subkind: 'design' }).basis ?? null
  const chk = roundCheckVersions(runRows, { stage, entry, round })
  const cx = [...new Set(heavy.map(counterexampleKey))].sort()
  // R3: この周の状態（事項・手段・前提・照らす先と検査条件の版・反例の集合）が、失敗した周のどれかと全て同じなら、次の周は同じ状態の試行になる。
  // 指摘は counterexampleKey で比べる（id の違いは数えない）。手段・前提・版のどれかが違うか、反例の集合が違えば（{A}・{B} の後の {A,B} を含む）別の状態。
  const state = trialState({ stage, entry, means: trail.current, premise: trail.premise, ver, chk, cx })
  const sameState = heavy.length > 0 && trail.trials.some((t) => t.rounds.some((r) => r.state === state))
  // 周は段の入りと手段の組ごとに数える。上限も予算も引き上げない。
  const roundsInMeans = trail.trials.at(-1).rounds.length + 1
  const base = { action: 'round_end', stage, entry, round, revive, open_findings: ownOpen, after_round: ar, cx, ver, chk, means: trail.current }

  if (roundsInMeans < maxRounds && !sameState) return { ...base, outcome: 'rework' }

  if (heavy.length) {
    // 今の手段を打ち切る（T4）。失敗した試行が共に依る前提を probe で反証してから、まだ使っていない手段へ移る。
    const probe = trail.probes.find((p) => !p.reorder && p.entry === entry && p.round === round)
    if (!probe) {
      return {
        action: 'hand',
        stage,
        entry,
        round,
        hand: 'probe',
        subkind: 'probe',
        skill: 'probe',
        subject: probeSubject({ entry, stage, round }),
        versions: resolveVersions(currentVersions, { stage, hand: 1, subkind: 'design' }),
        chk,
        cut: sameState ? PROBE_CUT.sameState : PROBE_CUT.roundLimit,
        trial: {
          means: trail.current,
          premise: trail.premise,
          rounds: [...trail.trials.at(-1).rounds.map((r) => r.round), round],
          counterexamples: trialCounterexamples({ todo, findings, stage, entry, rounds: trail.trials.at(-1).rounds, heavy }),
        },
        means: meansView(trail),
      }
    }
    if (!trail.left.length) {
      return {
        ...base,
        outcome: 'stop',
        stop: 'failed',
        cause: 'means_exhausted',
        reasons: exhaustedReasons(`段 ${stage} が重い指摘（${heavy.map((f) => `${f.id}:${f.severity}`).join('・')}）を残したまま`, trail),
      }
    }
    return { ...base, outcome: 'rework', switch: { from: trail.current, to: trail.left[0], premise: probe.premise, probe: probe.result } }
  }

  // 手段の上限の周が軽い指摘（medium・low）のみ → 開示して合格
  return {
    action: 'round_end',
    outcome: 'pass',
    stage,
    entry,
    round,
    revive,
    disclosed_findings: ownOpen,
    after_round: ar,
  }
}

export function applyRoundEnd(todo, decision) {
  const reordered = decision.outcome === 'reorder'
  const resetFrom = reordered ? stageIdx(todo, LAYER_STAGE[decision.from]) : Infinity
  const items = todo.items.map((item, i) => {
    if (arr(decision.revive).includes(item.stage) || (i >= resetFrom && item.state !== 'skipped')) {
      return { stage: item.stage, state: 'pending' }
    }
    if (item.stage === decision.stage) {
      if (decision.outcome === 'pass') return { stage: item.stage, state: 'passed' }
      if (decision.outcome === 'rework') return { stage: item.stage, state: 'in_progress' }
    }
    return item.state === 'skipped' ? { stage: item.stage, state: 'skipped', reason: item.reason } : { stage: item.stage, state: item.state }
  })
  return { ...todo, items, ...(reordered ? { reorders: [...todo.reorders, { from: decision.from, cause: decision.cause }] } : {}) }
}

// recordProblem({ stage, entry, round, hand, check }): 確定した検査の記録が今の定義かファイルに合わない理由（合えば null）。合わなければ、版が同じでもその手を返し直す。
export function decidePlaybook({
  todo,
  findings = [],
  runRows = [],
  openHands = [],
  currentVersions = null,
  stageSpecs = STAGE_SPECS,
  maxRounds = MAX_STAGE_ROUNDS,
  agentsTotal = 0,
  maxAgentsTotal = Infinity,
  recordProblem = () => null,
}) {
  if (agentsTotal >= maxAgentsTotal) {
    // 予算切れは未完了。止まった位置（再開点）を返し、手段の履歴と周は戻さない（上限を足した後の next が同じ手から続ける）。
    const at = decidePlaybook({ todo, findings, runRows, openHands, currentVersions, stageSpecs, maxRounds, recordProblem })
    return {
      action: 'stop',
      stop: 'limit',
      reasons: [`起動数が上限 ${maxAgentsTotal} に達した（${agentsTotal}）`],
      agents_total: agentsTotal,
      ...(at.stage && Number.isInteger(at.entry) ? {
        resume: {
          stage: at.stage, entry: at.entry, round: at.round,
          ...(at.action === 'hand' ? { hand: at.hand, subkind: at.subkind, subject: at.subject } : { hand: null, round_end: at.outcome ?? at.stop ?? null }),
          means: meansView(meansTrail({ todo, runRows, stage: at.stage })),
        },
      } : {}),
    }
  }

  const nextItem = arr(todo && todo.items).find((i) => i.state === 'pending' || i.state === 'in_progress')
  if (!nextItem) {
    return {
      action: 'stop',
      stop: 'complete',
      reasons: ['全ての段が合格または除外で完了した'],
    }
  }

  const stage = nextItem.stage
  const spec = stageSpecs[stage]
  if (!spec) {
    return {
      action: 'stop',
      stop: 'blocked',
      cause: 'unknown_stage',
      reasons: [`段の表に無い段: ${stage}`],
    }
  }

  const entry = stageEntry(todo, stage)
  const round = currentRoundFor(runRows, stage, entry)
  const ownOpen = openFindings(todo, findings, stage)

  // 周を始める前（この周のどの手も未確定のとき）に boardProblems を検査する。
  const roundPrefix = `e${entry}:hand`
  const hasRoundActivity = arr(runRows).some((r) => r.stage === stage && r.round === round && typeof r.subject === 'string' && r.subject.startsWith(roundPrefix))
  if (!hasRoundActivity) {
    const probs = boardProblems(todo, findings)
    if (probs.length) {
      return {
        action: 'stop',
        stop: 'blocked',
        cause: 'board_inconsistent',
        reasons: probs.map((p) => `${p.code}: ${p.text}`),
        problems: probs,
      }
    }
  }

  const at = { stage, entry, round }
  const endRound = () => evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds, runRows, currentVersions, verifyOnly: spec.verifyOnly })
  // 検査の手 hand の残り: 次に流す手か、周の終わりか、記録の欠け。全て済んでいれば null。
  const nextCheck = (hand) => {
    for (const h of checkHandsOf(spec).filter((x) => x.hand === hand)) {
      const s = latestSettledHand(runRows, { ...at, hand, subkind: h.subkind })
      const v = resolveVersions(currentVersions, { stage, hand, subkind: h.subkind, check: h.check })
      if (!s || !versionsMatch(s.versions, v) || recordProblem({ ...at, hand, check: h.check })) {
        return {
          action: 'hand',
          ...at,
          hand,
          subkind: h.subkind,
          method: h.method,
          check: h.check,
          ...(h.skill ? { skill: h.skill } : {}),
          subject: handSubject(runRows, openHands, { ...at, hand, subkind: h.subkind }),
          versions: v,
          ...(h.check === 'repro' ? { repro_key: reproKey({ run: todo.run, ...at, versions: v }) } : {}),
        }
      }
      const rec = findCheckRecord(findings, { run: todo.run, ...at, hand, check: h.check })
      if (!rec) return missingRecord({ ...at, hand, check: h.check })
      if (h.closesRound && arr(rec.data.findings).some((f) => blocksCurrentStage(todo, stage, f))) {
        const end = endRound()
        // 生成物を控える段（generator.seal）と goal を照らす最後の段は、上限の周で手 2 が軽い指摘のみでも合格させず手 3・4 へ進む。手 2 の指摘は手 4 の後の周の終わりで開示する。
        if (hand === 2 && (sealsGenerated(spec) || coversGoal(spec)) && end.action === 'round_end' && end.outcome === 'pass') continue
        return end
      }
    }
    return null
  }

  // 手 1: 設計（verifyOnly でない段）
  if (!spec.verifyOnly) {
    const subkind = 'design'
    const s1 = latestSettledHand(runRows, { stage, entry, round, hand: 1, subkind })
    const v1 = resolveVersions(currentVersions, { stage, hand: 1, subkind })
    if (!s1 || makerStale(s1, v1)) {
      return {
        action: 'hand',
        stage,
        entry,
        round,
        hand: 1,
        subkind,
        subject: handSubject(runRows, openHands, { stage, entry, round, hand: 1, subkind }),
        skill: spec.designer,
        open_findings: ownOpen,
        versions: v1,
        means: meansView(meansTrail({ todo, runRows, stage })),
      }
    }

    // 手 2: 設計レビュー（機械先・LLM 後）。設計に欠陥がある周は手 3（生成）を呼ばずに閉じる。
    const review = nextCheck(2)
    if (review) return review

    // 手 3: 生成
    const sub3 = 'generate'
    const s3 = latestSettledHand(runRows, { stage, entry, round, hand: 3, subkind: sub3 })
    const v3 = resolveVersions(currentVersions, { stage, hand: 3, subkind: sub3 })
    if (!s3 || makerStale(s3, v3)) {
      return {
        action: 'hand',
        stage,
        entry,
        round,
        hand: 3,
        subkind: sub3,
        subject: handSubject(runRows, openHands, { stage, entry, round, hand: 3, subkind: sub3 }),
        skill: spec.generator,
        versions: v3,
      }
    }
  }

  // 手 4: 検証（機械先・LLM 後）
  return nextCheck(4) ?? endRound()
}
