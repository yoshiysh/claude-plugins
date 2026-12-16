// 段の置き場（P1 の設計「段の置き場」「テスト」の P1〜P8・N1〜N7・C1〜C5）: opts.stage の照合、段ごとに分かれる台帳・結果・契約・workspace の path、
// 予約の区切り stages、平らな置き場と別の段の置き場を巻き込まないこと、契約の置き場の決定。
// 期待値は設計の path の表から書く（`A` = <state>/<owner>[/stages/<stage>]、`O` = <state>/out/<owner>[/stages/<stage>]）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LedgerError, listContracts, openLedger, openWorkspace, readContract, readLatestOwn } from './api.mjs'
// placement は api.mjs が export しない（設計「段の置き場」）ので contracts.mjs から引く。
import { placement } from './contracts.mjs'
import { bytesOf, copyLedger, frame, isLedgerError, makeState, runFixture, skillFile, tmpRoot, validAuditStatus, validFinding, validFindings, walkFiles, writeFixture } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const sha16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
// 登録簿に在る種類だけを返す（今の登録簿に無い種類で、拒否のケースが「KIND の定数でない」で偽に通らないように）。
const kind = (k) => {
  assert.ok(Object.hasOwn(KIND, k), `KIND に ${k} が在る`)
  return KIND[k]
}
// 設計の書式 findings-<run>-<entry>-<round>-<hand>-<check>.json の literal。
const FILE = 'findings-1-1-1-4-llm.json'
const isDir = (p) => existsSync(p) && lstatSync(p).isDirectory()

// 同じ持ち主を平ら・prd・spec で開く。
function openAll(t, owner = 'goal', opts = {}) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const url = skillFile(root, owner)
  const L = (stage) => openLedger(url, state, stage === undefined ? opts : { ...opts, stage })
  const W = (stage) => openWorkspace(url, state, stage === undefined ? opts : { ...opts, stage })
  return { root, state, url, L, W, A: (stage) => (stage === undefined ? path.join(state, owner) : path.join(state, owner, 'stages', stage)), O: (stage) => (stage === undefined ? path.join(state, 'out', owner) : path.join(state, 'out', owner, 'stages', stage)) }
}

// ---------------- 分離 ----------------

const BAD_STAGES = [['知らない id', 'code'], ['空', ''], ['.. を含む', '../goal'], ['/ を含む', 'prd/x'], ['文字列でない', 1], ['null', null]]
for (const [what, bad] of BAD_STAGES) {
  test(`P1 段の値（異常・${what}）: openLedger・openWorkspace・readContract・listContracts が LedgerError`, (t) => {
    const { state, url } = openAll(t)
    const AF = kind('AUDIT_FINDINGS')
    assert.throws(() => openLedger(url, state, { stage: bad }), isLE, 'openLedger')
    assert.throws(() => openWorkspace(url, state, { stage: bad }), isLE, 'openWorkspace')
    assert.throws(() => readContract(state, AF, { file: FILE, stage: bad }), isLE, 'readContract')
    assert.throws(() => listContracts(state, AF, { stage: bad }), isLE, 'listContracts')
    // 対照: STAGE_IDS の値は受ける。
    openLedger(url, state, { stage: 'prd' })
    openWorkspace(url, state, { stage: 'prd' })
    assert.equal(readContract(state, AF, { file: FILE, stage: 'prd' }), null)
    assert.deepEqual(listContracts(state, AF, { stage: 'prd' }), [])
  })
}

test('P2 段の置き場（正常）: 同じ持ち主の平ら・prd・spec の台帳・ヒント・写し・launcher は別々に読め、ファイルは A・A/stages/prd・A/stages/spec に在る', (t) => {
  const { root, L, A } = openAll(t)
  const cli = path.join(root, 'cli', 'x-cli.mjs')
  for (const stage of [undefined, 'prd', 'spec']) {
    const mark = stage ?? 'flat'
    const H = L(stage)
    H.init(frame({ mark }))
    const doc = H.load(() => [])
    doc.saved = mark
    H.save(doc)
    assert.equal(H.addHint(`ヒント ${mark}`), 'H1', '段ごとに H1 から振る')
    assert.equal(H.writeSnap(`写し ${mark}`), path.join(A(stage), 'snap', `${sha16(`写し ${mark}`)}.txt`))
    assert.equal(H.writeLauncher(cli, 'entry.mjs'), path.join(A(stage), 'entry.mjs'))
  }
  for (const stage of [undefined, 'prd', 'spec']) {
    const mark = stage ?? 'flat'
    const H = L(stage)
    const doc = H.load(() => [])
    assert.deepEqual([doc.mark, doc.saved], [mark, mark])
    assert.deepEqual(H.hints(), [{ id: 'H1', text: `ヒント ${mark}` }])
    const onDisk = JSON.parse(readFileSync(path.join(A(stage), 'ledger.json'), 'utf8'))
    assert.equal(onDisk.mark, mark, `${mark} の台帳のファイル`)
    assert.ok(existsSync(path.join(A(stage), 'hints.jsonl')))
  }
})

