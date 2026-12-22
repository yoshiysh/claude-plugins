// Issue #413 完了条件 #11・#12: audit と probe の生成物 ID 層（LAYER_IDS）移行と、引用-層ファイル照合の検証。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  AUDIT_LAYERS, KIND, LAYER_IDS, LAYER_MAP, ROUTE_LAYERS, layerQuoteProblem, readContract, readFindings,
} from '../.agents/skills/ledger/scripts/api.mjs'
import {
  C as PROBE_C, checkExamResult, groupTargetKeys, newLedger as newProbeLedger,
} from '../.agents/skills/probe/scripts/probe-core.mjs'
import { C as AUDIT_C } from '../.agents/skills/audit/scripts/audit-core.mjs'
import { cli as auditCli, defaultFile, putFile as putAuditFile, setup as auditSetup } from '../.agents/skills/audit/scripts/test-harness.mjs'

const PROBE_ROLES = {
  probe_planner: { model: 'sonnet', effort: 'medium' },
  probe_examiner: { model: 'sonnet', effort: 'medium' },
  probe_verifier: { model: 'opus', effort: 'medium' },
}

// ---------------- 完了条件 #11: probe と audit の層移行（retro 経路維持含む） ----------------

test('#11 probe: checkGroups は LAYER_IDS の群だけを受理し、旧 5 層（AUDIT_LAYERS）を拒否する', () => {
  for (const layer of LAYER_IDS) {
    const ps = PROBE_C.checkGroups({ groups: [{ id: 'G1', layer, root_cause: '原因', keys: ['F1'] }], unassigned: [] }, ['F1'])
    assert.deepEqual(ps, [], `LAYER_IDS の ${layer} が拒まれた`)
  }
  for (const old of AUDIT_LAYERS) {
    const ps = PROBE_C.checkGroups({ groups: [{ id: 'G1', layer: old, root_cause: '原因', keys: ['F1'] }], unassigned: [] }, ['F1'])
    assert.ok(ps.some((m) => m.includes('layer')), `旧 5 層 ${old} が受理された`)
  }
})

test('#11 probe: checkExamResult の added_findings は LAYER_IDS のみ受理し、旧 5 層を拒否する', () => {
  const quote = 'エラー時に終了状態 1 を返す実装になっている。'
  const read = () => quote
  const it = { verdicts: ['keep', 'drop'], readable_files: [{ id: 'U1', file: 'a.mjs', start: 1, end: 5 }], prevention: false }
  const makeRep = (layer) => ({
    verdict: 'keep',
    summary: '確認',
    quote,
    added_findings: [{
      claim: '仕様違反',
      quote,
      layer,
      severity: 'HIGH',
      confidence: 'high',
      claim_kind: 'behavior',
      evidence_level: 2,
      locations: [{ unit: 'U1', quote }],
    }],
  })
  for (const layer of LAYER_IDS) {
    assert.deepEqual(checkExamResult(it, makeRep(layer), read), [], `LAYER_IDS の ${layer} が拒まれた`)
  }
  for (const old of AUDIT_LAYERS) {
    const ps = checkExamResult(it, makeRep(old), read)
    assert.ok(ps.some((m) => m.includes('added_findings.layer')), `旧 5 層 ${old} が受理された`)
  }
})

test('#11 probe: groupTargetKeys は LAYER_IDS の確定指摘だけを選び、旧 5 層の指摘を除外する', () => {
  const mkFact = (id, layer) => ({
    id, type: 'finding', origin: 'file', unit: 'U1', claim: 'c', quote: 'q',
    subject: null, obligation: 'AC1', layer, severity: 'HIGH', confidence: 'high',
    claim_kind: 'doc_mismatch', evidence_level: 2, locations: [],
  })
  const mkIntent = (id, basis) => ({
    id, key: `finding:${basis}`, kind: 'finding', guide: 'g', verdicts: ['keep', 'drop'],
    verify: { mode: 'all', confirm_guide: null }, basis: [basis], related: [],
    omitted: 0, omitted_ids: [], omitted_more: 0, same_location: [], obligation: 'AC1', readable_files: [],
  })
  const L = newProbeLedger({
    query: {
      schema: 1, bundle_id: 'b-layer', stage_label: 'exam',
      group: { enabled: true, guide: 'g', schema_hint: '{}' },
      units: [{ id: 'U1', path: 'src/app.mjs', file: 'src/app.mjs', start: 1, end: 5, context: false }],
      facts: [mkFact('F-new', 'impl'), mkFact('F-old', '実装'), mkFact('F-old2', '方式設計')],
      intents: [mkIntent('I1', 'F-new'), mkIntent('I2', 'F-old'), mkIntent('I3', 'F-old2')],
    },
    roles: PROBE_ROLES,
  })
  for (const it of L.intents) {
    it.state = 'closed'
    it.exam = { verdict: 'keep' }
    it.confirm = { verdict: 'agree' }
  }
  assert.deepEqual(groupTargetKeys(L), ['F-new'])
})

