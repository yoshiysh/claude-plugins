// draft の静的な検査の写し（旧 prd-spec の plugins/loom/skills/prd-spec/scripts/doc_check.mjs の純粋な部分。docs/design/prd-spec-split.md「静的な処理の置き場」）。
// 旧は S12 まで凍結なので、写しはここが持ち、旧とは照合しない。台帳にも node:fs にも触れず、文書の本文と meta と前段の契約の値だけを受ける。
// 旧から変えた所: (1) formalCompact は flow の要素だけで決まる ST-FLOW-*（flowGraphCompact）を数えない（flow の持ち物。S4）。
// (2) passedResolutions は旧の検証の台帳（verifications の verdict）でなく、settle の契約の SETTLE_STATUS.items（resolution が verified）を読む。
// (3) 文面の表（WORKSPACE_TEXT・LINT_TEXT）から、flow（ST-FLOW-* の流れの要素の検査）と triage（ST-PLAN-*）が持つ符号を外した。
// (4) 文面と注記が指す原則の文書を、旧 prd-spec の references/ から plugins/loom/references/doc-principles/ の名前に直した（節の番号は同じ）。
// 文面の中の旧の作業ファイルの名前（input.md・決定の台帳など）は、writer への直し方の説明として旧の語のまま残す。
import { createHash } from 'node:crypto'

// meta の欄（旧 LEDGERS.meta.fields）。
export const META_FIELDS = Object.freeze({ tbd: ['id', 'text', 'blocking', 'candidates'], trace: ['item_id', 'kind', 'quote', 'ref'] })

// OBSOLETE_TERMS: 現行規制として引用すると誤りになる語。QMSR（2026-02-02 施行）により
// 21 CFR 820.30 Design Controls は [Reserved] 化され、現行 Part 820 本文にこれらの語は
// 一度も出現しない。学習データに旧 QSR の語彙が大量に残っているため、agent の判断ではなく
// 完全一致の文字列検査で押さえる。照合は小文字化した本文に対して行う。
const OBSOLETE_TERMS = ['21 cfr 820.30', 'design input', 'design output', 'design history file']

// UNVERIFIABLE_STANDARDS: 有料規格で本文を確認できていないもの。存在と射程には触れてよいが、
// 条番号を伴う引用をさせない。「第 14 版」を条番号と誤検出しないため、日本語側は
// 「第 N 節/条/項」に限定する（限定しないと改稿ラウンドを 1 回無駄にする）。
const UNVERIFIABLE_STANDARDS = ['IEC 62304', 'ISO 14971', 'ISO 13485', 'JIS T 2304', 'FISC']

const CLAUSE_REF = '(?:(?:§|Clause|Section|箇条)\\s*\\d|第\\s*\\d+(?:\\.\\d+)*\\s*(?:節|条|項))'

// ID_IN_TEXT: 本文に実在する ID を agent の申告とは独立に抽出するためのパターン。
// これが無いと集合差分は「agent が申告した ID 一覧」と「agent が書いた表」を比べるだけになり、
// 両者が同じ自己申告に由来するため循環する。
// TBD ID を本文から拾う。要求 ID と別に持つのは、この検査が効く先が違うからである。
// 要求 ID の申告漏れはトレーサビリティを壊すが、TBD の申告漏れは**完成条件そのもの**を壊す。
const TBD_ID_IN_TEXT = /\bTBD-[A-Z][A-Z0-9]*-\d+\b/g

const ID_IN_TEXT = {
  requirements: /\bPR-[A-Z][A-Z0-9]*-\d+\b/g,
  specifications: /\bSP-[A-Z][A-Z0-9]*-\d+\b/g,
}

// ANY_ID_IN_TEXT・idsIn: 種別を問わない本文中の ID。影響の範囲の辺（impactOf）と静的な検査の事実（graphCheck）が同じ集合を使うよう、1 か所に置く。
const ANY_ID_IN_TEXT = new RegExp(Object.values(ID_IN_TEXT).map((r) => r.source).join('|'), 'g')

function idsIn(text, self) {
  return [...new Set(String(text).match(ANY_ID_IN_TEXT) || [])].filter((x) => x !== self).sort()
}

// newlineCount: `wc -l` と同じ数え方（改行の数）。lineTotal と違い、末尾に改行の無い最終行を数えない。
function newlineCount(md) {
  return (String(md || '').match(/\n/g) || []).length
}

// lineTotal: offset/limit の範囲計算に使う行数（末尾に改行が無い最終行も 1 行と数える）。
function lineTotal(md) {
  const s = String(md || '')
  if (!s) return 0
  return newlineCount(s) + (s.endsWith('\n') ? 0 : 1)
}

// 節は「見出し文字列 + 出現順」で対応づける — 位置で対応づけると、1 節の挿入で後続の全節が
// 変更扱いになり、スコープ監査が全文監査に戻る。返す行番号は改稿（next）側の 1 始まり。
// 削除された節は幅 0 の { start, end: start - 1, deleted: true } で、元あった位置を示す。
function changedLineRanges(prevMarkdown, nextMarkdown) {
  const sectionsOf = (md) => {
    const lines = String(md || '').split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    const out = []
    const seen = new Map()
    let inFence = false
    let cur = { heading: '', start: 1, body: [] }
    const close = (end) => {
      if (end < cur.start) return
      const n = (seen.get(cur.heading) || 0) + 1
      seen.set(cur.heading, n)
      out.push({ key: `${cur.heading}#${n}`, heading: cur.heading, start: cur.start, end, text: cur.body.join('\n') })
    }
    lines.forEach((ln, i) => {
      if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
      if (!inFence && /^#{2,4}\s/.test(ln)) {
        close(i)
        cur = { heading: ln.trim(), start: i + 1, body: [] }
      }
      cur.body.push(ln)
    })
    close(lines.length)
    return out
  }
  const prev = sectionsOf(prevMarkdown)
  const next = sectionsOf(nextMarkdown)
  const prevText = new Map(prev.map((sec) => [sec.key, sec.text]))
  const nextByKey = new Map(next.map((sec) => [sec.key, sec]))
  const merged = []
  for (const sec of next.filter((x) => prevText.get(x.key) !== x.text)) {
    const last = merged[merged.length - 1]
    if (last && sec.start <= last.end + 1) {
      last.end = Math.max(last.end, sec.end)
      last.heading = [last.heading, sec.heading].filter(Boolean).join(' / ')
    } else {
      merged.push({ start: sec.start, end: sec.end, heading: sec.heading })
    }
  }
  const deleted = []
  prev.forEach((sec, i) => {
    if (nextByKey.has(sec.key)) return
    let at = 1
    for (let j = i - 1; j >= 0; j--) {
      const kept = nextByKey.get(prev[j].key)
      if (kept) {
        at = kept.end + 1
        break
      }
    }
    deleted.push({ start: at, end: at - 1, heading: sec.heading, deleted: true })
  })
  return [...merged, ...deleted].sort((a, b) => a.start - b.start || Number(Boolean(a.deleted)) - Number(Boolean(b.deleted)))
}

// CLI は指摘を { c: 種別, d: 文書キー, a: 引数 } の短い形で出し、文面はこの表から組み立てる。agent は CLI の出力を
// 書き写して返すので、指摘ごとに同じ説明文を載せると出力が数百 KB に膨らみ、写すトークンと写し間違いの機会が増える。
// この写しには golden の照合が無い（golden が照合するのは旧 prd-spec の scripts/doc_check.mjs だけ）。
// FINDING_TEXT_BEGIN
const KIND_LABEL = { R: '要求', S: '仕様項目' }

