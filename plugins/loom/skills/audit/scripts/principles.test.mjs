// 原則の索引と観点の種（references/design.md「原則の索引と観点の種（#333）」）のテスト。
// 原則の名前の一覧はここにも書かない。置き場を一時の dir に差し替え、1 ファイル足すだけで索引に出ることを確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, defaultFile, defaultPlan, defaultUnitVerify, setup, tmp, words } from './test-harness.mjs'
import { DIR_ENV, defaultDir, loadPrinciples, principleBody, principleIndex, principleProblems } from './principles.mjs'
import { main } from './audit-cli.mjs'
import { C, checkFileResult, dedupeFindings, factsOf, findingPrincipleProblems, principlesOfFinding } from './audit-core.mjs'

const file = (use, body = '規則の本文。\n\n## 観点にするとき\n\n対象の記述を照らす。\n') => `---\nuse_when: ${use}\n---\n\n${body}`
function putDir(t, files) {
  const d = tmp(t)
  for (const [n, txt] of Object.entries(files)) writeFileSync(path.join(d, `${n}.md`), txt)
  return d
}
function withDir(t, dir) {
  const prev = process.env[DIR_ENV]
  process.env[DIR_ENV] = dir
  t.after(() => { if (prev === undefined) delete process.env[DIR_ENV]; else process.env[DIR_ENV] = prev })
}

test('索引: 原則を 1 ファイル足すだけで索引と本文の引きに出る（コードを触らない）', (t) => {
  const dir = putDir(t, { 'one-rule': file('一つ目を使うとき') })
  assert.deepEqual(principleIndex(loadPrinciples(dir)), [{ name: 'one-rule', use_when: '一つ目を使うとき' }])
  writeFileSync(path.join(dir, 'two-rule.md'), file('二つ目を使うとき'))
  const list = loadPrinciples(dir)
  assert.deepEqual(principleIndex(list).map((x) => x.name), ['one-rule', 'two-rule'])
  assert.equal(principleBody(list, 'two-rule').ok, true)
  assert.match(principleBody(list, 'two-rule').body, /規則の本文/)
})

test('索引: 形の合わないファイルは索引にも本文にも出さず、理由が返る', (t) => {
  const dir = putDir(t, {
    ok: file('使うとき'),
    'no-front': '本文だけ',
    'no-use': '---\nother: x\n---\n本文\n',
    'Bad_Name': file('名前が不正'),
    empty: '---\nuse_when: 空の本文\n---\n',
  })
  const list = loadPrinciples(dir)
  assert.deepEqual(principleIndex(list).map((x) => x.name), ['ok'])
  for (const n of ['no-front', 'no-use', 'Bad_Name', 'empty']) assert.equal(principleBody(list, n).ok, false, n)
  assert.equal(principleBody(list, 'missing').ok, false)
  assert.equal(principleBody(list, '../ok').ok, false)
  assert.ok(principleProblems('x', file('a'.repeat(121))).some((p) => p.includes('use_when')))
})

test('同梱の原則: 全ファイルが形に合い、1 つ以上ある', () => {
  const list = loadPrinciples(defaultDir())
  assert.ok(list.length > 0)
  for (const x of list) assert.deepEqual(x.problems, [], x.name)
  assert.equal(readdirSync(defaultDir()).filter((f) => !f.endsWith('.md')).length, 0)
})

// ---- 計画の段 ----
const lensWith = (plan, seeds) => { plan.lenses[0].seeds = seeds; return plan }
const claimWorker = (claim) => {
  const w = words(claim.submit_cmd)
  const g = (k) => w[w.indexOf(k) + 1]
  return { state: g('--state'), call: g('--call'), worker: g('--worker') }
}
const readP = (claim, name) => { const x = claimWorker(claim); return cli('principle', '--state', x.state, '--call', x.call, '--worker', x.worker, '--name', name) }

test('principle: 計画の段で本文を返し、索引は plan の query の principle_index に出る', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき'), 'beta-rule': file('乙のとき') }))
  const s = setup(t)
  let idx = null
  let got = null
  await s.drive({
    plan: ({ inputs, claim }) => {
      idx ??= inputs.principle_index
      got ??= readP(claim, 'alpha-rule')
      return defaultPlan(inputs)
    },
  }, { maxSteps: 1 })
  assert.deepEqual(idx.map((x) => x.name), ['alpha-rule', 'beta-rule'])
  assert.equal(got.ok, true)
  assert.match(got.body, /規則の本文/)
})

