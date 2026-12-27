// 文書の検査（doc-checks.mjs）の符号ごとの、出る例と出ない例。設計 loom-p10-366 の §4 の表に対応する。
// 例の無い符号が残らないよう、例の符号の集合を、文面の表（FINDING_TEXT・WORKSPACE_TEXT・LINT_TEXT）のキーの和と照らす。
// 出ない例は「その符号が出ない」だけを見る。グラフの検査の検出は crates/prd-graph/tests/checks.rs が持ち、ここは返った符号の展開だけを見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { FINDING_TEXT, GRAPH_CODES, LINT_TEXT, WORKSPACE_TEXT, expandStructural, structuralCompact } from './doc-checks.mjs'
import { checkDocs, ledgersOf, loadDocs } from './draft-core.mjs'

// ---------------- 呼び方。どれも { code, doc, args, id, fix } の配列を返す ----------------

// 手組みの文書。本文が空だと見ない符号があるので、既定で 1 文字入れる。
const spec = (markdown = '本文', o = {}) => ({ key: 'specifications/flow', kind: 'specifications', ids: [], referenced: [], vacant: [], traceability: [], tbd_items: [], trace: [], flow_refs: [], fixed: false, covers: [], markdown, ...o })
const req = (markdown, o = {}) => spec(markdown, { key: 'requirements/flow', kind: 'requirements', ...o })
const other = (o = {}) => req('本文', { key: 'requirements/notify', ...o })
// structuralCompact を直接呼ぶ。
const direct = (docs, ...rest) => () => {
  const compact = structuralCompact(docs, ...rest)
  const text = expandStructural(compact)
  let i = 0
  return [
    ...compact.findings.flatMap((g) => g.a.map((args) => ({ code: g.c, doc: g.d, args, ...pick(text.findings[i++]) }))),
    ...compact.not_checked.map((g, n) => ({ code: g.c, doc: null, args: g.a, ...pick(text.not_checked[n]) })),
  ]
}
const pick = ({ id, fix }) => ({ id, fix })
const specOf = (md, o) => direct([spec(md, o)])
const reqOf = (md, o) => direct([req(md, o)])

// 本文から文書を組み、checkDocs に通す。files は { <ファイル名>: 中身 }。結果は展開した指摘なので、ID の接頭辞から符号を引く。
const NO_GRAPH = () => ({ findings: [], impact: [], changed: [] })
const INPUT_ONLY = ledgersOf({ decisions: [{ id: 'D-1', source: 'input' }] })
const check = (files, { openTbd, fixed = [], covers = {}, graphRun = NO_GRAPH } = {}) => {
  const wsDocs = loadDocs(files)
  const keys = wsDocs.map((d) => d.key)
  return checkDocs({
    wsDocs, plan: { docs: keys.map((key) => ({ key, covers: covers[key] || [], fixed: fixed.includes(key) })) }, units: [{ id: 'U-1', docs: keys.filter((k) => !fixed.includes(k)) }],
    flow: { elements: [] }, ledgers: INPUT_ONLY, openTbd, graphRun,
  })
}
// OBSOLETE_DHF だけは OBSOLETE と同じ接頭辞を使う。
const PREFIX = (code) => (code === 'OBSOLETE_DHF' ? 'ST-OBSOLETE' : code.startsWith('NC_') ? `ST-NOTCHECKED-${code.slice(3).replaceAll('_', '-')}` : code.startsWith('LINT_') ? code.replaceAll('_', '-') : `ST-${code.replaceAll('_', '-')}`)
const WORKSPACE_CODES = [...Object.keys(WORKSPACE_TEXT), ...Object.keys(LINT_TEXT)]
const checked = (files, o) => () => {
  const r = check(files, o)
  return [...r.findings, ...r.lint].map((f) => ({ code: WORKSPACE_CODES.find((c) => f.id.startsWith(`${PREFIX(c)}-`)) ?? f.id, doc: f.document, args: null, ...pick(f) }))
}
const reqFile = (body) => ({ 'requirements-a.md': `# 要求\n\n#### PR-A-001 項目\n\n${body}\n` })
const item = (body, o) => checked(reqFile(body), o)
// prd-graph の返り値を差し替える。
const graph = (code, args) => checked({ 'specifications-a.md': '# 仕様\n\n#### SP-A-001 項目\n\n守る。\n' }, { graphRun: () => ({ ...NO_GRAPH(), findings: code ? [{ code, args, doc: 'specifications/a' }] : [] }) })

// ---------------- 例の材料 ----------------

const PR1 = { ids: ['PR-A-001'] }
const tbd = (id) => ({ tbd_items: [{ id, text: '解消' }] })
const LINK = { requirement_id: 'PR-A-001', spec_id: 'SP-A-001' }
const linked = (o = {}) => spec('本文', { ids: ['SP-A-001'], traceability: [LINK], ...o })
const ALL_LINKED = direct([req('本文', PR1), linked()])
const GAPPED = { ids: ['PR-A-001', 'PR-A-003'] }
const blockingTbd = (text, { blocking = true, md = '本文' } = {}) => reqOf(md, { tbd_items: [{ id: 'TBD-RX-001', text, blocking }] })
const sentence = (s) => reqOf(`#### PR-A-001 項目\n\n${s}\n`, PR1)

