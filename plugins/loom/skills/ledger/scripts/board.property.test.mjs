// 導出の性質のテスト（P1 の設計「導出の性質のテスト」の G1〜G6・枝の表・H1〜H8・M1〜M10）: 不変条件 I1〜I9 を、小さな有限の範囲の全ての実行で照らす。
// 期待値は実行を写した模型から作る。模型は「時刻」と「持ち主の後の周」を計算せず、開いている指摘を Map の出し入れで持つ（openFindings の規則とは独立）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { LAYER_IDS, LAYER_STAGE, STAGE_IDS, afterRound, boardProblems, openFindings, reorderCount, stageEntry, stageRounds } from './api.mjs'
// stageResets は、無くても G7 だけが落ちるよう欄として読む（api.mjs の namespace import は INV-1 が拒む）。
import * as board from './board.mjs'
import { validFinding, validFindings, validTodo } from './test-harness.mjs'

// 同じ層の並べ直しの上限と手段の数（loom の規則の写し。正本は 1 つの手段で 2 回まで、手段は 4 つ）。
// 上限の次は、run を終える枝（手段を使い切った・取り消した）と、手段を移して並べ直す枝に分かれる。1 つの層からは 2 × 4 + 3 = 11 回を超えない。
const REORDER_LIMIT = 2
const MEANS_COUNT = 4
const MAX_REORDERS = REORDER_LIMIT * MEANS_COUNT + MEANS_COUNT - 1

// ---------------- 模型 ----------------

const fname = (d) => `findings-${d.run}-${d.entry}-${d.round}-${d.hand}-${d.check}.json`
const keyOf = (stage, file, id) => `${stage}/${file.slice(0, -'.json'.length)}#${id}`
// readFindings の並び（段は STAGE_IDS の順、run・entry・round・hand は数の昇順、check は文字列の順）。導出の関数に渡す記録の形の前提。
const ord = (r) => [STAGE_IDS.indexOf(r.stage), r.data.run, r.data.entry, r.data.round, r.data.hand]
function sortRecords(rs) {
  return [...rs].sort((a, b) => {
    const x = ord(a)
    const y = ord(b)
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]
    return a.data.check < b.data.check ? -1 : a.data.check > b.data.check ? 1 : 0
  })
}
function record(stage, { run, entry, round, hand = 4, method = 'llm', check = 'llm', layers = [] }) {
  const findings = layers.map((layer, i) => validFinding({ id: `F${i + 1}`, layer, ...(method === 'machine' ? { path: null, quote: '' } : {}) }))
  const data = validFindings({ run, entry, round, hand, check, method, findings })
  return { stage, file: fname(data), data }
}
const keysOf = (r) => r.data.findings.map((f) => ({ key: keyOf(r.stage, r.file, f.id), layer: f.layer }))
const originOf = (key) => key.slice(0, key.indexOf('/'))

const clone = (st) => ({
  ...st,
  items: st.items.map((x) => ({ ...x })),
  reorders: st.reorders.map((r) => ({ from: r.from, cause: [...r.cause] })),
  truth: new Map(st.truth),
  entry: { ...st.entry },
  round: { ...st.round },
  count: { ...st.count },
  after: { ...st.after },
  moves: { ...st.moves },
  history: [...st.history],
  S: [...st.S],
  snaps: [...st.snaps],
})
const idxOf = (st, stage) => st.items.findIndex((x) => x.stage === stage)
const ownerOf = (st, layer) => (LAYER_STAGE[layer] !== undefined && idxOf(st, LAYER_STAGE[layer]) >= 0 ? LAYER_STAGE[layer] : null)
const nextActive = (st, from) => {
  for (let i = from + 1; i < st.items.length; i++) if (st.items[i].state !== 'skipped') return i
  return -1
}
const todoOf = (st) => validTodo({ playbook: 'p', run: st.run, items: st.items.map((x) => ({ ...x })), reorders: st.reorders.map((r) => ({ from: r.from, cause: [...r.cause] })) })

