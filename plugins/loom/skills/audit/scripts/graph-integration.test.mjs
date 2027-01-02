// G6 (#548): 統一グラフの本番 audit 統合テスト（context 最適化・静的リードの probe 連携・エラー時フォールバック開示）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { graphLeadsFromScan } from './audit-core.mjs'
import { cli, defaultFile, setup } from './test-harness.mjs'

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
  assert.ok(rOn.probe, JSON.stringify(rOn.stop))
  assert.ok(rOff.probe, JSON.stringify(rOff.stop))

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
  assert.ok(r.probe, JSON.stringify(r.stop))
  assert.deepEqual(seenCtx.sort(), ['docs/a.md', 'docs/b.md'])
})

// ---------------- 絞り込みの条件・開示・静的リードの細目 ----------------

// ファイルの段を読み終えて probe の問いが開くまで流し、担当が受け取った task と問いの束を返す。
async function readFiles(s) {
  const tasks = []
  const r = await s.drive({ file: ({ task }) => { tasks.push(task); return defaultFile(task) } })
  assert.ok(r.probe, JSON.stringify(r.stop))
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  return {
    steps: r.steps, tasks, q,
    context: Object.fromEntries(tasks.map((k) => [k.unit.path, k.context.map((c) => c.path).sort()])),
    hints: Object.fromEntries(tasks.map((k) => [k.unit.path, k.hints])),
    leads: q.facts.filter((f) => f.type === 'static'),
  }
}
const events = (s, kind) => readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-default.json' }).events.filter((e) => e.kind === kind)
const start = (t, opts) => { const s = setup(t, opts); assert.equal(s.r.code, 0, s.r.error); return s }

const AUTH = '// SP-AUTH-01\nexport function verify_token(d: number) { return d <= 30; }\n'
const AUTH_SPEC = '#### SP-AUTH-01 認証仕様\n`verify_token` で期限を検証する。\n'
const BILLING = '#### SP-BILL-01 課金仕様\n課金処理の独立した仕様。\n'

for (const [label, files, contexts, want, skipped] of [
  ['近傍と未対応の参照を残し、近傍でない参照だけを外す',
    { 'src/auth.ts': AUTH }, { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'schema.json': '{ "token": "string" }\n' },
    { 'src/auth.ts': ['docs/auth.md', 'schema.json'] }, ['schema.json']],
  ['索引できる定義の無い参照も残す',
    { 'src/auth.ts': AUTH }, { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'docs/plain.md': '見出しの無い文書の本文。\n' },
    { 'src/auth.ts': ['docs/auth.md', 'docs/plain.md'] }, []],
  ['近傍が他の対象だけなら、未対応の参照があっても全量を渡す',
    { 'src/a.ts': "import { b } from './b';\nexport function a() { return b(); }\n", 'src/b.ts': 'export function b() { return 100; }\n' },
    { 'docs/billing.md': BILLING, 'schema.json': '{ "token": "string" }\n' },
    { 'src/a.ts': ['docs/billing.md', 'schema.json'], 'src/b.ts': ['docs/billing.md', 'schema.json'] }, ['schema.json']],
  ['全ファイルが未対応でも、全量を渡して未検査を開示する',
    { 'run.sh': 'echo "deploy the service"\n' }, { 'config.yml': 'service: refund-api\n' },
    { 'run.sh': ['config.yml'] }, ['config.yml', 'run.sh']],
]) {
  test(`G6: context の絞り込み: ${label}`, async (t) => {
    const s = start(t, { files, contexts })
    assert.deepEqual((await readFiles(s)).context, want)
    assert.deepEqual(events(s, 'graph_fallback'), [])
    const partial = events(s, 'graph_partial')
    assert.equal(partial.length, skipped.length ? 1 : 0, JSON.stringify(partial))
    if (skipped.length) assert.ok(partial[0].text.endsWith(`: ${skipped.join(', ')}`), partial[0].text)
  })
}

