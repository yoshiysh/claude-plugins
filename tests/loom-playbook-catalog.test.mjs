import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LAYER_IDS, LAYER_STAGE, afterRound } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { CHECK_NEEDS, PLAYBOOKS, STAGE_SPECS } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { deriveCheckSpec } from '../plugins/loom/skills/loom/scripts/review-target.mjs'
import { applyRoundEnd, decidePlaybook, expandTodo, makerSkills, stageSpecsFor } from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { CATALOG_SCHEMA, buildCatalog, lookup } from '../plugins/loom/skills/loom/scripts/playbook-catalog.mjs'

const CLI = fileURLToPath(new URL('../plugins/loom/skills/loom/scripts/playbook-catalog.mjs', import.meta.url))
const cli = (args, cwd) => {
  const r = spawnSync(CLI, args, { encoding: 'utf8', cwd })
  return { code: r.status, out: JSON.parse(r.stdout) }
}

// 独立の next（decidePlaybook）を、どの手も指摘 0 件で確定する黒板で最後まで流し、返った手の並びを集める。
const V = { goal: 'g1', basis: 'b1', target: 't1', check: 'c1' }
function walk({ playbook, skips = [], have = [], layers = null, stopAtRoundEnd = null }) {
  const ex = expandTodo({ playbookId: playbook, goal: null, skips, existingArtifacts: have })
  assert.equal(ex.ok, true, JSON.stringify(ex.problems))
  let todo = ex.todo
  const specs = layers ? { ...STAGE_SPECS, check: deriveCheckSpec({ layers, stageSpecs: STAGE_SPECS, lacking: () => null }).spec } : stageSpecsFor(todo)
  const rows = []
  const findings = []
  const seen = []
  for (let n = 0; n < 200; n++) {
    const d = decidePlaybook({ todo, findings, runRows: rows, currentVersions: V, stageSpecs: specs })
    if (d.action === 'hand') {
      seen.push({ stage: d.stage, hand: d.hand, subkind: d.subkind, skill: d.skill })
      rows.push({ seq: rows.length + 1, kind: 'settle', stage: d.stage, round: d.round, subject: d.subject, versions: d.versions, refs: [`subkind:${d.subkind}`] })
      if (d.hand === 2 || d.hand === 4) {
        const file = `findings-${todo.run}-${d.entry}-${d.round}-${d.hand}-${d.check}.json`
        findings.push({ stage: d.stage, file, data: { schema: 1, run: todo.run, entry: d.entry, round: d.round, hand: d.hand, check: d.check, method: d.method, findings: [] } })
      }
      continue
    }
    if (d.action === 'round_end') {
      assert.equal(d.outcome, 'pass', JSON.stringify(d))
      if (stopAtRoundEnd === d.stage) return { seen, todo, rows, findings, specs, end: d }
      todo = applyRoundEnd(todo, d)
      continue
    }
    assert.equal(d.stop, 'complete', JSON.stringify(d))
    return { seen, todo, rows, findings, specs }
  }
  assert.fail('next が 200 手で終わらない')
}
const flat = (stages) => stages.filter((s) => s.state !== 'skipped').flatMap((s) => s.hands.map((h) => ({ stage: s.stage, hand: h.hand, subkind: h.subkind, skills: h.skills })))
const key = (h) => `${h.stage}/${h.hand}/${h.subkind}`

const CASES = [
  { name: 'create', playbook: 'create' },
  { name: 'fix', playbook: 'fix' },
  { name: 'create で test を外す', playbook: 'create', skips: [{ stage: 'test', reason: '試験なし' }] },
  { name: 'create で prd・spec を外し黒板に在る', playbook: 'create', skips: [{ stage: 'prd', reason: 'r' }, { stage: 'spec', reason: 'r' }], have: ['prd', 'spec'] },
  { name: 'review（対象の層なし）', playbook: 'review' },
  { name: 'review（impl と spec の層）', playbook: 'review', layers: ['impl', 'spec'] },
  { name: 'review（design の層）', playbook: 'review', layers: ['design'] },
]

