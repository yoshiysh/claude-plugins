// verify の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, addEvent, attemptsAdvice, contentHash, numericAfterState, numericFailed, numericPasses, pinSets, reproSets, workflowSource,
} from '../../ledger/scripts/api.mjs'
import { baselineProblems, judge, reviewProblems, summarize } from './numeric.mjs'

export const WORKFLOW_SOURCE = workflowSource('verify-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, isStr, arr, canon, norm, quoteProblem, E2E_SCHEMA, POWER_SCHEMA, REPRO_SCHEMA, EXPERIMENT_SCHEMA, NUMERIC_REVIEW_SCHEMA, MAX_MUTANTS_PER_UNIT, shapeProblems }`)()

export { MAX_ATTEMPTS, addEvent }

export const CHECK_TIMEOUT_MS = 1800000
export const MAX_FAIL_STREAK = 2
export const DEFAULT_CONFIG = { max_agents_total: 200 }

export const arr = (a) => (Array.isArray(a) ? a : [])

export function assertRepoRelative(repo, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new LedgerError(`repo 相対パスが空: ${String(rel)}`)
  if (path.isAbsolute(rel)) throw new LedgerError(`repo 外の絶対パスは指定できない: ${rel}`)
  const abs = path.resolve(repo, rel)
  const r = path.relative(repo, abs)
  if (!r || r === '.' || r.startsWith('..') || path.isAbsolute(r)) {
    throw new LedgerError(`repo 外を指すパスは指定できない: ${rel}`)
  }
  return rel
}

// --check・--test の引数（JSON 配列の argv）を検証する。shell なしで流すため配列かつ空でない文字列のみ受理。
export function parseArgv(raw, flag) {
  let parsed
  try { parsed = JSON.parse(raw) } catch (e) { throw new LedgerError(`${flag} は JSON 配列で指定する: ${e.message}`) }
  if (!Array.isArray(parsed) || !parsed.length || !parsed.every((x) => typeof x === 'string' && x.length > 0)) {
    throw new LedgerError(`${flag} は空でない文字列の配列である必要がある: ${raw}`)
  }
  return parsed
}
export const parseCheckArgv = (raw, idx = 0) => ({ id: `C${idx + 1}`, argv: parseArgv(raw, '--check') })
// テストの argv は check の最後（T1）として実装の後に repo のまま流す。
const TEST_CHECK_ID = 'T1'
export const withTestCheck = (checks, test) => [...checks, ...(test ? [{ id: TEST_CHECK_ID, argv: test }] : [])]
// 終了コードの無い check の結果に置く値。
export const NO_EXIT_CODE = -1

// 証拠パスを verify 置き場相対（evidence/...）へ正規化する。evidence_dir 外・.. 抜けは null。
export function normalizeEvidencePath(rawPath, evidenceDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null
  const trimmed = rawPath.trim()
  let rel
  if (path.isAbsolute(trimmed)) {
    const base = path.resolve(evidenceDir)
    const target = path.resolve(trimmed)
    const r = path.relative(base, target)
    if (!r || r === '.' || r.startsWith('..') || path.isAbsolute(r)) return null
    rel = path.join('evidence', r)
  } else {
    const norm = path.normalize(trimmed)
    const parts = norm.split(/[\\/]/)
    if (parts.includes('..') || norm === '.' || norm === '') return null
    rel = parts[0] === 'evidence' ? norm : path.join('evidence', norm)
  }
  const normalized = rel.split(path.sep).join('/')
  if (!normalized.startsWith('evidence/') || normalized === 'evidence/') return null
  return normalized
}

function validateEvidenceList(evidence, { required, evidenceDir, checkEvidence }) {
  const list = arr(evidence)
  const problems = []
  if (required && !list.length) {
    problems.push('証拠（evidence）が 1 件以上必要（後片付け後も残るファイルを示す）')
    return { problems, normalized: [] }
  }
  const normalized = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!C.isStr(item.description)) problems.push(`evidence[${i}].description が空`)
    const rel = normalizeEvidencePath(item.path, evidenceDir)
    if (!rel) {
      problems.push(`evidence[${i}].path が evidence/ 配下の有効なパスでない: ${item.path}`)
      continue
    }
    const chk = checkEvidence(rel)
    if (!chk.ok) {
      problems.push(`証拠ファイルが残っていないか空（${rel}）: ${chk.why}`)
      continue
    }
    normalized.push({ path: rel, description: item.description.trim() })
  }
  return { problems, normalized }
}

