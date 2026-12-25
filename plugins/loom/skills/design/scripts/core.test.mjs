import test from 'node:test'
import assert from 'node:assert/strict'
import { C, applyRework, archProblems, dependents, designContractOf, designHash, newLedger, renderDesign, submitArch } from './design-core.mjs'

const ROLES = {
  architect: { model: 'opus', effort: 'medium' },
  unit_designer: { model: 'opus', effort: 'medium', context_tokens: 1_000_000 },
}

const LEVELS = ['high', 'medium', 'low']
const TWO_UNIT_ALTERNATIVES = {
  chosen: 'A',
  options: [
    { id: 'A', summary: '計算と入口を 2 単位に分ける', units: ['U1', 'U2'], split: '計算は U1、入口は U2', state_owner: '結果は U1 だけが持つ', ways: '検証は U1 の 1 つ', caller_knows: 'U2 は結果コードだけを知る' },
    { id: 'B', summary: '1 単位に全てを置く', units: ['U1'], split: '分けずに 1 つの単位に置く', state_owner: '結果を入口が持つ', ways: '検証の仕方が入口の中に混ざる', caller_knows: '呼び出し側が内部の状態を知る' },
  ],
  lost_on: ['caller_knows'],
  rejected_reason: '単位を分けないと呼び出し側が内部の状態を知る必要がある',
}

