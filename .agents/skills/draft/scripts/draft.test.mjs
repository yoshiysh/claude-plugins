// draft の純関数のテスト（Issue #360 の完了の条件: writer の波・tree_digest・stray・undeclared と、S7 に回った入口の基準・引き継ぐ TBD・
// ST-FLOW-UNKNOWN-REF・ST-FLOW-UNATTACHED・前提 8）。prd-graph は graphRun を差し替える（CLI の通しは tests/draft-cli.test.mjs）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  carriedTbd, checkDocs, diffItems, docFileOf, entryOf, idPatterns, keyOfDocFile, loadDocs, metaFileOf, metaProblems, openIdLint, settledOf,
  fixedMismatch, ledgersOf, standingOf, strayOf, treeDigest, undeclaredOf, undeclaredUnion, wavesOf,
} from './draft-core.mjs'
import { snapshotOf } from './doc-checks.mjs'

const REQ = '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n\n#### PR-AUTH-002 通知\n\nシステムは失敗を記録しなければならない。\n'
const META = { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: 'ログイン' }, { item_id: 'PR-AUTH-002', kind: 'input', quote: '通知' }] }
const files = (md = REQ, meta = META, extra = {}) => ({ 'requirements-auth.md': md, 'requirements-auth.meta.json': JSON.stringify(meta), ...extra })
const src = [{ input: 'ログイン' }]
const flow = (extra = []) => ({
  schema: 1, kinds: [], closure: 'c', open: [],
  elements: [{ id: 'I1', type: 'input', kind: '入力', label: '受ける', next: ['O1'], source: src }, { id: 'O1', type: 'output', kind: '出力', label: '返す', source: src }, ...extra],
})
const plan = { docs: [{ key: 'requirements/auth', concern: 'c', covers: [] }] }
const units = [{ id: 'U-1', docs: ['requirements/auth'], depends_on: [] }]
const ledgers = { decisions: { decisions: [] }, resolutions: { resolutions: [] }, items: { items: [] } }
const noGraph = (cmd) => (cmd === 'impact' ? { impact: [], changed: [] } : { findings: [] })
const check = (wsDocs, o = {}) => checkDocs({ wsDocs, plan, units, flow: flow(), ledgers, graphRun: noGraph, ...o })

// ---------------- writer の波 ----------------

test('wavesOf は依存の順に波を作り、同じ波の単位は互いに依存しない', () => {
  const us = [{ id: 'U-3', depends_on: ['U-1', 'U-2'] }, { id: 'U-1', depends_on: [] }, { id: 'U-2', depends_on: ['U-1'] }, { id: 'U-4', depends_on: [] }]
  assert.deepEqual(wavesOf(us), [['U-1', 'U-4'], ['U-2'], ['U-3']])
})
test('wavesOf は知らない依存先と循環を拒む（黙って落とさない）', () => {
  assert.throws(() => wavesOf([{ id: 'U-1', depends_on: ['U-9'] }]), /U-9/)
  assert.throws(() => wavesOf([{ id: 'U-1', depends_on: ['U-2'] }, { id: 'U-2', depends_on: ['U-1'] }]), /循環/)
})

// ---------------- 名前と読み込み ----------------

test('文書のキーとファイル名は 1 対 1（requirements/x ↔ requirements-x.md）', () => {
  assert.equal(docFileOf('requirements/auth'), 'requirements-auth.md')
  assert.equal(metaFileOf('specifications/a.b'), 'specifications-a.b.meta.json')
  assert.equal(keyOfDocFile('specifications-auth.md'), 'specifications/auth')
  assert.equal(keyOfDocFile('notes.md'), null)
})
test('loadDocs: meta が無ければ null、JSON でなければ undefined（metaProblems が拒む）', () => {
  assert.equal(loadDocs({ 'requirements-auth.md': REQ })[0].meta, null)
  const bad = loadDocs({ 'requirements-auth.md': REQ, 'requirements-auth.meta.json': '{' })[0]
  assert.equal(bad.meta, undefined)
  assert.deepEqual(metaProblems(bad.meta), ['meta が JSON として読めない'])
})

