import test from 'node:test'
import assert from 'node:assert/strict'
import { C, archProblems, designContractOf, designHash, newLedger, renderDesign, submitArch, uncertaintyLevels } from './design-core.mjs'
import { UNCERTAINTY } from '../../ledger/scripts/api.mjs'
import { defaultArch, setup } from './test-harness.mjs'

// 方式設計の対案（#331）。受け入れ基準 (a): 対案の無い方式設計を design の照合が拒む。
const ROLES = { architect: { model: 'opus', effort: 'medium' }, unit_designer: { model: 'opus', effort: 'medium', context_tokens: 1_000_000 } }
const LEVELS = [...UNCERTAINTY]
const ctx = { coverIds: ['AC1', 'D1'], inputs: [], uncertainty: LEVELS }
const arch = () => structuredClone(defaultArch({ input_paths: [] }))
const problems = (a, c = ctx) => archProblems(a, c)
const has = (a, s) => problems(a).some((x) => x.includes(s))
const alt = (a) => a.alternatives

test('対案: 正常な方式設計（単位 2 つ・案 2 つ）を通す', () => {
  assert.deepEqual(problems(arch()), [])
})

test('対案の拒否（受け入れ基準 a）: 単位が 2 つ以上で alternatives が無い・案が 0 件・1 件・3 件なら拒む', () => {
  const none = arch(); delete none.alternatives
  assert.ok(has(none, 'alternatives が object でない'))
  const zero = arch(); alt(zero).options = []
  assert.ok(has(zero, '2 件'))
  const one = arch(); alt(one).options = [alt(one).options[0]]
  assert.ok(has(one, '2 件'))
  const three = arch(); alt(three).options.push({ ...alt(three).options[0], id: 'C' })
  assert.ok(has(three, '2 件'))
})

test('対案の拒否: 単位が 1 つのとき案を持つと拒み、案が無ければ通す', () => {
  const a = arch()
  a.units = [{ ...a.units[0], covers: ['AC1', 'D1'] }]; a.contracts = []; a.landings = [a.landings[0]]
  assert.ok(has(a, '0 件'))
  a.alternatives = { chosen: '', options: [], lost_on: [], rejected_reason: '' }
  assert.deepEqual(problems(a), [])
})

test('対案の拒否: id の重複・chosen が案に無い・空の欄・units が空', () => {
  const dup = arch(); alt(dup).options[1].id = 'A'
  assert.ok(has(dup, 'A と B の 2 つでない'))
  const pq = arch(); alt(pq).options[0].id = 'P'; alt(pq).options[1].id = 'Q'; alt(pq).chosen = 'P'
  assert.ok(has(pq, 'A と B の 2 つでない'))
  const badChosen = arch(); alt(badChosen).chosen = 'Z'
  assert.ok(has(badChosen, 'chosen が案の id のどれでもない'))
  for (const k of ['summary', 'split', 'state_owner', 'ways', 'caller_knows']) {
    const e = arch(); alt(e).options[1][k] = '  '
    assert.ok(has(e, `${k} が空`), k)
  }
  const noUnits = arch(); alt(noUnits).options[1].units = []
  assert.ok(has(noUnits, 'units が空か文字列でない'))
})

test('対案の拒否: 2 案の split か summary が同じ（空白の違いだけを含む）なら拒む', () => {
  const s = arch(); alt(s).options[1].split = alt(s).options[0].split
  assert.ok(has(s, 'split が同じ'))
  const m = arch(); alt(m).options[1].summary = `  ${alt(m).options[0].summary.replace(' ', '   ')} `
  assert.ok(has(m, 'summary が同じ'))
})

test('対案の拒否: 選んだ案の units が提出した単位の集合と違う', () => {
  const a = arch(); alt(a).options[0].units = ['U1']
  assert.ok(has(a, '集合と違う'))
  const b = arch(); alt(b).options[0].units = ['U1', 'U2', 'U9']
  assert.ok(has(b, '集合と違う'))
})

test('対案の拒否: lost_on が空・重複・閉集合の外、rejected_reason が空', () => {
  for (const lost of [[], ['ways', 'ways'], ['cost']]) {
    const a = arch(); alt(a).lost_on = lost
    assert.ok(has(a, 'lost_on'), JSON.stringify(lost))
  }
  const ok = arch(); alt(ok).lost_on = ['state_owner', 'ways', 'caller_knows']
  assert.deepEqual(problems(ok), [])
  const r = arch(); alt(r).rejected_reason = ''
  assert.ok(has(r, 'rejected_reason が空'))
})