test('principle: 知らない名前・名前の型違い・別の call・別の worker・閉じた後は拒む', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき') }))
  const s = setup(t)
  const out = {}
  await s.drive({
    plan: ({ inputs, claim }) => {
      const x = claimWorker(claim)
      out.call = x.call
      out.worker = x.worker
      const base = ['principle', '--state', x.state]
      out.unknown = readP(claim, 'nope-rule')
      out.badType = readP(claim, '../alpha-rule')
      out.wrongCall = cli(...base, '--call', 'c-other', '--worker', x.worker, '--name', 'alpha-rule')
      out.wrongWorker = cli(...base, '--call', x.call, '--worker', 'w-none', '--name', 'alpha-rule')
      return defaultPlan(inputs)
    },
  }, { maxSteps: 1 })
  for (const k of ['unknown', 'badType', 'wrongCall', 'wrongWorker']) assert.equal(out[k].code, 2, k)
  assert.match(out.unknown.error, /知らない原則/)
  assert.match(out.wrongCall.error, /呼び出しが違う/)
  assert.match(out.wrongWorker.error, /workers に無い/)
  // 呼び出しが閉じた後（実際の id を使う。pending が無いので拒まれる）
  const after = main(['principle', '--state', s.state, '--call', out.call, '--worker', out.worker, '--name', 'alpha-rule'])
  assert.equal(after.code, 2)
})

test('plan: 読んでいない原則を seeds に挙げた計画は拒まれ、読んだ原則なら通る', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき'), 'beta-rule': file('乙のとき') }))
  const run = async (readFirst, seedName) => {
    const s = setup(t)
    const log = []
    await s.drive({
      plan: ({ inputs, claim }) => {
        if (readFirst) readP(claim, readFirst)
        return lensWith(defaultPlan(inputs), [{ principle: seedName, changed: '原則を当てて、終了状態の確認を足した' }])
      },
    }, { maxSteps: 1, log })
    return log.flatMap((e) => e.submits).filter(Boolean)
  }
  const unread = await run(null, 'alpha-rule')
  assert.equal(unread[0].ok, false)
  assert.ok(unread[0].problems.some((p) => p.includes('読んでいない原則')))
  const other = await run('beta-rule', 'alpha-rule')
  assert.equal(other[0].ok, false)
  const read = await run('alpha-rule', 'alpha-rule')
  assert.equal(read[0].ok, true, JSON.stringify(read[0]))
  const unknown = await run(null, 'ghost-rule')
  assert.ok(unknown[0].problems.some((p) => p.includes('知らない原則')))
})

test('plan: seeds の形（空の changed・重複・未知のキー・配列でない）を拒む', () => {
  const ctx = { principleNames: ['a-r'], principleReads: ['a-r'] }
  const seedsOf = (seeds) => C.checkPlan({ lenses: [{ id: 'L1', name: 'n', procedure: { enumerate: 'x', compare_with: 'y' }, goals: [], seeds }], questions: [], constraint_map: [] }, { ...ctx, lensesGiven: false, givenLensIds: [], goalItemIds: [], goalTexts: {}, constraintIds: [], defectCount: 0, defectKinds: [] }).filter((p) => /seeds|principle|原則/.test(p))
  assert.deepEqual(seedsOf([{ principle: 'a-r', changed: '変えた' }]), [])
  assert.ok(seedsOf([{ principle: 'a-r', changed: '' }]).length)
  assert.ok(seedsOf([{ principle: 'a-r', changed: 'x' }, { principle: 'a-r', changed: 'y' }]).length)
  assert.ok(seedsOf([{ principle: 'a-r', changed: 'x', extra: 1 }]).length)
  assert.ok(seedsOf('a-r').length)
})

// ---- ファイルの段 ----
test('file: 指摘は自分の観点の seeds にある原則だけを挙げられ、無い原則・対の片方・全文レビュー側は拒む', () => {
  const seeds = [{ principle: 'a-r', changed: '甲を当てた' }]
  assert.deepEqual(findingPrincipleProblems({ claim: 'x' }, 'f', seeds), [])
  assert.deepEqual(findingPrincipleProblems({ principle: 'a-r', changed: '判断が変わった' }, 'f', seeds), [])
  assert.ok(findingPrincipleProblems({ principle: 'b-r', changed: 'x' }, 'f', seeds).some((p) => p.includes('読んでいない原則')))
  assert.ok(findingPrincipleProblems({ principle: 'a-r' }, 'f', seeds).length)
  assert.ok(findingPrincipleProblems({ changed: 'x' }, 'f', seeds).length)
  assert.ok(findingPrincipleProblems({ principle: 'a-r', changed: 'x' }, 'f', null).length) // 全文レビュー・probe は書けない
})

