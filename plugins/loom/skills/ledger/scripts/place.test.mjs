// 置き場と、外へ書かないことの保証（references/api.md「置き場と、外へ書かないことの保証」）と、手がかりの台帳の操作
// （withLock・init・load・save・writeSnap・readOwn/writeOwn/appendOwn・writeLauncher・resultPath・addHint/hints）。完了の条件 4 の「置き場」の拒否の全て。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LedgerError, openLedger, readLatestOwn, readLog } from './api.mjs'
import { copyLedger, frame, isLedgerError, makeState, runFixture, skillFile, tmpRoot, validGoal, validStatus, walkFiles, writeFixture } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const sha16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const ledgerJson = (state, owner) => JSON.parse(readFileSync(path.join(state, owner, 'ledger.json'), 'utf8'))

// 持ち主 goal の手がかりを、一時ディレクトリに開く。
function goalLedger(t, opts) {
  const root = tmpRoot(t)
  const state = makeState(root)
  return { root, state, L: openLedger(skillFile(root, 'goal'), state, opts) }
}

// ---------------- 持ち主の導出 ----------------

// 4 つの置き場の形。どれも <owner>/scripts/run.mjs から ../../ledger/scripts/api.mjs が解けるように ledger を兄弟に置く。
const LAYOUTS = {
  agents: (root) => ({ ledger: path.join(root, '.agents', 'skills', 'ledger'), skill: path.join(root, '.agents', 'skills', 'goal') }),
  plugin: (root) => ({ ledger: path.join(root, 'plugins', 'loom', 'skills', 'ledger'), skill: path.join(root, 'plugins', 'loom', 'skills', 'goal') }),
  install: (root) => ({ ledger: path.join(root, 'cache', 'market', 'loom', '0.1.0', 'skills', 'ledger'), skill: path.join(root, 'cache', 'market', 'loom', '0.1.0', 'skills', 'goal') }),
}

for (const [name, at] of Object.entries(LAYOUTS)) {
  test(`持ち主の導出（${name} の形）: 子プロセスの fixture の import.meta.url から goal が導かれ、<stateDir>/goal/ に台帳ができる`, (t) => {
    const root = tmpRoot(t)
    const state = makeState(root)
    const { ledger, skill } = at(root)
    copyLedger(ledger)
    const f = writeFixture(skill, 'const L = openLedger(import.meta.url, input.state)\nL.init(input.frame)\nreturn true')
    const r = runFixture(f, { state, frame: frame() })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.result, { ok: true, out: true }, r.stdout)
    assert.ok(existsSync(path.join(state, 'goal', 'ledger.json')))
    assert.deepEqual([...walkFiles(state)].filter((p) => !p.startsWith(`goal${path.sep}`)), [], '持ち主の置き場の外にファイルは無い')
  })
}

test('持ち主の導出（symlink の形）: .agents/skills/<name> が plugins/loom/skills/<name> への symlink でも、実体の名前 goal が導かれる', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const real = LAYOUTS.plugin(root)
  copyLedger(real.ledger)
  writeFixture(real.skill, 'const L = openLedger(import.meta.url, input.state)\nL.init(input.frame)\nreturn true')
  const agents = path.join(root, '.agents', 'skills')
  mkdirSync(agents, { recursive: true })
  symlinkSync(path.relative(agents, real.ledger), path.join(agents, 'ledger'))
  symlinkSync(path.relative(agents, real.skill), path.join(agents, 'goal'))
  const r = runFixture(path.join(agents, 'goal', 'scripts', 'run.mjs'), { state, frame: frame() })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.result, { ok: true, out: true }, r.stdout)
  assert.ok(existsSync(path.join(state, 'goal', 'ledger.json')))
})

test('持ち主の導出: 親の親が skills である最初の scripts の 1 つ上を持ち主にする（scripts の下の入れ子の file も同じ持ち主）', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const dir = path.join(root, 'skills', 'goal', 'scripts', 'sub')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'x.mjs'), '// fixture\n')
  const L = openLedger(pathToFileURL(path.join(dir, 'x.mjs')).href, state)
  L.init(frame())
  assert.ok(existsSync(path.join(state, 'goal', 'ledger.json')))
})

// 拒む呼び出し元: スキルの外・予約の名前・名前の形に合わない。
const BAD_OWNERS = [
  ['スキルの外（tests/ の file）', (root) => {
    const f = path.join(root, 'tests', 'x.mjs')
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, '// fixture\n')
    return pathToFileURL(f).href
  }],
  ['scripts の外（skills/<name>/ の直下の file）', (root) => {
    const f = path.join(root, 'skills', 'goal', 'x.mjs')
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, '// fixture\n')
    return pathToFileURL(f).href
  }],
  ['予約の名前 out', (root) => skillFile(root, 'out')],
  ['予約の名前 ledger', (root) => skillFile(root, 'ledger')],
  ['大文字を含む名前', (root) => skillFile(root, 'Goal')],
  ['- で始まる名前', (root) => skillFile(root, '-goal')],
  ['_ を含む名前', (root) => skillFile(root, 'my_goal')],
]
for (const [what, urlOf] of BAD_OWNERS) {
  test(`持ち主の導出の拒否（${what}）: openLedger が LedgerError で拒み、stateDir に何も作らない`, (t) => {
    const root = tmpRoot(t)
    const state = makeState(root)
    const url = urlOf(root)
    assert.throws(() => openLedger(url, state), isLE)
    assert.deepEqual([...walkFiles(state)], [])
  })
}

test('stateDir が無ければ作らずに拒む（拒むのは openLedger か最初の書き込み）', (t) => {
  const root = tmpRoot(t)
  const missing = path.join(root, 'no-state')
  assert.throws(() => {
    const L = openLedger(skillFile(root, 'goal'), missing)
    L.init(frame())
  }, isLE)
  assert.ok(!existsSync(missing), 'stateDir を作らない')
})

// ---------------- 置き場の中の名前の照合 ----------------

const BAD_RELS = [
  ['空', ''],
  ['絶対 path', '/tmp/x.txt'],
  ['\\0 を含む', 'a\0b.txt'],
  ['.. で始まる', '../x.txt'],
  ['正規化しても .. が残る', 'a/../../x.txt'],
  ['.. だけ', '..'],
]
for (const [what, rel] of BAD_RELS) {
  test(`置き場の中の名前の拒否（${what}）: readOwn・writeOwn・appendOwn が LedgerError で拒み、何も書かない`, (t) => {
    const { root, L } = goalLedger(t)
    const before = walkFiles(root)
    assert.throws(() => L.writeOwn(rel, 'x'), isLE, 'writeOwn')
    assert.throws(() => L.appendOwn(rel, 'x'), isLE, 'appendOwn')
    assert.throws(() => L.readOwn(rel), isLE, 'readOwn')
    assert.deepEqual([...walkFiles(root)].sort(), [...before].sort())
  })
}

