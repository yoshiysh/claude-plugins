// #331: 未実装の単位の並び（implOrder）と、並びが束・claim に効くこと、起動の行数が不確かさで変わらないこと。
// 決定は docs/design/loom.md「方式設計の対案と不確かな単位を先に（#331）」。
import assert from 'node:assert/strict'
import test from 'node:test'
import { UNCERTAINTY } from '../../ledger/scripts/api.mjs'
import { implOrder, ledgerProblems } from './implement-core.mjs'
import { designFixture, setup, testStatusFixture, sha16 } from './test-harness.mjs'

const N = 4
const RANK = { high: 2, medium: 1, low: 0 }

// 単位 1..N の依存先が自分より小さい id だけの全ての形（有向非巡回の全ての形）と、不確かさの全ての組。
function* allCases() {
  const depChoices = Array.from({ length: N }, (_, v) => {
    const lower = Array.from({ length: v }, (_, i) => i + 1)
    return Array.from({ length: 1 << lower.length }, (_, m) => lower.filter((_, i) => m & (1 << i)))
  })
  const walk = function* (v, deps) {
    if (v === N) { yield deps; return }
    for (const d of depChoices[v]) yield* walk(v + 1, [...deps, d])
  }
  for (const deps of walk(0, [])) {
    for (let code = 0; code < UNCERTAINTY.length ** N; code++) {
      const ranks = Array.from({ length: N }, (_, i) => UNCERTAINTY[Math.floor(code / UNCERTAINTY.length ** i) % UNCERTAINTY.length])
      yield deps.map((d, i) => ({ id: `U${i + 1}`, depends_on: d.map((x) => `U${x}`), uncertainty: ranks[i] }))
    }
  }
}

// 参照: 推移閉包を Floyd-Warshall で別に求め、各手番で定義どおりに最良を探す（implOrder の再実装ではなく、性質で照らす）。
function violations(units, order) {
  const ids = units.map((u) => u.id)
  const dep = new Map(units.map((u) => [u.id, u.depends_on]))
  const reach = new Map(ids.map((a) => [a, new Set([a])])) // reach[a] = a と、a に推移的に依存する単位
  for (const a of ids) for (const b of ids) if (dep.get(b).includes(a)) reach.get(a).add(b)
  for (let k = 0; k < N; k++) for (const a of ids) for (const b of [...reach.get(a)]) for (const c of reach.get(b)) reach.get(a).add(c)
  const rank = new Map(units.map((u) => [u.id, RANK[u.uncertainty]]))
  const eff = (a, left) => Math.max(...[...reach.get(a)].filter((x) => left.has(x)).map((x) => rank.get(x)))
  const out = []
  const got = order.map((u) => u.id)
  if (new Set(got).size !== N || got.length !== N) return ['全単位を 1 度ずつ出していない']
  const left = new Set(ids)
  for (const id of got) {
    if (dep.get(id).some((d) => left.has(d))) out.push(`${id} が依存先より先`)
    const ready = ids.filter((x) => left.has(x) && dep.get(x).every((d) => !left.has(d)))
    const key = (x) => [eff(x, left), rank.get(x), -Number(x.slice(1))]
    const better = ready.find((x) => { const a = key(x); const b = key(id); for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i] } return false })
    if (better) out.push(`${id} より ${better} が先のはず`)
    left.delete(id)
  }
  return out
}

test('implOrder: 全ての依存の形（4 単位）× 不確かさの全ての組で、依存を破らず、各手番で最良を取り、入力の順に依らない', () => {
  let n = 0
  for (const units of allCases()) {
    n++
    const order = implOrder(units)
    assert.deepEqual(violations(units, order), [], JSON.stringify(units))
    assert.deepEqual(implOrder([...units].reverse()).map((u) => u.id), order.map((u) => u.id), '入力の順に依らない')
  }
  assert.equal(n, 64 * 81)
})

test('implOrder: 前提の引き上げ（不確かな単位の低い前提が、無関係の中程度の単位より先）と、不確かさの無い依存だけでは id の順', () => {
  const U = (id, deps, uncertainty) => ({ id, depends_on: deps, uncertainty })
  assert.deepEqual(implOrder([U('U1', [], 'low'), U('U2', [], 'medium'), U('U3', ['U1'], 'high')]).map((u) => u.id), ['U1', 'U3', 'U2'])
  assert.deepEqual(implOrder([U('U1', [], 'low'), U('U2', [], 'low'), U('U10', ['U1'], 'low')]).map((u) => u.id), ['U1', 'U2', 'U10'])
  assert.deepEqual(implOrder([U('U10', [], 'low'), U('U2', [], 'low')]).map((u) => u.id), ['U2', 'U10'], 'id は自然順')
  assert.deepEqual(implOrder([]), [])
})

test('implOrder: 巡回があっても止まらず全単位を出す（巡回の拒否は設計の領域）', () => {
  const out = implOrder([{ id: 'U1', depends_on: ['U2'], uncertainty: 'low' }, { id: 'U2', depends_on: ['U1'], uncertainty: 'high' }])
  assert.deepEqual(out.map((u) => u.id).sort(), ['U1', 'U2'])
})

