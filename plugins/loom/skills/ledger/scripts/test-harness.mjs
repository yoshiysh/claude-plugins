// ledger のテストだけが使う道具: 一時ディレクトリ、持ち主を導ける位置の fixture の file、正しい共通の枠と契約ファイルの見本、
// ledger の scripts の写しと、その写しを名前つきで import する fixture を子プロセスで流す口（references/api.md「置き場」「テストの置き場」）。
// INV-1 に従い、import するのは node の組込みだけ。fixture の file はテストが計算した path を import() で読まず、子プロセスで流す。
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// 本物の ledger の scripts（symlink 越しでも実体）。
export const LEDGER_SCRIPTS = realpathSync(import.meta.dirname)

// realpath にした一時ディレクトリ（macOS の /var は /private/var への symlink で、ledger が返す path は realpath のため）。
export function tmpRoot(t, prefix = 'ledger-test-') {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// <root>/<base>/<name>/scripts/<file> を作り、その file:// URL を返す（openLedger の metaUrl。中身は読まれない）。
export function skillFile(root, name, { base = 'skills', file = 'x.mjs' } = {}) {
  const dir = path.join(root, base, name, 'scripts')
  mkdirSync(dir, { recursive: true })
  const f = path.join(dir, file)
  writeFileSync(f, '// fixture\n')
  return pathToFileURL(f).href
}

export function makeState(root, name = 'state') {
  const d = path.join(root, name)
  mkdirSync(d, { recursive: true })
  return d
}

// 台帳の共通の枠（api.md「台帳の共通の枠」）の正しい見本。
export const frame = (extra = {}) => ({ version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null, ...extra })

// status の共通の欄（api.md「共通の欄」）の正しい見本。pending と calls は null や [] でない有効な値にする（各欄の型と範囲を崩すケースの元）。
export const validStatus = (extra = {}) => ({
  schema: 1,
  cycle: 1,
  stopped: { stop: 'needs_input', reasons: ['問いに答えが要る'] },
  questions: [{ id: 'Q1', text: '対象はどれか', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }],
  pending: { call_id: 'c1', step: 'design', wave: 1 },
  events: [{ id: 'E1', cycle: 1, stage: 'design', kind: 'blocked', text: '止まった', ref: null, unit: null }],
  calls: [{ call_id: 'c1', agents: 2, failed: 0, tokens: 100 }],
  agents_total: 3,
  unseen: [{ what: 'a.md', why: '読めなかった' }],
  ...extra,
})

const HEX = 'a'.repeat(64)
// goal の契約（api.md「goal の契約」）の正しい見本。
export const validGoal = (extra = {}) => ({
  schema: 1,
  text: '目標の冒頭の文',
  goal: [{ id: 'G1', text: '利用者が結果を受け取る', cites: [{ source: 'request', quote: '結果を受け取りたい' }] }],
  criteria: [{ id: 'AC1', text: '結果が 1 つ返る', cites: [{ source: 'spec', quote: '1 つ返す' }], kind: 'none' }],
  constraints: [],
  decisions: [{ id: 'D1', text: '形は JSON', cites: [{ source: 'decisions', quote: 'JSON にする' }] }],
  sources: { request: HEX, decisions: HEX, spec: null },
  version: 'v-0001',
  unmet: [],
  ...extra,
})
// goal の契約の unmet の項（受け止められていない成果。goal の references/design.md「ledger の変更」）の正しい見本。
export const validUnmet = (extra = {}) => ({ id: 'O1', outcome: '受け止められていない成果', quotes: [{ source: 'request', quote: '結果を受け取りたい' }], ...extra })

// audit の status・phase・probe の問い/答えの契約の正しい見本（audit の references/design.md「契約ファイルと ledger の変更」）。
export const validAuditStatus = (extra = {}) => validStatus({
  phase: 'design',
  goal_version: 'v-0001',
  units: [],
  context: [],
  coverage: { total: 0, seen: 0, disclosed: 0, unseen: 0, ratio: 0 },
  skip: [],
  full_review: { read: [], unread: [], state: null, reason: null, cause: null },
  findings: { verdict_counts: [], layer_counts: [], confirmed: [], unverifiable: [] },
  references: [],
  groups: [],
  intents: [],
  undecided: [],
  phases: [],
  saturation: [],
  calibration: null,
  metrics: { reads_new: 0, reads_carried: 0, role_agents: [] },
  ...extra,
})
export const validAuditPhase = (extra = {}) => ({
  schema: 1,
  phase: 'design',
  frame_sig: 'sig-0001',
  phase_start: { cycle: 1, agents: 0, events: 0, reframes: 0 },
  ...extra,
})
export const validProbeQuery = (extra = {}) => ({
  schema: 1,
  bundle_id: 'b1',
  stage_label: 'global',
  group: { enabled: true, guide: '束ねる', schema_hint: '{}' },
  units: [],
  facts: [],
  intents: [],
  ...extra,
})
export const validProbeAnswer = (extra = {}) => ({
  schema: 1,
  bundle_id: 'b1',
  judgments: [],
  undecided: [],
  groups: null,
  ...extra,
})

// dir の下のファイル（symlink は辿らずに 1 つのファイルとして数える）を、dir からの相対 path の集合で返す。
export function walkFiles(dir) {
  const out = new Set()
  const rec = (d) => {
    for (const e of readdirSync(d)) {
      const p = path.join(d, e)
      const st = lstatSync(p)
      if (st.isDirectory()) rec(p)
      else out.add(path.relative(dir, p))
    }
  }
  rec(dir)
  return out
}

// dir の下の全てのファイルを { dir からの相対 path: 中身の sha256 } で返す。symlink は辿らず、`link:<先>` の印にする。
// 操作の前後で、他の置き場のバイトが等しいことを照らす（段の置き場の「巻き込まない」の検査）。dir が無ければ {}。
export function bytesOf(dir) {
  const out = {}
  const rec = (d) => {
    for (const e of readdirSync(d).sort()) {
      const p = path.join(d, e)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) out[path.relative(dir, p)] = `link:${readlinkSync(p)}`
      else if (st.isDirectory()) rec(p)
      else out[path.relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  if (existsSync(dir)) rec(dir)
  return out
}

// run ごとの todo の契約（LOOM_TODO）の正しい見本。段は prd・spec・test・impl が未着手。
export const validTodo = (extra = {}) => ({
  schema: 1,
  playbook: 'create',
  run: 1,
  items: ['prd', 'spec', 'test', 'impl'].map((stage) => ({ stage, state: 'pending' })),
  reorders: [],
  ...extra,
})

// 指摘の契約（AUDIT_FINDINGS などの FINDINGS_SCHEMA）の正しい見本。LLM の検証の周 1 の指摘 1 件。
export const validFinding = (extra = {}) => ({ id: 'F1', layer: 'spec', severity: 'high', claim: '仕様が入力の上限を決めていない', path: 'docs/spec.md', quote: '入力の長さは呼び出し元が決める', ...extra })
export const validFindings = (extra = {}) => ({
  schema: 1,
  run: 1,
  entry: 1,
  round: 1,
  hand: 4,
  check: 'llm',
  method: 'llm',
  findings: [validFinding()],
  ...extra,
})

// ledger の scripts を <skillDir>/scripts へ写す（テストとこの道具は写さない）。
export function copyLedger(skillDir) {
  cpSync(LEDGER_SCRIPTS, path.join(skillDir, 'scripts'), { recursive: true, filter: (p) => !p.endsWith('.test.mjs') && path.basename(p) !== 'test-harness.mjs' })
}

// 兄弟の fixture スキルの file の中身。ledger の api.mjs を文字列の literal の指定子で、名前つきで import し、body を流して結果を標準出力の JSON で返す。
// body は async 関数の本体で、input（argv[2] の JSON）を読める。openLedger の第 1 引数には import.meta.url をそのまま書く。
export const fixtureText = (body) => `import { openLedger, openWorkspace, readContract, listContracts, readLog, KIND, LedgerError } from '../../ledger/scripts/api.mjs'
const input = JSON.parse(process.argv[2] || '{}')
try {
  const out = await (async () => {
${body}
  })()
  process.stdout.write(JSON.stringify({ ok: true, out: out === undefined ? null : out }))
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, ledgerError: e instanceof LedgerError, message: String((e && e.message) || e), busy: !!(e && e.extra && e.extra.busy) }))
}
`

export function writeFixture(skillDir, body, file = 'run.mjs') {
  mkdirSync(path.join(skillDir, 'scripts'), { recursive: true })
  const f = path.join(skillDir, 'scripts', file)
  writeFileSync(f, fixtureText(body))
  return f
}

// fixture を子プロセスで流し、{ status, stderr, result } を返す（result は標準出力の JSON。読めなければ null）。
export function runFixture(file, input = {}) {
  const r = spawnSync(process.execPath, [file, JSON.stringify(input)], { encoding: 'utf8' })
  let result = null
  try { result = JSON.parse(r.stdout) } catch { result = null }
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, result }
}

// 同じ fixture を並べて流す（判断ログの log.lock の直列を確かめる）。
export function runFixtureAsync(file, input = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [file, JSON.stringify(input)])
    let stdout = ''
    let stderr = ''
    c.stdout.on('data', (b) => { stdout += b })
    c.stderr.on('data', (b) => { stderr += b })
    c.on('close', (status) => {
      let result = null
      try { result = JSON.parse(stdout) } catch { result = null }
      resolve({ status, stderr, stdout, result })
    })
  })
}