test('置き場の中の名前: 正規化して .. の残らない名前（a/../b.txt）と入れ子の名前は受け、readOwn・writeOwn・appendOwn が往復する', (t) => {
  const { state, L } = goalLedger(t)
  L.writeOwn('design/a.md', '# a\n')
  assert.equal(L.readOwn('design/a.md'), '# a\n')
  assert.equal(readFileSync(path.join(state, 'goal', 'design', 'a.md'), 'utf8'), '# a\n')
  L.writeOwn('a/../b.txt', 'b')
  assert.equal(readFileSync(path.join(state, 'goal', 'b.txt'), 'utf8'), 'b')
  L.appendOwn('notes.jsonl', '{"n":1}')
  L.appendOwn('notes.jsonl', '{"n":2}')
  const text = L.readOwn('notes.jsonl')
  assert.ok(text.indexOf('{"n":1}') >= 0 && text.indexOf('{"n":1}') < text.indexOf('{"n":2}'), '追記の順に並ぶ')
})

test('置き場の中の外向きの symlink を通る書き込みは拒み、外に何も書かない', (t) => {
  const { root, state, L } = goalLedger(t)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  L.writeOwn('keep.txt', 'k')
  symlinkSync(outside, path.join(state, 'goal', 'link'))
  assert.throws(() => L.writeOwn('link/x.txt', 'x'), isLE)
  assert.throws(() => L.appendOwn('link/y.txt', 'y'), isLE)
  assert.deepEqual([...walkFiles(outside)], [])
})

test('台帳の置き場そのもの（<stateDir>/<owner>）が symlink なら拒み、その先に何も書かない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const elsewhere = path.join(root, 'elsewhere')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, path.join(state, 'goal'))
  assert.throws(() => {
    const L = openLedger(skillFile(root, 'goal'), state)
    L.writeOwn('x.txt', 'x')
  }, isLE)
  assert.deepEqual([...walkFiles(elsewhere)], [])
})

test('契約ファイルの置き場そのもの（<stateDir>/out/<owner>）が symlink なら拒み、その先に何も書かない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const elsewhere = path.join(root, 'elsewhere')
  mkdirSync(elsewhere)
  mkdirSync(path.join(state, 'out'))
  symlinkSync(elsewhere, path.join(state, 'out', 'goal'))
  assert.throws(() => {
    const L = openLedger(skillFile(root, 'goal'), state)
    L.writeContract('status.json', validStatus())
  }, isLE)
  assert.deepEqual([...walkFiles(elsewhere)], [])
})

// ---------------- INV-2 の実行の側: 兄弟の fixture スキル 2 つが全ての書き込みの操作を流す ----------------

// 書き込みの操作の全て（api.md「Ledger の操作」）。log のポインタには在る path（stateDir）を使う。呼び出しの枠は claim・query・submit・ingest を流す
// （ingest は開いた呼び出しを閉じるので最後に流す）。
const ALL_WRITES = `const L = openLedger(import.meta.url, input.state)
L.withLock(() => 1)
L.init(input.frame)
const D = L.load(() => [])
L.save(D)
L.writeSnap('写しの本文')
L.writeOwn('design/a.md', '# a')
L.ownPath('design/a.md')
L.linkOwn('design/a.md', 'design/a-link.md')
L.appendOwn('notes.jsonl', '{"n":1}')
L.readOwn('design/a.md')
L.ownDir('made/sub')
L.writeLauncher(input.cli, 'run-entry.mjs')
L.resultPath('c1', 'w1', 't1')
L.addHint('ヒント')
L.hints()
L.copyIn(input.src, 'work', { exclude: ['.git'] })
L.removeOwn('work/sub')
L.removeOwn('work-missing')
// workspace の操作（api.md「bind」の openWorkspace）。
const W = openWorkspace(import.meta.url, input.state)
W.put('ws/a.md', '元', { token: 't1' })
W.backup('t2', ['ws/a.md', 'ws/b.md'])
W.put('ws/a.md', '途中', { token: 't2' })
W.del('ws/a.md', { token: 't2' })
W.stash('s1', ['ws/a.md'])
W.unstash('s1', { token: 't2' })
W.put('ws/l.json', '{"items":[{"id":"A"}]}', { token: 't2' })
W.sha('ws/l.json')
W.view('ws/l.json')
W.restore('t2')
// 添付（api.md「添付」）は添付を持つ種類の持ち主（design）だけが書ける。
if (input.attach) L.attach('docs/a.md', '# a')
for (const c of input.contracts) L.writeContract(c.file, c.data)
L.removeContract(input.contracts[0].file)
L.writeContract(input.contracts[0].file, input.contracts[0].data)
const seq = L.log({ kind: 'mode', decision: 'create を選んだ', pointers: ['path:' + input.state] })
L.retract(seq, '誤り')
const argv = { call: 'c1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }
L.claim(argv, { validate: () => [], take: () => ({}) })
L.query(argv, { validate: () => [], inputs: () => ({}) })
L.submit({ ...argv, task: 't1' }, { validate: () => [], accept: () => ({}) })
L.ingest({ call: 'c1', resultFile: input.resultFile }, { validate: () => [], progressOf: () => 'submits', promote() {}, closeWave() {}, derive() {} })
return true`

test('INV-2: 兄弟の fixture スキル goal と design が全ての書き込みの操作を流しても、増えたファイルは自分の置き場・自分の out・log.tsv・log.lock の中だけ', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  copyLedger(path.join(root, 'skills', 'ledger'))
  const cli = path.join(root, 'skills', 'goal', 'scripts', 'cli.mjs')
  const sibs = {
    goal: [{ file: 'status.json', data: validStatus() }, { file: 'goal.json', data: validGoal() }],
    design: [{ file: 'status.json', data: validStatus() }],
  }
  const files = Object.fromEntries(Object.keys(sibs).map((s) => [s, writeFixture(path.join(root, 'skills', s), ALL_WRITES)]))
  mkdirSync(path.dirname(cli), { recursive: true })
  writeFileSync(cli, 'export function runMain() {}\n')
  const row = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
  const pending = { call_id: 'c1', step: 'read', wave_id: 1, workers: [row], launched: [{ id: 1, step: 'read', workers: [row] }], next: null, claims: 0, submits: 1, accepted: 0, prev_submits: 0, hints: [], reported: [] }
  const resultFile = path.join(root, 'result.json')
  writeFileSync(resultFile, JSON.stringify({ agents: [{ wave: 1, role: 'reader', label: 'reader-w1', model: 'm1', effort: 'low', stage: 'read', ok: true }], tokens: 1 }))
  // copyIn の元（置き場の外の木。.git は写さない）。
  const src = path.join(root, 'src-tree')
  mkdirSync(path.join(src, 'sub'), { recursive: true })
  mkdirSync(path.join(src, '.git'), { recursive: true })
  writeFileSync(path.join(src, 'a.txt'), 'a')
  writeFileSync(path.join(src, 'sub', 'b.txt'), 'b')
  writeFileSync(path.join(src, '.git', 'HEAD'), 'ref')
  for (const [self, contracts] of Object.entries(sibs)) {
    const before = walkFiles(root)
    const r = runFixture(files[self], { state, frame: frame({ pending }), cli, contracts, resultFile, src, attach: self === 'design' })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.result, { ok: true, out: true }, r.stdout)
    const added = [...walkFiles(root)].filter((p) => !before.has(p))
    assert.ok(added.length > 0, `${self} は書いた`)
    const stRel = path.relative(root, state)
    const ok = (p) => {
      const rel = path.relative(state, path.join(root, p))
      if (rel.startsWith('..')) return false
      return rel.startsWith(self + path.sep) || rel.startsWith(path.join('out', self) + path.sep) || rel === 'log.tsv' || rel === 'log.lock'
    }
    assert.deepEqual(added.filter((p) => !ok(p)), [], `${self} が ${stRel} の自分の置き場の外に書いたファイル`)
    assert.ok(added.some((p) => p === path.join(stRel, 'out', self, 'status.json')), `${self} の status.json`)
    assert.ok(added.some((p) => p === path.join(stRel, self, 'work', 'a.txt')), `${self} の copyIn の写し`)
    if (self === 'design') assert.ok(added.some((p) => p === path.join(stRel, 'out', 'design', 'docs', 'a.md')), 'design の添付')
    assert.ok(!added.some((p) => p.includes(`${path.sep}work${path.sep}sub${path.sep}`)), `${self} の removeOwn で消した木`)
    assert.ok(!added.some((p) => p.includes(`${path.sep}work${path.sep}.git`)), `${self} の exclude`)
  }
  assert.ok(existsSync(path.join(state, 'log.tsv')))
})