const FLOW = { elements: [{ id: 'F-001', label: '受ける', next: ['F-002'], source: { input: 'x' } }, { id: 'F-002', label: '返す', source: { decision: 'D-2' } }] }
const at = (...refs) => ({ flow_refs: refs.map((ref) => ({ item_id: 'SP-F-001', ref })) })

// 発生源の判定の台帳。覆された決定を外すのは ledgersOf なので、手で組まずに通す。
const rs = (n, ruling, state, o = {}) => ({ r: { id: `RS-${n}`, about: { open: `O-T${n}` }, ruling, ...o }, state })
const RULINGS = [
  rs(1, 'answered_by', 'verified', { value: 'v' }), rs(2, 'internal', 'verified', { value: 'v', supersedes: ['D-4'] }), rs(3, 'question', 'verified', { answer: 'はい' }), rs(4, 'question', 'verified'),
  rs(5, 'hold', 'verified', { hold: { item_ids: ['PR-FLOW-001'] } }), rs(6, 'answered_by', 'ruled'), rs(7, 'measured', 'verified'), rs(8, 'method', 'verified'), rs(9, 'precedent', 'verified'),
  rs(10, 'answered_by', 'failed'), rs(12, 'hold', 'verified', { hold: { item_ids: ['PR-OTHER-001'] } }), rs(13, 'answered_by', null),
]
const LEDGERS = ledgersOf({
  decisions: [['D-1', 'input'], ['D-2', 'default'], ['D-3', 'precedent'], ['D-4', 'input'], ['D-5', 'input'], ['D-6', 'precedent']].map(([id, source]) => ({ id, source })),
  resolutions: RULINGS.map((x) => x.r), items: RULINGS.filter((x) => x.state).map((x) => ({ kind: 'resolution', id: x.r.id, state: x.state })),
})
const ORIGIN_PLAN = { domain: [{ decision: 'D-5' }], required_categories: [{ decision: 'D-6' }] }
const ORIGIN_FLOW = { elements: [[{ input: '依頼文' }], [{ decision: 'D-2' }], [{ open: 'O-T2' }, { open: 'O-T1' }], [{ open: 'O-T2' }], [{ open: 'O-T6' }], [{ decision: 'RS-7' }]].map((source, i) => ({ id: `F-00${i + 1}`, label: 'x', source })) }
const originOf = (...traces) => direct([req('本文', { ids: ['PR-FLOW-001'], trace: traces.map((t) => ({ item_id: 'PR-FLOW-001', ...t })) })], ORIGIN_FLOW, false, LEDGERS, ORIGIN_PLAN)
const dec = (ref) => ({ kind: 'decision', ref })
const res = (ref) => ({ kind: 'resolution', ref })
const el = (ref) => ({ kind: 'flow', ref })
const INPUT = { kind: 'input', quote: '依頼文' }
const PREMISE = { kind: 'premise', ref: '前提 1' }
const D2_ITEM = (id) => ({ ids: [id], trace: [{ item_id: id, ...dec('D-2') }] })