const P3_WANT = { flat: ['results', 'C1', 'w1'], prd: ['stages', 'prd', 'results', 'C1', 'w1'] }
for (const stage of [undefined, 'prd']) {
  test(`P3 結果の path（正常・${stage ?? '平ら'}）: ${stage === undefined ? '今と同じ <state>/<owner>/results/C1/w1/<sha16(t)>.json' : '<state>/<owner>/stages/prd/results/C1/w1/<sha16(t)>.json'}`, (t) => {
    const { state, L } = openAll(t)
    assert.equal(L(stage).resultPath('C1', 'w1', 't'), path.join(state, 'goal', ...P3_WANT[stage ?? 'flat'], `${sha16('t')}.json`))
  })
}

for (const stage of [undefined, 'prd']) {
  test(`P3a 結果の path（境界・${stage ?? '平ら'}）: A の無い stateDir でも値は P3 と同じで、A がディレクトリとして在る`, (t) => {
    const { state, L, A } = openAll(t)
    assert.ok(!existsSync(A(stage)))
    assert.equal(L(stage).resultPath('C1', 'w1', 't'), path.join(state, 'goal', ...P3_WANT[stage ?? 'flat'], `${sha16('t')}.json`))
    assert.ok(isDir(A(stage)), 'A を作る')
  })
}

for (const stage of [undefined, 'prd']) {
  test(`P3b 結果の path（異常・${stage ?? '平ら'}）: A/results が stateDir の外を指す symlink なら LedgerError で、外に何も作らない`, (t) => {
    const { root, L, A } = openAll(t)
    const outside = path.join(root, 'outside')
    mkdirSync(outside)
    mkdirSync(A(stage), { recursive: true })
    symlinkSync(outside, path.join(A(stage), 'results'))
    assert.throws(() => L(stage).resultPath('C1', 'w1', 't'), isLE)
    assert.deepEqual(readdirSync(outside), [])
  })
}

test('P4 結果の取り違え（異常）: prd と spec の台帳がどちらも C1 を開き、役が spec の resultPath にだけ書くと、prd の submit は null を、spec の submit は結果を accept に渡す', (t) => {
  const { L } = openAll(t)
  const pending = { call_id: 'C1', workers: [{ id: 'w1' }] }
  const P = L('prd')
  const S = L('spec')
  P.init(frame({ pending }))
  S.init(frame({ pending }))
  const f = S.resultPath('C1', 'w1', 't')
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ from: 'spec' }))
  const hooks = { validate: () => [], accept: (_L, _P, _row, result) => result }
  const argv = { call: 'C1', worker: 'w1', task: 't' }
  assert.equal(P.submit(argv, hooks), null)
  assert.deepEqual(S.submit(argv, hooks), { from: 'spec' })
})