// ---------------- tree_digest・stray・undeclared ----------------

test('treeDigest は本文の 1 文字の違いで変わり、同じ木なら同じ値', () => {
  const a = treeDigest(loadDocs(files()))
  assert.equal(a, treeDigest(loadDocs(files())))
  assert.notEqual(a, treeDigest(loadDocs(files(REQ.replace('記録しなければ', '記録しなけれぱ')))))
  // meta の trace の変更も木の digest に入る（trace を変えただけの改稿を、監査していない版として保存させない）。
  assert.notEqual(a, treeDigest(loadDocs(files(REQ, { ...META, trace: META.trace.slice(0, 1) }))))
})
test('strayOf は plan のキーから導いた名前の外を返す（版名の写し・作業ファイル）', () => {
  const names = ['requirements-auth.md', 'requirements-auth.meta.json', 'requirements-auth.tbd.json', 'requirements-auth-v2.md', 'notes.txt']
  assert.deepEqual(strayOf(names, ['requirements/auth']), ['notes.txt', 'requirements-auth-v2.md'])
})
test('undeclaredOf は監査した木からの差のうち申告に無い項目だけを、文書ごとに返す', () => {
  const before = snapshotOf(loadDocs(files()))
  const md = REQ.replace('失敗を記録', '失敗を必ず記録') + '\n#### PR-AUTH-003 追加\n\nシステムは通知しなければならない。\n'
  const after = snapshotOf(loadDocs(files(md, { ...META, trace: [...META.trace, { item_id: 'PR-AUTH-003', kind: 'input', quote: '通知' }] })))
  const diff = diffItems(before, after)
  assert.deepEqual(diff['requirements/auth'].changed, ['PR-AUTH-002'])
  assert.deepEqual(diff['requirements/auth'].added, ['PR-AUTH-003'])
  assert.deepEqual(undeclaredOf(diff, ['PR-AUTH-002']), [{ doc: 'requirements/auth', items: ['PR-AUTH-003'] }])
  assert.deepEqual(undeclaredOf(diff, ['PR-AUTH-002', 'PR-AUTH-003']), [])
  assert.deepEqual(undeclaredOf(diffItems(before, before), []), [])
})

// undeclaredUnion: 周をまたいで積む申告漏れ（依頼者の決定 2026-12-14）。文書ごとに items の和集合（重複なし・昇順）、文書も昇順。
const UNION_CASES = [
  ['2 つの文書をまたぐ和は文書の昇順', [{ doc: 'requirements/b', items: ['PR-B-001'] }], [{ doc: 'requirements/a', items: ['PR-A-001'] }],
    [{ doc: 'requirements/a', items: ['PR-A-001'] }, { doc: 'requirements/b', items: ['PR-B-001'] }]],
  ['前と今の両方にある項目は 1 回だけ、items は昇順', [{ doc: 'requirements/a', items: ['PR-A-003', 'PR-A-001'] }], [{ doc: 'requirements/a', items: ['PR-A-002', 'PR-A-001'] }],
    [{ doc: 'requirements/a', items: ['PR-A-001', 'PR-A-002', 'PR-A-003'] }]],
  ['items が空の文書は出さない', [{ doc: 'requirements/a', items: [] }], [{ doc: 'requirements/b', items: [] }, { doc: 'requirements/c', items: ['PR-C-001'] }],
    [{ doc: 'requirements/c', items: ['PR-C-001'] }]],
  ['前が [] なら今の値と同じ', [], [{ doc: 'requirements/a', items: ['PR-A-001', 'PR-A-002'] }, { doc: 'requirements/b', items: ['PR-B-001'] }],
    [{ doc: 'requirements/a', items: ['PR-A-001', 'PR-A-002'] }, { doc: 'requirements/b', items: ['PR-B-001'] }]],
  ['今が [] なら前の値が残る', [{ doc: 'requirements/a', items: ['PR-A-001'] }], [], [{ doc: 'requirements/a', items: ['PR-A-001'] }]],
]
for (const [name, prev, cur, expected] of UNION_CASES) {
  test(`undeclaredUnion: ${name}`, () => {
    assert.deepEqual(undeclaredUnion(prev, cur), expected)
  })
}