// 図（承認待ち・孤島・袋小路）と表に、状態の検査の欠陥を 1 つずつ持つ文書。
const STATE_DOC = `# 仕様書

## 状態とイベント

\`\`\`mermaid
stateDiagram-v2
    [*] --> 下書き
    下書き --> 承認待ち : E1 申請する (SP-A-001)
    承認待ち --> 完了 : E2 承認する (SP-A-002)
    完了 --> [*]
    孤島 --> [*]
    袋小路 --> 袋小路 : E3 差し戻す (SP-A-009)
\`\`\`

> 対象の状態: 下書き / 承認待ち
> 対象のイベント: E1 申請する / E2 承認する / E3 差し戻す

| 現在の状態 | イベント | 種別 | 次の状態 | 定義済みか |
|---|---|---|---|---|
| 下書き | E2 | — | — | 発生しない |
| 下書き | E3 | 準正常系 | 下書き | ✅ SP-A-003 |
| 承認待ち | E2 | 準正常系 | 下書き | ✅ SP-A-004 |
| 承認待ち | E3 | 準正常系 | 下書き（期限切れのときは完了） | ✅ SP-A-005（承認済みなら袋小路へ移る） |
`
// 状態の検査が何も出さない文書。
const CLOSED_DOC = `## 状態とイベント

\`\`\`mermaid
stateDiagram-v2
    [*] --> 待ち
    待ち --> 済み : E1 受け取る (SP-B-001)
    済み --> [*]
\`\`\`

> 対象の状態: 待ち
> 対象のイベント: E1 受け取る / E2 取り消す

| 現在の状態 | イベント | 種別 | 次の状態 | 定義済みか |
|---|---|---|---|---|
| 待ち | E2 | 準正常系 | 済み | ✅ SP-B-002 |
`
// ループA・ループB から終端へ抜けられない文書。
const TRAP_DOC = `## 状態とイベント

\`\`\`mermaid
stateDiagram-v2
    [*] --> 下書き
    下書き --> 承認待ち : E1 申請する
    承認待ち --> 完了 : E2 承認する
    完了 --> [*]
    下書き --> ループA : E3 差し戻す
    ループA --> ループB : E1 申請する
    ループB --> ループA : E2 承認する
\`\`\`

> 対象の状態: 下書き / 承認待ち / 完了 / ループA / ループB
> 対象のイベント: E1 申請する / E2 承認する / E3 差し戻す

| 現在の状態 | イベント | 種別 | 次の状態 | 定義済みか |
|---|---|---|---|---|
| 下書き | E1 | 正常系 | 承認待ち | ✅ SP-1 |
| 下書き | E2 | 異常系 | 発生しない | ✅ |
| 下書き | E3 | 正常系 | ループA | ✅ SP-2 |
| 承認待ち | E1 | 異常系 | 発生しない | ✅ |
| 承認待ち | E2 | 正常系 | 完了 | ✅ SP-3 |
| 承認待ち | E3 | 異常系 | 発生しない | ✅ |
| 完了 | E1 | 異常系 | 発生しない | ✅ |
| 完了 | E2 | 異常系 | 発生しない | ✅ |
| 完了 | E3 | 異常系 | 発生しない | ✅ |
| ループA | E1 | 正常系 | ループB | ✅ SP-4 |
| ループA | E2 | 異常系 | 発生しない | ✅ |
| ループA | E3 | 異常系 | 発生しない | ✅ |
| ループB | E1 | 異常系 | 発生しない | ✅ |
| ループB | E2 | 正常系 | ループA | ✅ SP-5 |
| ループB | E3 | 異常系 | 発生しない | ✅ |
`
// 人間の行が無く、司令塔 × 中 が 2 行に当たる判定表。
const DT_DOC = `## 保存

> 条件の値: 呼び手 = 人間 / 司令塔
> 条件の値: 書き込む先 = 中 / 外

| 条件: 呼び手 | 条件: 書き込む先 | 結果 |
|---|---|---|
| 司令塔 | 中 | 承認を求めない |
| 司令塔 | * | 承認を求める |
`
const ROW = '| 待ち | E2 | 準正常系 | 済み | ✅ SP-B-002 |'
// 元の文書の 1 か所を置き換える。置き換える文が無ければ、例が別の物を見るので落とす。
const swap = (text, from, to) => {
  assert.ok(text.includes(from), `例の土台に「${from}」が無い`)
  return text.replace(from, to)
}
const closedWith = (row) => specOf(swap(CLOSED_DOC, ROW, row))
const DT_CLOSED = swap(DT_DOC, '| 司令塔 | * | 承認を求める |', '| 司令塔 | 外 | 承認を求める |\n| 上記以外 | * | 承認を求める |')
// 2 値の条件 n 個の判定表（2^n 通り）。
const wideTable = (n) => {
  const names = Array.from({ length: n }, (_, i) => `c${i}`)
  return specOf(`## 表\n\n${names.map((c) => `> 条件の値: ${c} = a / b`).join('\n')}\n\n| ${names.map((c) => `条件: ${c}`).join(' | ')} | 結果 |\n|${'---|'.repeat(n + 1)}\n| ${names.map(() => 'a').join(' | ')} | x |`)
}

const OPEN = { openTbd: ['TBD-RAUTH-001'] }
const ASSERTED = 'pdca が実行しなければならない（TBD-RAUTH-001）。'
const TRACE_TABLE = '# 仕様\n\n#### SP-A-001 項目\n\n守る。\n\n## トレーサビリティ表\n\n| 要求 ID | 仕様項目 ID | 検証方法 | ステータス |\n|---|---|---|---|\n| PR-AUTH-009 | SP-A-001 | 結合テスト | 未着手 |\n'
const pointing = (phrase) => item(`システムは、${phrase}なければならない。`)
const POINTS = 'システムは、次の表に従わなければならない。\n\n'

// ---------------- 符号ごとの例 ----------------