for (const c of CASES) {
  test(`目録の手の並びは next が実際に返す手の並びと一致する: ${c.name}`, () => {
    const { seen } = walk(c)
    const r = lookup({ schema: CATALOG_SCHEMA, playbook: c.playbook, skips: c.skips, have: c.have, layers: c.layers })
    assert.equal(r.ok, true)
    const cat = flat(r.stages)
    assert.deepEqual(seen.map(key), cat.map(key))
    // 担うスキル: 設計・生成の手は next の skill（段の designer・generator）、検査の手は next が渡す skill を含む。
    seen.forEach((s, i) => {
      if (s.hand === 1 || s.hand === 3) assert.deepEqual(cat[i].skills, makerSkills(s.skill))
      else if (s.skill) assert.ok(cat[i].skills.includes(s.skill), key(s))
    })
  })
}

test('goal_coverage は外していない最後の段にだけ付き、外す段で位置が変わる', () => {
  const last = (r) => r.stages.filter((s) => s.hands.some((h) => h.check === 'goal_coverage')).map((s) => s.stage)
  assert.deepEqual(last(lookup({ schema: 1, playbook: 'create' })), ['impl'])
  const { seen } = walk({ playbook: 'create' })
  assert.deepEqual(seen.filter((s) => s.subkind === 'machine:goal_coverage').map((s) => s.stage), ['impl'])
  assert.deepEqual(last(lookup({ schema: 1, playbook: 'review' })), [])
})

// 版の変化: 目録の rerunOn から、流し直す最初の手を予言し、next の答えと比べる。
for (const changed of ['basis', 'target', 'check', 'goal']) {
  test(`版 ${changed} だけが変わると、rerunOn にそれを持つ最初の手から流し直す`, () => {
    const skips = [{ stage: 'prd', reason: 'r' }, { stage: 'spec', reason: 'r' }, { stage: 'test', reason: 'r' }]
    const w = walk({ playbook: 'create', skips, have: ['prd', 'spec'], stopAtRoundEnd: 'impl' })
    const hands = lookup({ schema: 1, playbook: 'create', stage: 'impl', skips, have: ['prd', 'spec'] }).stages[0].hands
    const expected = hands.find((h) => h.rerunOn.includes(changed))
    const d = decidePlaybook({ todo: w.todo, findings: w.findings, runRows: w.rows, currentVersions: { ...V, [changed]: `${V[changed]}-2` }, stageSpecs: w.specs })
    if (expected) assert.deepEqual([d.action, d.hand, d.subkind], ['hand', expected.hand, expected.subkind])
    else assert.deepEqual([d.action, d.outcome], ['round_end', 'pass'])
  })
}

test('有限の列挙: 全ての playbook・段・手の組は、目録の手か undefined_hand のどちらかになる', () => {
  const tried = ['0', '1', '2', '3', '4', '5', 'probe', 'x']
  let count = 0
  for (const pb of PLAYBOOKS) {
    for (const stage of pb.stages) {
      const defined = STAGE_SPECS[stage].verifyOnly ? ['4'] : ['1', '2', '3', '4', 'probe']
      for (const hand of tried) {
        const r = lookup({ schema: 1, playbook: pb.id, stage, hand })
        count++
        if (defined.includes(hand)) {
          assert.equal(r.ok, true, `${pb.id}/${stage}/${hand}`)
          const hs = [...r.stages[0].hands, ...r.stages[0].conditionalHands]
          assert.ok(hs.length > 0 && hs.every((h) => String(h.hand) === hand))
        } else assert.equal(r.code, 'undefined_hand', `${pb.id}/${stage}/${hand}`)
      }
    }
  }
  assert.equal(count, PLAYBOOKS.reduce((n, pb) => n + pb.stages.length, 0) * tried.length)
})

test('書く先: 段の成果の層はちょうど一つの設計・生成の手が書き、検査の手は証拠だけを書く', () => {
  for (const pb of buildCatalog().playbooks) {
    for (const s of pb.stages) {
      const targets = s.hands.flatMap((h) => h.writes.target)
      assert.deepEqual([...targets].sort(), s.verifyOnly ? [] : [...s.artifact].sort(), `${pb.id}/${s.stage}`)
      for (const h of s.hands.filter((x) => x.method !== 'maker')) {
        assert.deepEqual([h.writes.target, h.writes.evidence, h.independence.separateContext], [[], 'findings', h.method === 'llm' ? true : null])
      }
    }
  }
  const analyze = lookup({ schema: 1, playbook: 'fix', stage: 'analyze', hand: 4 }).stages[0].hands
  assert.equal(analyze.find((h) => h.subkind === 'machine:repro').independence.sharesSkillWithMaker, true)
})