// ---------------- 入口の基準と引き継ぐ TBD ----------------

test('entryOf は書き直す既存文書の項目ごとの digest を持ち、本文の変化で項目の digest だけが変わる', () => {
  const e1 = entryOf(loadDocs(files()), ['requirements/auth'])
  assert.deepEqual(Object.keys(e1['requirements/auth']).filter((k) => k.startsWith('PR-')), ['PR-AUTH-001', 'PR-AUTH-002'])
  const e2 = entryOf(loadDocs(files(REQ.replace('失敗を記録', '失敗を必ず記録'))), ['requirements/auth'])
  assert.equal(e1['requirements/auth']['PR-AUTH-001'], e2['requirements/auth']['PR-AUTH-001'])
  assert.notEqual(e1['requirements/auth']['PR-AUTH-002'], e2['requirements/auth']['PR-AUTH-002'])
  assert.deepEqual(entryOf(loadDocs(files()), []), {})
})
test('carriedTbd: open_tbd は全部、new_tbd は固定でない文書の分', () => {
  const r = carriedTbd([{ fixed: true, tbd: [{ id: 'TBD-RA-001' }] }, { fixed: false, tbd: [{ id: 'TBD-SA-002' }, { id: 'TBD-SA-001' }] }])
  assert.deepEqual(r, { open_tbd: ['TBD-RA-001', 'TBD-SA-001', 'TBD-SA-002'], new_tbd: ['TBD-SA-001', 'TBD-SA-002'] })
  assert.deepEqual(carriedTbd([]), { open_tbd: [], new_tbd: [] })
})
test('loadDocs: init が写したままの meta（引き継いだ TBD だけ）は resetMeta になる', () => {
  const carry = { tbd: [{ id: 'TBD-RAUTH-001', text: 't', blocking: true }] }
  const d = loadDocs(files(REQ, { tbd: carry.tbd, trace: [] }, { 'requirements-auth.tbd.json': JSON.stringify(carry) }))[0]
  assert.equal(d.resetMeta, true)
  assert.equal(loadDocs(files(REQ, META, { 'requirements-auth.tbd.json': JSON.stringify(carry) }))[0].resetMeta, false)
})

// ---------------- meta の拒否 ----------------

test('metaProblems は欄・TBD の形と重複・trace の欄と、input／answers の逐語を照らす', () => {
  assert.deepEqual(metaProblems(META, { request: 'ログインと通知' }), [])
  const bad = metaProblems({ tbd: [{ id: 'TBD-RA-001', text: 't', blocking: true }, { id: 'TBD-RA-001', text: 't', blocking: true }, { id: 'X' }], trace: [{ item_id: 'PR-A-001', kind: 'input', quote: '無い文' }, { item_id: 'PR-A-002', kind: 'answers', quote: 'はい' }, { kind: 'flow', ref: 'I1', note: 'x' }], extra: 1 }, { request: 'ログイン', answers: ['いいえ'] })
  for (const p of [/meta の欄ではない: extra/, /tbd\[2\] の形が違う/, /tbd の ID が重複している: TBD-RA-001/, /PR-A-001: 依頼文に逐語で無い/, /PR-A-002: 回答に逐語で無い/, /trace\[2\] の欄ではない: note/, /trace\[2\] に item_id が無い/]) {
    assert.ok(bad.some((x) => p.test(x)), `${p} が無い: ${bad.join(' / ')}`)
  }
})

// ---------------- 文書の検査（S7 に回った ST-FLOW-* と前提 8） ----------------

