// 判断ログ（references/api.md「判断ログ」）: log(entry) の入力の拒否、ポインタの 4 つの形の照合、打ち消しの規則、readLog の行の照合、
// log.lock による通し番号の直列。完了の条件 4 の「判断ログ」の拒否の全て。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { LedgerError, openLedger, readLog } from './api.mjs'
import { copyLedger, frame, isLedgerError, makeState, runFixtureAsync, skillFile, tmpRoot, validStatus, writeFixture } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5)
const logFile = (state) => path.join(state, 'log.tsv')
const readText = (state) => (existsSync(logFile(state)) ? readFileSync(logFile(state), 'utf8') : null)
// readLog の行の値の型（api.md「判断ログ」）: seq は数、pointers は文字列の配列、retracts・retracted_by は数か null、ほかは文字列。
function assertRowTypes(r) {
  assert.equal(typeof r.seq, 'number', `seq は数: ${JSON.stringify(r.seq)}`)
  assert.ok(Array.isArray(r.pointers) && r.pointers.length > 0 && r.pointers.every((x) => typeof x === 'string'), `pointers は文字列の配列: ${JSON.stringify(r.pointers)}`)
  for (const k of ['retracts', 'retracted_by']) assert.ok(r[k] === null || typeof r[k] === 'number', `${k} は数か null: ${JSON.stringify(r[k])}`)
  for (const k of ['at', 'skill', 'kind', 'decision']) assert.equal(typeof r[k], 'string', k)
}

function setup(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const as = (owner) => openLedger(skillFile(root, owner), state, { now: () => NOW })
  return { root, state, as }
}
const entry = (extra = {}) => ({ kind: 'mode', decision: 'create を選んだ', pointers: [], ...extra })

// ---------------- 正しい書き込み ----------------

test('log は seq を 1 から返し、log.tsv に 7 列の行を足す（skill は手がかりの持ち主、at は opts.now の時刻、retracts は空）', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const D = as('design')
  assert.equal(G.log(entry({ pointers: [`path:${state}`] })), 1)
  assert.equal(D.log(entry({ kind: 'answer', decision: 'Q1 に答えた', pointers: [`path:${state}`, `path:${path.dirname(state)}`] })), 2)
  const rows = readLog(state)
  assert.equal(rows.length, 2)
  rows.forEach(assertRowTypes)
  assert.deepEqual(rows.map((r) => [r.seq, r.skill, r.kind, r.decision, r.retracts, r.retracted_by]), [
    [1, 'goal', 'mode', 'create を選んだ', null, null],
    [2, 'design', 'answer', 'Q1 に答えた', null, null],
  ])
  assert.deepEqual(rows[1].pointers, [`path:${state}`, `path:${path.dirname(state)}`])
  for (const r of rows) assert.equal(Date.parse(r.at), NOW, `at は ISO 8601 で opts.now の時刻: ${r.at}`)
  const data = readText(state).split('\n').filter((l) => /^\d+\t/.test(l))
  assert.equal(data.length, 2)
  for (const l of data) assert.equal(l.split('\t').length, 7, `7 列: ${JSON.stringify(l)}`)
  assert.deepEqual(data[1].split('\t')[5].split(' '), [`path:${state}`, `path:${path.dirname(state)}`], 'pointers は空白で区切る')
  assert.equal(data[0].split('\t')[6], '', 'retract でない行の retracts は空')
})

test('log の kind は mode・answer・limit・dismiss のどれでもよく、decision はちょうど 200 字まで受ける', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  for (const kind of ['mode', 'answer', 'limit', 'dismiss']) G.log(entry({ kind, pointers: [`path:${state}`] }))
  G.log(entry({ decision: 'あ'.repeat(200), pointers: [`path:${state}`] }))
  assert.deepEqual(readLog(state).map((r) => r.kind), ['mode', 'answer', 'limit', 'dismiss', 'mode'])
})

// ---------------- ポインタ ----------------

function gitRepo(root) {
  const repo = path.join(root, 'repo')
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' })
  spawnSync('git', ['init', '-q', repo])
  const c = git('commit', '-q', '--allow-empty', '-m', 'x')
  assert.equal(c.status, 0, c.stderr)
  return { repo, sha: git('rev-parse', 'HEAD').stdout.trim() }
}

