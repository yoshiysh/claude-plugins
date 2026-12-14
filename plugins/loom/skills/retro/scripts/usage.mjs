// 1 run の費用と時間を agent の transcript（agent-*.jsonl）から集計し、audit の status から指摘の件数を添える（references/telemetry.md）。
// 母集団はここで固定する: 呼ぶ人ごとに数え方が変わると run 同士を比べられない（同じ run を 46 体と 43 体で数えた食い違いがあった）。
// - 数える: usage を持つ応答が 1 つ以上あり、本文に stateDir の絶対パスが現れる transcript（run の agent はどれも stateDir を参照する）。
// - 除く: 応答の無い transcript（empty）と stateDir を参照しない transcript（other_case）。黙って除くと全部を数えたように読めるので、理由つきで並べる。
// transcript は stateDir の外のデータなので引数の path を直に読む。stateDir の中は listContracts でだけ読む。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, listContracts } from '../../ledger/scripts/api.mjs'
import { emit, fail, guard, need, parseArgs } from './telemetry.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

const FIELDS = ['input', 'cache_read', 'cache_creation', 'cache_creation_5m', 'cache_creation_1h', 'cache_creation_unsplit', 'output']
const RUN_DIR = /^wf_/

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
const round1 = (x) => Math.round(x * 10) / 10
const zeros = (keys) => Object.fromEntries(keys.map((k) => [k, 0]))
const ts = (v) => { const t = Date.parse(String(v)); return Number.isNaN(t) ? null : t / 1000 }

function turnFields(u) {
  const split = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : {}
  return {
    input: num(u.input_tokens),
    cache_read: num(u.cache_read_input_tokens),
    cache_creation: num(u.cache_creation_input_tokens),
    cache_creation_5m: num(split.ephemeral_5m_input_tokens),
    cache_creation_1h: num(split.ephemeral_1h_input_tokens),
    output: num(u.output_tokens),
  }
}

function labelOf(file) {
  try {
    const d = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
    return d && typeof d === 'object' && !Array.isArray(d) ? (d.description ?? null) : null
  } catch { return null }
}

// resume は同じ wf_ のディレクトリに書くので、1 つの run の行は Workflow の呼び出しの複数回を含みうる。
// 呼び出しで分ける材料は読める範囲に無い（journal は Run の作成時に 1 行だけ書き、transcript の promptId は親のユーザー入力の id）。
const runOf = (file) => { const p = path.basename(path.dirname(path.resolve(file))); return RUN_DIR.test(p) ? p : null }

function scanTranscript(file) {
  const text = readFileSync(file, 'utf8')
  const byId = new Map()
  const models = new Map()
  const stamps = []
  for (const line of text.split(/\r?\n/)) {
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (!d || typeof d !== 'object') continue
    const t = d.timestamp ? ts(d.timestamp) : null
    if (t !== null) stamps.push(t)
    const m = d.message
    if (!m || typeof m !== 'object' || !m.usage || typeof m.usage !== 'object') continue
    // 同じ message id の行は 1 ターンに数え、欄ごとに最大値を取る（1 つの応答が複数行に分かれて記録される）。
    const mid = m.id || `line-${byId.size}`
    const cur = turnFields(m.usage)
    const prev = byId.get(mid) || {}
    byId.set(mid, Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, Math.max(prev[k] ?? 0, v)])))
    models.set(mid, m.model ?? null)
  }
  // 内訳が無いか足りない分は unsplit に出す: 5 分か 1 時間に寄せると請求の重みが黙って変わる。
  const turns = [...byId.values()].map((t) => ({ ...t, cache_creation_unsplit: Math.max(0, t.cache_creation - t.cache_creation_5m - t.cache_creation_1h) }))
  const turnModels = [...models.values()]
  const total = zeros(FIELDS)
  for (const t of turns) for (const k of FIELDS) total[k] += t[k]
  const first = turns[0] || {}
  const distinct = [...new Set(turnModels)].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))
  const start = stamps.length ? Math.min(...stamps) : null
  const end = stamps.length ? Math.max(...stamps) : null
  return {
    row: {
      file: path.basename(file),
      label: labelOf(file),
      run: runOf(file),
      model: distinct.length === 1 ? distinct[0] : null,
      ...(distinct.length > 1 ? { mixed_models: distinct } : {}),
      turns: turns.length,
      ...total,
      first_turn: Object.fromEntries(FIELDS.map((k) => [k, first[k] ?? 0])),
      first_turn_input: (first.input ?? 0) + (first.cache_read ?? 0) + (first.cache_creation ?? 0),
      start,
      seconds: stamps.length ? round1(end - start) : null,
    },
    end,
    text,
    turns: turns.map((t, i) => [turnModels[i], t]),
    firstModel: turnModels.length ? turnModels[0] : null,
  }
}