// 平らな手がかりで、名前の最初の区切りが stages の操作（全て拒まれ、何も書かない）。s は予約の区切りの綴り。
// FS（macOS の既定の APFS）は大文字と小文字を区別しないので、Stages・STAGES も同じ置き場を指す。照合の段階で綴りに依らず拒む。
const RESERVED_OPS = (s) => [
  ['ownPath', (c) => c.F.ownPath(`${s}/x.txt`)],
  ['ownExists', (c) => c.F.ownExists(`${s}/prd/k.txt`)],
  ['readOwn', (c) => c.F.readOwn(`${s}/prd/k.txt`)],
  ['writeOwn', (c) => c.F.writeOwn(`${s}/x.txt`, 'x')],
  ['linkOwn の元', (c) => c.F.linkOwn(`${s}/prd/k.txt`, 'b.txt')],
  ['linkOwn の先', (c) => c.F.linkOwn('a.txt', `${s}/b.txt`)],
  ['copyIn の先', (c) => c.F.copyIn(c.src, `${s}/x`)],
  ['removeOwn（stages の木）', (c) => c.F.removeOwn(`${s}`)],
  ['removeOwn（段の中）', (c) => c.F.removeOwn(`${s}/prd/k.txt`)],
  ['appendOwn', (c) => c.F.appendOwn(`${s}/x.txt`, 'x')],
  ['ownDir', (c) => c.F.ownDir(`${s}/x`)],
  ['withLock の name', (c) => c.F.withLock(() => 1, { name: `${s}/x.lock` })],
  ['writeLauncher の name', (c) => c.F.writeLauncher(c.cli, `${s}/entry.mjs`)],
  ['design の attach', (c) => c.D.attach(`${s}/x.md`, '# x\n')],
  ['readLatestOwn の relFile', (c) => readLatestOwn(c.url, c.parent, `${s}/x.txt`)],
  ...['flat', 'prd'].flatMap((w) => [
    [`workspace（${w}）の put`, (c) => c.W[w].put(`${s}/x.md`, 'x', { token: 't1' })],
    [`workspace（${w}）の del`, (c) => c.W[w].del(`${s}/x.md`, { token: 't1' })],
    [`workspace（${w}）の backup`, (c) => c.W[w].backup('t1', [`${s}/x.md`])],
    [`workspace（${w}）の stash`, (c) => c.W[w].stash('s1', [`${s}/x.md`])],
    [`workspace（${w}）の sha`, (c) => c.W[w].sha(`${s}/x.md`)],
    [`workspace（${w}）の view`, (c) => c.W[w].view(`${s}/x.md`)],
  ]),
]
// 予約の変種（P6a）: 名前の文字の集合を閉じる前に予約をすり抜けた綴り。APFS は Unicode の case folding で名前を同一視する（ſ は s、合字は分解）。
const P6A_SEGS = ['ſtages', 'ﬆages', 'ﬅages', 'Stages', 'STAGES', 'stages.']
// workspace の予約（台帳・lock・控え tx・退避 tmp・stages）の変種。設計の P6a の名前と、前の版の P6 に在った大文字と小文字の変種。
const P6A_WS_NAMES = ['ledger.jſon', 'LEDGER.JSON', 'ledger.json.', 'wſ.lock', 'WS.LOCK', 'ledger~1.jso', 'ſtages/x', 'ｔx/x', 'TMP', 'Tx/t1/x.pre', 'TX/t1/x.pre', 'Tmp/x/y', 'TMP/x/y', 'Ledger.json', 'Ledger.lock']
const WS_OPS = (rel) => ['flat', 'prd'].flatMap((w) => [
  [`${rel}・workspace（${w}）の put`, w, (c) => c.W[w].put(rel, 'x', { token: 't1' })],
  [`${rel}・workspace（${w}）の del`, w, (c) => c.W[w].del(rel, { token: 't1' })],
  [`${rel}・workspace（${w}）の backup`, w, (c) => c.W[w].backup('t1', [rel])],
  [`${rel}・workspace（${w}）の stash`, w, (c) => c.W[w].stash('s1', [rel])],
  [`${rel}・workspace（${w}）の sha`, w, (c) => c.W[w].sha(rel)],
  // view は無い名前・JSON でない中身も LedgerError で拒む。ws.lock・tmp・控えに当たる綴りは手で在らせられないので、拒む理由がそれらでないことを文で照らす。
  [`${rel}・workspace（${w}）の view`, w, (c) => {
    try { c.W[w].view(rel) } catch (e) {
      if (/置き場に無い|JSON として読めない|object でない/.test(e.message)) throw new Error(`名前の照合でなく中身で拒んだ: ${e.message}`)
      throw e
    }
  }],
])
// 拒む理由が「無い」にならないよう、読む操作が指す名前を手で在らせる（予約の綴りの区切りの下。FS が同一視する綴りは同じ実体に同じ中身を書く）。
// ws.lock・tmp に当たる綴りは作らない（作ると lock が止まり、退避の置き場が塞がる）。
const READ_FIXTURES = [...['stages', ...P6A_SEGS].flatMap((seg) => [`${seg}/x.md`, `${seg}/prd/k.txt`, `${seg}/prd/stages/x.md`]), 'ledger.json.', 'ledger~1.jso', 'ｔx/x']
function reservedCtx(t) {
  const { root, state, url, L, W } = openAll(t)
  const F = L()
  F.init(frame())
  F.writeOwn('a.txt', 'a')
  for (const rel of READ_FIXTURES) {
    for (const base of [path.join(state, 'goal'), path.join(state, 'goal', 'stages', 'prd')]) {
      mkdirSync(path.dirname(path.join(base, rel)), { recursive: true })
      writeFileSync(path.join(base, rel), '{"a":1}')
    }
  }
  const src = path.join(root, 'src')
  mkdirSync(src)
  writeFileSync(path.join(src, 'f.txt'), 'f')
  const parent = path.join(root, 'runs')
  for (const seg of ['stages', ...P6A_SEGS]) {
    mkdirSync(path.join(parent, 'r1', 'goal', seg), { recursive: true })
    writeFileSync(path.join(parent, 'r1', 'goal', seg, 'x.txt'), 'x')
  }
  const c = { F, D: openLedger(skillFile(root, 'design'), state), W: { flat: W(), prd: W('prd') }, src, parent, url, cli: path.join(root, 'cli', 'x-cli.mjs') }
  return { root, c }
}
for (const [what, op] of RESERVED_OPS('stages')) {
  test(`P6 予約の区切り stages（異常・${what}）: LedgerError で、何も書かない`, (t) => {
    const { root, c } = reservedCtx(t)
    const before = bytesOf(root)
    assert.throws(() => op(c), isLE)
    assert.deepEqual(bytesOf(root), before)
  })
}
const P6A_CASES = [
  ...P6A_SEGS.flatMap((seg) => RESERVED_OPS(seg).map(([what, op]) => [`${seg}・${what}`, /workspace（prd）/.test(what) ? 'prd' : 'flat', op])),
  ...P6A_WS_NAMES.flatMap(WS_OPS),
]
for (const [what, w, op] of P6A_CASES) {
  test(`P6a 予約の変種（異常・${what}）: LedgerError で、バイトが変わらず、続く put('a.txt') が通る`, (t) => {
    const { root, c } = reservedCtx(t)
    const before = bytesOf(root)
    assert.throws(() => op(c), isLE)
    assert.deepEqual(bytesOf(root), before)
    c.W[w].put('a.txt', 'b', { token: 't1' })
    assert.equal(readFileSync(path.join(root, 'state', 'goal', ...(w === 'prd' ? ['stages', 'prd'] : []), 'a.txt'), 'utf8'), 'b')
  })
}