test('ポインタが解ける: id は自分の台帳と自分の契約ファイルの id の欄、path は在る path、commit は repo の commit', (t) => {
  const { root, state, as } = setup(t)
  const G = as('goal')
  G.init(frame({ items: [{ nested: { id: 'G1' } }] }))
  G.writeContract('status.json', validStatus())
  const { repo, sha } = gitRepo(root)
  assert.equal(G.log(entry({ pointers: ['id:G1'] })), 1, '台帳の入れ子の object の id')
  assert.equal(G.log(entry({ pointers: ['id:E1'] })), 2, '契約ファイルの出来事の id')
  assert.equal(G.log(entry({ pointers: [`path:${state}`] })), 3)
  assert.equal(G.log(entry({ pointers: [`commit:${sha}`, 'id:G1'], repo })), 4)
})

const BAD_ENTRIES = [
  ['entry に知らない鍵', (s) => entry({ pointers: [`path:${s.state}`], skill: 'goal' })],
  ['kind が retract', (s) => entry({ kind: 'retract', pointers: [`path:${s.state}`] })],
  ['kind が閉じた集合の外', (s) => entry({ kind: 'note', pointers: [`path:${s.state}`] })],
  ['decision が空', (s) => entry({ decision: '', pointers: [`path:${s.state}`] })],
  ['decision がタブを含む', (s) => entry({ decision: 'a\tb', pointers: [`path:${s.state}`] })],
  ['decision が改行を含む', (s) => entry({ decision: 'a\nb', pointers: [`path:${s.state}`] })],
  ['decision が 201 字', (s) => entry({ decision: 'あ'.repeat(201), pointers: [`path:${s.state}`] })],
  ['pointers が空の配列', () => entry({ pointers: [] })],
  ['pointers が配列でない', (s) => entry({ pointers: `path:${s.state}` })],
  ['pointers の要素が空白を含む', (s) => entry({ pointers: [`path:${s.state} x`] })],
  ['pointers の要素がタブを含む', (s) => entry({ pointers: [`path:${s.state}\tx`] })],
  ['log: のポインタ', () => entry({ pointers: ['log:1'] })],
  ['知らない形のポインタ', () => entry({ pointers: ['url:https://example.invalid'] })],
  ['解けない id（台帳にも契約ファイルにも無い）', () => entry({ pointers: ['id:G404'] })],
  ['他のスキルの台帳にだけある id', () => entry({ pointers: ['id:D9'] })],
  ['在らない path', (s) => entry({ pointers: [`path:${path.join(s.state, 'missing')}`] })],
  ['commit のポインタで repo が無い', (s) => entry({ pointers: [`commit:${s.sha}`] })],
  ['commit が repo に無い', (s) => entry({ pointers: [`commit:${'0'.repeat(40)}`], repo: s.repo })],
  ['commit が 40 桁の hex でない', (s) => entry({ pointers: [`commit:${s.sha.slice(0, 12)}`], repo: s.repo })],
  ['commit のポインタが無いのに repo がある', (s) => entry({ pointers: [`path:${s.state}`], repo: s.repo })],
  ['repo が絶対 path でない', (s) => entry({ pointers: [`commit:${s.sha}`], repo: 'repo' })],
  ['解けるポインタと解けないポインタが混ざる', (s) => entry({ pointers: [`path:${s.state}`, 'id:G404'] })],
]
for (const [what, make] of BAD_ENTRIES) {
  test(`log(entry) の拒否（${what}）: LedgerError で拒み、行を書かない`, (t) => {
    const { root, state, as } = setup(t)
    as('design').init(frame({ items: [{ id: 'D9' }] }))
    const G = as('goal')
    G.init(frame({ items: [{ id: 'G1' }] }))
    G.log(entry({ pointers: ['id:G1'] }))
    const { repo, sha } = gitRepo(root)
    const before = readText(state)
    assert.throws(() => G.log(make({ state, repo, sha })), isLE)
    assert.equal(readText(state), before)
  })
}

// ---------------- 打ち消し ----------------

