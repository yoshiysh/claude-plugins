// 共通の段 driver の純関数群（docs/design/loom-playbook.md「共通の段」「利用者へ返すとき」「todo の展開」「差し戻し」）。
// ファイル I/O は持たない。段ごとの分岐を持たず、STAGE_SPECS[stage] の data 駆動で 4 手を回す。
import {
  FINDING_SEVERITIES, LAYER_STAGE, STAGE_LAYERS,
  afterRound, boardProblems, findingKey, openFindings, stageEntry,
} from '../../ledger/scripts/api.mjs'
import {
  HEAVY_SEVERITIES, MAX_STAGE_ROUNDS, PLAYBOOKS, STAGE_SPECS,
  playbookById, requiredStagesForGoal, validatePlaybooks,
} from './playbooks.mjs'

const arr = (x) => (Array.isArray(x) ? x : [])

// ---------------- todo の展開と機械検査 ----------------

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

  // 照らす先の存在検査
  const available = new Set(['goal', ...arr(existingArtifacts)])
  for (const stage of pb.stages) {
    if (skipMap.has(stage)) continue
    const spec = stageSpecs[stage]
    const missing = arr(spec && spec.basis).filter((layer) => !available.has(layer))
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
  }
}

// ---------------- runlog からの subject 採番・版照合 ----------------

const subjectBase = ({ entry, hand, subkind }) => `e${entry}:hand${hand}:${subkind}#`

export function handSubject(rows, unsettled, { stage, entry, round, hand, subkind }) {
  const base = subjectBase({ entry, hand, subkind })
  const open = arr(unsettled).find((u) => u.stage === stage && u.round === round && typeof u.subject === 'string' && u.subject.startsWith(base))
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

// goal の変化は再検証のトリガにしない（開示のみ）。basis・target・check の 3 つを照合する。
export function versionsMatch(settledVersions, currentVersions) {
  if (!settledVersions || !currentVersions) return false
  return settledVersions.basis === currentVersions.basis
    && settledVersions.target === currentVersions.target
    && settledVersions.check === currentVersions.check
}

// ---------------- 実装後テスト失敗の層規則 ----------------

// 実装後にテストが落ちたときの層規則（docs/design/loom-playbook.md「差し戻し」）。機械検査（impl_tests）の指摘は層を impl・重さを block に固める。
// LLM が test の層を付けた指摘の引用の照合は、その指摘を書く audit の write-findings が ledger の layerQuoteProblem で持つ。
export function resolveTestFailureFinding(finding) {
  if (!finding || typeof finding !== 'object') return { ok: false, problem: '指摘が object でない' }
  return { ok: true, finding: { ...finding, layer: 'impl', severity: 'block' } }
}

export function isLightOnly(findings) {
  return arr(findings).length > 0 && arr(findings).every((f) => FINDING_SEVERITIES.includes(f.severity) && !HEAVY_SEVERITIES.includes(f.severity))
}

// ---------------- 共通の段 driver（4 手の遷移） ----------------

const stageIdx = (todo, stage) => todo.items.findIndex((i) => i.stage === stage)
const ownerOf = (todo, layer) => (Object.hasOwn(LAYER_STAGE, layer) && stageIdx(todo, LAYER_STAGE[layer]) >= 0 ? LAYER_STAGE[layer] : null)

// 今の段を止める指摘か（持ち主無し・今の段の層・前の段の層）。後の段の層の指摘は今の段の合否に数えず持ち越す。
function blocksCurrentStage(todo, stage, finding) {
  const o = ownerOf(todo, finding.layer)
  if (o === null) return true
  return stageIdx(todo, o) <= stageIdx(todo, stage)
}

// 段の差し戻しの行の subject。周の数え（currentRoundFor）と書く側（loom-cli の rework の記録）がこの形だけを使う。
const reworkPrefix = ({ entry, stage }) => `e${entry}:${stage}:round-`
export const reworkSubject = ({ entry, stage, round }) => `${reworkPrefix({ entry, stage })}${round}`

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

function findCheckRecord(findings, { run, stage, entry, round, hand, check }) {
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

// 再現の手の鍵。段・周・手・版が違えば別の鍵になり、verify は前の再現の結果を使わない（docs/design/loom-playbook.md「共通の段」の再現）。
const dash = (v) => (v === null || v === undefined ? '-' : v)
const reproKey = ({ run, stage, entry, round, versions }) => `${run}:${stage}:${entry}:${round}:4:${dash(versions && versions.basis)}:${dash(versions && versions.target)}:${dash(versions && versions.check)}`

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

function evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds }) {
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

  if (ar.kind === 'reorder') {
    // P2 では並べ直しを書かず終わる返し（P3 で並べ直しへ移行）。
    return {
      action: 'round_end',
      outcome: 'stop',
      stop: 'failed',
      cause: 'upstream_finding',
      reasons: [`前の段の層（${ar.from}）の指摘が出たため run を終える`],
      stage,
      entry,
      round,
      revive,
      after_round: ar,
    }
  }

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

  if (round < maxRounds) {
    return {
      action: 'round_end',
      outcome: 'rework',
      stage,
      entry,
      round,
      revive,
      open_findings: ownOpen,
      after_round: ar,
    }
  }

  // round >= maxRounds（2 周目）
  const heavy = ownOpen.filter((f) => HEAVY_SEVERITIES.includes(f.severity))
  if (heavy.length) {
    return {
      action: 'round_end',
      outcome: 'stop',
      stop: 'failed',
      cause: 'stage_round_limit',
      reasons: [`段 ${stage} が ${maxRounds} 周目で重い指摘（${heavy.map((f) => `${f.id}:${f.severity}`).join('・')}）を残して終わった`],
      stage,
      entry,
      round,
      revive,
      open_findings: ownOpen,
      after_round: ar,
    }
  }

  // 2 周目が軽い指摘（medium・low）のみ → 開示して合格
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
  const reviveSet = new Set(arr(decision && decision.revive))
  const items = todo.items.map((item) => {
    if (reviveSet.has(item.stage)) {
      return { stage: item.stage, state: 'pending' }
    }
    if (item.stage === decision.stage) {
      if (decision.outcome === 'pass') return { stage: item.stage, state: 'passed' }
      if (decision.outcome === 'rework') return { stage: item.stage, state: 'in_progress' }
    }
    return item.state === 'skipped' ? { stage: item.stage, state: 'skipped', reason: item.reason } : { stage: item.stage, state: item.state }
  })
  return { ...todo, items }
}