function initState(items, run, records) {
  const st = {
    items: items.map((x) => ({ ...x })), reorders: [], records, truth: new Map(), run, done: false, end: null,
    entry: Object.fromEntries(items.map((x) => [x.stage, 1])), round: Object.fromEntries(items.map((x) => [x.stage, 0])), count: {}, after: {}, moves: {},
    cur: -1, history: [], S: [], X: null, snaps: [], sinceReorder: 0, trail: [],
  }
  st.cur = nextActive(st, -1)
  if (st.cur < 0) { st.done = true; st.end = 'passlast' }
  return st
}

// 記録の形。G5 は (a) 手 2・machine の記録 1 つに全ての指摘（指摘が 1 つ以上のときだけ）、(b) 手 2・machine（0 件）と手 4・llm（全ての指摘）。
function shapesOf(split, layers) {
  if (!split) return ['one']
  return layers.length ? ['a', 'b'] : ['b']
}
function recordsOf(shape, s, base, layers) {
  if (shape === 'one') return [record(s, { ...base, layers })]
  if (shape === 'a') return [record(s, { ...base, hand: 2, method: 'machine', check: 'before', layers })]
  return [record(s, { ...base, hand: 2, method: 'machine', check: 'before' }), record(s, { ...base, layers })]
}

// 今の段の 1 周。返り値: { pre: { todo, records, stage, expected, own, fresh }, branches, next: [状態] }。
function step(st0, layers, shape) {
  const st = clone(st0)
  const s = st.items[st.cur].stage
  const si = st.cur
  const branches = []
  // 持ち越し先で開く: 上流の段が出した、持ち主が s の鍵が開いたまま s に入った。
  const carried = st.round[s] === 0 ? [...st.truth].filter(([k, o]) => o === s && idxOf(st, originOf(k)) < si).map(([k]) => k) : []
  if (carried.length) {
    branches.push('carry')
    // 2 層を持つ段: 持ち越し先が impl で、開いている鍵に design の層を含む（impl の層だけでは 2 層を照らさない）。
    if (s === 'impl' && carried.some((k) => LAYER_OF.get(k) === 'design')) branches.push('carry-two-layers')
  }
  st.round[s] += 1
  const n = st.round[s]
  const e = st.entry[s]
  const ordered = LAYER_IDS.filter((l) => layers.includes(l))
  const recs = recordsOf(shape, s, { run: st.run, entry: e, round: n }, ordered)
  const fresh = recs.flatMap(keysOf).map((k) => ({ ...k, owner: ownerOf(st, k.layer) }))
  for (const f of fresh) LAYER_OF.set(f.key, f.layer)
  st.records = sortRecords([...st.records, ...recs])
  st.trail = [...st.trail, `${s}:${ordered.join('+') || '-'}${shape === 'one' ? '' : `(${shape})`}`]
  const preTodo = todoOf(st)
  for (const [k, o] of [...st.truth]) if (o === s) st.truth.delete(k)
  for (const f of fresh) st.truth.set(f.key, f.owner)
  const owned = new Set(st.truth.values())
  const revive = st.items.filter((x) => x.state === 'skipped' && owned.has(x.stage)).map((x) => x.stage)
  for (const x of st.items) if (revive.includes(x.stage)) { x.state = 'pending'; delete x.reason }
  const nullLayers = LAYER_IDS.filter((l) => ordered.includes(l) && ownerOf(st, l) === null)
  const up = fresh.filter((f) => f.owner !== null && idxOf(st, f.owner) < si)
  const own = fresh.filter((f) => f.owner === s).map((f) => f.key)
  const hist = { stage: s, entry: e, round: n, keys: fresh, records: recs }
  st.history = [...st.history, hist]
  st.sinceReorder += 1
  let expected
  const nexts = []
  if (nullLayers.length) {
    expected = { kind: 'unplaceable', layers: nullLayers, revive }
    if (nullLayers.includes('goal')) branches.push('unplaceable-goal')
    // 下流の段が無い: goal 以外の持ち主の無い層が、LAYER_IDS の順で今の段の層の全てより後。
    if (nullLayers.some((l) => l !== 'goal' && STAGE_LAYERS_OF(s).every((m) => LAYER_IDS.indexOf(l) > LAYER_IDS.indexOf(m)))) branches.push('unplaceable-downstream')
    if (revive.length) branches.push('revive-unplaceable')
    st.X = hist
    st.done = true
    st.end = 'unplaceable'
    nexts.push(st)
  } else if (up.length) {
    // 上流の層のうち、持ち主の items の位置が最小の層（同じ段の 2 層は LAYER_IDS の順で先）。
    let from = null
    for (const l of LAYER_IDS) {
      if (!up.some((f) => f.layer === l)) continue
      if (from === null || idxOf(st, LAYER_STAGE[l]) < idxOf(st, LAYER_STAGE[from])) from = l
    }
    const cause = up.map((f) => f.key)
    expected = { kind: 'reorder', from, cause, revive }
    const at = idxOf(st, LAYER_STAGE[from])
    if (revive.includes(LAYER_STAGE[from])) branches.push('revive-reorder-defect')
    if (revive.some((d) => idxOf(st, d) > at && idxOf(st, d) < si)) branches.push('revive-reorder-between')
    st.S = [...st.S, hist]
    // 今の手段で数えた並べ直し: 最後に手段を移した並べ直し（位置 after。自身は数えない）より後の、from がこの層のもの。
    const after = st.after[from] ?? -1
    const c = st.reorders.filter((r, k) => k > after && r.from === from).length
    const moves = st.moves[from] || 0
    if (c === REORDER_LIMIT) {
      branches.push('reorder-limit')
      const end = clone(st)
      end.done = true
      end.end = 'limit'
      nexts.push(end)
    }
    if (c < REORDER_LIMIT || moves < MEANS_COUNT - 1) {
      if (c === REORDER_LIMIT) {
        branches.push('reorder-switch')
        st.after[from] = st.reorders.length
        st.moves[from] = moves + 1
      } else branches.push(c === 0 ? 'reorder-1' : 'reorder-2')
      st.snaps.push({ entry: { ...st.entry }, round: { ...st.round } })
      st.reorders.push({ from, cause })
      st.count[from] = (st.count[from] || 0) + 1
      if (st.count[from] === MAX_REORDERS) branches.push('reorder-max')
      st.items.forEach((x, i) => {
        if (i < at) return
        st.entry[x.stage] += 1
        st.round[x.stage] = 0
        if (x.state !== 'skipped') x.state = 'pending'
      })
      st.cur = at
      st.sinceReorder = 0
      nexts.push(st)
    }
  } else {
    expected = { kind: 'none', revive }
    if (revive.some((d) => idxOf(st, d) > si)) branches.push('revive-carry')
    const pass = (x) => {
      x.items[x.cur].state = 'passed'
      x.cur = nextActive(x, x.cur)
      if (x.cur < 0) { x.done = true; x.end = 'passlast' }
      return x
    }
    if (!own.length) { branches.push('pass'); nexts.push(pass(st)) } else if (n === 1) { branches.push('rerun'); nexts.push(st) } else {
      branches.push('pass', 'round2')
      const end = clone(st)
      end.done = true
      end.end = 'return2'
      nexts.push(pass(st), end)
    }
  }
  const m10 = { run: st.run, stages: st0.items.map((x) => x.stage), si, entry: st0.entry, round: st0.round, R: st0.reorders.length, S: st0.S.length + (expected.kind === 'reorder' ? 1 : 0) }
  return { pre: { todo: preTodo, records: st.records, stage: s, expected, own, fresh: fresh.map((f) => f.key), m10 }, branches, next: nexts }
}
// 鍵 → 層。鍵は生成の中で一意（run・段・入り・周・手・check・添字を含む）なので、範囲をまたいで共有してよい。
const LAYER_OF = new Map()
const STAGE_LAYERS_OF = (s) => Object.keys(LAYER_STAGE).filter((l) => LAYER_STAGE[l] === s)