test('#11 probe retro 経路・canon.mjs 旧定数: ROUTE_LAYERS と AUDIT_LAYERS/LAYER_MAP が P8 まで維持される', () => {
  assert.deepEqual(AUDIT_LAYERS, ['方針', '要求', '方式設計', '詳細設計', '実装'])
  assert.deepEqual(ROUTE_LAYERS, ['目標', '設計', '実装', '進め方'])
  assert.deepEqual(LAYER_MAP, { 方針: '目標', 要求: '目標', 方式設計: '設計', 詳細設計: '設計', 実装: '実装' })
  assert.deepEqual(AUDIT_C.UPPER, ['goal'])
  const factIds = new Set(['E1'])
  for (const rl of ROUTE_LAYERS) {
    const ps = PROBE_C.checkPlannedIntents({ intents: [{ basis: ['E1'], hypothesis: '仮説', layer: rl }] }, factIds)
    assert.deepEqual(ps, [], `retro 経路の ROUTE_LAYERS ${rl} が壊れている`)
  }
  const bad = PROBE_C.checkPlannedIntents({ intents: [{ basis: ['E1'], hypothesis: '仮説', layer: 'impl' }] }, factIds)
  assert.ok(bad.some((m) => m.includes('layer')), 'retro 経路は ROUTE_LAYERS の外を拒む')
})

// ---------------- 完了条件 #12: audit の層制約と引用-層ファイル照合 ----------------

test('#12 audit: layerQuoteProblem（ledger）は未登録層・別層ファイル・非逐語引用を拒否し、一致する引用のみ受理する', () => {
  const files = {
    'src/app.mjs': 'export function run() {\n  return 1 // エラー時に終了状態 1 を返す実装。\n}\n',
    'src/app.test.mjs': 'test("exit", () => { assert.equal(run(), 2) })\n',
  }
  const layerFiles = { impl: ['src/app.mjs'], test: ['src/app.test.mjs'] }
  const readText = (p) => files[p] ?? null

  assert.equal(layerQuoteProblem('impl', 'エラー時に終了状態 1 を返す実装。', 'src/app.mjs', layerFiles, readText), null)
  assert.equal(layerQuoteProblem('test', 'assert.equal(run(), 2)', 'src/app.test.mjs', layerFiles, readText), null)
  assert.equal(layerQuoteProblem('impl', '何でもよい', 'src/app.mjs', null, readText), null, 'layerFiles 未指定時はスキップ')

  const noReg = layerQuoteProblem('spec', 'エラー時に終了状態 1 を返す実装。', 'src/app.mjs', layerFiles, readText)
  assert.ok(noReg && noReg.includes('登録されていない'), `未登録層を拒否しない: ${noReg}`)

  const wrongFile = layerQuoteProblem('impl', 'assert.equal(run(), 2)', 'src/app.test.mjs', layerFiles, readText)
  assert.ok(wrongFile && wrongFile.includes('その層の生成物のファイルに無い'), `別層ファイルを拒否しない: ${wrongFile}`)

  const noQuote = layerQuoteProblem('impl', '存在しない引用の文字列です。', 'src/app.mjs', layerFiles, readText)
  assert.ok(noQuote && noQuote.includes('逐語で無い'), `非逐語引用を拒否しない: ${noQuote}`)
})

