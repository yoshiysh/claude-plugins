// S4 結合テスト: audit の PROBE_QUERY と retro の RETRO_QUERY を本物の probe（probe-cli.mjs + probe-run.js）で処理し、
// 契約ファイル経由で確定指摘・群・判定できなかった意図（undecided）・差し戻し先（routes.json）が正しく出ることを検証する。
// INV-1 により複数スキルを跨ぐテストはリポジトリ直下 tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { defaultFile, setup as setupAudit } from '../.agents/skills/audit/scripts/test-harness.mjs'
import { cli as probeCli, drive as driveProbe } from '../.agents/skills/probe/scripts/test-harness.mjs'
import { cli as retroCli, setup as setupRetro } from '../.agents/skills/retro/scripts/test-harness.mjs'
import { computeRoutes as retroComputeRoutes, coveredBy as retroCoveredBy, layerOf as retroLayerOf, newLedger as newRetroLedger } from '../.agents/skills/retro/scripts/retro-core.mjs'
import { layerOf as buildLayerOf, route as buildRoute } from '../.agents/skills/coverage-build/scripts/build-core.mjs'

async function runRealProbe(state, bundleId, outDir, handlers) {
  const init = probeCli('init', '--state', state, '--bundle', bundleId)
  assert.equal(init.code, 0, init.error)
  let r = await driveProbe(state, handlers, { out: outDir, maxSteps: 12 })
  while (r.stop && r.stop.stop === 'blocked') {
    r = await driveProbe(state, handlers, { out: outDir, maxSteps: 12 })
  }
  assert.equal(r.stop && r.stop.stop, 'complete')
  return readContract(state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
}

test('audit + probe 結合: 確定した指摘と群が out/audit/status-<phase>.json に正しく出る', async (t) => {
  const docText = '# 仕様\n\nエラー時に終了状態 1 を返す実装になっている。\n正常時は終了状態 0 を返す。\n'
  const s = setupAudit(t, {
    phase: 'impl',
    files: { 'doc.md': docText },
  })
  assert.equal(s.r.code, 0, s.r.error)

  let probeRan = false
  const r = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      base.seen[0].answer = 'found'
      base.findings.push({
        lens: base.seen[0].lens,
        claim: 'エラー時の終了状態が 1 のままで仕様 2 と矛盾する',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        layer: '実装',
        obligation: 'AC1',
        severity: 'HIGH',
        confidence: 'high',
        claim_kind: 'doc_mismatch',
        evidence_level: 1,
      })
      return base
    },
  }, {
    onProbe: async (n) => {
      probeRan = true
      return runRealProbe(s.state, n.bundle_id, s.d, {
        exam: ({ inputs }) => ({
          verdict: inputs.intent.verdicts.includes('keep') ? 'keep' : inputs.intent.verdicts[0],
          summary: '終了状態 1 が仕様の 2 と一致していない',
          quote: 'エラー時に終了状態 1 を返す実装になっている。',
          support: inputs.basis.map((b) => b.id),
          added_findings: [],
        }),
        confirm: () => ({
          verdict: 'agree',
          quote: 'エラー時に終了状態 1 を返す実装になっている。',
          reason: '本文の記述と一致する',
        }),
        group: ({ inputs }) => ({
          groups: [{ id: 'G1', layer: '実装', root_cause: 'エラー時終了状態の仕様違反', keys: inputs.keys }],
          unassigned: [],
        }),
      })
    },
  })

  assert.equal(probeRan, true)
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.findings.confirmed.length, 1)
  assert.equal(st.findings.confirmed[0].claim, 'エラー時の終了状態が 1 のままで仕様 2 と矛盾する')
  assert.equal(st.groups.length, 1)
  assert.deepEqual(st.findings.confirmed[0].groups, [st.groups[0].id])
  assert.equal(st.undecided.length, 0)
})