// ---------------- 照合 ----------------

const ownedBy = (st, d) => [...st.truth].filter(([, o]) => o === d).map(([k]) => k)
const codes = (ps) => ps.map((p) => p.code)
function checkState(st, fail) {
  const td = todoOf(st)
  const recs = st.records
  const where = st.trail.join(' > ') || '(周無し)'
  const allOpen = new Set()
  for (const x of st.items) {
    const got = openFindings(td, recs, x.stage).map((f) => f.key)
    got.forEach((k) => allOpen.add(k))
    const want = ownedBy(st, x.stage)
    if (JSON.stringify(got) !== JSON.stringify(want)) fail('H1', where, { stage: x.stage, got, want })
    if (x.state === 'skipped' && got.length) fail('H7', where, { stage: x.stage, got })
    const ent = stageEntry(td, x.stage)
    const rnd = stageRounds(td, recs, x.stage)
    if (ent !== st.entry[x.stage] || rnd !== st.round[x.stage]) fail('H5', where, { stage: x.stage, entry: [ent, st.entry[x.stage]], rounds: [rnd, st.round[x.stage]] })
  }
  for (const [k, o] of st.truth) if (o === null && allOpen.has(k)) fail('H2', where, { key: k })
  for (const l of LAYER_IDS) {
    const c = reorderCount(td, l)
    if (c !== (st.count[l] || 0)) fail('H5', where, { layer: l, got: c, want: st.count[l] || 0 })
  }
  const probs = boardProblems(td, recs)
  if (probs.length) fail('H6', where, { problems: probs })
}
// 手段の数え方が使う導出: 段を戻した並べ直しの位置（stageResets）と、位置 after より後の並べ直しの数（reorderCount の第 3 引数）。
function checkResets(st, fail) {
  const td = todoOf(st)
  const where = st.trail.join(' > ') || '(周無し)'
  for (const x of st.items) {
    const got = board.stageResets?.(td, x.stage)
    const want = st.reorders.flatMap((r, k) => (idxOf(st, LAYER_STAGE[r.from]) <= idxOf(st, x.stage) ? [k] : []))
    if (JSON.stringify(got) !== JSON.stringify(want)) fail('stageResets', where, { stage: x.stage, got, want })
  }
  for (const l of LAYER_IDS) {
    const after = st.after[l] ?? -1
    const want = (st.count[l] || 0) - st.reorders.slice(0, after + 1).filter((r) => r.from === l).length
    const got = reorderCount(td, l, after)
    if (got !== want || got > REORDER_LIMIT) fail('reorderCount', where, { layer: l, after, got, want })
  }
}
function checkPre(pre, where, fail, hit) {
  const got = afterRound(pre.todo, pre.records, pre.stage)
  try { assert.deepEqual(got, pre.expected) } catch { fail('H3', where, { got, want: pre.expected }) }
  const open = openFindings(pre.todo, pre.records, pre.stage).map((f) => f.key)
  if (JSON.stringify(open) !== JSON.stringify(pre.own)) fail('H4', where, { stage: pre.stage, got: open, want: pre.own })
  const probs = boardProblems(pre.todo, pre.records)
  const fresh = new Set(pre.fresh)
  if (probs.some((p) => p.code !== 'B6' || !p.keys.length || p.keys.some((k) => !fresh.has(k)))) fail('H8', where, { problems: probs })
  if (probs.some((p) => p.code === 'B6')) hit('B6-pre')
}