test('#12 audit CLI: file / full_review の submit は LAYER_IDS 外の層と別層ファイルの引用を拒否する', async (t) => {
  const implQuote = 'エラー時に終了状態 1 を返す実装になっている。'
  const testQuote = 'テストは終了状態 2 を期待している。'
  const files = {
    'src/app.mjs': `// ${implQuote}\nexport const code = 1\n`,
    'src/app.test.mjs': `// ${testQuote}\nexport const expected = 2\n`,
  }
  const layerFilesJson = JSON.stringify({ impl: ['src/app.mjs'], test: ['src/app.test.mjs'] })
  const s = auditSetup(t, {
    files,
    phase: 'impl',
    args: ['--stage', 'impl', '--layer-files', layerFilesJson],
  })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))

  const log = []
  let fileTries = 0
  let fullTries = 0
  await s.drive({
    full_review: () => {
      fullTries += 1
      if (fullTries === 1) {
        // 旧 5 層（方式設計）は拒否される
        return {
          findings: [{ claim: '旧層', locations: [{ unit: 'src/app.mjs', quote: implQuote }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: '方式設計', claim_kind: 'behavior', evidence_level: 2 }],
          references: [],
        }
      }
      if (fullTries === 2) {
        // 層は test だが引用元が src/app.mjs（impl のファイル）→ 拒否される
        return {
          findings: [{ claim: '別層ファイル引用', locations: [{ unit: 'src/app.mjs', quote: implQuote }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'test', claim_kind: 'behavior', evidence_level: 2 }],
          references: [],
        }
      }
      return { findings: [], references: [] }
    },
    file: ({ task }) => {
      const base = defaultFile(task)
      if (task.unit.path === 'src/app.mjs') {
        fileTries += 1
        base.seen[0].answer = 'found'
        base.seen[0].quote = implQuote
        if (fileTries === 1) {
          // 層は test だが読んでいる単位が src/app.mjs → 拒否される
          base.findings.push({ lens: base.seen[0].lens, claim: '別層ファイル', quote: implQuote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'test', claim_kind: 'behavior', evidence_level: 2 })
        } else {
          // 層もファイルも impl で一致 → 受理される
          base.findings.push({ lens: base.seen[0].lens, claim: '終了状態が 1', quote: implQuote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'behavior', evidence_level: 2 })
        }
      }
      return base
    },
  }, {
    maxSteps: 8,
    log,
    onProbe: () => null,
  })

  const fullSubmits = log.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  const fileSubmits = log.filter((e) => e.opts && e.opts.phase === 'file').flatMap((e) => e.submits)
  assert.equal(fullSubmits.length, 2, `full_review submits: ${JSON.stringify(fullSubmits)}`)
  assert.equal(fullSubmits[0].ok, false, 'full_review: 旧 5 層が通った')
  assert.ok(fullSubmits[0].problems.some((m) => m.includes('layer')))
  assert.equal(fullSubmits[1].ok, false, 'full_review: 別層ファイル引用が通った')
  assert.ok(fullSubmits[1].problems.some((m) => m.includes('生成物のファイル')))

  const rejectedFile = fileSubmits.find((r) => r.ok === false)
  assert.ok(rejectedFile, `file: 別層ファイル引用が拒否されない: ${JSON.stringify(fileSubmits)}`)
  assert.ok(rejectedFile.problems.some((m) => m.includes('生成物のファイル')))
  assert.ok(fileSubmits.some((r) => r.ok === true), 'file: 一致する層とファイルが通らない')
})

