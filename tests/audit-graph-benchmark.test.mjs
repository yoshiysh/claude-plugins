// G7 (#549): 公開用の固定合成ベンチマークで、9 種注入欠陥の再現率と、グラフ導入前後の網羅性・単位ごとに列挙する参照の延べ・静的リードを検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { tmp } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import { CHANGES, buildFixture, judgeInjected, runAuditVariant, runBenchmark, runChangeBenchmark, scanFixture } from '../scripts/benchmark-audit-graph.mjs'

test('G7: 固定合成ベンチマークで 9 種欠陥の全件検出、列挙する参照の延べの削減、全単位の受理を再現できる', async (t) => {
  // 呼び出し側の run の記録の置き場には何も書かず、向き先も元に戻す
  const prevRunsRoot = process.env.LOOM_RUNS_ROOT
  t.after(() => {
    if (prevRunsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = prevRunsRoot
  })
  const runsRoot = tmp(t)
  process.env.LOOM_RUNS_ROOT = runsRoot
  const res = await runBenchmark()
  assert.equal(process.env.LOOM_RUNS_ROOT, runsRoot)
  assert.deepEqual(readdirSync(runsRoot), [])

  // 1. 注入した 9 種の欠陥を、注入した箇所との完全一致ですべて機械検出できる
  assert.equal(res.candidates.totalInjected, 9)
  assert.equal(res.candidates.detected, res.candidates.totalInjected, JSON.stringify(res.candidates.injected))
  assert.equal(res.candidates.recall, 1)

  // 2. 本番 audit の A/B 比較: どちらも全単位の読みが受理される
  const { off, on } = res.auditAB
  assert.ok(off.totalUnits > 0)
  assert.equal(off.seenUnits, off.totalUnits)
  assert.equal(on.seenUnits, on.totalUnits)
  assert.equal(on.totalUnits, off.totalUnits)

  // 3. --graph on は単位ごとに列挙する参照の延べを減らし、静的リードを probe へ連携する。
  //    全単位が 1 担当に束ねられるので、担当が読む参照の和集合は変わらない
  assert.ok(on.perTaskListedContextUnits < off.perTaskListedContextUnits, JSON.stringify(res.auditAB))
  assert.ok(res.auditAB.perTaskListedContextBytesReductionPct > 0, JSON.stringify(res.auditAB))
  assert.ok(off.claimContextBytes > 0)
  assert.equal(off.fileClaims, 1)
  assert.equal(on.fileClaims, 1)
  assert.equal(on.claimContextBytes, off.claimContextBytes)
  assert.ok(on.totalHints > off.totalHints)
  assert.ok(on.probeStaticFindings > off.probeStaticFindings)
})

test('G7: 検出結果の欠落・誤検出・値や位置のずれは、該当する種類だけを不一致にする', (t) => {
  const fixture = buildFixture(tmp(t))
  const scan = scanFixture(fixture)
  const intact = judgeInjected(scan, fixture.curDir)
  assert.deepEqual(Object.entries(intact).filter(([, ok]) => !ok), [])

  const siteOf = (s, name) => Number(Object.keys(s.sites).find((i) => s.sites[i].name === name))
  const rule = (s, r) => s.principles.filter((p) => p.rule === r)
  const dropPrinciple = (s, r, detail = '') => { s.principles = s.principles.filter((p) => !(p.rule === r && p.detail.includes(detail))) }
  const dropCycle = (s, scope) => { s.structure.cycles = s.structure.cycles.filter((c) => c.scope !== scope) }
  const dropOrphan = (s, kind, name) => { s.structure.layer_orphans = s.structure.layer_orphans.filter((o) => !(o.kind === kind && o.node === siteOf(s, name))) }

  const cases = [
    ['数値齟齬の片側の値が違う', 'numeric_conflict', (s) => { s.numeric_conflicts[0].value_b = '7' }],
    ['数値齟齬の片側の位置が違う', 'numeric_conflict', (s) => { s.numeric_conflicts[0].b = siteOf(s, '認証設計') }],
    ['切れたアンカーを見逃す', 'anchor_not_found', (s) => { s.unresolved_links = [] }],
    ['正しいアンカーを切れていると誤検出する', 'anchor_not_found', (s) => { s.unresolved_links.push({ ...s.unresolved_links[0], target: 'design-auth.md#認証設計' }) }],
    ['README への drift を見逃す', 'multi_hop_drift', (s) => { s.drift_paths = s.drift_paths.filter((d) => d.to !== siteOf(s, '認証運用')) }],
    ['設計書への drift を見逃す', 'multi_hop_drift', (s) => { s.drift_paths = s.drift_paths.filter((d) => d.to !== siteOf(s, '認証設計')) }],
    ['DRY の 30 の組を見逃す', 'dry_magic_number', (s) => dropPrinciple(s, 'dry_magic_number', ' 30 ')],
    ['DRY の 3600 の組を見逃す', 'dry_magic_number', (s) => dropPrinciple(s, 'dry_magic_number', ' 3600 ')],
    ['SSoT の散在箇所が 1 つ欠ける', 'ssot_scattered_value', (s) => { rule(s, 'ssot_scattered_value')[0].sites.pop() }],
    ['KISS を別の関数に付ける', 'kiss_parameter_count', (s) => { rule(s, 'kiss_parameter_count')[0].sites = [siteOf(s, 'verify_token')] }],
    ['YAGNI を見逃す', 'yagni_unreferenced', (s) => dropPrinciple(s, 'yagni_unreferenced')],
    ['ファイルの閉路を見逃す', 'cycle', (s) => dropCycle(s, 'file')],
    ['関数の閉路を見逃す', 'cycle', (s) => dropCycle(s, 'node')],
    ['undocumented_export の文書の無い孤立を見逃す', 'layer_orphan', (s) => dropOrphan(s, 'impl_without_doc', 'undocumented_export')],
    ['calc_invoice のテストの無い孤立を見逃す', 'layer_orphan', (s) => dropOrphan(s, 'impl_without_test', 'calc_invoice')],
    ['SP-BILL-02 の実装の無い孤立を見逃す', 'layer_orphan', (s) => dropOrphan(s, 'spec_without_impl_or_test', 'SP-BILL-02')],
  ]
  for (const [name, kind, mutate] of cases) {
    const broken = structuredClone(scan)
    mutate(broken)
    assert.deepEqual(judgeInjected(broken, fixture.curDir), { ...intact, [kind]: false }, name)
  }
  assert.deepEqual([...new Set(cases.map(([, kind]) => kind))].sort(), Object.keys(intact).sort())
})

test('G7: 担当の提出が 1 単位でも受理されなければ、監査の計測は例外になる', async (t) => {
  const root = tmp(t)
  const fixture = buildFixture(root)
  const currentTargets = { ...fixture.currentTargets, 'src/notify.py': '対象の本文に無い引用\n' }
  await assert.rejects(runAuditVariant(root, { ...fixture, currentTargets }, 'on'), /受理されていない単位がある/)
})

test('#598: 変更後の流し直しで、graph on は変わった参照を渡した単位だけを読み直し、入力の同じ読みを流し直さない', async (t) => {
  const prevRunsRoot = process.env.LOOM_RUNS_ROOT
  t.after(() => {
    if (prevRunsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = prevRunsRoot
  })
  process.env.LOOM_RUNS_ROOT = tmp(t)
  const res = await runChangeBenchmark()
  const step = (mode, id) => res[mode].steps.find((s) => s.change === id)
  const ids = (s) => s.fileUnits.map((u) => u.id)
  for (const mode of ['off', 'on']) {
    assert.deepEqual(res[mode].steps.map((s) => s.change), ['initial', ...CHANGES.map((c) => c.id)])
    const initial = step(mode, 'initial')
    const all = ids(initial)
    assert.ok(all.length > 0)
    for (const s of res[mode].steps) {
      // 入力が前の受理済みの読みと同じ担当は無く、再試行も無い。cache と金額は測らない。
      assert.equal(s.stages.file.duplicateTasks, 0, `${mode} ${s.change}`)
      assert.equal(s.total.retries, 0, `${mode} ${s.change}`)
      assert.deepEqual([s.usage.cache, s.usage.cost], [null, null])
      assert.equal(s.usage.tokensKnown, 0)
    }
    for (const change of CHANGES.filter((c) => c.file && c.file.startsWith('docs/context-'))) {
      const s = step(mode, change.id)
      // off は全ての単位に全ての参照を渡すので全て、on は 1 回目にその参照を渡した単位だけを読み直す。
      const want = mode === 'off' ? all : initial.fileUnits.filter((u) => u.context.includes(change.file)).map((u) => u.id)
      assert.deepEqual(ids(s), want, `${mode} ${change.id}`)
      // 全文レビューはグラフに依らず全ての参照を読むので、どの参照が変わっても読み直す。
      assert.equal(s.stages.full_review.tasks, 1, `${mode} ${change.id}`)
    }
    assert.deepEqual(ids(step(mode, 'target_one')), ['docs/design-auth.md'])
    assert.equal(step(mode, 'no_change').total.launches, 0)
  }
  // on でも近傍に参照が無い単位は全参照を受け取るので、どの近傍にも無い参照の変更でも 0 件にはならない。
  const unrelated = step('on', 'context_unrelated')
  assert.ok(unrelated.stages.file.tasks > 0)
  assert.ok(unrelated.stages.file.tasks < step('off', 'context_unrelated').stages.file.tasks)
  assert.ok(unrelated.stages.file.inputBytes < step('on', 'initial').stages.file.inputBytes)
})