test('retract は kind retract・retracts seq・decision reason・pointers log:<seq> の行を足し、readLog は打ち消された行に retracted_by を付けて行を消さない', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  G.log(entry({ pointers: [`path:${state}`] }))
  G.log(entry({ kind: 'limit', decision: '上限を 10 にした', pointers: [`path:${state}`] }))
  assert.equal(G.retract(1, '選び直した'), 3)
  const rows = readLog(state)
  assert.equal(rows.length, 3)
  rows.forEach(assertRowTypes)
  const r3 = rows[2]
  assert.deepEqual([r3.seq, r3.skill, r3.kind, r3.decision, r3.retracts], [3, 'goal', 'retract', '選び直した', 1])
  assert.deepEqual(r3.pointers, ['log:1'])
  assert.equal(rows[0].retracted_by, 3)
  assert.equal(rows[1].retracted_by, null)
})

const BAD_RETRACTS = [
  ['在らない seq', (G) => G.retract(9, 'x')],
  ['retract の行', (G) => G.retract(3, 'x')],
  ['既に打ち消した行', (G) => G.retract(1, 'x')],
  ['他の持ち主の行', (G) => G.retract(4, 'x')],
]
for (const [what, act] of BAD_RETRACTS) {
  test(`retract の拒否（${what}）: LedgerError で拒み、行を書かない`, (t) => {
    const { state, as } = setup(t)
    const G = as('goal')
    G.log(entry({ pointers: [`path:${state}`] }))
    G.log(entry({ pointers: [`path:${state}`] }))
    G.retract(1, '誤り')
    as('design').log(entry({ pointers: [`path:${state}`] }))
    const before = readText(state)
    assert.throws(() => act(G), isLE)
    assert.equal(readText(state), before)
  })
}

// ---------------- readLog の行の照合 ----------------

// API で 9 行の前置きの後に 3 行（A: mode・B: answer・R: A の打ち消し）を書き、1 つの行の列を崩す。拒む行の file の行番号が理由に載る
// （崩す行を 10 行目より後に置き、行番号の数字が理由の中の別の数字と偶然に合わないようにする）。
const A = 10
const B = 11
const R = 12
function corrupt(t, edit) {
  const { state, as } = setup(t)
  const G = as('goal')
  for (let i = 1; i < A; i++) G.log(entry({ decision: `前置き ${i}`, pointers: [`path:${state}`] }))
  G.log(entry({ pointers: [`path:${state}`] }))
  G.log(entry({ kind: 'answer', pointers: [`path:${state}`] }))
  assert.equal(G.retract(A, '誤り'), R)
  const lines = readText(state).split('\n')
  const at = (seq) => lines.findIndex((l) => l.split('\t')[0] === String(seq))
  const bad = edit(lines, at)
  writeFileSync(logFile(state), lines.join('\n'))
  return { state, badLine: bad + 1 }
}
const setCol = (lines, i, col, v) => { const c = lines[i].split('\t'); c[col] = v; lines[i] = c.join('\t'); return i }
const BAD_ROWS = [
  ['列が 6 つ', (L, at) => { const i = at(B); L[i] = L[i].split('\t').slice(0, 6).join('\t'); return i }],
  ['seq が欠ける（11 の代わりに 15）', (L, at) => setCol(L, at(B), 0, '15')],
  ['seq が 1 から始まらない', (L, at) => setCol(L, at(1), 0, '0')],
  ['at が ISO 8601 でない', (L, at) => setCol(L, at(B), 1, 'yesterday')],
  ['skill が持ち主の名前の形でない', (L, at) => setCol(L, at(B), 2, 'Goal')],
  ['kind が 5 つのどれでもない', (L, at) => setCol(L, at(B), 3, 'note')],
  ['decision が空', (L, at) => setCol(L, at(B), 4, '')],
  ['decision の先頭が式文字（=）で前置の引用符が無い', (L, at) => setCol(L, at(B), 4, '=SUM(A1:A9)')],
  ['decision の先頭が式文字（@）で前置の引用符が無い', (L, at) => setCol(L, at(B), 4, '@cmd')],
  ['pointers が空', (L, at) => setCol(L, at(B), 5, '')],
  ['pointers の要素が 4 つの形のどれでもない', (L, at) => setCol(L, at(B), 5, 'url:x')],
  ['retract でない行に retracts がある', (L, at) => setCol(L, at(B), 6, String(A))],
  ['retract の行に retracts が無い', (L, at) => setCol(L, at(R), 6, '')],
  ['retracts が自分か後の行を指す', (L, at) => setCol(L, at(R), 6, String(R))],
  ['retracts が在らない行を指す', (L, at) => setCol(L, at(R), 6, '99')],
  ['retract の行と打ち消された行の skill が違う', (L, at) => { setCol(L, at(A), 2, 'design'); return at(R) }],
  ['二重に打ち消す', (L, at) => {
    const i = at(R)
    const c = L[i].split('\t')
    L.splice(i + 1, 0, [String(R + 1), c[1], 'goal', 'retract', 'もう一度', `log:${A}`, String(A)].join('\t'))
    return i + 1
  }],
]
for (const [what, edit] of BAD_ROWS) {
  test(`readLog の行の照合（${what}）: 行の番号つきの LedgerError で拒む`, (t) => {
    const { state, badLine } = corrupt(t, edit)
    assert.throws(() => readLog(state), (e) => isLE(e) && e.message.includes(String(badLine)), `行 ${badLine}`)
  })
}

