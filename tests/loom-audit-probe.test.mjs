// S4 結合テスト: audit と retro の PROBE_QUERY を本物の probe（probe-cli.mjs + probe-run.js）で処理し、
// 契約ファイル経由で確定指摘・群・判定できなかった意図（undecided）が正しく出ることを検証する。
// INV-1 により複数スキルを跨ぐテストはリポジトリ直下 tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { defaultFile, setup as setupAudit } from '../.agents/skills/audit/scripts/test-harness.mjs'
import { cli as probeCli, drive as driveProbe } from '../.agents/skills/probe/scripts/test-harness.mjs'
import { completed, ev, initRetro, makeSingles, next as retroNext, ok, queryOf, world } from '../.agents/skills/retro/scripts/runs-test-harness.mjs'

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
        layer: 'impl',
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
          groups: [{ id: 'G1', layer: 'impl', root_cause: 'エラー時終了状態の仕様違反', keys: inputs.keys }],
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
        layer: 'impl',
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

test('retro + probe 結合: retro の問いを本物の probe が計画→判定→確認し、原因と改善案が retro の報告に載る', async (t) => {
  const w = world(t)
  const text = '検査 lint が終了コード 1 で落ちた'
  makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [ev(1, 'check_failed', text)] }]])
  const r = initRetro(w)
  assert.equal(ok(retroNext(w, r)).step, 'probe')
  const q = queryOf(r)
  const event = q.facts[0].id

  const old = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = w.runs
  t.after(() => { if (old === undefined) delete process.env.LOOM_RUNS_ROOT; else process.env.LOOM_RUNS_ROOT = old })
  await runRealProbe(r.board, q.bundle_id, w.d, {
    plan: () => ({ intents: [{ basis: [event], hypothesis: '保存の前に lint を流していない' }] }),
    exam: () => ({
      verdict: 'supported', summary: '保存の前に lint を流す手順が無い', quote: text, support: [event], added_findings: [],
      prevention: { level: 'structure', proposal: '保存の口で lint を必ず流す', evidence_event: event, why_not_higher: null, deep_dig: false, cheap_signal: null },
    }),
    confirm: () => ({ verdict: 'agree', quote: text, reason: '記録と一致する' }),
  })

  const report = completed(w, r)
  assert.deepEqual(report.causes.map((c) => [c.summary, c.basis]), [['保存の前に lint を流す手順が無い', [event]]])
  assert.deepEqual(report.improvements.map((x) => [x.level, x.proposal, x.evidence_event, x.cause]), [['structure', '保存の口で lint を必ず流す', event, report.causes[0].id]])
  assert.deepEqual(report.events.map((e) => [e.id, e.explained]), [[event, true]])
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
        layer: 'impl',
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
                layer: 'impl',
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
          groups: [{ id: 'G1', layer: 'impl', root_cause: '終了状態と正常時出力の仕様不足', keys: inputs.keys }],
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
