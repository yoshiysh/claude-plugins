// goal の --parts（依頼原文の分類）のテスト。Issue #415 の条件 6・7、照合役の指摘、判断の回答、契約 request.json。
// 期待値は設計から決める。拒む理由は文言の全体で縛らず、該当の id・引用・抜けた文字列を含むことを見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, REQUEST_ROLES, readContract } from '../../ledger/scripts/api.mjs'
import { PART_ROLES } from './goal-core.mjs'
import { cli, fakeAgent, kindsAll, put, putInState, setup } from './test-harness.mjs'

const sha = (b) => createHash('sha256').update(b).digest('hex')

// ---------------- 入力 ----------------

const BG = '今は担当者が毎月の売上を手で集計している。'
const OUT = '売上を月ごとに集計する関数を作ってほしい。'
const CON = '既存の出力ファイルの形は変えないこと。'
const INS = '作業は router を使って試走しながら進める。'
const part = (role, quote) => ({ role, quote })
const PARTS = [part('background', BG), part('outcome', OUT), part('constraint', CON), part('instruction', INS)]
const cites = (...quotes) => quotes.map((q) => ` 〔request: ${q}〕`).join('')
const G1 = `- G1: 月ごとの集計ができる${cites(OUT)}\n`
const D1 = `- D1: 出力の形を保つ${cites(CON)}\n`
const DECIDED = '試走を先に済ませると決めた'
const BASE = { request: `${[BG, OUT, CON, INS].join('\n')}\n`, parts: PARTS, goal: G1, constraints: D1, criteria: null, decisions: null, spec: null }

const NAMES = { request: 'request.md', parts: 'parts.json', goal: 'goal.md', constraints: 'constraints.md', criteria: 'criteria.md', decisions: 'decisions.md', spec: 'spec.md' }
// parts は配列なら { parts } の JSON にし、文字列ならそのまま書く。
const body = (k, v) => (k === 'parts' && v !== null && typeof v !== 'string' ? JSON.stringify({ parts: v }) : v)
const filesOf = (o) => Object.fromEntries(Object.entries({ ...BASE, ...o }).map(([k, v]) => [NAMES[k], body(k, v)]))
const env = (t, o = {}, opts = {}) => setup(t, { files: { 'material.md': null, ...filesOf(o) }, ...opts })
const rewrite = (s, o) => { for (const [k, v] of Object.entries(o)) if (v !== null) writeFileSync(s.p(NAMES[k]), body(k, v)) }

// ---------------- 検査 ----------------

const accepted = (r, what = '') => assert.equal(r.code, 0, `${what}: ${JSON.stringify(r)}`)
const reasonOf = (r) => [r.error, ...(r.problems ?? [])].join('\n')
// 拒否の理由がその拒否のものか。知らない引数としての拒否は数えない。
function denied(r, mentions) {
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.ok, false)
  const reason = reasonOf(r)
  assert.doesNotMatch(reason, /受けない引数/)
  for (const m of mentions) assert.ok(m instanceof RegExp ? m.test(reason) : reason.includes(m), `理由に ${m} が無い: ${reason}`)
}
function nothingLeft(s) {
  assert.equal(cli('status', '--state', s.state).code, 2, '台帳が残っている')
  assert.equal(readContract(s.state, KIND.GOAL_STATUS), null)
  assert.equal(readContract(s.state, KIND.GOAL), null)
  assert.equal(readContract(s.state, KIND.GOAL_REQUEST), null)
}
// bad を拒み、何も残さず、同じ stateDir で bad だけを good（既定は BASE）に戻すと受ける。
function refusesOnly(t, { bad, good = {}, mentions }) {
  const s = env(t, { ...good, ...bad }, { init: false })
  denied(cli(...s.initArgv), mentions)
  nothingLeft(s)
  rewrite(s, { ...BASE, ...good })
  accepted(cli(...s.initArgv), 'bad だけを直した入力')
}

// ---------------- 条件 6: 形の誤りと未分類 ----------------

const second = (p) => PARTS.map((x, i) => (i === 1 ? p : x))
const AT2 = /\bP2\b|parts\[1\]/
for (const [name, parts, mentions] of [
  ['JSON でない', '{ "parts": [', [/JSON/]],
  ['全体が配列', JSON.stringify(PARTS), [/parts/]],
  ['parts が無い', '{}', [/parts/]],
  ['parts が配列でない', '{ "parts": {} }', [/parts/]],
  ['parts が空', [], [/parts/]],
  ['全体に知らない欄がある', JSON.stringify({ parts: PARTS, memo: 1 }), ['memo']],
  ['まとまりが object でない', second(OUT), [AT2]],
  ['まとまりに知らない欄がある', second({ ...PARTS[1], start: 0 }), [AT2, 'start']],
  ['role が無い', second({ quote: OUT }), [AT2]],
  ['role が null', second(part(null, OUT)), [AT2]],
  ['role が 4 値の外', second(part('goal', OUT)), [AT2]],
  ['quote が無い', second({ role: 'outcome' }), [AT2]],
  ['quote が文字列でない', second(part('outcome', [OUT])), [AT2]],
  ['quote が空', second(part('outcome', '')), [AT2]],
  ['quote が空白だけ', second(part('outcome', ' \n ')), [AT2]],
]) test(`条件 6 形の誤り・未分類: ${name}`, (t) => refusesOnly(t, { bad: { parts }, mentions }))