export function newLedger({ mode = 'full', repo, checks = [], test = null, roles, config = {}, measure = [] }) {
  return {
    version: 1,
    rev: 0,
    cycle: 1,
    pending: null,
    calls: [],
    agents: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    mode,
    repo,
    checks,
    // テストの検出力（#326）: 固定したテストの argv、test の契約の写し、実装の前の実行と変異の結果、run-tests の番号。
    // before_reported は実装の前に通った出来事を残したファイルの中身（{ path, hash }）。
    test,
    tests_now: null,
    before_run: null,
    before_reported: [],
    mutants_run: null,
    // 振る舞いの固定（#327）: 実装の後に固定のファイルを 1 つずつ流した結果。
    after_run: null,
    test_seq: 0,
    // 契約の同期と役への入力が読む設計: テストの設計（段 test の手）か、実装の設計。手の入口（readFrom）だけが置く。
    reads_test_design: false,
    // stage-before・stage-full の手（{ stage, run, entry, round }）。write-findings が同じ手だけを受ける。null なら段の手でない（full は e2e を流す）。
    stage_hand: null,
    // 実装前の写し（pre-impl）の識別子。写し終えたときだけ置くので、null なら写しは無いか作りかけ。
    pre_impl: null,
    impl_key: null,
    design_version: null,
    arch_file: null,
    units: [],
    all_owned: [],
    checks_run: null,
    e2e_run: null,
    e2e_tries: 0,
    // 実行役（段 e2e か power）が出した変異の案 { key, mutants } と、段 power の試行の数。
    mutant_plan: null,
    power_tries: 0,
    // 数値の基準（#329）: 固定した測定（goal の fail を写す）、goal の版、基準側・変更後の実行と吟味。
    measure,
    goal_version: null,
    numeric: { base: {}, after: {}, reviews: {} },
    repro_queue: [], // [{ id, claim, paths, evidence_level, claim_kind }]
    // 段の再現（loom の手 4 の再現の手）の鍵。stage-repro が置き、write-findings が null に戻す。
    stage_key: null,
    repro_results: {}, // finding_id -> { finding_id, verdict, evidence_level, command, summary, evidence }
    repro_tries: {}, // finding_id -> number
    env_tries: {}, // task_id -> number
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
}

// 読む設計を選ぶ。段の手は stage-before・stage-full だけが渡し、他の入口は消す（別の設計で流した結果を段の記録にしないため）。
export function readFrom(L, { testDesign = false, hand = null } = {}) {
  L.reads_test_design = testDesign
  L.stage_hand = hand
}

export function syncDesignInfo(L, design) {
  if (!design) {
    L.design_version = null
    L.arch_file = null
    L.units = []
    L.all_owned = []
    return
  }
  L.design_version = design.version
  L.arch_file = design.arch_file
  const allOwned = new Set()
  L.units = arr(design.units).map((u) => {
    for (const p of [...arr(u.paths), ...arr(u.tests), ...arr(u.test_uses)]) {
      allOwned.add(assertRepoRelative(L.repo, p))
    }
    return {
      id: u.id,
      kind: u.kind,
      title: u.title,
      responsibility: u.responsibility,
      paths: [...arr(u.paths)],
      tests: [...arr(u.tests)],
      pins: [...arr(u.pins)],
      repros: [...arr(u.repros)],
      test_uses: [...arr(u.test_uses)],
      covers: [...arr(u.covers)],
      cases: arr(u.cases),
      file: u.file,
    }
  })
  L.all_owned = [...allOwned].sort()
}

// ---------------- テストの検出力（#326。references/design.md「テストの検出力」） ----------------
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
// test の契約（out/test/status.json）のうち、完了したかと単位ごとの tests_hash だけを台帳に写す。
export function syncTests(L, testStatus) {
  L.tests_now = testStatus
    ? { done: !!testStatus.stopped && testStatus.stopped.stop === 'complete', units: arr(testStatus.units).map((u) => ({ id: u.id, tests_hash: arr(u.tests_hash) })) }
    : null
}
// 流したが、確かめられなかった結果（比べる元が読めない・終了コードの無いファイルがある）。
export const beforeUnconfirmed = (L) => !!L.before_run && (!L.before_run.readable || L.before_run.results.some((r) => r.ok === null))
// ---------------- 段の before のケースの突き合わせ（references/design.md「段の実装の前の実行」） ----------------
export const NO_JUNIT = 'JUnit XML を読めない'
const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
const unescapeXml = (s) => s.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (all, name, dec, hex) => {
  if (name) return ENTITIES[name]
  const n = dec ? parseInt(dec, 10) : parseInt(hex, 16)
  return n <= 0x10ffff ? String.fromCodePoint(n) : all
})
const ATTRS = '(?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\'))*'
// コメント・CDATA・タグ・タグでない文。どれにも合わない < は壊れた XML。属性の値の中の > でタグを切らない。
const XML_TOKEN = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<(/?)([A-Za-z_][\\w:.-]*)(${ATTRS})\\s*(/?)>|[^<]+`, 'y')
const attrsOf = (raw) => Object.fromEntries([...raw.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], unescapeXml(m[2] ?? m[3])]))
const MODULE_FAILURE = /^(?:Cannot find module |Cannot find package |ModuleNotFoundError|ImportError)/
const squash = (s) => s.replace(/\s+/g, ' ').trim()
function junitState({ skipped, error, failure }, raw) {
  if (skipped.length) return 'skip'
  if (error.length) return 'error'
  if (!failure.length) return 'pass'
  // モジュールを読めずに落ちたテストを、期待した失敗に数えない。assertion の印があれば、包んだ import の失敗なので失敗のまま。
  return failure.every((m) => MODULE_FAILURE.test(m)) && !/AssertionError|ERR_ASSERTION/.test(raw) ? 'error' : 'fail'
}
// テストの stdout の JUnit XML を [{ name, state, message }] に読む。前後の余計な行は許し、読めなければ null（0 件の [] と分ける）。
export function junitCases(stdout) {
  const from = String(stdout).search(/<testsuites?(?=[\s/>])/)
  if (from < 0) return null
  const src = String(stdout)
  const out = []
  const open = []
  let cur = null
  const close = (end) => {
    const { name, at, ...found } = cur
    out.push({ name, state: junitState(found, src.slice(at, end)), message: [...squash([...found.error, ...found.failure][0] ?? '')].slice(0, 300).join('') })
    cur = null
  }
  XML_TOKEN.lastIndex = from
  for (;;) {
    const at = XML_TOKEN.lastIndex
    const m = XML_TOKEN.exec(src)
    if (!m) return null
    const [, closing, tag, raw, self] = m
    if (!tag) continue
    if (closing) {
      if (open.pop() !== tag) return null
      if (tag === 'testcase' && cur) close(XML_TOKEN.lastIndex)
    } else {
      const attrs = attrsOf(raw)
      if (tag === 'testcase') {
        if (attrs.name === undefined || cur) return null
        cur = { name: attrs.name, at, skipped: [], error: [], failure: [] }
        if (self) close(XML_TOKEN.lastIndex)
      } else if (cur && ['skipped', 'error', 'failure'].includes(tag)) cur[tag].push(attrs.message ?? '')
      if (!self) open.push(tag)
    }
    if (!open.length) return out
  }
}
// 関数名には - を書けないので _ の区切りも読む。
const CASE_IN_NAME = /(?<![A-Za-z0-9])TC[-_]([1-9]\d*)[-_]([0-9a-f]{6})(?![A-Za-z0-9])/g
// 比べる元（T を全て除いた写し）の行を name と state の組で 1 対 1 に差し引いた残りの、名前にケースの ID を持つ行。
// 差し引くのは、T の外に残った同じケースのテストを、T のファイルの実行と取り違えないため。
export function caseRows(rows, baseRows) {
  const keyOf = (r) => `${r.name}\0${r.state}`
  const left = new Map()
  for (const r of baseRows) left.set(keyOf(r), (left.get(keyOf(r)) || 0) + 1)
  return rows.flatMap((r) => {
    const n = left.get(keyOf(r)) || 0
    if (n) { left.set(keyOf(r), n - 1); return [] }
    const ids = new Set([...r.name.matchAll(CASE_IN_NAME)].map((m) => `TC-${m[1]}-${m[2]}`))
    return [...ids].map((id) => ({ id, name: r.name, state: r.state, message: r.message }))
  })
}
// 流すファイルを持つ単位のケース（単位、ケースの番号の順）と、その単位のファイルごとの、そのケースの行。
function casesRun(L) {
  const T = switchedTests(L)
  const rowsOf = new Map(L.before_run.results.map((r) => [r.path, arr(r.rows)]))
  const numeric = (a, b) => a.localeCompare(b, undefined, { numeric: true })
  return [...arr(L.units)].sort((a, b) => numeric(a.id, b.id)).flatMap((u) => {
    const paths = T.filter((f) => f.unit === u.id).map((f) => f.path)
    if (!paths.length) return []
    return [...arr(u.cases)].sort((a, b) => Number(a.id.split('-')[1]) - Number(b.id.split('-')[1]))
      .map((c) => ({ unit: u.id, id: c.id, before: c.before, files: paths.map((p) => ({ path: p, rows: rowsOf.get(p).filter((r) => r.id === c.id) })) }))
  })
}
// 今のケースの、落ちた行（VERIFY_BEFORE の rows）。落ちた理由は機械で決めず、手 4 の LLM が読む。
export const failedCaseRows = (L) => casesRun(L).flatMap(({ unit, id, files }) => files.flatMap((f) => f.rows
  .filter((r) => r.state === 'fail' || r.state === 'error')
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  .map((r) => ({ unit, id, path: f.path, name: r.name, state: r.state, message: r.message }))))
const CASE_FAULTS = [
  { when: (c, r) => r.state === 'skip', text: (id) => `ケース ${id} が飛ばされた（skip・todo）` },
  { when: (c, r) => r.state === 'error', text: (id) => `ケース ${id} がテスト自体のエラーで落ちた（読み込み・準備・後始末）` },
  { when: (c, r) => c.before === 'fail' && r.state === 'pass', text: (id) => `ケース ${id} が実装の前に通った` },
  { when: (c, r) => c.before === 'pass' && r.state === 'fail', text: (id) => `ケース ${id} が今の実装で落ちた` },
]
function caseFindings(cases) {
  return cases.flatMap((c) => {
    if (!c.files.some((f) => f.rows.length)) return [{ path: c.files[0].path, claim: `ケース ${c.id} が実行されていない（未収集）: 単位 ${c.unit}` }]
    return CASE_FAULTS.flatMap(({ when, text }) => c.files.flatMap((f) => {
      const names = f.rows.filter((r) => when(c, r)).map((r) => r.name)
      return names.length ? [{ path: f.path, claim: `${text(c.id)}: ${names.join('、')}` }] : []
    }))
  })
}
const withJunitRule = (why) => (why.includes(NO_JUNIT) ? `${why}。--test は JUnit XML を stdout に出す` : why)
// 結果の無い理由。終了コードがあれば、終わり方の文だけにする。
const endText = (r) => (r.code === null ? `終了コードが無い: ${r.end}` : r.end)

// 段の before の記録の指摘。確かめられない所があれば problems に返し、指摘 0 件として扱わせない。
export function beforeFindings(L) {
  const R = L.before_run
  if (!L.test) return { problems: ['テストの argv が無い'] }
  if (!R || beforePending(L)) return { problems: ['今のテストと実装前の写しで流した結果が無い（next から続ける）'] }
  if (!R.readable) return { problems: [withJunitRule(R.why)] }
  const T = switchedTests(L)
  if (!T.length) return { problems: ['実装の前に流すテストのファイルが無い'] }
  const rows = T.map((f) => ({ f, r: R.results.find((x) => x.path === f.path && x.hash === f.hash) }))
  const missing = rows.filter(({ r }) => !r || r.ok === null)
  if (missing.length) return { problems: missing.map(({ f, r }) => `${f.path} の結果が無い${r ? `（${withJunitRule(endText(r))}）` : ''}`) }
  const pins = new Set(R.pins)
  // ケースを持つのは、テストの設計を読む段の before だけ。
  const cases = L.reads_test_design ? casesRun(L) : []
  const bound = new Set(cases.flatMap((c) => c.files.filter((x) => x.rows.length).map((x) => x.path)))
  const fileClaim = ({ f, r }) => {
    if (r.ok === false) return pins.has(f.path) ? `固定のテストが今の実装で落ちた: ${f.path}（ログの path は out/verify/status.json の before）` : `実装の前に通った: ${f.path}（変える振る舞いが無くても通るので、その振る舞いを確かめていない）`
    return L.reads_test_design && !bound.has(f.path) ? `ケースに結び付かないテストのファイル: ${f.path}` : null
  }
  const found = [...rows.map((x) => ({ path: x.f.path, claim: fileClaim(x) })).filter((x) => x.claim), ...caseFindings(cases)]
  return { problems: [], findings: found.map(({ path: p, claim }, i) => ({ id: `F${i + 1}`, layer: 'test', severity: 'block', path: p, quote: '', claim })) }
}
// test の契約の全ての単位の tests_hash の和（path の順）。
export const testsHashOf = (L) => (L.tests_now ? L.tests_now.units.flatMap((u) => u.tests_hash).sort(byPath) : [])
// 切り替える集合 T（tests の和から、どれかの単位の test_uses にあるものを除く）を { unit, path, hash } で path の順に返す。
export function switchedTests(L) {
  const uses = new Set(arr(L.units).flatMap((u) => u.test_uses))
  if (!L.tests_now) return []
  return L.tests_now.units.flatMap((u) => u.tests_hash.filter((x) => !uses.has(x.path)).map((x) => ({ unit: u.id, path: x.path, hash: x.hash }))).sort(byPath)
}
// 落ちた理由の要る実装の前の結果: 読めて、0 以外で落ち、hash が今の test の契約と同じで、まだ判定の無いもの。固定のファイルは除く（#327）。
export function reasonsTodo(L) {
  const R = L.before_run
  if (!R || !R.readable) return []
  const cur = new Map(testsHashOf(L).map((x) => [x.path, x.hash]))
  const pins = new Set(arr(R.pins))
  return R.results.filter((r) => r.ok === true && r.reason === null && cur.get(r.path) === r.hash && !pins.has(r.path))
}

// 振る舞い指摘（claim_kind === 'behavior' かつ evidence_level < 4）を再現キューへ追加する。
// 既出の ID でも、結果があって現在の impl_key と異なる場合、または claim が変わった場合だけ更新して再検証対象にする（未完了の試行上限は維持）。
export function addReproFindings(L, findings) {
  const byId = new Map(arr(L.repro_queue).map((f) => [f.id, f]))
  const added = []
  for (const f of arr(findings)) {
    if (!f || typeof f !== 'object' || !C.isStr(f.id)) continue
    if (f.claim_kind !== 'behavior') continue
    if (Number(f.evidence_level) >= 4) continue
    const claim = String(f.claim || '')
    const paths = arr(f.paths).filter((p) => typeof p === 'string')
    const level = Number(f.evidence_level) || 1
    const prev = byId.get(f.id)
    const prevRes = L.repro_results[f.id]
    if (prev) {
      const stale = (!!prevRes && prevRes.key !== L.impl_key) || prev.claim !== claim
      if (!stale) continue
      prev.claim = claim
      prev.paths = paths
      prev.evidence_level = level
      delete L.repro_results[f.id]
      L.repro_tries[f.id] = 0
      added.push(f.id)
      continue
    }
    const item = { id: f.id, claim, paths, evidence_level: level, claim_kind: 'behavior' }
    L.repro_queue.push(item)
    byId.set(f.id, item)
    added.push(f.id)
  }
  return added
}

// 段の before が読んだ、テストのファイル以外のもの: 実装前の写しとテストの設計の版。今の実装の内容は入れない。
export const beforeSource = (L) => (L.reads_test_design ? `${L.pre_impl}:${L.design_version}` : null)
export const beforePending = (L) => L.mode === 'before' && !!L.test && !!L.tests_now && L.tests_now.done
  && (!L.before_run || L.before_run.source !== beforeSource(L) || C.canon(L.before_run.tests_hash) !== C.canon(testsHashOf(L)) || C.canon(arr(L.before_run.pins)) !== C.canon(pinSets(L.units).pins))
// 実装の後に固定のファイルを流す段（#327）。
// 実装の後に流す、通ることが期待のファイル: 固定のファイル（#327）と再現のファイル（#328）。
export const afterFilesOf = (units) => [...new Set([...pinSets(units).pins, ...reproSets(units).repros])].sort()
const afterPending = (L) => L.mode === 'full' && !!L.test && afterFilesOf(L.units).length > 0 && (!L.after_run || L.after_run.key !== L.impl_key)
const afterFailed = (L) => L.mode === 'full' && !afterPending(L) && !!L.after_run && L.after_run.key === L.impl_key && L.after_run.results.some((r) => r.ok === false)
// full で流す check: 利用者が固定した argv と、implement が書いた依存と分離のテスト（argv は記録に残るので、機械ごとに違う process.execPath でなく node と書く）。
export const checksOf = (L) => [...arr(L.checks), ...(L.mode === 'full' && L.boundary_test ? [{ id: 'B1', argv: ['node', '--test', L.boundary_test.path] }] : [])]
export const checksPending = (L) => L.mode === 'full' && !afterPending(L) && !afterFailed(L) && checksOf(L).length > 0 && (!L.checks_run || L.checks_run.key !== L.impl_key)
export const checksFailed = (L) => L.mode === 'full' && checksOf(L).length > 0 && !!(L.checks_run && L.checks_run.key === L.impl_key && !L.checks_run.passed)
// 数値の測定の段（#329）。設計の前は基準側（goal の版）、実装の後は両側（impl_key）。測定の定義が無ければ待ちにならない。
export const basePending = (L) => L.mode === 'symptom' && arr(L.measure).some((m) => !L.numeric.base[m.criterion] || L.numeric.base[m.criterion].goal_version !== L.goal_version)
export const measurePending = (L) => L.mode === 'full' && !afterPending(L) && !afterFailed(L) && !checksPending(L) && !checksFailed(L)
  && arr(L.measure).some((m) => !L.numeric.after[m.criterion] || L.numeric.after[m.criterion].key !== L.impl_key)
// 段の full（stage-full の手）。通しの実行（e2e）の代わりに、変異の案と測定の吟味だけの段（power）を流す。
const stageFull = (L) => L.mode === 'full' && L.stage_hand !== null
const measuredNow = (L) => arr(L.measure).map((m) => m.criterion).filter((c) => L.numeric.after[c] && L.numeric.after[c].key === L.impl_key)
const reviewOf = (L, c) => (L.numeric.reviews[c] && L.numeric.reviews[c].key === L.impl_key ? L.numeric.reviews[c].review : null)
const measureFailed = (L) => measuredNow(L).some((c) => numericFailed(L.numeric.after[c].result))
const planCurrent = (L) => !!L.mutant_plan && L.mutant_plan.key === L.impl_key
const endCodeProblem = (what, log) => `${what} に終了コードが無い（ログ: ${log}）`
// 段の full で、固定・再現のファイルの結果を確かめられない理由（比べる元が落ちた、終了コードか結果が無い）。
const afterProblems = (L) => {
  const files = afterFilesOf(L.units)
  const A = L.after_run
  if (!files.length || !A || A.key !== L.impl_key) return []
  if (!A.readable) return [A.why]
  return files.flatMap((f) => {
    const r = A.results.find((x) => x.path === f)
    return !r ? [`${f} の結果が無い`] : r.ok === null ? [endCodeProblem(f, r.log)] : []
  })
}
export const powerPending = (L) => stageFull(L) && !afterPending(L) && !afterFailed(L) && !checksPending(L) && !checksFailed(L) && !afterProblems(L).length && !measurePending(L) && !measureFailed(L)
  && ((!!L.test && switchedTests(L).length > 0 && !planCurrent(L)) || measuredNow(L).some((c) => !reviewOf(L, c)))
export const e2ePending = (L) => L.mode === 'full' && !stageFull(L) && !afterPending(L) && !afterFailed(L) && !checksPending(L) && !checksFailed(L) && !measurePending(L) && (!L.e2e_run || L.e2e_run.key !== L.impl_key)
const mutantsPending = (L) => L.mode === 'full' && !!L.test && planCurrent(L)
  && (!L.mutants_run || L.mutants_run.key !== L.impl_key)
// 結果の鍵。症状の項目（#328）は goal の版、それ以外の指摘は実装の指紋。症状は実装が無い・変わる前の事実で、実装の指紋に結ばない。
// 結果の鍵。症状の項目（#328）は goal の版、それ以外の指摘は実装の指紋。症状は実装が無い・変わる前の事実で、実装の指紋に結ばない。
// 実験の項目（#330）は問いの id（周を含む）で、実装の指紋にも goal の版にも結ばない。
// 段の項（origin stage）は loom が組んだ手の鍵（段・周・手・版）で、段・周・手・版が違えば前の結果を使わない。
export const reproKeyOf = (L, f) => (f.origin === 'stage' ? f.hand_key : f.origin === 'symptom' ? `s:${f.goal_version}` : f.origin === 'numeric' ? `n:${f.goal_version}` : f.origin === 'experiment' ? `e:${f.qid}` : L.impl_key)
// 設計の前の項目（症状と、数値の基準値の吟味 #329）は mode が symptom のときだけ、実験の項目（#330）は mode が experiment のときだけ、
// それ以外の指摘はそれ以外の mode のときだけ再現の対象になる。
export const isPreItem = (f) => f.origin === 'symptom' || f.origin === 'numeric' || f.origin === 'experiment'
const itemMode = (f) => (f.origin === 'experiment' ? 'experiment' : isPreItem(f) ? 'symptom' : 'main')
const modeGroup = (L) => (L.mode === 'experiment' ? 'experiment' : L.mode === 'symptom' ? 'symptom' : 'main')
// 段の再現の最中か。段の項の itemMode は main なので、mode だけでは段の項と指摘の項を分けられない。段の項の生き方はこの述語と
// write-findings の 2 か所で閉じ、mode を変える入口（full・symptom・experiment・repro）ごとには直さない。
export const stageActive = (L) => L.mode === 'repro' && !!L.stage_key
// 段の再現では今の鍵の段の項だけを、試行の上限に達したものを除いて流す（上限は write-findings が「判定できなかった」にする）。
// それ以外の mode は段の項を流さず、段でない項は今のまま見る。
export const reproTodo = (L) => arr(L.repro_queue)
  .filter((f) => (stageActive(L)
    ? f.origin === 'stage' && f.hand_key === L.stage_key && (L.repro_tries[f.id] || 0) < MAX_ATTEMPTS
    : f.origin !== 'stage' && itemMode(f) === modeGroup(L)))
  .filter((f) => !L.repro_results[f.id] || L.repro_results[f.id].key !== reproKeyOf(L, f))
// audit の follow-up の記録の再現を待つ項（awaiting_repro）を、鍵 key の段の項として積む。id は鍵と指摘の鍵から決め、result path に使える文字だけにする。
export function addStageItems(L, key, items) {
  const added = []
  for (const it of arr(items)) {
    if (!it || it.class !== 'awaiting_repro') continue
    const id = `S${contentHash(`${key}#${it.key}`).slice(0, 12)}`
    if (arr(L.repro_queue).some((f) => f.id === id)) continue
    L.repro_queue.push({ id, claim: String(it.claim || ''), paths: it.path ? [it.path] : [], evidence_level: 1, claim_kind: 'behavior', origin: 'stage', hand_key: key, src: it })
    added.push(id)
  }
  return added
}
// 段の項の結果をちょうど 1 つの行き先へ振り分ける（verify の references/design.md「段の再現」）。
export function stageOutcome(L, f) {
  const r = L.repro_results[f.id]
  if (r && r.key === reproKeyOf(L, f)) {
    if (r.verdict === 'reproduced') return { stage: true }
    if (r.verdict === 'not_reproduced') return C.isStr(r.command) ? { class: 'not_reproduced', command: r.command } : { class: 'undetermined', cause: 'no_command' }
    return { class: 'undetermined', cause: 'not_applicable' }
  }
  return { class: 'undetermined', cause: (L.repro_tries[f.id] || 0) >= MAX_ATTEMPTS ? 'exhausted' : 'not_run' }
}
// design の status の experiments（答えも undecided も無い experiment の問い。#330）を実験の項目として再現キューへ足す。
export function addExperimentItems(L, experiments) {
  const added = []
  const byId = new Map(arr(L.repro_queue).map((f) => [f.id, f]))
  for (const e of arr(experiments)) {
    if (!e || !C.isStr(e.id)) continue
    const id = `experiment:${e.id}`
    if (byId.has(id)) continue
    const item = { id, claim: String(e.question || ''), paths: [], evidence_level: 1, claim_kind: 'behavior', origin: 'experiment', qid: e.id, question: String(e.question || ''), observation: String(e.observation || ''), outcomes: arr(e.outcomes) }
    L.repro_queue.push(item)
    byId.set(id, item)
    added.push(id)
  }
  return added
}
// 実験の結果の契約（out/verify/experiments.json）の行。今の鍵の結果がある項目だけ。
export function experimentResultsOf(L) {
  return arr(L.repro_queue).filter((f) => f.origin === 'experiment').map((f) => ({ f, r: L.repro_results[f.id] })).filter(({ f, r }) => r && r.key === reproKeyOf(L, f))
    .map(({ f, r }) => ({ id: f.qid, status: r.status, option: r.option, observed: r.observed, summary: r.summary, evidence: r.evidence }))
}
// goal の再現の基準を症状の項目として再現キューへ足す（#328）。goal の版が変わった項目は結果を捨てて流し直す。
export function addSymptomItems(L, goal) {
  const added = []
  const byId = new Map(arr(L.repro_queue).map((f) => [f.id, f]))
  for (const c of arr(goal && goal.criteria)) {
    if (!c || c.kind !== 'repro') continue
    const id = `symptom:${c.id}`
    const claim = String((c.symptom && c.symptom.text) || c.text || '')
    const prev = byId.get(id)
    if (prev) {
      if (prev.goal_version === goal.version && prev.claim === claim) continue
      prev.claim = claim
      prev.goal_version = goal.version
      delete L.repro_results[id]
      L.repro_tries[id] = 0
      added.push(id)
      continue
    }
    const item = { id, claim, paths: [], evidence_level: 1, claim_kind: 'behavior', origin: 'symptom', goal_version: goal.version }
    L.repro_queue.push(item)
    byId.set(id, item)
    added.push(id)
  }
  return added
}

// ---------------- 数値の基準（#329。references/design.md「数値の判定（#329）」） ----------------
// goal の版と、測定の定義に写す fail（goal の基準が持つ。測定は基準の id だけで結ぶ）を台帳に写す。
export function syncGoalInfo(L, goal) {
  L.goal_version = goal ? goal.version : null
  for (const m of arr(L.measure)) {
    const c = arr(goal && goal.criteria).find((x) => x && x.id === m.criterion && x.kind === 'numeric')
    if (c) m.fail = { op: c.fail.op, value: c.fail.value, unit: c.fail.unit }
  }
}
const sampleOf = (r) => (r.failed ? { failed: true, why: r.why } : { failed: false, value: r.value, unit: r.unit, errors: r.errors, work: r.work, config: r.config })
// 設計の前の項目（数値の基準値の吟味）を再現キューへ足す。goal の版が変わった項目は結果を捨てて流し直し、吟味へ進めないものは外す。
function syncNumericItem(L, m, base) {
  const id = `numeric:${m.criterion}`
  const at = arr(L.repro_queue).findIndex((f) => f.id === id)
  if (baselineProblems({ fail: m.fail, base: base.runs, minRuns: m.runs }).length) {
    if (at >= 0) L.repro_queue.splice(at, 1)
    delete L.repro_results[id]
    return
  }
  const claim = `基準 ${m.criterion} の基準値（${m.fail.unit}）の吟味`
  if (at >= 0) {
    L.repro_queue[at].goal_version = L.goal_version
    L.repro_queue[at].claim = claim
    delete L.repro_results[id]
    L.repro_tries[id] = 0
    return
  }
  L.repro_queue.push({ id, claim, paths: [], evidence_level: 1, claim_kind: 'behavior', origin: 'numeric', goal_version: L.goal_version, criterion: m.criterion })
}
// 設計の前の基準側の測定の記録。runs は基準ごとの { runs: 実行の列 }。
export function recordBase(L, byCriterion) {
  for (const m of arr(L.measure)) {
    const b = byCriterion[m.criterion]
    if (!b) continue
    L.numeric.base[m.criterion] = { goal_version: L.goal_version, runs: b.runs.map(sampleOf), log: b.log }
    syncNumericItem(L, m, L.numeric.base[m.criterion])
  }
}
const numericFailText = (m, { result, log }) => `数値の基準 ${m.criterion} を満たさない（${result.threshold === 'failed' ? `全ての実行が失敗とする値 ${m.fail.op} ${m.fail.value} ${m.fail.unit} に当たる` : '基準側より悪化した'}。ログ: ${log}）`
// 実装の後の両側の測定の記録。判定は judge。閾値を満たさない・悪化は出来事 verify_failed。
export function recordAfter(L, byCriterion) {
  for (const m of arr(L.measure)) {
    const b = byCriterion[m.criterion]
    if (!b) continue
    const res = judge({ fail: m.fail, base: b.base ? b.base.map(sampleOf) : null, after: b.after.map(sampleOf), minRuns: m.runs })
    L.numeric.after[m.criterion] = { key: L.impl_key, result: res, log: b.log }
    delete L.numeric.reviews[m.criterion]
    if (numericFailed(res)) {
      addEvent(L, { stage: 'numeric', kind: 'verify_failed', text: numericFailText(m, L.numeric.after[m.criterion]), ref: m.criterion })
    }
  }
}
// 吟味の提出（設計の前の項目）。形と、sound の条件を照らして結果に置く。
export function submitNumericReview(L, target, rep) {
  const sp = C.shapeProblems(rep, C.NUMERIC_REVIEW_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.finding_id !== target.id) p.push(`finding_id が違う: ${rep.finding_id}`)
  p.push(...reviewProblems(rep, target.criterion))
  if (p.length) return p
  L.repro_results[target.id] = { finding_id: target.id, key: reproKeyOf(L, target), verdict: rep.verdict, review: { verdict: rep.verdict, limiter: rep.limiter.trim(), checks: rep.checks, summary: rep.summary.trim() } }
  L.repro_tries[target.id] = 0
  if (L.env_tries) delete L.env_tries[target.id]
  return []
}
// e2e・power の提出の numeric_reviews: 実装の後に測った基準とちょうど 1 件ずつ対応する。
function numericReviewProblems(L, reviews) {
  const want = measuredNow(L)
  const p = []
  const seen = new Set()
  arr(reviews).forEach((x, i) => {
    if (!want.includes(x.criterion)) { p.push(`numeric_reviews[${i}].criterion は測った基準でない: ${x.criterion}`); return }
    if (seen.has(x.criterion)) { p.push(`numeric_reviews[${i}].criterion が重なる: ${x.criterion}`); return }
    seen.add(x.criterion)
    p.push(...reviewProblems(x, x.criterion).map((q) => `numeric_reviews[${i}]（${x.criterion}）: ${q}`))
  })
  for (const c of want) if (!seen.has(c)) p.push(`numeric_reviews に ${c} の吟味が無い`)
  return p
}
// 実行役の query に渡す、scripts が測った数値の基準の要約（設計の前は基準側、実装の後は両側と判定）。ownPath は置き場の中の path を絶対 path にする。
export function numericInputs(L, ownPath) {
  const out = []
  for (const m of arr(L.measure)) {
    if (!m.fail) continue
    if (L.mode === 'symptom') {
      const b = L.numeric.base[m.criterion]
      if (b && b.goal_version === L.goal_version) out.push({ criterion: m.criterion, fail: m.fail, phase: 'base', base: summarize(b.runs), after: null, verdict: null, threshold: null, reasons: [], log_path: ownPath(b.log) })
    } else {
      const a = L.numeric.after[m.criterion]
      if (a && a.key === L.impl_key) out.push({ criterion: m.criterion, fail: m.fail, phase: 'after', base: a.result.base, after: a.result.after, verdict: a.result.verdict, threshold: a.result.threshold, reasons: a.result.reasons, log_path: ownPath(a.log) })
    }
  }
  return out
}
// status の numeric の行（設計の前の基準側と、実装の後）。
function numericRows(L) {
  const rows = []
  for (const m of arr(L.measure)) {
    if (!m.fail) continue
    const b = L.numeric.base[m.criterion]
    if (b && b.goal_version === L.goal_version) {
      const baseRes = judge({ fail: m.fail, base: null, after: b.runs, minRuns: m.runs })
      const problems = baselineProblems({ fail: m.fail, base: b.runs, minRuns: m.runs })
      const r = L.repro_results[`numeric:${m.criterion}`]
      const rkey = arr(L.repro_queue).find((f) => f.id === `numeric:${m.criterion}`)
      const review = r && rkey && r.key === reproKeyOf(L, rkey) ? r.review : null
      if (problems.length || review) {
        rows.push({ criterion: m.criterion, phase: 'base', key: L.goal_version, verdict: problems.length || review.verdict !== 'sound' ? 'inconclusive' : null, threshold: baseRes.threshold, reasons: problems.length ? problems : review.verdict === 'sound' ? [] : ['review_inconclusive'], unit: m.fail.unit, base: baseRes.after, after: null, review })
      }
    }
    const a = L.numeric.after[m.criterion]
    if (a && L.impl_key && a.key === L.impl_key) {
      const review = reviewOf(L, m.criterion)
      // 吟味が無いか sound でない行は、judge の理由が空でも判断不能に数える（numericPasses）ので、その理由を添える（基準側の行と同じ語）。
      const reasons = numericFailed(a.result) || (review && review.verdict === 'sound') ? a.result.reasons : [...a.result.reasons, 'review_inconclusive']
      rows.push({ criterion: m.criterion, phase: 'after', key: L.impl_key, verdict: a.result.verdict, threshold: a.result.threshold, reasons, unit: m.fail.unit, base: a.result.base, after: a.result.after, review })
    }
  }
  return rows
}

// 落ちた理由（reasons）の照合。理由の要るファイルとちょうど 1 件ずつ対応し、quote がそのファイルの実装の前のログに逐語であること。
function reasonProblems(L, reasons, readLog) {
  const todo = new Map(reasonsTodo(L).map((r) => [r.path, r]))
  const p = []
  const seen = new Set()
  reasons.forEach((x, i) => {
    const row = todo.get(x.path)
    if (!row) { p.push(`reasons[${i}].path は落ちた理由の要るファイルでない: ${x.path}`); return }
    if (seen.has(x.path)) { p.push(`reasons[${i}].path が重なる: ${x.path}`); return }
    seen.add(x.path)
    const q = C.quoteProblem(x.quote, readLog(row.log))
    if (q) p.push(`reasons[${i}].quote（${x.path} のログ）: ${q}`)
  })
  for (const f of todo.keys()) if (!seen.has(f)) p.push(`reasons に ${f} の落ちた理由が無い`)
  return p
}
// find が text に現れる回数（重なる出現も数える。本文 aaa に find aa は 2 回）。
function occurrences(text, find) {
  let n = 0
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + 1)) n += 1
  return n
}
// 変異（mutants）の照合。単位ごとに上限まで、path はその単位の paths、find は repo のそのファイルにちょうど 1 回現れ、replace は find と違う。
function mutantProblems(L, mutants, readRepo) {
  if (!L.test) return mutants.length ? ['テストの argv が無い run では mutants を出さない'] : []
  const p = []
  const count = {}
  const withT = new Set(switchedTests(L).map((f) => f.unit))
  // 固定のファイルを T に持つ単位は変異が 1 件以上要る（#327）。所属は設計の契約で決める（pins は tests の部分集合で test_uses に無い）。
  for (const id of arr(L.units).filter((u) => arr(u.pins).length).map((u) => u.id)) {
    if (!mutants.some((m) => m.unit === id)) p.push(`単位 ${id} は固定のファイルを持つが、変異が 0 件（固定のファイルの強さを確かめる変異が 1 件以上要る）`)
  }
  mutants.forEach((m, i) => {
    const u = arr(L.units).find((x) => x.id === m.unit)
    if (!u) { p.push(`mutants[${i}].unit が設計に無い単位: ${m.unit}`); return }
    if (!withT.has(u.id)) { p.push(`mutants[${i}].unit は T のファイルを持たない単位: ${m.unit}（2 を流せず、差し戻しても書き直すテストが無い）`); return }
    count[u.id] = (count[u.id] || 0) + 1
    if (!u.paths.includes(m.path)) { p.push(`mutants[${i}].path が単位 ${u.id} の paths に無い: ${m.path}`); return }
    if (!C.isStr(m.why)) p.push(`mutants[${i}].why が空`)
    if (m.replace === m.find) p.push(`mutants[${i}].replace が find と同じ`)
    if (!m.find) { p.push(`mutants[${i}].find が空`); return }
    const text = readRepo(m.path)
    if (text === null) { p.push(`mutants[${i}].path が repo に通常のファイルとして無い（無いか symlink）: ${m.path}`); return }
    const n = occurrences(text, m.find)
    if (n !== 1) p.push(`mutants[${i}].find が ${m.path} に ${n} 回現れる（ちょうど 1 回が要る）`)
  })
  for (const [u, n] of Object.entries(count)) if (n > C.MAX_MUTANTS_PER_UNIT) p.push(`単位 ${u} の変異が ${n} 件（上限 ${C.MAX_MUTANTS_PER_UNIT}）`)
  return p
}

// 変異の案と測定の吟味を置く。同じ実装で案を作り直したときに、前の案の変異の結果を残さない。
function placePlan(L, rep) {
  for (const x of rep.numeric_reviews) L.numeric.reviews[x.criterion] = { key: L.impl_key, review: { verdict: x.verdict, limiter: x.limiter.trim(), checks: x.checks, summary: x.summary.trim() } }
  L.mutant_plan = { key: L.impl_key, mutants: rep.mutants.map(({ unit, path: p, find, replace, why }) => ({ unit, path: p, find, replace, why })) }
  if (L.mutants_run && L.mutants_run.key === L.impl_key) L.mutants_run = null
}
// 担当が repo を変えた波の案と吟味を捨てる。
export function dropPlan(L) {
  L.mutant_plan = null
  L.numeric.reviews = {}
}

export function submitPower(L, rep, { readRepo }) {
  const sp = C.shapeProblems(rep, C.POWER_SCHEMA)
  if (sp.length) return sp
  const p = [...mutantProblems(L, rep.mutants, readRepo), ...numericReviewProblems(L, rep.numeric_reviews)]
  if (p.length) return p
  placePlan(L, rep)
  L.power_tries = 0
  if (L.env_tries) delete L.env_tries.power
  return []
}

export function submitE2e(L, rep, { evidenceDir, checkEvidence, readLog, readRepo }) {
  const sp = C.shapeProblems(rep, C.E2E_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (!C.isStr(rep.summary)) p.push('summary が空')
  const needEvidence = rep.outcome === 'passed' || rep.outcome === 'failed'
  if (needEvidence && rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  const ev = validateEvidenceList(rep.evidence, { required: needEvidence, evidenceDir, checkEvidence })
  p.push(...ev.problems)
  p.push(...reasonProblems(L, rep.reasons, readLog))
  p.push(...mutantProblems(L, rep.mutants, readRepo))
  p.push(...numericReviewProblems(L, rep.numeric_reviews))
  if (p.length) return p

  placePlan(L, rep)
  const rows = new Map(reasonsTodo(L).map((r) => [r.path, r]))
  for (const x of rep.reasons) {
    const row = rows.get(x.path)
    row.reason = { verdict: x.verdict, quote: x.quote }
    if (x.verdict === 'defect') addEvent(L, { stage: 'e2e', kind: 'test_failed', text: `実装の前にテストの欠陥で落ちた: ${x.path}`, ref: x.path, unit: row.unit })
  }

  L.e2e_run = {
    outcome: rep.outcome,
    key: L.impl_key,
    summary: rep.summary.trim(),
    evidence: ev.normalized,
  }
  L.e2e_tries = 0
  if (L.env_tries) delete L.env_tries.e2e
  if (rep.outcome === 'failed') {
    addEvent(L, { stage: 'e2e', kind: 'verify_failed', text: `通しの実行が失敗した: ${rep.summary.trim()}` })
  }
  return []
}

// 実験の結果（#330）。決まったときは登録済みの選択肢の 1 つと、動かした証拠を要る。決まらないときは理由だけ。
export function submitExperiment(L, target, rep, { evidenceDir, checkEvidence }) {
  const sp = C.shapeProblems(rep, C.EXPERIMENT_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.finding_id !== target.id) p.push(`finding_id が違う: ${rep.finding_id}`)
  if (!C.isStr(rep.summary)) p.push('summary が空')
  const decided = rep.status === 'decided'
  if (decided) {
    if (!arr(target.outcomes).some((o) => o.option === rep.option)) p.push(`option が登録済みの選択肢でない: ${rep.option}`)
    if (!C.isStr(rep.observed)) p.push('observed（動かして見たこと）が空')
    if (!C.isStr(rep.command)) p.push('決まったときは実行した command が必要')
  } else if (rep.option !== '') p.push('undecided のとき option は空にする')
  if (rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  const ev = validateEvidenceList(rep.evidence, { required: decided, evidenceDir, checkEvidence })
  p.push(...ev.problems)
  if (p.length) return p
  L.repro_results[target.id] = {
    finding_id: target.id,
    key: reproKeyOf(L, target),
    status: rep.status,
    option: decided ? rep.option : null,
    observed: decided ? rep.observed.trim() : '',
    verdict: decided ? 'reproduced' : 'not_applicable',
    evidence_level: decided ? 4 : 1,
    command: String(rep.command || ''),
    summary: rep.summary.trim(),
    evidence: ev.normalized,
  }
  L.repro_tries[target.id] = 0
  if (L.env_tries) delete L.env_tries[target.id]
  return []
}

export function submitRepro(L, findingId, rep, { evidenceDir, checkEvidence }) {
  const target = arr(L.repro_queue).find((f) => f.id === findingId)
  if (!target) return [`再現キューに存在しない finding_id: ${findingId}`]
  if (target.origin === 'numeric') return submitNumericReview(L, target, rep)
  if (target.origin === 'experiment') return submitExperiment(L, target, rep, { evidenceDir, checkEvidence })
  const sp = C.shapeProblems(rep, C.REPRO_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.finding_id !== findingId) p.push(`finding_id が違う: ${rep.finding_id}`)
  if (!C.isStr(rep.summary)) p.push('summary が空')
  if (rep.verdict === 'reproduced') {
    if (![4, 5].includes(rep.evidence_level)) p.push(`reproduced の evidence_level は 4 または 5: ${rep.evidence_level}`)
    if (!C.isStr(rep.command)) p.push('reproduced には実行した command が必要')
    if (rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  } else {
    if (rep.evidence_level > 3) p.push(`${rep.verdict} の evidence_level は 3 以下: ${rep.evidence_level}`)
    if (rep.verdict === 'not_reproduced' && rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  }
  const ev = validateEvidenceList(rep.evidence, { required: rep.verdict === 'reproduced', evidenceDir, checkEvidence })
  p.push(...ev.problems)
  if (p.length) return p

  L.repro_results[findingId] = {
    finding_id: findingId,
    key: reproKeyOf(L, target),
    verdict: rep.verdict,
    evidence_level: rep.evidence_level,
    command: String(rep.command || ''),
    summary: rep.summary.trim(),
    evidence: ev.normalized,
  }
  L.repro_tries[findingId] = 0
  if (L.env_tries) delete L.env_tries[findingId]
  return []
}


export function questionsOf(L) {
  const qs = []
  if (e2ePending(L) && (L.e2e_tries || 0) >= MAX_ATTEMPTS) {
    qs.push({ id: 'attempts:e2e', text: '通しの実行が試行上限に達した。answer で補足して再開する', ...attemptsAdvice('通しの実行の手順', 'out/verify/status.json') })
  }
  if (powerPending(L) && L.power_tries >= MAX_ATTEMPTS) {
    qs.push({ id: 'attempts:power', text: '変異の案と測定の吟味が試行上限に達した。answer で補足して再開する', ...attemptsAdvice('変異の案と測定の吟味の手順', 'out/verify/status.json') })
  }
  for (const f of reproTodo(L)) {
    if ((L.repro_tries[f.id] || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${f.id}`, text: `指摘 ${f.id} の再現が試行上限に達した。answer で補足して再開する`, ...attemptsAdvice('指摘の再現の手順', 'out/verify/status.json') })
    }
  }
  return qs
}