test('audit + probe 結合: probe で試行上限に達した意図が out/audit/status-<phase>.json の undecided に出る', async (t) => {
  const docText = '# 仕様\n\nエラー時に終了状態 1 を返す実装になっている。\n'
  const s = setupAudit(t, {
    phase: 'design',
    files: { 'doc.md': docText },
  })
  assert.equal(s.r.code, 0, s.r.error)

  const r = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      base.seen[0].answer = 'found'
      base.findings.push({
        lens: base.seen[0].lens,
        claim: 'エラー時の終了状態が 1 のまま',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        layer: '実装',
        obligation: 'AC1',
        severity: 'HIGH',
        confidence: 'high',
        claim_kind: 'doc_mismatch',
        evidence_level: 1,
      })
      return base
    },
  }, {
    onProbe: async (n) => runRealProbe(s.state, n.bundle_id, s.d, {
      // 常に引用が本文に無い不正な提出を返し、MAX_ATTEMPTS で undecided に落とす
      exam: ({ inputs }) => ({
        verdict: inputs.intent.verdicts[0],
        summary: '判定不能な提出',
        quote: '本文には全く存在しない架空の引用文である',
        support: [],
        added_findings: [],
      }),
    }),
  })

  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-design.json' })
  assert.equal(st.findings.confirmed.length, 0)
  assert.ok(st.undecided.length >= 1)
})

test('retro + probe 結合: retro の RETRO_QUERY を本物の probe が計画→判定→確認して routes.json を確定する', async (t) => {
  const s = setupRetro(t, {
    events: [
      { id: 'E-1', gate: 'audit:impl', kind: 'finding', text: 'エラー時の終了状態 2 が 1 になっていた', layer: '実装', unit: 'U1' },
    ],
  })
  assert.equal(s.r.code, 0, s.r.error)

  const n1 = retroCli('next', '--state', s.state)
  assert.equal(n1.step, 'probe')
  assert.equal(n1.mode, 'retro')

  await runRealProbe(s.state, n1.bundle_id, s.d, {
    plan: () => ({
      intents: [{ basis: ['E-1'], hypothesis: '設計書に終了状態の契約が抜けていた', layer: '設計' }],
    }),
    exam: () => ({
      verdict: 'supported',
      summary: '設計書に終了状態 2 の契約記述が無かった',
      quote: 'エラー時の終了状態 2 が 1 になっていた',
      support: ['E-1'],
      layer: '設計',
      added_findings: [],
    }),
    confirm: () => ({
      verdict: 'agree',
      quote: 'エラー時の終了状態 2 が 1 になっていた',
      reason: '設計層の欠陥で妥当',
      layer: '設計',
    }),
  })

  const n2 = retroCli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete')
  const routes = readContract(s.state, KIND.RETRO_ROUTES)
  assert.equal(routes.routes.length, 1)
  assert.equal(routes.routes[0].layer, '設計')
  assert.equal(routes.routes[0].target, 'unit_design')
})

test('audit + probe 結合: goal 意図から added_findings が出たら全確定 ID で group 波を流し全 2 件が群に入る', async (t) => {
  const docText = '# 仕様\n\nエラー時に終了状態 1 を返す実装になっている。\n正常時は終了状態 0 を返す。\n'
  const s = setupAudit(t, {
    phase: 'impl',
    files: { 'doc.md': docText },
  })
  assert.equal(s.r.code, 0, s.r.error)

  const probeStages = []
  const r = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      base.seen[0].answer = 'found'
      base.findings.push({
        lens: base.seen[0].lens,
        claim: 'エラー時の終了状態が 1 のまま',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        layer: '実装',
        obligation: 'AC1',
        severity: 'HIGH',
        confidence: 'high',
        claim_kind: 'doc_mismatch',
        evidence_level: 1,
      })
      return base
    },
  }, {
    onProbe: async (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      probeStages.push(q.stage_label)
      return runRealProbe(s.state, n.bundle_id, s.d, {
        exam: ({ inputs }) => {
          if (inputs.intent.kind === 'goal' && inputs.intent.obligation === 'G1') {
            return {
              verdict: inputs.intent.verdicts.find((v) => v !== 'supported') || inputs.intent.verdicts[0],
              summary: '目標に対する別の欠落を検出',
              quote: '正常時は終了状態 0 を返す。',
              support: [],
              added_findings: [{
                claim: '正常時の出力仕様の記述が不足している',
                quote: '正常時は終了状態 0 を返す。',
                layer: '実装',
                obligation: 'G1',
                severity: 'MEDIUM',
                confidence: 'high',
                claim_kind: 'doc_mismatch',
                evidence_level: 1,
                locations: [{ unit: 'doc.md', quote: '正常時は終了状態 0 を返す。' }],
              }],
            }
          }
          return {
            verdict: inputs.intent.verdicts.includes('keep') ? 'keep' : inputs.intent.verdicts[0],
            summary: '終了状態 1 の不一致',
            quote: 'エラー時に終了状態 1 を返す実装になっている。',
            support: inputs.basis.map((b) => b.id),
            added_findings: [],
          }
        },
        confirm: ({ inputs }) => ({
          verdict: 'agree',
          quote: inputs.exam.quote,
          reason: '本文の記述と一致する',
        }),
        group: ({ inputs }) => ({
          groups: [{ id: 'G1', layer: '実装', root_cause: '終了状態と正常時出力の仕様不足', keys: inputs.keys }],
          unassigned: [],
        }),
      })
    },
  })

  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(probeStages, ['global', 'group'])
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.findings.confirmed.length, 2)
  assert.equal(st.groups.length, 1)
  assert.equal(st.groups[0].keys.length, 2)
  assert.ok(st.findings.confirmed.every((f) => f.groups.length === 1))
})