test('readLog: ポインタが今も解けるかは読むときに照らさない（書いた後に path が消えても読める）', (t) => {
  const { root, state, as } = setup(t)
  const gone = path.join(root, 'gone.txt')
  writeFileSync(gone, 'x')
  as('goal').log(entry({ pointers: [`path:${gone}`] }))
  spawnSync('rm', [gone])
  assert.equal(readLog(state).length, 1)
})

// ---------------- 式文字の無害化（#332） ----------------

for (const c of ['=', '+', '-', '@']) {
  test(`decision の先頭が ${c} なら ' を前置して書き、readLog も生のセルもその形で返す（表計算で式にならない）`, (t) => {
    const { state, as } = setup(t)
    const G = as('goal')
    const seq = G.log(entry({ decision: `${c}cmd|calc`, pointers: [`path:${state}`] }))
    assert.equal(readLog(state)[seq - 1].decision, `'${c}cmd|calc`)
    const cell = readText(state).split('\n')[seq - 1].split('\t')[4]
    assert.equal(cell, `'${c}cmd|calc`, '生のセルは引用符で始まる')
    assert.ok(!/^[=+\-@]/.test(cell))
  })
}

test('式文字が先頭でないとき・既に引用符で始まるときは前置しない', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  G.log(entry({ decision: 'a=b+c-d@e', pointers: [`path:${state}`] }))
  G.log(entry({ decision: "'=既に引用符", pointers: [`path:${state}`] }))
  G.log(entry({ decision: ' =先頭は空白', pointers: [`path:${state}`] }))
  assert.deepEqual(readLog(state).map((r) => r.decision), ['a=b+c-d@e', "'=既に引用符", ' =先頭は空白'])
})

test('200 字の線は前置を除いた本文で数える（式文字 + 199 字は書け、式文字 + 200 字は拒む）', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const seq = G.log(entry({ decision: `=${'あ'.repeat(199)}`, pointers: [`path:${state}`] }))
  assert.equal(readLog(state)[seq - 1].decision, `'=${'あ'.repeat(199)}`)
  assert.throws(() => G.log(entry({ decision: `=${'あ'.repeat(200)}`, pointers: [`path:${state}`] })), isLE)
})

test('retract の理由の先頭が式文字でも前置して書く', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  G.log(entry({ pointers: [`path:${state}`] }))
  const r = G.retract(1, '=HYPERLINK("x")')
  assert.equal(readLog(state)[r - 1].decision, `'=HYPERLINK("x")`)
})

// ---------------- decide（#332） ----------------

test('decide は出来事を台帳に載せて保存してから行を書く: 行の最初のポインタは id:<出来事の id> で、readLog と台帳の出来事が同じ判断を持つ', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const L = frame()
  G.init(L)
  const out = G.decide(L, { kind: 'mode', decision: 'mode=create を選んだ', pointers: [`path:${state}`] })
  assert.equal(out.event.id, 'E1')
  assert.deepEqual([out.event.stage, out.event.kind, out.event.text], ['decision', 'decision_mode', 'mode=create を選んだ'])
  assert.equal(out.seq, 1)
  const rows = readLog(state)
  assert.deepEqual(rows[0].pointers, ['id:E1', `path:${state}`])
  const saved = G.load(() => [])
  assert.deepEqual(saved.events.map((e) => e.id), ['E1'], '行が在るとき出来事は保存されている')
  const out2 = G.decide(L, { kind: 'answer', decision: 'Q1 に答えた' })
  assert.equal(out2.event.id, 'E2')
  assert.deepEqual(readLog(state)[1].pointers, ['id:E2'])
})