test('G6: 段の手では、goal の本文と、単位の層の照らす先がグラフの近傍でなくても context に残る', async (t) => {
  const GOAL = 'out/goal/goal.json'
  const s = setup(t, {
    init: false,
    files: { 'src/auth.ts': AUTH },
    contexts: { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'docs/basis.md': '## 上位の決定\n照らす先の本文。\n' },
  })
  const abs = (rel) => path.join(s.repo, rel)
  const layers = (o) => ({ goal: [], prd: [], spec: [], design: [], test: [], impl: [], ...o })
  const hand = { frame: 'b1|c1', runnable: false, goal_text_rel: GOAL, basis: layers({ impl: [abs('docs/basis.md')], spec: [GOAL] }), targets: layers({ goal: [GOAL], impl: [abs('src/auth.ts')] }) }
  const r = cli(...s.initArgv, '--stage', 'impl', '--stage-hand', JSON.stringify(hand))
  assert.equal(r.code, 0, r.error)
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': ['docs/auth.md', 'docs/basis.md', GOAL] })
})

test('G6: --graph は on か off だけを受け、reframe で省けば前の値を保つ', async (t) => {
  const contexts = { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING }
  assert.match(setup(t, { args: ['--graph', 'yes'] }).r.error, /--graph は on か off/)
  const s = start(t, { files: { 'src/auth.ts': AUTH }, contexts, args: ['--graph', 'off'] })
  const reframe = (phase, ...args) => {
    const r = cli('reframe', '--state', s.state, '--phase', phase, '--target', s.targetPaths[0], ...s.contextPaths.flatMap((c) => ['--context', c]), ...args)
    assert.equal(r.code, 0, r.error)
  }
  assert.equal(cli('reframe', '--state', s.state, '--phase', 'p', '--target', s.targetPaths[0], '--graph', 'yes').code, 2)
  reframe('kept')
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': ['docs/auth.md', 'docs/billing.md'] })
  reframe('narrow', '--graph', 'on')
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': ['docs/auth.md'] })
})

test('G6: 同じ段で渡す context が増えた単位だけを読み直し、減っただけなら読みを持ち越す', async (t) => {
  const s = start(t, {
    files: { 'src/auth.ts': AUTH, 'src/other.ts': "import { verify_token } from './auth';\nexport function other() { return verify_token(100); }\n", 'src/alone.ts': 'export function alone() { return 100; }\n' },
    contexts: { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING },
    phase: 'impl',
  })
  const all = ['docs/auth.md', 'docs/billing.md']
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': ['docs/auth.md'], 'src/other.ts': ['docs/auth.md'], 'src/alone.ts': all })
  assert.deepEqual((await readFiles(s)).tasks, [])

  // other.ts に課金の参照が足されると、2 hop の auth.ts の近傍にも課金仕様が加わる。
  writeFileSync(s.targetPaths[1], "import { verify_token } from './auth';\n// SP-BILL-01\nexport function other() { return verify_token(100); }\n")
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': all, 'src/other.ts': all })
  // 絞り込みが戻った（課金の参照が消えた）だけなら、中身の変わった other.ts だけを読み直す。
  writeFileSync(s.targetPaths[1], "import { verify_token } from './auth';\nexport function other() { return verify_token(200); }\n")
  assert.deepEqual((await readFiles(s)).context, { 'src/other.ts': ['docs/auth.md'] })

  const reframe = (...args) => cli('reframe', '--state', s.state, '--phase', 'impl', ...s.targetPaths.flatMap((p) => ['--target', p]), ...s.contextPaths.flatMap((p) => ['--context', p]), ...args)
  const off = reframe('--graph', 'off')
  assert.deepEqual([off.code, off.kept], [0, true], JSON.stringify(off))
  assert.deepEqual((await readFiles(s)).context, { 'src/other.ts': all })
  assert.equal(reframe('--graph', 'on').code, 0)
  assert.deepEqual((await readFiles(s)).tasks, [])
})

// #598: 読みは渡した context とヒントに依る。依る入力が同じ読みは参照が変わっても持ち越し、全文レビューは全ての参照で読み直す。
const OPS = '## 運用\n監視の手順。\n'
const BILL = '// SP-BILL-01\nexport function bill(n: number) { return n; }\n'
const rereadCase = (t, args = []) => start(t, { files: { 'src/auth.ts': AUTH, 'src/bill.ts': BILL }, contexts: { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'docs/ops.md': OPS }, phase: 'impl', args })
const append = (s, rel, text) => writeFileSync(s.contextPaths.find((p) => p.endsWith(rel)), `${{ 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'docs/ops.md': OPS }[rel]}${text}`)
const firstStep = (r) => r.steps[0] && r.steps[0].next.step