// ---------------- INV-2: 名前の照合の後の書き込みの経路（api.md「書き込みの経路」「持ち主の導出」） ----------------

test('INV-2: <stateDir>/log.tsv が外のファイルへの symlink なら、log は LedgerError で拒み、readLog も拒み、外のファイルを変えない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const outside = path.join(root, 'outside.tsv')
  // 外のファイルは正しい 1 行を持つ（symlink を辿って読めば行として受かってしまう中身にし、読むときの拒否を照らす）。
  const keep = `1\t${new Date(0).toISOString()}\tgoal\tmode\td\tpath:${state}\t\n`
  writeFileSync(outside, keep)
  symlinkSync(outside, path.join(state, 'log.tsv'))
  const G = openLedger(skillFile(root, 'goal'), state)
  assert.throws(() => G.log({ kind: 'mode', decision: 'd', pointers: [`path:${state}`] }), isLE)
  assert.throws(() => readLog(state), isLE)
  assert.equal(readFileSync(outside, 'utf8'), keep)
})

test('INV-2: log.tsv が無ければ readLog は [] を返し、作らない（作るのは書き込みのときだけ）', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  assert.deepEqual(readLog(state), [])
  assert.ok(!existsSync(path.join(state, 'log.tsv')))
})

// 一時ファイルの名前として予測できるもの（今の pid と .tmp の接尾辞）に外への symlink を置く。どの名前を使うかには頼らず、外のファイルが変わらないことだけを照らす。
function plantTmpLinks(root, file, tag) {
  const outs = []
  for (const [i, name] of [`${file}.${process.pid}.tmp`, `${file}.tmp`, `${file}.${process.pid}`].entries()) {
    const o = path.join(root, `outside-${tag}-${i}.txt`)
    writeFileSync(o, 'keep')
    mkdirSync(path.dirname(name), { recursive: true })
    symlinkSync(o, name)
    outs.push(o)
  }
  return outs
}
test('INV-2: atomic な書き込みは、持ち主の置き場の中の外への symlink（予測できる一時ファイルの名前）越しに外へ書かない', (t) => {
  const { root, state, L } = goalLedger(t)
  L.init(frame())
  const outs = [
    ...plantTmpLinks(root, path.join(state, 'goal', 'ledger.json'), 'ledger'),
    ...plantTmpLinks(root, path.join(state, 'goal', 'a.txt'), 'own'),
    ...plantTmpLinks(root, path.join(state, 'goal', 'snap', `${sha16('写し')}.txt`), 'snap'),
    ...plantTmpLinks(root, path.join(state, 'out', 'goal', 'status.json'), 'out'),
    ...plantTmpLinks(root, path.join(state, 'goal', 'entry.mjs'), 'launcher'),
  ]
  const ops = [
    () => L.save(L.load(() => [])),
    () => L.writeOwn('a.txt', 'x'),
    () => L.writeSnap('写し'),
    () => L.writeContract('status.json', validStatus()),
    () => L.writeLauncher(path.join(root, 'cli.mjs'), 'entry.mjs'),
  ]
  for (const op of ops) {
    try { op() } catch (e) { assert.ok(isLE(e), `拒むなら LedgerError: ${e && e.message}`) }
  }
  for (const o of outs) assert.equal(readFileSync(o, 'utf8'), 'keep', `${o} は変わらない`)
  assert.equal(L.readOwn('a.txt'), 'x', '書き込み自体は置き場の中で済む')
})

test('INV-2: 台帳 ledger.json が symlink なら、先が正しい台帳でも load は LedgerError で拒み、save も外へ書かない', (t) => {
  const { root, state, L } = goalLedger(t)
  const outside = path.join(root, 'outside-ledger.json')
  const text = JSON.stringify(frame({ mine: 'outside' }))
  writeFileSync(outside, text)
  mkdirSync(path.join(state, 'goal'), { recursive: true })
  symlinkSync(outside, path.join(state, 'goal', 'ledger.json'))
  assert.throws(() => L.load(() => []), isLE)
  try { L.save(frame()) } catch (e) { assert.ok(isLE(e), e && e.message) }
  assert.equal(readFileSync(outside, 'utf8'), text)
})

test('INV-2: appendOwn と hints.jsonl の追記は、symlink と通常でないファイルを LedgerError で拒み、外のファイルを変えない', (t) => {
  const { root, state, L } = goalLedger(t)
  L.init(frame())
  const outside = path.join(root, 'outside.jsonl')
  writeFileSync(outside, 'keep')
  symlinkSync(outside, path.join(state, 'goal', 'notes.jsonl'))
  symlinkSync(outside, path.join(state, 'goal', 'hints.jsonl'))
  mkdirSync(path.join(state, 'goal', 'dir.jsonl'))
  assert.throws(() => L.appendOwn('notes.jsonl', 'x'), isLE)
  assert.throws(() => L.appendOwn('dir.jsonl', 'x'), isLE)
  assert.throws(() => L.addHint('h'), isLE)
  assert.equal(readFileSync(outside, 'utf8'), 'keep')
})

