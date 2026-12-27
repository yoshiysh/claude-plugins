// 固定合成リポジトリ（文書＋Rust/TS/Python 多言語コード）で、candidates の検出再現率と、
// audit の --graph off（A）と --graph on（B）が担当へ渡す参照（context）・静的リード・実行時間の差を計測する。
// 非公開データに一切依存せず、誰でも `node scripts/benchmark-audit-graph.mjs` で再現できる。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as auditMain } from '../plugins/loom/skills/audit/scripts/audit-cli.mjs'
import { drive, putFile, putGoal, validGoalContract } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'

// 複数ドメイン（auth / billing / notify / ops）にまたがる固定合成リポジトリ。
// ドメイン別の参照文書（context）を配置し、単位ごとに列挙される参照の差を実測する。
export function buildFixture(root) {
  const pad = (domain) => `\n${`補足資料（${domain} ドメインの詳細手順・運用メモ・用語集）。\n`.repeat(40)}`

  const prev = {
    'docs/prd-auth.md': '#### PR-AUTH-01 セッション復元\nアカウントの復元期限は 30 日とする。\n',
    'docs/spec-auth.md': '#### SP-AUTH-01 復元仕様\nPR-AUTH-01 に従い `verify_token` で復元期限を 30 日以内か検証する。\n',
    'docs/design-auth.md': '## 認証設計\n`verify_token` はセッション復元期限を検証する。\n',
    'docs/README-auth.md': '## 認証運用\n詳細は [認証設計](design-auth.md#認証設計) と [欠落節](design-auth.md#存在しない節) を参照。\n',
    'src/auth.ts': '// SP-AUTH-01\nexport function verify_token(days: number): boolean {\n  return days <= 30;\n}\n',
    'src/auth.test.ts': "import { verify_token } from './auth';\ntest('auth expiry', () => {\n  verify_token(30);\n});\n",
  }

  const currentTargets = {
    'docs/prd-auth.md': '#### PR-AUTH-01 セッション復元\nアカウントの復元期限は 7 日とする。\n',
    'docs/spec-auth.md': '#### SP-AUTH-01 復元仕様\nPR-AUTH-01 に従い `verify_token` で復元期限を 30 日以内か検証する。\n',
    'docs/design-auth.md': '## 認証設計\n`verify_token` はセッション復元期限を検証する。\n',
    'docs/README-auth.md': '## 認証運用\n詳細は [認証設計](design-auth.md#認証設計) と [欠落節](design-auth.md#存在しない節) を参照。\n',
    'src/auth.ts': '// SP-AUTH-01\nexport function verify_token(days: number): boolean {\n  return days <= 30;\n}\n',
    'src/auth.test.ts': "import { verify_token } from './auth';\ntest('auth expiry', () => {\n  verify_token(30);\n});\n",
    'docs/spec-billing.md': '#### SP-BILL-01 課金計算\n`calc_invoice` で課金を実行する。\n#### SP-BILL-02 未実装課金仕様\n将来対応の課金ルール。\n',
    'src/billing.rs': [
      '// SP-BILL-01',
      'pub fn calc_invoice(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32) -> i32 {',
      '    let _ = (a, b, c, d, e, f);',
      '    60 * 60',
      '}',
      'pub fn undocumented_export() -> i32 { 3600 }',
      'fn unused_private_helper() -> i32 { 3600 }',
    ].join('\n') + '\n',
    'src/notify.py': 'def send_reminder():\n    return 30\n',
    'src/log_a.ts': "import { logB } from './log_b';\nexport function logA() { return logB(); }\n",
    'src/log_b.ts': "import { logA } from './log_a';\nexport function logB() { return logA(); }\n",
  }

  // ドメインごとに独立した参照文書（context）。
  // auth は docs/context-auth.md と繋がり、billing/notify/ops は独立した大容量参照文書。
  const currentContexts = {
    'docs/context-auth.md': `## 認証参照\n\`verify_token\` の運用基準。${pad('auth')}`,
    'docs/context-billing.md': `## 課金参照\n\`calc_invoice\` の税率基準。${pad('billing')}`,
    'docs/context-notify.md': `## 通知参照\n\`send_reminder\` の配信基準。${pad('notify')}`,
    'docs/context-ops.md': `## 共通運用参照\n一般的な監視手順。${pad('ops')}`,
  }

  const prevDir = path.join(root, 'previous')
  const curDir = path.join(root, 'current')
  const prevFiles = Object.entries(prev).map(([rel, text]) => putFile(prevDir, rel, text))
  const targetFiles = Object.entries(currentTargets).map(([rel, text]) => putFile(curDir, rel, text))
  const contextFiles = Object.entries(currentContexts).map(([rel, text]) => putFile(curDir, rel, text))
  return { prevDir, curDir, prevFiles, targetFiles, contextFiles, currentTargets }
}