test('decide が拒まれたとき（kind・decision・知らない鍵）、出来事も行も残さない', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const L = frame()
  G.init(L)
  for (const bad of [{ kind: 'retract', decision: 'x' }, { kind: 'mode', decision: '' }, { kind: 'mode', decision: 'a\tb' }, { kind: 'mode', decision: 'x', pointers: 'path:/' }, { kind: 'mode', decision: 'x', extra: 1 }]) {
    assert.throws(() => G.decide(L, bad), isLE, JSON.stringify(bad))
  }
  assert.equal(L.events.length, 0, '拒まれた判断は出来事を足さない')
  assert.equal(readText(state), null)
  assert.equal(G.load(() => []).events.length, 0)
})

test('decide: 解けない id: のポインタや読めない log.tsv で拒まれるとき、呼び出し元が L に加えた変更も保存されない（出来事を保存する前に出る）', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const L = frame()
  G.init(L)
  L.pending = 'caller-change'
  assert.throws(() => G.decide(L, { kind: 'answer', decision: 'x', pointers: ['id:ZZ9'] }), isLE)
  assert.equal(L.events.length, 0)
  assert.equal(G.load(() => []).pending ?? null, null, '解けないポインタでは台帳が変わらない')
  writeFileSync(path.join(state, 'log.tsv'), '1\tnot-a-time\tgoal\tmode\t=cmd\tid:E1\t\n')
  assert.throws(() => G.decide(L, { kind: 'answer', decision: 'x' }), isLE)
  assert.equal(L.events.length, 0, '読めない log.tsv では出来事を足さない')
  assert.equal(G.load(() => []).pending ?? null, null)
  assert.equal(G.load(() => []).events.length, 0)
})

test('decide: 保存前の L の中の id（出来事の外の項）を id: のポインタに指せる', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const L = frame()
  G.init(L)
  L.queue = [{ id: 'Q7' }]
  G.decide(L, { kind: 'answer', decision: 'x', pointers: ['id:Q7'] })
  assert.deepEqual(readLog(state)[0].pointers, ['id:E1', 'id:Q7'])
})

test('decide の出来事の text は式文字を前置しない本文のまま（行だけ無害化する）', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const L = frame()
  G.init(L)
  const out = G.decide(L, { kind: 'answer', decision: '=1+1' })
  assert.equal(out.event.text, '=1+1')
  assert.equal(readLog(state)[0].decision, "'=1+1")
})

// ---------------- log.lock の直列 ----------------

test('判断ログは log.lock で直列にする: 2 つの兄弟の fixture を 3 体ずつ並べて 5 行ずつ書いても、seq は 1 から欠けず重ならない', async (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  copyLedger(path.join(root, 'skills', 'ledger'))
  const body = `const L = openLedger(import.meta.url, input.state)
const out = []
for (let i = 0; i < 5; i++) out.push(L.log({ kind: 'mode', decision: 'd' + i, pointers: ['path:' + input.state] }))
return out`
  const files = ['goal', 'design'].map((s) => writeFixture(path.join(root, 'skills', s), body))
  const runs = await Promise.all([...files, ...files, ...files].map((f) => runFixtureAsync(f, { state })))
  for (const r of runs) {
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.result && r.result.ok, true, r.stdout)
  }
  const seqs = runs.flatMap((r) => r.result.out).sort((a, b) => a - b)
  assert.deepEqual(seqs, Array.from({ length: 30 }, (_, i) => i + 1))
  assert.deepEqual(readLog(state).map((r) => r.seq), Array.from({ length: 30 }, (_, i) => i + 1))
  assert.deepEqual([...new Set(readLog(state).map((r) => r.skill))].sort(), ['design', 'goal'])
})

// ---------------- 段に結んだ手がかりの行（P1 の設計「段の置き場」の「判断ログ」。L1〜L6） ----------------

// 持ち主 owner を段 stage に結んで開く（stage が undefined なら平ら）。
const asStage = (root, state, owner, stage) => openLedger(skillFile(root, owner), state, stage === undefined ? { now: () => NOW } : { now: () => NOW, stage })
const col3 = (state) => readText(state).split('\n').filter(Boolean).map((l) => l.split('\t')[2])
const ISO_NOW = new Date(NOW).toISOString()