test('INV-2: 入れ子の位置 skills/goal/scripts/skills/design/scripts/ の fixture から openLedger(import.meta.url, …) を呼ぶと LedgerError で拒み、何も書かない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const nested = path.join(root, 'skills', 'goal', 'scripts', 'skills')
  copyLedger(path.join(nested, 'ledger'))
  const f = writeFixture(path.join(nested, 'design'), 'const L = openLedger(import.meta.url, input.state)\nL.init(input.frame)\nreturn true')
  const r = runFixture(f, { state, frame: frame() })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.result && r.result.ok, false, r.stdout)
  assert.equal(r.result.ledgerError, true, r.stdout)
  assert.deepEqual([...walkFiles(state)], [])
})

// ---------------- lock ----------------

test('withLock: fn を lock の中で流して返り値を返し、終わったら lock を消す。名前を渡せばその名前の lock を使う', (t) => {
  const { state, L } = goalLedger(t)
  const seen = L.withLock(() => existsSync(path.join(state, 'goal', 'ledger.lock')))
  assert.equal(seen, true, 'fn の中で ledger.lock がある')
  assert.ok(!existsSync(path.join(state, 'goal', 'ledger.lock')))
  const named = L.withLock(() => existsSync(path.join(state, 'goal', 'build.lock')), { name: 'build.lock' })
  assert.equal(named, true)
  assert.ok(!existsSync(path.join(state, 'goal', 'build.lock')))
})

test('withLock: fn が投げても lock を消し、例外をそのまま投げる', (t) => {
  const { state, L } = goalLedger(t)
  assert.throws(() => L.withLock(() => { throw new Error('中の失敗') }), /中の失敗/)
  assert.ok(!existsSync(path.join(state, 'goal', 'ledger.lock')))
})

test('withLock: 新しい lock が取れなければ lockWaitMs で busy の LedgerError にし、他の lock を消さない', (t) => {
  const { state, L } = goalLedger(t, { lockWaitMs: 50 })
  mkdirSync(path.join(state, 'goal'), { recursive: true })
  const lock = path.join(state, 'goal', 'ledger.lock')
  writeFileSync(lock, 'other-token')
  let ran = false
  assert.throws(() => L.withLock(() => { ran = true }), (e) => isLE(e) && e.extra && e.extra.busy === true)
  assert.equal(ran, false)
  assert.equal(readFileSync(lock, 'utf8'), 'other-token')
})

test('withLock: 古い lock は奪わず、staleIsBusy でなければ busy の無い LedgerError（手で消す案内）、staleIsBusy なら busy にする', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const url = skillFile(root, 'goal')
  mkdirSync(path.join(state, 'goal'), { recursive: true })
  const lock = path.join(state, 'goal', 'ledger.lock')
  writeFileSync(lock, 'old-token')
  const old = new Date(Date.now() - 3600 * 1000)
  utimesSync(lock, old, old)
  const plain = openLedger(url, state, { lockWaitMs: 50 })
  assert.throws(() => plain.withLock(() => 1), (e) => isLE(e) && !(e.extra && e.extra.busy) && /手で消/.test(e.message))
  assert.equal(readFileSync(lock, 'utf8'), 'old-token', '古い lock も消さない')
  const busy = openLedger(url, state, { lockWaitMs: 50, staleIsBusy: true })
  assert.throws(() => busy.withLock(() => 1), (e) => isLE(e) && e.extra && e.extra.busy === true && /手で消/.test(e.message))
  assert.ok(existsSync(lock))
})

// ---------------- init・load・save ----------------

test('init は台帳 ledger.json を作り、既にあれば拒む', (t) => {
  const { state, L } = goalLedger(t)
  L.init(frame({ extra_field: 'スキルの欄' }))
  assert.equal(ledgerJson(state, 'goal').extra_field, 'スキルの欄')
  const before = readFileSync(path.join(state, 'goal', 'ledger.json'), 'utf8')
  assert.throws(() => L.init(frame()), isLE)
  assert.equal(readFileSync(path.join(state, 'goal', 'ledger.json'), 'utf8'), before)
})

// 共通の枠の欄ごとの崩れ（api.md「台帳の共通の枠」）。
const BAD_FRAMES = [
  ['version が整数でない', { version: '1' }],
  ['rev が整数でない', { rev: 1.5 }],
  ['cycle が 0', { cycle: 0 }],
  ['cycle が整数でない', { cycle: '1' }],
  ['pending が call_id を持たない object', { pending: { step: 'x' } }],
  ['pending が文字列', { pending: 'c1' }],
  ['calls が配列でない', { calls: {} }],
  ['agents が配列でない', { agents: null }],
  ['events が配列でない', { events: 'x' }],
  ['fail_streak が整数でない', { fail_streak: null }],
  ['wave_seq が整数でない', { wave_seq: '0' }],
  ['hints_read が配列でない', { hints_read: {} }],
  ['stopped が stop を持たない object', { stopped: { reasons: [] } }],
  ['stopped が文字列', { stopped: 'complete' }],
]
for (const key of ['version', 'rev', 'cycle', 'pending', 'calls', 'agents', 'events', 'fail_streak', 'wave_seq', 'hints_read', 'stopped']) {
  BAD_FRAMES.push([`${key} が無い`, { [key]: undefined }])
}
const withFrame = (patch) => {
  const L = frame()
  for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete L[k]; else L[k] = v }
  return L
}
for (const [what, patch] of BAD_FRAMES) {
  test(`共通の枠の崩れ（${what}）: init は書かずに拒み、手で書いた台帳を load は init からやり直す案内の LedgerError で拒む`, (t) => {
    const { state, L } = goalLedger(t)
    assert.throws(() => L.init(withFrame(patch)), isLE)
    assert.ok(!existsSync(path.join(state, 'goal', 'ledger.json')))
    mkdirSync(path.join(state, 'goal'), { recursive: true })
    writeFileSync(path.join(state, 'goal', 'ledger.json'), JSON.stringify(withFrame(patch)))
    assert.throws(() => L.load(() => []), (e) => isLE(e) && /init/.test(e.message))
  })
}

test('load: 共通の枠が正しく validate が問題を返さなければ台帳を返し、validate には台帳を渡す', (t) => {
  const { L } = goalLedger(t)
  L.init(frame({ mine: { a: 1 } }))
  let got = null
  const D = L.load((x) => { got = x; return [] })
  assert.deepEqual(D.mine, { a: 1 })
  assert.deepEqual(got.mine, { a: 1 })
})

test('load: validate が問題の文を返せば、init からやり直す案内の LedgerError で拒む', (t) => {
  const { L } = goalLedger(t)
  L.init(frame())
  assert.throws(() => L.load(() => ['スキルの欄が古い']), (e) => isLE(e) && /init/.test(e.message))
})

test('load: 台帳が無ければ LedgerError で拒む', (t) => {
  const { L } = goalLedger(t)
  assert.throws(() => L.load(() => []), isLE)
})