// ---------------- 条件 6: 原文の抜け ----------------

for (const [name, bad, mentions] of [
  ['先頭', { parts: PARTS.slice(1) }, [BG]],
  ['中', { parts: [PARTS[0], PARTS[1], PARTS[3]] }, [CON]],
  ['末尾', { parts: PARTS.slice(0, 3) }, [INS]],
  ['まとまりの引用が文の途中で終わる', { parts: second(part('outcome', '売上を月ごとに集計する関数')) }, ['を作ってほしい。']],
  ['まとまりの間の 1 文字', { request: `${BG}\n${OUT}※\n${CON}\n${INS}\n` }, ['※']],
]) test(`条件 6 原文の抜け: ${name}`, (t) => refusesOnly(t, { bad, mentions }))

// ---------------- 条件 6: 引用のずれ ----------------

const JOINED = [PARTS[0], part('outcome', `${OUT}\n${CON}`), PARTS[3]]
const joinedBy = (sep) => JOINED.map((p, i) => (i === 1 ? part('outcome', `${OUT}${sep}${CON}`) : p))
for (const [name, bad, mentions, good] of [
  ['原文に無い', { parts: second(part('outcome', '売上を週ごとに集計する関数を作ってほしい。')) }, [/\bP2\b/, '売上を週ごとに集計する関数を作ってほしい。']],
  ['順が違う', { parts: [PARTS[0], PARTS[2], PARTS[1], PARTS[3]] }, [/\bP3\b/, OUT]],
  ['重なる', { parts: [PARTS[0], PARTS[1], part('constraint', `作ってほしい。\n${CON}`), PARTS[3]] }, [/\bP3\b/]],
  ['同じ文を原文より多く挙げる', { parts: [PARTS[0], PARTS[1], PARTS[1], PARTS[2], PARTS[3]] }, [/\bP3\b/, OUT]],
  ['引用の中の改行を空白に変える', { parts: joinedBy(' ') }, [/\bP2\b/], { parts: joinedBy('\n') }],
  ['CRLF の原文を LF で引く', { parts: joinedBy('\n') }, [/\bP2\b/], { request: `${[BG, OUT, CON, INS].join('\r\n')}\r\n`, parts: joinedBy('\r\n') }],
]) test(`条件 6 引用のずれ: ${name}`, (t) => refusesOnly(t, { bad, mentions, good }))

test('条件 6 引用のずれ: 理由が、原文に無い引用と、位置が後ろに無い引用を書き分ける', (t) => {
  // どちらも P2 が BG を引く。片方の原文には BG が無く、もう片方では P1 の前にある。
  const parts = [PARTS[1], PARTS[0]]
  const about = (request) => {
    const s = env(t, { request, parts, constraints: null }, { init: false })
    const r = cli(...s.initArgv)
    denied(r, [/\bP2\b/, BG])
    return r.problems.filter((p) => /\bP2\b/.test(p)).join('\n')
  }
  assert.notEqual(about(`${OUT}\n`), about(`${BG}\n${OUT}\n`))
})

// ---------------- 条件 6: 原文にない項目の追加（条件 7 の拒否を含む） ----------------

const G2 = (...c) => `${G1}- G2: もう 1 つの目標${c.join('')}\n`
const AC = (...c) => `- AC1: 月ごとの売上が出る${c.join('')}\n`
const decided = ` 〔decisions: ${DECIDED}〕`
for (const [name, bad, mentions, good] of [
  ['条件 6 項目の追加: 背景だけを引く目標', { goal: G2(cites(BG)) }, ['G2', BG]],
  ['条件 6 項目の追加: 背景だけを引く基準', { criteria: AC(cites(BG)) }, ['AC1', BG], { criteria: AC(cites(OUT)) }],
  ['条件 6 項目の追加: 背景だけを引く制約', { constraints: `${D1}- D2: 手の集計を残す${cites(BG)}\n` }, ['D2', BG]],
  ['条件 6 項目の追加: 成果と制約のまとまりをまたぐ引用（まとまりごとに分ければ受ける）', { goal: `- G1: 集計する${cites(`${OUT} ${CON}`)}\n` }, ['G1', /まとまりごと|分け/], { goal: `- G1: 集計する${cites(OUT, CON)}\n` }],
  ['条件 6 項目の追加: 成果と背景のまとまりをまたぐ引用', { goal: `- G1: 集計する${cites(`集計している。 ${OUT}`)}\n` }, ['G1']],
  ['条件 7: 実行指示だけを引く目標', { goal: G2(cites(INS)) }, ['G2', INS]],
  ['条件 7: 実行指示だけを引く基準', { criteria: AC(cites(INS)) }, ['AC1', INS], { criteria: AC(cites(OUT)) }],
  ['条件 7: 実行指示だけを引く制約', { constraints: `${D1}- D2: 試走する${cites(INS)}\n` }, ['D2', INS]],
  ['条件 7: 成果と実行指示を並べて引く目標', { goal: `- G1: 集計する${cites(OUT, INS)}\n` }, ['G1', INS]],
  ['条件 7: 実行指示の引用に決定の記録の引用を混ぜた目標', { goal: G2(cites(INS), decided) }, ['G2', INS], { decisions: `- ${DECIDED}\n`, goal: G2(decided) }],
  ['条件 7: 成果・実行指示・決定の記録を並べた目標', { goal: `- G1: 集計する${cites(OUT, INS)}${decided}\n` }, ['G1', INS], { decisions: `- ${DECIDED}\n`, goal: `- G1: 集計する${cites(OUT)}${decided}\n` }],
]) test(name, (t) => refusesOnly(t, { bad, mentions, good }))

