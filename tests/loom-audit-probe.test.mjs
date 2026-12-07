// S4 結合テスト: audit の PROBE_QUERY と retro の RETRO_QUERY を本物の probe（probe-cli.mjs + probe-run.js）で処理し、
// 契約ファイル経由で確定指摘・群・判定できなかった意図（undecided）・差し戻し先（routes.json）が正しく出ることを検証する。
// INV-1 により複数スキルを跨ぐテストはリポジトリ直下 tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { defaultFile, setup as setupAudit } from '../.agents/skills/audit/scripts/test-harness.mjs'
import { cli as probeCli, drive as driveProbe } from '../.agents/skills/probe/scripts/test-harness.mjs'
import { cli as retroCli, setup as setupRetro } from '../.agents/skills/retro/scripts/test-harness.mjs'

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

test('audit + probe 結合: goal 意図から added_findings が出ても group の照合が破綻せず確定指摘に入る', async (t) => {
  const docText = '# 仕様\n\nエラー時に終了状態 1 を返す実装になっている。\n正常時は終了状態 0 を返す。\n'
  const s = setupAudit(t, {
    phase: 'impl',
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
        groups: [{ id: 'G1', layer: '実装', root_cause: '終了状態の仕様違反', keys: inputs.keys }],
        unassigned: [],
      }),
    }),
  })

  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.findings.confirmed.length, 2)
  assert.equal(st.groups.length, 1)
})