test('別の context の要求は LLM の検査の手にだけ付き、機械の検査では null', () => {
  const hands = lookup({ schema: 1, playbook: 'create', stage: 'impl' }).stages[0].hands
  assert.deepEqual(hands.map((h) => [`${h.hand}:${h.subkind}`, h.independence && h.independence.separateContext]), [
    ['1:design', null],
    ['2:machine:design_spec', null], ['2:machine:design_trace', null], ['2:llm:audit', true],
    ['3:generate', null],
    ['4:machine:impl_ownership', null], ['4:machine:full', null], ['4:llm:audit', true], ['4:machine:repro', null], ['4:machine:goal_coverage', null],
  ])
  const review = lookup({ schema: 1, playbook: 'review', layers: ['impl'] }).stages[0].hands
  assert.deepEqual(review.map((h) => [h.method, h.independence.separateContext]), [['machine', null], ['machine', null], ['llm', true], ['machine', null]])
})

const ANY = ['round_limit', 'same_state', 'reorder_limit']
const LAST = ['round_limit', 'same_state']
const PROBE_CASES = [
  { name: 'create', playbook: 'create', when: { prd: ANY, spec: ANY, test: ANY, impl: LAST } },
  { name: 'fix', playbook: 'fix', when: { analyze: ANY, prd: ANY, spec: ANY, test: ANY, impl: LAST } },
  { name: 'create で最後の段 impl を外す', playbook: 'create', skips: [{ stage: 'impl', reason: 'r' }], when: { prd: ANY, spec: ANY, test: ANY, impl: LAST } },
]

// 外していない段から始め、各段の周に各層の指摘を 1 件置いて afterRound に流し、並べ直しの from の持ち主になる段を集める。戻った段（revive）も周を回す。
function reorderOwners(todo) {
  const running = todo.items.filter((i) => i.state !== 'skipped').map((i) => i.stage)
  const owners = new Set()
  for (const stage of running) {
    for (const layer of LAYER_IDS) {
      const finding = { id: 'f1', layer, severity: 'high', claim: 'c', path: 'p', quote: 'q' }
      const data = { schema: 1, run: todo.run, entry: 1, round: 1, hand: 4, check: 'llm', method: 'llm', findings: [finding] }
      const r = afterRound(todo, [{ stage, file: `findings-${todo.run}-1-1-4-llm.json`, data }], stage)
      running.push(...r.revive.filter((s) => !running.includes(s)))
      if (r.kind === 'reorder') owners.add(LAYER_STAGE[r.from])
    }
  }
  return todo.items.map((i) => i.stage).filter((s) => owners.has(s))
}

for (const c of PROBE_CASES) {
  test(`probe の打ち切りの理由: reorder_limit は後ろの段から並べ直されうる段にだけ付く: ${c.name}`, () => {
    const { stages } = lookup({ schema: 1, playbook: c.playbook, skips: c.skips })
    assert.deepEqual(Object.fromEntries(stages.map((s) => [s.stage, s.conditionalHands.flatMap((h) => h.when)])), c.when)
    const { todo } = expandTodo({ playbookId: c.playbook, goal: null, skips: c.skips })
    assert.deepEqual(stages.filter((s) => s.conditionalHands[0].when.includes('reorder_limit')).map((s) => s.stage), reorderOwners(todo))
  })
}

test('CLI: list は版付きの目録を返し、次を決める権限を持たないと明示する', () => {
  const r = cli(['list'])
  assert.equal(r.code, 0)
  assert.equal(r.out.schema, CATALOG_SCHEMA)
  assert.deepEqual([r.out.authority.role, r.out.authority.orchestrates], ['descriptive', false])
  assert.deepEqual(r.out.playbooks.map((p) => p.id), PLAYBOOKS.map((p) => p.id))
})