// ---------------- 条件 6: 対応漏れ ----------------

const OUT2 = '集計の結果は一覧の画面にも表示してほしい。'
const TWO = { request: `${[BG, OUT, OUT2, CON, INS].join('\n')}\n`, parts: [PARTS[0], PARTS[1], part('outcome', OUT2), PARTS[2], PARTS[3]] }
const symptom = (q) => `  - symptom: 月ごとの値が出ない${cites(q)}\n`
for (const [name, bad, mentions, good] of [
  ['成果をどの項目も引かない', { goal: `- G1: 形を保つ${cites(CON)}\n` }, [/\bP2\b/]],
  ['2 つ目の成果をどの項目も引かない', { goal: G1 }, [/\bP3\b/], { ...TWO, goal: G2(cites(OUT2)) }],
  ['成果を制約だけが引く', { goal: `- G1: 形を保つ${cites(CON)}\n`, constraints: `${D1}- D2: 集計する${cites(OUT)}\n` }, [/\bP2\b/]],
  ['成果を基準の欄だけが引く', { goal: `- G1: 形を保つ${cites(CON)}\n` }, [/\bP2\b/], { criteria: `${AC(cites(CON))}${symptom(OUT)}` }],
  ['制約をどの項目も引かない', { constraints: `- D1: 集計だけをする${cites(OUT)}\n` }, [/\bP3\b/]],
  ['制約を目標だけが引く', { goal: G2(cites(CON)), constraints: `- D1: 集計だけをする${cites(OUT)}\n` }, [/\bP3\b/]],
]) test(`条件 6 対応漏れ: ${name}`, (t) => refusesOnly(t, { bad, mentions, good }))

// ---------------- 条件 6: 受ける入力と境目 ----------------

for (const [name, o] of [
  ['成果を基準だけが引く', { goal: `- G1: 形を保つ${cites(CON)}\n`, criteria: AC(cites(OUT)) }],
  ['制約を基準だけが引く', { constraints: null, criteria: AC(cites(CON)) }],
  ['まとまりの一部を 12 字以上で引く', { goal: `- G1: 集計する${cites('売上を月ごとに集計する関数')}\n` }],
  ['基準の欄が背景を引く', { criteria: `${AC(cites(OUT))}${symptom(BG)}` }],
  ['決定の記録だけを引く項目', { decisions: `- ${DECIDED}\n`, constraints: `${D1}- D2: 試走する${decided}\n` }],
  ['仕様だけを引く項目', { spec: '# 仕様\n\n- R1: 月の区切りは暦の月とする\n', constraints: `${D1}- D2: 暦の月 〔spec: 月の区切りは暦の月とする〕\n` }],
  ['まとまりの間に空白が無い', { request: [BG, OUT, CON, INS].join('') }],
  ['先頭・末尾・間に空白と空行がある', { request: `\n \n  ${BG}\n\n\t${OUT}   ${CON}\n　\n${INS} \n\n` }],
  ['引用の前後の空白を無視する', { parts: PARTS.map((p) => part(p.role, `\n ${p.quote} \n`)) }],
  ['1 文を成果と制約に割る', {
    request: '売上を月ごとに集計する関数を作るが、出力の形は変えない。\n', parts: [part('outcome', '売上を月ごとに集計する関数を作るが、'), part('constraint', '出力の形は変えない。')],
    goal: `- G1: 集計する${cites('売上を月ごとに集計する関数を作るが、')}\n`, constraints: `- D1: 形を保つ${cites('出力の形は変えない。')}\n`,
  }],
  ['同じ文が背景と成果にある', { request: `${[OUT, CON, OUT].join('\n')}\n`, parts: [part('background', OUT), PARTS[2], PARTS[1]] }],
  ['同じ文の成果 2 つを 1 つの引用が受け止める', { request: `${[OUT, CON, OUT].join('\n')}\n`, parts: [PARTS[1], PARTS[2], PARTS[1]] }],
  ['〔〕 を含む行を括弧の所で割って引く', {
    request: `売上を月ごとに集計する関数〔集計用〕を作って一覧の表で返してほしい。\n${CON}\n`, parts: [part('outcome', '売上を月ごとに集計する関数〔集計用〕を作って一覧の表で返してほしい。'), PARTS[2]],
    goal: `- G1: 集計する${cites('売上を月ごとに集計する関数', 'を作って一覧の表で返してほしい。')}\n`,
  }],
]) test(`条件 6 受ける入力: ${name}`, (t) => {
  const s = env(t, o)
  accepted(s.r)
  assert.ok(readContract(s.state, KIND.GOAL_STATUS))
})

