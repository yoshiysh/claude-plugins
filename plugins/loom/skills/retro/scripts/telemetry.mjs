// 止まった loom の run 1 件の実測を stateDir の契約から写して記録し、一覧と対照 run の判定を返す（references/telemetry.md）。
// 契約の値は再開をまたいで積み上がるので、1 run を 1 件として写す。記録を足し合わせると二重に数える。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, readContract } from '../../ledger/scripts/api.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

export const SOURCES = {
  status: { sources: [{ kind: 'LOOM_STATUS', path: 'stopped.stop' }], how: 'value' },
  stop_reason: { sources: [{ kind: 'LOOM_STATUS', path: 'stopped.cause' }], how: 'value' },
  agent_count: { sources: [{ kind: 'LOOM_STATUS', path: 'agents_total' }], how: 'value' },
  integrity_count: { sources: [{ kind: 'DRAFT_STATUS', path: 'integrity' }, { kind: 'SETTLE_STATUS', path: 'integrity' }], how: 'length' },
  undeclared_count: { sources: [{ kind: 'DRAFT_STATUS', path: 'undeclared.items' }], how: 'length' },
}

export const fail = (message, extra) => new LedgerError(message, extra)

// 値を取る引数は --name value、真偽の引数は値を取らない。知らない引数・値の欠け・重複（repeat 以外）は拒む。
export function parseArgs(argv, { values = [], bools = [], repeat = [], positionals = false } = {}) {
  const o = {}
  const pos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = /^--([a-z-]+)$/.exec(a)
    if (!m) {
      if (!positionals) throw fail(`受けない引数: ${a}`)
      pos.push(a)
      continue
    }
    const name = m[1]
    if (bools.includes(name)) {
      if (Object.hasOwn(o, name)) throw fail(`--${name} が 2 つある`)
      o[name] = true
      continue
    }
    if (!values.includes(name) && !repeat.includes(name)) throw fail(`受けない引数: ${a}`)
    if (i + 1 >= argv.length) throw fail(`--${name} に値が無い`)
    const v = argv[++i]
    if (repeat.includes(name)) (o[name] ||= []).push(v)
    else if (Object.hasOwn(o, name)) throw fail(`--${name} が 2 つある`)
    else o[name] = v
  }
  return { o, pos }
}
export const need = (o, k) => { if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`); return o[k] }

export const telemetryDir = () => process.env.SKILL_TELEMETRY_DIR || path.join(homedir(), '.claude', 'skill-telemetry')

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/
export function safeName(kind, v) {
  if (!NAME_RE.test(v)) throw fail(`${kind} に使えない名前: ${v}`)
  return v
}

// skill の記録を label（ファイル名）の昇順で返す。読めない JSON は飛ばす（壊れた 1 件で在庫全体を止めない）。
export function loadRecords(skill) {
  const dir = path.join(telemetryDir(), safeName('skill', skill))
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let rec
    try { rec = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) } catch { continue }
    if (rec && typeof rec === 'object' && !Array.isArray(rec)) out.push({ label: f.slice(0, -'.json'.length), rec })
  }
  return out
}

// path は配列をまたいで辿る（`undeclared.items` は undeclared の各要素の items）。届いた値の一覧を返す。
function reach(v, parts) {
  if (Array.isArray(v) && parts.length) return v.flatMap((x) => reach(x, parts))
  if (!parts.length) return v === undefined || v === null ? [] : [v]
  return v && typeof v === 'object' ? reach(v[parts[0]], parts.slice(1)) : []
}

// 契約が無いか欄が無い出どころは数えない。どの出どころも取れなければ null（測っていない）にし、測って 0 と分ける。
export function extract(stateDir) {
  const cache = new Map()
  const contract = (kind) => {
    if (!cache.has(kind)) cache.set(kind, readContract(stateDir, KIND[kind]))
    return cache.get(kind)
  }
  const out = {}
  for (const [field, { sources, how }] of Object.entries(SOURCES)) {
    let value = null
    for (const { kind, path: p } of sources) {
      const data = contract(kind)
      if (!data) continue
      const got = reach(data, p.split('.'))
      if (how === 'value') {
        if (got.length) { value = got[0]; break }
      } else {
        // 契約があれば測ったことになる（空の配列は 0 で、null と分ける）。
        value = (value ?? 0) + got.reduce((n, x) => n + (Array.isArray(x) ? x.length : 0), 0)
      }
    }
    out[field] = value
  }
  return out
}

function cmdRecord(argv) {
  const { o } = parseArgs(argv, { values: ['skill', 'label', 'state', 'variant', 'input-ref'], bools: ['force'] })
  const skill = safeName('skill', need(o, 'skill'))
  const label = safeName('label', need(o, 'label'))
  const state = path.resolve(need(o, 'state'))
  const fields = extract(state)
  if (fields.status === null) throw fail('loom が止まっていない（LOOM_STATUS が無いか stopped が null）run は記録しない')
  const dir = path.join(telemetryDir(), skill)
  const file = path.join(dir, `${label}.json`)
  if (existsSync(file) && !o.force) throw fail(`既存の記録がある（上書きは --force）: ${file}`)
  mkdirSync(dir, { recursive: true })
  const rec = { label, variant: o.variant ?? '', input_ref: o['input-ref'] ?? '', state, ...fields }
  writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`)
  return { ok: true, file }
}