test('save: derive を先に流してから rev を 1 増やし、台帳を書く', (t) => {
  const { state, L } = goalLedger(t)
  L.init(frame())
  const D = L.load(() => [])
  const rev = D.rev
  let revSeen = null
  L.save(D, { derive: (x) => { revSeen = x.rev; x.board = '導いた写し' } })
  const back = ledgerJson(state, 'goal')
  assert.equal(revSeen, rev, 'derive は rev を増やす前に流れる')
  assert.equal(back.rev, rev + 1)
  assert.equal(back.board, '導いた写し')
  const D2 = L.load(() => [])
  L.save(D2)
  assert.equal(ledgerJson(state, 'goal').rev, rev + 2, 'derive が無くても rev を 1 増やす')
})

// ---------------- 写し・launcher・結果の path・ヒント ----------------

test('writeSnap: snap/<sha256 の先頭 16>.txt に書いて path を返し、同じ本文は同じ path、書き換わった写しは書き直す', (t) => {
  const { state, L } = goalLedger(t)
  const text = '担当が読む本文'
  const p = L.writeSnap(text)
  assert.equal(p, path.join(state, 'goal', 'snap', `${sha16(text)}.txt`))
  assert.equal(readFileSync(p, 'utf8'), text)
  assert.equal(L.writeSnap(text), p)
  writeFileSync(p, '書き換えた')
  assert.equal(L.writeSnap(text), p)
  assert.equal(readFileSync(p, 'utf8'), text)
})

test('resultPath: results/<call>/<worker>/<sha256(taskId) の先頭 16>.json を自分の置き場の中で返す', (t) => {
  const { state, L } = goalLedger(t)
  assert.equal(L.resultPath('c1', 'w1', 'file:abc'), path.join(state, 'goal', 'results', 'c1', 'w1', `${sha16('file:abc')}.json`))
})

test('writeLauncher: 自分の置き場の <name> に、cliPath の runMain を argv で流す入口を書き直して path を返す', (t) => {
  const { root, state, L } = goalLedger(t)
  const cli = path.join(root, 'cli dir', 'my-cli.mjs')
  mkdirSync(path.dirname(cli), { recursive: true })
  writeFileSync(cli, 'export function runMain(argv) { process.stdout.write(JSON.stringify(argv)) }\n')
  const p = L.writeLauncher(cli, 'entry.mjs')
  assert.equal(p, path.join(state, 'goal', 'entry.mjs'))
  const r = spawnSync(process.execPath, [p, 'claim', '--call', "c'1"], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), ['claim', '--call', "c'1"])
  writeFileSync(p, '// 古い入口')
  L.writeLauncher(cli, 'entry.mjs')
  assert.equal(spawnSync(process.execPath, [p, 'x'], { encoding: 'utf8' }).stdout, '["x"]', '書き直す')
})

test('addHint・hints: hints.jsonl に H<n> の id で足して読み、完了した台帳には足さずに拒む', (t) => {
  const { state, L } = goalLedger(t)
  L.init(frame())
  assert.equal(L.addHint('一つ目'), 'H1')
  assert.equal(L.addHint('二つ目'), 'H2')
  assert.deepEqual(L.hints().map((h) => [h.id, h.text]), [['H1', '一つ目'], ['H2', '二つ目']])
  const D = L.load(() => [])
  D.stopped = { stop: 'complete', reasons: ['終わった'] }
  L.save(D)
  const before = readFileSync(path.join(state, 'goal', 'hints.jsonl'), 'utf8')
  assert.throws(() => L.addHint('三つ目'), isLE)
  assert.equal(readFileSync(path.join(state, 'goal', 'hints.jsonl'), 'utf8'), before)
})

test('createState・outsideOf: 新規 stateDir を作れ、既存ファイルや outsideOf 内（symlink 経由含む）は作らず LedgerError で拒む', (t) => {
  const root = tmpRoot(t)
  const sf = skillFile(root, 'locate')
  const created = path.join(root, 'new-state')
  const L = openLedger(sf, created, { createState: true })
  L.writeOwn('a.txt', 'ok')
  assert.equal(L.readOwn('a.txt'), 'ok')

  // 既存ファイルパスは mkdirSync 失敗を LedgerError で返す
  const filePath = path.join(root, 'not-a-dir')
  writeFileSync(filePath, 'x')
  assert.throws(() => openLedger(sf, filePath, { createState: true }), isLE)

  // outsideOf 配下（symlink 経由含む）はディレクトリを作らず LedgerError で拒む
  const repo = path.join(root, 'repo')
  mkdirSync(repo)
  const link = path.join(root, 'link-to-repo')
  symlinkSync(repo, link)
  assert.throws(() => openLedger(sf, path.join(link, 'inside'), { createState: true, outsideOf: repo }), isLE)
  assert.equal(existsSync(path.join(repo, 'inside')), false)
})

test('ownExists: 存在・不在・own 未作成を返し、不正名や外向き symlink を LedgerError で拒む', (t) => {
  const { root, state, L } = goalLedger(t)
  assert.equal(L.ownExists('missing.txt'), false)
  L.writeOwn('present.txt', 'v')
  assert.equal(L.ownExists('present.txt'), true)
  assert.equal(L.ownExists('other.txt'), false)
  assert.throws(() => L.ownExists('../x.txt'), isLE)
  assert.throws(() => L.ownExists('/abs.txt'), isLE)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, path.join(state, 'goal', 'ext'))
  assert.throws(() => L.ownExists('ext/f.txt'), isLE)
})

test('readLatestOwn: 親不在は null、複数 run から辞書順最後を読み、symlink run・外向き symlink・非ディレクトリ・非ファイルを拒む', (t) => {
  const root = tmpRoot(t)
  const sf = skillFile(root, 'locate')
  const store = path.join(root, 'store')
  assert.equal(readLatestOwn(sf, store, 'map.json'), null)

  // 非文字列・空文字・非ディレクトリ parentDir は LedgerError
  assert.throws(() => readLatestOwn(sf, '', 'map.json'), isLE)
  assert.throws(() => readLatestOwn(sf, null, 'map.json'), isLE)
  const notDir = path.join(root, 'not-dir')
  writeFileSync(notDir, 'x')
  assert.throws(() => readLatestOwn(sf, notDir, 'map.json'), isLE)

  // 複数 run（辞書順で 202602 が最新）と、symlink の run（202699 -> 除外）
  mkdirSync(path.join(store, '202601', 'locate'), { recursive: true })
  writeFileSync(path.join(store, '202601', 'locate', 'map.json'), '{"v":1}')
  mkdirSync(path.join(store, '202602', 'locate'), { recursive: true })
  writeFileSync(path.join(store, '202602', 'locate', 'map.json'), '{"v":2}')
  const extRun = path.join(root, 'ext-run')
  mkdirSync(path.join(extRun, 'locate'), { recursive: true })
  writeFileSync(path.join(extRun, 'locate', 'map.json'), '{"v":99}')
  symlinkSync(extRun, path.join(store, '202699'))

  const got = readLatestOwn(sf, store, 'map.json')
  assert.equal(got.text, '{"v":2}')
  assert.equal(got.state, path.join(store, '202602'))
  assert.equal(got.file, path.join(store, '202602', 'locate', 'map.json'))

  // outsideOf 指定時は対象ツリー配下（symlink 経由含む）の parentDir を読む前に拒む
  assert.throws(() => readLatestOwn(sf, store, 'map.json', { outsideOf: store }), isLE)
  const storeLink = path.join(root, 'store-link')
  symlinkSync(store, storeLink)
  assert.throws(() => readLatestOwn(sf, storeLink, 'map.json', { outsideOf: store }), isLE)

  // 最新 run の relFile がディレクトリまたは外向き symlink なら LedgerError
  mkdirSync(path.join(store, '202603', 'locate', 'map.json'), { recursive: true })
  assert.throws(() => readLatestOwn(sf, store, 'map.json'), isLE)
  mkdirSync(path.join(store, '202604', 'locate'), { recursive: true })
  const secret = path.join(root, 'secret.txt')
  writeFileSync(secret, 'secret')
  symlinkSync(secret, path.join(store, '202604', 'locate', 'map.json'))
  assert.throws(() => readLatestOwn(sf, store, 'map.json'), isLE)
})