const SHORT = '高速化する。'
const SHORT_BG = '今は遅い。'
const SHORTS = {
  request: `${SHORT_BG}${SHORT}${CON}\n`, parts: [part('background', SHORT_BG), part('outcome', SHORT), PARTS[2]],
  goal: `- G1: 速くする${cites(SHORT)}\n`, criteria: `- AC1: 速い${cites(SHORT)}\n  - symptom: 遅い${cites(SHORT_BG)}\n`,
}
test('条件 6 短いまとまり: 行の途中の 12 字未満のまとまりは、全体の引用を項目・基準の欄・照合役から受け、一部の引用は拒む', async (t) => {
  refusesOnly(t, { good: SHORTS, bad: { goal: `- G1: 速くする${cites('高速化')}\n` }, mentions: ['G1', '高速化'] })
  // 受けるのは --parts があるから（渡さなければ今の規則で拒む）。
  const without = env(t, { ...SHORTS, parts: null })
  denied(without.r, ['G1', SHORT])

  const s = env(t, SHORTS)
  accepted(s.r)
  const log = []
  const { stop } = await s.drive(fakeAgent((q) => ({
    outcomes: [{ outcome: '速くなる', quotes: [{ source: 'request', quote: SHORT }], items: ['G1'] }, { outcome: '形を保つ', quotes: [{ source: 'request', quote: CON }], items: ['D1'] }],
    kinds: kindsAll(q, 'repro'),
  }), { log }))
  assert.deepEqual(log[0].submits.map((x) => x.ok), [true], JSON.stringify(log[0].submits))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
})

test('既知の制約: 行番号のある依頼文は、行の中の引用を受け、行をまたぐ引用を拒む', (t) => {
  const lines = '1| 多言語で書かれた資料を読み取る\n2| 読み取った結果を日本語で返す'
  refusesOnly(t, {
    good: { request: lines, parts: [part('outcome', lines)], constraints: null, goal: `- G1: 読む${cites('多言語で書かれた資料を読み取る', '読み取った結果を日本語で返す')}\n` },
    bad: { goal: `- G1: 読む${cites('資料を読み取る 読み取った結果を日本語で返す')}\n` },
    mentions: ['G1'],
  })
})

test('init: 読めない parts と stateDir の中の parts を拒み、台帳を作らない', (t) => {
  const s = env(t, {}, { init: false })
  const using = (f) => cli(...s.initArgv.map((x) => (x === s.p('parts.json') ? f : x)))
  const none = path.join(s.dir, 'none.json')
  const missing = using(none)
  denied(missing, [])
  assert.deepEqual([missing.stop, missing.cause, missing.missing], ['blocked', 'input', [none]])
  const inside = putInState(s.state, 'inputs/parts.json', JSON.stringify({ parts: PARTS }))
  const refused = using(inside)
  denied(refused, [])
  assert.deepEqual(refused.inside, [inside])
  accepted(cli(...s.initArgv))
})

// ---------------- 照合役 ----------------

const quote = (...qs) => qs.map((q) => ({ source: 'request', quote: q }))
const MET = [{ outcome: '月ごとの集計', quotes: quote(OUT), items: ['G1'] }, { outcome: '形を保つ', quotes: quote(CON), items: ['D1'] }]
const FROM_BG = { outcome: '手作業の集計をなくす', quotes: quote(BG), items: [] }
const FROM_INS = { outcome: '試走ができる', quotes: quote(INS), items: ['G1'] }
const GAP = { outcome: '関数の使い方を書く', quotes: quote(OUT), items: [] }
const checker = (extra = [], opts) => fakeAgent((q) => ({ outcomes: [...MET, ...extra], kinds: kindsAll(q) }), opts)
const idOf = (stop, x) => {
  const found = (stop.questions ?? []).filter((q) => q.text.includes(x.outcome))
  assert.equal(found.length, 1, `「${x.outcome}」の問いが 1 件でない: ${JSON.stringify(stop)}`)
  assert.match(found[0].id, /^O\d+$/)
  return found[0].id
}
const open = (stop) => stop.questions.map((q) => q.id).sort()
async function asked(t, extra, o = {}) {
  const s = env(t, o)
  accepted(s.r)
  const { stop } = await s.drive(checker(extra))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  return { s, stop }
}
const answer = (s, id, flag, value) => cli('answer', '--state', s.state, '--id', id, flag, typeof value === 'string' ? value : JSON.stringify(value))
const next = (s) => cli('next', '--state', s.state)
const requestOf = (s) => readContract(s.state, KIND.GOAL_REQUEST)