// 注入の意図から決めた期待値。検出された箇所の集合がこれと完全に一致したときだけ、その種類を検出できたとみなす。
// 孤立の logA・logB・send_reminder は閉路と定数の重複のために置いた関数で、文書にもテストにも結ばれないので規則どおり孤立になる。
const EXPECTED = {
  // PRD だけを 30 日から 7 日へ変え、仕様は 30 日のまま残した。
  numeric_conflict: ['日: docs/prd-auth.md:PR-AUTH-01=7 <> docs/spec-auth.md:SP-AUTH-01=30'],
  // 同じ行の #認証設計 は実在するので、切れているのは 1 件だけ。
  anchor_not_found: ['docs/README-auth.md:2 -> design-auth.md#存在しない節 (anchor_not_found)'],
  // PRD の変更は、仕様 → 実装 → 設計書・README・テストまで届く。
  multi_hop_drift: [
    'docs/prd-auth.md:PR-AUTH-01 -> docs/spec-auth.md:SP-AUTH-01',
    'docs/prd-auth.md:PR-AUTH-01 -> src/auth.ts:verify_token',
    'docs/prd-auth.md:PR-AUTH-01 -> docs/design-auth.md:認証設計',
    'docs/prd-auth.md:PR-AUTH-01 -> docs/README-auth.md:認証運用',
    'docs/prd-auth.md:PR-AUTH-01 -> src/auth.test.ts:auth expiry',
  ],
  // 3600 は 60 * 60 と書いた calc_invoice を含む。
  dry_magic_number: [
    '30: src/auth.ts:verify_token, src/notify.py:send_reminder',
    '3600: src/billing.rs:calc_invoice, src/billing.rs:undocumented_export, src/billing.rs:unused_private_helper',
  ],
  ssot_scattered_value: ['30: docs/spec-auth.md:SP-AUTH-01, src/auth.ts:verify_token, src/notify.py:send_reminder'],
  kiss_parameter_count: ['src/billing.rs:calc_invoice'],
  yagni_unreferenced: ['src/billing.rs:unused_private_helper'],
  cycle: ['file: src/log_a.ts, src/log_b.ts', 'node: src/log_a.ts:logA, src/log_b.ts:logB'],
  layer_orphan: [
    'spec_without_impl_or_test: docs/spec-billing.md:SP-BILL-02',
    'impl_without_doc: src/billing.rs:undocumented_export',
    'impl_without_doc: src/notify.py:send_reminder',
    'impl_without_doc: src/log_a.ts:logA',
    'impl_without_doc: src/log_b.ts:logB',
    'impl_without_test: src/billing.rs:calc_invoice',
    'impl_without_test: src/billing.rs:undocumented_export',
    'impl_without_test: src/notify.py:send_reminder',
    'impl_without_test: src/log_a.ts:logA',
    'impl_without_test: src/log_b.ts:logB',
  ],
}