test('checkDocs は flow の要素一覧に無い flow の trace を ST-FLOW-UNKNOWN-REF にする', () => {
  const meta = { ...META, trace: [...META.trace, { item_id: 'PR-AUTH-001', kind: 'flow', ref: 'S9' }] }
  const r = check(loadDocs(files(REQ, meta)))
  assert.ok(r.findings.some((f) => f.id === 'ST-FLOW-UNKNOWN-REF-PR-AUTH-001-S9'), JSON.stringify(r.findings.map((f) => f.id)))
})
test('checkDocs はどの項目にも当たらない flow の要素を ST-FLOW-UNATTACHED にする', () => {
  const meta = { ...META, trace: [...META.trace, { item_id: 'PR-AUTH-001', kind: 'flow', ref: 'I1' }] }
  const ids = check(loadDocs(files(REQ, meta))).findings.map((f) => f.id)
  assert.ok(ids.some((x) => x.startsWith('ST-FLOW-UNATTACHED-') && x.includes('O1')), JSON.stringify(ids))
  assert.ok(!ids.some((x) => x.startsWith('ST-FLOW-UNATTACHED-') && x.includes('I1')), JSON.stringify(ids))
})
test('前提 8: O-T・O-F は項目 ID にも参照にも snapshot の key にもならず、本文に書けば lint だけになる', () => {
  for (const re of idPatterns) assert.deepEqual(('O-T1 O-F2 PR-AUTH-001 SP-A-001 TBD-RA-001'.match(new RegExp(re.source, 'g')) || []).filter((x) => /^O-/.test(x)), [])
  const md = REQ.replace('記録しなければならない。', '記録しなければならない（O-T1・O-F2 を参照）。')
  const docs = loadDocs(files(md))
  const keys = Object.keys(snapshotOf(docs)['requirements/auth'])
  assert.ok(!keys.some((k) => k.includes('O-T') || k.includes('O-F')), keys.join(','))
  assert.deepEqual(openIdLint(docs).map((l) => l.quote), ['O-F2', 'O-T1'])
  const r = check(docs)
  assert.ok(!r.findings.some((f) => /O-[TF]\d/.test(f.id)), JSON.stringify(r.findings.map((f) => f.id)))
  assert.ok(r.lint.some((l) => l.id.startsWith('LINT-OPEN-ID-')))
})
test('checkDocs: 入口から本文が変わっていない既存の項目の指摘は preexisting で、blocking に数えない', () => {
  // PR-AUTH-002 に trace が無い（ST-NO-EVIDENCE-）。入口と同じ本文なら既存の指摘。
  const meta = { tbd: [], trace: [META.trace[0]] }
  const docs = loadDocs(files(REQ, meta))
  const entry = entryOf(docs, ['requirements/auth'])
  const graph = (cmd) => (cmd === 'impact' ? { impact: [], changed: [] } : { findings: [] })
  const pre = check(docs, { entry, graphRun: graph })
  const f = pre.findings.find((x) => x.location === 'PR-AUTH-002')
  assert.ok(f && f.preexisting, JSON.stringify(pre.findings))
  const fresh = check(docs, { graphRun: graph })
  assert.ok(fresh.counts.blocking > pre.counts.blocking)
  assert.equal(pre.counts.preexisting, fresh.counts.blocking - pre.counts.blocking)
})
test('checkDocs は prd-graph の知らない種別を拒む（黙って落とさない）', () => {
  assert.throws(() => check(loadDocs(files()), { graphRun: (cmd) => (cmd === 'impact' ? {} : { findings: [{ code: 'NEW_KIND', doc: 'requirements/auth', args: [] }] }) }), /NEW_KIND/)
})

// ---------------- 前段の契約から ----------------

test('settledOf は検証済みで、覆されず、回答待ちでない裁定だけを返す', () => {
  const rs = [{ id: 'RS-1', ruling: 'internal' }, { id: 'RS-2', ruling: 'internal', supersedes: ['RS-1'] }, { id: 'RS-3', ruling: 'question' }, { id: 'RS-4', ruling: 'question', answer: 'a' }, { id: 'RS-5', ruling: 'hold' }, { id: 'RS-6', ruling: 'internal' }]
  const items = ['RS-1', 'RS-2', 'RS-3', 'RS-4', 'RS-5'].map((id) => ({ kind: 'resolution', id, state: 'verified' }))
  assert.deepEqual(settledOf(rs, [...items, { kind: 'resolution', id: 'RS-6', state: 'failed' }]), ['RS-2', 'RS-4', 'RS-5'])
})