const FINDING_TEXT = {
  DUP: (id, keys) => ({
    id: `ST-DUP-${id}`,
    location: 'ID 一覧',
    quote: id,
    issue: `ID ${id} が ${keys.join(' / ')} の複数文書で定義されている。ID は文書を跨いで一意でなければ、トレーサビリティ表がどちらの項目を指しているか決まらない。`,
    fix: `領域プレフィックスを文書の topic に対応させて振り直す（${keys[1]} 側を別の領域名にする）。`,
  }),
  DUP_TBD: (id, keys, text0, text1) => ({
    id: `ST-DUP-TBD-${id}`,
    location: '未確定事項',
    quote: id,
    issue: `TBD ${id} が ${keys.join(' / ')} の複数文書から別々の内容で申告されている（「${text0}」と「${text1}」）。統合時に片方が消えるため、消えた側が着手を止める項目でも人間に提示されない。`,
    fix: 'TBD の番号にも文書種別（R/S）と領域のプレフィックスを付けて振り直す（例 TBD-RAUTH-001）。',
  }),
  ORPHAN_REQ: (id) => ({
    id: `ST-ORPHAN-REQ-${id}`,
    location: 'トレーサビリティ表',
    quote: id,
    issue: `要求 ${id} がどの specification 文書のトレーサビリティ表にも現れない（＝この要求を実現する仕様項目が無い）。`,
    fix: `${id} を実現する仕様項目をいずれかの specification 文書に追加して紐付けるか、実現しないのであれば requirements 側でスコープ外として明記する。情報が未確定なら TBD として起票する。`,
  }),
  ORPHAN_SPEC: (id) => ({
    id: `ST-ORPHAN-SPEC-${id}`,
    location: 'トレーサビリティ表',
    quote: id,
    issue: `仕様項目 ${id} が自文書のトレーサビリティ表に現れない（＝根拠となる要求が不明の仕様）。`,
    fix: `${id} の根拠となる要求 ID を紐付ける。根拠が無いのであれば仕様項目を削除する。`,
  }),
  DANGLING_REQ: (id) => ({
    id: `ST-DANGLING-REQ-${id}`,
    location: 'トレーサビリティ表',
    quote: id,
    issue: `トレーサビリティ表が要求 ${id} を参照しているが、どの requirements 文書の要求一覧にも存在しない。`,
    fix: `いずれかの requirements 文書に ${id} を実在させるか、表の行を正しい要求 ID に直す。`,
  }),
  DANGLING_SPEC: (id) => ({
    id: `ST-DANGLING-SPEC-${id}`,
    location: 'トレーサビリティ表',
    quote: id,
    issue: `トレーサビリティ表が仕様項目 ${id} を参照しているが、仕様書に存在しない。`,
    fix: `${id} を本文に実在させるか、表の行を正しい仕様項目 ID に直す。`,
  }),
  VACANT_CONFLICT: (k, id) => ({
    id: `ST-VACANT-CONFLICT-${id}`,
    location: 'ID 一覧',
    quote: id,
    issue: `${KIND_LABEL[k]} ${id} が vacant_ids（欠番）と ID 一覧（実在の項目）の両方に申告されている。欠番は「割り当てられていない」の宣言であり、実在する項目と両立しない。`,
    fix: `${id} が実在するなら vacant_ids から外し、欠番なら ID 一覧から外して本文の項目を削除する。`,
  }),
  UNDECLARED: (k, id) => ({
    id: `ST-UNDECLARED-${id}`,
    location: '本文',
    quote: id,
    issue: `${KIND_LABEL[k]} ${id} が本文に現れているが、返り値の ID 一覧に含まれていない。一覧から漏れた ID は照合対象から外れ、紐付けの欠落が検出されないまま通る。`,
    fix: `${id} を ID 一覧に加える。他文書の ID を参照しているだけ、または ID 体系の例示であって実在の項目ではない場合は referenced_ids に、この文書の欠番であるなら vacant_ids に入れる（本文で「欠番」と同じ行に併記されている ID も欠番として扱われる）。`,
  }),
  UNDECLARED_TBD: (id) => ({
    id: `ST-UNDECLARED-TBD-${id}`,
    location: '未確定事項',
    quote: id,
    issue: `未確定事項 ${id} が本文に現れているが、どの文書の TBD 一覧にも含まれていない。申告に載らない TBD は blocking の集計から外れ、「未提示の blocking が 0 件」という完成判定を素通りする。`,
    fix: `${id} を meta の tbd に起票する（blocking の真偽を必ず付ける）。既に解決していて本文に参照が残っているだけなら、本文からその記述を消す。`,
  }),
  PHANTOM: (k, id) => ({
    id: `ST-PHANTOM-${id}`,
    location: '本文',
    quote: id,
    issue: `${KIND_LABEL[k]} ${id} が ID 一覧に申告されているが、本文に存在しない。読み手はこの ID の中身を確認できない。`,
    fix: `${id} を本文に実在させるか、ID 一覧から外す。`,
  }),
  GAP: (missingId) => ({
    id: `ST-GAP-UNDECLARED-${missingId}`,
    location: 'ID 一覧',
    quote: missingId,
    issue: `ID 連番に欠番がある（${missingId}）のに、本文に欠番の申告が無い。無申告の欠番は「項目が削除された」のか「統合時に取りこぼした」のか読み手が区別できない。`,
    fix: `${missingId} が欠番であることを申告する（vacant_ids に入れる、または本文で「欠番」の語と同じ行に併記する。どちらも申告漏れの検査から除外される）か、採番を詰めて欠番を無くす。`,
  }),
  OBSOLETE: (term, docKey) => ({
    id: `ST-OBSOLETE-${docKey}-${term.replace(/[^a-z0-9]/g, '')}`,
    location: '本文',
    quote: term,
    issue: `「${term}」は現行の規制文言ではない。21 CFR 820.30 Design Controls は QMSR（2026-02-02 施行）で [Reserved] 化され、現行 Part 820 本文にこの語は出現しない。現行規制の引用として書くと誤りになる。`,
    fix: '現行規制の根拠として書いているなら削除する。設計モデルとして言及したいのであれば「歴史的な設計統制モデル」であることを同じ段落に明記し、現行規則の引用として提示しない。',
  }),
  OBSOLETE_DHF: (docKey) => ({
    id: `ST-OBSOLETE-${docKey}-dhf`,
    location: '本文',
    quote: 'DHF',
    issue: '「DHF（design history file）」は現行の規制文言ではない。QMSR は DHF ではなく "medical device file" の語を使う。',
    fix: '現行規制の根拠として書いているなら削除する。設計モデルとして言及したいのであれば「歴史的な設計統制モデル」であることを同じ段落に明記する。',
  }),
  UNVERIFIED: (std, docKey) => ({
    id: `ST-UNVERIFIED-${docKey}-${std.replace(/[^A-Za-z0-9]/g, '')}`,
    location: '本文',
    quote: std,
    issue: `${std} の条番号を引用している。この規格は本文を確認できていないため、条番号の内容を裏付けられない。誤った条番号の引用は、規格に触れないことより有害である。`,
    fix: `条番号を落とし、規格名と大まかな射程だけを述べる形に直す（例:「${std} の考え方に基づく」）。または引用自体を削除する。`,
  }),
  NOUNIT: (docKey) => ({
    id: `ST-NOUNIT-${docKey}`,
    location: '対象範囲',
    quote: '(単位の宣言なし)',
    severity: 'degraded',
    issue: '何を 1 つの仕様項目として切り出すかの宣言が本文に無い。単位が宣言されていないと、読み手ごとに項目の切り出し方が変わり、件数・網羅の判定が文書間で揃わない。',
    fix: '本文の一箇所（対象範囲の章など）に、機械的に判別できる形で単位を宣言する（例:「本書は `####` 見出し 1 つを 1 仕様項目とする」）。doc-principles/req-writing.md §8 を正とする。',
  }),
  MODAL: (id, sent, quote) => ({
    id: `ST-MODAL-${id}-${sent}`,
    location: id,
    quote,
    severity: 'degraded',
    issue: `要求 ${id} の本文に、規範の意図を持つのに 4 語尾（〜しなければならない / 〜してはならない / 〜することが望ましい / 〜してもよい）のいずれでも終わらない文がある。区分（必須 / 禁止 / 推奨 / 許容）が読み手に決まらない。`,
    fix: '文意に対応する 4 語尾のいずれかで文を終える（doc-principles/req-writing.md §1 を正とする）。',
  }),
  IDHEADING: (id, level, baseLevel) => ({
    id: `ST-IDHEADING-${id}`,
    location: '見出し',
    quote: id,
    severity: 'degraded',
    issue: `ID を含む見出しのレベルが文書内で不統一（${id} はレベル ${level}、この文書の基準はレベル ${baseLevel}）。読み手が「章の中の区分」と「個別項目」を階層で見分けられない。`,
    fix: '個別項目の見出しレベルを文書内で統一する（doc-principles/doc-structure.md §2.6 は `####` を基準とする）。',
  }),
  TBD_NORESOLVE: (id) => ({
    id: `ST-TBD-NORESOLVE-${id}`,
    location: '未確定事項',
    quote: id,
    severity: 'degraded',
    issue: `着手を止める未確定事項 ${id} に、解消条件に相当する記述（「解消」の語）が無い。解消条件の無い blocking TBD は、何が決まれば先へ進めるのかが読み手に決まらない。`,
    fix: 'meta の tbd の text に解消条件（何がどう決まればこの項目が解消するか）を書き足す。',
  }),
  NO_EVIDENCE: (id) => ({
    id: `ST-NO-EVIDENCE-${id}`,
    location: id,
    quote: id,
    issue: `${id} に対応する trace（根拠原本の引用）が申告されていない。本文に根拠句を書かない規約なので、trace が無い項目は根拠がどこにも残らない。`,
    fix: '根拠（input.md・answers・決定の台帳・固定前提・flow）を trace に申告する。要求文書の項目は、発生源（§11.1）に届く trace を申告する。引用できないなら、その項目は要求ではなく未確定事項として起票し直す。',
  }),
  REQ_NO_ORIGIN: (id, writesSpec) => ({
    id: `ST-REQ-NO-ORIGIN-${id}`,
    location: id,
    quote: id,
    issue: `${id} の trace を辿っても、要求の発生源に届かない。発生源の定義は doc-principles/doc-kinds.md §11.1。`,
    fix: writesSpec
      ? `${id} を要求文書から外す。同じ単位に仕様書があればそこへ移し、無ければ残りとして報告する。発生源があるなら、それを trace に申告する。`
      : `${id} を削るか、依頼者に問う TBD にする。発生源があるなら、それを trace に申告する。`,
  }),
  NON_NORMATIVE: (what, quote, docKey) => ({
    id: `ST-NON-NORMATIVE-${docKey}-${what}`,
    location: '本文',
    quote,
    issue: `本文に${what}が含まれている。納品文書に書くのは規範文・ID・上位/姉妹文書への参照・自明でない規則の 1 文の理由だけであり、経緯と根拠は meta の trace と保存時の commit / PR 本文に残す。`,
    fix: '当該の記述を本文から外す。根拠は trace に申告し、決まっていないことは保持規則（規範文）として書く。',
  }),
  FLOW_UNATTACHED: (id, label) => ({
    id: `ST-FLOW-UNATTACHED-${id}`,
    location: '工程の流れ（flow）',
    quote: `${id} ${label}`,
    issue: `流れの要素 ${id}（${label}）に、どの項目も当てられていない（flow_refs に現れない）。当たる項目の無い工程は、実装が何をしても仕様違反にならない。`,
    fix: `${id} を扱う項目の flow_refs に ${id} を加える。扱う項目が無ければその工程の振る舞いを定める項目を足す（根拠が入力に無いなら TBD として起票する）。`,
  }),
  FLOW_UNKNOWN_REF: (itemId, ref) => ({
    id: `ST-FLOW-UNKNOWN-REF-${itemId}-${ref}`,
    location: itemId,
    quote: ref,
    issue: `項目 ${itemId} の flow_refs が指す ${ref} は flow の要素一覧に無い。`,
    fix: `${ref} を flow に実在する要素 ID に直す。`,
  }),
  STATE_NOAXIS: (docKey, section) => ({
    id: `ST-STATE-NOAXIS-${docKey}-${section}`,
    location: section,
    quote: '(対象のイベントの宣言なし)',
    issue: '状態 × イベント表の前にイベントの軸（「> 対象のイベント:」の行）が無い。軸が無いと、どの組み合わせが欠けているかを判定できない。',
    fix: '表の直前にイベントの集合を「> 対象のイベント: E1 … / E2 …」の形で置く（doc-principles/doc-structure.md §6）。',
  }),
  STATE_MISSING: (docKey, s, e) => ({
    id: `ST-STATE-MISSING-${docKey}-${s}-${e}`,
    location: '状態とイベント',
    quote: `${s} × ${e}`,
    issue: `状態「${s}」でイベント「${e}」が起きたときの行き先が、表にも図にも無い。書かれていない組み合わせは、実装者ごとに違う振る舞いになる。`,
    fix: `「${s} × ${e}」の行を足す。起こりえないなら次の状態を「—」、定義済みか列を「発生しない」にする。`,
  }),
  STATE_NONDET: (docKey, s, e, targets) => ({
    id: `ST-STATE-NONDET-${docKey}-${s}-${e}`,
    location: '状態とイベント',
    quote: `${s} × ${e} → ${targets}`,
    issue: `状態「${s}」でイベント「${e}」が起きたときの次の状態が 1 つに決まらない（${targets}）。同じ入力に 2 つの行き先があると、どちらを実装しても仕様に合う。`,
    fix: '行き先を 1 つにする。条件で分かれるなら、その条件をイベントとして軸に足して行を分ける。',
  }),
  STATE_HIDDEN: (docKey, s, e, other) => ({
    id: `ST-STATE-HIDDEN-${docKey}-${s}-${e}-${other}`,
    location: '状態とイベント',
    quote: `${s} × ${e}: ${other}`,
    issue: `状態「${s}」×「${e}」の行の定義済みか列が、次の状態とは別の状態「${other}」への移り方を書いている。表の外に書いた遷移は、網羅と一意の検査から漏れる。`,
    fix: `「${other}」へ移る遷移は、それを起こすイベントの行（または図の辺）として書く。定義済みか列には仕様項目 ID だけを置く。`,
  }),
  STATE_DIAGRAM_CONFLICT: (docKey, s, e, tableTo, diagramTo) => ({
    id: `ST-STATE-DIAGRAM-CONFLICT-${docKey}-${s}-${e}`,
    location: '状態とイベント',
    quote: `${s} × ${e}`,
    issue: `状態「${s}」×「${e}」の行き先が、表では「${tableTo}」、状態遷移図では「${diagramTo}」になっている。どちらが正か決まらない。`,
    fix: '表と図のどちらか一方にだけ書く（主フローは図、それ以外は表。doc-principles/doc-structure.md §6）。両方に残すなら行き先を揃える。',
  }),
  STATE_UNREACHABLE: (docKey, s) => ({
    id: `ST-STATE-UNREACHABLE-${docKey}-${s}`,
    location: '状態とイベント',
    quote: s,
    issue: `状態「${s}」へ、初期状態から表と図のどの遷移を辿っても着かない。`,
    fix: `「${s}」へ入る遷移を書くか、存在しない状態なら軸と図から外す。`,
  }),
  STATE_DEADEND: (docKey, s) => ({
    id: `ST-STATE-DEADEND-${docKey}-${s}`,
    location: '状態とイベント',
    quote: s,
    issue: `状態「${s}」から出る遷移が表にも図にも無く、終端（\`--> [*]\`）でもない。この状態に入ると抜けられない。`,
    fix: `「${s}」から出る遷移を書くか、終端なら図に「${s} --> [*]」を書く。`,
  }),
  STATE_TRAP: (docKey, s) => ({
    id: `ST-STATE-TRAP-${docKey}-${s}`,
    location: '状態とイベント',
    quote: s,
    issue: `状態「${s}」から終端状態（\`--> [*]\`）へ至る経路がありません。この状態に入ると完了へ到達できない閉塞ループまたはデッドロックになります。`,
    fix: `「${s}」から終端状態へ進む遷移経路を追加するか、脱出条件を定めてください。`,
  }),
  STATE_MULTIPLE_INITIAL: (docKey, initials) => ({
    id: `ST-STATE-MULTIPLE-INITIAL-${docKey}`,
    location: '状態とイベント',
    quote: initials,
    issue: `初期状態（\`[*] --> ...\`）が複数定義されています（${initials}）。系の起点が決定論的に定まりません。`,
    fix: '初期状態を 1 つに絞るか、分岐条件を定めてください。',
  }),
  STATE_AXIS: (docKey, s, e, what, value) => ({
    id: `ST-STATE-AXIS-${docKey}-${s}-${e}-${what}`,
    location: '状態とイベント',
    quote: value,
    issue: `状態 × イベント表の${what}「${value}」が、宣言した軸（対象の状態 / 対象のイベント / 図の状態）に無い。軸の外の値は網羅と一意の検査に乗らない。`,
    fix: `「${value}」を軸の値に揃える（イベントは記号か名前をそのまま書く。次の状態は状態名を 1 つだけ書き、補足は書かない。終端へ移るなら、図で \`--> [*]\` を持つ状態の名前を書く）。`,
  }),
  STATE_NO_NEXT: (docKey, s, e) => ({
    id: `ST-STATE-NO-NEXT-${docKey}-${s}-${e}`,
    location: '状態とイベント',
    quote: `${s} × ${e}`,
    issue: `状態「${s}」×「${e}」の行は定義済みとされているのに、次の状態が書かれていない。`,
    fix: '次の状態を 1 つ書く。留まるなら現在の状態名を書く。起こりえないなら定義済みか列を「発生しない」にする。',
  }),
  DT_GAP: (docKey, label, combo) => ({
    id: `ST-DT-GAP-${docKey}-${label}-${combo}`,
    location: label,
    quote: combo,
    issue: `判定表「${label}」に、条件の組み合わせ「${combo}」に当たる行が無い（上記以外の行も無い）。`,
    fix: 'その組み合わせの行を足すか、「上記以外」の行で結果を定める。起こりえない組み合わせなら、起こりえない旨を結果に書いた行を置く。',
  }),
  DT_OVERLAP: (docKey, label, combo, rowA, rowB) => ({
    id: `ST-DT-OVERLAP-${docKey}-${label}-${combo}`,
    location: label,
    quote: combo,
    issue: `判定表「${label}」の ${rowA} 行目と ${rowB} 行目が、同じ組み合わせ「${combo}」に当たり、結果が違う。どちらを採るか決まらない。`,
    fix: '条件の値を分けて、1 つの組み合わせが 1 行にだけ当たるようにする。',
  }),
  DT_VALUE: (docKey, label, cond, value) => ({
    id: `ST-DT-VALUE-${docKey}-${label}-${cond}-${value}`,
    location: label,
    quote: value,
    issue: `判定表「${label}」の条件「${cond}」の値「${value}」が、宣言した値の集合に無い。`,
    fix: `値を「> 条件の値: ${cond} = …」で宣言した値に揃えるか、宣言に足す。`,
  }),
  NC_FLOW: () => ({
    id: 'ST-NOTCHECKED-FLOW',
    issue: '工程の流れ（flow）が渡されていないため、各工程に項目が当たっているかを検査していない。「指摘 0 件」ではなく「未検査」である。',
  }),
  NC_FLOW_UNATTACHED: (ids) => ({
    id: 'ST-NOTCHECKED-FLOW-UNATTACHED',
    issue: `仕様書を書くランで、流れの要素 ${ids.join('・')} に項目が当たっていないが、書く仕様書が検査した文書の中にまだ無いため指摘していない（要求文書には振らない）。「指摘 0 件」ではなく「未検査」である。`,
  }),
  NC_FLOW_NO_ORIGIN: (ids) => ({
    id: 'ST-NOTCHECKED-FLOW-NO-ORIGIN',
    issue: `要求文書だけのランで、流れの要素 ${ids.join('・')} に項目が当たっていないが、発生源が無く仕様書の範囲なので要求文書には振っていない（doc-principles/doc-kinds.md §11.1）。「指摘 0 件」ではなく「未検査」である。`,
  }),
  NC_DTABLE: (key, label, n) => ({
    id: `ST-NOTCHECKED-DTABLE-${key}-${label}`,
    issue: `${key} の判定表「${label}」は条件の組み合わせが ${n} 通りあり、網羅の検査を実行していない。「指摘 0 件」ではなく「未検査」である。`,
  }),
  NC_CROSSREF: (kind) => ({
    id: 'ST-NOTCHECKED-CROSSREF',
    issue:
      `${kind} 文書が本ランの対象に含まれないため、` +
      '要求 ID と仕様項目 ID の突き合わせを実行していない。「指摘 0 件」ではなく「未検査」である。',
  }),
  NC_TRACE: (key) => ({
    id: `ST-NOTCHECKED-TRACE-${key}`,
    issue: `${key} が trace を申告していないため、項目 ID と根拠の対応を検査していない。「根拠あり」ではなく「未検査」である。`,
  }),
  NC_BODY: (key, p) => ({
    id: `ST-NOTCHECKED-BODY-${key}`,
    issue: `${key} の本文 ${p} を読めなかったため、本文を使う検査（申告と本文の突き合わせ・禁止語・語尾）を実行していない。「指摘 0 件」ではなく「未検査」である。`,
  }),
}

