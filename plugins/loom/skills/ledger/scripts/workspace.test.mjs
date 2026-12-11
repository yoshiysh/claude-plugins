// workspace API（references/api.md「bind」の openWorkspace）: 所有を強制する put・del・backup・restore・stash・unstash・sha・view と、問いの契約の種類の一覧。
// 持ち主は import.meta.url から導かれ、置き場の外は書けない。失敗は何も書かない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LedgerError, SURFACE, contentHash, openWorkspace, probeQueryKinds } from './api.mjs'
import { REGISTRY } from './contracts.mjs'
import { isLedgerError, makeState, skillFile, tmpRoot, walkFiles } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)

// 持ち主 goal と design の手がかりを同じ stateDir に開く。
function open(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const W = openWorkspace(skillFile(root, 'goal'), state)
  const D = openWorkspace(skillFile(root, 'design'), state)
  return { root, state, W, D }
}
const read = (state, owner, rel) => readFileSync(path.join(state, owner, rel), 'utf8')
const files = (state) => [...walkFiles(state)].sort()

test('openWorkspace は SURFACE.bind にあり、手がかりは凍結した 8 つの操作だけを持ち、scripts の外からは開けない（引数名の検査は surface.test.mjs）', (t) => {
  assert.ok(SURFACE.bind.includes('openWorkspace'))
  const { W } = open(t)
  assert.deepEqual(Object.keys(W).sort(), ['backup', 'del', 'put', 'restore', 'sha', 'stash', 'unstash', 'view'])
  assert.ok(Object.isFrozen(W))
  assert.throws(() => openWorkspace(import.meta.url, makeState(tmpRoot(t))), isLE, 'skills/<name>/scripts の外からは開けない')
})

// ---------------- 所有 ----------------

test('put は自分の置き場の中に書く。兄弟の置き場は同じ名前でも別のファイル', (t) => {
  const { state, W, D } = open(t)
  W.put('doc/a.md', 'goal の a', { token: 't1' })
  D.put('doc/a.md', 'design の a', { token: 't1' })
  assert.equal(read(state, 'goal', 'doc/a.md'), 'goal の a')
  assert.equal(read(state, 'design', 'doc/a.md'), 'design の a')
})

test('置き場の外へ出る名前・絶対 path・予約の名前・symlink は何も書かずに拒む', (t) => {
  const { root, state, W } = open(t)
  W.put('ok.md', 'x', { token: 't1' })
  const before = files(root)
  for (const rel of ['../design/a.md', '/etc/x', 'a/../../b.md', '', 'tx/t1/x.pre', 'tmp/x/y', 'ledger.json', 'ledger.lock']) {
    assert.throws(() => W.put(rel, 'x', { token: 't1' }), isLE, `put ${rel}`)
    assert.throws(() => W.del(rel, { token: 't1' }), isLE, `del ${rel}`)
  }
  // symlink を通る書き込み（置き場の中の link が外を指す）。
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, path.join(state, 'goal', 'link'))
  assert.throws(() => W.put('link/x.md', 'x', { token: 't1' }), isLE)
  assert.equal(existsSync(path.join(outside, 'x.md')), false)
  assert.deepEqual(files(root).filter((f) => !before.includes(f)), [path.relative(root, path.join(state, 'goal', 'link'))])
})

test('token は t<数> か t<数>r<数> の形だけ。他の形は何も書かずに拒む', (t) => {
  const { root, W } = open(t)
  const before = files(root)
  for (const token of ['', 'x', 't', 't1x', 'r1', '../t1', 't1/../t2', undefined]) assert.throws(() => W.put('a.md', 'x', { token }), isLE, String(token))
  assert.throws(() => W.put('a.md', 'x'), isLE, 'token は必須')
  assert.deepEqual(files(root), before)
})

// ---------------- put・del と tx ----------------