export function decide(L) {
  // 段の再現は段を止めない。進みが無ければ完了にし、残りは write-findings が「判定できなかった」にする。
  if (L.fail_streak >= MAX_FAIL_STREAK) {
    if (stageActive(L)) return { stop: 'complete', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いたので、段の再現を流せた所までで終える`] }
    return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const qs = questionsOf(L)
  if (qs.length) return { stop: 'needs_input', reasons: ['検証の試行上限への判断が要る'], questions: qs }

  if (basePending(L)) return { step: 'measure' }
  if (beforePending(L)) return { step: 'before' }
  if (afterPending(L)) return { step: 'after' }
  if (afterFailed(L)) return { stop: 'complete', reasons: ['固定のテストが実装の後に落ちたため check 以降へ進まず完了した'] }
  if (checksPending(L)) return { step: 'checks' }
  if (checksFailed(L)) return { stop: 'complete', reasons: ['check が失敗したため通しの実行へ進まず完了した'] }
  if (stageFull(L) && afterProblems(L).length) return { stop: 'complete', reasons: ['固定・再現のファイルの結果を確かめられないため測定以降へ進まず完了した'] }
  if (measurePending(L)) return { step: 'measure' }
  if (stageFull(L) && measureFailed(L)) return { stop: 'complete', reasons: ['数値の基準を満たさないため変異へ進まず完了した'] }
  if (powerPending(L)) return { step: 'power' }
  if (e2ePending(L)) return { step: 'e2e' }
  if (mutantsPending(L)) return { step: 'mutants' }
  if (reproTodo(L).length) return { step: 'repro' }
  return { stop: 'complete', reasons: ['検証が完了した'] }
}

const currentMutants = (L) => (L.mutants_run && L.mutants_run.key === L.impl_key ? L.mutants_run : null)
// 段の full の記録の指摘: 固定・再現のファイル、check、測定のうち、最初に落ちたもの。固定・再現のファイルか check に確かめられない所があっても、
// 落ちたものがあればその指摘を先に返す。落ちたものが無ければ problems に返し、指摘 0 件として扱わせない。
export function fullFindings(L, goal) {
  const stop = (...problems) => ({ problems })
  const found = (rows) => ({ problems: [], findings: rows.map(({ path: p, claim }, i) => ({ id: `F${i + 1}`, layer: 'impl', severity: 'block', path: p, quote: '', claim })) })
  if (!L.impl_key) return stop('照らす実装のファイルが設計に無い')
  if (!L.test && L.units.some((u) => u.tests.length)) return stop('単位にテストがあるのにテストの argv（--test）が無い')
  if (afterPending(L)) return stop('固定・再現のファイルの、今の実装の結果が無い（next から続ける）')
  // ログの path は実行ごとに変わるので claim に入れない（loom が claim で同じ反例かを比べる）。
  if (afterFailed(L)) return found(L.after_run.results.filter((r) => r.ok === false).map((r) => ({ path: r.path, claim: `固定か再現のテストが実装の後に exit ${r.code} で落ちた: ${r.path}（ログの path は out/verify/status.json の after）` })))
  if (checksPending(L)) return stop('check の、今の実装の結果が無い（next から続ける）')
  const unpassed = checksFailed(L) ? L.checks_run.results.filter((r) => r.code !== 0) : []
  const bad = unpassed.filter((r) => r.code !== NO_EXIT_CODE)
  if (bad.length) return found(bad.map((r) => ({ path: r.id === 'B1' ? L.boundary_test.path : null, claim: `check ${r.id} ${JSON.stringify(r.argv)} が exit ${r.code} で失敗した（ログ: ${r.log}）` })))
  const unconfirmed = [...afterProblems(L), ...unpassed.map((r) => endCodeProblem(`check ${r.id}`, r.log))]
  if (unconfirmed.length) return stop(...unconfirmed)
  const N = numericAfterState(goal, { impl_key: L.impl_key, numeric: numericRows(L) })
  if (N.missing.length) return stop(`数値の基準に、今の実装の測定の行が無い: ${N.missing.join('・')}（--measure の定義を渡して流し直す）`)
  if (N.failed.length) return found(N.failed.map(({ id }) => ({ path: null, claim: numericFailText(L.measure.find((m) => m.criterion === id), L.numeric.after[id]) })))
  if (powerPending(L)) return stop('変異の案と測定の吟味の、今の実装の結果が無い（next から続ける）')
  if (mutantsPending(L)) return stop('変異の、今の実装の結果が無い（next から続ける）')
  return found([])
}
// 測定の定義のうち、利用者が渡した欄（goal から写した fail を除く）。
export const measureSpecs = (measure) => arr(measure).map(({ criterion, argv, runs }) => ({ criterion, argv, runs }))
export const userChecks = (L) => arr(L.checks).filter((c) => c.id !== TEST_CHECK_ID)
// 段の full の記録（VERIFY_AFTER）のうち、台帳から決まる欄。変異の結果は案と同じ並び。
export function afterRecord(L, goal) {
  const M = planCurrent(L) ? currentMutants(L) : null
  return {
    impl_key: L.impl_key,
    checks: userChecks(L).map((c) => c.argv),
    test: L.test,
    measure: measureSpecs(L.measure),
    mutants: M ? M.results.map((r, i) => ({ ...L.mutant_plan.mutants[i], verdict: r.verdict })) : [],
    inconclusive: numericAfterState(goal, { impl_key: L.impl_key, numeric: numericRows(L) }).inconclusive.map(({ id, reasons }) => ({ criterion: id, reasons })),
    unseen: powerUnseen(L),
  }
}
// 渡された --test が、台帳に固定した argv と違う理由（どちらかが無いか、同じなら null）。
export const testPinProblem = (L, test) => (L.test && test && C.canon(L.test) !== C.canon(test) ? `--test が台帳に固定した argv と違う（固定: ${JSON.stringify(L.test)}）` : null)
// stage-full に渡された定義を台帳に置く。違う定義で得た結果は捨てる。固定した基準値の測定と違う定義は理由を返す。
export function setStageDefinitions(L, { checks, test, measure }) {
  const pinned = testPinProblem(L, test)
  if (pinned) return pinned
  const now = measureSpecs(L.measure)
  const specOf = (xs, c) => C.canon(xs.find((m) => m.criterion === c) ?? null)
  const fixed = now.map((m) => m.criterion).filter((c) => L.numeric.base[c] && L.numeric.base[c].goal_version === L.goal_version && specOf(now, c) !== specOf(measure, c))
  if (fixed.length) return `今の goal の版の基準値を、違う測定の定義で測ってある: ${fixed.join('・')}（--measure は基準値を測った定義と同じにする）`
  L.test = L.test ?? test
  const next = withTestCheck(checks, L.test)
  if (C.canon(L.checks) !== C.canon(next)) {
    L.checks = next
    L.checks_run = null
  }
  if (C.canon(now) !== C.canon(measure)) {
    L.measure = measure
    L.numeric.after = {}
    dropPlan(L)
  }
  return null
}
// stage-full は今もう一度流す依頼なので、落ちた結果と確かめられなかった結果を捨てる。使い回すと、実装の外の原因を直しても同じ指摘を返し続ける。
// 通った結果と判断不能の測定は残す。
export function dropUnpassed(L) {
  if (afterFailed(L) || afterProblems(L).length) L.after_run = null
  if (checksFailed(L)) L.checks_run = null
  for (const c of measuredNow(L)) if (numericFailed(L.numeric.after[c].result)) delete L.numeric.after[c]
}

// テストの検出力で確かめていないもの（references/design.md「限界」の、run ごとに分かるもの）。
function powerUnseen(L) {
  const u = []
  if (!L.test) {
    if (!['repro', 'symptom', 'experiment'].includes(L.mode)) u.push({ what: 'test', why: 'テストの argv が無いので、テストの検出力を確かめていない' })
    if (L.mode === 'full' && afterFilesOf(L.units).length) u.push({ what: 'after', why: 'テストの argv が無いので、固定のテストと再現のテストを実装の後に流していない' })
    return u
  }
  if (beforePending(L)) u.push({ what: 'before', why: '実装の前の実行が未完了' })
  const B = L.before_run
  if (B && !B.readable) u.push({ what: 'before', why: B.why })
  if (B && B.readable) {
    const cur = new Map(testsHashOf(L).map((x) => [x.path, x.hash]))
    for (const r of B.results) {
      if (r.ok === null) u.push({ what: r.path, why: `${r.code === null ? `終了コードが無い（${r.end}）` : r.end}: ${r.path}` })
      else if (r.reason && r.reason.verdict === 'environment') u.push({ what: r.path, why: `実装の前にテストの外の環境で落ちた: ${r.reason.quote}` })
      else if (cur.has(r.path) && cur.get(r.path) !== r.hash) u.push({ what: r.path, why: '実装の後に書き直したテストで、実装の前の結果を持たない（変異だけで確かめる）' })
    }
  }
  const A = L.after_run
  if (A && !A.readable) u.push({ what: 'after', why: A.why })
  if (A) for (const r of A.results) if (r.ok === null) u.push({ what: r.path, why: `実装の後の固定のテストに終了コードが無い（${r.end}）: ${r.path}` })
  if (mutantsPending(L)) u.push({ what: 'mutants', why: '変異の実行が未完了' })
  if (planCurrent(L)) {
    const hit = new Set(L.mutant_plan.mutants.map((m) => m.unit))
    for (const id of new Set(switchedTests(L).map((f) => f.unit))) if (!hit.has(id)) u.push({ what: id, why: `単位 ${id} に変異を当てていない` })
  }
  // 段の full は 1〜3 で落ちた周も記録を書くので、前の実装の変異の結果を混ぜない。
  const M = stageFull(L) ? currentMutants(L) : L.mutants_run
  if (M && !M.readable) u.push({ what: 'mutants', why: M.why })
  if (M) for (const r of M.results) if (r.verdict === 'unattributed') u.push({ what: r.unit, why: `どのテストが落としたか決められない変異（${r.end ? `終了コードが無い（${r.end}）` : '他のテストか、全てを落とす変異'}）: ${r.why}` })
  return u
}

export function statusOf(L) {
  const unseen = []
  if (checksPending(L)) unseen.push({ what: 'checks', why: 'check が未実行' })
  if (e2ePending(L)) unseen.push({ what: 'e2e', why: '通しの実行が未完了' })
  if (powerPending(L)) unseen.push({ what: 'power', why: '変異の案と測定の吟味が未完了' })
  for (const f of reproTodo(L)) unseen.push(f.origin === 'experiment' ? { what: f.id, why: '実験が未完了' } : f.origin === 'symptom' ? { what: f.id, why: '症状の再現が未完了' } : f.origin === 'numeric' ? { what: f.id, why: '数値の基準値の吟味が未完了' } : { what: f.id, why: '振る舞いの指摘が未再現' })
  if (basePending(L) || measurePending(L)) unseen.push({ what: 'numeric', why: '数値の基準の測定が未完了' })
  const numeric = numericRows(L)
  for (const r of numeric.filter((x) => x.phase === 'after')) {
    if (!numericPasses(r) && !numericFailed(r)) unseen.push({ what: r.criterion, why: `数値の基準が判断不能（合格に数えない）: ${r.reasons.join('・') || '吟味'}` })
  }
  unseen.push(...powerUnseen(L))
  for (const f of arr(L.repro_queue).filter((x) => x.origin === 'symptom')) {
    const r = L.repro_results[f.id]
    if (r && r.key === reproKeyOf(L, f) && r.verdict !== 'reproduced') unseen.push({ what: f.id.slice('symptom:'.length), why: `未再現: 症状が今の実装で起きなかった（${r.verdict}。修正を必須の成果に数えない）` })
  }

  const repro = arr(L.repro_queue)
    .filter((f) => !isPreItem(f))
    .map((f) => L.repro_results[f.id])
    .filter((r) => r && r.key === L.impl_key)
    .map(({ finding_id, verdict, evidence_level, command, summary, evidence }) => ({
      finding_id, verdict, evidence_level, command, summary, evidence,
    }))

  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: questionsOf(L),
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
    mode: L.mode,
    impl_key: L.impl_key,
    checks: L.checks_run
      ? { passed: L.checks_run.passed, key: L.checks_run.key, results: L.checks_run.results }
      : { passed: null, key: null, results: [] },
    e2e: L.e2e_run
      ? { outcome: L.e2e_run.outcome, key: L.e2e_run.key, summary: L.e2e_run.summary, evidence: L.e2e_run.evidence }
      : null,
    repro,
    numeric,
    symptom: arr(L.repro_queue)
      .filter((f) => f.origin === 'symptom')
      .map((f) => ({ f, r: L.repro_results[f.id] }))
      .filter(({ f, r }) => r && r.key === reproKeyOf(L, f))
      .map(({ f, r }) => ({ criterion: f.id.slice('symptom:'.length), goal_version: f.goal_version, verdict: r.verdict, evidence_level: r.evidence_level, command: r.command, summary: r.summary, evidence: r.evidence })),
    before: L.before_run
      ? { tests_hash: L.before_run.tests_hash, pins: arr(L.before_run.pins), readable: L.before_run.readable, baseline: L.before_run.baseline, results: L.before_run.results.map(({ end, rows, ...r }) => r) }
      : null,
    mutants: L.mutants_run
      ? { key: L.mutants_run.key, readable: L.mutants_run.readable, baseline: L.mutants_run.baseline, results: L.mutants_run.results.map(({ end, ...r }) => r) }
      : null,
    after: L.after_run
      ? { key: L.after_run.key, readable: L.after_run.readable, baseline: L.after_run.baseline, results: L.after_run.results.map(({ end, ...r }) => r) }
      : null,
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (!['before', 'full', 'repro', 'symptom', 'experiment'].includes(L.mode)) p.push(`mode が before・full・repro・symptom・experiment でない: ${L.mode}`)
  if (!(L.test === null || Array.isArray(L.test))) p.push('test が null か配列でない')
  if (typeof L.reads_test_design !== 'boolean') p.push('reads_test_design が真偽値でない')
  if (!(L.stage_hand === null || isObj(L.stage_hand))) p.push('stage_hand が null か object でない')
  if (!(L.mutant_plan === null || (isObj(L.mutant_plan) && Array.isArray(L.mutant_plan.mutants)))) p.push('mutant_plan が null か { key, mutants } でない')
  if (!(L.pre_impl === null || Number.isInteger(L.pre_impl))) p.push('pre_impl が null か整数でない')
  if (!C.isStr(L.repo)) p.push('repo が空')
  for (const k of ['checks', 'units', 'all_owned', 'repro_queue', 'answers', 'before_reported']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.repro_results)) p.push('repro_results が object でない')
  if (!Array.isArray(L.measure)) p.push('measure が配列でない')
  if (!isObj(L.numeric) || !isObj(L.numeric.base) || !isObj(L.numeric.after) || !isObj(L.numeric.reviews)) p.push('numeric が { base, after, reviews } の object でない')
  if (!isObj(L.roles) || !isObj(L.roles.runner)) p.push('roles に runner が無い')
  return p
}