test('条件 7・契約: 実行指示を含む依頼が確定し、goal.json のどの項目も実行指示の範囲を引かない。request.json は分類の全体を持つ', async (t) => {
  const s = env(t, { criteria: `${AC(cites(OUT))}${symptom(BG)}` })
  accepted(s.r)
  const { stop } = await s.drive(fakeAgent((q) => ({ outcomes: MET, kinds: kindsAll(q, 'repro') })))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const g = readContract(s.state, KIND.GOAL)
  const r = requestOf(s)
  assert.equal(r.goal_version, g.version)
  assert.deepEqual(r.parts.map(({ id, role, quote: q }) => [id, role, q]), PARTS.map((p, i) => [`P${i + 1}`, p.role, p.quote]))
  assert.deepEqual(r.judged, [])
  const ins = r.parts[3]
  const quoted = [...g.goal, ...g.criteria, ...g.criteria.map((c) => c.symptom), ...g.constraints].flatMap((x) => x.cites).filter((c) => c.source === 'request')
  assert.ok(quoted.length >= 4)
  for (const c of quoted) {
    const at = r.text.indexOf(c.quote)
    assert.ok(at >= 0 && (at + c.quote.length <= ins.start || at >= ins.end), `実行指示の範囲を引く: ${c.quote}`)
  }
})

test('照合役の入力: --parts があれば query に parts（id・role・quote）と 4 つの role の意味が載り、手引きが role_meanings を指す', async (t) => {
  const s = env(t)
  accepted(s.r)
  const log = []
  await s.drive(checker([], { log }))
  const q = log[0].inputs
  assert.deepEqual(q.parts, PARTS.map((p, i) => ({ id: `P${i + 1}`, role: p.role, quote: p.quote })))
  assert.deepEqual(q.role_meanings.map((m) => m.role).sort(), ['background', 'constraint', 'instruction', 'outcome'])
  for (const m of q.role_meanings) {
    assert.deepEqual(Object.keys(m).sort(), ['means', 'role'])
    assert.ok(typeof m.means === 'string' && m.means.trim())
  }
  assert.ok(log[0].prompt.includes('role_meanings'))
})

for (const [name, found, id, role] of [
  ['背景に紛れた要求', FROM_BG, 'P1', /background|背景/],
  ['背景に紛れた要求（items が空でない）', { ...FROM_BG, items: ['G1'] }, 'P1', /background|背景/],
  ['実行指示への誤分類（items が空でない）', FROM_INS, 'P4', /instruction|実行指示/],
  ['背景と実行指示だけを引く成果', { ...FROM_BG, quotes: quote(BG, INS), items: ['G1'] }, 'P4', /instruction|実行指示/],
]) test(`照合役の指摘: ${name}が O<n> に出て、goal を確定させない`, async (t) => {
  const { s, stop } = await asked(t, [found])
  const oid = idOf(stop, found)
  assert.deepEqual(open(stop), [oid])
  const { text } = stop.questions[0]
  assert.ok(text.includes(id) && role.test(text), text)
  assert.ok(!text.includes(`--id ${oid} --text`), `--text で答える案内がある: ${text}`)
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet, [{ id: oid, outcome: found.outcome, quotes: found.quotes }])
})

const REPEATED = { request: `${[OUT, CON, OUT].join('\n')}\n`, parts: [part('background', OUT), PARTS[2], PARTS[1]] }
for (const [name, found, o = {}] of [
  ['背景と成果の引用を並べた成果', { ...FROM_BG, quotes: quote(BG, OUT), items: ['G1'] }],
  ['背景と決定の記録の引用を並べた成果', { ...FROM_BG, quotes: [...quote(BG), { source: 'decisions', quote: DECIDED }], items: ['G1'] }, { decisions: `- ${DECIDED}\n` }],
  ['背景と成果の両方に出現する引用の成果', { ...FROM_BG, quotes: quote(OUT), items: ['G1'] }, REPEATED],
]) test(`照合役の指摘に数えない: ${name}`, async (t) => {
  const s = env(t, o)
  accepted(s.r)
  const { stop } = await s.drive(checker([found]))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
})