// ---------------- 崩した黒板 ----------------

const hashOf = (td, recs) => createHash('sha1').update(JSON.stringify([td.run, td.items, td.reorders, recs.map((r) => [r.stage, r.file, r.data])])).digest('hex')
const reRecord = (r, patch) => {
  const data = { ...r.data, ...patch }
  return { stage: r.stage, file: fname(data), data }
}
// 生成した状態 st から、当てはまる崩し方を全て 1 つずつ作る。[[M の名前, 当たる問題, todo, records]]。M9 は S[k] の段より下流の段が無い G4・G6 では当たらない。
function mutations(st) {
  const td = todoOf(st)
  const out = []
  const hist = st.history
  const last = hist[hist.length - 1]
  const recs = st.records
  const swap = (olds, news) => sortRecords([...recs.filter((r) => !olds.includes(r)), ...news])
  const withReorders = (rs) => validTodo({ ...td, reorders: rs })
  if (last) {
    const r0 = last.records[0]
    out.push(['M1', 'B1', td, swap([r0], [reRecord(r0, { entry: st.entry[last.stage] + 1 })])])
    const sameEntry = hist.filter((h) => h.stage === last.stage && h.entry === last.entry)
    if (last.round > 1 || sameEntry.length > 1) out.push(['M2', 'B2', td, swap(last.records, last.records.map((r) => reRecord(r, { round: r.data.round + 1 })))])
  }
  if (st.S.length) {
    const sr = st.S[st.S.length - 1]
    out.push(['M3', 'B3', td, sortRecords([...recs, record(sr.stage, { run: st.run, entry: sr.entry, round: sr.round + 1 })])])
  }
  if (st.reorders.length) {
    const k = st.reorders.length - 1
    const r = st.reorders[k]
    const replaceLast = (nr) => withReorders([...td.reorders.slice(0, k), ...(nr ? [nr] : [])])
    // その後の周は全て entry > stageEntry になり、B4・B5 の比べる相手から除かれるので、当たるのは B1。
    if (st.sinceReorder > 0) out.push(['M4', 'B1', replaceLast(null), recs])
    const alt = LAYER_IDS.find((l) => l !== r.from && l !== 'goal' && ownerOf(st, l) !== null)
    if (alt) out.push(['M5', 'B4', replaceLast({ from: alt, cause: [...r.cause] }), recs])
    const sr = st.S[k]
    const notUp = sr.keys.filter((f) => f.owner !== null && idxOf(st, f.owner) >= idxOf(st, sr.stage))
    if (notUp.length) out.push(['M6', 'B4', replaceLast({ from: r.from, cause: [...r.cause, notUp[0].key] }), recs])
    if (r.cause.length >= 2) out.push(['M6', 'B4', replaceLast({ from: r.from, cause: r.cause.slice(0, -1) }), recs])
  }
  // M9: 並べ直し k が戻した、S[k] の段より下流の段 d に、並べ直しの前の入りの周を挟む。
  st.reorders.forEach((r, k) => {
    const sr = st.S[k]
    const snap = st.snaps[k]
    const d = st.items.find((x, i) => i > idxOf(st, sr.stage))
    if (!d) return
    const base = { run: st.run, entry: snap.entry[d.stage], round: snap.round[d.stage] + 1 }
    out.push(['M9a', 'B4', td, sortRecords([...recs, record(d.stage, base)])])
    const ins = record(d.stage, { ...base, layers: [r.from] })
    const nr = { from: r.from, cause: [keyOf(d.stage, ins.file, 'F1')] }
    out.push(['M9b', 'B4', withReorders([...td.reorders.slice(0, k + 1), nr, ...td.reorders.slice(k + 1)]), sortRecords([...recs, ins])])
  })
  if (st.X) {
    // X の周より後の時刻になる段（X の段より items の後ろ）に、指摘 0 件の次の周を足す。
    const d = st.items.find((x, i) => i > idxOf(st, st.X.stage))
    if (d) out.push(['M7', 'B5', td, sortRecords([...recs, record(d.stage, { run: st.run, entry: st.entry[d.stage], round: st.round[d.stage] + 1 })])])
  }
  // M10（書き込みの後の状態）: reorders.length = S.length − 1 の状態。
  const m = m10Of(td, recs, { run: st.run, stages: st.items.map((x) => x.stage), si: st.S.length ? idxOf(st, st.S[st.S.length - 1].stage) : -1, entry: st.entry, round: st.round, R: st.reorders.length, S: st.S.length })
  if (m) out.push(m)
  const ownersNow = new Set(recs.filter((r) => r.data.run === st.run).flatMap((r) => r.data.findings.map((f) => ownerOf(st, f.layer))))
  const victim = st.items.find((x) => x.state !== 'skipped' && ownersNow.has(x.stage))
  if (victim) out.push(['M8', 'B6', validTodo({ ...td, items: td.items.map((x) => (x.stage === victim.stage ? { stage: x.stage, state: 'skipped', reason: '崩した' } : x)) }), recs])
  return out
}