test('standingOf: 落ちた決定は about.decision だけで覆われても invalid に入り、回答待ちの問いと保持規則は覆す側にならない', () => {
  const decisions = [{ id: 'D-1' }, { id: 'D-2' }, { id: 'D-3' }, { id: 'D-4' }]
  const resolutions = [
    { id: 'RS-1', ruling: 'internal', about: { decision: 'D-1' } },
    { id: 'RS-2', ruling: 'internal', supersedes: ['D-2'] },
    { id: 'RS-3', ruling: 'question', supersedes: ['D-3'] },
    { id: 'RS-4', ruling: 'hold', supersedes: ['D-4'] },
    { id: 'RS-5', ruling: 'internal', supersedes: ['D-4'] },
  ]
  const items = [
    { kind: 'decision', id: 'D-1', state: 'failed' },
    ...['RS-1', 'RS-2', 'RS-3', 'RS-4'].map((id) => ({ kind: 'resolution', id, state: 'verified' })),
    { kind: 'resolution', id: 'RS-5', state: 'failed' },
  ]
  const s = standingOf({ decisions, resolutions, items })
  assert.deepEqual(s.invalid, ['D-1', 'D-2'])
  assert.deepEqual(s.settled, ['RS-1', 'RS-2', 'RS-4'])
  assert.deepEqual(ledgersOf({ decisions, resolutions, items }).decisions.decisions.map((d) => d.id), ['D-3', 'D-4'])
})
test('検証に落ちた決定を根拠にした要求は、発生源に届かない（ST-REQ-NO-ORIGIN）', () => {
  const meta = { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'decision', ref: 'D-1' }, META.trace[1]] }
  const decisions = [{ id: 'D-1', source: 'input', quote: 'ログイン' }]
  const run = (items) => check(loadDocs(files(REQ, meta)), { ledgers: ledgersOf({ decisions, resolutions: [], items }) }).findings.map((f) => f.id)
  assert.ok(!run([]).some((x) => x.startsWith('ST-REQ-NO-ORIGIN-PR-AUTH-001')), JSON.stringify(run([])))
  assert.ok(run([{ kind: 'decision', id: 'D-1', state: 'failed' }]).some((x) => x.startsWith('ST-REQ-NO-ORIGIN-PR-AUTH-001')))
})
test('固定かどうかは plan.docs が決める: 固定でない文書の meta に fixed: true を書いても指摘は減らず、食い違いとして返る', () => {
  const meta = { tbd: [], trace: [META.trace[0]] }
  const honest = check(loadDocs(files(REQ, meta)))
  const forged = check(loadDocs(files(REQ, { ...meta, fixed: true })))
  assert.ok(honest.counts.blocking > 0)
  assert.equal(forged.counts.blocking, honest.counts.blocking)
  assert.equal(forged.counts.fixed_findings, 0)
  assert.deepEqual(fixedMismatch(loadDocs(files(REQ, { ...meta, fixed: true })), plan), ['requirements/auth'])
  assert.deepEqual(fixedMismatch(loadDocs(files(REQ, meta)), plan), [])
  const fixedPlan = { docs: [{ key: 'requirements/auth', fixed: true }] }
  assert.deepEqual(fixedMismatch(loadDocs(files(REQ, meta)), fixedPlan), ['requirements/auth'])
})

test('前提 8: meta の tbd・trace に書いた O-T・O-F も LINT-OPEN-ID- で知らせる', () => {
  const meta = { tbd: [{ id: 'TBD-RAUTH-001', text: 'O-T3 の扱い。解消: 回答', blocking: true }], trace: [{ ...META.trace[0], quote: 'O-F4' }, META.trace[1]] }
  const lint = openIdLint(loadDocs(files(REQ, meta)))
  assert.deepEqual(lint.map((l) => [l.location, l.quote]), [['meta', 'O-F4'], ['meta', 'O-T3']])
})