// 1 つの model の行を通常の入力に換算する。unsplit があれば 5 分と 1 時間のどちらの重みかが決まらないので null。
function weightedInput(row, w) {
  if (!w || row.cache_creation_unsplit) return null
  const [read, w5m, w1h] = w
  return row.input + row.cache_read * read + row.cache_creation_5m * w5m + row.cache_creation_1h * w1h
}

function busySeconds(recs) {
  const spans = recs.filter((r) => r.row.start !== null && r.end !== null).map((r) => [r.row.start, r.end]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let cur = null
  for (const [s, e] of spans) {
    if (!cur || s > cur[1]) {
      if (cur) total += cur[1] - cur[0]
      cur = [s, e]
    } else cur[1] = Math.max(cur[1], e)
  }
  if (cur) total += cur[1] - cur[0]
  return round1(total)
}

function collect(paths) {
  const walk = (d, out) => {
    for (const e of readdirSync(d)) {
      const p = path.join(d, e)
      if (statSync(p).isDirectory()) walk(p, out)
      else if (/^agent-.*\.jsonl$/.test(e)) out.push(p)
    }
    return out
  }
  return paths.flatMap((a) => {
    if (!existsSync(a)) throw fail(`transcript のパスが存在しない: ${path.resolve(a)}`)
    return statSync(a).isDirectory() ? walk(a, []).sort() : [a]
  })
}

// stateDir の絶対パスを区切りつきで探す: 素の部分文字列では、接頭辞を共有する兄弟の stateDir（s1 と s10・s1-old）の transcript まで数える。
const refersTo = (abs) => new RegExp(`${abs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, 'u')

const sumRows = (rows) => {
  const out = zeros(['turns', ...FIELDS])
  for (const r of rows) for (const k of ['turns', ...FIELDS]) out[k] += r[k]
  return out
}
const order = (a, b) => (a.start === null) - (b.start === null) || (a.start ?? 0) - (b.start ?? 0) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)

function perRun(agents) {
  const runs = new Map()
  for (const r of [...agents].sort(order)) {
    if (!runs.has(r.run)) runs.set(r.run, [])
    runs.get(r.run).push(r)
  }
  return [...runs].map(([run, rows]) => ({
    run, agents: rows.length, ...sumRows(rows),
    first_agent: { label: rows[0].label, file: rows[0].file, first_turn: { ...rows[0].first_turn } },
  }))
}

// audit の status ごとの指摘の件数。stateDir が無ければ listContracts が拒む（--state の書き損じを黙って 0 件にしない）。
function findingsOf(state) {
  const list = listContracts(state, KIND.AUDIT_STATUS)
  return list.map(({ data }) => {
    const layers = {}
    for (const f of data.findings.confirmed) {
      const k = f.layer ?? '(none)'
      layers[k] = (layers[k] || 0) + 1
    }
    return { phase: data.phase, confirmed: data.findings.confirmed.length, layers, verdict_counts: data.findings.verdict_counts, saturation: data.saturation }
  })
}

// weights は { model: [cache read, 5 分の書き込み, 1 時間の書き込み] }（通常の入力に対する倍率）か null。
// 重みは 1 つの model のターンだけを足した行（by_model・agent・その最初のターン）にだけ付ける: cache read の倍率も通常の入力の単価も model で違う。
// 倍率の無い model が母集団にあれば止める: 別の model の倍率を黙って当てた値も、黙って欠けた値も、model id の書き損じを隠す。
// 倍率はここに持たない（試走の時点の公式の料金表から呼ぶ側が渡す。書き写すと料金の改定でずれる）。
export function summarize({ state, paths, weights = null }) {
  const abs = path.resolve(state)
  const ownRef = refersTo(abs)
  const included = []
  const excluded = []
  for (const f of collect(paths)) {
    const r = scanTranscript(f)
    const reason = r.row.turns === 0 ? 'empty' : !ownRef.test(r.text) ? 'other_case' : null
    if (reason) excluded.push({ file: r.row.file, reason, turns: r.row.turns })
    else included.push(r)
  }
  included.sort((a, b) => order(a.row, b.row))
  const byModel = new Map()
  for (const r of included) {
    for (const [model, t] of r.turns) {
      if (!byModel.has(model)) byModel.set(model, zeros(['turns', ...FIELDS]))
      const c = byModel.get(model)
      c.turns += 1
      for (const k of FIELDS) c[k] += t[k]
    }
  }
  if (weights) {
    const missing = [...byModel.keys()].filter((m) => m === null || !Object.hasOwn(weights, m))
    if (missing.length) {
      throw fail(`倍率の無い model: ${missing.join(', ')}（母集団の model: ${[...byModel.keys()].join(', ')}。渡した model: ${Object.keys(weights).join(', ')}）`)
    }
  }
  const agents = included.map((r) => {
    const row = { ...r.row, first_turn: { ...r.row.first_turn } }
    if (weights) {
      row.weighted_input = weightedInput(row, row.model === null ? null : weights[row.model])
      row.first_turn.weighted_input = weightedInput(row.first_turn, r.firstModel === null ? null : weights[r.firstModel])
    }
    return row
  })
  const total = sumRows(agents)
  const starts = included.map((r) => r.row.start).filter((x) => x !== null)
  const ends = included.map((r) => r.end).filter((x) => x !== null)
  const out = {
    state: abs,
    agents: agents.length,
    excluded,
    total: { ...total, input_all: total.input + total.cache_read + total.cache_creation },
    by_model: Object.fromEntries([...byModel].map(([m, v]) => [String(m), weights ? { ...v, weighted_input: weightedInput(v, weights[m]) } : v])),
    per_run: perRun(agents),
    span_seconds: starts.length && ends.length ? round1(Math.max(...ends) - Math.min(...starts)) : null,
    busy_seconds: busySeconds(included),
    findings: findingsOf(abs),
    per_agent: agents,
  }
  if (weights) out.weights = Object.fromEntries(Object.entries(weights).map(([m, [r, w5, w1]]) => [m, { cache_read: r, cache_creation_5m: w5, cache_creation_1h: w1 }]))
  return out
}

const RATE = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const WEIGHTS_FORM = '--weights は <model>=R,W5M,W1H（model は transcript の message.model のまま、R・W5M・W1H は cache read・5 分の書き込み・1 時間の書き込みの 0 以上の有限の倍率）'

function weightsOf(list) {
  if (!list) return null
  const out = {}
  for (const text of list) {
    const i = text.indexOf('=')
    const model = i > 0 ? text.slice(0, i) : ''
    const parts = i > 0 ? text.slice(i + 1).split(',') : []
    const values = parts.map((x) => (RATE.test(x) ? Number(x) : NaN))
    if (!model || values.length !== 3 || !values.every((v) => Number.isFinite(v) && v >= 0)) throw fail(`${WEIGHTS_FORM}: ${text}`)
    if (Object.hasOwn(out, model)) throw fail(`--weights の model が重複: ${model}`)
    out[model] = values
  }
  return out
}

export function main(argv) {
  return guard(() => {
    const { o, pos } = parseArgs(argv || [], { values: ['state'], repeat: ['weights'], positionals: true })
    const state = need(o, 'state')
    if (!pos.length) throw fail('transcript のディレクトリか agent-*.jsonl を位置引数で渡す')
    return summarize({ state, paths: pos, weights: weightsOf(o.weights) })
  })
}
export const runMain = (argv = process.argv.slice(2)) => emit(main(argv))

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