test('不確かさ: 段が閉集合の外・無い・high/medium で uncertain_about が空なら拒み、low は空でよい', () => {
  const bad = arch(); bad.units[0].uncertainty = 'unknown'
  assert.ok(has(bad, 'uncertainty'))
  const miss = arch(); delete miss.units[0].uncertainty
  assert.ok(has(miss, 'uncertainty'))
  for (const level of ['high', 'medium']) {
    const a = arch(); a.units[0].uncertainty = level; a.units[0].uncertain_about = ''
    assert.ok(has(a, 'uncertain_about'), level)
    a.units[0].uncertain_about = '外部 API の応答が未確認'
    assert.deepEqual(problems(a), [], level)
  }
})

test('ARCH_INVARIANTS に対案と不確かさの保証が載る', () => {
  assert.ok(C.ARCH_INVARIANTS.some((x) => x.includes('方式の案')))
  assert.ok(C.ARCH_INVARIANTS.some((x) => x.includes('不確かさ')))
})

test('uncertaintyLevels は ledger の UNCERTAINTY と同じ順・同じ集合で、意味の文を持つ', () => {
  assert.deepEqual(uncertaintyLevels().map((x) => x.level), LEVELS)
  for (const x of uncertaintyLevels()) assert.ok(x.means.length > 0, x.level)
})

const ledgerWith = (a) => {
  const L = newLedger({ goal: { version: 'g1', text: 't', goal: [], criteria: [{ id: 'AC1', text: 'c', cites: [] }, { id: 'D1', text: 'd', cites: [] }], constraints: [], decisions: [] }, repo: '/tmp/repo', roles: ROLES })
  const p = submitArch(L, a, { coverIds: ['AC1', 'D1'], inputs: [], readText: () => null, isDir: () => false })
  return { L, p }
}
const FILES = [{ name: 'docs/_architecture.md', hash: 'a000000000000000' }, { name: 'docs/U1.md', hash: 'b000000000000000' }, { name: 'docs/U2.md', hash: 'c000000000000000' }]
const finish = (L) => {
  for (const u of Object.values(L.units)) {
    Object.assign(u, { spec: '仕様', acceptance: [{ id: `${u.id}A1`, text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [], need_design: false, rounds: 0, causes: [] })
    u.design_hash = designHash(u, L)
  }
}

test('submitArch: 対案の無い提出を拒み、受けた提出は台帳に対案と不確かさを残す', () => {
  const none = arch(); delete none.alternatives
  assert.ok(ledgerWith(none).p.some((x) => x.includes('alternatives')))
  const a = arch(); a.units[0].uncertainty = 'high'; a.units[0].uncertain_about = '未確認の挙動'
  const { L, p } = ledgerWith(a)
  assert.deepEqual(p, [])
  assert.equal(L.arch.alternatives.chosen, 'A')
  assert.equal(L.units.U1.uncertainty, 'high')
  assert.equal(L.units.U1.uncertain_about, '未確認の挙動')
})

test('不確かさは design_hash と契約の version を変えず、契約の単位には載る', () => {
  const a = arch(); const { L } = ledgerWith(a)
  finish(L)
  const h1 = L.units.U1.design_hash
  const c1 = designContractOf(L, FILES)
  L.units.U1.uncertainty = 'high'; L.units.U1.uncertain_about = '別の理由'
  L.units.U1.design_hash = designHash(L.units.U1, L)
  const c2 = designContractOf(L, FILES)
  assert.equal(L.units.U1.design_hash, h1)
  assert.equal(c2.version, c1.version)
  assert.equal(c2.units[0].uncertainty, 'high')
  assert.equal(c2.units[0].uncertain_about, '別の理由')
})

test('設計書: 方式の対案の節に 2 案・選んだ案・却下の理由が出る。単位が 1 つなら「なし」', () => {
  const { L } = ledgerWith(arch())
  const md = renderDesign(L)['_architecture.md']
  assert.match(md, /## 方式の対案/)
  assert.match(md, /\| A \| 選んだ \|/)
  assert.match(md, /\| B \| 却下 \|/)
  assert.match(md, /却下の理由（負けた基準: caller_knows）/)
  const one = arch(); one.units = [{ ...one.units[0], covers: ['AC1', 'D1'] }]; one.contracts = []; one.landings = [one.landings[0]]
  one.boundaries.test = '' // JS/TS の単位が 1 つなら照らすものが無い
  one.alternatives = { chosen: '', options: [], lost_on: [], rejected_reason: '' }
  assert.match(renderDesign(ledgerWith(one).L)['_architecture.md'], /なし（単位が 1 つ以下/)
})

// 受け入れ基準 (c): 起動数は増えない。方式設計の波は architect の 1 行のまま。
test('通し: arch の波は architect 1 行のまま（対案で起動が増えない）。query に uncertainty_levels が載る', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const seen = []
  const r = await s.drive({ arch: ({ inputs }) => { seen.push(inputs); return defaultArch(inputs) } }, { log: [] })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(seen.length, 1, 'architect は 1 回だけ起動する')
  assert.deepEqual(seen[0].uncertainty_levels.map((x) => x.level), LEVELS)
})