// M10: reorders.length = S.length − 1 の黒板で、S の最後の周（段の位置 si）より下流の段 d に、今の入りの次の周（指摘 0 件）を足す。当たるのは B4 の (iv)。
// 書き込みの後の状態で reorders.length = S.length − 1 になるのは同じ層の上限で終えた run だけで、それは G4・G6・G7（items は prd・spec。止まった周は spec で下流の段が無い）にしか無い。
// そこで、並べ直しの周の書き込みの前の黒板（並べ直しをまだ書いていないので reorders.length = S.length − 1）にも当てる。
function m10Of(td, recs, c) {
  if (c.si < 0 || c.R !== c.S - 1) return null
  const d = c.stages[c.si + 1]
  if (!d) return null
  return ['M10', 'B4', td, sortRecords([...recs, record(d, { run: c.run, entry: c.entry[d], round: c.round[d] + 1 })])]
}

// ---------------- 範囲の列挙 ----------------

const upTo = (pool, max) => {
  const out = [[]]
  for (let i = 0; i < pool.length; i++) {
    out.push([pool[i]])
    if (max >= 2) for (let j = i + 1; j < pool.length; j++) out.push([pool[i], pool[j]])
  }
  return out
}
const itemsOf = (stages, skipped = []) => stages.map((stage) => (skipped.includes(stage) ? { stage, state: 'skipped', reason: '外した' } : { stage, state: 'pending' }))