test('put は validate が問題を返せば書かずに { ok:false, problems } を返し、合えば書いて sha を返す', (t) => {
  const { state, W } = open(t)
  const bad = W.put('a.json', '{', { token: 't1', validate: (rel, text) => (text.startsWith('{"') ? [] : [`${rel} が JSON でない`]) })
  assert.deepEqual(bad, { ok: false, problems: ['a.json が JSON でない'] })
  assert.equal(existsSync(path.join(state, 'goal', 'a.json')), false)
  assert.equal(existsSync(path.join(state, 'goal', 'tx')), false, '控えも作らない')
  const ok = W.put('a.json', '{"a":1}', { token: 't1', validate: () => [] })
  assert.deepEqual(ok, { ok: true, rel: 'a.json', sha: contentHash(Buffer.from('{"a":1}')) })
  assert.throws(() => W.put('b.json', 'x', { token: 't1', validate: () => 'not array' }), isLE, 'validate は配列を返す')
})

test('restore は段に入った時点へ戻す: 既にあったファイルは元の内容、無かったファイルは消す', (t) => {
  const { state, W } = open(t)
  W.put('a.md', '元', { token: 't1' })
  W.put('keep.md', '触らない', { token: 't1' })
  W.put('a.md', '途中', { token: 't2' })
  W.put('b.md', '新規', { token: 't2' })
  W.del('keep.md', { token: 't2' })
  assert.equal(existsSync(path.join(state, 'goal', 'keep.md')), false)
  const r = W.restore('t2')
  assert.equal(r.token, 't2')
  assert.equal(r.restored, 3)
  assert.deepEqual(r.pruned_by, [])
  assert.deepEqual(r.files.map((f) => f.rel).sort(), ['a.md', 'b.md', 'keep.md'])
  assert.equal(read(state, 'goal', 'a.md'), '元')
  assert.equal(read(state, 'goal', 'keep.md'), '触らない')
  assert.equal(existsSync(path.join(state, 'goal', 'b.md')), false)
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't2')), false, '戻したら控えを消す')
  assert.equal(W.restore('t2').restored, 0, '2 回目は何も戻さない')
})

test('同じ token の 2 回目の put は最初の控えを保つ（途中の版を控えにしない）', (t) => {
  const { state, W } = open(t)
  W.put('a.md', '元', { token: 't1' })
  W.put('a.md', '1 回目', { token: 't2' })
  W.put('a.md', '2 回目', { token: 't2' })
  W.restore('t2')
  assert.equal(read(state, 'goal', 'a.md'), '元')
})

test('新しい token の最初の書き込みは前の token の控えを消す。後の token の控えがあれば何も書かずに拒む', (t) => {
  const { state, W } = open(t)
  W.put('a.md', '1', { token: 't1' })
  W.put('a.md', '2', { token: 't2' })
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't1')), false, '前の token の控えは消える')
  const before = files(state)
  assert.throws(() => W.put('a.md', '遅れた書き込み', { token: 't1' }), (e) => isLE(e) && e.extra.later.includes('t2'))
  assert.throws(() => W.del('a.md', { token: 't1' }), isLE)
  assert.deepEqual(files(state), before)
  assert.equal(read(state, 'goal', 'a.md'), '2')
  // 再実行（t2r1）は t2 より後の token で、最初の書き込みが t2 の控えを消して進める。
  W.put('a.md', '3', { token: 't2r1' })
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't2')), false)
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't2r1')), true)
})

test('restore は控えが後の段の token に消されていれば、何も変えずに pruned_by で報告する', (t) => {
  const { state, W } = open(t)
  W.put('a.md', '1', { token: 't1' })
  W.put('a.md', '2', { token: 't3' })
  const before = files(state)
  const r = W.restore('t1')
  assert.deepEqual({ restored: r.restored, files: r.files, pruned_by: r.pruned_by }, { restored: 0, files: [], pruned_by: ['t3'] })
  assert.deepEqual(files(state), before)
  assert.equal(read(state, 'goal', 'a.md'), '2')
})

test('del は無いファイルを消しても何も壊さず、restore で無いままに戻る', (t) => {
  const { state, W } = open(t)
  assert.deepEqual(W.del('none.md', { token: 't1' }), { ok: true, rel: 'none.md', existed: false })
  W.put('none.md', 'x', { token: 't1' })
  W.restore('t1')
  assert.equal(existsSync(path.join(state, 'goal', 'none.md')), false)
})