// 名前の最初の区切りの文字の集合（P6b・P6c）。入口は台帳の置き場の書き込み（平らと段）と workspace の put（平らと段）。
const CHARSET_OPS = [
  ['writeOwn（平ら）', (c, rel) => c.F.writeOwn(rel, 'x')],
  ['writeOwn（prd）', (c, rel) => c.P.writeOwn(rel, 'x')],
  ['workspace（flat）の put', (c, rel) => c.W.flat.put(rel, 'x', { token: 't1' })],
  ['workspace（prd）の put', (c, rel) => c.W.prd.put(rel, 'x', { token: 't1' })],
]
const P6B_NAMES = [['非 ASCII', '設計.md'], ['非 ASCII（é）', 'é.txt'], ['先頭が空白', ' a'], ['空白を含む', 'a b'], ['末尾が .', 'a.'], ['空の区切り', '']]
for (const [what, rel] of P6B_NAMES) {
  for (const [op, run] of CHARSET_OPS) {
    test(`P6b 名前の文字の集合（異常・${what}・${op}）: 最初の区切りが集合の外なら LedgerError で、何も書かない`, (t) => {
      const { root, c } = reservedCtx(t)
      c.P = openLedger(c.url, path.join(root, 'state'), { stage: 'prd' })
      const before = bytesOf(root)
      assert.throws(() => run(c, rel), isLE)
      assert.deepEqual(bytesOf(root), before)
    })
  }
}
for (const rel of ['docs/設計.md', 'work/é/x']) {
  for (const [op, run] of CHARSET_OPS) {
    test(`P6c 名前の文字の集合（境界・${rel}・${op}）: 2 つ目以降の区切りの非 ASCII は通る`, (t) => {
      const { root, c } = reservedCtx(t)
      c.P = openLedger(c.url, path.join(root, 'state'), { stage: 'prd' })
      run(c, rel)
    })
  }
}