test('L1 段の判断ログ（正常）: 平らな audit と prd の audit の行は skill が audit、stage が null と prd。ファイルの 3 列目は audit と audit/prd', (t) => {
  const { root, state } = setup(t)
  asStage(root, state, 'audit').log(entry({ pointers: [`path:${state}`] }))
  asStage(root, state, 'audit', 'prd').log(entry({ pointers: [`path:${state}`] }))
  const rows = readLog(state)
  assert.deepEqual(rows.map((r) => ({ skill: r.skill, stage: r.stage })), [{ skill: 'audit', stage: null }, { skill: 'audit', stage: 'prd' }])
  assert.deepEqual(col3(state), ['audit', 'audit/prd'])
  for (const l of readText(state).split('\n').filter(Boolean)) assert.equal(l.split('\t').length, 7, '列の数は 7 のまま')
})

const RETRACT_ACROSS = [
  ['prd の手がかりが平らな行を', undefined, 'prd'],
  ['平らな手がかりが prd の行を', 'prd', undefined],
  ['spec の手がかりが prd の行を', 'prd', 'spec'],
]
for (const [what, writer, retracter] of RETRACT_ACROSS) {
  test(`L2 段の判断ログ（異常）: ${what} retract すると LedgerError で、行を足さない（同じ持ち主かつ同じ段だけが打ち消せる）`, (t) => {
    const { root, state } = setup(t)
    asStage(root, state, 'audit', writer).log(entry({ pointers: [`path:${state}`] }))
    const before = readText(state)
    assert.throws(() => asStage(root, state, 'audit', retracter).retract(1, '取り消す'), isLE)
    assert.equal(readText(state), before)
    // 対照: 同じ持ち主かつ同じ段の手がかりは打ち消せる。
    assert.equal(asStage(root, state, 'audit', writer).retract(1, '取り消す'), 2)
  })
}

test('L3 段の判断ログ（異常）: 3 列目が audit/prd の行を audit の名前で打ち消す行を手で足すと、readLog が LedgerError', (t) => {
  const { root, state } = setup(t)
  asStage(root, state, 'audit', 'prd').log(entry({ pointers: [`path:${state}`] }))
  assert.deepEqual(col3(state), ['audit/prd'], '前提: 段の行の 3 列目は audit/prd')
  assert.equal(readLog(state)[0].stage, 'prd')
  writeFileSync(logFile(state), `${readText(state)}${['2', ISO_NOW, 'audit', 'retract', '取り消す', 'log:1', '1'].join('\t')}\n`)
  assert.throws(() => readLog(state), isLE)
})

test('L4 段の判断ログ（異常）: 平らな手がかりの log に、prd の台帳にだけ在る出来事の id: を渡すと LedgerError（解けない）で行を書かない', (t) => {
  const { root, state } = setup(t)
  asStage(root, state, 'audit').init(frame())
  const P = asStage(root, state, 'audit', 'prd')
  P.init(frame({ items: [{ id: 'P9' }] }))
  assert.throws(() => asStage(root, state, 'audit').log(entry({ pointers: ['id:P9'] })), isLE)
  assert.equal(readText(state), null)
  // 対照: 書いた手がかり（prd）の台帳では解ける。
  assert.equal(P.log(entry({ pointers: ['id:P9'] })), 1)
})

test('L5 段の判断ログ（境界）: 今の形の行（3 列目に / が無い）は今と同じ値に stage: null が付いて読める', (t) => {
  const { state } = setup(t)
  writeFileSync(logFile(state), `${['1', ISO_NOW, 'goal', 'mode', 'create を選んだ', `path:${state}`, ''].join('\t')}\n`)
  assert.deepEqual(readLog(state), [{ seq: 1, at: ISO_NOW, skill: 'goal', stage: null, kind: 'mode', decision: 'create を選んだ', pointers: [`path:${state}`], retracts: null, retracted_by: null }])
})

for (const bad of ['audit/code', 'audit/', 'audit/prd/x']) {
  test(`L6 段の判断ログ（異常）: 3 列目が ${bad} の行は readLog が LedgerError`, (t) => {
    const { state } = setup(t)
    const row = (skill) => `${['1', ISO_NOW, skill, 'mode', 'd', `path:${state}`, ''].join('\t')}\n`
    // 対照: 段の id の付いた正しい形は読める。
    writeFileSync(logFile(state), row('audit/prd'))
    assert.equal(readLog(state)[0].stage, 'prd')
    writeFileSync(logFile(state), row(bad))
    assert.throws(() => readLog(state), isLE)
  })
}