test('backup は書く前に控えを取る。restore がその時点へ戻す（Edit で書く文書の控え）', (t) => {
  const { state, W } = open(t)
  W.put('doc.md', '段の入口', { token: 't1' })
  W.put('x.md', 'x', { token: 't1' })
  assert.deepEqual(W.backup('t2', ['doc.md', 'new.md']), { ok: true, token: 't2', rels: ['doc.md', 'new.md'] })
  writeFileSync(path.join(state, 'goal', 'doc.md'), 'Edit で書いた')
  writeFileSync(path.join(state, 'goal', 'new.md'), '新規')
  W.restore('t2')
  assert.equal(read(state, 'goal', 'doc.md'), '段の入口')
  assert.equal(existsSync(path.join(state, 'goal', 'new.md')), false)
  assert.throws(() => W.backup('t3', []), isLE, '空の一覧は拒む')
  assert.throws(() => W.backup('t3', ['../x']), isLE)
})

test('tx の控えは自分の置き場の tx/ にだけ作られ、兄弟の tx と干渉しない', (t) => {
  const { state, W, D } = open(t)
  W.put('a.md', '1', { token: 't5' })
  D.put('a.md', '1', { token: 't1' })
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't5')), true)
  assert.equal(existsSync(path.join(state, 'design', 'tx', 't1')), true)
  assert.equal(existsSync(path.join(state, 'out')), false)
})

// ---------------- stash・unstash ----------------

test('stash は指定ファイルの内容と無いことを退避し、unstash が戻す。戻したら退避を消し、二重の stash と退避の無い unstash は拒む', (t) => {
  const { state, W } = open(t)
  W.put('flow.json', '{"f":1}', { token: 't1' })
  W.stash('lint-1', ['flow.json', 'open.json'])
  W.put('flow.json', '{"f":2}', { token: 't2' })
  W.put('open.json', '{"o":1}', { token: 't2' })
  assert.throws(() => W.stash('lint-1', ['flow.json']), isLE, '同じラベルの二重の stash')
  const r = W.unstash('lint-1', { token: 't2' })
  assert.deepEqual(r.rels, ['flow.json', 'open.json'])
  assert.equal(read(state, 'goal', 'flow.json'), '{"f":1}')
  assert.equal(existsSync(path.join(state, 'goal', 'open.json')), false)
  assert.throws(() => W.unstash('lint-1', { token: 't2' }), isLE, '退避は戻したら消える')
  assert.throws(() => W.unstash('none', { token: 't2' }), isLE)
  // 段の token の控えは入口の版のまま残り、restore が入口へ戻す。
  W.restore('t2')
  assert.equal(read(state, 'goal', 'flow.json'), '{"f":1}')
  for (const label of ['', 'a/b', '..', 'a b']) assert.throws(() => W.stash(label, ['x']), isLE, `label ${label}`)
})

test('stash の置き場は自分の tmp/<label>/ で、兄弟は同じラベルを使える', (t) => {
  const { state, W, D } = open(t)
  W.put('a.md', 'g', { token: 't1' })
  D.put('a.md', 'd', { token: 't1' })
  W.stash('s', ['a.md'])
  D.stash('s', ['a.md'])
  assert.equal(existsSync(path.join(state, 'goal', 'tmp', 's')), true)
  assert.equal(existsSync(path.join(state, 'design', 'tmp', 's')), true)
})

// ---------------- sha・view ----------------

test('sha は内容の指紋で、無いファイルは absent に渡した空の形と同じ値になる', (t) => {
  const { W } = open(t)
  assert.equal(W.sha('a.json', { absent: '{"x":[]}' }), contentHash(Buffer.from('{"x":[]}')))
  W.put('a.json', '{"x":[]}', { token: 't1' })
  assert.equal(W.sha('a.json', { absent: '{"x":[]}' }), W.sha('a.json', { absent: 'ちがう' }), '在れば absent は使わない')
  assert.equal(W.sha('a.json'), contentHash(Buffer.from('{"x":[]}')))
  assert.equal(W.sha('none.json'), contentHash(Buffer.from('')), 'absent の既定は空')
  assert.throws(() => W.sha('../x'), isLE)
})