const LINES = '1| 多言語で書かれた資料を読み取る\n2| 読み取った結果を日本語で返す'
for (const [name, bad, o, good] of [
  ['まとまりをまたぐ', `${OUT} ${CON}`, {}, MET],
  ['まとまりの位置へ戻せない（出現 0 件）', '資料を読み取る 読み取った結果を日本語で返す', { request: LINES, parts: [part('outcome', LINES)], constraints: null, goal: `- G1: 読む${cites('多言語で書かれた資料を読み取る')}\n` }, [{ outcome: '読む', quotes: quote('多言語で書かれた資料を読み取る'), items: ['G1'] }]],
]) test(`照合役の提出: ${name}引用を理由つきで拒み、直した提出を受ける`, async (t) => {
  const s = env(t, o)
  accepted(s.r)
  const log = []
  const { stop } = await s.drive(fakeAgent((q, { attempt }) => ({ outcomes: attempt === 1 ? [{ ...good[0], quotes: quote(bad) }, ...good.slice(1)] : good, kinds: kindsAll(q) }), { log }))
  assert.deepEqual(log[0].submits.map((x) => x.ok), [false, true], JSON.stringify(log[0].submits))
  assert.match(log[0].submits[0].problems.join('\n'), /outcomes\[0\]/)
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
})

test('照合役の指摘を採る: parts と goal の両方を直した next で照合を 1 回やり直し、直した分類で確定する', async (t) => {
  const { s } = await asked(t, [FROM_BG])
  const parts = PARTS.map((p, i) => (i === 0 ? part('outcome', BG) : p))
  rewrite(s, { parts, goal: G2(cites(BG)) })
  const { stop, steps } = await s.drive(checker([{ ...FROM_BG, items: ['G2'] }]))
  assert.equal(steps.length, 1)
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(requestOf(s).parts.map((p) => p.role), ['outcome', 'outcome', 'constraint', 'instruction'])
  assert.equal(requestOf(s).goal_version, stop.version)
})

// ---------------- 判断の回答 ----------------

const J = { chosen: '背景のまま扱う', rejected: ['成果に加える'], grounds: ['利用者が今回は要らないと言った'], assumptions: ['手の集計は当面続く'], impact: '手の集計が残る' }

test('--judgment: 除外からの成果 1 件だけに効き、照合をやり直さず、全て答えると判断を添えて complete になる', async (t) => {
  const { s, stop } = await asked(t, [FROM_BG, FROM_INS])
  const [bg, ins] = [idOf(stop, FROM_BG), idOf(stop, FROM_INS)]
  const judged = [{ id: bg, outcome: FROM_BG.outcome, quotes: FROM_BG.quotes, parts: ['P1'], judgment: J }]
  accepted(answer(s, bg, '--judgment', J))
  const one = next(s)
  assert.equal(one.stop, 'needs_input', JSON.stringify(one))
  assert.deepEqual(open(one), [ins])
  assert.deepEqual(requestOf(s).judged, judged)
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet.map((u) => u.id), [ins])

  denied(answer(s, bg, '--text', '手の集計もなくす'), [bg])
  const J2 = { ...J, chosen: '実行指示のまま扱う' }
  accepted(answer(s, ins, '--judgment', J2))
  const all = next(s)
  assert.equal(all.stop, 'complete', JSON.stringify(all))
  const both = [...judged, { id: ins, outcome: FROM_INS.outcome, quotes: FROM_INS.quotes, parts: ['P4'], judgment: J2 }]
  assert.deepEqual(all.judged, both)
  assert.match(all.reasons.join(' '), /2\s*件/)
  assert.deepEqual(requestOf(s).judged, both)
  const g = readContract(s.state, KIND.GOAL)
  assert.deepEqual([g.unmet, g.decisions, g.constraints.map((c) => c.id)], [[], [], ['D1']], '判断は利用者の回答として決定の記録・制約に入らない')
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).calls.length, 1, '照合をやり直した')
})

test('--judgment: 5 つの欄は全て必須で、形が違うか知らない欄があれば拒み、問いを残す', async (t) => {
  const { s, stop } = await asked(t, [FROM_BG])
  const id = idOf(stop, FROM_BG)
  const without = (k) => Object.fromEntries(Object.entries(J).filter(([x]) => x !== k))
  for (const [raw, mention] of [
    ...Object.keys(J).map((k) => [without(k), k]),
    [{ ...J, chosen: '' }, 'chosen'], [{ ...J, chosen: ['x'] }, 'chosen'], [{ ...J, impact: '' }, 'impact'], [{ ...J, impact: ['x'] }, 'impact'],
    ...['rejected', 'grounds', 'assumptions'].flatMap((k) => [[], [''], 'x'].map((v) => [{ ...J, [k]: v }, k])),
    [{ ...J, step: 'judgment' }, 'step'], ['{', /JSON/], ['[]', /object|judgment/],
  ]) {
    denied(answer(s, id, '--judgment', raw), [mention])
    assert.deepEqual(open(next(s)), [id], JSON.stringify(raw))
    assert.deepEqual(requestOf(s).judged, [])
  }
  accepted(answer(s, id, '--judgment', J))
  assert.equal(next(s).stop, 'complete')
})

