// G6 (#548): 統一グラフの本番 audit 統合テスト（context 最適化・静的リードの probe 連携・エラー時フォールバック開示）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { setup } from './test-harness.mjs'

test('G6: グラフ近傍により file 段の context を関連ファイルへ絞り込み、--graph off では全量 context を渡す', async (t) => {
  const files = {
    'src/auth.ts': '// SP-AUTH-01\nexport function verify_token(d: number) { return d <= 30; }\n',
  }
  const contexts = {
    'docs/auth-spec.md': '#### SP-AUTH-01 認証仕様\n`verify_token` で期限を検証する。\n',
    'docs/billing.md': '#### SP-BILL-01 課金仕様\n課金処理の独立した仕様。\n',
  }
  const on = setup(t, { files, contexts })
  const off = setup(t, { files, contexts, args: ['--graph', 'off'] })
  assert.equal(on.r.code, 0, on.r.error)
  assert.equal(off.r.code, 0, off.r.error)

  const seenOn = []
  const seenOff = []
  const handler = (sink) => ({
    file: ({ task }) => {
      sink.push({ unit: task.unit.path, context: task.context.map((c) => c.path) })
      return {
        seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: 'export function verify_token(d: number) { return d <= 30; }' })),
        findings: [], references: [], guarantees: [], premises: [],
      }
    },
  })
  const rOn = await on.drive(handler(seenOn))
  const rOff = await off.drive(handler(seenOff))
  assert.ok(rOn.probe || rOn.stop)
  assert.ok(rOff.probe || rOff.stop)

  assert.equal(seenOn.length, 1)
  assert.deepEqual(seenOn[0].context, ['docs/auth-spec.md'])
  assert.equal(seenOff.length, 1)
  assert.deepEqual(seenOff[0].context.sort(), ['docs/auth-spec.md', 'docs/billing.md'])
})

test('G6: グラフの静的リード（循環依存）が file 段の hints と probe の finding 意図へ連携される', async (t) => {
  const s = setup(t, {
    files: {
      'src/a.ts': "import { b } from './b';\nexport function a() { return b(); }\n",
      'src/b.ts': "import { a } from './a';\nexport function b() { return a(); }\n",
    },
  })
  assert.equal(s.r.code, 0, s.r.error)

  const fileHints = []
  const r = await s.drive({
    file: ({ task }) => {
      fileHints.push(...task.hints)
      const q = task.unit.path === 'src/a.ts' ? 'export function a() { return b(); }' : 'export function b() { return a(); }'
      return {
        seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: q })),
        findings: [], references: [], guarantees: [], premises: [],
      }
    },
  })
  assert.ok(r.probe, 'probe の段が開くはず')
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  assert.ok(fileHints.some((h) => h.includes('循環依存')))
  assert.ok(q.intents.some((i) => i.kind === 'finding'))
  assert.ok(q.facts.some((f) => String(f.claim || '').includes('循環依存')))
})

test('G6: グラフ解析が失敗したときは無言で問題なしにせず、全量 context へフォールバックして events に開示する', async (t) => {
  const s = setup(t, {
    files: { 'src/bad.rs': 'fn broken( {\n' },
    contexts: {
      'docs/a.md': '## A\n参照文書 A の本文。\n',
      'docs/b.md': '## B\n参照文書 B の本文。\n',
    },
  })
  assert.equal(s.r.code, 0, s.r.error)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-default.json' })
  assert.ok(st.events.some((e) => e.kind === 'graph_fallback' && e.text.includes('フォールバック')))

  const seenCtx = []
  const r = await s.drive({
    file: ({ task }) => {
      seenCtx.push(...task.context.map((c) => c.path))
      return {
        seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: 'fn broken( {' })),
        findings: [], references: [], guarantees: [], premises: [],
      }
    },
  })
  assert.ok(r.probe || r.stop)
  assert.deepEqual(seenCtx.sort(), ['docs/a.md', 'docs/b.md'])
})