test('静的な対: 観点の seeds がそのまま指摘の principles に写り、指摘が挙げれば指摘の対が優先される', () => {
  const lens = { id: 'L1', seeds: [{ principle: 'a-r', changed: '甲を当てた' }, { principle: 'b-r', changed: '乙を当てた' }] }
  assert.deepEqual(principlesOfFinding({ lens: 'L1' }, lens), lens.seeds)
  assert.deepEqual(principlesOfFinding({ lens: 'L1', principle: 'a-r', changed: '指摘で変わった' }, lens), [{ principle: 'a-r', changed: '指摘で変わった' }])
  assert.deepEqual(principlesOfFinding({ lens: 'L2' }, undefined), [])
  const fact = factsOf({ id: 'U1', path: 'a.md', file: 'a.md', start: 1, end: 2 }, 'R1', { findings: [{ lens: 'L1', claim: 'c', quote: 'q' }] }, [lens])[0]
  assert.deepEqual(fact.principles, lens.seeds) // factsOf が観点の seeds を静的に写す
})

test('通し: 読んだ原則を観点の種にした指摘は status の findings に principles の対で出る', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき') }))
  const s = setup(t, { files: { 'a.md': '# A\n\nエラー時に終了状態 1 を返す実装。\n' } })
  const res = await s.drive({
    plan: ({ inputs, claim }) => {
      readP(claim, 'alpha-rule')
      return lensWith(defaultPlan(inputs), [{ principle: 'alpha-rule', changed: '終了状態の確認を足した' }])
    },
    file: ({ task }) => {
      const base = defaultFile(task)
      const seen = base.seen.find((x) => x.lens === 'L1')
      seen.answer = 'found'
      base.findings.push({
        lens: 'L1', claim: '終了状態が仕様と違う', quote: 'エラー時に終了状態 1 を返す実装。', obligation: 'AC1',
        confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'behavior', evidence_level: 2,
      })
      return base
    },
  }, {
    maxSteps: 10,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      const Q = 'エラー時に終了状態 1 を返す実装。'
      const judgments = q.intents.map((it) => {
        if (it.kind === 'finding') {
          return { intent_id: it.id, key: it.key, verdict: 'keep', summary: '終了状態の不一致', quote: Q, support: [], added_findings: [], confirm: { verdict: 'agree', quote: Q, reason: '本文と一致', claim_kind: 'behavior', evidence_level: 2 } }
        }
        const verdict = it.kind === 'subject' ? 'consistent' : it.kind === 'premise' ? 'satisfied' : 'supported'
        return { intent_id: it.id, key: it.key, verdict, summary: '照合した', quote: Q, support: it.related || [], added_findings: [], confirm: null }
      })
      const keys = q.intents.filter((it) => it.kind === 'finding').flatMap((it) => it.basis)
      return { schema: 1, bundle_id: q.bundle_id, judgments, undecided: [], groups: q.group.enabled ? { groups: [{ id: '1', layer: 'impl', root_cause: '終了状態コードの不一致', keys }], unassigned: [] } : null }
    },
  })
  const st = cli('status', '--state', s.state)
  assert.equal(res.stop.stop, 'complete')
  const all = [...st.findings.confirmed, ...st.findings.unverifiable]
  assert.ok(all.length >= 1, JSON.stringify(st.findings.verdict_counts))
  assert.deepEqual(all[0].principles, [{ principle: 'alpha-rule', changed: '終了状態の確認を足した' }])
})

// ---- 起動数・役は増えない ----
test('起動数: 原則を読むのは CLI 呼びで、役は増えず、役の一覧も変わらない', () => {
  const roles = JSON.parse(readFileSync(path.join(import.meta.dirname, 'roles.json'), 'utf8'))
  assert.equal(Object.keys(roles).length, 4)
  const src = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'workflows', 'audit-run.js'), 'utf8')
  assert.equal((src.match(/\bagent\(/g) || []).length, 1) // 起動の口は 1 つのまま（原則の読みは agent を呼ばない）
})