test('#12 audit CLI: import-probe は added_findings の旧 5 層と別層ファイル引用を拒否し、正常な確定指摘は write-findings で AUDIT_FINDINGS として書ける', async (t) => {
  const implQuote = 'エラー時に終了状態 1 を返す実装になっている。'
  const testQuote = 'テストは終了状態 2 を期待している。'
  const files = {
    'src/app.mjs': `// ${implQuote}\nexport const code = 1\n`,
    'src/app.test.mjs': `// ${testQuote}\nexport const expected = 2\n`,
  }
  const layerFilesJson = JSON.stringify({ impl: ['src/app.mjs'], test: ['src/app.test.mjs'] })
  // write-findings は段の手（--stage-hand）でだけ流れ、段の記録に入るのは照らす先の文（basis）を持つ文書の不一致だけ（P2c）。
  // 照らす先の文は層 impl の照らす先 docs/spec.md から引き、対象（targets）は --layer-files と同じ組にする。
  const specQuote = '仕様: エラー時は終了状態 2 を返す。'
  const s = auditSetup(t, {
    files,
    phase: 'impl',
    init: false,
    args: ['--stage', 'impl', '--layer-files', layerFilesJson],
  })
  putAuditFile(s.repo, 'docs/spec.md', `# Spec\n\n${specQuote}\n`)
  const layers = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, (o[l] || []).map((p) => path.join(s.repo, p))]))
  const stageHand = {
    frame: 'b1|c1', runnable: true, goal_text_rel: 'out/goal/goal.json',
    basis: layers({ impl: ['docs/spec.md'] }),
    targets: layers({ impl: ['src/app.mjs'], test: ['src/app.test.mjs'] }),
  }
  s.r = auditCli(...s.initArgv, '--stage-hand', JSON.stringify(stageHand))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))

  const r = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      if (task.unit.path === 'src/app.mjs') {
        base.seen[0].answer = 'found'
        base.seen[0].quote = implQuote
        base.findings.push({ lens: base.seen[0].lens, claim: '終了状態が 1', quote: implQuote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2, basis: { path: 'docs/spec.md', quote: specQuote }, need: 'counterexample' })
      }
      return base
    },
  }, { maxSteps: 6, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe')

  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  const makeAns = (added) => ({
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => ({
      intent_id: it.id,
      key: it.key,
      verdict: it.kind === 'finding' ? 'keep' : 'supported',
      summary: '確認',
      quote: implQuote,
      support: it.kind === 'goal' ? it.related : [],
      added_findings: it.kind === 'goal' && added ? [added] : [],
      confirm: it.kind === 'finding' ? { verdict: 'agree', quote: implQuote, reason: '一致' } : null,
    })),
    undecided: [],
    groups: q.group.enabled ? { groups: [{ id: '1', layer: 'impl', root_cause: '終了状態の不一致', keys: q.intents.filter((i) => i.kind === 'finding').flatMap((i) => i.basis) }], unassigned: [] } : null,
  })

  // 1) added_findings の旧 5 層を拒否
  s.putAnswer(r.probe.answer_file, makeAns({
    claim: '旧層の追加指摘', quote: implQuote, layer: '実装', obligation: 'AC1',
    severity: 'HIGH', confidence: 'high', claim_kind: 'behavior', evidence_level: 2,
    locations: [{ unit: 'src/app.mjs', quote: implQuote }],
  }))
  const badOld = auditCli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(badOld.code, 2, `import-probe: 旧 5 層が通った: ${JSON.stringify(badOld)}`)

  // 2) added_findings の別層ファイル引用を拒否（layer: test だが引用は src/app.mjs）
  s.putAnswer(r.probe.answer_file, makeAns({
    claim: '別層ファイルの追加指摘', quote: implQuote, layer: 'test', obligation: 'AC1',
    severity: 'HIGH', confidence: 'high', claim_kind: 'behavior', evidence_level: 2,
    locations: [{ unit: 'src/app.mjs', quote: implQuote }],
  }))
  const badFile = auditCli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(badFile.code, 2, `import-probe: 別層ファイル引用が通った: ${JSON.stringify(badFile)}`)

  // 3) 正常な答えを取り込み、write-findings で段の AUDIT_FINDINGS を書き出して readFindings で読める
  s.putAnswer(r.probe.answer_file, makeAns(null))
  const okImp = auditCli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(okImp.code, 0, JSON.stringify(okImp))
  // write-findings は next が complete を返した後でだけ受ける（P2c）
  const done = auditCli('next', '--state', s.state)
  assert.equal(done.stop, 'complete', JSON.stringify(done))

  const wf = auditCli('write-findings', '--state', s.state, '--stage', 'impl', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')
  assert.equal(wf.code, 0, JSON.stringify(wf))
  assert.equal(wf.file, 'findings-1-1-1-4-llm.json')
  assert.equal(wf.count, 1)

  const records = readFindings(s.state)
  assert.equal(records.length, 1)
  assert.equal(records[0].stage, 'impl')
  assert.equal(records[0].data.findings[0].layer, 'impl')
  assert.equal(records[0].data.findings[0].severity, 'high')
  assert.equal(records[0].data.findings[0].path, 'src/app.mjs')
})