// hit は [例の名前, 実行, 文書のキー, 引数（先頭からの一致。checkDocs を通す例は ID に含まれる語）]、miss は [例の名前, 実行]。
const R = 'requirements/flow'
const S = 'specifications/flow'
const A = 'requirements/a'
const SA = 'specifications/a'
const CASES = {
  // ID と紐付け
  DUP: {
    hit: [['2 文書が同じ ID', direct([req('本文', PR1), other(PR1)]), R, ['PR-A-001', [R, 'requirements/notify']]], ['片方が固定なら、直せる側に付く', direct([req('本文', { ...PR1, fixed: true }), other(PR1)]), 'requirements/notify', ['PR-A-001']]],
    miss: [['別の ID', direct([req('本文', PR1), other({ ids: ['PR-B-001'] })])]],
  },
  DUP_TBD: {
    hit: [['2 文書が同じ TBD を申告', direct([req('本文', tbd('TBD-RX-003')), other(tbd('TBD-RX-003'))]), R, ['TBD-RX-003']]],
    miss: [['別の TBD', direct([req('本文', tbd('TBD-AUTH-001')), other(tbd('TBD-NOTIFY-001'))])]],
  },
  ORPHAN_REQ: {
    hit: [
      ['仕様の表に無い要求', direct([req('本文', { ids: ['PR-A-001', 'PR-A-002'] }), linked()]), R, ['PR-A-002']],
      ['固定の要求文書でも、仕様書の covers にある', direct([req('本文', { ...PR1, fixed: true }), linked({ traceability: [], covers: [R] })]), R, ['PR-A-001']],
    ],
    miss: [['要求文書だけ', reqOf('本文', PR1)], ['covers にも表にも無い固定の要求文書', direct([req('本文', { ...PR1, fixed: true }), linked({ traceability: [] })])], ['全て紐付く', ALL_LINKED]],
  },
  ORPHAN_SPEC: { hit: [['表の行が無い仕様項目', direct([req('本文', PR1), linked({ ids: ['SP-A-001', 'SP-A-002'] })]), S, ['SP-A-002']]], miss: [['全て紐付く', ALL_LINKED]] },
  DANGLING_REQ: { hit: [['表が無い要求を引く', direct([req('本文', PR1), linked({ traceability: [LINK, { ...LINK, requirement_id: 'PR-A-099' }] })]), S, ['PR-A-099']]], miss: [['全て紐付く', ALL_LINKED]] },
  DANGLING_SPEC: { hit: [['表が無い仕様項目を引く', direct([req('本文', PR1), linked({ traceability: [LINK, { ...LINK, spec_id: 'SP-A-099' }] })]), S, ['SP-A-099']]], miss: [['全て紐付く', ALL_LINKED]] },
  // VACANT_CONFLICT・UNDECLARED・PHANTOM は本番では出ない（deriveDocs が ID を本文から作る。未定義の参照は REF_UNDEFINED が拾う）。関数の契約として残っている。
  VACANT_CONFLICT: {
    hit: [['欠番の申告と項目の両方', reqOf('本文', { ids: ['PR-A-002'], vacant: ['PR-A-002'] }), R, ['R', 'PR-A-002']]],
    miss: [['欠番の申告だけ', reqOf('本文', { vacant: ['PR-A-002'] })], ['固定の文書', reqOf('本文', { fixed: true, ids: ['PR-A-002'], vacant: ['PR-A-002'] })]],
  },
  UNDECLARED: {
    hit: [['どこにも申告の無い ID', reqOf('PR-A-009 を守る。'), R, ['R', 'PR-A-009']]],
    miss: [['参照として申告', reqOf('PR-A-009 を守る。', { referenced: ['PR-A-009'] })], ['欠番の行', reqOf('PR-A-009 は欠番である。')], ['固定の文書', reqOf('PR-A-009 を守る。', { fixed: true })]],
  },
  PHANTOM: { hit: [['申告した ID が本文に無い', reqOf('本文', PR1), R, ['R', 'PR-A-001']]], miss: [['本文にある', reqOf('PR-A-001', PR1)]] },
  UNDECLARED_TBD: {
    hit: [['どの文書も申告していない', specOf('TBD-RX-001 を待つ'), S, ['TBD-RX-001']]],
    miss: [['別の文書が申告', direct([spec('TBD-RX-001 を待つ'), req('本文', tbd('TBD-RX-001'))])], ['固定の文書', specOf('TBD-RX-001 を待つ', { fixed: true })]],
  },
  GAP: { hit: [['番号が飛ぶ', reqOf('本文', GAPPED), R, ['PR-A-002']]], miss: [['欠番の行', reqOf('PR-A-002 は欠番である。', GAPPED)], ['欠番の申告', reqOf('本文', { ...GAPPED, vacant: ['PR-A-002'] })]] },

  // 規制の語と規範の文
  OBSOLETE: { hit: [['廃止された条番号', specOf('21 CFR 820.30 に従う。'), S, []], ['廃止された用語の全称', specOf('Design History File (DHF) に残す。'), S, []]], miss: [['廃止語なし', specOf('記録する。')]] },
  OBSOLETE_DHF: { hit: [['略語だけ', specOf('DHF に記録する。'), S, []]], miss: [['全称に添えた略語', specOf('Design History File (DHF) に残す。')]] },
  UNVERIFIED: { hit: [['版の無い規格の引用', specOf('IEC 62304 §5.2 が要求する。'), S, ['IEC 62304']]], miss: [['版のある基準', specOf('FISC 安全対策基準 第14版')]] },
  NOUNIT: { hit: [['仕様項目の単位の宣言が無い', specOf('#### SP-A-001 項目'), S, []]], miss: [['宣言がある', specOf('本書は `####` 見出し 1 つを 1 仕様項目とする。')], ['固定の仕様書', specOf('本文', { fixed: true })]] },
  MODAL: {
    hit: [['規範の語尾でない', sentence('システムはログを記録するものとする。'), R, ['PR-A-001']]],
    miss: ['ログは利用者 ID を含まなければならない。', '記録してはならない。通知することが望ましい。省略してもよい。', '本要求の対象は認証基盤である。', '| 区分 | 語尾すること |\n根拠: 依頼文にすること', '（注）記録すること'].map((s) => [s, sentence(s)]),
  },
  IDHEADING: { hit: [['1 件だけ深さが違う', reqOf('#### PR-A-001 x\n#### PR-A-002 y\n### PR-A-003 z'), R, ['PR-A-003']]], miss: [['全て同じ深さ', reqOf('#### PR-A-001 x\n#### PR-A-002 y')]] },
  TBD_NORESOLVE: {
    hit: [['解消の条件が無い', blockingTbd('上限値'), R, ['TBD-RX-001']]],
    miss: [['申告の文にある', blockingTbd('上限値（解消: 経理が確定）')], ['本文の同じ行にある', blockingTbd('上限値', { md: 'TBD-RX-001 の解消は回答' })], ['blocking でない', blockingTbd('文言', { blocking: false })]],
  },
  NO_EVIDENCE: { hit: [['根拠の申告が空', reqOf('PR-A-001', PR1), R, ['PR-A-001']]], miss: [['根拠がある', reqOf('PR-A-001', { ...PR1, trace: [{ item_id: 'PR-A-001', ...INPUT }] })], ['固定の文書', reqOf('PR-A-001', { ...PR1, fixed: true })]] },
  NON_NORMATIVE: { hit: [['決定の出所の表記', reqOf('保存する（既定: D-003）。'), R, []], ['未確定事項の章', reqOf('## 未確定事項'), R, []]], miss: [['規範の文だけ', reqOf('記録しなければならない。')]] },

  // 要求の発生源
  REQ_NO_ORIGIN: {
    hit: [
      ['既定の決定', dec('D-2')], ['internal の裁定', res('RS-2')], ['measured の裁定', res('RS-7')], ['method の裁定', res('RS-8')], ['未回答の問い', res('RS-4')], ['前提だけ', PREMISE],
      ['検証前の answered_by', res('RS-6')], ['検証の記録の無い answered_by', res('RS-13')], ['不合格の answered_by', res('RS-10')], ['既定の決定による要素', el('F-002')], ['internal で閉じた未決による要素', el('F-004')],
      ['検証前の裁定の未決による要素', el('F-005')], ['measured の裁定による要素', el('F-006')], ['domain の観点が指す決定', dec('D-5')], ['必須の区分が指す決定', dec('D-6')], ['覆された入力の決定', dec('D-4')], ['別の項目の保持規則', res('RS-12')],
    ].map(([name, ...traces]) => [name, originOf(...traces), R, ['PR-FLOW-001']]).concat([['出る根拠が 2 つ', originOf(dec('D-2'), PREMISE), R, ['PR-FLOW-001']]]),
    miss: [
      ...[
        ['入力の引用', INPUT], ['回答', { kind: 'answers', quote: 'はい' }], ['入力の決定', dec('D-1')], ['先例の決定', dec('D-3')], ['合格した answered_by', res('RS-1')], ['回答のある問い', res('RS-3')], ['この項目の保持規則', res('RS-5')],
        ['合格した precedent', res('RS-9')], ['決定として引いた裁定', dec('RS-1')], ['入力による要素', el('F-001')], ['閉じた未決のどれかに発生源がある要素', el('F-003')], ['出る根拠と出ない根拠の並び', dec('D-2'), INPUT],
      ].map(([name, ...traces]) => [name, originOf(...traces)]),
      ['台帳を渡さない', direct([req('本文', D2_ITEM('PR-FLOW-001'))], ORIGIN_FLOW, false)],
      ['仕様書', direct([spec('本文', D2_ITEM('SP-F-001'))], ORIGIN_FLOW, true, LEDGERS)],
      ['固定の要求文書', direct([req('本文', { ...D2_ITEM('PR-A-001'), fixed: true })], ORIGIN_FLOW, true, LEDGERS)],
      ['根拠の申告が無い項目', direct([req('本文', PR1)], ORIGIN_FLOW, false, LEDGERS)],
    ],
  },

  // 工程の流れ
  FLOW_UNATTACHED: { hit: [['どの項目も当たらない要素', direct([spec('本文', at('F-001'))], FLOW, true), S, ['F-002']]], miss: [['全ての要素に当たる', direct([spec('本文', at('F-001', 'F-002'))], FLOW, true)], ['振り先の仕様書が無い', direct([req('本文', at('F-001'))], FLOW, true)]] },
  FLOW_UNKNOWN_REF: { hit: [['無い要素を引く', direct([spec('本文', at('F-099'))], FLOW, true), S, ['SP-F-001', 'F-099']]], miss: [['在る要素', direct([spec('本文', at('F-001', 'F-002'))], FLOW, true)]] },
  // 本番では出ない（draft は必ず flow か NO_FLOW を渡す）。
  NC_FLOW: { hit: [['flow が null', direct([spec()], null), null, []]], miss: [['flow を渡さない', direct([spec()])], ['固定の文書だけ', direct([spec('本文', { fixed: true })], null)]] },
  NC_FLOW_UNATTACHED: {
    hit: [['仕様書を書く run で要求文書だけ', direct([req('本文', at('F-001'))], FLOW, true), null, [['F-002']]], ['仕様書が固定', direct([req('本文', at('F-001')), spec('本文', { fixed: true })], FLOW, true), null, [['F-002']]]],
    miss: [['仕様書を書かない run', direct([req('本文', at('F-001'))], FLOW, false)]],
  },
  NC_FLOW_NO_ORIGIN: { hit: [['要求文書だけの run で、既定の決定による要素', direct([req('本文')], FLOW, false, LEDGERS), null, [['F-002']]]], miss: [['仕様書を書く run', direct([spec()], FLOW, true, LEDGERS)]] },
  NC_CROSSREF: { hit: [['要求文書だけ', reqOf('本文'), null, ['specifications']]], miss: [['両方ある', direct([req('本文'), spec()])]] },
  NC_TRACE: { hit: [['根拠の申告の欄が無い', specOf('本文', { trace: undefined }), null, [S]]], miss: [['空の申告', specOf('本文')]] },

  // 状態の表
  STATE_MISSING: { hit: [['図にも表にも無い組', specOf(STATE_DOC), S, [S, '承認待ち', 'E1']]], miss: [['全ての組がある', specOf(CLOSED_DOC)]] },
  STATE_NONDET: { hit: [['次の状態が 2 つ', specOf(STATE_DOC), S, [S, '承認待ち', 'E3']]], miss: [['次の状態が 1 つ', specOf(CLOSED_DOC)]] },
  STATE_HIDDEN: { hit: [['「定義済みか」に別の遷移を書く', specOf(STATE_DOC), S, [S, '承認待ち', 'E3', '袋小路']]], miss: [['書いていない', specOf(CLOSED_DOC)]] },
  STATE_DIAGRAM_CONFLICT: {
    hit: [['図と表の次の状態が違う', specOf(STATE_DOC), S, [S, '承認待ち', 'E2', '下書き', '完了']], ['図と表が別の節', specOf(swap(STATE_DOC, '```\n\n> 対象の状態', '```\n\n## 状態 × イベント表\n\n> 対象の状態')), S, [S, '承認待ち', 'E2', '下書き', '完了']]],
    miss: [['食い違わない', specOf(CLOSED_DOC)]],
  },
  STATE_UNREACHABLE: { hit: [['始点から届かない', specOf(STATE_DOC), S, [S, '孤島']]], miss: [['全て届く', specOf(CLOSED_DOC)]] },
  STATE_DEADEND: { hit: [['終端へ抜けられない', specOf(STATE_DOC), S, [S, '袋小路']]], miss: [['全て抜けられる', specOf(CLOSED_DOC)]] },
  STATE_NOAXIS: { hit: [['対象のイベントの宣言が無い', specOf(STATE_DOC.replace(/> 対象のイベント.*\n/, '')), S, [S, '状態とイベント']]], miss: [['宣言がある', specOf(CLOSED_DOC)]] },
  STATE_TRAP: { hit: [['ループの 1 つ目', specOf(TRAP_DOC), S, [S, 'ループA']], ['ループの 2 つ目', specOf(TRAP_DOC), S, [S, 'ループB']]], miss: [['ループが無い', specOf(CLOSED_DOC)]] },
  STATE_MULTIPLE_INITIAL: { hit: [['始点の行き先が 2 つ', specOf(swap(STATE_DOC, '[*] --> 下書き', '[*] --> 下書き\n    [*] --> 承認待ち')), S, [S, '下書き / 承認待ち']]], miss: [['同じ行き先への 2 本', specOf(swap(STATE_DOC, '[*] --> 下書き', '[*] --> 下書き\n    [*] --> 下書き : ラベル'))]] },
  STATE_AXIS: {
    hit: [['宣言に無い状態', closedWith(`${ROW}\n| 謎 | E2 | x | 済み | ✅ |`), S, [S, '謎', 'E2']], ['宣言に無いイベント', closedWith(`${ROW}\n| 待ち | E9 | x | 済み | ✅ |`), S, [S, '待ち', 'E9']], ['知らない次の状態', closedWith(ROW.replace('済み', 'どこか')), S, [S, '待ち', 'E2', '次の状態', 'どこか']]],
    miss: [['宣言どおり', specOf(CLOSED_DOC)]],
  },
  STATE_NO_NEXT: {
    hit: [['定義済みなのに次の状態が無い', closedWith(ROW.replace('済み', '—')), S, [S, '待ち', 'E2']], ['未定義で TBD も無い', closedWith(ROW.replace('✅ SP-B-002', '❌')), S, [S, '待ち', 'E2']]],
    miss: [['未定義で TBD がある', closedWith(ROW.replace('✅ SP-B-002', '❌ TBD-RX-001'))], ['発生しない', closedWith('| 待ち | E2 | — | — | 発生しない |')]],
  },

  // 判定表
  DT_GAP: { hit: ['中', '外'].map((v) => [`人間 × ${v} の行が無い`, specOf(DT_DOC), S, [S, '保存', `呼び手=人間, 書き込む先=${v}`]]), miss: [['「上記以外」の行がある', specOf(DT_CLOSED)]] },
  DT_OVERLAP: { hit: [['2 行に当たり結果が違う', specOf(DT_DOC), S, [S, '保存', '呼び手=司令塔, 書き込む先=中']]], miss: [['重ならない', specOf(DT_CLOSED)]] },
  DT_VALUE: { hit: [['宣言に無い値', specOf(swap(DT_DOC, '| 司令塔 | 中 |', '| 司令塔 | 横 |')), S, [S, '保存', '書き込む先', '横']]], miss: [['宣言どおり', specOf(DT_CLOSED)]] },
  NC_DTABLE: { hit: [['8192 通り', wideTable(13), null, [S, '表', 8192]]], miss: [['4096 通り', wideTable(12)]] },

  // 本文の横断
  AMBIGUOUS: {
    hit: [['適切に通知しなければならない。', '適切'], ['30 日程度保存しなければならない。', '程度'], ['3 秒までに返さなければならない。', 'まで']].map(([s, word]) => [s, item(s), A, ['PR-A-001', word]]),
    miss: ['等しい値にしなければならない。', '平等に扱わなければならない。', '同等の値にしなければならない。', 'これまでの値を保たなければならない。', '裁定が下るまで実行してはならない。'].map((s) => [s, item(s)]),
  },
  TBD_ASSERT: {
    hit: [['開いている未決を断定で書く', item(ASSERTED, OPEN), A, ['TBD-RAUTH-001']]],
    miss: [['閉じた未決', item(ASSERTED, { openTbd: [] })], ['裁定を待つ形', item('TBD-RAUTH-001 の裁定が下るまで実行してはならない。', OPEN)], ['名詞止め', item('実行主体は TBD-RAUTH-001 を参照。', OPEN)]],
  },
  REF_UNDEFINED: {
    hit: [['本文', 'PR-AUTH-009 を守る。'], ['ふつうの表', '| 対象 |\n|---|\n| PR-AUTH-009 |'], ['引用の行', '> PR-AUTH-009 を守る。']].map(([name, body]) => [name, item(body), A, ['PR-AUTH-009']]),
    miss: [['その種別の文書が無い', item('SP-AUTH-009 を守る。')], ['欠番の行', item('PR-AUTH-009 は欠番である。')], ['コードの囲みの中', item('```\nPR-AUTH-009\n```')], ['トレーサビリティ表の行（DANGLING_REQ が拾う）', checked({ ...reqFile('守る。'), 'specifications-a.md': TRACE_TABLE })]],
  },
  LINT_TABLE_ELSEWHERE: {
    hit: [
      ...['下表に従わ', '次に示す表に従わ', '以下の判定表に従わ', '以下の状態遷移表に従わ', '下記の表に従わ', '次の表に従わ'].map((p) => [p, pointing(p), A, ['PR-A-001']]),
      ['表がコードの囲みの中', item(`${POINTS}\`\`\`\n| a |\n|---|\n\`\`\``), A, ['PR-A-001']], ['表が ID を持つ小見出しの下', item(`${POINTS}##### PR-A-002 別の項目\n\n| a |\n|---|\n| 1 |`), A, ['PR-A-001']],
    ],
    miss: [
      ...['次の表示に従わ', '以下の表現に従わ', '以下の内容を公表し', '以下の代表例に従わ', '以下の発表に従わ', '以下の図表に従わ'].map((p) => [p, pointing(p)]),
      ['自分の表', item(`${POINTS}| a |\n|---|\n| 1 |`)], ['小見出しの下の表', item(`${POINTS}##### 表\n\n| a |\n|---|\n| 1 |`)], ['引用の中の表', item(`${POINTS}> | a |\n> |---|\n> | 1 |`)], ['語がコードの囲みの中', item('```\n次の表\n```')],
    ],
  },

  // グラフの検査（検出は Rust）
  ...Object.fromEntries(Object.entries({
    DECISION_UNAPPLIED: [['SP-A-001', 'D-004', ['SP-A-001']], ['D-004']],
    ABBREV_ID: [['specifications/a§検証方法', 'RUN048', 'SP-BPRUN-048'], ['RUN048']],
    DOC_FLOW_TABLE: [['SP-A-046', 'F-051', 'resumes', '無い / ある', '無い / 1 回'], ['SP-A-046', 'F-051', 'resumes']],
    GLOSSARY_BACKREF: [['specifications/a§用語定義', '作業記録の担当', 'SP-A-041'], ['作業記録の担当', 'SP-A-041']],
    HOLD_PROPAGATION: [['SP-A-007', 'SP-A-046', 'RS-033'], ['SP-A-007', 'RS-033']],
    FIELD_SPELLING: [['SP-A-046', 'checkedRoleLimits', '4'], ['SP-A-046', 'checkedRoleLimits']],
  }).map(([code, [args, parts]]) => [code, { hit: [['prd-graph が返した', graph(code, args), SA, parts]], miss: [['prd-graph が何も返さない', graph(null)]] }])),
}