export function decidePlaybook({
  todo,
  findings = [],
  runRows = [],
  unsettled = [],
  currentVersions = null,
  stageSpecs = STAGE_SPECS,
  maxRounds = MAX_STAGE_ROUNDS,
  openQuestions = [],
  agentsTotal = 0,
  maxAgentsTotal = Infinity,
}) {
  if (agentsTotal >= maxAgentsTotal) {
    return {
      action: 'stop',
      stop: 'limit',
      reasons: [`起動数が上限 ${maxAgentsTotal} に達した（${agentsTotal}）`],
      agents_total: agentsTotal,
    }
  }

  if (arr(openQuestions).length > 0) {
    return {
      action: 'stop',
      stop: 'needs_input',
      reasons: ['利用者の判断が要る問いがある'],
      questions: openQuestions,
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

  // 手 1: 設計（verifyOnly でない段）
  if (!spec.verifyOnly) {
    const subkind = 'design'
    const s1 = latestSettledHand(runRows, { stage, entry, round, hand: 1, subkind })
    const v1 = resolveVersions(currentVersions, { stage, hand: 1, subkind })
    if (!s1 || (s1.versions && v1 && s1.versions.basis !== v1.basis)) {
      return {
        action: 'hand',
        stage,
        entry,
        round,
        hand: 1,
        subkind,
        subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 1, subkind }),
        skill: spec.designer,
        open_findings: ownOpen,
        versions: v1,
      }
    }

    // 手 2: 設計レビュー（機械先・LLM 後）
    if (spec.checks && spec.checks.hand2) {
      for (const checkName of arr(spec.checks.hand2.machine)) {
        const sub = `machine:${checkName}`
        const s = latestSettledHand(runRows, { stage, entry, round, hand: 2, subkind: sub })
        const v = resolveVersions(currentVersions, { stage, hand: 2, subkind: sub, check: checkName })
        if (!s || !versionsMatch(s.versions, v)) {
          return {
            action: 'hand',
            stage,
            entry,
            round,
            hand: 2,
            subkind: sub,
            method: 'machine',
            check: checkName,
            subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 2, subkind: sub }),
            versions: v,
          }
        }
        const rec = findCheckRecord(findings, { run: todo.run, stage, entry, round, hand: 2, check: checkName })
        if (!rec) return missingRecord({ stage, entry, round, hand: 2, check: checkName })
        if (arr(rec.data.findings).some((f) => blocksCurrentStage(todo, stage, f))) {
          // 機械検査が落ちた周は LLM を呼ばずに周を終了する。
          return evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds })
        }
      }

      if (spec.checks.hand2.llm) {
        const sub = `llm:${spec.checks.hand2.llm}`
        const s = latestSettledHand(runRows, { stage, entry, round, hand: 2, subkind: sub })
        const v = resolveVersions(currentVersions, { stage, hand: 2, subkind: sub, check: 'llm' })
        if (!s || !versionsMatch(s.versions, v)) {
          return {
            action: 'hand',
            stage,
            entry,
            round,
            hand: 2,
            subkind: sub,
            method: 'llm',
            check: 'llm',
            skill: spec.checks.hand2.llm,
            subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 2, subkind: sub }),
            versions: v,
          }
        }
        const rec = findCheckRecord(findings, { run: todo.run, stage, entry, round, hand: 2, check: 'llm' })
        if (!rec) return missingRecord({ stage, entry, round, hand: 2, check: 'llm' })
        if (arr(rec.data.findings).some((f) => blocksCurrentStage(todo, stage, f))) {
          // 設計に欠陥がある周は手 3（生成）を呼ばずに周を終了する。
          return evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds })
        }
      }
    }

    // 手 3: 生成
    const sub3 = 'generate'
    const s3 = latestSettledHand(runRows, { stage, entry, round, hand: 3, subkind: sub3 })
    const v3 = resolveVersions(currentVersions, { stage, hand: 3, subkind: sub3 })
    if (!s3 || (s3.versions && v3 && s3.versions.basis !== v3.basis)) {
      return {
        action: 'hand',
        stage,
        entry,
        round,
        hand: 3,
        subkind: sub3,
        subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 3, subkind: sub3 }),
        skill: spec.generator,
        versions: v3,
      }
    }
  }

  // 手 4: 検証（機械先・LLM 後）
  if (spec.checks && spec.checks.hand4) {
    for (const checkName of arr(spec.checks.hand4.machine)) {
      const sub = `machine:${checkName}`
      const s = latestSettledHand(runRows, { stage, entry, round, hand: 4, subkind: sub })
      const v = resolveVersions(currentVersions, { stage, hand: 4, subkind: sub, check: checkName })
      if (!s || !versionsMatch(s.versions, v)) {
        return {
          action: 'hand',
          stage,
          entry,
          round,
          hand: 4,
          subkind: sub,
          method: 'machine',
          check: checkName,
          subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 4, subkind: sub }),
          versions: v,
        }
      }
      const rec = findCheckRecord(findings, { run: todo.run, stage, entry, round, hand: 4, check: checkName })
      if (!rec) return missingRecord({ stage, entry, round, hand: 4, check: checkName })
      if (arr(rec.data.findings).some((f) => blocksCurrentStage(todo, stage, f))) {
        // 機械検査が落ちた周は LLM を呼ばずに周を終了する。
        return evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds })
      }
    }

    if (spec.checks.hand4.llm) {
      const sub = `llm:${spec.checks.hand4.llm}`
      const s = latestSettledHand(runRows, { stage, entry, round, hand: 4, subkind: sub })
      const v = resolveVersions(currentVersions, { stage, hand: 4, subkind: sub, check: 'llm' })
      if (!s || !versionsMatch(s.versions, v)) {
        return {
          action: 'hand',
          stage,
          entry,
          round,
          hand: 4,
          subkind: sub,
          method: 'llm',
          check: 'llm',
          skill: spec.checks.hand4.llm,
          subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 4, subkind: sub }),
          versions: v,
        }
      }
      if (!findCheckRecord(findings, { run: todo.run, stage, entry, round, hand: 4, check: 'llm' })) return missingRecord({ stage, entry, round, hand: 4, check: 'llm' })
    }

    // 再現は LLM の指摘の有無にかかわらず流す（指摘が無くても記録を書く。docs/design/loom-playbook.md「変わるもの」20）。
    if (spec.checks.hand4.repro === true) {
      const checkName = 'repro'
      const sub = `machine:${checkName}`
      const s = latestSettledHand(runRows, { stage, entry, round, hand: 4, subkind: sub })
      const v = resolveVersions(currentVersions, { stage, hand: 4, subkind: sub, check: checkName })
      if (!s || !versionsMatch(s.versions, v)) {
        return {
          action: 'hand',
          stage,
          entry,
          round,
          hand: 4,
          subkind: sub,
          method: 'machine',
          check: checkName,
          skill: 'verify',
          subject: handSubject(runRows, unsettled, { stage, entry, round, hand: 4, subkind: sub }),
          versions: v,
          repro_key: reproKey({ run: todo.run, stage, entry, round, versions: v }),
        }
      }
      if (!findCheckRecord(findings, { run: todo.run, stage, entry, round, hand: 4, check: checkName })) return missingRecord({ stage, entry, round, hand: 4, check: checkName })
    }
  }

  return evaluateRoundEnd({ todo, findings, stage, entry, round, maxRounds })
}