// LedgerError で拒まれることを照らす。
// 設計の契約（DESIGN_SCHEMA）の正しい見本。files は添付の { name, hash }（attach の返り値）で、arch_file と units[].file はその名前。
// U1 は固定のファイルを持ち、U2 は持たない。
export const DESIGN_DOCS = { 'docs/_architecture.md': '# 方式設計\n', 'docs/U1.md': '# U1\n', 'docs/U2.md': '# U2\n' }
export function validDesign(files = Object.keys(DESIGN_DOCS).map((name) => ({ name, hash: '0000000000000000' }))) {
  return {
    schema: 1,
    goal_version: 'g1',
    version: 'd1',
    link_pattern: 'U\\d+',
    arch_file: 'docs/_architecture.md',
    files,
    units: [
      {
        id: 'U1', kind: 'code', title: '土台', responsibility: 'コア',
        paths: ['src/a.mjs'], tests: ['src/a.test.mjs', 'src/pin.test.mjs'], pins: ['src/pin.test.mjs'], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
        design_hash: 'h1', file: 'docs/U1.md', rounds: 0,
      },
      {
        id: 'U2', kind: 'code', title: '入口', responsibility: '呼び出し',
        paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
        design_hash: 'h2', file: 'docs/U2.md', rounds: 0,
      },
    ],
    contracts: [],
    copies: [],
    landings: [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: ['U1', 'U2'] }],
    landings_version: 'lv1',
  }
}
// design の手がかり W で DESIGN_DOCS を添付し、その指紋を載せた設計の契約を返す（書くのは呼ぶ側）。
export const attachDesign = (W, docs = DESIGN_DOCS) => validDesign(Object.entries(docs).map(([name, text]) => W.attach(name, text)))

export const isLedgerError = (LedgerError) => (e) => e instanceof LedgerError