for (const [code, { hit, miss }] of Object.entries(CASES)) {
  test(`${code}: 出る例 ${hit.length} 件・出ない例 ${miss.length} 件`, () => {
    for (const [name, run, doc, args] of hit) {
      const got = run().filter((f) => f.code === code)
      const found = got.find((f) => f.doc === doc && (f.args ? JSON.stringify(f.args.slice(0, args.length)) === JSON.stringify(args) : args.every((x) => f.id.includes(x))))
      assert.ok(found, `出る例「${name}」で出ない: ${JSON.stringify(got)}`)
      assert.ok(found.id.startsWith(PREFIX(code)), `${name}: ID の接頭辞が違う: ${found.id}`)
      if (!code.startsWith('NC_')) assert.ok(found.fix, `${name}: 直し方が空`)
    }
    for (const [name, run] of miss) assert.deepEqual(run().filter((f) => f.code === code), [], `出ない例「${name}」で出る`)
  })
}

// ---------------- 表の全体 ----------------

test('例の符号の集合は、文面の表のキーの和と一致する（例の無い符号も、文面の無い符号も残さない）', () => {
  assert.deepEqual(Object.keys(CASES).sort(), [FINDING_TEXT, WORKSPACE_TEXT, LINT_TEXT].flatMap((t) => Object.keys(t)).sort())
})