test('P7 copyIn の元（異常）: 段に結んだ手がかりの copyIn で、元が平らな A（段の A を含む）なら LedgerError', (t) => {
  const { root, L, A } = openAll(t)
  const P = L('prd')
  P.writeOwn('k.txt', 'k')
  assert.ok(existsSync(path.join(A('prd'), 'k.txt')), '前提: 段の A は平らな A/stages/prd')
  // 対照: 外の木は写せる。
  const src = path.join(root, 'src')
  mkdirSync(src)
  writeFileSync(path.join(src, 'f.txt'), 'f')
  P.copyIn(src, 'copied')
  assert.equal(readFileSync(path.join(A('prd'), 'copied', 'f.txt'), 'utf8'), 'f')
  const before = bytesOf(root)
  assert.throws(() => P.copyIn(A(), 'self'), isLE)
  assert.deepEqual(bytesOf(root), before)
})

test('P8 INV-2 の実行の側（正常）: 子プロセスの fixture が段に結んだ手がかりで全ての書き込みの操作（台帳・lock・置き場のファイル・写し・launcher・ヒント・結果・契約・workspace の控えと退避と展開・log・decide）を流しても、増えたファイルは自分の段の A・O と log.tsv・log.lock の外に無い', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  copyLedger(path.join(root, 'skills', 'ledger'))
  const f = writeFixture(path.join(root, 'skills', 'audit'), `const fs = await import('node:fs')
const p = await import('node:path')
const L = openLedger(import.meta.url, input.state, { stage: 'prd' })
L.init(input.frame)
L.save(L.load(() => []))
L.withLock(() => 1)
L.writeOwn('w.txt', 'w')
L.appendOwn('a.log', 'l')
L.linkOwn('w.txt', 'w2.txt')
L.copyIn(input.src, 'copied')
L.addHint('ヒント')
L.writeSnap('写し')
L.writeLauncher(input.cli, 'entry.mjs')
const rp = L.resultPath('C1', 'w1', 't')
fs.mkdirSync(p.dirname(rp), { recursive: true })
fs.writeFileSync(rp, '{}')
L.writeContract(input.file, input.findings)
const W = openWorkspace(import.meta.url, input.state, { stage: 'prd' })
W.put('doc/a.md', 'a', { token: 't1' })
W.put('doc/v.json', '{"a":1}', { token: 't1' })
W.backup('t1', ['doc/b.md'])
W.stash('s1', ['doc/a.md'])
W.view('doc/v.json')
L.log({ kind: 'mode', decision: 'd1', pointers: ['path:' + input.state] })
L.decide(L.load(() => []), { kind: 'mode', decision: 'd2' })
return true`)
  const src = path.join(root, 'src')
  mkdirSync(src)
  writeFileSync(path.join(src, 'f.txt'), 'f')
  const before = walkFiles(state)
  const r = runFixture(f, { state, frame: frame(), cli: path.join(root, 'cli', 'x-cli.mjs'), src, file: FILE, findings: validFindings() })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.result, { ok: true, out: true }, r.stdout)
  const added = [...walkFiles(state)].filter((p) => !before.has(p)).map((p) => p.split(path.sep).join('/'))
  assert.ok(added.includes('audit/stages/prd/ledger.json'), '段の台帳がある')
  assert.ok(added.includes(`out/audit/stages/prd/${FILE}`), '段の契約がある')
  const allowed = (p) => p.startsWith('audit/stages/prd/') || p.startsWith('out/audit/stages/prd/') || p === 'log.tsv' || p === 'log.lock'
  assert.deepEqual(added.filter((p) => !allowed(p)), [])
})

// ---------------- 巻き込まない ----------------

// 平ら・prd・spec の全ての置き場（A と O）に、台帳・ファイル・木・workspace の控え・契約を置く。
function populate(t, opts = {}) {
  const c = openAll(t, 'audit', opts)
  for (const stage of [undefined, 'prd', 'spec']) {
    const mark = stage ?? 'flat'
    const H = c.L(stage)
    H.init(frame({ mark }))
    H.writeOwn('keep/a.txt', mark)
    H.writeOwn('d/x.txt', mark)
    H.writeOwn('d/y/z.txt', mark)
    c.W(stage).put('w.md', mark, { token: 't1' })
    if (stage === undefined) H.writeContract('status-x.json', validAuditStatus())
    else H.writeContract(FILE, validFindings({ findings: [validFinding({ claim: `${mark} の指摘` })] }))
  }
  return c
}
// state からの相対 path が、操作した手がかり（平らか段）の A・O の中か。平らの A・O は stages の下を含まない。
const inArea = (rel, stage) => (stage === undefined
  ? (rel.startsWith('audit/') && !rel.startsWith('audit/stages/')) || (rel.startsWith('out/audit/') && !rel.startsWith('out/audit/stages/'))
  : rel.startsWith(`audit/stages/${stage}/`) || rel.startsWith(`out/audit/stages/${stage}/`))