// scan（candidates の出力）を 9 種ごとに期待値と突き合わせ、{ 種類: 完全一致したか } を返す。
export function judgeInjected(scan, curDir) {
  const file = (i) => path.relative(curDir, scan.files[i])
  const site = (i) => `${file(scan.sites[i].file)}:${scan.sites[i].name}`
  const list = (ids, name) => ids.map(name).sort().join(', ')
  const byRule = (rule) => scan.principles.filter((p) => p.rule === rule)
  // 重複した値は detail にしか出ない。
  const valued = (rule) => byRule(rule).map((p) => `${p.detail.match(/\d+/)?.[0]}: ${list(p.sites, site)}`)
  const located = (rule) => byRule(rule).map((p) => list(p.sites, site))
  const found = {
    numeric_conflict: scan.numeric_conflicts.map((c) => `${c.unit}: ${[`${site(c.a)}=${c.value_a}`, `${site(c.b)}=${c.value_b}`].sort().join(' <> ')}`),
    anchor_not_found: scan.unresolved_links.map((u) => `${file(u.file)}:${u.line} -> ${u.target} (${u.reason})`),
    multi_hop_drift: scan.drift_paths.map((d) => `${site(d.from)} -> ${site(d.to)}`),
    dry_magic_number: valued('dry_magic_number'),
    ssot_scattered_value: valued('ssot_scattered_value'),
    kiss_parameter_count: located('kiss_parameter_count'),
    yagni_unreferenced: located('yagni_unreferenced'),
    cycle: scan.structure.cycles.map((c) => `${c.scope}: ${list(c.members, c.scope === 'file' ? file : site)}`),
    layer_orphan: scan.structure.layer_orphans.map((o) => `${o.kind}: ${site(o.node)}`),
  }
  const key = (xs) => JSON.stringify([...xs].sort())
  return Object.fromEntries(Object.entries(EXPECTED).map(([kind, expected]) => [kind, key(found[kind]) === key(expected)]))
}

export function scanFixture({ targetFiles, prevFiles }) {
  const argv = ['candidates']
  for (const f of targetFiles) argv.push('--target', f)
  for (const f of prevFiles) argv.push('--previous', f)
  const r = auditMain(argv)
  if (r.code !== 0) throw new Error(`candidates failed: ${JSON.stringify(r.output)}`)
  return r.output
}

function setupAuditState(root, { curDir, targetFiles, contextFiles }, graphMode) {
  const state = path.join(root, `state-${graphMode}`)
  mkdirSync(state, { recursive: true })
  putGoal(state, validGoalContract(), true)
  const argv = ['init', '--state', state, '--repo', curDir, '--graph', graphMode]
  for (const f of targetFiles) argv.push('--target', f)
  for (const f of contextFiles) argv.push('--context', f)
  const init = auditMain(argv)
  if (init.code !== 0) throw new Error(`init (${graphMode}) failed: ${JSON.stringify(init.output)}`)
  return state
}

