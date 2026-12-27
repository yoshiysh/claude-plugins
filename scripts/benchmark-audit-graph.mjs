// 固定合成リポジトリ（文書＋Rust/TS/Python 多言語コード）で、
// audit の --graph off（A）と --graph on（B）および candidates の検出再現率・context 削減・実行時間を A/B 計測する。
// 非公開データに一切依存せず、誰でも `node scripts/benchmark-audit-graph.mjs` で再現できる。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { GOAL_INPUT_KEYS, KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as auditMain } from '../plugins/loom/skills/audit/scripts/audit-cli.mjs'
import { drive, putContract, validGoalContract } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'

const HEX = 'a'.repeat(64)
const putGoal = (state, goal) => {
  putContract(state, 'goal', 'goal.json', goal)
  putContract(state, 'goal', 'status.json', {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: [] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 0,
    unseen: [],
    verified_goal_version: goal.version,
    verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: HEX } : null])),
  })
}

const put = (root, rel, text) => {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf8')
  return full
}

// 複数ドメイン（auth / billing / notify / audit_log）にまたがる固定合成リポジトリ。
// 大型のドメイン別参照文書（context）を配置し、無関係な context の削減量も実測する。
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
  const prevFiles = Object.entries(prev).map(([rel, text]) => put(prevDir, rel, text))
  const targetFiles = Object.entries(currentTargets).map(([rel, text]) => put(curDir, rel, text))
  const contextFiles = Object.entries(currentContexts).map(([rel, text]) => put(curDir, rel, text))
  return { prevDir, curDir, prevFiles, targetFiles, contextFiles, currentTargets }
}

function setupAuditState(root, name, curDir, targetFiles, contextFiles, graphMode) {
  const state = path.join(root, `state-${name}`)
  mkdirSync(state, { recursive: true })
  putGoal(state, validGoalContract(), true)
  const argv = ['init', '--state', state, '--repo', curDir, '--graph', graphMode]
  for (const f of targetFiles) argv.push('--target', f)
  for (const f of contextFiles) argv.push('--context', f)
  const init = auditMain(argv)
  if (init.code !== 0) throw new Error(`init (${graphMode}) failed: ${JSON.stringify(init.output)}`)
  return state
}

async function runAuditVariant(root, name, curDir, targetFiles, contextFiles, currentTargets, graphMode) {
  const state = setupAuditState(root, name, curDir, targetFiles, contextFiles, graphMode)
  const out = path.join(root, `out-${name}`)
  const contextByteByPath = new Map(
    contextFiles.map((f) => [path.relative(curDir, f), Buffer.byteLength(readFileSync(f, 'utf8'), 'utf8')]),
  )
  const t0 = performance.now()
  let fileTasks = 0
  let totalContextUnits = 0
  let totalContextBytes = 0
  let totalHints = 0
  const readPaths = new Set()
  const r = await drive(state, {
    file: ({ task }) => {
      fileTasks += 1
      readPaths.add(task.unit.path)
      totalContextUnits += task.context.length
      for (const c of task.context) totalContextBytes += contextByteByPath.get(c.path) || 0
      totalHints += task.hints.length
      const raw = currentTargets[task.unit.path] || ''
      const firstLine = raw.split('\n').find((l) => l.trim() && !/^#{1,6}\s/.test(l)) || raw.split('\n')[0]
      return {
        seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: firstLine.trim() })),
        findings: [], references: [], guarantees: [], premises: [],
      }
    },
  }, { out, maxSteps: 10 })
  const elapsedMs = Number((performance.now() - t0).toFixed(2))
  let probeStaticFindings = 0
  if (r.probe) {
    const pq = readContract(state, KIND.PROBE_QUERY, { file: r.probe.query_file })
    probeStaticFindings = pq.intents.filter((i) => i.kind === 'finding').length
  }
  return {
    graphMode,
    elapsedMs,
    targetUnitsRead: readPaths.size,
    totalTargetUnits: targetFiles.length,
    fileTasks,
    totalContextUnits,
    totalContextBytes,
    estimatedContextTokens: Math.round(totalContextBytes / 4),
    totalHints,
    probeStaticFindings,
  }
}

export async function runBenchmark() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'loom-audit-graph-bench-'))
  try {
    const { curDir, prevFiles, targetFiles, contextFiles, currentTargets } = buildFixture(root)

    // 1. candidates 単発計測（全 9 種の注入欠陥の検出再現率 + レイテンシ）
    const cArgv = ['candidates']
    for (const f of targetFiles) cArgv.push('--target', f)
    for (const f of prevFiles) cArgv.push('--previous', f)
    // ウォームアップ（初回ビルドを除いた日常クエリ速度を測る）
    const warm = auditMain(cArgv)
    if (warm.code !== 0) throw new Error(`candidates failed: ${JSON.stringify(warm.output)}`)
    const ct0 = performance.now()
    const cand = auditMain(cArgv)
    const candidatesMs = Number((performance.now() - ct0).toFixed(2))
    const scan = cand.output

    const injected = {
      numeric_conflict: scan.numeric_conflicts.some((c) => c.unit === '日' && c.value_a === '7' && c.value_b === '30'),
      anchor_not_found: scan.unresolved_links.some((u) => u.reason === 'anchor_not_found'),
      multi_hop_drift: scan.drift_paths.some((d) => d.path.length >= 4),
      dry_magic_number: scan.principles.some((p) => p.rule === 'dry_magic_number'),
      ssot_scattered_value: scan.principles.some((p) => p.rule === 'ssot_scattered_value'),
      kiss_parameter_count: scan.principles.some((p) => p.rule === 'kiss_parameter_count'),
      yagni_unreferenced: scan.principles.some((p) => p.rule === 'yagni_unreferenced'),
      cycle: scan.structure.cycles.some((c) => c.scope === 'node') && scan.structure.cycles.some((c) => c.scope === 'file'),
      layer_orphan:
        scan.structure.layer_orphans.some((o) => o.kind === 'spec_without_impl_or_test') &&
        scan.structure.layer_orphans.some((o) => o.kind === 'impl_without_doc'),
    }
    const detectedCount = Object.values(injected).filter(Boolean).length
    const totalInjected = Object.keys(injected).length

    // 2. 本番 audit の A/B 比較（--graph off vs --graph on）
    const off = await runAuditVariant(root, 'off', curDir, targetFiles, contextFiles, currentTargets, 'off')
    const on = await runAuditVariant(root, 'on', curDir, targetFiles, contextFiles, currentTargets, 'on')

    const contextUnitReductionPct = off.totalContextUnits
      ? Number((((off.totalContextUnits - on.totalContextUnits) / off.totalContextUnits) * 100).toFixed(1))
      : 0
    const contextBytesReductionPct = off.totalContextBytes
      ? Number((((off.totalContextBytes - on.totalContextBytes) / off.totalContextBytes) * 100).toFixed(1))
      : 0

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
        contextUnitReductionPct,
        contextBytesReductionPct,
      },
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runBenchmark()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}