const othersOf = (state, stage) => Object.fromEntries(Object.entries(bytesOf(state)).map(([k, v]) => [k.split(path.sep).join('/'), v]).filter(([k]) => !inArea(k, stage)))

const NO_SPILL = [
  ['N1', '契約の removeContract と同じ名前の書き直し', (c, stage) => {
    const H = c.L(stage)
    const [file, data] = stage === undefined ? ['status-x.json', validAuditStatus()] : [FILE, validFindings({ findings: [validFinding({ claim: '書き直した指摘' })] })]
    H.removeContract(file)
    H.writeContract(file, data)
  }],
  ['N2', 'removeOwn（中身のある木）', (c, stage) => c.L(stage).removeOwn('d')],
  ['N3', 'workspace の del', (c, stage) => c.W(stage).del('w.md', { token: 't1' })],
  ['N4', 'workspace の restore（控えのある token）', (c, stage) => c.W(stage).restore('t1')],
  ['N5', 'workspace の stash → unstash', (c, stage) => {
    const W = c.W(stage)
    W.stash('s1', ['keep/a.txt'])
    W.put('keep/a.txt', '変えた', { token: 't1' })
    W.unstash('s1', { token: 't1' })
  }],
  ['N6', '別の token の put（他の token の tx/ を消す）', (c, stage) => c.W(stage).put('b.md', 'b', { token: 't2' })],
]
for (const [id, what, op] of NO_SPILL) {
  for (const stage of [undefined, 'prd']) {
    test(`${id} 巻き込まない（${stage ?? '平ら'}の${what}）: 他の置き場（${stage === undefined ? 'A/stages/ と O/stages/ の下' : '平らな A・O と spec'}）のバイトが等しい`, (t) => {
      const c = populate(t)
      const before = othersOf(c.state, stage)
      // 前提: 他の置き場に、別の段の台帳・木・控え・契約が在る。
      const other = stage === undefined ? 'audit/stages/prd/' : 'audit/'
      assert.ok(Object.keys(before).some((k) => k.startsWith(`${other}d/`)), `前提: ${other}d/ の木が在る`)
      assert.ok(Object.keys(before).some((k) => k.startsWith(`${other}tx/t1/`)), `前提: ${other}tx/t1/ の控えが在る`)
      assert.ok(Object.keys(before).some((k) => k.startsWith('audit/stages/spec/')), '前提: spec の A が在る')
      assert.ok(Object.keys(before).includes(`out/audit/stages/spec/${FILE}`), '前提: spec の O が在る')
      op(c, stage)
      assert.deepEqual(othersOf(c.state, stage), before)
    })
  }
}

for (const [holder, taker] of [['prd', undefined], [undefined, 'prd']]) {
  test(`N7 巻き込まない（${holder ?? '平ら'}の手がかりが lock を持つ間に、${taker ?? '平ら'}の手がかりが withLock）: lock のファイルが別なので待たずに取れる`, (t) => {
    const c = openAll(t, 'goal', { lockWaitMs: 50, staleIsBusy: true })
    const H = c.L(holder)
    const T = c.L(taker)
    assert.equal(H.withLock(() => T.withLock(() => 'ok')), 'ok')
  })
}

// ---------------- 契約の置き場 ----------------

test('C1 契約の置き場（異常）: 平らな手がかりで指摘を書く／段に結んだ手がかりで status-x.json を書くと、どちらも LedgerError', (t) => {
  const { L, O } = openAll(t, 'audit')
  // 対照: 指摘は段で、status は平らで書ける。
  L('spec').writeContract(FILE, validFindings())
  L().writeContract('status-x.json', validAuditStatus())
  assert.ok(existsSync(path.join(O('spec'), FILE)))
  assert.ok(existsSync(path.join(O(), 'status-x.json')))
  assert.throws(() => L().writeContract(FILE, validFindings()), isLE, '平らな手がかりで指摘')
  assert.throws(() => L('spec').writeContract('status-y.json', validAuditStatus()), isLE, '段に結んだ手がかりで status')
  assert.ok(!existsSync(path.join(O(), FILE)))
  assert.ok(!existsSync(path.join(O('spec'), 'status-y.json')))
})