test('ownPath・linkOwn: 置き場内の検証済み path を返し、hardlink で複製でき、外向き symlink や不在元は拒む', (t) => {
  const { root, state, L } = goalLedger(t)
  assert.equal(L.ownPath('sub/a.txt'), path.join(state, 'goal', 'sub', 'a.txt'))
  assert.throws(() => L.ownPath('../escape.txt'), isLE)
  L.writeOwn('snap/src.txt', 'hello')
  const dst = L.linkOwn('snap/src.txt', 'verify/w1/snap/src.txt')
  assert.equal(dst, path.join(state, 'goal', 'verify', 'w1', 'snap', 'src.txt'))
  assert.equal(L.readOwn('verify/w1/snap/src.txt'), 'hello')
  // 既に存在する dst はそのまま返す（上書きエラーにしない）
  assert.equal(L.linkOwn('snap/src.txt', 'verify/w1/snap/src.txt'), dst)
  // 不在の元や外向き symlink は LedgerError
  assert.throws(() => L.linkOwn('snap/missing.txt', 'verify/w1/snap/missing.txt'), isLE)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, path.join(state, 'goal', 'ext'))
  assert.throws(() => L.linkOwn('snap/src.txt', 'ext/escape.txt'), isLE)
})

// ---------------- copyIn・removeOwn（#326。references/api.md「Ledger の操作」、verify の references/design.md「写しの置き場と INV-2」） ----------------

const isLEWith = (needle) => (e) => e instanceof LedgerError && `${e.message} ${JSON.stringify(e.extra || {})}`.includes(needle)

// 置き場の外の写す元の木: 実行の権限つきのファイル、入れ子、木の中を指す symlink、写さない .git。
function srcTree(root, name = 'src') {
  const src = path.join(root, name)
  mkdirSync(path.join(src, 'bin'), { recursive: true })
  mkdirSync(path.join(src, 'lib', 'deep'), { recursive: true })
  mkdirSync(path.join(src, '.git', 'objects'), { recursive: true })
  writeFileSync(path.join(src, 'bin', 'run.sh'), '#!/bin/sh\necho ok\n')
  chmodSync(path.join(src, 'bin', 'run.sh'), 0o755)
  writeFileSync(path.join(src, 'lib', 'deep', 'x.mjs'), 'export const x = 1\n')
  writeFileSync(path.join(src, 'lib', 'skip.txt'), 'skip\n')
  writeFileSync(path.join(src, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  symlinkSync(path.join('deep', 'x.mjs'), path.join(src, 'lib', 'link.mjs'))
  return src
}

test('copyIn: 外の木を置き場の dstRel へ写し、木の中を指す symlink を link のまま、実行の権限を保ち、exclude を写さず、path を返さない', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  const ret = L.copyIn(src, 'work', { exclude: ['.git', 'lib/skip.txt'] })
  assert.equal(ret, undefined, 'path を返さない')
  const work = path.join(state, 'goal', 'work')
  assert.deepEqual([...walkFiles(work)].sort(), [path.join('bin', 'run.sh'), path.join('lib', 'deep', 'x.mjs'), path.join('lib', 'link.mjs')].sort())
  assert.equal(readFileSync(path.join(work, 'lib', 'deep', 'x.mjs'), 'utf8'), 'export const x = 1\n')
  assert.ok(lstatSync(path.join(work, 'lib', 'link.mjs')).isSymbolicLink(), 'link のまま')
  assert.equal(readlinkSync(path.join(work, 'lib', 'link.mjs')), path.join('deep', 'x.mjs'))
  assert.equal(statSync(path.join(work, 'bin', 'run.sh')).mode & 0o111, 0o111, '実行の権限を保つ')
  assert.equal(L.readOwn('work/lib/deep/x.mjs'), 'export const x = 1\n')
})

test('copyIn: 外の 1 つのファイルも置き場の dstRel へ写す', (t) => {
  const { root, L } = goalLedger(t)
  const f = path.join(root, 'one.txt')
  writeFileSync(f, 'one\n')
  L.copyIn(f, 'copies/one.txt')
  assert.equal(L.readOwn('copies/one.txt'), 'one\n')
})

for (const [what, make] of [
  ['木の外を指す symlink', (root, src) => { writeFileSync(path.join(root, 'outside.txt'), 'o'); symlinkSync(path.join(root, 'outside.txt'), path.join(src, 'lib', 'out.txt')) }],
  ['壊れた symlink', (root, src) => symlinkSync('missing.txt', path.join(src, 'lib', 'out.txt'))],
]) {
  test(`copyIn: ${what}が 1 つでもあれば何も写さずに LedgerError（outside_link と元からの相対 path）で拒む`, (t) => {
    const { root, state, L } = goalLedger(t)
    const src = srcTree(root)
    make(root, src)
    assert.throws(() => L.copyIn(src, 'work', { exclude: ['.git'] }), isLEWith('outside_link'))
    assert.throws(() => L.copyIn(src, 'work', { exclude: ['.git'] }), isLEWith(path.join('lib', 'out.txt')))
    assert.ok(!existsSync(path.join(state, 'goal', 'work')), '何も写さない')
  })
}

const BAD_DSTS = [['..', '../escape'], ['絶対 path', '/tmp/escape'], ['空', '']]
for (const [what, rel] of BAD_DSTS) {
  test(`copyIn・removeOwn: 置き場の中の名前の拒否（${what}）: LedgerError で拒み、何も書かず何も消さない`, (t) => {
    const { root, L } = goalLedger(t)
    const src = srcTree(root)
    L.writeOwn('keep.txt', 'k')
    const before = walkFiles(root)
    assert.throws(() => L.copyIn(src, rel), isLE, 'copyIn')
    assert.throws(() => L.removeOwn(rel), isLE, 'removeOwn')
    assert.deepEqual([...walkFiles(root)].sort(), [...before].sort())
  })
}

test('copyIn: 置き場の中の外向きの symlink を通る写しは拒み、外に何も書かない', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  L.writeOwn('keep.txt', 'k')
  symlinkSync(outside, path.join(state, 'goal', 'link'))
  assert.throws(() => L.copyIn(src, 'link/work', { exclude: ['.git'] }), isLE)
  assert.deepEqual([...walkFiles(outside)], [])
})