test('view は配列の要素と欄を 1 行ずつに展開した txt を自分の tmp/ に書き、path と sha を返す。同じ中身は同じ名前', (t) => {
  const { state, W } = open(t)
  const doc = { schema: 1, items: [{ id: 'A1', text: 'あ'.repeat(5), tags: ['x', 'y'] }, { id: 'A2', text: 'い' }], note: 'n' }
  W.put('l.json', JSON.stringify(doc), { token: 't1' })
  const v = W.view('l.json')
  assert.equal(v.sha, W.sha('l.json'))
  assert.equal(v.elements, 2)
  assert.ok(v.path.startsWith(path.join(state, 'goal', 'tmp') + path.sep))
  const text = readFileSync(v.path, 'utf8')
  assert.equal(text.split('\n').length - 1, v.lines)
  assert.ok(text.split('\n').every((l) => l.length < 200))
  assert.ok(text.includes('"id": "A1"') && text.includes('"id": "A2"') && text.includes('"note": "n"'))
  assert.equal(W.view('l.json').path, v.path)
  W.put('a/b.json', '{"items":[{"id":"1"}]}', { token: 't1' })
  W.put('a--b.json', '{"items":[{"id":"2"}]}', { token: 't1' })
  const [v1, v2] = [W.view('a/b.json'), W.view('a--b.json')]
  assert.notEqual(v1.path, v2.path, '違う rel は違う名前')
  assert.ok(readFileSync(v1.path, 'utf8').includes('"1"') && readFileSync(v2.path, 'utf8').includes('"2"'))
  assert.throws(() => W.view('none.json'), isLE)
  W.put('bad.json', '{', { token: 't1' })
  assert.throws(() => W.view('bad.json'), isLE, 'JSON として読めなければ拒む')
})

test('view は読む側の置き場を越えない: 兄弟の同名のファイルは読まない', (t) => {
  const { W, D } = open(t)
  D.put('l.json', '{"items":[{"id":"D"}]}', { token: 't1' })
  assert.throws(() => W.view('l.json'), isLE)
})

// ---------------- 問いの契約の種類の一覧 ----------------

test('probeQueryKinds は REGISTRY の PROBE_QUERY_SCHEMA の項の種類を返す（凍結・KIND の鍵・今は PROBE_QUERY・RETRO_QUERY・SETTLE_QUERY）', () => {
  const ks = probeQueryKinds()
  assert.ok(Object.isFrozen(ks))
  const schema = REGISTRY.find((e) => e.kind === 'PROBE_QUERY').schema
  assert.deepEqual([...ks].sort(), REGISTRY.filter((e) => e.schema === schema).map((e) => e.kind).sort())
  assert.deepEqual([...ks].sort(), ['PROBE_QUERY', 'RETRO_QUERY', 'SETTLE_QUERY'])
  for (const k of ks) assert.equal(KIND[k], k)
  assert.ok(SURFACE.pure.includes('probeQueryKinds'))
})

test('複数の rel の途中で失敗した backup・unstash は、他の token の控えも部分的な控えも変えない', (t) => {
  const { root, state, W } = open(t)
  W.put('a.md', '1', { token: 't1' })
  mkdirSync(path.join(state, 'goal', 'dir'))
  const before = files(root)
  assert.throws(() => W.backup('t2', ['a.md', 'dir']), isLE)
  assert.deepEqual(files(root), before)
  assert.equal(existsSync(path.join(state, 'goal', 'tx', 't1')), true, '前の token の控えは残る')
  W.stash('s', ['a.md'])
  mkdirSync(path.join(state, 'goal', 'dir2'))
  const stashFile = path.join(state, 'goal', 'tmp', 's', 'stash.json')
  writeFileSync(stashFile, JSON.stringify({ files: { 'a.md': null, dir2: null } }))
  const b2 = files(root)
  assert.throws(() => W.unstash('s', { token: 't2' }), isLE)
  assert.deepEqual(files(root), b2)
})

test('控えと退避は UTF-8 として不正なバイトも元のバイトのまま戻す', (t) => {
  const { state, W } = open(t)
  const f = path.join(state, 'goal', 'bin.dat')
  W.put('bin.dat', 'x', { token: 't1' })
  const raw = Buffer.from([0xff, 0xfe, 0x00, 0x41])
  writeFileSync(f, raw)
  W.backup('t2', ['bin.dat'])
  W.stash('s', ['bin.dat'])
  writeFileSync(f, 'ちがう')
  W.unstash('s', { token: 't2' })
  assert.deepEqual(readFileSync(f), raw)
  writeFileSync(f, 'ちがう')
  W.restore('t2')
  assert.deepEqual(readFileSync(f), raw)
})