// 状態を深さ優先で列挙し、visit(状態) と pre(周の直後, 枝) を呼ぶ。深さは 1 つの run の周の数の上限。cands は指摘の層の組の候補（段ごとに変えるなら段から引く関数）。
function walk(st, depth, cands, split, visit, pre) {
  visit(st)
  if (st.done || st.history.filter((h) => h.records[0].data.run === st.run).length >= depth) return
  for (const L of typeof cands === 'function' ? cands(st.items[st.cur].stage) : cands) {
    for (const shape of shapesOf(split, L)) {
      const r = step(st, L, shape)
      pre(r.pre, [...st.trail, `${r.pre.stage}:${L.join('+') || '-'}`].join(' > '), r.branches)
      for (const nx of r.next) walk(nx, depth, cands, split, visit, pre)
    }
  }
}

const ALL = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7']
// 枝の表: 枝 → 届く範囲。各範囲の生成の中で、その範囲に挙がった枝が 1 回以上出ることを照らす。
const BRANCHES = {
  'pass': ALL,
  'rerun': ['G1', 'G2', 'G3', 'G5', 'G6'],
  'round2': ['G1', 'G2', 'G3', 'G5', 'G6'],
  'carry': ['G1', 'G2', 'G3', 'G5'],
  'reorder-1': ['G1', 'G2', 'G5', 'G6', 'G7'],
  'reorder-2': ['G1', 'G5', 'G6', 'G7'],
  'reorder-limit': ['G6', 'G4', 'G7'],
  'reorder-switch': ['G6', 'G4', 'G7'],
  'reorder-max': ['G7'],
  'unplaceable-goal': ['G1', 'G2', 'G4', 'G6'],
  'unplaceable-downstream': ['G1'],
  'revive-carry': ['G2'],
  'revive-reorder-defect': ['G2', 'G6'],
  'revive-reorder-between': ['G2'],
  'revive-unplaceable': ['G2'],
  'carry-two-layers': ['G3'],
  'newrun-after-unplaceable': ['G4'],
  'newrun-after-return2': ['G4'],
  'newrun-after-limit': ['G4'],
  'newrun-after-passlast': ['G4'],
  'B6-pre': ['G2'],
}