// 単位を足し引きした方式設計で、選んだ案の units を提出した単位に合わせる（対案の照合は別のテスト）。
const syncAlt = (a) => { const o = a.alternatives.options.find((x) => x.id === a.alternatives.chosen); if (o) o.units = a.units.map((u) => u.id); return a }
const baseArch = () => ({
  alternatives: structuredClone(TWO_UNIT_ALTERNATIVES),
  units: [
    { id: 'U1', kind: 'code', title: '土台', responsibility: 'コア処理', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' },
    { id: 'U2', kind: 'code', title: '入口', responsibility: '呼び出し', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: ['src/a.mjs'], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' },
  ],
  contracts: [
    {
      id: 'X1', subject: '結果', producer: 'U1', consumers: ['U2'],
      rows: [{ value: 'ok', producer_does: '成功を返す', handling: [{ unit: 'U2', does: '0 を返す' }] }],
    },
  ],
  copies: [
    { id: 'C1', rule: '共有定数', canonical: 'src/a.mjs', copies: ['src/b.mjs'], check: 'src/b.test.mjs' },
  ],
  boundaries: { test: 'tests/design-boundaries.test.mjs', pure: [], reason: '入出力の無い単位が無い', removes: [] },
  landings: [
    { id: 'L1', purpose: '土台を入れる', depends_on: [], units: ['U1'] },
    { id: 'L2', purpose: '入口を入れる', depends_on: ['L1'], units: ['U2'] },
  ],
  inputs_read: [],
  inputs_not_read: [],
  questions: [],
})

const baseSpec = (id = 'U1') => ({
  unit_id: id,
  spec: '仕様の本文。\n入力を処理して返す。',
  acceptance: ['正常値を返す'],
  behaviors: [{ text: '入力を処理する', accepts: [1], rows: ['X1-1'] }],
  partitions: [{ name: 'kind', values: ['a', 'b'] }],
  cases: [
    { condition: 'a のとき', expect: 'A を返す', accepts: [1], covers: ['kind=a'] },
    { condition: 'b のとき', expect: 'B を返す', accepts: [1], covers: ['kind=b'] },
  ],
  premises: [],
  unverified: [],
  allowed_optional: [],
})

test('archProblems: 正常な方式設計を通し、逆向き依存・祖先衝突・contracts/copies 違反を拒否する', () => {
  const ctx = { coverIds: ['AC1'], inputs: [], uncertainty: LEVELS }
  assert.deepEqual(archProblems(baseArch(), ctx), [])

  // 逆向き test_uses
  const badUses = baseArch()
  badUses.units[0].test_uses = ['src/b.mjs']
  assert.ok(archProblems(badUses, ctx).some((x) => x.includes('逆向きの依存')))

  // 祖先と子の衝突
  const badAnc = baseArch()
  badAnc.units[1].paths = ['src/a.mjs/sub.mjs']
  assert.ok(archProblems(badAnc, ctx).some((x) => x.includes('祖先')))

  // contracts: consumer に依存が無い
  const badCon = baseArch()
  badCon.units[1].depends_on = []
  assert.ok(archProblems(badCon, ctx).some((x) => x.includes('依存の閉包に producer')))

  // copies: check がどの単位の tests にも test_uses にも無い
  const badCopy = baseArch()
  badCopy.copies[0].check = 'src/unknown.test.mjs'
  assert.ok(archProblems(badCopy, ctx).some((x) => x.includes('一致を照らすテスト')))
})

test('archProblems: ledger の共通の規則の拒否を返し、そのとき循環の報告を重ねない。形の悪い単位でも投げない', () => {
  const ctx = { coverIds: ['AC1'], inputs: [], uncertainty: LEVELS }
  const cyclic = baseArch()
  cyclic.units[0].depends_on = ['U2']
  const cycle = 'depends_on に循環か実在しない単位がある'
  assert.ok(archProblems(cyclic, ctx).includes(cycle))
  cyclic.units[1].covers = ['AC9']
  const ps = archProblems(cyclic, ctx)
  assert.ok(ps.includes('U2: 実在しない基準・制約: AC9'), JSON.stringify(ps))
  assert.ok(!ps.includes(cycle), JSON.stringify(ps))
  for (const bad of [null, {}, { id: 'X' }, { id: 1 }, { ...baseArch().units[0] }]) {
    const a = baseArch()
    a.units.push(bad)
    assert.ok(archProblems(a, ctx).some((x) => x.startsWith('単位の id')), JSON.stringify(bad))
  }
  for (const rep of [null, {}, { units: 'x' }]) assert.ok(archProblems(rep, ctx).length)
})

test('archProblems: phase（landings）の束ね方を照らす', () => {
  const ctx = { coverIds: ['AC1'], inputs: [], uncertainty: LEVELS }
  const has = (a, s) => archProblems(syncAlt(a), ctx).some((x) => x.includes(s))
  const ok = (a) => assert.deepEqual(archProblems(syncAlt(a), ctx), [])

  // 1 つの phase に全部、依存のある 2 つの phase は通る
  const one = baseArch()
  one.landings = [{ id: 'L1', purpose: '全部', depends_on: [], units: ['U1', 'U2'] }]
  ok(one)
  ok(baseArch())

  // 互いに依存しない phase（trunk から独立）を通す
  const indep = baseArch()
  indep.units.push({ id: 'U3', kind: 'code', title: '別', responsibility: '独立', paths: ['src/c.mjs'], tests: ['src/c.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' })
  indep.landings.push({ id: 'L3', purpose: '独立に入れる', depends_on: [], units: ['U3'] })
  ok(indep)

  // 推移的に依存する phase の単位への依存を通す
  const trans = baseArch()
  trans.units.push({ id: 'U3', kind: 'code', title: '先', responsibility: '上', paths: ['src/c.mjs'], tests: ['src/c.test.mjs'], test_uses: [], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' })
  trans.landings = [
    { id: 'L1', purpose: 'a', depends_on: [], units: ['U1'] },
    { id: 'L2', purpose: 'b', depends_on: ['L1'], units: ['U2'] },
    { id: 'L3', purpose: 'c', depends_on: ['L2'], units: ['U3'] },
  ]
  ok(trans)

  const noL = baseArch(); delete noL.landings
  assert.ok(has(noL, 'landings が配列でない'))
  const empty = baseArch(); empty.landings = []
  assert.ok(has(empty, 'landings が 0 件'))
  const badId = baseArch(); badId.landings[0].id = 'P1'
  assert.ok(has(badId, 'phase の id が L<数> でない'))
  const dupId = baseArch(); dupId.landings[1].id = 'L1'
  assert.ok(has(dupId, 'phase の id の重複'))
  const noPurpose = baseArch(); noPurpose.landings[0].purpose = ' '
  assert.ok(has(noPurpose, 'purpose が空'))
  const noUnits = baseArch(); noUnits.landings.push({ id: 'L3', purpose: 'x', depends_on: [], units: [] })
  assert.ok(has(noUnits, 'units が 0 件'))
  const ghost = baseArch(); ghost.landings[0].units.push('U9')
  assert.ok(has(ghost, '実在しない単位'))
  const twice = baseArch(); twice.landings[1].units.push('U1')
  assert.ok(has(twice, '2 つの phase に入る'))
  const dupIn = baseArch(); dupIn.landings[0].units = ['U1', 'U1']
  assert.ok(has(dupIn, 'L1: units に同じ単位が重複している: U1'))
  assert.ok(!has(dupIn, '2 つの phase に入る'))
  const orphan = baseArch(); orphan.units.push({ id: 'U3', kind: 'doc', title: 'd', responsibility: 'r', paths: ['doc.md'], tests: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' })
  assert.ok(has(orphan, 'どの phase にも入らない'))
  const ghostDep = baseArch(); ghostDep.landings[1].depends_on = ['L9']
  assert.ok(has(ghostDep, '実在しない phase'))
  const self = baseArch(); self.landings[0].depends_on = ['L1']
  assert.ok(has(self, '実在しない phase か自分自身'))
  const cyc = baseArch(); cyc.landings[0].depends_on = ['L2']
  assert.ok(has(cyc, '閉路がある: L1 → L2 → L1'))
  // 閉路に入らない phase から探し始めても、閉路に入る phase だけを名指す
  const cyc3 = baseArch()
  cyc3.units.push({ id: 'U3', kind: 'doc', title: 'd', responsibility: 'r', paths: ['doc.md'], tests: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' })
  cyc3.landings = [{ id: 'L3', purpose: 'c', depends_on: ['L1'], units: ['U3'] }, { id: 'L1', purpose: 'a', depends_on: ['L2'], units: ['U1'] }, { id: 'L2', purpose: 'b', depends_on: ['L1'], units: ['U2'] }]
  assert.ok(has(cyc3, '閉路がある: L1 → L2 → L1'))
  // 形の誤りと閉路を 1 回で返す
  const both = baseArch(); both.landings[0].depends_on = ['L2']; both.landings[0].purpose = ''
  assert.ok(has(both, 'purpose が空') && has(both, '閉路'))

  // 単位の依存先が、依存しない phase にある
  const back = baseArch(); back.landings[1].depends_on = []
  assert.ok(has(back, 'U2: 依存先 U1 の phase L1 が'))
  // 逆向きに束ねた（U1 の phase が U2 の phase に依存する）
  const rev = baseArch(); rev.landings[0].depends_on = ['L2']; rev.landings[1].depends_on = []
  assert.ok(has(rev, 'U2: 依存先 U1 の phase L1 が'))

  // test_uses の持ち主が届かない phase にある（単位の依存は無いが test_uses だけ使う）
  const tu = baseArch()
  tu.units.push({ id: 'U3', kind: 'code', title: '別', responsibility: '独立', paths: ['src/c.mjs'], tests: ['src/c.test.mjs'], test_uses: ['src/a.test.mjs'], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '' })
  tu.units[2].depends_on = ['U1']
  tu.landings.push({ id: 'L3', purpose: '独立', depends_on: [], units: ['U3'] })
  assert.ok(has(tu, 'U3: 依存先 U1 の phase L1 が'))
  tu.units[2].depends_on = []
  assert.ok(has(tu, '逆向きの依存'))
  // 持ち主の無い test_uses は照らさない
  const free = baseArch(); free.units[1].test_uses = ['src/a.mjs', 'package.json']
  ok(free)
})

// 添付（ledger の attach の返り値）の見本。designContractOf は名前と指紋をそのまま契約の files に載せる。
const FILES = [
  { name: 'docs/_architecture.md', hash: 'a000000000000000' },
  { name: 'docs/U1.md', hash: 'b000000000000000' },
  { name: 'docs/U2.md', hash: 'c000000000000000' },
]
test('designContractOf: landings と landings_version を載せ、version に束ね方を入れない', () => {
  const L = newLedger({
    goal: { version: 'g1', text: 't', goal: [], criteria: [{ id: 'AC1', text: 'c', cites: [] }], constraints: [], decisions: [] },
    repo: '/tmp/repo', roles: ROLES,
  })
  const a = baseArch()
  L.arch = { alternatives: a.alternatives, contracts: a.contracts, copies: a.copies, boundaries: a.boundaries, landings: a.landings, inputs_read: [], inputs_not_read: [], questions: [] }
  for (const u of a.units) {
    L.units[u.id] = { ...u, spec: '仕様', acceptance: [{ id: `${u.id}A1`, text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [], need_design: false, rounds: 0, causes: [], tries: 0 }
    L.units[u.id].design_hash = designHash(L.units[u.id], L)
  }
  const c1 = designContractOf(L, FILES)
  // 設計の写し（S12）: files は渡した添付のまま、arch_file と units[].file は out/design/ からの名前。
  assert.deepEqual(c1.files, FILES)
  assert.equal(c1.arch_file, 'docs/_architecture.md')
  assert.deepEqual(c1.units.map((u) => u.file), ['docs/U1.md', 'docs/U2.md'])
  assert.deepEqual(c1.landings, a.landings)
  assert.match(c1.landings_version, /^[0-9a-f]{16}$/)
  L.arch.landings = [{ id: 'L1', purpose: '全部', depends_on: [], units: ['U1', 'U2'] }]
  const c2 = designContractOf(L, FILES)
  assert.equal(c2.version, c1.version)
  assert.notEqual(c2.landings_version, c1.landings_version)
  L.units.U1.responsibility = '別の責務'
  assert.notEqual(designContractOf(L, FILES).version, c1.version)

  const docs = renderDesign(L)
  assert.ok(docs['_architecture.md'].includes('## phase（着地の束）'))
  assert.ok(docs['_architecture.md'].includes('| L1 | 全部 | - | U1, U2 |'))
})

test('checkSpec: 正常な詳細設計を通し、境界行未カバー・分け方未カバー・未許可の決めきらない語を拒否する', () => {
  const u = { id: 'U1', kind: 'code' }
  const ctx = { rowIds: ['X1-1'], readable: ['src/a.mjs'] }
  assert.deepEqual(C.checkSpec(baseSpec('U1'), u, ctx), [])

  // 境界行未カバー
  const noRow = baseSpec('U1')
  noRow.behaviors[0].rows = []
  assert.ok(C.checkSpec(noRow, u, ctx).some((x) => x.includes('境界の行 X1-1')))

  // 分け方未カバー
  const noPart = baseSpec('U1')
  noPart.cases = [noPart.cases[0]]
  assert.ok(C.checkSpec(noPart, u, ctx).some((x) => x.includes('分け方の値 kind=b')))

  // 決めきらない語（未許可は拒否、allowed_optional で許可すれば通過）
  const vague = baseSpec('U1')
  vague.spec = '必要に応じて値を正規化する。'
  assert.ok(C.checkSpec(vague, u, ctx).some((x) => x.includes('必要に応じて')))
  vague.allowed_optional = [{ quote: '必要に応じて値を正規化する。', why: '入力形式ごとの判断を許す' }]
  assert.deepEqual(C.checkSpec(vague, u, ctx), [])
})

test('ARCH_INVARIANTS と LINK_PATTERN の契約', () => {
  assert.equal(C.ARCH_INVARIANTS.length, 11)
  const re = new RegExp(`^(?:${C.LINK_PATTERN})$`)
  assert.equal(re.test('X1-1'), true)
  assert.equal(re.test('U1A1'), true)
  assert.equal(re.test('U2S3'), true)
  assert.equal(re.test('X1'), false)
  assert.equal(re.test('U1C1'), false)
})

test('designHash・renderDesign・dependents・applyRework の振る舞い', () => {
  const L = newLedger({
    goal: { version: 'g1', text: 't', goal: [], criteria: [{ id: 'AC1', text: 'c', cites: [] }], constraints: [], decisions: [] },
    repo: '/tmp/repo', roles: ROLES,
  })
  const a = baseArch()
  L.arch = { alternatives: a.alternatives, contracts: a.contracts, copies: a.copies, boundaries: a.boundaries, landings: a.landings, inputs_read: [], inputs_not_read: [], questions: [] }
  for (const u of a.units) {
    L.units[u.id] = { ...u, spec: '仕様', acceptance: [{ id: `${u.id}A1`, text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [], need_design: false, rounds: 0, causes: [], tries: 0 }
    L.units[u.id].design_hash = designHash(L.units[u.id], L)
  }

  const docs = renderDesign(L)
  assert.ok(docs['_architecture.md'].includes('## 方式設計の照合が保証すること'))
  assert.ok(docs['_architecture.md'].includes('| X1-1 |'))
  assert.ok(docs['U1.md'].includes('# U1: 土台'))

  // 境界の行変更で producer と consumer の designHash が変わる
  const h1Before = designHash(L.units.U1, L)
  L.arch.contracts[0].rows[0].producer_does = '別の成功を返す'
  assert.notEqual(designHash(L.units.U1, L), h1Before)

  // dependents と applyRework（U1 を差し戻すと依存元の U2 もやり直し対象になり rounds が増える）
  assert.deepEqual(dependents(L, 'U1').sort(), ['U1', 'U2'])
  const r = applyRework(L, { units: ['U1'], causes: { U1: ['原因 1'] } })
  assert.deepEqual(r.touched.sort(), ['U1', 'U2'])
  assert.equal(L.units.U1.need_design, true)
  assert.equal(L.units.U2.need_design, true)
  assert.equal(L.units.U1.rounds, 1)
  assert.equal(L.units.U2.rounds, 1)
})

// ---------------- 振る舞いの固定（#327。test の references/design.md「振る舞いの固定（#327）」の「テストのケース」の design の表） ----------------
// 方式設計の提出（submitArch）を、振る舞い不変（kind: 'invariant'）の基準 AC1 を持つ台帳で照らす。
// submitArch は invariantIds を呼ぶ側の名前つき引数で受け、自分では L.goal を読まない（呼ぶ側の CLI は ledger の invariantIds(L.goal) で導く）。
// 台帳の goal は newLedger が要るので置くが、照らす基準は引数の invariantIds で決まる。

const goalWith = (criteria) => ({ version: 'g1', text: 't', goal: [], criteria, constraints: [], decisions: [] })
const INV_AC1 = { id: 'AC1', text: 'CLI の終了状態の今の振る舞いを変えない', cites: [], kind: 'invariant' }
const NONE_AC2 = { id: 'AC2', text: '新しい引数を受ける', cites: [], kind: 'none' }

// 台帳を作って方式設計を出す。返すのは問題の配列と台帳。
function submitPins(arch, { criteria = [INV_AC1] } = {}) {
  const L = newLedger({ goal: goalWith(criteria), repo: '/tmp/repo', roles: ROLES })
  const coverIds = criteria.map((c) => c.id)
  const invariantIds = criteria.filter((c) => c.kind === 'invariant').map((c) => c.id)
  const problems = submitArch(L, arch, { coverIds, inputs: [], readText: () => null, isDir: () => false, invariantIds })
  return { problems, L }
}
// baseArch の単位ごとに pins などを上書きした方式設計。
const archWith = (over = {}) => {
  const a = baseArch()
  a.units = a.units.map((u) => ({ ...u, ...(over[u.id] || {}) }))
  return a
}
const hasProblem = (ps, text) => ps.some((p) => p.includes(text))

test('#327 design: 振る舞い不変の基準 AC1 を covers に持つ U1 が pins: [p]、p が U1 の tests にある → 受ける。設計の契約の U1 に pins: [p]', () => {
  const { problems, L } = submitPins(archWith({ U1: { pins: ['src/a.test.mjs'] } }))
  assert.deepEqual(problems, [])
  assert.deepEqual(L.units.U1.pins, ['src/a.test.mjs'])
  assert.deepEqual(L.units.U2.pins, [])
  const d = designContractOf(L, FILES)
  assert.deepEqual(d.units.find((u) => u.id === 'U1').pins, ['src/a.test.mjs'])
  assert.deepEqual(d.units.find((u) => u.id === 'U2').pins, [])
})

test('#327 design: AC1 を covers に持つ単位がどれも pins が空 → 拒む（振る舞い不変の基準 AC1 を固定するテストのファイル（pins）を持つ単位が無い）', () => {
  const { problems } = submitPins(archWith())
  assert.ok(hasProblem(problems, '振る舞い不変の基準 AC1 を固定するテストのファイル（pins）を持つ単位が無い'), JSON.stringify(problems))
})

test('#327 design: AC1 を U1（pins が空）と U2（pins: [p]）が covers に持つ → 受ける', () => {
  const { problems, L } = submitPins(archWith({ U2: { pins: ['src/b.test.mjs'] } }))
  assert.deepEqual(problems, [])
  assert.deepEqual(L.units.U2.pins, ['src/b.test.mjs'])
})

test('#327 design: pins に自分の tests に無い path → 拒む', () => {
  const { problems } = submitPins(archWith({ U1: { pins: ['src/a.test.mjs', 'src/x.test.mjs'] } }))
  assert.ok(hasProblem(problems, 'U1: pins が tests に無い: src/x.test.mjs'), JSON.stringify(problems))
})

test('#327 design: pins の path が別の単位の test_uses にある → 拒む', () => {
  const { problems } = submitPins(archWith({ U1: { pins: ['src/a.test.mjs'] }, U2: { test_uses: ['src/a.mjs', 'src/a.test.mjs'] } }))
  assert.ok(hasProblem(problems, 'U1: pins の src/a.test.mjs が U2 の test_uses にある'), JSON.stringify(problems))
})

test('#327 design: 振る舞い不変の基準を covers に持たない単位の pins が空でない → 拒む', () => {
  const arch = archWith({ U1: { pins: ['src/a.test.mjs'] }, U2: { covers: ['AC2'], pins: ['src/b.test.mjs'] } })
  const { problems } = submitPins(arch, { criteria: [INV_AC1, NONE_AC2] })
  assert.ok(hasProblem(problems, 'U2: pins を持つが、振る舞い不変の基準を covers に持たない'), JSON.stringify(problems))
  assert.ok(!hasProblem(problems, 'U1: pins を持つが'), JSON.stringify(problems))
})

test('#327 design: 振る舞い不変の基準が無く、全ての pins が空 → 受ける（#326 までと同じ）', () => {
  const { problems, L } = submitPins(archWith(), { criteria: [{ ...INV_AC1, kind: 'none' }] })
  assert.deepEqual(problems, [])
  assert.deepEqual(L.units.U1.pins, [])
})

test('#327 design: units[].pins が無い提出 → 形の照合で拒む', () => {
  const arch = baseArch()
  delete arch.units[0].pins
  const { problems, L } = submitPins(arch, { criteria: [{ ...INV_AC1, kind: 'none' }] })
  assert.ok(hasProblem(problems, 'pins'), JSON.stringify(problems))
  assert.equal(L.arch, null, '拒んだ提出は台帳に入らない')
})

test('#327 design: 同じ単位で pins だけを変える → design_hash が変わる', () => {
  const L = newLedger({ goal: goalWith([INV_AC1]), repo: '/tmp/repo', roles: ROLES })
  const a = baseArch()
  L.arch = { alternatives: a.alternatives, contracts: a.contracts, copies: a.copies, boundaries: a.boundaries, inputs_read: [], inputs_not_read: [], questions: [] }
  const u = { ...a.units[0], spec: '仕様', acceptance: [{ id: 'U1A1', text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [] }
  const h0 = designHash({ ...u, pins: [] }, L)
  const h1 = designHash({ ...u, pins: ['src/a.test.mjs'] }, L)
  assert.notEqual(h1, h0)
  assert.equal(designHash({ ...u, pins: ['src/a.test.mjs'] }, L), h1, '同じ pins なら同じ hash')
})

// ---------------- #328 再現のファイル（repros。test の references/design.md「再現のテスト（#328）」の design の変更） ----------------
const REPRO_AC1 = { id: 'AC1', text: '症状が直る', kind: 'repro', symptom: { text: 'ボタンを押すと落ちる', cites: [] } }
function submitRepros(arch, { criteria = [REPRO_AC1], reproIds = ['AC1'] } = {}) {
  const L = newLedger({ goal: goalWith(criteria), repo: '/tmp/repo', roles: ROLES })
  const problems = submitArch(L, arch, { coverIds: criteria.map((c) => c.id), inputs: [], readText: () => null, isDir: () => false, reproIds })
  return { problems, L }
}

test('#328 design: 症状が起きた再現の基準 AC1 を covers に持つ U1 が repros: [r]、r が tests にある → 受ける。設計の契約の U1 に repros: [r]', () => {
  const { problems, L } = submitRepros(archWith({ U1: { repros: ['src/a.test.mjs'] } }))
  assert.deepEqual(problems, [])
  assert.deepEqual(L.units.U1.repros, ['src/a.test.mjs'])
  assert.deepEqual(L.units.U2.repros, [])
})

test('#328 design: 再現の基準 AC1 を covers に持つ単位がどれも repros が空 → 拒む', () => {
  const { problems } = submitRepros(archWith())
  assert.ok(hasProblem(problems, '再現の基準 AC1 の症状を再現するテストのファイル（repros）を持つ単位が無い'), JSON.stringify(problems))
})

test('#328 design: 症状が起きなかった（reproIds が空）なら repros を要求しない（未再現は修正を必須に数えない）', () => {
  const { problems } = submitRepros(archWith(), { reproIds: [] })
  assert.deepEqual(problems, [])
})

test('#328 design: repros に自分の tests に無い path → 拒む', () => {
  const { problems } = submitRepros(archWith({ U1: { repros: ['src/a.test.mjs', 'src/x.test.mjs'] } }))
  assert.ok(hasProblem(problems, 'U1: repros が tests に無い: src/x.test.mjs'), JSON.stringify(problems))
})

test('#328 design: repros と pins の両方に同じ path → 拒む', () => {
  const { problems } = submitRepros(archWith({ U1: { repros: ['src/a.test.mjs'], pins: ['src/a.test.mjs'] } }))
  assert.ok(hasProblem(problems, 'U1: repros と pins の両方に挙がっている: src/a.test.mjs'), JSON.stringify(problems))
})

test('#328 design: repros の path が別の単位の test_uses にある → 拒む', () => {
  const { problems } = submitRepros(archWith({ U1: { repros: ['src/a.test.mjs'] }, U2: { test_uses: ['src/a.mjs', 'src/a.test.mjs'] } }))
  assert.ok(hasProblem(problems, 'U1: repros の src/a.test.mjs が U2 の test_uses にある'), JSON.stringify(problems))
})

test('#328 design: 再現の基準を covers に持たない単位の repros が空でない → 拒む', () => {
  const crit = [REPRO_AC1, { id: 'AC2', text: '別', kind: 'none' }]
  const { problems } = submitRepros(archWith({ U1: { repros: ['src/a.test.mjs'] }, U2: { covers: ['AC2'], repros: ['src/b.test.mjs'] } }), { criteria: crit })
  assert.ok(hasProblem(problems, 'U2: repros を持つが、再現の基準を covers に持たない'), JSON.stringify(problems))
  assert.ok(!hasProblem(problems, 'U1: repros を持つが'), JSON.stringify(problems))
})

test('#328 design: units[].repros が無い提出 → 形の照合で拒む。台帳に入らない', () => {
  const arch = baseArch()
  delete arch.units[0].repros
  const { problems, L } = submitRepros(arch, { reproIds: [] })
  assert.ok(hasProblem(problems, 'repros'), JSON.stringify(problems))
  assert.equal(L.arch, null)
})

test('#328 design: 同じ単位で repros だけを変える → design_hash が変わる', () => {
  const L = newLedger({ goal: goalWith([REPRO_AC1]), repo: '/tmp/repo', roles: ROLES })
  const a = baseArch()
  L.arch = { alternatives: a.alternatives, contracts: a.contracts, copies: a.copies, boundaries: a.boundaries, inputs_read: [], inputs_not_read: [], questions: [] }
  const u = { ...a.units[0], spec: '仕様', acceptance: [{ id: 'U1A1', text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [] }
  assert.notEqual(designHash({ ...u, repros: ['src/a.test.mjs'] }, L), designHash({ ...u, repros: [] }, L))
})