test('copyIn: 自分の置き場が srcAbs の中にあれば拒み、何も写さない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const L = openLedger(skillFile(root, 'goal'), state)
  L.writeOwn('keep.txt', 'k')
  assert.throws(() => L.copyIn(root, 'work'), isLE)
  assert.throws(() => L.copyIn(state, 'work'), isLE)
  assert.ok(!existsSync(path.join(state, 'goal', 'work')))
})

test('removeOwn: 置き場の中のファイルと木を消し、無いものを消しても失敗せず、symlink を辿らずに外を消さない', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  L.copyIn(src, 'work', { exclude: ['.git'] })
  L.writeOwn('one.txt', '1')
  L.removeOwn('one.txt')
  assert.equal(L.ownExists('one.txt'), false)
  L.removeOwn('work/lib')
  assert.ok(!existsSync(path.join(state, 'goal', 'work', 'lib')))
  assert.ok(existsSync(path.join(state, 'goal', 'work', 'bin', 'run.sh')))
  L.removeOwn('work')
  assert.ok(!existsSync(path.join(state, 'goal', 'work')))
  assert.doesNotThrow(() => L.removeOwn('work'))
  assert.doesNotThrow(() => L.removeOwn('never/there.txt'))
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'keep.txt'), 'keep')
  symlinkSync(outside, path.join(state, 'goal', 'ext'))
  assert.throws(() => L.removeOwn('ext/keep.txt'), isLE, '外向きの symlink を通る名前は writeOwn と同じく拒む')
  // ext そのもの（link）は辿らない: link を消すか拒むかのどちらでも、外の木は残る。
  try { L.removeOwn('ext') } catch (e) { assert.ok(e instanceof LedgerError) }
  assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep', '外のファイルを消さない')
})

// ---------------- copyIn・removeOwn の権限・link の中身・読めない元（#326 の改稿。api.md の copyIn・removeOwn の行） ----------------

const rootSkip = () => (typeof process.getuid === 'function' && process.getuid() === 0 ? 'root では権限で読み書きを拒めない' : false)
// 木の中のディレクトリ（symlink は辿らない）に所有者の権限を戻す（読み出し専用の木を後始末で消せるように）。
function ownerWritable(dir) {
  const rec = (p) => {
    let st
    try { st = lstatSync(p) } catch { return }
    if (st.isSymbolicLink()) return
    chmodSync(p, (st.mode & 0o777) | (st.isDirectory() ? 0o700 : 0o600))
    if (st.isDirectory()) for (const e of readdirSync(p)) rec(path.join(p, e))
  }
  rec(dir)
}

test('copyIn: 木の中を指す link の 3 つの形（余分な .. がルートで止まって元の絶対 path に続く形、../<元の名前>/x の形、絶対 path）は、写しの link の中身が link の親から実体への相対 path で、写しの中で解くと写しの中の同じ実体に着く', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  const depth = src.split(path.sep).length + 2
  const links = {
    'lib/up.mjs': `${'../'.repeat(depth)}${src.slice(1)}/lib/deep/x.mjs`,
    'name.mjs': `../${path.basename(src)}/lib/deep/x.mjs`,
    'abs.mjs': path.join(src, 'lib', 'deep', 'x.mjs'),
  }
  for (const [rel, target] of Object.entries(links)) symlinkSync(target, path.join(src, rel))
  L.copyIn(src, 'work', { exclude: ['.git'] })
  const work = path.join(state, 'goal', 'work')
  const real = realpathSync(path.join(work, 'lib', 'deep', 'x.mjs'))
  for (const [rel, target] of Object.entries(links)) {
    const link = path.join(work, rel)
    assert.ok(lstatSync(link).isSymbolicLink(), `${rel} は link のまま`)
    const body = readlinkSync(link)
    assert.notEqual(body, target, `${rel} の中身は元の文字列でない`)
    assert.equal(body, path.relative(path.dirname(path.join(src, rel)), path.join(src, 'lib', 'deep', 'x.mjs')), `${rel} は link の親から実体への相対 path`)
    assert.equal(realpathSync(link), real, `${rel} は写しの中の同じ実体に着く（元の木も写しの外も指さない）`)
  }
})

test('copyIn: 輪になった symlink は木の中の実体に解けないので、何も写さずに outside_link で拒む', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  symlinkSync('loop-b', path.join(src, 'lib', 'loop-a'))
  symlinkSync('loop-a', path.join(src, 'lib', 'loop-b'))
  assert.throws(() => L.copyIn(src, 'work', { exclude: ['.git'] }), isLEWith('outside_link'))
  assert.ok(!existsSync(path.join(state, 'goal', 'work')), '何も写さない')
})

test('copyIn: 1 つのファイルを写すときに srcAbs 自体が symlink なら（先が通常のファイルでも）outside_link で拒む', (t) => {
  const { root, state, L } = goalLedger(t)
  writeFileSync(path.join(root, 'real.txt'), 'real\n')
  symlinkSync(path.join(root, 'real.txt'), path.join(root, 'alias.txt'))
  assert.throws(() => L.copyIn(path.join(root, 'alias.txt'), 'copies/alias.txt'), isLEWith('outside_link'))
  assert.ok(!existsSync(path.join(state, 'goal', 'copies', 'alias.txt')))
})

test('copyIn: 元の読めないファイル（権限 0）は LedgerError（unreadable と元からの相対 path）', { skip: rootSkip() }, (t) => {
  const { root, L } = goalLedger(t)
  const src = srcTree(root)
  const secret = path.join(src, 'lib', 'secret.txt')
  writeFileSync(secret, 's')
  chmodSync(secret, 0o000)
  try {
    assert.throws(() => L.copyIn(src, 'work', { exclude: ['.git'] }), (e) => isLEWith('unreadable')(e) && isLEWith(path.join('lib', 'secret.txt'))(e))
  } finally {
    chmodSync(secret, 0o600)
  }
})

for (const [what, mode, want] of [
  ['読み出し専用（0o444）のファイル', 0o444, 0o644],
  ['所有者だけのファイル（0o600）', 0o600, 0o600],
  ['実行の権限つきのファイル（0o755）', 0o755, 0o755],
  ['group・other に書けない実行のファイル（0o555）', 0o555, 0o755],
]) {
  test(`copyIn: 写しのファイルは元の mode に所有者の読み書きを足しただけ（${what} → ${want.toString(8)}）`, (t) => {
    const { root, state, L } = goalLedger(t)
    const src = path.join(root, 'src')
    mkdirSync(src)
    writeFileSync(path.join(src, 'f'), 'x')
    chmodSync(path.join(src, 'f'), mode)
    L.copyIn(src, 'work')
    assert.equal(statSync(path.join(state, 'goal', 'work', 'f')).mode & 0o777, want)
  })
}