const RANGES = [
  { id: 'G1', runs: [{ starts: [itemsOf(['prd', 'spec', 'test'])], cands: upTo(['goal', 'prd', 'spec', 'test', 'impl'], 2), depth: 4 }] },
  { id: 'G2', runs: [{ starts: [['prd'], ['spec'], ['test'], ['spec', 'test']].map((sk) => itemsOf(['prd', 'spec', 'test'], sk)), cands: upTo(['goal', 'prd', 'spec', 'test'], 2), depth: 4 }] },
  { id: 'G3', runs: [{ starts: [[], ['impl']].map((sk) => itemsOf(['spec', 'test', 'impl'], sk)), cands: upTo(['spec', 'test', 'design', 'impl'], 2), depth: 4 }] },
  { id: 'G4', runs: [{ starts: [itemsOf(['prd', 'spec'])], cands: upTo(['goal', 'prd', 'spec'], 1), depth: 6 }, { starts: [itemsOf(['spec'])], cands: upTo(['spec'], 1), depth: 1 }] },
  { id: 'G5', runs: [{ starts: [itemsOf(['prd', 'spec', 'test'])], cands: upTo(['prd', 'spec', 'test'], 2), depth: 4, split: true }] },
  { id: 'G6', runs: [{ starts: [[], ['prd'], ['spec']].map((sk) => itemsOf(['prd', 'spec'], sk)), cands: upTo(['goal', 'prd', 'spec'], 1), depth: 7 }] },
  // 手段を移し続けて同じ層の並べ直しを上限（11 回）まで重ね、その次の周で終える。1 回が prd の合格と spec の止まりの 2 周なので、段ごとに 1 通りへ絞って深さ 24 まで流す。
  { id: 'G7', resets: true, runs: [{ starts: [itemsOf(['prd', 'spec'])], cands: (stage) => [stage === 'prd' ? [] : ['prd']], depth: 2 * (MAX_REORDERS + 1) }] },
]

// 範囲ごとに当たるはずの崩し方（設計の注記）。各範囲の test の中で、ここに挙げた崩し方を 1 回以上当てたことを照らす。
// M7 は X（持ち主の無い指摘の周）がある範囲（層の候補に goal か段の無い層を持つ G1・G2・G4・G6）だけ。
// M6 は 1 つの周に上流の鍵が 2 つ以上か、上流でない鍵がある状態に当たるので、1 周の層が 0〜1 個の G4・G6 では当たらない。
// M9a・M9b・M10 は S の段より下流の段が在る G1・G2・G3・G5 だけ。
const M_BASE = ['M1', 'M2', 'M3', 'M4', 'M5', 'M8']
const M_EXPECTED = {
  G1: [...M_BASE, 'M6', 'M7', 'M9a', 'M9b', 'M10'],
  G2: [...M_BASE, 'M6', 'M7', 'M9a', 'M9b', 'M10'],
  G3: [...M_BASE, 'M6', 'M9a', 'M9b', 'M10'],
  G4: [...M_BASE, 'M7'],
  G5: [...M_BASE, 'M6', 'M9a', 'M9b', 'M10'],
  G6: [...M_BASE, 'M7'],
  // 周が全て 1 周目なので、周の番号を飛ばす M2 は当たらない。
  G7: M_BASE.filter((m) => m !== 'M2'),
}