export async function runAuditVariant(root, fixture, graphMode) {
  const { curDir, contextFiles, currentTargets } = fixture
  const state = setupAuditState(root, fixture, graphMode)
  const t0 = performance.now()
  // 担当の中の例外は Workflow の道具が飲むので、ここでは記録だけして、集計と検査は drive の後に行う。
  const handed = []
  const r = await drive(state, {
    file: ({ task, claim }) => {
      handed.push({ claim, paths: task.context.map((c) => c.path), hints: task.hints.length })
      const raw = currentTargets[task.unit.path] || ''
      const firstLine = raw.split('\n').find((l) => l.trim() && !/^#{1,6}\s/.test(l)) || raw.split('\n')[0]
      return {
        seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: firstLine.trim() })),
        findings: [], references: [], guarantees: [], premises: [],
      }
    },
  }, { out: path.join(root, `out-${graphMode}`), maxSteps: 10 })
  const elapsedMs = Number((performance.now() - t0).toFixed(2))
  if (!r.probe) throw new Error(`audit (${graphMode}) が probe に到達しない: ${JSON.stringify(r.stop)}`)
  const { coverage } = readContract(state, KIND.AUDIT_STATUS, { file: 'status-default.json' })
  if (coverage.seen !== coverage.total) throw new Error(`audit (${graphMode}) に受理されていない単位がある: ${JSON.stringify(coverage)}`)
  const pq = readContract(state, KIND.PROBE_QUERY, { file: r.probe.query_file })

  const contextBytes = new Map(contextFiles.map((f) => [path.relative(curDir, f), readFileSync(f).length]))
  const bytesOf = (paths) => paths.reduce((n, p) => {
    if (!contextBytes.has(p)) throw new Error(`audit (${graphMode}) が fixture に無い参照を渡した: ${p}`)
    return n + contextBytes.get(p)
  }, 0)
  // 1 回の claim で受け取った担当は同じ文書を一度読めば足りるので、claim ごとに path の和集合を取る。
  const claims = [...new Set(handed.map((h) => h.claim))]
  const claimPaths = claims.map((c) => [...new Set(handed.filter((h) => h.claim === c).flatMap((h) => h.paths))])
  return {
    graphMode,
    elapsedMs,
    seenUnits: coverage.seen,
    totalUnits: coverage.total,
    fileTasks: handed.length,
    fileClaims: claims.length,
    perTaskListedContextUnits: handed.reduce((n, h) => n + h.paths.length, 0),
    perTaskListedContextBytes: handed.reduce((n, h) => n + bytesOf(h.paths), 0),
    claimContextBytes: claimPaths.reduce((n, paths) => n + bytesOf(paths), 0),
    totalHints: handed.reduce((n, h) => n + h.hints, 0),
    probeStaticFindings: pq.intents.filter((i) => i.kind === 'finding').length,
  }
}

const reductionPct = (off, on) => (off ? Number((((off - on) / off) * 100).toFixed(1)) : 0)

export async function runBenchmark() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-audit-graph-bench-')))
  // init は run の記録を開く。向け先を変えないと、直接実行のたびに利用者のホームへ偽の記録が残る。
  const prevRunsRoot = process.env.LOOM_RUNS_ROOT
  try {
    process.env.LOOM_RUNS_ROOT = path.join(root, 'runs')
    const fixture = buildFixture(root)

    // 1. candidates 単発計測（注入 9 種の検出再現率 + レイテンシ）
    scanFixture(fixture) // ウォームアップ（初回ビルドを除いた日常クエリ速度を測る）
    const ct0 = performance.now()
    const scan = scanFixture(fixture)
    const candidatesMs = Number((performance.now() - ct0).toFixed(2))
    const injected = judgeInjected(scan, fixture.curDir)
    const detectedCount = Object.values(injected).filter(Boolean).length
    const totalInjected = Object.keys(injected).length

    // 2. 本番 audit の A/B 比較（--graph off vs --graph on）
    const off = await runAuditVariant(root, fixture, 'off')
    const on = await runAuditVariant(root, fixture, 'on')

    return {
      candidates: {
        elapsedMs: candidatesMs,
        indexed: scan.indexed,
        detected: detectedCount,
        totalInjected,
        recall: Number((detectedCount / totalInjected).toFixed(3)),
        injected,
      },
      auditAB: {
        off,
        on,
        perTaskListedContextUnitsReductionPct: reductionPct(off.perTaskListedContextUnits, on.perTaskListedContextUnits),
        perTaskListedContextBytesReductionPct: reductionPct(off.perTaskListedContextBytes, on.perTaskListedContextBytes),
        claimContextBytesReductionPct: reductionPct(off.claimContextBytes, on.claimContextBytes),
      },
    }
  } finally {
    if (prevRunsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = prevRunsRoot
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runBenchmark()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}