test('retro と coverage-build の parity: 同じ出来事・原因事実から同じ層と戻し先を出す', () => {
  const mkEvents = () => [
    { id: 'E1', gate: 'audit:impl', kind: 'finding', text: '設計の欠落', layer: '実装', unit: 'U1', test: false, groups: ['c1:impl:G1'], retro: null },
    { id: 'E2', gate: 'audit:impl', kind: 'finding', text: 'テスト誤り', layer: '実装', unit: 'U1', test: true, groups: [], retro: null },
    { id: 'E3', gate: 'audit:impl', kind: 'finding', text: '全体設計漏れ', layer: '設計', unit: null, test: false, groups: [], retro: null },
    { id: 'E4', gate: 'audit:impl', kind: 'rejected_output', text: '進め方エラー', layer: null, unit: null, test: false, groups: [], retro: null },
    { id: 'E5', gate: 'audit:impl', kind: 'finding', text: '目標の矛盾', layer: '目標', unit: null, test: false, groups: [], retro: null },
  ]
  const facts = [
    { id: 'F1', basis: ['c1:impl:G1'], cause: '単位設計が不足', layer: '設計' },
  ]

  // retro 側
  const rL = newRetroLedger({ units: [{ id: 'U1', paths: ['src/u1.mjs'], tests: ['src/u1.test.mjs'] }] })
  rL.collected = mkEvents()
  rL.facts = facts.map((f) => ({ ...f, intent_id: 'I1' }))
  const rOut = retroComputeRoutes(rL, rL.collected)

  // coverage-build 側
  const bL = {
    cycle: 1, mode: 'review', events: mkEvents(), facts: [...facts],
    units: { U1: { id: 'U1', state: 'done' } },
    routes: [], human: [], notes: [], retro: { rounds: 0, dry: 0, due: true, open: null },
    config: { max_cycles: 5 },
  }
  buildRoute(bL)

  // 全出来事で layer が一致すること
  for (const e of mkEvents()) {
    const rRow = rOut.routes.find((x) => x.event_id === e.id)
    const bRow = bL.routes.find((x) => x.event === e.id)
    assert.equal(rRow.layer, bRow.layer, `layer(${e.id})`)
    assert.equal(retroLayerOf(e, retroCoveredBy(rL).get(e.id) || []), buildLayerOf(e, e.id === 'E1' ? facts : []))
  }
  // 戻し先 target が coverage-build のルール（arch / unit_design / unit_test / notes / goal）と一致すること
  const byId = Object.fromEntries(rOut.routes.map((x) => [x.event_id, x.target]))
  assert.deepEqual(byId, { E1: 'unit_design', E2: 'unit_test', E3: 'arch', E4: 'notes', E5: 'goal' })
})