test('copyIn: 写しのディレクトリは元の mode に所有者の読み書きと辿る権限を足す（0o555 → 0o755）', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = path.join(root, 'src')
  mkdirSync(path.join(src, 'ro'), { recursive: true })
  writeFileSync(path.join(src, 'ro', 'f'), 'x')
  chmodSync(path.join(src, 'ro'), 0o555)
  try {
    L.copyIn(src, 'work')
    assert.equal(statSync(path.join(state, 'goal', 'work', 'ro')).mode & 0o777, 0o755)
  } finally {
    chmodSync(path.join(src, 'ro'), 0o755)
  }
})

test('copyIn: 置き場に既にある読み出し専用の写しのファイルへの copyIn は置き換わる', (t) => {
  const { root, state, L } = goalLedger(t)
  const f = path.join(root, 'one.txt')
  writeFileSync(f, 'v1\n')
  chmodSync(f, 0o444)
  L.copyIn(f, 'copies/one.txt')
  chmodSync(f, 0o644)
  writeFileSync(f, 'v2\n')
  chmodSync(f, 0o444)
  L.copyIn(f, 'copies/one.txt')
  assert.equal(readFileSync(path.join(state, 'goal', 'copies', 'one.txt'), 'utf8'), 'v2\n')
})

test('removeOwn: 読み出し専用のディレクトリを含む木を消す', { skip: rootSkip() }, (t) => {
  const { state, L } = goalLedger(t)
  L.writeOwn('work/ro/sub/f.txt', 'x')
  const ro = path.join(state, 'goal', 'work', 'ro')
  chmodSync(path.join(ro, 'sub'), 0o555)
  chmodSync(ro, 0o555)
  try {
    L.removeOwn('work')
    assert.ok(!existsSync(path.join(state, 'goal', 'work')))
  } finally {
    ownerWritable(path.join(state, 'goal'))
  }
})

test('removeOwn: 消す木の中に置き場の外のディレクトリを指す symlink があっても、外のディレクトリの mode は変わらず中身も消えない', { skip: rootSkip() }, (t) => {
  const { root, state, L } = goalLedger(t)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'keep.txt'), 'keep')
  chmodSync(outside, 0o555)
  try {
    L.writeOwn('work/a.txt', 'a')
    symlinkSync(outside, path.join(state, 'goal', 'work', 'ext'))
    L.removeOwn('work')
    assert.ok(!existsSync(path.join(state, 'goal', 'work')))
    assert.equal(statSync(outside).mode & 0o777, 0o555, '外のディレクトリの mode を変えない')
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep', '外の中身を消さない')
  } finally {
    chmodSync(outside, 0o755)
  }
})

const mkfifoWorks = (() => {
  if (process.platform === 'win32') return false
  const r = spawnSync('mkfifo', ['--help'], { encoding: 'utf8' })
  return !r.error
})()
test('copyIn: FIFO は写さず、他は写す（FIFO を作れる環境のときだけ）', { skip: mkfifoWorks ? false : 'mkfifo が無い環境' }, (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  const r = spawnSync('mkfifo', [path.join(src, 'lib', 'pipe')])
  if (r.status !== 0) { t.skip('FIFO を作れない'); return }
  L.copyIn(src, 'work', { exclude: ['.git'] })
  const work = path.join(state, 'goal', 'work')
  assert.ok(!existsSync(path.join(work, 'lib', 'pipe')), 'FIFO は写さない')
  assert.ok(existsSync(path.join(work, 'lib', 'deep', 'x.mjs')), '他は写す')
  assert.ok(existsSync(path.join(work, 'bin', 'run.sh')))
})

test('copyIn: 自分の親ディレクトリを指す link（lib/self -> .、ルート直下の self -> .）は、写しの link の中身が空でなく、写しの中で解くと写しの中の同じ位置のディレクトリに着く', (t) => {
  const { root, state, L } = goalLedger(t)
  const src = srcTree(root)
  symlinkSync('.', path.join(src, 'lib', 'self'))
  symlinkSync('.', path.join(src, 'self'))
  L.copyIn(src, 'work', { exclude: ['.git'] })
  const work = path.join(state, 'goal', 'work')
  for (const [rel, dir] of [[path.join('lib', 'self'), path.join(work, 'lib')], ['self', work]]) {
    const link = path.join(work, rel)
    assert.ok(lstatSync(link).isSymbolicLink(), `${rel} は link のまま`)
    assert.notEqual(readlinkSync(link), '', `${rel} の中身は空でない`)
    assert.equal(realpathSync(link), realpathSync(dir), `${rel} は写しの中の同じ位置のディレクトリに着く`)
  }
})

// ---------------- writeOwn が置き換え先の mode を保つ（#326。api.md の writeOwn の行） ----------------

for (const mode of [0o755, 0o600]) {
  test(`writeOwn: 置き場に既にある通常のファイル（${mode.toString(8)}）を書き直すと、中身は新しくなり mode は ${mode.toString(8)} のまま`, (t) => {
    const { state, L } = goalLedger(t)
    L.writeOwn('bin/run.sh', '#!/bin/sh\necho v1\n')
    const f = path.join(state, 'goal', 'bin', 'run.sh')
    chmodSync(f, mode)
    L.writeOwn('bin/run.sh', '#!/bin/sh\necho v2\n')
    assert.equal(readFileSync(f, 'utf8'), '#!/bin/sh\necho v2\n')
    assert.equal(statSync(f).mode & 0o7777, mode)
  })
}

test('writeOwn: 置き場に無いファイルは既定の mode（0o666 から umask を除いたもの）で作る', (t) => {
  const { state, L } = goalLedger(t)
  L.writeOwn('new/one.txt', 'one\n')
  const f = path.join(state, 'goal', 'new', 'one.txt')
  assert.equal(readFileSync(f, 'utf8'), 'one\n')
  assert.equal(statSync(f).mode & 0o7777, 0o666 & ~process.umask())
})

test('writeOwn: 置き場の中の通常のファイルを指す symlink を書くと、link は通常のファイルに置き換わり、link の先の中身と mode は変わらない', (t) => {
  const { state, L } = goalLedger(t)
  L.writeOwn('real.txt', 'real\n')
  const real = path.join(state, 'goal', 'real.txt')
  chmodSync(real, 0o640)
  const link = path.join(state, 'goal', 'link.txt')
  symlinkSync('real.txt', link)
  L.writeOwn('link.txt', 'new\n')
  assert.ok(lstatSync(link).isFile(), 'link は通常のファイルに置き換わる')
  assert.equal(readFileSync(link, 'utf8'), 'new\n')
  assert.equal(readFileSync(real, 'utf8'), 'real\n', 'link の先の中身は変わらない')
  assert.equal(statSync(real).mode & 0o7777, 0o640, 'link の先の mode は変わらない')
})