const CLI_CASES = [
  { name: 'impl の手 4', args: ['lookup', '--schema', '1', '--playbook', 'create', '--stage', 'impl', '--hand', '4'], code: 0, check: (o) => assert.ok(o.stages[0].hands.every((h) => h.hand === 4)) },
  { name: 'test を外すと impl の照らす先から test を落とす', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'test:試験なし'], code: 0, check: (o) => assert.deepEqual(o.omittedBasis, ['test']) },
  { name: '黒板に在る層で prd・spec を外せる', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'prd:r', '--skip', 'spec:r', '--have', 'prd', '--have', 'spec'], code: 0, check: (o) => assert.deepEqual(o.skipped.map((s) => s.stage), ['prd', 'spec']) },
  { name: '版の指定が無い', args: ['lookup', '--playbook', 'create'], code: 1, err: 'unknown_schema' },
  { name: '未知の版', args: ['lookup', '--schema', '2', '--playbook', 'create'], code: 1, err: 'unknown_schema' },
  { name: '版が数でない', args: ['lookup', '--schema', 'v1', '--playbook', 'create'], code: 1, err: 'unknown_schema' },
  { name: '未知の playbook', args: ['lookup', '--schema', '1', '--playbook', 'nope'], code: 1, err: 'unknown_playbook' },
  { name: 'playbook に無い段', args: ['lookup', '--schema', '1', '--playbook', 'create', '--stage', 'analyze'], code: 1, err: 'stage_not_in_playbook' },
  { name: 'check の手 2', args: ['lookup', '--schema', '1', '--playbook', 'review', '--stage', 'check', '--hand', '2'], code: 1, err: 'undefined_hand' },
  { name: 'check の probe', args: ['lookup', '--schema', '1', '--playbook', 'review', '--stage', 'check', '--hand', 'probe'], code: 1, err: 'undefined_hand' },
  { name: '照らす先の欠け', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'prd:r', '--skip', 'spec:r'], code: 1, err: 'missing_prerequisite' },
  { name: '確かめるだけの段は外せない', args: ['lookup', '--schema', '1', '--playbook', 'review', '--skip', 'check:r'], code: 1, err: 'missing_prerequisite' },
  { name: 'goal は黒板に在る層として渡せる', args: ['lookup', '--schema', '1', '--playbook', 'create', '--have', 'goal'], code: 0, check: (o) => assert.deepEqual(o.stages.map((s) => s.stage), ['prd', 'spec', 'test', 'impl']) },
  { name: '外す段が playbook に無い', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'tset:r'], code: 1, err: 'stage_not_in_playbook' },
  { name: '同じ段を重ねて外す', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'test:a', '--skip', 'test:b'], code: 2, err: 'bad_argument' },
  { name: '外す理由が無い', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'test:'], code: 2, err: 'bad_argument' },
  { name: '外す理由が空白だけ', args: ['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'test:  '], code: 2, err: 'bad_argument' },
  { name: '黒板に在る層が未知', args: ['lookup', '--schema', '1', '--playbook', 'create', '--have', 'nope'], code: 2, err: 'bad_argument' },
  { name: '未知の引数', args: ['lookup', '--schema', '1', '--playbook', 'create', '--route', 'x'], code: 2, err: 'bad_argument' },
  { name: '段の無い手', args: ['lookup', '--schema', '1', '--playbook', 'create', '--hand', '1'], code: 2, err: 'bad_argument' },
  { name: '未知のコマンド', args: ['run'], code: 2, err: 'bad_argument' },
]

for (const c of CLI_CASES) {
  test(`CLI lookup: ${c.name}`, () => {
    const r = cli(c.args)
    assert.equal(r.code, c.code)
    if (c.err) assert.deepEqual([r.out.ok, r.out.code], [false, c.err])
    else c.check(r.out)
  })
}

test('CLI: symlink 越しに起動しても目録を返す', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../.agents/skills/loom/scripts/playbook-catalog.mjs', import.meta.url)), 'list'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), buildCatalog())
})