// expandStructural: 未知の種別は例外にする（黙って落とすと、指摘が「0 件」に化ける）。
function expandStructural(compact) {
  const make = (c, args) => {
    const t = FINDING_TEXT[c]
    if (!t) throw new Error(`構造検査の未知の種別です: ${JSON.stringify(c)}`)
    return t(...(args || []))
  }
  const findings = []
  for (const g of compact.findings || []) {
    for (const args of (g && g.a) || []) {
      const t = make(g.c, args)
      findings.push({
        auditor: 'structural',
        id: t.id,
        document: g.d,
        location: t.location,
        quote: t.quote,
        ...(t.severity ? { severity: t.severity } : {}),
        issue: t.issue,
        fix: t.fix,
      })
    }
  }
  return { findings, not_checked: (compact.not_checked || []).map((n) => make(n && n.c, n && n.a)) }
}
// FINDING_TEXT_END

const cellsOf = (line) => {
  const t = line.trim()
  if (!t.startsWith('|')) return null
  return t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
}

const isSeparator = (cells) => cells && cells.length && cells.every((c) => /^:?-{2,}:?$/.test(c))

const splitAxis = (s) => String(s).split(/\s+\/\s+/).map((x) => x.trim()).filter(Boolean)

const BLANK_CELL = /^(—|-|–|―|なし)?$/