test('GRAPH_CODES は、prd-graph（Rust）が返す符号の集合と一致する', () => {
  const rust = readFileSync(path.join(import.meta.dirname, '../../../crates/prd-graph/src/checks.rs'), 'utf8')
  assert.deepEqual([...GRAPH_CODES].sort(), [...new Set([...rust.matchAll(/code: "([A-Z_]+)"/g)].map((m) => m[1]))].sort())
})

// ---------------- 符号をまたぐ規則 ----------------

const codesOf = (run) => run().map((f) => f.code)

test('固定の文書には、状態の検査がどれも出ない', () => {
  assert.ok(codesOf(specOf(STATE_DOC)).some((c) => c.startsWith('STATE_')))
  assert.deepEqual(codesOf(specOf(STATE_DOC, { fixed: true })).filter((c) => c.startsWith('STATE_')), [])
})

test('同じ物を 2 度数えない: 廃止語の全称と略語は 1 件、宣言に無い値は何行にあっても 1 件', () => {
  assert.deepEqual(codesOf(specOf('Design History File (DHF) に残す。')).filter((c) => c.startsWith('OBSOLETE')), ['OBSOLETE'])
  const rows = swap(DT_CLOSED, '| 司令塔 | 外 |', '| 横 | 外 |\n| 横 | 中 |\n| 横 | * |')
  assert.equal(codesOf(specOf(rows)).filter((c) => c === 'DT_VALUE').length, 1)
})