test('--judgment: O<n> 以外の id と、--text・--file との同時指定を拒み、台帳を変えない', async (t) => {
  const { s, stop } = await asked(t, [FROM_BG])
  const id = idOf(stop, FROM_BG)
  const before = requestOf(s)
  const judging = (target, ...rest) => cli('answer', '--state', s.state, '--id', target, '--judgment', JSON.stringify(J), ...rest)
  for (const [target, rest, mentions] of [
    ['goal', [], ['--judgment', 'goal']],
    ['attempts:goal', [], ['--judgment', 'attempts:goal']],
    [id, ['--text', '手の集計は残す'], ['--judgment', '--text']],
    [id, ['--file', put(s.dir, 'answer.md', '手の集計は残す')], ['--judgment', '--file']],
  ]) {
    denied(judging(target, ...rest), mentions)
    // 受けた回答は契約を取り下げるので、next の前にも契約が残っていることを見る。
    assert.deepEqual(requestOf(s), before)
    assert.deepEqual(open(next(s)), [id])
    assert.deepEqual(requestOf(s), before)
  }
  // 拒んだ理由は組み合わせだけにある。
  accepted(judging(id))
})

test('除外からの成果の --text を直し方つきで拒み、受け止める項目の無いほかの O<n> の --judgment を拒む', async (t) => {
  const { s, stop } = await asked(t, [FROM_BG, GAP])
  const [bg, gap] = [idOf(stop, FROM_BG), idOf(stop, GAP)]
  denied(answer(s, bg, '--text', '手の集計もなくす'), [bg, /parts/, /--judgment/])
  denied(answer(s, gap, '--judgment', J), [gap])
  const same = next(s)
  assert.deepEqual(open(same), [bg, gap].sort())
  assert.deepEqual(requestOf(s).judged, [])
  accepted(answer(s, gap, '--text', '使い方は書かないと決めた'))
})

test('--text の回答の照合を待つ間は --judgment を拒んで next を促し、やり直した照合では前の判断を持ち越さない', async (t) => {
  const { s, stop } = await asked(t, [FROM_BG, FROM_INS, GAP])
  accepted(answer(s, idOf(stop, FROM_BG), '--judgment', J))
  accepted(answer(s, idOf(stop, GAP), '--text', '使い方は書かないと決めた'))
  denied(answer(s, idOf(stop, FROM_INS), '--judgment', J), [/\bnext\b/])

  const again = await s.drive(checker([FROM_BG]))
  assert.equal(again.steps.length, 1)
  assert.equal(again.stop.stop, 'needs_input', JSON.stringify(again.stop))
  assert.deepEqual(requestOf(s).judged, [])
  accepted(answer(s, idOf(again.stop, FROM_BG), '--judgment', J))
  assert.equal(next(s).stop, 'complete')
})

// ---------------- 契約と、照らし直し ----------------

const EMOJI = '📈 売上を月ごとに集計する関数を作ってほしい。'
for (const [name, text, quotes] of [
  ['先頭と末尾の空行・空白', `\n\n  ${OUT}\n \n${CON}  \n\n`, [OUT, CON]],
  ['CRLF とまとまりの中の改行', `${OUT}\r\n${CON}\r\n${BG}\r\n`, [OUT, `${CON}\r\n${BG}`]],
  ['BMP の外の文字と末尾の改行なし', `${EMOJI}${CON}`, [EMOJI, CON]],
  ['同じ文の繰り返し', `${OUT}\n${CON}\n${OUT}\n${CON}\n`, [OUT, CON, OUT, CON]],
]) test(`契約 request.json: 原文をバイトの単位で復元でき、位置が原文の引用と合う: ${name}`, async (t) => {
  const parts = quotes.map((q) => part(q.startsWith(CON) ? 'constraint' : 'outcome', q))
  const s = env(t, { request: text, parts })
  accepted(s.r)
  const { stop } = await s.drive(checker())
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const r = requestOf(s)
  const bytes = readFileSync(s.p('request.md'))
  assert.deepEqual(Object.keys(r).sort(), ['goal_version', 'judged', 'parts', 'schema', 'sha', 'text'])
  assert.equal(r.schema, 1)
  assert.ok(Buffer.from(r.text, 'utf8').equals(bytes))
  assert.equal(r.sha, sha(bytes))
  assert.deepEqual(r.parts.map((p) => p.quote), quotes)
  let end = 0
  for (const p of r.parts) {
    assert.equal(r.text.slice(p.start, p.end), p.quote)
    assert.equal(r.text.slice(end, p.start).trim(), '')
    end = p.end
  }
  assert.equal(r.text.slice(end).trim(), '')
  const { verified_inputs: v } = readContract(s.state, KIND.GOAL_STATUS)
  assert.equal(v.request.sha, r.sha)
  assert.deepEqual(v.parts, { path: s.p('parts.json'), sha: sha(readFileSync(s.p('parts.json'))) })
})