// 古い Node には import.meta.main が無い。読み込みの hook でそれを消し、同じ環境を作る。
const WITHOUT_META_MAIN = `data:text/javascript,${encodeURIComponent(`
import module from 'node:module'
module.registerHooks?.({
  load(url, context, next) {
    const r = next(url, context)
    return url.endsWith('/playbook-catalog.mjs') ? { ...r, source: Buffer.from(r.source).toString().replace('\\n', '\\ndelete import.meta.main;\\n') } : r
  },
})`)}`
test('CLI: import.meta.main の無い Node でも目録を返す', () => {
  const r = spawnSync(process.execPath, ['--import', WITHOUT_META_MAIN, CLI, 'list'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), buildCatalog())
})

test('CLI は作業ディレクトリに何も書かない', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-catalog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cli(['list'], dir)
  cli(['lookup', '--schema', '1', '--playbook', 'fix', '--stage', 'impl'], dir)
  assert.deepEqual(readdirSync(dir), [])
})

test('手 1 の書く先: test・analyze・impl の設計の契約を示す', () => {
  const w = (pb, stage) => lookup({ schema: 1, playbook: pb, stage, hand: 1 }).stages[0].hands[0].writes.designContracts
  assert.deepEqual(w('create', 'test'), ['out/test/design.json'])
  assert.deepEqual(w('fix', 'analyze'), ['out/analyze/design.json'])
  assert.deepEqual(w('create', 'impl'), ['out/design/design.json'])
  assert.deepEqual(w('fix', 'impl'), ['out/design/design.json'])
  assert.deepEqual(w('create', 'spec'), [...STAGE_SPECS.spec.designContracts])
})

test('基準の種類: requiredForCriteria を示し、--criterion で要る段を外す照会を断る', () => {
  const r = lookup({ schema: 1, playbook: 'create', stage: 'test' })
  assert.deepEqual(r.stages[0].requiredForCriteria, [...STAGE_SPECS.test.requiredForCriteria])
  const skips = [{ stage: 'test', reason: 'r' }]
  assert.equal(lookup({ schema: 1, playbook: 'create', skips }).ok, true)
  assert.equal(lookup({ schema: 1, playbook: 'create', skips, criteria: ['repro'] }).code, 'missing_prerequisite')
  assert.equal(lookup({ schema: 1, playbook: 'create', criteria: ['nope'] }).code, 'bad_argument')
  const c = cli(['lookup', '--schema', '1', '--playbook', 'create', '--skip', 'test:r', '--criterion', 'repro'])
  assert.deepEqual([c.code, c.out.code], [1, 'missing_prerequisite'])
})

test('review の検査は前提（CHECK_NEEDS）を示す', () => {
  const s = buildCatalog().playbooks.find((p) => p.id === 'review').stages[0]
  for (const { checks } of s.hand4DerivedByLayer) for (const c of checks) assert.deepEqual(c.needs, [...(CHECK_NEEDS[c.check] ?? [])])
  const r = lookup({ schema: 1, playbook: 'review', layers: ['impl'] }).stages[0].hands
  for (const h of r.filter((x) => x.check)) assert.deepEqual(h.needs, [...(CHECK_NEEDS[h.check] ?? [])])
})

test('review の層ごとの検査は、buildCatalog に渡した段の data から導く', () => {
  const { spec } = STAGE_SPECS
  const stageSpecs = { ...STAGE_SPECS, spec: { ...spec, checks: { ...spec.checks, hand4: { ...spec.checks.hand4, machine: [] } } } }
  const specChecks = (catalog) => catalog.playbooks.find((p) => p.id === 'review').stages[0].hand4DerivedByLayer.find((l) => l.layer === 'spec').checks.map((c) => c.check)
  assert.deepEqual(specChecks(buildCatalog()), ['case_coverage'])
  assert.deepEqual(specChecks(buildCatalog({ stageSpecs })), [])
})

test('lookup は不正な層・review 以外への層・段の無い手を断る', () => {
  for (const layers of [['constructor'], ['__proto__'], ['toString']]) assert.equal(lookup({ schema: 1, playbook: 'review', layers }).code, 'bad_argument')
  assert.equal(lookup({ schema: 1, playbook: 'create', layers: ['impl'] }).code, 'bad_argument')
  assert.equal(lookup({ schema: 1, playbook: 'create', hand: 1 }).code, 'bad_argument')
  const c = cli(['lookup', '--schema', '1', '--playbook', 'review', '--layer', 'constructor'])
  assert.deepEqual([c.code, c.out.code], [2, 'bad_argument'])
})