function three(deps, ranks) {
  return (docsDir) => designFixture(docsDir, {
    units: ['U1', 'U2', 'U3'].map((id, i) => ({
      id, kind: 'code', title: id, responsibility: id, paths: [`src/${id}.mjs`], tests: [`src/${id}.test.mjs`], pins: [], repros: [], test_uses: [],
      depends_on: deps[i], covers: ['AC1'], uncertainty: ranks[i], uncertain_about: ranks[i] === 'low' ? '' : '分からない点', design_hash: `h-${id}`, file: '', rounds: 0,
    })),
    landings: [{ id: 'L1', purpose: '全部', depends_on: [], units: ['U1', 'U2', 'U3'] }],
  })
}
const threeFiles = Object.fromEntries(['U1', 'U2', 'U3'].map((id) => [`src/${id}.test.mjs`, `// test ${id}\n`]))
const threeStatus = testStatusFixture({}, {
  units: ['U1', 'U2', 'U3'].map((id) => ({ id, design_hash: `h-${id}`, tests_for: `h-${id}`, tests_hash: [{ path: `src/${id}.test.mjs`, hash: sha16(`// test ${id}\n`) }], rounds: 0 })),
})

async function run(t, deps, ranks) {
  const s = setup(t, { design: three(deps, ranks), testStatus: threeStatus, repoFiles: threeFiles })
  assert.equal(s.r.code, 0, s.r.error)
  const order = []
  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      order.push(task.id)
      for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete')
  return { order, r }
}

test('通し: 独立した単位は不確かな順に実装される（束の中の claim の順に効く）', async (t) => {
  const { order } = await run(t, [[], [], []], ['low', 'medium', 'high'])
  assert.deepEqual(order, ['U3', 'U2', 'U1'])
})

test('通し: 不確かな単位の前提は、依存の順を守ったまま、無関係の中程度の単位より先に実装される', async (t) => {
  const { order } = await run(t, [[], [], ['U1']], ['low', 'medium', 'high'])
  assert.deepEqual(order, ['U1', 'U2', 'U3'], '準備のできた U1・U2 を plan の順（U1 が先）で渡し、U3 は U1 の後')
})

test('通し: 準備のできた単位の間でも、不確かな単位の前提が id 順より先に実装される（U1 中程度・U2 低（U3 の前提）・U3 高）', async (t) => {
  const { order } = await run(t, [[], [], ['U2']], ['medium', 'low', 'high'])
  assert.deepEqual(order, ['U2', 'U1', 'U3'], 'id 順なら U1, U2, U3。U2 は高い U3 の前提なので U1 より先')
})

// 束の詰め方は id の自然順のまま（#331）。並びで詰めると、上限（500000 bytes）に当たるとき束が増え implementer の行が増えるため、
// 単位の大きさを 299K・199K・299K・199K にして、並べ替えで束が 3 つになる形（[199,199][299][299]）で数が変わらないことを照らす。
function fourBig(ranks) {
  const ids = ['U1', 'U2', 'U3', 'U4']
  return (docsDir) => designFixture(docsDir, {
    units: ids.map((id, i) => ({
      id, kind: 'code', title: id, responsibility: id, paths: [`src/${id}.mjs`], tests: [`src/${id}.test.mjs`], pins: [], repros: [], test_uses: [],
      depends_on: [], covers: ['AC1'], uncertainty: ranks[i], uncertain_about: ranks[i] === 'low' ? '' : '分からない点', design_hash: `h-${id}`, file: '', rounds: 0,
    })),
    landings: [{ id: 'L1', purpose: '全部', depends_on: [], units: ids }],
  })
}
const SIZES = { U1: 299000, U2: 199000, U3: 299000, U4: 199000 }
const bigFiles = Object.fromEntries(Object.entries(SIZES).map(([id, n]) => [`src/${id}.test.mjs`, `// test ${id}\n`.padEnd(n, ' ')]))
const bigStatus = testStatusFixture({}, {
  units: Object.keys(SIZES).map((id) => ({ id, design_hash: `h-${id}`, tests_for: `h-${id}`, tests_hash: [{ path: `src/${id}.test.mjs`, hash: sha16(bigFiles[`src/${id}.test.mjs`]) }], rounds: 0 })),
})

test('起動数: 束が上限に当たる大きさでも、不確かさの付け方で implementer の行数は変わらない（#331 は起動を増やさない）', async (t) => {
  const rowsOf = async (ranks) => {
    const s = setup(t, { design: fourBig(ranks), testStatus: bigStatus, repoFiles: bigFiles })
    assert.equal(s.r.code, 0, s.r.error)
    const r = await s.drive({
      implement: ({ task, inputs, writeRepo }) => {
        for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
        return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
      },
    })
    assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
    const waves = r.steps.map((st) => st.next.estimate_agents)
    assert.ok(waves.every(Number.isFinite), JSON.stringify(waves))
    return waves.reduce((n, x) => n + x, 0)
  }
  const a = await rowsOf(['low', 'low', 'low', 'low'])
  const b = await rowsOf(['low', 'high', 'low', 'high'])
  assert.ok(a >= 2, `行数を数えられている（束が 2 つに詰まる）: ${a}`)
  assert.equal(a, b)
})

test('台帳の検証: uncertainty の無い単位（#331 より前の台帳）は ledgerProblems が拒み、implOrder の throw に届かせない', () => {
  const base = { repo: '/r', design_version: 'd', units: { U1: { id: 'U1', uncertainty: 'low' } }, all_owned: [], human: [], answers: [], roles: { implementer: {} } }
  assert.deepEqual(ledgerProblems(base), [])
  const old = structuredClone(base); delete old.units.U1.uncertainty
  assert.ok(ledgerProblems(old).some((x) => x.includes('uncertainty')))
  assert.throws(() => implOrder([{ id: 'U1', depends_on: [] }]), /uncertainty/)
})