test('REQ_NO_ORIGIN: 根拠の申告が無い項目は NO_EVIDENCE だけになり、直し方は仕様書を書く run かどうかで変わる', () => {
  const codes = codesOf(direct([req('本文', PR1)], ORIGIN_FLOW, false, LEDGERS))
  assert.ok(codes.includes('NO_EVIDENCE') && !codes.includes('REQ_NO_ORIGIN'))
  const fixOf = (writesSpec) => direct([req('本文', D2_ITEM('PR-FLOW-001'))], ORIGIN_FLOW, writesSpec, LEDGERS)().find((f) => f.code === 'REQ_NO_ORIGIN').fix
  assert.notEqual(fixOf(true), fixOf(false))
})

test('checkDocs: 開いている TBD は、本文が触れても申告の欠けに数えない', () => {
  const ids = (openTbd) => check(reqFile(ASSERTED), { openTbd }).findings.map((f) => f.id).filter((id) => id.startsWith('ST-UNDECLARED-TBD-'))
  assert.deepEqual([ids([]).length, ids(OPEN.openTbd).length], [1, 0])
})

test('checkDocs: 固定の要求文書の ORPHAN_REQ は、仕様書の covers にあれば blocking に数える', () => {
  const files = { 'requirements-a.md': '#### PR-A-001 項目\n\n守る。\n', 'specifications-a.md': '# 仕様\n\n#### SP-A-001 項目\n\n守る。\n' }
  const run = (covers) => check(files, { fixed: [A], covers: { [SA]: covers } })
  const orphans = (r) => r.findings.filter((f) => f.id.startsWith('ST-ORPHAN-REQ-')).map((f) => f.document)
  assert.deepEqual([orphans(run([])), orphans(run([A]))], [[], [A]])
  assert.equal(run([A]).counts.blocking, run([]).counts.blocking + 1)
})

test('checkDocs: lint の通知は、指摘にも件数（lint のほか）にも入らない', () => {
  const [noted, plain] = [POINTS, 'システムは、規則に従わなければならない。'].map((s) => check(reqFile(s), {}))
  assert.deepEqual([noted.counts.lint, plain.counts.lint], [1, 0])
  assert.deepEqual({ ...noted.counts, lint: 0 }, plain.counts)
  assert.deepEqual(noted.findings, plain.findings)
})