function sectionsOf2(md) {
  const lines = String(md || '').split('\n')
  const secs = []
  let cur = { heading: '', start: 0, lines: [] }
  let inFence = false
  lines.forEach((ln, i) => {
    if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
    if (!inFence && /^##\s/.test(ln)) {
      secs.push(cur)
      cur = { heading: ln.replace(/^##\s+/, '').trim(), start: i, lines: [] }
    }
    cur.lines.push(ln)
  })
  secs.push(cur)
  return secs
}

function tablesOf(sec) {
  const tables = []
  let lastHeading = sec.heading
  for (let i = 0; i < sec.lines.length; i++) {
    const hm = /^#{2,6}\s+(.*)$/.exec(sec.lines[i])
    if (hm) lastHeading = hm[1].trim()
    const header = cellsOf(sec.lines[i])
    if (!header || !isSeparator(cellsOf(sec.lines[i + 1] || ''))) continue
    const rows = []
    let j = i + 2
    for (; j < sec.lines.length; j++) {
      const cells = cellsOf(sec.lines[j])
      if (!cells) break
      rows.push({ line: sec.start + j + 1, cells })
    }
    tables.push({ line: sec.start + i + 1, heading: lastHeading, header, rows })
    i = j - 1
  }
  return tables
}

// quoteParagraphs: 節の中の引用段落（連続する `>` 行を 1 つに連結したもの）。軸の宣言が複数行に折れていても
// 拾う。宣言の書き出し（「対象の状態:」「条件の値:」など）の行と空の `>` 行は新しい段落を始める —
// 続けて並べた 2 つの宣言を 1 つに連結すると、状態の軸の末尾にイベントの宣言が混ざる。
const AXIS_START = /^(対象[^:：]{0,6}(状態|イベント)|条件の値)\s*[:：]/

// conditionDecls: 節の「> 条件の値: 名前 = 値, …」の宣言を [{ name, values }] で返す。判定表の検査（decisionCheck）と
// prd-graph に渡す事実（graphCheck）の両方がこれを使い、書式の解析を 1 か所に保つ。
function conditionDecls(sec) {
  return quoteParagraphs(sec)
    .map((p) => /^条件の値\s*[:：]\s*(.+?)\s*=\s*(.+)$/.exec(p))
    .filter(Boolean)
    .map((m) => ({ name: m[1].trim(), values: splitAxis(m[2]) }))
}

function quoteParagraphs(sec) {
  const paras = []
  let cur = null
  for (const ln of sec.lines) {
    const m = /^\s*>\s?(.*)$/.exec(ln)
    if (m) {
      const t = m[1].trim()
      if (cur !== null && (!t || AXIS_START.test(t))) {
        paras.push(cur)
        cur = null
      }
      // 和文の折り返しは空白を挟まずにつなぐ（挟むと「件数が 増える」になり、表のイベント名と一致しない）。
      if (t) cur = cur === null ? t : /[\x00-\x7f]$/.test(cur) || /^[\x00-\x7f]/.test(t) ? `${cur} ${t}` : `${cur}${t}`
      continue
    }
    if (cur !== null) paras.push(cur)
    cur = null
  }
  if (cur !== null) paras.push(cur)
  return paras
}

// stateDiagramOf: 節の中の mermaid stateDiagram の辺。`A --> B : ラベル` だけを読む
// （state 定義・note・複合状態は読まない。読めない行は辺として数えない）。
function stateDiagramOf(sec) {
  const edges = []
  let inFence = false
  let isState = false
  let found = false
  for (const ln of sec.lines) {
    if (/^\s*(```|~~~)/.test(ln)) {
      inFence = !inFence
      isState = false
      continue
    }
    if (!inFence) continue
    if (/^\s*stateDiagram/.test(ln)) {
      isState = true
      found = true
      continue
    }
    if (!isState) continue
    const m = /^\s*(.+?)\s*-->\s*(.+?)\s*$/.exec(ln)
    if (!m || /^\s*%%/.test(ln)) continue
    const [to, ...rest] = m[2].split(/\s*:\s*/)
    edges.push({ from: m[1].trim(), to: to.trim(), label: rest.join(':').trim() })
  }
  return found ? edges : null
}

function namesIn(text, names) {
  let rest = String(text || '')
  const hits = []
  for (const n of [...names].sort((a, b) => b.length - a.length)) {
    if (!n || !rest.includes(n)) continue
    hits.push(n)
    rest = rest.split(n).join('\u0000')
  }
  return hits
}

function stateCheck(d, sec, out, fallbackEdges) {
  const tables = tablesOf(sec).filter((t) => {
    const h = t.header
    return h.includes('現在の状態') && h.includes('次の状態') && h.some((c) => c.includes('イベント'))
  })
  // 図が同じ節に無ければ、文書に 1 つだけある図を使う（図と表を別の ## 節に置いた文書で、到達・出口・
  // 表と図の突き合わせが黙って検査されなくなるのを防ぐ）。図が複数あって節で決まらないときは使わない。
  const edges = stateDiagramOf(sec) || fallbackEdges || null
  if (!tables.length) return
  const paras = quoteParagraphs(sec)
  const axisOf = (re) => {
    const p = paras.find((x) => re.test(x))
    return p ? splitAxis(p.replace(re, '')) : null
  }
  const declaredStates = axisOf(/^対象[^:：]{0,6}状態\s*[:：]\s*/)
  const eventItems = axisOf(/^対象[^:：]{0,6}イベント\s*[:：]\s*/)
  const events = (eventItems || []).map((s) => {
    const m = /^([A-Z][A-Z0-9]*\d+)\s+(.+)$/.exec(s)
    return m ? { code: m[1], name: m[2].trim(), label: m[1] } : { code: '', name: s, label: s }
  })
  const squash = (x) => String(x || '').replace(/\s+/g, '')
  const eventOf = (cell) => {
    const c = String(cell || '').trim()
    return events.find((e) => (e.code && (c === e.code || squash(c) === squash(`${e.code} ${e.name}`))) || squash(c) === squash(e.name)) || null
  }
  const diagramEdges = (edges || []).filter((e) => e.from !== '[*]' || e.to !== '[*]')
  const terminal = new Set(diagramEdges.filter((e) => e.to === '[*]').map((e) => e.from))
  const diagramStates = new Set(diagramEdges.flatMap((e) => [e.from, e.to]).filter((s) => s !== '[*]'))
  const tableStates = new Set(tables.flatMap((t) => t.rows.map((r) => r.cells[t.header.indexOf('現在の状態')])))
  const axisStates = declaredStates || (edges ? [...diagramStates] : [...tableStates])
  const allStates = new Set([...axisStates, ...diagramStates])
  const key = d.key
  if (!events.length) {
    out.push({ c: 'STATE_NOAXIS', d: key, a: [key, sec.heading || '(冒頭)'] })
  }
  const cells = new Map()
  const cellOf = (s, e) => {
    const k = `${s}\u0000${e}`
    if (!cells.has(k)) cells.set(k, { s, e, targets: new Set(), noop: false, open: false })
    return cells.get(k)
  }
  const transitions = []
  for (const t of tables) {
    const col = (pred) => t.header.findIndex(pred)
    const cS = col((c) => c === '現在の状態')
    const cE = col((c) => c.includes('イベント'))
    const cN = col((c) => c === '次の状態')
    const cD = col((c) => c.includes('定義済み'))
    for (const r of t.rows) {
      const s = r.cells[cS] || ''
      const eCell = r.cells[cE] || ''
      const next = r.cells[cN] || ''
      const note = cD >= 0 ? r.cells[cD] || '' : ''
      if (!allStates.has(s)) out.push({ c: 'STATE_AXIS', d: key, a: [key, s, eCell, '現在の状態', s] })
      const ev = events.length ? eventOf(eCell) : { label: eCell }
      if (!ev) {
        out.push({ c: 'STATE_AXIS', d: key, a: [key, s, eCell, 'イベント', eCell] })
        continue
      }
      const cell = cellOf(s, ev.label)
      if (note.includes('発生しない') || next.startsWith('発生しない')) {
        cell.noop = true
        continue
      }
      if (/❌|未定義/.test(note)) {
        cell.open = true
        if (!/TBD-[A-Z]/.test(note)) out.push({ c: 'STATE_NO_NEXT', d: key, a: [key, s, ev.label] })
        continue
      }
      const named = namesIn(next, allStates)
      if (!named.length) {
        if (BLANK_CELL.test(next.trim())) out.push({ c: 'STATE_NO_NEXT', d: key, a: [key, s, ev.label] })
        else out.push({ c: 'STATE_AXIS', d: key, a: [key, s, ev.label, '次の状態', next] })
        continue
      }
      for (const n of named) {
        cell.targets.add(n)
        transitions.push({ from: s, to: n })
      }
      for (const other of namesIn(note, allStates)) {
        if (other === s || named.includes(other)) continue
        out.push({ c: 'STATE_HIDDEN', d: key, a: [key, s, ev.label, other] })
      }
    }
  }
  // 図の辺のうちラベルが軸のイベントで始まらないものは、イベントでない条件による主フローなので表とは突き合わせない。
  const diagramByCell = new Map()
  for (const e of diagramEdges) {
    if (e.from === '[*]' || e.to === '[*]') continue
    transitions.push({ from: e.from, to: e.to })
    const ev = events.find((x) => (x.code && new RegExp(`^${x.code}(?![0-9])`).test(e.label)) || (x.name && e.label.startsWith(x.name)))
    if (!ev) continue
    const k = `${e.from}\u0000${ev.label}`
    if (!diagramByCell.has(k)) diagramByCell.set(k, { s: e.from, e: ev.label, targets: new Set() })
    diagramByCell.get(k).targets.add(e.to)
  }
  for (const cell of cells.values()) {
    const g = diagramByCell.get(`${cell.s}\u0000${cell.e}`)
    if (cell.targets.size > 1) out.push({ c: 'STATE_NONDET', d: key, a: [key, cell.s, cell.e, [...cell.targets].join(' / ')] })
    if (g && (cell.noop || [...g.targets].some((t) => !cell.targets.has(t)) || (cell.targets.size && [...cell.targets].some((t) => !g.targets.has(t))))) {
      const tableTo = cell.noop ? '発生しない' : cell.open ? '未定義' : [...cell.targets].join(' / ')
      out.push({ c: 'STATE_DIAGRAM_CONFLICT', d: key, a: [key, cell.s, cell.e, tableTo, [...g.targets].join(' / ')] })
    }
  }
  for (const g of diagramByCell.values()) {
    if (cells.has(`${g.s}\u0000${g.e}`)) continue
    if (g.targets.size > 1) out.push({ c: 'STATE_NONDET', d: key, a: [key, g.s, g.e, [...g.targets].join(' / ')] })
  }
  if (events.length) {
    for (const s of axisStates) {
      for (const e of events) {
        if (cells.has(`${s}\u0000${e.label}`) || diagramByCell.has(`${s}\u0000${e.label}`)) continue
        out.push({ c: 'STATE_MISSING', d: key, a: [key, s, e.label] })
      }
    }
  }
  // 到達と出口は初期状態（[*] --> X）を持つ図があるときだけ判定する。初期状態が無いと起点が決まらない。
  const initial = [...new Set(diagramEdges.filter((e) => e.from === '[*]').map((e) => e.to))]
  if (initial.length > 1) {
    out.push({ c: 'STATE_MULTIPLE_INITIAL', d: key, a: [key, initial.join(' / ')] })
  }
  if (initial.length) {
    const nexts = new Map()
    for (const t of transitions) {
      if (!nexts.has(t.from)) nexts.set(t.from, new Set())
      nexts.get(t.from).add(t.to)
    }
    const seen = new Set()
    const queue = [...initial]
    while (queue.length) {
      const s = queue.shift()
      if (seen.has(s)) continue
      seen.add(s)
      queue.push(...(nexts.get(s) || []))
    }
    const coReachable = new Set(terminal)
    if (terminal.size > 0) {
      const prevs = new Map()
      for (const t of transitions) {
        if (!prevs.has(t.to)) prevs.set(t.to, new Set())
        prevs.get(t.to).add(t.from)
      }
      const rQueue = [...terminal]
      while (rQueue.length) {
        const curr = rQueue.shift()
        for (const p of (prevs.get(curr) || [])) {
          if (!coReachable.has(p)) {
            coReachable.add(p)
            rQueue.push(p)
          }
        }
      }
    }
    for (const s of allStates) {
      if (!seen.has(s)) out.push({ c: 'STATE_UNREACHABLE', d: key, a: [key, s] })
      const exits = [...(nexts.get(s) || [])].filter((to) => to !== s)
      if (!terminal.has(s) && !exits.length) {
        out.push({ c: 'STATE_DEADEND', d: key, a: [key, s] })
      } else if (!terminal.has(s) && seen.has(s) && exits.length > 0 && terminal.size > 0 && !coReachable.has(s)) {
        out.push({ c: 'STATE_TRAP', d: key, a: [key, s] })
      }
    }
  }
}

const DT_WILDCARD = /^(\*|—|-|–|任意)?$/

const DT_MAX_COMBOS = 4096

function decisionCheck(d, sec, out, notChecked) {
  const domains = new Map(conditionDecls(sec).map((c) => [c.name, c.values]))
  const seenLabels = new Map()
  for (const t of tablesOf(sec)) {
    const condCols = t.header.map((c, i) => ({ i, m: /^条件\s*[:：]\s*(.+)$/.exec(c) })).filter((x) => x.m)
    const resCol = t.header.findIndex((c) => /^結果/.test(c))
    if (!condCols.length || resCol < 0) continue
    const n = (seenLabels.get(t.heading) || 0) + 1
    seenLabels.set(t.heading, n)
    const label = n > 1 ? `${t.heading}#${n}` : t.heading
    const conds = condCols.map((x) => ({ i: x.i, name: x.m[1].trim() }))
    const rows = t.rows.map((r, k) => ({
      no: k + 1,
      vals: conds.map((c) => String(r.cells[c.i] || '').trim()),
      res: String(r.cells[resCol] || '').trim(),
    }))
    const isElse = (r) => r.vals[0] === '上記以外' || r.vals.every((v) => DT_WILDCARD.test(v))
    const tableConds = conds.map((c) => ({ name: c.name, values: domains.get(c.name) || null }))
    for (const f of tableFindings(tableConds, rows.filter((r) => !isElse(r)), rows.some(isElse))) {
      if (f.kind === 'value') out.push({ c: 'DT_VALUE', d: d.key, a: [d.key, label, f.name, f.value] })
      if (f.kind === 'too_many') notChecked.push({ c: 'NC_DTABLE', a: [d.key, label, f.total] })
      if (f.kind === 'gap') out.push({ c: 'DT_GAP', d: d.key, a: [d.key, label, f.combo] })
      if (f.kind === 'overlap') out.push({ c: 'DT_OVERLAP', d: d.key, a: [d.key, label, f.combo, f.a, f.b] })
    }
  }
}

// tableFindings: 文書の判定表と flow の decision の両方がこれを呼ぶ（展開の実装を 1 つに保つ）。
function tableFindings(conds, rows, hasElse) {
  const found = []
  // 宣言外の値は (条件, 値) ごとに 1 件にする。行ごとに出すと、同じ値が 4 行にあれば同じ id の指摘が
  // 4 件になり、writer への指摘と報告の件数が水増しされる（行番号は id に入らない）。
  const reported = new Set()
  const doms = conds.map((c, ci) => {
    if (c.values) {
      for (const r of rows) {
        const v = r.vals[ci]
        if (DT_WILDCARD.test(v) || c.values.includes(v) || reported.has(`${c.name}\u0000${v}`)) continue
        reported.add(`${c.name}\u0000${v}`)
        found.push({ kind: 'value', name: c.name, value: v })
      }
      return c.values
    }
    return [...new Set(rows.map((r) => r.vals[ci]).filter((v) => !DT_WILDCARD.test(v)))]
  })
  const matches = (r, combo) => r.vals.every((v, ci) => DT_WILDCARD.test(v) || v === combo[ci])
  const comboText = (combo) => conds.map((c, ci) => `${c.name}=${combo[ci]}`).join(', ')
  const total = doms.reduce((p, x) => p * Math.max(1, x.length), 1)
  if (total > DT_MAX_COMBOS) return [...found, { kind: 'too_many', total }]
  let combos = [[]]
  for (const dom of doms) combos = combos.flatMap((pre) => (dom.length ? dom : ['']).map((v) => [...pre, v]))
  for (const combo of combos) {
    const hit = rows.filter((r) => matches(r, combo))
    if (!hit.length && !hasElse) found.push({ kind: 'gap', combo: comboText(combo) })
    const results = new Set(hit.map((r) => r.res))
    if (results.size > 1) {
      const a = hit[0]
      const b = hit.find((r) => r.res !== a.res)
      found.push({ kind: 'overlap', combo: comboText(combo), a: a.no, b: b.no })
    }
  }
  return found
}

// flow が undefined（入力に flow キーが無い）なら flow の検査を行わない。null は「渡されるはずが
// 無かった」ではなく「無い」の申告なので未検査として返す。
function formalCompact(docs, flow, writesSpec = writesSpecOf(writtenKeys(docs)), origin = null) {
  const out = []
  const notChecked = []
  for (const d of docs) {
    if (d.fixed || !d.markdown) continue
    const secs = sectionsOf2(d.markdown)
    const diagrams = secs.map((sec) => stateDiagramOf(sec)).filter(Boolean)
    const fallback = diagrams.length === 1 ? diagrams[0] : null
    for (const sec of secs) {
      stateCheck(d, sec, out, fallback)
      decisionCheck(d, sec, out, notChecked)
    }
  }
  if (flow === null) {
    if (docs.some((d) => !d.fixed)) notChecked.push({ c: 'NC_FLOW', a: [] })
  } else if (flow !== undefined) {
    // 旧はここで flowGraphCompact（flow の要素だけで決まる ST-FLOW-*）も数えた。その検査は flow の持ち物なので draft は数えない。
    const elements = Array.isArray(flow && flow.elements) ? flow.elements.filter((el) => el && el.id) : []
    const known = new Set(elements.map((el) => el.id))
    const attachedBy = new Map()
    for (const d of docs) {
      for (const r of Array.isArray(d.flow_refs) ? d.flow_refs : []) {
        if (!r || !r.ref) continue
        if (!known.has(r.ref)) {
          out.push({ c: 'FLOW_UNKNOWN_REF', d: d.key, a: [r.item_id || '?', r.ref] })
          continue
        }
        if (!attachedBy.has(r.ref)) attachedBy.set(r.ref, new Set())
        attachedBy.get(r.ref).add(d.key)
      }
    }
    // 当たっていない要素は、隣の要素に項目を当てている文書へ返す（その工程の関心事を持っている
    // 可能性が最も高い）。隣にも無ければ最初の非固定の仕様書、無ければ最初の非固定の文書へ返す。
    // 仕様書を書くランでは仕様書にだけ返す: 要求文書へ返すと内部の工程・異常系の分岐が要求になる（doc-principles/doc-kinds.md §11）。
    const editable = docs.filter((d) => !d.fixed && (!writesSpec || d.kind === 'specifications'))
    const fallback = (editable.find((d) => d.kind === 'specifications') || editable[0] || {}).key
    const unowned = []
    const noOrigin = []
    const neighbours = new Map(elements.map((el) => [el.id, new Set()]))
    for (const el of elements) {
      const targets = [...(Array.isArray(el.next) ? el.next : []), ...(Array.isArray(el.branches) ? el.branches.map((b) => b && b.next) : [])]
      for (const to of targets) {
        if (!neighbours.has(to)) continue
        neighbours.get(el.id).add(to)
        neighbours.get(to).add(el.id)
      }
    }
    for (const el of elements) {
      if (attachedBy.has(el.id)) continue
      // 要求文書だけのランで発生源の無い要素を振ると、REQ_NO_ORIGIN が削らせる要求を足させることになる。
      if (!writesSpec && origin && !origin.element(el.id)) {
        noOrigin.push(el.id)
        continue
      }
      const near = [...neighbours.get(el.id)].flatMap((n) => [...(attachedBy.get(n) || [])])
      const owner = editable.map((d) => d.key).find((k) => near.includes(k)) || fallback
      if (owner) out.push({ c: 'FLOW_UNATTACHED', d: owner, a: [el.id, String(el.label || '')] })
      else if (writesSpec) unowned.push(el.id)
    }
    if (unowned.length) notChecked.push({ c: 'NC_FLOW_UNATTACHED', a: [unowned] })
    if (noOrigin.length) notChecked.push({ c: 'NC_FLOW_NO_ORIGIN', a: [noOrigin] })
  }
  return { findings: out, not_checked: notChecked }
}

// writesSpecOf: 「仕様書を書くラン」の述語。run では plan.json の units（planUnitDocs）に当てる。prd-spec.js の writesSpec はこの写しで、
// 同じ units（doc_check plan の stdout から入る state.units）に当てるので、flow-framer への指示と振り先が同じ材料で決まる。
function writesSpecOf(keys) {
  return keys.some((k) => String(k).startsWith('specifications/'))
}

const writtenKeys = (docs) => docs.filter((d) => !d.fixed).map((d) => d.key)

// passedResolutions: 合格を検証した版のままの裁定だけ。検証の後に書き換えた裁定を根拠に数えない。
function passedResolutions(resolutions, items) {
  const ok = new Set(listOf(items, 'items').filter((it) => it && it.kind === 'resolution' && it.state === 'verified').map((it) => String(it.id)))
  return listOf(resolutions, 'resolutions').filter((r) => r && r.id && ok.has(String(r.id)))
}

// originJudge: 要求の発生源（doc-principles/doc-kinds.md §11.1）に届くかの判定の正本。終点と非終点の一覧は §11.1 だけが持つ。
// ドメイン分析から導いた決定・裁定（plan.json の domain / required_categories が指す決定、about.domain の裁定）は、source に関わらず終点にしない。
// 保持規則は、その項目の ID が hold.item_ids にあるときだけ終点にする。flow の要素は要素自身の source だけを見る。
function originJudge(ledgers, flow, plan) {
  const decisions = new Map(listOf(ledgers.decisions, 'decisions').filter((d) => d && d.id).map((d) => [String(d.id), d]))
  const domainDecisions = new Set(
    [...listOf(plan, 'domain'), ...listOf(plan, 'required_categories')].map((x) => x && x.decision).filter(Boolean).map(String),
  )
  const passed = passedResolutions(ledgers.resolutions, ledgers.items)
  const rulings = new Map(passed.map((r) => [String(r.id), r]))
  const elements = new Map(listOf(flow, 'elements').filter((el) => el && el.id).map((el) => [String(el.id), el]))
  const byId = (id, itemId) => {
    const d = decisions.get(id)
    if (d) return !domainDecisions.has(id) && ['input', 'precedent'].includes(d.source)
    const r = rulings.get(id)
    if (!r || (r.about && r.about.domain != null)) return false
    if (r.ruling === 'hold') return itemId != null && listOf(r.hold, 'item_ids').map(String).includes(String(itemId))
    return ['answered_by', 'precedent'].includes(r.ruling) || (r.ruling === 'question' && r.answer != null)
  }
  const closesOpen = (o, itemId) => passed.some((r) => r.about && String(r.about.open) === o && byId(String(r.id), itemId))
  const fromSource = (s, itemId) =>
    Boolean(s) &&
    typeof s === 'object' &&
    (s.input != null || (s.decision != null && byId(String(s.decision), itemId)) || (s.open != null && closesOpen(String(s.open), itemId)))
  const element = (id, itemId) => {
    const el = elements.get(String(id))
    return Boolean(el) && [].concat(el.source ?? []).some((s) => fromSource(s, itemId))
  }
  const trace = (t, itemId) =>
    Boolean(t) &&
    (['input', 'answers'].includes(t.kind) || (['decision', 'resolution'].includes(t.kind) && byId(String(t.ref), itemId)) || (t.kind === 'flow' && element(t.ref, itemId)))
  return { element: (id) => element(id), item: (itemId, traces) => traces.some((t) => trace(t, itemId)) }
}

// draft の構造検査はこの写しが持ち、draft の CLI（draft-cli.mjs の check・ingest）が呼ぶ。旧 doc_check.mjs にも同じ検査が S12 まで残る。
// not_checked は「材料が無くて実行できなかった検査」で、失格ではない。これを返さないと、片側の文書が対象外のランで
// 「検査して 0 件」と「そもそも検査していない」が区別できず、後者が合格として提示される。
// ledgers（decisions・resolutions・items）が undefined なら発生源の検査を行わない（flow の undefined と同じ扱い）。
function structuralCompact(docs, flow, writesSpec = writesSpecOf(writtenKeys(docs)), ledgers, plan) {
  const origin = ledgers === undefined ? null : originJudge(ledgers, flow, plan)
  const out = []
  const notChecked = []
  const reqDocs = docs.filter((d) => d.kind === 'requirements')
  const specDocs = docs.filter((d) => d.kind === 'specifications')
  // 申告済み TBD の全体集合。固定文書の申告も数える（その TBD は実在するため）。
  const tbdDeclaredAll = new Set(
    docs.flatMap((d) => (d.tbd_items || []).map((t) => t && t.id).filter(Boolean))
  )

  // (1) 文書を跨いだ ID の重複。同じ ID を 2 文書が
  //     定義すると、トレーサビリティ表がどちらを指すか決まらず、紐付け自体が意味を失う。
  const owners = new Map()
  for (const d of docs) {
    for (const id of d.ids) {
      if (!owners.has(id)) owners.set(id, [])
      if (!owners.get(id).includes(d.key)) owners.get(id).push(d.key)
    }
  }
  const fixedKeys = new Set(docs.filter((d) => d.fixed).map((d) => d.key))
  const fixable = (keys) => keys.find((k) => !fixedKeys.has(k)) || keys[0]
  for (const [id, keys] of owners) {
    if (keys.length < 2) continue
    out.push({ c: 'DUP', d: fixable(keys), a: [id, keys] })
  }

  // (1b) TBD ID の文書跨ぎ重複。分割文書は並列で執筆されるため、互いの採番を知らない
  //      writer が同じ TBD-003 を別の論点に振りうる。統合時に片方が黙って消え、
  //      消えた側が blocking だと「聞くべき項目が最初から存在しなかった」ことになる。
  const tbdOwners = new Map()
  for (const d of docs) {
    for (const t of d.tbd_items || []) {
      if (!t || !t.id) continue
      if (!tbdOwners.has(t.id)) tbdOwners.set(t.id, [])
      const rec = tbdOwners.get(t.id)
      if (!rec.some((r) => r.key === d.key)) rec.push({ key: d.key, text: t.text })
    }
  }
  for (const [id, recs] of tbdOwners) {
    if (recs.length < 2) continue
    out.push({ c: 'DUP_TBD', d: fixable(recs.map((r) => r.key)), a: [id, recs.map((r) => r.key), recs[0].text, recs[1].text] })
  }

  if (!reqDocs.length || !specDocs.length) {
    notChecked.push({ c: 'NC_CROSSREF', a: [!reqDocs.length ? 'requirements' : 'specifications'] })
  }
  if (reqDocs.length && specDocs.length) {
    const reqIds = new Set(reqDocs.flatMap((d) => d.ids))
    const specIds = new Set(specDocs.flatMap((d) => d.ids))
    const links = specDocs.flatMap((d) => (d.traceability || []).map((l) => ({ ...l, from: d.key })))
    const linkedReq = new Set(links.map((l) => l.requirement_id).filter(Boolean))
    const linkedSpec = new Set(links.map((l) => l.spec_id).filter(Boolean))

    // 要求 → 仕様の紐付けは仕様書の側が負う。ラン内で書く仕様書が実現する要求文書に限って問う（要求文書だけを書くランや
    // 固定の文書で問うと、そのランでは直せない指摘が blocking に積もり、改稿と監査が上限まで空回りする）。
    // 要求文書と仕様書を同じランで書くときは、書いている要求文書を covers の書き漏らしに左右させない。
    const writingSpecs = specDocs.filter((d) => !d.fixed)
    const covered = new Set(
      writingSpecs.length
        ? [
            ...reqDocs.filter((d) => !d.fixed).map((d) => d.key),
            ...writingSpecs.flatMap((d) => [
              ...(Array.isArray(d.covers) ? d.covers : []),
              ...(d.traceability || []).flatMap((l) => (l.requirement_id && owners.get(l.requirement_id)) || []),
            ]),
          ]
        : []
    )
    for (const id of reqIds) {
      if (linkedReq.has(id)) continue
      const owner = (owners.get(id) || ['requirements'])[0]
      if (!covered.has(owner)) continue
      out.push({ c: 'ORPHAN_REQ', d: owner, a: [id] })
    }
    for (const id of specIds) {
      if (linkedSpec.has(id)) continue
      const owner = (owners.get(id) || ['specifications'])[0]
      out.push({ c: 'ORPHAN_SPEC', d: owner, a: [id] })
    }
    for (const link of links) {
      if (link.requirement_id && !reqIds.has(link.requirement_id)) {
        out.push({ c: 'DANGLING_REQ', d: link.from, a: [link.requirement_id] })
      }
      if (link.spec_id && !specIds.has(link.spec_id)) {
        out.push({ c: 'DANGLING_SPEC', d: link.from, a: [link.spec_id] })
      }
    }
  }

  for (const d of docs) {
    if (!d.markdown) continue

    // (3) 申告された ID 一覧と、本文に実在する ID の突き合わせ。片側にしか現れない ID の集合差分は agent の
    //     自己申告同士を比べているだけなので、本文を独立に見るこの検査が無いと
    //     「本文にあるのに一覧にも表にも載せなかった ID」を検出できない。
    //     固定文書（本ランの対象外・既存本文をそのまま持つもの）は agent の自己申告が
    //     存在しないので、この検査の対象にしない（申告漏れは申告があって初めて定義できる）。
    const re = ID_IN_TEXT[d.kind]
    const kindCode = d.kind === 'requirements' ? 'R' : 'S'
    const inText = new Set(d.markdown.match(re) || [])
    const inList = new Set(d.ids)
    const referenced = new Set(d.referenced || [])
    // 欠番（vacant）は items（実在の項目）にも referenced_ids（他文書参照・体系の例示）にも
    // 属さない第三の類型であり、欠番の列挙は表記規約が要求する記載である。申告（vacant_ids）と
    // 本文の行併記（「欠番」の語と同じ行にある ID）の和で認識する。行単位に絞るのは、文書全体の
    // includes で判定すると「欠番」の語が一度でもあれば全 ID が免除され、本物の申告漏れを
    // 隠すため。この認識が無いと、欠番宣言を持つ文書で ST-UNDECLARED が毎 run 再発する（棄却は run を跨いで
    // 持ち越されないため、検査側で認識しない限り止まらない）。
    const vacantDeclared = new Set(d.vacant || [])
    for (const line of d.markdown.split('\n')) {
      if (!line.includes('欠番')) continue
      for (const id of line.match(re) || []) vacantDeclared.add(id)
    }
    // 欠番と実在の両方に載る ID は矛盾（欠番は「割り当てられていない」の宣言であり、
    // 実在する項目と両立しない）。どちらの申告が正しいか読み手に判断させない。
    for (const id of d.fixed ? [] : new Set(d.vacant || [])) {
      if (!inList.has(id)) continue
      out.push({ c: 'VACANT_CONFLICT', d: d.key, a: [kindCode, id] })
    }
    for (const id of d.fixed ? [] : inText) {
      if (inList.has(id) || referenced.has(id) || vacantDeclared.has(id)) continue
      out.push({ c: 'UNDECLARED', d: d.key, a: [kindCode, id] })
    }
    // (3b) 本文が引く TBD ID と、申告された tbd_items の突き合わせ。(3) と同じ理屈だが、
    //      壊れる先が違う。申告に載らない TBD は blocking の集計から外れるため、
    //      本文に「まだ決まっていない」と書いてあるのに **未提示の blocking が 0 件**という
    //      完成判定を素通りする。決まっていないことを決まった風に提示する状態そのものであり、
    //      このスキルが防ぐと宣言した失敗に該当する。だから agent の判断に委ねず算術で押さえる。
    const tbdInText = new Set(d.markdown.match(TBD_ID_IN_TEXT) || [])
    for (const id of d.fixed ? [] : tbdInText) {
      // 申告は文書を跨いで有効。仕様書が要求文書の TBD を引くのは、ID が文書を跨いで一意で
      // あることの帰結であり正しい参照である。ここを文書ローカルで突き合わせると、その参照が
      // すべて「申告漏れ」に化け、writer が直せない指摘を抱えて改稿枠を空回りさせる。守りたいのは「どの文書にも申告されていない
      // TBD が blocking の集計から外れること」なので、全文書の申告の和で判定する。
      if (tbdDeclaredAll.has(id)) continue
      out.push({ c: 'UNDECLARED_TBD', d: d.key, a: [id] })
    }

    for (const id of d.fixed ? [] : inList) {
      if (inText.has(id)) continue
      out.push({ c: 'PHANTOM', d: d.key, a: [kindCode, id] })
    }

    // (3c) ID 連番の欠番の無申告。欠番そのものは許す（採番を詰める改稿を強制しない）が、
    //      無申告の欠番は「項目が削除された」のか「最初から無い」のか読み手が区別できず、
    //      統合時の取りこぼしと見分けが付かない。本文に「欠番」の語と当該 ID が同じ行に
    //      併記されていれば申告済みとして起票しない（(3) の除外と同じ vacantDeclared 基準。
    //      基準を分けると「(3c) は通るのに (3) が落ちる」行またぎの取りこぼしが生じる）。
    //      固定文書は自己申告（ids）を持たないので対象外。
    const gapPrefixes = new Map()
    for (const id of d.fixed ? [] : d.ids) {
      const m = /^(.*-)(\d+)$/.exec(id)
      if (!m) continue
      if (!gapPrefixes.has(m[1])) gapPrefixes.set(m[1], [])
      gapPrefixes.get(m[1]).push({ n: Number(m[2]), w: m[2].length })
    }
    for (const [gapPrefix, nums] of gapPrefixes) {
      if (nums.length < 2) continue
      const sorted = [...nums].sort((a, b) => a.n - b.n)
      const width = sorted[sorted.length - 1].w
      const present = new Set(sorted.map((e) => e.n))
      for (let n = sorted[0].n + 1; n < sorted[sorted.length - 1].n; n++) {
        if (present.has(n)) continue
        const missingId = `${gapPrefix}${String(n).padStart(width, '0')}`
        if (vacantDeclared.has(missingId)) continue
        out.push({ c: 'GAP', d: d.key, a: [missingId] })
      }
    }

    // (4) 廃止済み規制の語。完全一致なので機械検査が正しい形（agent の善意に載せない）。
    const lower = d.markdown.toLowerCase()
    for (const term of OBSOLETE_TERMS) {
      if (!lower.includes(term)) continue
      out.push({ c: 'OBSOLETE', d: d.key, a: [term, d.key] })
    }
    // DHF は略語。'design history file' が既に検出されていれば同じ記述を 2 件に数えない。
    if (!lower.includes('design history file') && /\bDHF\b/.test(d.markdown)) {
      out.push({ c: 'OBSOLETE_DHF', d: d.key, a: [d.key] })
    }

    // (5) 本文を確認できていない有料規格の条番号引用。規格名の直後に節番号が続く形だけを拾う。
    for (const std of UNVERIFIABLE_STANDARDS) {
      const pattern = new RegExp(`${std}[^。\\n]{0,20}?${CLAUSE_REF}`)
      if (!pattern.test(d.markdown)) continue
      out.push({ c: 'UNVERIFIED', d: d.key, a: [std, d.key] })
    }

    // (6) 品質チェックリストが「機械」と宣言する検査の script 実装。いずれも severity は
    //     degraded（着手は止めない）で、fix は方向のみを示す。機械的に判別できない行は
    //     起票しない — 偽陽性は writer の改稿枠を空回りさせるため、取りこぼしより有害である。
    if (d.kind === 'specifications' && !d.fixed) {
      // (6a) 仕様項目の単位の自己宣言。何を 1 仕様項目とするかを本文の一箇所で宣言していないと、
      //      読み手ごとに項目の切り出し方が変わり、件数・網羅の判定が文書間で揃わない。
      //      宣言の実在だけを機械判定する（宣言内容の妥当性は厳密に判定できないので検査しない）。
      if (!/仕様項目の単位|(1\s*(つの)?|一つの)仕様項目とす/.test(d.markdown)) {
        out.push({ c: 'NOUNIT', d: d.key, a: [d.key] })
      }
    }
    if (d.kind === 'requirements' && !d.fixed) {
      // (6b) 要求文の語尾照合。4 語尾は活用形（五段動詞「含まなければならない」「置かなければ
      //      ならない」等）に対応するため後方一致（なければならない / てはならない /
      //      ことが望ましい / てもよい）で判定する。literal 照合（「〜しなければならない」の
      //      丸ごと一致）は五段動詞の語尾を偽陽性にするので使わない。規範の意図が機械的に
      //      判別できる文だけを起票し、である調の宣言文・表・注記・根拠欄は対象にしない
      //      （除外判定が機械的にできない行も起票しない — 偽陽性回避を優先する）。
      const bodyLines = d.markdown.split('\n')
      const idHeadings = []
      for (let i = 0; i < bodyLines.length; i++) {
        const hm = /^(#{1,6})\s/.exec(bodyLines[i])
        if (!hm) continue
        const hIds = bodyLines[i].match(ID_IN_TEXT.requirements)
        if (hIds) idHeadings.push({ line: i, level: hm[1].length, id: hIds[0] })
      }
      const levelCount = new Map()
      for (const h of idHeadings) levelCount.set(h.level, (levelCount.get(h.level) || 0) + 1)
      let baseLevel = 0
      for (const [lv, c] of levelCount) {
        if (!baseLevel || c > levelCount.get(baseLevel) || (c === levelCount.get(baseLevel) && lv < baseLevel)) baseLevel = lv
      }
      const MODAL_OK = /(なければならない|てはならない|ことが望ましい|てもよい)$/
      const MODAL_INTENT = /(すべきである|すべきだ|する必要がある|することとする|ものとする|推奨する|推奨される|必須である|すること)$/
      for (let k = 0; k < idHeadings.length; k++) {
        if (idHeadings[k].level !== baseLevel) continue
        const start = idHeadings[k].line + 1
        let end = bodyLines.length
        for (let i = start; i < bodyLines.length; i++) {
          if (/^#{1,6}\s/.test(bodyLines[i])) { end = i; break }
        }
        let sent = 0
        for (let i = start; i < end; i++) {
          const t = bodyLines[i].trim()
          if (!t || /^[|>\-*`#!（(※]/.test(t) || /^注/.test(t) || t.includes('根拠')) continue
          for (const s of t.split('。')) {
            const body = s.trim()
            if (!body) continue
            sent++
            if (MODAL_OK.test(body)) continue
            if (!MODAL_INTENT.test(body)) continue
            out.push({ c: 'MODAL', d: d.key, a: [idHeadings[k].id, sent, body.slice(-40)] })
          }
        }
      }
      // (6c) ID を含む見出しのレベルが文書内で不統一。基準レベル（最頻値。同数なら浅い方）
      //      以外に ID 見出しが散在すると、読み手が「章の中の区分」と「個別項目」を階層で
      //      見分けられず、目次の機械生成でも構造が崩れる。
      if (levelCount.size > 1) {
        for (const h of idHeadings) {
          if (h.level === baseLevel) continue
          out.push({ c: 'IDHEADING', d: d.key, a: [h.id, h.level, baseLevel] })
        }
      }
      // (6d) 解消条件の無い blocking TBD。何が決まればこの項目が解消するかが書かれていないと、
      //      「着手を止める」とだけ言われた読み手は先へ進む条件を知れない。「解消」の語の
      //      実在で機械判定する（申告 text か、本文中で当該 ID と同じ行にあるかのいずれか）。
      for (const t of d.tbd_items || []) {
        if (!t || !t.blocking || !t.id) continue
        if (String(t.text || '').includes('解消')) continue
        if (bodyLines.some((ln) => ln.includes(t.id) && ln.includes('解消'))) continue
        out.push({ c: 'TBD_NORESOLVE', d: d.key, a: [t.id] })
      }
    }
  }


  // (7) 根拠の所在。納品文書の本文には根拠句を書かない規約（doc-principles/doc-structure.md §4）に
  //     したため、「どの記述がどこから来たか」は meta の trace にしか無い。trace が
  //     欠けた項目は、本文からも返り値からも根拠を辿れず、出所不明の断定と区別できない。
  //     ここを検査しないと、本文から根拠句を消した瞬間に grounding の監査の入力が消え、
  //     指摘 0 件が「健全」に化ける。
  for (const d of docs) {
    if (d.fixed) continue
    if (!Array.isArray(d.trace)) {
      notChecked.push({ c: 'NC_TRACE', a: [d.key] })
    } else {
      const traced = new Set(d.trace.map((t) => t && t.item_id).filter(Boolean))
      for (const id of d.ids) {
        if (traced.has(id)) continue
        out.push({ c: 'NO_EVIDENCE', d: d.key, a: [id] })
      }
      // (7b) 要求の発生源。trace があっても、run の中で決めたことだけを根拠にした要求は依頼者の要求ではない（doc-principles/doc-kinds.md §11.1）。
      //      trace の無い項目は (7) が持つ。
      if (origin && d.kind === 'requirements') {
        for (const id of d.ids) {
          const own = d.trace.filter((t) => t && t.item_id === id)
          if (own.length && !origin.item(id, own)) out.push({ c: 'REQ_NO_ORIGIN', d: d.key, a: [id, writesSpec] })
        }
      }
    }
  }

  // (8) 本文に混ざった非規範の記述。納品文書に置いてよいのは規範文・ID・上位/姉妹文書への
  //     参照・自明でない規則の 1 文 inline の why だけである。根拠句・決定ログ・採らなかった
  //     案・未確定事項の章は、読み手（後続の実装者と AI）が従うべき規範を薄めるだけであり、
  //     経緯は git commit / PR 本文に残す。文字列は旧規約が定めていた定型なので機械照合できる。
  const NON_NORMATIVE = [
    { re: /（既定[:：]/, what: '決定ログの出所表記' },
    { re: /（スキル既定[:：]/, what: 'スキル既定の出所表記' },
    { re: /^#{1,6}\s*(決定ログ|決定の記録|検討の経緯|採用しなかった案|代替案の検討|未確定事項|TBD)\s*$/, what: '経緯・未確定事項の章' },
  ]
  for (const d of docs) {
    if (d.fixed || !d.markdown) continue
    for (const p of NON_NORMATIVE) {
      const hit = String(d.markdown).split('\n').find((ln) => p.re.test(ln))
      if (!hit) continue
      out.push({ c: 'NON_NORMATIVE', d: d.key, a: [p.what, hit.trim().slice(0, 60), d.key] })
    }
  }

  // (9) 状態 × イベント表・判定表・工程の流れ（flow）の閉包。文書内の整合と閉包の欠陥であり、
  //     依頼者に聞く論点ではない（writer が表と項目を直せば閉じる）。
  const formal = formalCompact(docs, flow, writesSpec, origin)
  out.push(...formal.findings)
  notChecked.push(...formal.not_checked)

  // 同じ種別・同じ文書が続く指摘を 1 要素にまとめる（ORPHAN / GAP は数百件が連続する）。
  const grouped = []
  for (const f of out) {
    const last = grouped[grouped.length - 1]
    if (last && last.c === f.c && last.d === f.d) last.a.push(f.a)
    else grouped.push({ c: f.c, d: f.d, a: [f.a] })
  }
  return { findings: grouped, not_checked: notChecked }
}

// canonicalJson: キーを並べ替えた JSON。中身が同じなら同じ文字列になる形で digest を取る
// （snapshot・diff・tree-digest の digest がキー順や空白で揺れないようにする）。
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

function headingIndex(md) {
  const lines = String(md || '').split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const heads = []
  let inFence = false
  lines.forEach((ln, i) => {
    if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
    const m = !inFence && /^(#{2,4})\s/.exec(ln)
    if (m) heads.push({ level: m[1].length, start: i + 1, heading: ln.trim() })
  })
  return heads.map((h, k) => {
    const next = heads.slice(k + 1).find((x) => x.level <= h.level)
    return { ...h, end: next ? next.start - 1 : lines.length }
  })
}

const indexName = (key) => String(key).replace(/[^A-Za-z0-9._-]+/g, '__')

// WORKSPACE_TEXT_BEGIN
const WORKSPACE_TEXT = {
  DECISION_UNAPPLIED: (itemId, decisionId, items) => ({
    id: `ST-DECISION-UNAPPLIED-${decisionId}`,
    location: itemId,
    quote: decisionId,
    issue: `決定 ${decisionId} が名指す項目（${items.join('・')}）を持つ文書の、どの項目にも節にも、その決定の trace が無い。決定が本文に入っていないか、入れたのに根拠を申告していない。`,
    fix: `${decisionId} の値を名指す項目の本文に当て、当てた項目か節の trace に { kind: "decision", ref: "${decisionId}" } を申告する。`,
  }),
  ABBREV_ID: (where, token, id) => ({
    id: `ST-ABBREV-ID-${where}-${token}`,
    location: where,
    quote: token,
    issue: `「${token}」は ${id} の略記に見える。略記は参照先の実在の検査を素通りするので、読み手も機械もどの項目を指すかを確かめられない。`,
    fix: `「${token}」を「${id}」に書き換える。別の項目を指すなら、その項目 ID を正しい形で書く。`,
  }),
  DOC_FLOW_TABLE: (itemId, flowId, name, docValues, flowValues) => ({
    id: `ST-DOC-FLOW-TABLE-${itemId}-${flowId}-${name}-${docValues}`,
    location: itemId,
    quote: `${name} = ${docValues}`,
    issue: `項目 ${itemId} の条件「${name}」の値（${docValues}）が、trace が指す流れの判断 ${flowId} の入力の値（${flowValues}）と違う。同じ判断に流れと本文が別の値を定めている。`,
    fix: `本文の「> 条件の値:」と表を ${flowId} の値の集合に揃える。流れの側が誤っているなら、その要素を直す役（flow-framer）へ戻す。`,
  }),
  GLOSSARY_BACKREF: (where, term, specId) => ({
    id: `ST-GLOSSARY-BACKREF-${where}-${term}-${specId}`,
    location: where,
    quote: term,
    issue: `用語表の「${term}」は定義を ${specId} に置くと示すが、${specId} の本文にその語が無い。読み手が定義を辿れない。`,
    fix: `${specId} の本文に「${term}」の定義を書くか、用語表の行の参照先を定義のある項目に直す。`,
  }),
  HOLD_PROPAGATION: (itemId, heldId, rs) => ({
    id: `ST-HOLD-PROPAGATION-${itemId}-${rs}`,
    location: itemId,
    quote: heldId,
    severity: 'degraded',
    issue: `この run で変えた項目 ${itemId} が、保持規則 ${rs} の触れる項目 ${heldId} を参照するが、${rs} も「裁定が下るまで」の文も持たない。保持中の論点を断定していないかを確かめる。`,
    fix: `${itemId} が ${heldId} の保持中の論点に触れるなら、${rs} の保持規則に従う文にする。触れないなら直さない。`,
  }),
  FIELD_SPELLING: (itemId, field, n) => ({
    id: `ST-FIELD-SPELLING-${itemId}-${field}-${n}`,
    location: itemId,
    quote: field,
    severity: 'degraded',
    issue: `項目 ${itemId} は \`${field}\` の要素を日本語の名前で ${n} 項目と述べるが、同じ文にキーの綴りが無い。実装者がキーの名前を決められない。`,
    fix: `要素のキーをコードスパンで並べる（例: \`{a, b}\`）。`,
  }),
  AMBIGUOUS: (docKey, itemId, word, quote) => ({
    id: `ST-AMBIGUOUS-${docKey}-${itemId}-${word}`,
    location: itemId,
    quote,
    issue: `項目 ${itemId} の文に曖昧語「${word}」がある。どこからが満たしたことになるかが読み手で割れ、テストを設計できない。`,
    fix: '測定できる形（値・単位・境界を含むか・超えたときの挙動）に書き換える。値が決まっていないなら数値を置かず、未決として扱う（doc-principles/req-writing.md §2・§2.6）。',
  }),
  TBD_ASSERT: (docKey, tbdId, where, quote) => ({
    id: `ST-TBD-ASSERT-${docKey}-${tbdId}-${where}`,
    location: where,
    quote,
    issue: `開いている未決 ${tbdId} に触れる文が、裁定を待つ形ではなく断定で終わっている。決まっていないことを決まったこととして書くと、読み手はそれを要求として実装する。`,
    fix: `裁定が下るまで何をしてはならないか（保持規則）の形に書き換える（例:「${tbdId} の裁定が下るまで、〜してはならない」）。${tbdId} が裁定済みなら、開いている未決の一覧から外すよう返り値で伝える。`,
  }),
  REF_UNDEFINED: (docKey, id) => ({
    id: `ST-REF-UNDEFINED-${docKey}-${id}`,
    location: '本文',
    quote: id,
    issue: `本文が ${id} を参照しているが、workspace のどの文書にも ${id} を見出しに持つ項目が無く、欠番の申告も無い。読み手は参照先の中身を確認できない。`,
    fix: `${id} を見出しに持つ項目を置くか、参照を実在する ID に直す。欠番なら「欠番」の語と同じ行に ${id} を書く。`,
  }),
}
// WORKSPACE_TEXT_END

// LINT_TEXT: writer に知らせるだけの指摘。draft の check は常に lint を返し、findings・blocking・digest には入れない
// （司令塔と監査はそれらの数で止まるので、止める規則でない指摘を混ぜない）。
// LINT_TEXT_BEGIN
const LINT_TEXT = {
  LINT_TABLE_ELSEWHERE: (itemId, docKey, phrase) => ({
    id: `LINT-TABLE-ELSEWHERE-${docKey}-${itemId}`,
    location: itemId,
    quote: phrase,
    issue: `項目 ${itemId} の文が「${phrase}」と表を指すのに、${itemId} の節（次の同じか浅い見出しか、ID を持つ見出しまで。コードの囲みの中は除く）に表が無い。表が別の項目の見出しの下にあると、監査役は表をその項目の規範として読む。`,
    fix: `表を ${itemId} の見出しの下に移すか、別の項目の表を指すなら「${phrase}」をその項目の ID で書き直す。`,
  }),
}
// LINT_TEXT_END

// CARRY_FILE: 保存した文書の開いている TBD の正本（保存先では文書の .md を .tbd.json に替えたファイル）を place が W に置いた写し。
// 正本を置く理由は doc-principles/trace-ids.md §4。
const CARRY_SUFFIX = '.tbd.json'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

const digestOf = (value) => sha256(canonicalJson(value))

const listOf = (value, key) => (Array.isArray(value) ? value : value && Array.isArray(value[key]) ? value[key] : [])

// ITEM_LOCAL: 指摘の帰属先の項目の本文か trace だけで決まる検査の ID の接頭辞。ST-ABBREV-ID- は、区間の本文と全ての文書の ID の集合
// （当たる ID が 1 つか）で決まる。区間が変わらなければ改訂の誤りではないので、ここに入れる。
const ITEM_LOCAL = ['ST-NO-EVIDENCE-', 'ST-REQ-NO-ORIGIN-', 'ST-MODAL-', 'ST-AMBIGUOUS-', 'ST-ABBREV-ID-']

// NEVER_PREEXISTING: 項目に帰属するが、prd-graph の事実に無いもの（開いている TBD の集合・flow の要素）に依存する検査。影響の範囲で
// この run が原因でないと言えないので、既存の指摘にしない。
const NEVER_PREEXISTING = ['ST-TBD-ASSERT-', 'ST-FLOW-UNKNOWN-REF-', 'ST-DECISION-UNAPPLIED-', 'ST-DOC-FLOW-TABLE-']

// GRAPH_CODES: prd-graph check が返す種別（文面は WORKSPACE_TEXT）。crates/prd-graph/src/checks.rs の Finding.code と一致させる。
const GRAPH_CODES = ['DECISION_UNAPPLIED', 'ABBREV_ID', 'DOC_FLOW_TABLE', 'GLOSSARY_BACKREF', 'HOLD_PROPAGATION', 'FIELD_SPELLING']

function tbdItemOk(t) {
  return Boolean(
    t && typeof t === 'object' && !Array.isArray(t) && Object.keys(t).every((k) => META_FIELDS.tbd.includes(k)) &&
      typeof t.id === 'string' && new RegExp(`^${TBD_ID_IN_TEXT.source}$`).test(t.id) && typeof t.text === 'string' && t.text.trim() && typeof t.blocking === 'boolean' &&
      (t.candidates === undefined || (Array.isArray(t.candidates) && t.candidates.every((c) => typeof c === 'string')))
  )
}

function carryShapeOk(data) {
  const tbd = data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).join() === 'tbd' ? data.tbd : null
  return Array.isArray(tbd) && tbd.length > 0 && tbd.every(tbdItemOk) && new Set(tbd.map((t) => t.id)).size === tbd.length
}

// itemSections: 区間の text は末尾の空白行を落とす（項目の間の空行の出し入れを変更と数えないため）。
function itemSections(md, kind) {
  const lines = String(md || '').split('\n')
  const out = []
  const seen = new Map()
  let inFence = false
  let cur = { heading: null, start: 1, lines: [] }
  const close = () => {
    if (cur.heading === null && !cur.lines.some((l) => l.trim())) return
    const ids = cur.heading ? cur.heading.match(ID_IN_TEXT[kind]) || [] : []
    const base = ids.length ? ids[0] : `§${cur.heading === null ? '(冒頭)' : cur.heading.replace(/^#+\s*/, '').trim()}`
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    out.push({ key: n > 1 ? `${base}#${n}` : base, id: ids.length ? ids[0] : null, start: cur.start, lines: cur.lines, text: cur.lines.join('\n').replace(/\s+$/, '') })
  }
  lines.forEach((ln, i) => {
    if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
    else if (!inFence && /^#{1,6}\s/.test(ln)) {
      close()
      cur = { heading: ln.trim(), start: i + 1, lines: [] }
    }
    cur.lines.push(ln)
  })
  close()
  return out
}

// docItems: snapshot に載せる項目ごとの hash。ID の項目は本文の区間とその項目の trace を合わせて hash する
// （根拠だけを差し替えた変更も監査の範囲に入れるため）。TBD の候補は TBD の ID を key にし、meta の残りは
// 「<文書>§(meta)」にまとめる。ID を持たない区間の key には文書キーを前に付ける（文書を跨いで一意にするため）。
function docItems(d) {
  const meta = d.meta || {}
  const trace = Array.isArray(meta.trace) ? meta.trace : []
  const secs = itemSections(d.markdown, d.kind)
  const idKeys = new Set(secs.filter((s) => s.id && s.key === s.id).map((s) => s.id))
  const items = {}
  for (const s of secs) {
    const own = s.id && s.key === s.id
    items[own ? s.key : `${d.key}${s.key}`] = digestOf({ text: s.text, trace: own ? trace.filter((t) => t && t.item_id === s.id) : [] })
  }
  if (d.meta) {
    const tbd = Array.isArray(meta.tbd) ? meta.tbd : []
    for (const t of tbd) if (t && t.id) items[String(t.id)] = digestOf(t)
    const rest = { ...meta, trace: trace.filter((t) => !t || !idKeys.has(t.item_id)), tbd: tbd.filter((t) => !t || !t.id) }
    items[`${d.key}§(meta)`] = digestOf(rest)
  }
  return items
}

// snapshotOf: { 文書キー: { 項目 key: hash } }。この形の digest が tree digest であり、snapshot --save が
// 返す digest と tree-digest が返す digest は、同じ木なら同じ文字列になる（ラベルやパスを入れない）。
function snapshotOf(wsDocs) {
  return Object.fromEntries(wsDocs.map((d) => [d.key, docItems(d)]))
}

// traceabilityOf: 両方の ID が揃わない行は紐付けとして数えない（片側だけの行を数えると、根拠の無い仕様項目が
// 「紐付け済み」に化ける）。
function traceabilityOf(md) {
  const links = []
  const lines = new Set()
  for (const sec of sectionsOf2(md)) {
    for (const t of tablesOf(sec)) {
      const rc = t.header.findIndex((c) => /要求\s*ID/.test(c))
      const sc = t.header.findIndex((c) => /仕様(項目)?\s*ID/.test(c))
      if (rc < 0 || sc < 0) continue
      lines.add(t.line)
      for (const r of t.rows) {
        lines.add(r.line)
        const reqs = String(r.cells[rc] || '').match(ID_IN_TEXT.requirements) || []
        const specs = String(r.cells[sc] || '').match(ID_IN_TEXT.specifications) || []
        for (const q of reqs) for (const s of specs) links.push({ requirement_id: q, spec_id: s })
      }
    }
  }
  return { links, lines }
}

// deriveDocs: この導出では申告と本文の突き合わせ（UNDECLARED / PHANTOM）は起こりえないので、
// 代わりに参照先の実在を REF_UNDEFINED で検査する。
function deriveDocs(wsDocs) {
  return wsDocs.map((d) => {
    const secs = itemSections(d.markdown, d.kind)
    const ids = [...new Set(secs.map((s) => s.id).filter(Boolean))]
    const idSet = new Set(ids)
    const inText = [...new Set(d.markdown.match(ID_IN_TEXT[d.kind]) || [])]
    // reset が写しから書いたままの meta は、meta の無い既存文書と同じく trace を未検査にする（根拠は前のランの W にしか無い。根拠なしとして数えると、
    // 写しを持つだけで全項目が blocking の指摘になる）。writer が一度でも meta を書き換えれば、写しの無い文書と同じく検査する。
    const trace = !d.meta || d.resetMeta ? undefined : Array.isArray(d.meta.trace) ? d.meta.trace : []
    const tr = d.kind === 'specifications' ? traceabilityOf(d.markdown) : { links: [], lines: new Set() }
    return {
      key: d.key,
      kind: d.kind,
      topic: d.topic,
      path: d.path,
      markdown: d.markdown,
      ids,
      referenced: inText.filter((id) => !idSet.has(id)),
      vacant: [],
      traceability: tr.links,
      traceLines: tr.lines,
      tbd_items: d.meta && Array.isArray(d.meta.tbd) ? d.meta.tbd : [],
      trace,
      flow_refs: (trace || []).filter((t) => t && t.kind === 'flow' && t.ref).map((t) => ({ item_id: t.item_id, ref: t.ref })),
      fixed: Boolean(d.meta && d.meta.fixed),
    }
  })
}

// 曖昧語。偽陽性は writer の内部ループを空回りさせるので、複合語の
// 一部になる語（同等・等しい・これまで など）は外す。「まで」と「前後」は数量に付いたときだけ拾う
// （「裁定が下るまで」は保持規則の定型であり、境界の曖昧さではない）。
const AMBIGUOUS_JA = [
  ['適切', /適切[にな]/],
  ['必要に応じて', /必要に応じて/],
  ['可能な限り', /可能な限り/],
  ['柔軟に', /柔軟に/],
  ['速やかに', /速やかに/],
  ['原則として', /原則として/],
  ['等', /(?<![同平均対上高初劣優一二三中下特何彼])等(?![しくい価号級式分辺間])/],
  ['など', /など/],
  ['十分な', /十分な/],
  ['適宜', /適宜/],
  ['基本的に', /基本的に/],
  ['高速に', /高速に/],
  ['使いやすい', /使いやすい/],
  ['安定した', /安定した/],
  ['極力', /極力/],
  ['なるべく', /なるべく/],
  ['場合によっては', /場合によっては/],
  ['想定される', /想定される/],
  ['考慮する', /考慮す/],
  ['まで', /\d[\d.,]*\s*[^\s\d。、）)]{0,4}まで/],
  ['最大', /最大/],
  ['最小', /最小/],
  ['程度', /程度/],
  ['前後', /\d[\d.,]*\s*[^\s\d。、）)]{0,4}前後/],
]

const AMBIGUOUS_EN =
  /\b(minimi[sz]e|maximi[sz]e|optimi[sz]e|fast|prompt|quick|rapid|user-friendly|easy|intuitive|sufficient|adequate|appropriate|approximately|about|around|usually|typically|normally|as needed|as required|if necessary|etc|and so on|including but not limited to)\b/i

const CJK = /[぀-ヿ㐀-鿿]/

// 開いている TBD に触れる文の断定。裁定を待つ語（まで・裁定・解消 など）を含まず、禁止・許容以外の
// 断定の語尾（〜しなければならない・〜する・〜である など）で終わる文だけを拾う。名詞で終わる文
// （「TBD-X を参照」）は断定とも保持とも読めないので拾わない（偽陽性より取りこぼしを選ぶ）。
const HOLD_MARKER = /(まで|裁定|決まる|決まっ|決まら|解消|保留|未定|未決|未確定)/

const HOLD_END = /(てはならない|てもよい)$/

const ASSERT_END = /(なければならない|ことが望ましい|ない|です|ます|である|だ|た|[うくぐすつぬぶむる])$/

function sentencesOf(line) {
  return line.split('。').map((s) => s.trim()).filter(Boolean)
}

function workspaceExtraCompact(docs, openTbd) {
  const out = []
  const defined = new Set(docs.flatMap((d) => d.ids))
  const vacantAll = new Set()
  for (const d of docs) {
    for (const ln of d.markdown.split('\n')) {
      if (!ln.includes('欠番')) continue
      for (const re of Object.values(ID_IN_TEXT)) for (const id of ln.match(re) || []) vacantAll.add(id)
    }
  }
  // 参照先の種別の文書が 1 つも無いときは、その種別の参照を検査しない（NC_CROSSREF と同じ理由。
  // 要求文書を書く前の仕様書では、要求 ID の参照がすべて未定義に化ける）。
  const kindsPresent = new Set(docs.map((d) => d.kind))
  const open = new Set(openTbd)
  for (const d of docs) {
    if (d.fixed) continue
    const refSeen = new Set()
    let inFence = false
    d.markdown.split('\n').forEach((ln, i) => {
      if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
      if (inFence || /^\s*(```|~~~)/.test(ln) || d.traceLines.has(i + 1)) return
      for (const [kind, re] of Object.entries(ID_IN_TEXT)) {
        if (!kindsPresent.has(kind)) continue
        for (const id of ln.match(re) || []) {
          if (defined.has(id) || vacantAll.has(id) || refSeen.has(id)) continue
          refSeen.add(id)
          out.push({ c: 'REF_UNDEFINED', d: d.key, a: [d.key, id] })
        }
      }
    })
    for (const s of itemSections(d.markdown, d.kind)) {
      const where = s.id || s.key
      const ambSeen = new Set()
      const tbdSeen = new Set()
      let fence = false
      s.lines.forEach((ln, k) => {
        if (/^\s*(```|~~~)/.test(ln)) {
          fence = !fence
          return
        }
        const t = ln.trim()
        if (fence || !t || k === 0 && /^#/.test(t) || /^>/.test(t)) return
        const isTable = t.startsWith('|')
        for (const sent of sentencesOf(t)) {
          if (s.id) {
            const words = CJK.test(sent) ? AMBIGUOUS_JA.filter(([, re]) => re.test(sent)).map(([w]) => w) : [(sent.match(AMBIGUOUS_EN) || [])[1]].filter(Boolean).map((w) => w.toLowerCase())
            for (const w of words) {
              if (ambSeen.has(w)) continue
              ambSeen.add(w)
              out.push({ c: 'AMBIGUOUS', d: d.key, a: [d.key, s.id, w, sent.slice(-60)] })
            }
          }
          if (isTable) continue
          const body = sent.replace(/[（(][^（）()]*[）)]\s*$/, '').replace(/[。．.、,\s]+$/, '')
          if (HOLD_MARKER.test(sent) || HOLD_END.test(body) || !ASSERT_END.test(body)) continue
          for (const id of sent.match(TBD_ID_IN_TEXT) || []) {
            if (!open.has(id) || tbdSeen.has(id)) continue
            tbdSeen.add(id)
            out.push({ c: 'TBD_ASSERT', d: d.key, a: [d.key, id, where, sent.slice(-60)] })
          }
        }
      })
    }
  }
  return out
}

// docLintCompact: 項目の節は、その見出しより深い見出し（小見出しの下の表を含む）を越え、同じか浅い見出しか ID を持つ見出しで終わる。
// 表の前の語は閉集合にする（任意の語を許すと「以下の内容を公表」の公表・代表を拾う）。後の「示・記・現…」は「次の表示」「以下の表現」を除く。
const TABLE_KINDS = ['判定', '対応', '一覧', '決定', '条件', '状態遷移', '状態', 'イベント', '対照', '比較', '項目']

const TABLE_POINTER = new RegExp(`(?:(?:次|以下)の(?:${TABLE_KINDS.join('|')})?表|次に示す表|下記の表|下表)(?![示記現面明情す])`)

function docLintCompact(docs) {
  const out = []
  const unquote = (ln) => ln.replace(/^\s*>\s?/, '')
  for (const d of docs) {
    const lines = d.markdown.split('\n')
    let inFence = false
    const body = lines.map((ln) => {
      const fence = /^\s*(```|~~~)/.test(ln)
      if (fence) inFence = !inFence
      return fence || inFence ? '' : ln
    })
    const heads = body.map((ln, i) => [i, /^(#{1,6})\s/.exec(ln)]).filter(([, m]) => m).map(([i, m]) => ({ i, depth: m[1].length, id: (body[i].match(ID_IN_TEXT[d.kind]) || [])[0] || null }))
    heads.forEach((h, k) => {
      if (!h.id) return
      const end = heads.slice(k + 1).find((x) => x.depth <= h.depth || x.id)
      const sec = body.slice(h.i + 1, end ? end.i : body.length)
      const m = TABLE_POINTER.exec(sec.join('\n'))
      if (!m) return
      const hasTable = sec.some((ln, j) => cellsOf(unquote(ln)) && isSeparator(cellsOf(unquote(sec[j + 1] || ''))))
      if (!hasTable) out.push({ c: 'LINT_TABLE_ELSEWHERE', d: d.key, a: [h.id, d.key, m[0]] })
    })
  }
  return out
}

function groupCompact(list) {
  const seen = new Set()
  const grouped = []
  for (const f of list) {
    const k = canonicalJson([f.c, f.d, f.a])
    if (seen.has(k)) continue
    seen.add(k)
    const last = grouped[grouped.length - 1]
    if (last && last.c === f.c && last.d === f.d) last.a.push(f.a)
    else grouped.push({ c: f.c, d: f.d, a: [f.a] })
  }
  return grouped
}

function expandWorkspace(compact, table = { ...FINDING_TEXT, ...WORKSPACE_TEXT }) {
  const make = (c, args) => {
    const t = table[c]
    if (!t) throw new Error(`構造検査の未知の種別です: ${JSON.stringify(c)}`)
    return t(...(args || []))
  }
  const findings = []
  for (const g of compact.findings || []) {
    for (const args of (g && g.a) || []) {
      const t = make(g.c, args)
      findings.push({ id: t.id, document: g.d, location: t.location, quote: t.quote, ...(t.severity ? { severity: t.severity } : {}), issue: t.issue, fix: t.fix })
    }
  }
  return { findings, not_checked: (compact.not_checked || []).map((n) => make(n && n.c, n && n.a)) }
}

const supersededIds = (resolutions) =>
  new Set(
    listOf(resolutions, 'resolutions')
      .flatMap((r) => (r && r.supersedes != null ? [].concat(r.supersedes) : []))
      .map((x) => String(x).trim())
      .filter(Boolean)
  )


// index: INDEX は本体の写しなので、手で書くと必ず本体と drift する。司令塔はこの
// ファイルを保存先へ逐語で写すだけにする（司令塔が文を書かないため）。
const cellOf = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

// 文書一覧の行は本文だけから導出する（doc-principles/doc-split.md §6）。
const NO_SECTION = '（節なし）'

function headingWalk(md, kind) {
  let inFence = false
  const stack = []
  const out = { title: null, sections: [] }
  for (const ln of String(md || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(ln)) inFence = !inFence
    if (inFence) continue
    const m = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(ln)
    if (!m) continue
    const level = m[1].length
    const text = m[2]
    if (level === 1 && out.title === null) out.title = text
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop()
    if ((text.match(ID_IN_TEXT[kind]) || []).length) {
      const parent = [...stack].reverse().find((h) => h.level > 1 && !(h.text.match(ID_IN_TEXT[kind]) || []).length)
      const name = parent ? parent.text : NO_SECTION
      if (!out.sections.includes(name)) out.sections.push(name)
    }
    stack.push({ level, text })
  }
  if (out.sections.length === 1 && out.sections[0] === NO_SECTION) out.sections = []
  return out
}

// 欠番を並べるのは先頭のこの件数まで。誤記の大きな番号が 1 つあるだけで、行が数万件の欠番で埋まるのを防ぐ。
const GAPS_SHOWN = 10

function idRanges(ids) {
  const groups = new Map()
  for (const id of ids) {
    const m = /^(.*-)(\d+)$/.exec(id)
    if (!m) continue
    const g = groups.get(m[1]) || { width: 0, nums: new Set() }
    g.width = Math.max(g.width, m[2].length)
    g.nums.add(Number(m[2]))
    groups.set(m[1], g)
  }
  return [...groups].map(([prefix, g]) => {
    const nums = [...g.nums].sort((a, b) => a - b)
    const pad = (n) => String(n).padStart(g.width, '0')
    const first = Math.min(1, nums[0])
    const last = nums[nums.length - 1]
    const missing = last - first + 1 - nums.length
    const shown = []
    for (let n = first; n < last && shown.length < GAPS_SHOWN; n++) if (!g.nums.has(n)) shown.push(pad(n))
    const range = last > first ? `${prefix}${pad(first)}〜${pad(last)}` : `${prefix}${pad(last)}`
    if (!missing) return range
    return `${range}、欠番は ${shown.join('・')}${missing > shown.length ? ` ほか ${missing - shown.length} 件` : ''}`
  })
}

export {
  OBSOLETE_TERMS,
  ID_IN_TEXT,
  TBD_ID_IN_TEXT,
  ANY_ID_IN_TEXT,
  idsIn,
  lineTotal,
  changedLineRanges,
  FINDING_TEXT,
  WORKSPACE_TEXT,
  LINT_TEXT,
  expandStructural,
  sectionsOf2,
  stateDiagramOf,
  tablesOf,
  conditionDecls,
  formalCompact,
  structuralCompact,
  writesSpecOf,
  originJudge,
  passedResolutions,
  canonicalJson,
  sha256,
  digestOf,
  listOf,
  headingIndex,
  indexName,
  CARRY_SUFFIX,
  ITEM_LOCAL,
  NEVER_PREEXISTING,
  GRAPH_CODES,
  tbdItemOk,
  carryShapeOk,
  itemSections,
  docItems,
  snapshotOf,
  traceabilityOf,
  deriveDocs,
  workspaceExtraCompact,
  docLintCompact,
  groupCompact,
  expandWorkspace,
  headingWalk,
  idRanges,
  supersededIds,
  NO_SECTION,
}