test('照らし直し: 確定の後に parts が検査を通らなくなれば next は理由つきで blocked になり、2 つの契約が消え、戻せば確定する', async (t) => {
  const s = env(t)
  accepted(s.r)
  assert.equal((await s.drive(checker())).stop.stop, 'complete')
  assert.ok(requestOf(s))
  rewrite(s, { parts: PARTS.slice(0, 3) })
  const n = next(s)
  assert.deepEqual([n.stop, n.cause], ['blocked', 'input'], JSON.stringify(n))
  assert.ok(n.problems.join('\n').includes(INS), JSON.stringify(n))
  assert.deepEqual([requestOf(s), readContract(s.state, KIND.GOAL)], [null, null])
  rewrite(s, { parts: PARTS })
  assert.equal((await s.drive(checker())).stop.stop, 'complete')
  assert.equal(requestOf(s).parts.length, 4)
})

test('照らし直し: 確定の後に request と parts を直した next は、位置と request.json の text を新しい原文から作る', async (t) => {
  const s = env(t)
  accepted(s.r)
  assert.equal((await s.drive(checker())).stop.stop, 'complete')
  const background = '今は担当者が毎週の売上を表計算の画面に手で書き写している。'
  const request = `\n\n  ${[background, OUT, CON, INS].join('\r\n')}\r\n\n`
  const parts = [part('background', background), ...PARTS.slice(1)]
  rewrite(s, { request, parts })
  const { stop, steps } = await s.drive(checker())
  assert.equal(steps.length, 1)
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const r = requestOf(s)
  assert.equal(r.text, request)
  assert.equal(r.sha, sha(request))
  assert.deepEqual(r.parts, parts.map((p, i) => {
    const start = request.indexOf(p.quote)
    return { id: `P${i + 1}`, role: p.role, start, end: start + p.quote.length, quote: p.quote }
  }))
})

test('照らし直し: 実行指示を引く目標への回答を拒んで契約を残し、受けた回答では request.json も取り下げる', async (t) => {
  const s = env(t)
  accepted(s.r)
  assert.equal((await s.drive(checker())).stop.stop, 'complete')
  const before = requestOf(s)
  assert.ok(before)
  denied(cli('answer', '--state', s.state, '--id', 'goal', '--file', put(s.dir, 'goal-2.md', G2(cites(INS)))), ['G2', INS])
  assert.deepEqual(requestOf(s), before)
  accepted(cli('answer', '--state', s.state, '--id', 'goal', '--file', put(s.dir, 'goal-3.md', `- G1: 集計の関数${cites(OUT)}\n`)))
  assert.deepEqual([requestOf(s), readContract(s.state, KIND.GOAL)], [null, null])
})

test('goal.json は --parts の有無で変わらない', async (t) => {
  const goals = []
  for (const parts of [PARTS, null]) {
    const s = env(t, { parts })
    accepted(s.r)
    assert.equal((await s.drive(checker())).stop.stop, 'complete')
    goals.push(readContract(s.state, KIND.GOAL))
  }
  assert.deepEqual(goals[0], goals[1])
})

// ---------------- --parts を渡さない run ----------------

test('--parts 無し: query の入力・goal.json・status の欄が今と同じで、背景と実行指示を引く項目も受ける', async (t) => {
  const s = env(t, { parts: null, goal: G2(cites(BG), cites(INS)) })
  accepted(s.r)
  const log = []
  const { stop } = await s.drive(checker([{ ...FROM_BG, items: ['G2'] }], { log }))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(Object.keys(stop).sort(), ['code', 'questions', 'reasons', 'stop', 'version'])
  assert.deepEqual(Object.keys(log[0].inputs).sort(), ['constraints', 'criteria', 'decisions', 'goal', 'item_ids', 'items', 'kind_meanings', 'request'])
  assert.deepEqual(Object.keys(readContract(s.state, KIND.GOAL)).sort(), ['constraints', 'criteria', 'decisions', 'goal', 'schema', 'sources', 'text', 'unmet', 'version'])
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.deepEqual(Object.keys(st).sort(), ['agents_total', 'calls', 'cycle', 'events', 'pending', 'questions', 'schema', 'stopped', 'unseen', 'verified_goal_version', 'verified_inputs'])
  assert.deepEqual(Object.keys(st.verified_inputs).sort(), ['constraints', 'criteria', 'decisions', 'goal', 'request', 'spec'])
})

test('PART_ROLES（goal-core.mjs）の鍵と REQUEST_ROLES（ledger の api.mjs）は同じ集合で、閉集合の 4 つ', () => {
  assert.deepEqual(Object.keys(PART_ROLES).sort(), [...REQUEST_ROLES].sort())
  assert.deepEqual([...REQUEST_ROLES].sort(), ['background', 'constraint', 'instruction', 'outcome'])
})

test('SKILL.md の役割の表の名前と意味は PART_ROLES と同じ文', () => {
  const skill = readFileSync(path.join(import.meta.dirname, '..', 'SKILL.md'), 'utf8')
  const rows = [...skill.matchAll(/^\| `([a-z]+)`（([^）]+)） \| ([^|]+) \|/gm)].filter((m) => REQUEST_ROLES.includes(m[1]))
  assert.deepEqual(rows.map(([, role, name, means]) => [role, { name, means }]), REQUEST_ROLES.map((role) => [role, PART_ROLES[role]]))
})