test('読みの記録は波ごと: 前の波で読んだ原則は、計画をやり直す次の波では読み直さないと挙げられない', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき') }))
  const s = setup(t)
  const log = []
  let round = 0
  await s.drive({
    plan: ({ inputs, claim }) => {
      round += 1
      if (round === 1) readP(claim, 'alpha-rule') // 2 回目の波では読まない
      return lensWith(defaultPlan(inputs), [{ principle: 'alpha-rule', changed: '終了状態の確認を足した' }])
    },
    unit_verify: ({ inputs }) => {
      const v = defaultUnitVerify(inputs)
      if (round === 1) v.lenses.find((l) => l.unit_id === 'L1').answers.find((a) => a.question === 'Q3').answer = 'no'
      return v
    },
  }, { maxSteps: 5, log })
  const planSubmits = log.filter((e) => e.opts && e.opts.phase === 'plan').flatMap((e) => e.submits)
  assert.equal(planSubmits[0].ok, true)
  assert.ok(round >= 2, `計画が 2 回呼ばれていない: ${round}`)
  assert.equal(planSubmits[1].ok, false)
  assert.ok(planSubmits[1].problems.some((p) => p.includes('読んでいない原則')))
})

test('名寄せ: 同じ指摘にまとまるとき、対は重複なく合わさる', () => {
  const base = { verdict: 'confirmed', paths: ['a.md'], quote: 'q', claim: 'c', layer: '実装', origin: 'file', units: [] }
  const A = { principle: 'a-r', changed: '甲で変わった' }
  const B = { principle: 'b-r', changed: '乙で変わった' }
  const out = dedupeFindings({ assets: {} }, [{ ...base, id: 'F1', principles: [A] }, { ...base, id: 'F2', principles: [A, B] }, { ...base, id: 'F3' }], [])
  assert.equal(out.length, 1)
  assert.deepEqual(out[0].principles, [A, B])
})

test('file: checkFileResult は指摘の対をその観点の seeds で照らす（配線を外すと落ちる）', () => {
  const lens = { id: 'L1', name: 'n', procedure: 'p', seeds: [{ principle: 'a-r', changed: '甲を当てた' }] }
  const other = { id: 'L2', name: 'n2', procedure: 'p2', seeds: [{ principle: 'b-r', changed: '乙を当てた' }] } // 別の観点の種
  const run = (extra) => checkFileResult({ seen: [{ lens: 'L1', answer: 'checked' }], findings: [{ lens: 'L1', claim: 'c', quote: 'q', ...extra }] }, { unitText: 'q', lenses: [lens, other], obligationIds: [] })
  const bad = run({ principle: 'b-r', changed: 'x' })
  assert.ok(bad.some((p) => p.includes('読んでいない原則')), bad.join('\n')) // b-r は L2 の種だが、L1 の指摘は挙げられない
  assert.ok(!run({ principle: 'a-r', changed: 'x' }).some((p) => p.includes('原則')))
})

test('観点の同一性: seeds だけが違う観点は同じ鍵で、検証し直しの波を開かない', () => {
  const l = { id: 'L1', name: 'n', procedure: 'p' }
  assert.equal(C.unitKey(l), C.unitKey({ ...l, seeds: [{ principle: 'a-r', changed: 'x' }] }))
  assert.notEqual(C.unitKey(l), C.unitKey({ ...l, procedure: 'q' }))
})

test('--lenses の観点は seeds を持てない（読みの関門を通らずに指摘と出力へ載せない）', (t) => {
  const f = path.join(tmp(t), 'lenses.json')
  writeFileSync(f, JSON.stringify({ lenses: [{ id: 'U1', name: 'n', procedure: 'p', seeds: [{ principle: 'a-r', changed: 'x' }] }] }))
  const r = setup(t, { args: ['--lenses', f] }).r
  assert.equal(r.code, 2)
  assert.match(JSON.stringify(r), /seeds を持てない/)
})

test('principle: 計画の段でない段（unit_verify）の worker は読めず、段の理由で拒まれる', async (t) => {
  withDir(t, putDir(t, { 'alpha-rule': file('甲のとき') }))
  const s = setup(t)
  let r = null
  await s.drive({
    plan: ({ inputs }) => defaultPlan(inputs),
    unit_verify: ({ inputs, claim }) => { r ??= readP(claim, 'alpha-rule'); return defaultUnitVerify(inputs) },
  }, { maxSteps: 2 })
  assert.ok(r, 'unit_verify の段に届いた')
  assert.equal(r.code, 2)
  assert.match(JSON.stringify(r), /計画の段だけ/)
})