for (const g of RANGES) {
  test(`${g.id} 導出の性質: 範囲の全ての実行で H1〜H8 が模型と合い、崩した黒板（M1〜M10）を boardProblems が当たる番号で拒み、枝の表の枝が全て出る`, (t) => {
    const failures = new Map()
    const fail = (id, where, detail) => {
      const f = failures.get(id) || { count: 0, first: null }
      f.count += 1
      if (!f.first) f.first = { where, detail }
      failures.set(id, f)
    }
    const branchCount = {}
    const hit = (b) => { branchCount[b] = (branchCount[b] || 0) + 1 }
    // run の列（G4 は run 1 を終えた各状態から run 2 を始める）を流す。
    const forEachState = (visit, pre) => {
      const [r1, r2] = g.runs
      for (const start of r1.starts) {
        const first = initState(start, 1, [])
        if (!r2) { walk(first, r1.depth, r1.cands, !!r1.split, visit, pre); continue }
        walk(first, r1.depth, r1.cands, !!r1.split, (st) => {
          visit(st)
          if (!st.done) return
          for (const s2 of r2.starts) {
            const second = initState(s2, 2, st.records)
            second.trail = [...st.trail, '|run 2|']
            second.prevEnd = st.end
            walk(second, r2.depth, r2.cands, !!r2.split, visit, pre)
          }
        }, pre)
      }
    }
    const seen = new Set()
    let states = 0
    let rounds = 0
    forEachState((st) => {
      states += 1
      seen.add(hashOf(todoOf(st), st.records))
      if (st.prevEnd) hit(`newrun-after-${st.prevEnd}`)
      checkState(st, fail)
      if (g.resets) checkResets(st, fail)
    }, (pre, where, branches) => {
      rounds += 1
      branches.forEach(hit)
      checkPre(pre, where, fail, hit)
    })
    const mstat = {}
    forEachState((st) => {
      for (const [m, code, td, recs] of mutations(st)) {
        mstat[m] = mstat[m] || { tried: 0, same: 0 }
        if (seen.has(hashOf(td, recs))) { mstat[m].same += 1; continue }
        mstat[m].tried += 1
        const got = codes(boardProblems(td, recs))
        if (!got.includes(code)) fail(m, st.trail.join(' > '), { want: code, got, todo: { run: td.run, items: td.items, reorders: td.reorders }, records: recs.filter((r) => r.data.run === td.run).map((r) => `${r.stage}/${r.file}:${r.data.findings.map((f) => f.layer).join('+')}`) })
      }
    }, (pre) => {
      if (pre.expected.kind !== 'reorder') return
      const m = m10Of(pre.todo, pre.records, pre.m10)
      if (!m) return
      const [name, code, td, recs] = m
      mstat[name] = mstat[name] || { tried: 0, same: 0 }
      if (seen.has(hashOf(td, recs))) { mstat[name].same += 1; return }
      mstat[name].tried += 1
      const got = codes(boardProblems(td, recs))
      if (!got.includes(code)) fail(name, '（並べ直しの周の書き込みの前）', { want: code, got, reorders: td.reorders, records: recs.filter((r) => r.data.run === td.run).map((r) => `${r.stage}/${r.file}:${r.data.findings.map((f) => f.layer).join('+')}`) })
    })
    const missing = Object.entries(BRANCHES).filter(([b, rs]) => rs.includes(g.id) && !branchCount[b]).map(([b]) => b)
    if (missing.length) fail('枝', g.id, { missing })
    const unhit = M_EXPECTED[g.id].filter((m) => !(mstat[m] && mstat[m].tried))
    if (unhit.length) fail('崩し方', g.id, { unhit })
    t.diagnostic(`${g.id}: 状態 ${states}（重ならない ${seen.size}）、周の直後 ${rounds}、枝 ${JSON.stringify(branchCount)}、崩し ${JSON.stringify(mstat)}`)
    assert.deepEqual(Object.fromEntries(failures), {})
  })
}