test('C2 契約の置き場（異常）: 段の種類を stage なしで読む・平らな種類を stage つきで読むと LedgerError', (t) => {
  const { state, L } = openAll(t, 'audit')
  const AF = kind('AUDIT_FINDINGS')
  L('prd').writeContract(FILE, validFindings())
  assert.throws(() => readContract(state, AF, { file: FILE }), isLE, 'readContract(AUDIT_FINDINGS, { file })')
  assert.throws(() => readContract(state, KIND.GOAL, { stage: 'prd' }), isLE, 'readContract(GOAL, { stage })')
  assert.throws(() => listContracts(state, AF), isLE, 'listContracts(AUDIT_FINDINGS)')
})

test('C3 契約の置き場（正常）: audit を prd と spec で開き同じ名前の指摘を違う中身で書くと、段ごとに別の値で読め、listContracts の prd は 1 件だけ', (t) => {
  const { state, L } = openAll(t, 'audit')
  const AF = kind('AUDIT_FINDINGS')
  // nameOf があるので、名前を決める欄（run・entry・round・hand・check）は変えず、claim と quote だけを変える。
  const prd = validFindings({ findings: [validFinding({ claim: 'prd の指摘', quote: 'prd の段で引いた十二字以上の文' })] })
  const spec = validFindings({ findings: [validFinding({ claim: 'spec の指摘', quote: 'spec の段で引いた十二字以上の文' })] })
  L('prd').writeContract(FILE, prd)
  L('spec').writeContract(FILE, spec)
  assert.deepEqual(readContract(state, AF, { file: FILE, stage: 'prd' }), prd)
  assert.deepEqual(readContract(state, AF, { file: FILE, stage: 'spec' }), spec)
  assert.deepEqual(listContracts(state, AF, { stage: 'prd' }), [{ file: FILE, data: prd }])
})

// 合成した項（登録簿の項の形。スキーマは照らさない）。値（path の形）は設計で決まらないので、受けるか拒むかだけを照らす。
const SYNTH = { kind: 'SYNTH', dir: 'synth', file: 'synth.json', schema: { type: 'object', fields: {} }, status: false }
const PLACEMENT = [
  ['欄なし・stage なし', SYNTH, undefined, true],
  ['欄なし・stage つき', SYNTH, 'prd', false],
  ["'staged'・stage なし", { ...SYNTH, place: 'staged' }, undefined, false],
  ["'staged'・stage つき", { ...SYNTH, place: 'staged' }, 'prd', true],
]
for (const [what, entry, stage, ok] of PLACEMENT) {
  test(`C4 placement（${what}）: ${ok ? '置き場を決める' : 'LedgerError'}`, () => {
    if (ok) assert.doesNotThrow(() => placement(entry, stage))
    else assert.throws(() => placement(entry, stage), isLE)
  })
}

test('C5 契約の置き場（境界）: 段の指摘を書いた後も、平らな listContracts(AUDIT_STATUS)・readContract(VERIFY_STATUS) は今と同じ結果', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const A = (stage) => openLedger(skillFile(root, 'audit'), state, stage === undefined ? {} : { stage })
  const V = (stage) => openLedger(skillFile(root, 'verify'), state, stage === undefined ? {} : { stage })
  A().writeContract('status-x.json', validAuditStatus())
  const audits = listContracts(state, KIND.AUDIT_STATUS)
  const verify = readContract(state, KIND.VERIFY_STATUS)
  assert.deepEqual(audits, [{ file: 'status-x.json', data: validAuditStatus() }])
  assert.equal(verify, null)
  A('prd').writeContract(FILE, validFindings())
  V('impl').writeContract('findings-1-1-1-4-full.json', validFindings({ check: 'full', method: 'machine', findings: [validFinding({ path: null, quote: '' })] }))
  assert.deepEqual(listContracts(state, KIND.AUDIT_STATUS), audits)
  assert.equal(readContract(state, KIND.VERIFY_STATUS), verify)
})
