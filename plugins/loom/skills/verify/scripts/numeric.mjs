import { numericPasses } from '../../ledger/scripts/api.mjs'

// 数値の基準の判定（references/design.md「数値の判定（#329）」）。入出力を持たない純関数だけ。
export const MIN_RUNS = 5
export const MAX_RUNS = 30
export const VERDICTS = Object.freeze(['improved', 'regressed', 'no_difference', 'inconclusive'])
export const THRESHOLDS = Object.freeze(['met', 'failed', 'inconclusive'])
export const REASONS = Object.freeze(['runs_short', 'run_failed', 'errors', 'no_work', 'unit_mismatch', 'config_mismatch', 'straddles', 'no_baseline_run'])

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
const nonNegInt = (v) => Number.isInteger(v) && v >= 0

// 測定の argv の標準出力の最後の行を 1 回の実行に読む。読めなければ { failed: true, why }。
export function parseSample(stdout, code) {
  if (code !== 0) return { failed: true, why: code === null ? '終了コードが無い' : `exit ${code}` }
  const lines = String(stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  const last = lines.at(-1)
  let o
  try { o = JSON.parse(last) } catch { return { failed: true, why: '最後の行が JSON でない' } }
  if (!isObj(o)) return { failed: true, why: '最後の行が object でない' }
  if (typeof o.value !== 'number' || !Number.isFinite(o.value)) return { failed: true, why: 'value が有限の数でない' }
  if (typeof o.unit !== 'string' || !o.unit) return { failed: true, why: 'unit が文字列でない' }
  if (!nonNegInt(o.errors)) return { failed: true, why: 'errors が 0 以上の整数でない' }
  if (!nonNegInt(o.work)) return { failed: true, why: 'work が 0 以上の整数でない' }
  if (typeof o.config !== 'string') return { failed: true, why: 'config が文字列でない' }
  return { failed: false, value: o.value, unit: o.unit, errors: o.errors, work: o.work, config: o.config }
}

// --measure の配列を検査する。goal の numeric の基準の id と 1 対 1 に結ぶ。problems と、正規化した specs。
export function parseMeasure(raw, goal) {
  const problems = []
  if (!Array.isArray(raw)) return { problems: ['--measure は配列である必要がある'], specs: [] }
  const numericIds = new Set(((goal && goal.criteria) || []).filter((c) => c && c.kind === 'numeric').map((c) => c.id))
  const seen = new Set()
  const specs = []
  raw.forEach((m, i) => {
    if (!isObj(m)) { problems.push(`measure[${i}] が object でない`); return }
    const extra = Object.keys(m).filter((k) => !['criterion', 'argv', 'runs'].includes(k))
    if (extra.length) problems.push(`measure[${i}] に知らない欄: ${extra.join(', ')}`)
    if (typeof m.criterion !== 'string' || !numericIds.has(m.criterion)) problems.push(`measure[${i}].criterion が goal の numeric の基準でない: ${m.criterion}`)
    else if (seen.has(m.criterion)) problems.push(`measure[${i}].criterion が重なる: ${m.criterion}`)
    else seen.add(m.criterion)
    if (!Array.isArray(m.argv) || !m.argv.length || !m.argv.every((s) => typeof s === 'string' && s.length)) problems.push(`measure[${i}].argv が空でない文字列の配列でない`)
    const runs = m.runs === undefined ? MIN_RUNS : m.runs
    if (!Number.isInteger(runs) || runs < MIN_RUNS || runs > MAX_RUNS) problems.push(`measure[${i}].runs は ${MIN_RUNS} 以上 ${MAX_RUNS} 以下の整数: ${m.runs}`)
    if (!problems.length) specs.push({ criterion: m.criterion, argv: [...m.argv], runs })
  })
  return { problems, specs }
}

const failsAt = (fail, v) => ({ '<': v < fail.value, '<=': v <= fail.value, '>': v > fail.value, '>=': v >= fail.value })[fail.op]
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// 1 つの側の要約。runs は parseSample の結果の列。
export function summarize(runs) {
  const ok = runs.filter((r) => !r.failed)
  const vs = ok.map((r) => r.value)
  return {
    runs: runs.length,
    failed: runs.length - ok.length,
    median: vs.length ? median(vs) : null,
    min: vs.length ? Math.min(...vs) : null,
    max: vs.length ? Math.max(...vs) : null,
    errors: ok.reduce((a, r) => a + r.errors, 0),
    work_min: ok.length ? Math.min(...ok.map((r) => r.work)) : 0,
    configs: [...new Set(ok.map((r) => r.config))].sort(),
  }
}

function sideReasons(runs, fail, minRuns) {
  const rs = new Set()
  if (runs.length < minRuns) rs.add('runs_short')
  if (runs.some((r) => r.failed)) rs.add('run_failed')
  const ok = runs.filter((r) => !r.failed)
  if (ok.some((r) => r.errors > 0)) rs.add('errors')
  if (ok.some((r) => r.work < 1)) rs.add('no_work')
  if (ok.some((r) => r.unit !== fail.unit)) rs.add('unit_mismatch')
  return rs
}

// 判定。base は基準側の実行の列か null（create）、after は変更後の実行の列。
// 戻り値: { verdict, threshold, reasons, base, after }。reasons は REASONS の部分集合（出現順でなく閉集合の順）。
export function judge({ fail, base, after, minRuns = MIN_RUNS }) {
  const rs = new Set()
  const aRs = sideReasons(after, fail, minRuns)
  aRs.forEach((r) => rs.add(r))
  let bRs = new Set()
  if (base) { bRs = sideReasons(base, fail, minRuns); bRs.forEach((r) => rs.add(r)) }
  const all = [...(base || []), ...after].filter((r) => !r.failed)
  if (new Set(all.map((r) => r.config)).size > 1) { rs.add('config_mismatch'); aRs.add('config_mismatch'); bRs.add('config_mismatch') }
  const A = summarize(after)
  const B = base ? summarize(base) : null

  let threshold
  if (aRs.size) threshold = 'inconclusive'
  else {
    const hits = after.map((r) => failsAt(fail, r.value))
    if (hits.every(Boolean)) threshold = 'failed'
    else if (!hits.some(Boolean)) threshold = 'met'
    else { threshold = 'inconclusive'; rs.add('straddles') }
  }

  let verdict = null
  if (base) {
    if (aRs.size || bRs.size) verdict = 'inconclusive'
    else {
      const lowerBetter = fail.op === '>' || fail.op === '>='
      const better = lowerBetter ? A.max < B.min : A.min > B.max
      const worse = lowerBetter ? A.min > B.max : A.max < B.min
      verdict = better ? 'improved' : worse ? 'regressed' : 'no_difference'
    }
  }
  return { verdict, threshold, reasons: REASONS.filter((r) => rs.has(r)), base: B, after: A }
}

// 基準側だけの吟味（設計の前）。判断不能の理由（straddles を除く。基準側は閾値をまたいで良い）を返す。空なら吟味へ進める。
export function baselineProblems({ fail, base, minRuns = MIN_RUNS }) {
  const rs = sideReasons(base, fail, minRuns)
  if (new Set(base.filter((r) => !r.failed).map((r) => r.config)).size > 1) rs.add('config_mismatch')
  return REASONS.filter((r) => rs.has(r))
}

// 実行役の吟味の形の照合。problems を返す。
export function reviewProblems(rev, criterion) {
  if (!isObj(rev)) return ['吟味が object でない']
  const p = []
  if (rev.criterion !== undefined && rev.criterion !== criterion) p.push(`criterion が違う: ${rev.criterion}`)
  if (!['sound', 'inconclusive'].includes(rev.verdict)) p.push(`verdict が sound・inconclusive のどちらでもない: ${rev.verdict}`)
  if (typeof rev.limiter !== 'string') p.push('limiter が文字列でない')
  if (typeof rev.summary !== 'string' || !rev.summary.trim()) p.push('summary が空')
  const ks = ['both_sides_tuned', 'within_limits', 'reproducible', 'matters']
  if (!isObj(rev.checks) || !ks.every((k) => typeof rev.checks[k] === 'boolean')) p.push(`checks が ${ks.join('・')} の真偽値でない`)
  else if (rev.verdict === 'sound') {
    if (!rev.limiter.trim()) p.push('sound には制限要因（limiter）を名指す必要がある')
    const bad = ks.filter((k) => rev.checks[k] !== true)
    if (bad.length) p.push(`sound なのに checks が偽: ${bad.join('・')}`)
  }
  return p
}

// 合格の判定の正本は ledger の numericPasses（loom と status が同じ式を使う）。
export const passes = numericPasses