function cmdSummary(argv) {
  const { o } = parseArgs(argv, { values: ['skill'] })
  const skill = need(o, 'skill')
  const runs = loadRecords(skill).map((x) => x.rec)
  // 記録 0 件は「良好」でなく「未計測」。
  if (!runs.length) throw fail(`記録が無い: ${path.join(telemetryDir(), skill)}`)
  return { ok: true, runs, complete: runs.filter((r) => r.status === 'complete').length, total: runs.length }
}

const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const numeric = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'number' && Number.isFinite(v) ? v : null)

function criteriaOf(o) {
  const manual = [o.metric !== undefined, o['higher-is-better'] || o['lower-is-better'], o.threshold !== undefined]
  if (o['higher-is-better'] && o['lower-is-better']) throw fail('--higher-is-better と --lower-is-better は併用できない')
  if (o['criteria-file'] !== undefined) {
    // 基準を run の前に固定したファイルと手入力を混ぜると、判定の時点で判定の仕方を選び直せてしまう。
    if (manual.some(Boolean)) throw fail('--criteria-file と手入力の基準（--metric・向き・--threshold）は併用できない')
    let c
    try { c = JSON.parse(readFileSync(path.resolve(o['criteria-file']), 'utf8')).criteria } catch (e) { throw fail(`基準ファイルを読めない: ${e.message}`) }
    const ok = c && typeof c === 'object' && typeof c.metric === 'string' && c.metric.trim() && typeof c.higher_is_better === 'boolean'
      && typeof c.threshold === 'number' && Number.isFinite(c.threshold)
    if (!ok) throw fail('基準ファイルの criteria が不正か欠けている')
    return { metric: c.metric.trim(), higher: c.higher_is_better, threshold: c.threshold }
  }
  if (!manual.every(Boolean)) throw fail('--criteria-file か、--metric・向き・--threshold の 3 点を渡す')
  const threshold = DECIMAL.test(o.threshold) ? Number(o.threshold) : NaN
  if (!Number.isFinite(threshold)) throw fail(`--threshold が数値でない: ${o.threshold}`)
  return { metric: o.metric, higher: !!o['higher-is-better'], threshold }
}

// 判定を返さない（code 2）のは測定が成立していないときで、「差が無い」ではない。
function cmdCompare(argv) {
  const { o } = parseArgs(argv, {
    values: ['skill', 'control', 'treatment', 'criteria-file', 'metric', 'threshold'], bools: ['higher-is-better', 'lower-is-better'],
  })
  const skill = need(o, 'skill')
  const labels = [need(o, 'control'), need(o, 'treatment')]
  const { metric, higher, threshold } = criteriaOf(o)
  const byLabel = new Map(loadRecords(skill).map((x) => [x.label, x.rec]))
  const missing = labels.filter((l) => !byLabel.has(l))
  if (missing.length) throw fail('対照 run の記録が欠けている', { missing })
  const [ctrl, trt] = labels.map((l) => byLabel.get(l))
  const refs = [ctrl, trt].map((r) => (typeof r.input_ref === 'string' ? r.input_ref : ''))
  if (!refs[0] || refs[0] !== refs[1]) {
    throw fail('input_ref が一致しない（または未記録）ため同一入力の対照として成立しない', { control_input_ref: refs[0] || null, treatment_input_ref: refs[1] || null })
  }
  const [a, b] = [ctrl, trt].map((r) => numeric(r[metric]))
  if (a === null || b === null) throw fail(`指標 ${metric} が両条件から数値として取れない（未計測）`, { control_value: ctrl[metric] ?? null, treatment_value: trt[metric] ?? null })
  const delta = b - a
  const gain = higher ? delta : -delta
  const favored = gain > threshold ? 'treatment' : -gain > threshold ? 'control' : 'tie'
  return {
    ok: true, metric, higher_is_better: higher, input_ref: refs[0],
    control: { label: labels[0], value: a }, treatment: { label: labels[1], value: b }, delta, threshold, favored,
  }
}

const COMMANDS = { record: cmdRecord, summary: cmdSummary, compare: cmdCompare }

// 意図した拒否（LedgerError）は code 2、想定外の例外は code 1。
export function runCommands(commands, argv) {
  const [cmd, ...rest] = argv || []
  if (!cmd || !Object.hasOwn(commands, cmd)) return { code: 2, output: { ok: false, error: `知らないコマンド: ${cmd || '(空)'}` } }
  return guard(() => commands[cmd](rest))
}
export function guard(fn) {
  try {
    return { code: 0, output: fn() }
  } catch (e) {
    if (e instanceof LedgerError) return { code: 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}
export function emit({ code, output }) {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  process.exitCode = code
}

export const main = (argv) => runCommands(COMMANDS, argv)
export const runMain = (argv = process.argv.slice(2)) => emit(main(argv))

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