test('#598: 参照の中身が変わっても、その参照を渡していない単位の読みは持ち越し、全文レビューは読み直す', async (t) => {
  const s = rereadCase(t)
  assert.deepEqual((await readFiles(s)).context, { 'src/auth.ts': ['docs/auth.md'], 'src/bill.ts': ['docs/billing.md'] })

  // どの単位の近傍にも無い参照: 単位は読み直さず、全文レビューだけを流し直す。
  append(s, 'docs/ops.md', '補足。\n')
  const r1 = await readFiles(s)
  assert.deepEqual(r1.tasks, [])
  assert.equal(firstStep(r1), 'full_review')

  // 課金の単位に渡した参照: その単位だけを読み直す。
  append(s, 'docs/billing.md', '補足。\n')
  const r2 = await readFiles(s)
  assert.deepEqual(r2.context, { 'src/bill.ts': ['docs/billing.md'] })
  assert.equal(firstStep(r2), 'full_review')
  assert.deepEqual((await readFiles(s)).tasks, [])
})

test('#598: 持ち越した読みの指摘と、参照の変更で読み直した全文レビューの指摘は、どちらも次の問いの束に入る', async (t) => {
  const s = rereadCase(t)
  const quote = 'export function verify_token(d: number) { return d <= 30; }'
  const found = (task) => {
    const base = defaultFile(task)
    if (task.unit.path !== 'src/auth.ts') return base
    base.seen[0].answer = 'found'
    base.findings.push({ lens: base.seen[0].lens, claim: '期限の上限が仕様にない 30 に固定されている', quote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'behavior', evidence_level: 2 })
    return base
  }
  // 同じ位置の指摘は 1 つの問いに束ねるので、束の事実で確かめる。
  const claims = (q) => q.facts.filter((f) => f.type === 'finding' && f.origin !== 'static').map((f) => f.claim).sort()
  const r1 = await s.drive({ file: ({ task }) => found(task) })
  const q1 = readContract(s.state, KIND.PROBE_QUERY, { file: r1.probe.query_file })
  assert.ok(claims(q1).includes('期限の上限が仕様にない 30 に固定されている'), JSON.stringify(claims(q1)))

  append(s, 'docs/ops.md', '補足。\n')
  const full = { claim: '監視の手順が認証の期限に触れていない', locations: [{ unit: 'src/auth.ts', quote }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'behavior', evidence_level: 2 }
  const tasks = []
  const r2 = await s.drive({ full_review: () => ({ findings: [full], references: [] }), file: ({ task }) => { tasks.push(task); return found(task) } })
  assert.deepEqual(tasks, [])
  const q2 = readContract(s.state, KIND.PROBE_QUERY, { file: r2.probe.query_file })
  assert.deepEqual(claims(q2), ['期限の上限が仕様にない 30 に固定されている', '監視の手順が認証の期限に触れていない'])
})

test('#598: 渡した context を id だけで持つ前の形の読みは、依る入力を照らせないので next が終了状態 2 で拒む', async (t) => {
  const s = rereadCase(t)
  await readFiles(s)
  const file = path.join(s.state, 'audit', 'ledger.json')
  const L = JSON.parse(readFileSync(file, 'utf8'))
  const a = L.assets['src/auth.ts']
  a.read.context = a.read.context.map(([id]) => id)
  writeFileSync(file, JSON.stringify(L))
  const r = cli('next', '--state', s.state)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.match(r.error, /assets\.src\/auth\.ts: read\.context が \[id, hash\] の配列でない/)
})

test('#598: --graph off では全ての単位に全ての参照を渡すので、どの参照が変わっても全ての単位を読み直す', async (t) => {
  const s = rereadCase(t, ['--graph', 'off'])
  await readFiles(s)
  append(s, 'docs/ops.md', '補足。\n')
  assert.deepEqual(Object.keys((await readFiles(s)).context).sort(), ['src/auth.ts', 'src/bill.ts'])
})

test('#598: 読んだ時に渡した参照が外れた単位は読み直し、渡していない単位の読みは持ち越す', async (t) => {
  const s = rereadCase(t)
  await readFiles(s)
  const r = cli('reframe', '--state', s.state, '--phase', 'impl', ...s.targetPaths.flatMap((p) => ['--target', p]), ...s.contextPaths.filter((p) => !p.endsWith('docs/billing.md')).flatMap((p) => ['--context', p]))
  assert.deepEqual([r.code, r.kept], [0, true], JSON.stringify(r))
  assert.deepEqual(Object.keys((await readFiles(s)).context), ['src/bill.ts'])
})

test('#598: 参照の中身が変わり、渡す参照が同じでもグラフのヒントが増えた単位は読み直す', async (t) => {
  // 参照のコードに同じ数値の関数が足されると、近傍でない単位にも DRY のヒントが付く。
  const AUTH_3600 = '// SP-AUTH-01\nexport function verify_token(d: number) { return d <= 3600; }\n'
  const LIB = 'export function lib() { return 1; }\n'
  const s = start(t, { files: { 'src/auth.ts': AUTH_3600, 'src/bill.ts': BILL }, contexts: { 'docs/auth.md': AUTH_SPEC, 'docs/billing.md': BILLING, 'src/lib.ts': LIB } })
  const first = await readFiles(s)
  assert.deepEqual(first.context['src/auth.ts'], ['docs/auth.md'])
  writeFileSync(s.contextPaths.find((p) => p.endsWith('src/lib.ts')), `${LIB}export function limit() { return 3600; }\nexport function window() { return 3600; }\n`)
  const r = await readFiles(s)
  assert.deepEqual(r.context['src/auth.ts'], ['docs/auth.md'])
  assert.ok(r.hints['src/auth.ts'].length > first.hints['src/auth.ts'].length, JSON.stringify(r.hints))
  assert.equal('src/bill.ts' in r.context, false, JSON.stringify(r.context))
})

test('G6: context の重ならない単位を束ねても、担当が読みうる量は線を超えない', async (t) => {
  const pad = (n) => `${'詰め物の本文。'.repeat(n)}\n`
  const spec = (id, name) => `#### ${id} ${name}仕様\n${pad(45)}`
  const s = setup(t, {
    init: false,
    files: { 'src/a.ts': '// SP-AA-01\nexport function fa() { return 100; }\n', 'src/b.ts': '// SP-BB-01\nexport function fb() { return 200; }\n', 'src/c.ts': '// SP-AA-01\nexport function fc() { return 300; }\n' },
    contexts: { 'docs/a.md': spec('SP-AA-01', '甲'), 'docs/b.md': spec('SP-BB-01', '乙') },
  })
  const roles = path.join(s.d, 'roles.json')
  writeFileSync(roles, JSON.stringify({ full_reviewer: { context_tokens: 4000 }, file_reader: { context_tokens: 4000 } }))
  const line = 2000
  const r = cli(...s.initArgv, '--roles', roles)
  assert.equal(r.code, 0, r.error)
  const claims = new Map()
  const got = await s.drive({ file: ({ task, claim }) => { claims.set(claim.submit_cmd, claim.tasks); return defaultFile(task) } })
  assert.ok(got.probe, JSON.stringify(got.stop))
  assert.equal([...claims.values()].flat().length, 3)
  const size = (u) => Buffer.byteLength(u.path.endsWith('.md') ? spec(u.path === 'docs/a.md' ? 'SP-AA-01' : 'SP-BB-01', '甲') : `// SP-AA-01\nexport function fa() { return 100; }\n`)
  for (const tasks of claims.values()) {
    const units = new Map(tasks.flatMap((k) => [k.unit, ...k.context]).map((u) => [u.id, u]))
    const total = [...units.values()].reduce((n, u) => n + size(u), 0)
    assert.ok(total <= line, `${[...units.keys()].join(', ')}: ${total} バイト`)
  }
})

const nested = (n) => `${'if (a) { '.repeat(n)}return 1;${' }'.repeat(n)}`
for (const [label, files, want] of [
  ['アンカー切れ', { 'a.md': '# 甲\n[乙の節](b.md#nowhere) に従う。\n', 'b.md': '# 乙\n乙の節の本文。\n' }, { word: 'リンク先アンカーが見つからない', severity: 'MEDIUM', paths: ['a.md', 'b.md'] }],
  ['数値齟齬', { 'a.md': '# 甲\n`refund_period` の期限は 30日 とする。\n', 'b.md': '# 乙\n`refund_period` の期限は 7日 とする。\n' }, { word: '数値齟齬の候補（a.md「甲」: 30日 vs b.md「乙」: 7日）', severity: 'MEDIUM', paths: ['a.md', 'b.md'] }],
  ['境界違反', { 'src/app.ts': "import { helper } from './app.test';\nexport function run() { return helper(); }\n", 'src/app.test.ts': 'export function helper() { return 100; }\n' }, { word: '層境界違反 builtin:impl_depends_on_test', severity: 'HIGH', paths: ['src/app.ts', 'src/app.test.ts'] }],
  ['KISS', { 'src/deep.ts': `export function deep(a: boolean) { ${nested(6)} }\n` }, { word: '/kiss_nesting]', severity: 'MEDIUM', paths: ['src/deep.ts'] }],
]) {
  test(`G6: 静的リード: ${label}を、関わる全ての位置と一緒に probe とヒントへ渡す`, async (t) => {
    const { leads, hints, q } = await readFiles(start(t, { files }))
    const hit = leads.filter((f) => f.claim.includes(want.word))
    assert.equal(hit.length, 1, JSON.stringify(leads.map((f) => f.claim)))
    assert.equal(hit[0].severity, want.severity)
    assert.deepEqual(hit[0].locations.map((l) => l.unit), want.paths)
    for (const l of hit[0].locations) assert.ok(files[l.unit].includes(l.quote) && l.quote, JSON.stringify(l))
    // 判定役は、相手側の原文も読める。
    assert.deepEqual(q.intents.find((i) => i.basis.includes(hit[0].id)).readable_files.map((u) => u.id).sort(), [...want.paths].sort())
    for (const p of want.paths) assert.ok(hints[p].includes(hit[0].claim), p)
  })
}

test('G6: 単純名の一致に頼る lead の循環・境界違反は、候補と書いてヒントにだけ渡し、probe の指摘にしない', async (t) => {
  const { leads, hints } = await readFiles(start(t, {
    files: {
      'src/a.ts': 'export function alpha(x: any) { return x.beta(); }\n',
      'src/b.ts': 'export function beta(x: any) { return x.alpha() + x.stub(); }\n',
      'src/c.test.ts': 'export function stub() { return 100; }\n',
    },
  }))
  for (const word of ['循環依存', '層境界違反']) {
    assert.ok(hints['src/b.ts'].some((h) => h.includes(word) && h.includes('候補なので')), JSON.stringify(hints))
    assert.ok(!leads.some((f) => f.claim.includes(word)), JSON.stringify(leads))
  }
})

const TERM = (days) => `# 規程\n\`refund_period\` の期限は ${days}日 とする。\n`
test('G6: 数値齟齬の事実の id は、相手側の値が変われば変わり、無関係なファイルに定義が増えても変わらない', async (t) => {
  const idOf = async (first, days) => {
    const { leads } = await readFiles(start(t, { files: { '0.md': first, 'a.md': TERM(7), 'b.md': TERM(days) } }))
    const hit = leads.filter((f) => f.claim.includes('数値齟齬'))
    assert.equal(hit.length, 1, JSON.stringify(leads))
    return hit[0].id
  }
  const id = await idOf('# 前書き\n前書きの本文。\n', 14)
  assert.notEqual(await idOf('# 前書き\n前書きの本文。\n', 30), id)
  assert.equal(await idOf('# 前書き\n前書きの本文。\n\n## 補足\n補足の本文。\n', 14), id)
})

test('G6: 開いた問いの束の静的リードが --graph off で消えれば、束を捨てて新しい束を出す', async (t) => {
  const s = start(t, { files: { 'a.md': TERM(30), 'b.md': TERM(7) }, phase: 'spec' })
  const before = await readFiles(s)
  assert.equal(before.leads.length, 1)
  const r = cli('reframe', '--state', s.state, '--phase', 'spec', ...s.targetPaths.flatMap((p) => ['--target', p]), '--graph', 'off')
  assert.deepEqual([r.code, r.kept], [0, true], JSON.stringify(r))
  const after = await readFiles(s)
  assert.notEqual(after.q.bundle_id, before.q.bundle_id)
  assert.deepEqual([after.tasks, after.leads], [[], []])
})

test('G6: 先に台帳へ入った参照の側から始まる齟齬も、対象の単位を起点に probe へ届く', async (t) => {
  const s = start(t, { files: { 'a.md': TERM(30), 'b.md': TERM(7) } })
  const [a, b] = s.targetPaths
  const r = cli('reframe', '--state', s.state, '--phase', 'spec', '--target', b, '--context', a)
  assert.equal(r.code, 0, r.error)
  const { leads } = await readFiles(s)
  const hit = leads.filter((f) => f.claim.includes('数値齟齬'))
  assert.equal(hit.length, 1, JSON.stringify(leads))
  assert.deepEqual(hit[0].locations.map((l) => l.unit), ['b.md', 'a.md'])
})

test('同じ期間の別表現は要求の重複ヒントへ、明示参照の異なる期間だけを probe へ渡す', async (t) => {
  const files = { 'a.md': 'PR-A01 返品受付期限は一週間。', 'b.md': 'PR-B01 返品受付期限は7日。', 'c.md': 'SP-C01 PR-A01 144時間で閉じる。' }
  const { leads, hints } = await readFiles(start(t, { files }))
  for (const p of ['a.md', 'b.md']) assert.ok(hints[p].some((h) => h.includes('要求の重複候補')))
  assert.equal(leads.length, 1)
  assert.match(leads[0].claim, /168時間 vs .*144時間/)
  assert.deepEqual(leads[0].locations.map((l) => l.unit), ['a.md', 'c.md'])
  const off = await readFiles(start(t, { files, args: ['--graph', 'off'] }))
  assert.deepEqual(off.leads, [])
  assert.equal(off.tasks.length, 3)
})

test('DRY のヒントには照合先の関数名を添え、数値共有だけで違反を確定しない', async (t) => {
  const files = { 'a.rs': 'pub fn cap() -> u32 { 5000 }', 'b.rs': 'pub fn free(yen:u32) -> bool { yen >= 5000 }' }
  const { leads, hints } = await readFiles(start(t, { files }))
  for (const p of Object.keys(files)) assert.ok(hints[p].some((h) => h.includes('dry_magic_number') && h.includes('cap') && h.includes('free')))
  assert.equal(leads.filter((f) => f.claim.includes('dry_magic_number')).length, 0)
})

test('同額でも境界が違えば重複とせず、両方を読める probe の照合に回す', async (t) => {
  const files = { 'a.md': 'PR-A01 送料無料の条件は5,000円以上。', 'b.md': 'PR-B01 送料無料の条件は5000円未満。' }
  const { leads, hints, q } = await readFiles(start(t, { files }))
  assert.equal(leads.length, 1)
  assert.match(leads[0].claim, /境界条件の相違候補.*以上.*未満/)
  assert.ok(!hints['a.md'].some((h) => h.includes('要求の重複候補')))
  assert.deepEqual(q.intents.find((i) => i.basis.includes(leads[0].id)).readable_files.map((f) => f.id).sort(), Object.keys(files))
})

test('DRY 候補は全担当へ配り、各担当の例示を4件に抑える', () => {
  const files = Array.from({ length: 100 }, (_, i) => `file${i}.rs`)
  const sites = files.map((_, file) => ({ file, name: `fn${file}`, start: 1, end: 1 }))
  const scan = {
    files, sites, unresolved_links: [], numeric_conflicts: [], bound_mismatches: [], requirement_overlaps: [],
    principles: [{ sites: sites.map((s) => s.file), principle: 'DRY', rule: 'dry_magic_number', certainty: 'lead', detail: '5000' }],
    structure: { cycles: [], boundary_violations: [], layer_orphans: [], file_neighbors: {} },
  }
  const { facts, leadsByPath } = graphLeadsFromScan({ assets: {} }, scan, () => '')
  assert.deepEqual(facts, [])
  for (const file of files) {
    const [hint] = leadsByPath[file]
    assert.match(hint, /ほか96件/)
    assert.equal(hint.match(/\.rs「/g).length, 4)
  }
})

for (const field of ['bound_mismatches', 'requirement_overlaps']) {
  test(`解析器の出力に ${field} が無ければ、候補なしとせず例外にする`, () => {
    const scan = {
      files: [], sites: [], unresolved_links: [], numeric_conflicts: [], bound_mismatches: [], requirement_overlaps: [], principles: [],
      structure: { cycles: [], boundary_violations: [], layer_orphans: [], file_neighbors: {} },
    }
    graphLeadsFromScan({ assets: {} }, scan, () => '')
    delete scan[field]
    assert.throws(() => graphLeadsFromScan({ assets: {} }, scan, () => ''), TypeError)
  })
}
