export const meta = {
  name: 'prd-spec-run',
  description: 'prd-spec の波を流す',
  whenToUse: 'prd-spec から呼ぶ。直接は起動しない',
  phases: [
    { title: 'Intake', detail: '段 1: 依頼を確定・決定・未決に仕分け、目的（as-is / to-be）と分割と writer の単位を決める。as-is は現物の事実を subject の要素ごとに起票する' },
    { title: 'Flow', detail: '段 2: 出典付きの流れを描き、閉包を検査する' },
    { title: 'Resolve', detail: '段 3・3v: 未決と組を裁定し、独立に検証する（差し戻しは 1 回）' },
    { title: 'Answers', detail: '段 3a・3b・3a\': 依頼者の回答を流れと裁定に当て、最初のゲートの後は回答で flow と機械を組み直す（最初のゲートは初稿の前）' },
    { title: 'Draft', detail: '段 4: writer の単位ごとに初稿を書く（依存の向きに順番、独立な単位は並列）' },
    { title: 'Audit', detail: '段 5: implementer・grounding を文書ごと、cross-doc を全文書で 1 回当てる' },
    { title: 'Decide', detail: '段 6: 決定が要る指摘と新しい TBD を裁定する' },
    { title: 'Revise', detail: '段 7・8: 改稿し、変えた範囲だけを監査する（収束の条件と上限の定数で回す）' },
    { title: 'Report', detail: '段 9: 収束せずに止まったときは残った論点を保持規則にする。to-be で現物があれば収束の後に実装との食い違いを一覧にする（事後報告は司令塔が doc_check report で導出する）' },
  ],
}

// 段の順序・起動の条件・上限・返り値の検査と引き継ぎだけを持つ（schemas/role-map.md の prd-spec.js の行）。
// ファイルは読めないので、分岐に使う値はすべて agent の返り値から受け取り、next_args の state に載せる。
// state に載せるのは ID・件数・digest だけにする（why は references/workflow-io.md §1）。
// state は plain JSON に限る。Map・Set・class を pipeline / parallel の境界や返り値に載せると、runtime で中身が失われる。

// ROLE_OPTS: 全役に既定を置く。省略するとセッションの設定を継承し、全呼び出しが最重量で走って利用上限に達する。
// 深さは、作る役をそれを確かめる役より浅くしない（浅い役が書いた欠陥は、深い役が指摘しても直す側が同じ浅さで直すので収束しない）。
// intake・flowFramer・resolver・verifier は作る側と確かめる側が同じ深さで組む。surveyor は現物を網羅して読む役で、確かめるのは put の
// 逐語の照合と grounding（high）なので high にする。writer は確かめる implementer・grounding・crossDoc と同じ high にする。crossDoc は
// 文書の間の食い違いを見る唯一の役なので、ほかの監査役より軽くしない。flowCheck は判断せず stdout を写すだけなので最も軽くする。
// 値は既定であって、E2 の実測で較正する（tests が上の大小の関係を不変条件として照合する）。
const ROLE_OPTS = {
  intake: { model: 'opus', effort: 'medium' },
  surveyor: { model: 'opus', effort: 'high' },
  flowFramer: { model: 'opus', effort: 'medium' },
  resolver: { model: 'opus', effort: 'medium' },
  verifier: { model: 'opus', effort: 'medium' },
  writer: { model: 'opus', effort: 'high' },
  implementer: { model: 'opus', effort: 'high' },
  grounding: { model: 'opus', effort: 'high' },
  crossDoc: { model: 'opus', effort: 'high' },
  flowCheck: { model: 'sonnet', effort: 'low' },
}

// ROLE_FILES: 役の名前から agents/ のファイル名（拡張子なし）。読む契約の節の表は doc_check の CONTRACT_SECTIONS が持ち、contract --role に
// このファイル名を渡す（節の一覧を script に写すと、片方だけ直されて役が読む節がずれる）。
const ROLE_FILES = {
  intake: 'intake',
  surveyor: 'surveyor',
  flowFramer: 'flow-framer',
  resolver: 'resolver',
  verifier: 'resolver-verifier',
  writer: 'writer',
  implementer: 'implementer',
  grounding: 'grounding',
  crossDoc: 'cross-doc',
  flowCheck: 'flow-check',
}

// 上限は暴走を止めるためだけに置く。止まる条件は収束（残りが 0 か、減らなくなった）で、回数で打ち切ると連鎖が途中で止まるだけで項目は直らない。
const MAX_AUDIT_PASSES = 4
const MAX_CHECK_REWORK = 3
const MAX_SETTLE_ROUNDS = 3
// 依頼者を止める回数の上限。2 は初稿の前の 2 回（段 3 の問いと、回答で flow を組み直した 3b の問い）で、残りは改稿のパスごとの問い。
// 最初のゲートは初稿の前に開くので、監査の 1 回目の問いとはまとまらず、上限に 1 回早く達しうる（仕様書だけを書く run は collecting で
// 段 6 まで持ち越す）。答えを当てた段から出る続きの問いも同じ上限から引くので、問いと回答の連鎖はここで必ず終わる。
const MAX_GATES = 2 + MAX_AUDIT_PASSES
// 改稿の輪を出た blocked から依頼者の決定を足して続けるたびに（cont_n。続きの途中は cont）、パスは MAX_AUDIT_PASSES、ゲートは 2（続きのゲート
// 自身と、その回答の反映で出る続きの問いの 1 回）を足す。続けるかは依頼者が決め、決定の無い続きはパスを足さずに止まるので、上限は続きごとに有限である。
const contCount = (st) => ((st && st.cont_n) || 0) + (st && st.cont ? 1 : 0)
const passLimit = (st) => MAX_AUDIT_PASSES * (1 + ((st && st.cont_n) || 0))
const gateLimit = (st) => MAX_GATES + 2 * contCount(st)

const ENTRIES = ['new', 'existing', 'expand']
const STAGES = ['1', '2', '3', '3a', '3b', '4', '5', '6', "3a'", '7', '8', '9']
const GATE_NAME = /^g([1-9]\d*)$/
const gateAnswers = (gate) => `answers/${gate}.md`

// ---------------------------------------------------------------- 純粋関数（tests が抽出して呼ぶ）
// PURE_BEGIN

// MODELS・EFFORTS: agent() の opts.model・opts.effort が受ける値（subagent の frontmatter の model の表と workflow の agent() の effort）。
// 完全な model ID（claude- で始まるもの）も受ける。inherit はその役の opts から model を外し、セッションの model を継承させる。
const MODELS = ['haiku', 'sonnet', 'opus', 'fable', 'inherit']
const MODEL_ID = /^claude-[a-z0-9][a-z0-9.-]*$/
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// RESOLUTION_ID: resolution の ID の形。doc_check の LEDGERS.resolutions.keyShape と同じ（tests が照合する）。合否と台帳の集合は
// この形で resolution と D- / F- を分けるので、形の外の ID を受け取ると、裁定したことが黙って消える。
const RESOLUTION_ID = /^RS-\d+$/

// DOC_KEY: 文書のキーの形。doc_check の DOC_KEY と同じ（tests が照合する）。existing_docs のキーは段 1 の入口の reset のコマンド文に
// そのまま入るので、形の外のキー（空白や ; を含むもの）を通すと、flow-check が別のコマンドを実行する。
const DOC_KEY = /^(requirements|specifications)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/

// DIRECTIONS・ORIGINS: 契約の direction・origin の表と同じ集合（tests が照合する）。enum が無いと表の外の値が黙って通る。
const DIRECTIONS = ['relax', 'tighten', 'make_measurable', 'choose_one', 'merge_or_split', 'align_terms', 'add_trace', 'remove', 'document_decision']
const ORIGINS = ['input', 'flow', 'ledger', 'text']
const OPPOSITE = { tighten: 'relax', relax: 'tighten' }

// FIXERS_BY_CODE: doc_check flow の指摘の符号ごとに、所有表の中の書き込みだけで消せる役（fixers）と、flow-framer だけが消せる符号を
// settle の flow-framer に渡すときの行（handoff）。どの符号を flow-framer だけにするかは契約「## flow.json の形」の直し手が正。
const EITHER = { fixers: ['flowFramer', 'resolver'] }
const framerOnly = (handoff) => ({ fixers: ['flowFramer'], handoff })
const FIXERS_BY_CODE = {
  FLOW_SHAPE: EITHER,
  FLOW_BRANCH_OPEN: EITHER,
  FLOW_DANGLING: EITHER,
  FLOW_DEADEND: EITHER,
  FLOW_UNREACHABLE: EITHER,
  FLOW_NOSOURCE: framerOnly('出典が無い'),
  FLOW_SOURCE_SHAPE: EITHER,
  FLOW_SOURCE_UNKNOWN: EITHER,
  FLOW_CONSTRAINT_UNKNOWN: EITHER,
  FLOW_EFFECT_MISSING: EITHER,
  FLOW_DESTRUCTIVE_UNCONSTRAINED: framerOnly('縛る不変条件が無い'),
  FLOW_HISTORY: EITHER,
  FLOW_CASE_NOSOURCE: framerOnly('case の出典が無い'),
  FLOW_NO_TABLE: EITHER,
  FLOW_INPUT_FROM: EITHER,
  FLOW_FAIL_UNHANDLED: EITHER,
  FLOW_ON_FAIL_AS: EITHER,
  FLOW_INPUT_ON_FAIL: EITHER,
  FLOW_OBTAIN_MISSING: EITHER,
  FLOW_INPUT_UNKNOWN: EITHER,
  FLOW_UNKNOWN_CASE: EITHER,
  FLOW_CASE_BRANCH: EITHER,
  FLOW_BRANCH_UNUSED: EITHER,
  FLOW_DT_GAP: EITHER,
  FLOW_DT_OVERLAP: EITHER,
  FLOW_DT_VALUE: EITHER,
  FLOW_DT_SIZE: EITHER,
  FLOW_SAME_NEXT: EITHER,
  MACHINE_GAP: EITHER,
  MACHINE_GUARD_GAP: EITHER,
  MACHINE_GUARD_OVERLAP: EITHER,
  MACHINE_INITIAL: EITHER,
  MACHINE_DUP_NAME: EITHER,
  MACHINE_UNKNOWN: EITHER,
  MACHINE_GUARD_VALUE: EITHER,
  MACHINE_GUARD_SIZE: EITHER,
  MACHINE_UNREACHABLE: EITHER,
  MACHINE_DEADEND: EITHER,
  MACHINE_NOSOURCE: framerOnly('機械の行の出典が無い'),
  MACHINE_MISSING: framerOnly('stateful の文書に機械が無い'),
  MACHINE_DOC: framerOnly('機械の docs の文書が plan に無い'),
}
const FRAMER_ONLY_CODES = Object.keys(FIXERS_BY_CODE).filter((c) => !FIXERS_BY_CODE[c].fixers.includes('resolver'))

// applyRoleOverrides: 未知の役割名や値は止める。黙って既定に落ちると、指定したつもりの配分が効かない。
function applyRoleOverrides(table, overrides) {
  const out = JSON.parse(JSON.stringify(table))
  for (const [name, o] of Object.entries(overrides || {})) {
    if (!out[name]) throw new Error(`args.role_opts の役割名が不明です: "${name}"（あるのは ${Object.keys(out).join(' / ')}）`)
    if (!o || typeof o !== 'object') throw new Error(`args.role_opts.${name} はオブジェクトで渡してください`)
    if (o.model !== undefined && !MODELS.includes(o.model) && !MODEL_ID.test(o.model)) throw new Error(`args.role_opts.${name}.model が不正です: "${o.model}"`)
    if (o.effort !== undefined && !EFFORTS.includes(o.effort)) throw new Error(`args.role_opts.${name}.effort が不正です: "${o.effort}"`)
    for (const k of Object.keys(o)) if (k !== 'model' && k !== 'effort') throw new Error(`args.role_opts.${name}.${k} は受け付けません（model と effort だけ）`)
    Object.assign(out[name], o)
    if (out[name].model === 'inherit') delete out[name].model
  }
  return out
}

const list = (xs) => (xs && xs.length ? xs.join(', ') : '（なし）')
const uniq = (xs) => [...new Set((xs || []).filter((x) => x !== undefined && x !== null && x !== ''))].sort()
const minus = (xs, ys) => {
  const drop = new Set(ys || [])
  return uniq(xs).filter((x) => !drop.has(x))
}

// VALUE_ABOUT: 価値の論点になりうる about の種類。verification は落ちた決定・要素の扱いで、依頼者に聞く論点ではない。
const VALUE_ABOUT = ['open', 'pair', 'finding', 'tbd']
const valueKey = (key) => VALUE_ABOUT.some((k) => String(key || '').startsWith(`${k}:`))
const domainAssessmentFailures = (fails, about) => (fails || []).filter((f) => String((about || {})[f.id] || '').startsWith('domain:'))

// aboutKey: Set は state に載せられないので、閉じた論点の集合を about の文字列の配列で持つ。
function aboutKey(about) {
  if (!about || typeof about !== 'object') return null
  if (Array.isArray(about.pair) && about.pair.length === 2) return `pair:${[...about.pair].map(String).sort().join('|')}`
  for (const k of ['open', 'finding', 'tbd', 'verification', 'domain']) if (about[k]) return `${k}:${about[k]}`
  return null
}

function resolverIds(r) {
  const items = [...(r.ruled || []), ...(r.questions || []), ...(r.holds || [])].filter((x) => x && x.id)
  const about = {}
  for (const x of items) about[x.id] = aboutKey(x.about)
  return { ids: uniq(items.map((x) => x.id)), about }
}

function missedTargets(targets, r) {
  const seen = new Set(Object.values(resolverIds(r).about).filter(Boolean))
  return uniq(targets).filter((t) => !seen.has(t))
}

function closedKeys(state) {
  const settled = new Set([...(state.passed || []), ...(state.answered || []), ...(state.holds || [])])
  return uniq(Object.entries(state.about || {}).filter(([id, k]) => k && settled.has(id)).map(([, k]) => k))
}

function settledOpenIds(state) {
  const settled = new Set(usableResolutions(state))
  return uniq(Object.entries(state.about || {}).filter(([id, k]) => k && k.startsWith('open:') && settled.has(id)).map(([, k]) => k.slice(5)))
}

function settledTerminals(openOnly, state) {
  const settled = new Set(settledOpenIds(state))
  return (openOnly || []).filter((x) => x && settled.has(x.open || x.constraint))
}

function openTbdOf(state) {
  const closed = new Set(closedKeys(state).filter((k) => k.startsWith('tbd:')).map((k) => k.slice(4)))
  return uniq(state.open_tbd || []).filter((id) => !closed.has(id))
}

// usableResolutions: 根拠にしてよい resolution。候補の選択で回答が当たった問いは、その候補が段 3 の検証を通っているので合格と同じに扱う。
// hold と回答待ちの問いは合格していても入れない（保持規則の output も回答を待つ output も、未決のまま残るのが正しい）。
function usableResolutions(state) {
  return minus(uniq([...(state.passed || []), ...(state.answered || [])]).filter((id) => RESOLUTION_ID.test(id)), [...(state.failed_ids || []), ...(state.holds || []), ...pendingQuestions(state)])
}

// keyMembers: about のキー（aboutKey の形）が指す ID。組は両側。
function keyMembers(key) {
  const s = String(key || '')
  const at = s.indexOf(':')
  if (at < 0) return []
  return s.slice(0, at) === 'pair' ? s.slice(at + 1).split('|') : [s.slice(at + 1)]
}

// pointedGrounds: 裁定する論点ごとに、同じ要素・不変条件・項目に触れる根拠にしてよい resolution。根拠を一覧のパスと ID の列だけで渡すと、
// 同じ要素の検証の裁定を読まずに、それと食い違う裁定を書く。script はファイルを読めないので state の about だけから引く。触れる ID は
// 論点のキーの ID と、そのうち RS- が閉じた論点の ID（1 段だけ）と、指摘ならその項目と項目の trace が指す flow の要素。要素の source が引く裁定と
// 問いの候補の flow_refs は state に無いので引かない。items: [{ key, self }]。self は差し戻しで直す ID の配列（直すものを根拠に挙げない）。
function pointedGrounds(items, state) {
  const about = state.about || {}
  const pending = state.pending || {}
  const itemOf = {}
  for (const f of pendingFindings(pending)) itemOf[f.id] = itemKey(f)
  for (const [k, ids] of Object.entries(pending.recurring || {})) for (const id of ids || []) itemOf[id] = itemOf[id] || k
  const flowOf = (k) => ((pending.flow || {})[k.slice(0, k.indexOf('#'))] || {})[k.slice(k.indexOf('#') + 1)] || []
  const expand = (ids) => ids.flatMap((id) => (itemOf[id] ? [id, `item:${itemOf[id]}`, ...flowOf(itemOf[id])] : [id]))
  const usable = usableResolutions(state)
  return items
    .map(({ key, self }) => {
      const skip = new Set(self || [])
      const members = keyMembers(key)
      const touched = new Set(expand([...members, ...members.filter((m) => RESOLUTION_ID.test(m)).flatMap((m) => keyMembers(about[m]))]))
      const hits = usable.filter((id) => !skip.has(id) && (touched.has(id) || expand(keyMembers(about[id])).some((m) => touched.has(m))))
      return { key, grounds: hits.map((id) => ({ id, about: about[id] || null })) }
    })
    .filter((x) => x.key && x.grounds.length)
}

// ownItems: 差し戻しの項目の pointedGrounds の items。落ちた要素・決定の検証の裁定は、差し戻しが同じ ID のまま直すものなので、根拠に指さない
// （前の版で合格したまま根拠一式に残っていても、その要素が落ちた理由そのものでありうる）。
const ownItems = (ids, state) =>
  (ids || []).map((id) => (RESOLUTION_ID.test(id) ? { key: (state.about || {})[id], self: [id] } : { key: `verification:${id}`, self: [id, ...verificationRulings(state, id)] }))

// findingItems: 段 6 の指摘の pointedGrounds の items。route が decision の再発した項目（裁定し直す項目）では、前のパスでその項目の指摘を閉じた
// 裁定を指さない（改稿で直らなかった裁定を「食い違うな」と指すと、項目の次元をまとめて裁定し直す代わりに保持規則へ寄る。その裁定は decide の
// 再発した項目の行で別に渡る）。route が hold の項目はその行に載らないので外さない。
function findingItems(ids, state) {
  const pending = state.pending || {}
  const itemOf = Object.fromEntries(pendingFindings(pending).map((f) => [f.id, itemKey(f)]))
  const before = (id) => ((state.item_routes || {})[itemOf[id]] === 'decision' && (pending.recurring || {})[itemOf[id]]) || []
  return (ids || []).map((id) => ({ key: `finding:${id}`, self: Object.entries(state.about || {}).filter(([, k]) => before(id).some((x) => k === `finding:${x}`)).map(([rs]) => rs) }))
}

// invalidIds: 落ちた既定が差し戻しで問いや保持規則に変わり supersedes されなかったとき、これを渡さないと、
// 検証を通っていない決定が有効な根拠として writer に届く。failedFlow は最後の独立な doc_check flow の failed_current。
function invalidIds(state, failedFlow) {
  return {
    decisions: uniq([...(state.superseded || []), ...(state.failed_ids || []).filter((id) => /^D-/.test(id))]),
    flow: uniq(failedFlow),
  }
}

// verificationRulings・failedOpen: 不合格の要素のうち、止まらなかった run でもそのまま進むもの（検証の裁定が保持規則か、回答待ちの問い）を除いたもの。
// 残りは settle の flow-framer が直す（裁定が合格していればその裁定で、無ければ落ちた理由で）。
const verificationRulings = (state, el) => uniq(Object.entries(state.about || {}).filter(([, k]) => k === `verification:${el}`).map(([id]) => id))
function failedOpen(fc, state, asking) {
  const kept = new Set([...(state.holds || []), ...(asking ? pendingQuestions(state) : [])])
  return uniq(fc.failed_current).filter((el) => !verificationRulings(state, el).some((id) => kept.has(id)))
}

// unjudged: 今の版に合否の無い要素と resolution。書き換えていない不合格の要素は渡すと同じ理由で落ちるので数えない（直すのは settle）。
const unjudgedElements = (fc) => minus(fc.unverified, fc.failed_current)
const unjudged = (fc) => ({ elements: unjudgedElements(fc), resolutions: uniq(fc.resolutions.filter((x) => !x.verdict).map((x) => x.id)) })

// unconverted: 検証に落ちたまま question にも hold にもなっていない裁定。根拠にも保持規則にもならないまま台帳に残る。
const UNDECIDED = ['question', 'hold']
const unconverted = (fc) => fc.resolutions.filter((x) => x.verdict === 'fail' && !UNDECIDED.includes(x.ruling))

// unverifiedLeft: 段を出るときの不変条件（exitViolation）。unjudged に加えて、進めない不合格の要素（failedOpen）と unconverted と、
// 不合格の回答済みの問いも残さない。回答済みの問いは回答待ちにも変換にも根拠にも数えられず、論点は閉じたことになるので、決めたことが黙って消える。
// reflectNext: 不合格の要素の反映を次の段（REFLECT_STAGE）に渡した出口。unjudged は緩めない（渡すのは検証し終えたものだけ）。
function unverifiedLeft(fc, state, asking, reflectNext) {
  const { elements, resolutions } = unjudged(fc)
  const open = failedOpen(fc, state, asking).filter((el) => !(reflectNext && reflectable(el)))
  const failed = uniq(unconverted(fc).map((x) => x.id))
  const answered = new Set(state.answered || [])
  const answeredFail = uniq(fc.resolutions.filter((x) => x.verdict === 'fail' && answered.has(x.id)).map((x) => x.id))
  if (!elements.length && !open.length && !resolutions.length && !failed.length && !answeredFail.length) return null
  return `検証を通っていない要素: ${list(elements)} / 保持規則にも回答待ちにもならない不合格の要素: ${list(open)} / 合否の無い resolution: ${list(resolutions)} / 問いにも保持規則にもならない不合格の resolution: ${list(failed)} / 不合格の回答済みの問い: ${list(answeredFail)}`
}

function pendingQuestions(state) {
  return minus(state.questions || [], [...(state.answered || []), ...(state.holds || [])])
}

// unitWaves: 循環と未知の依存は止める（黙って並列にすると、依存する文書を互いの記述を知らないまま書き、矛盾を作る）。
function unitWaves(units) {
  const byId = {}
  for (const u of units || []) {
    if (!u || !u.id) throw new Error('writer の単位に id がありません')
    if (byId[u.id]) throw new Error(`writer の単位 ${u.id} が重複しています`)
    byId[u.id] = u
  }
  for (const u of units || []) {
    for (const d of u.depends_on || []) if (!byId[d]) throw new Error(`単位 ${u.id} の依存先 ${d} がありません`)
  }
  const waves = []
  const done = new Set()
  let rest = Object.keys(byId).sort()
  while (rest.length) {
    const ready = rest.filter((id) => (byId[id].depends_on || []).every((d) => done.has(d)))
    if (!ready.length) throw new Error(`writer の単位の依存が循環しています: ${rest.join(', ')}`)
    waves.push(ready)
    for (const id of ready) done.add(id)
    rest = rest.filter((id) => !done.has(id))
  }
  return waves
}

function docUnit(units, doc) {
  const u = (units || []).find((x) => (x.docs || []).includes(doc))
  return u ? u.id : null
}

function partitionFindings(findings) {
  const list = (findings || []).filter((f) => f && f.id)
  const groups = {}
  for (const f of list.filter((x) => x.route !== 'decision')) {
    const k = `${f.doc}\u0000${f.item_id}`
    if (!groups[k]) groups[k] = { item_id: f.item_id, doc: f.doc, findings: [] }
    groups[k].findings.push(f.id)
  }
  const bundles = Object.keys(groups)
    .sort()
    .map((k) => ({ ...groups[k], findings: uniq(groups[k].findings) }))
  return {
    bundles,
    decision: uniq(list.filter((f) => f.route === 'decision').map((f) => f.id)),
    blocking: uniq(list.filter((f) => f.blocking).map((f) => f.id)),
  }
}

// reversedFindings: 逆向きの指摘を writer に回すと、片側を直すたびに他方を壊す。
function reversedFindings(prevFindings, findings) {
  const key = (f) => `${f.doc}\u0000${f.item_id}`
  const before = new Set((prevFindings || []).filter((f) => f && OPPOSITE[f.direction]).map((f) => `${key(f)}\u0000${f.direction}`))
  return uniq((findings || []).filter((f) => f && f.id && OPPOSITE[f.direction] && before.has(`${key(f)}\u0000${OPPOSITE[f.direction]}`)).map((f) => f.id))
}

// toDecision: writer は本文しか直せないので、原因が本文の外にある指摘（origin が text 以外）と逆転した指摘を decision にする。
function toDecision(findings, reversed) {
  const rev = new Set(reversed || [])
  return (findings || []).filter((f) => f && f.id).map((f) => (f.origin !== 'text' || rev.has(f.id) ? { ...f, route: 'decision' } : f))
}

const itemKey = (f) => `${f.doc}#${f.item_id}`

// pending は指摘を 文書 → 項目 → ID で束ねて持ち、束・decision・blocking はそこから導く（写しを持つと next_args の上限を超える）。
// 指摘の欄は FINDING_DEFAULTS と違うものだけを持つ（next_args の字数は指摘の数に比例する）。
const FINDING_DEFAULTS = { blocking: true, route: 'writer', origin: 'text' }

function packFinding(f) {
  const out = {}
  for (const k of ['blocking', 'route', 'direction', 'origin']) if (f[k] !== FINDING_DEFAULTS[k]) out[k] = f[k]
  return out
}

function pendingFindings(p) {
  return Object.entries((p || {}).findings || {}).flatMap(([doc, items]) => Object.entries(items).flatMap(([item_id, fs]) => Object.entries(fs).map(([id, f]) => ({ id, doc, item_id, ...FINDING_DEFAULTS, ...f }))))
}

function pendingView(p, routes) {
  const findings = pendingFindings(p)
  const part = partitionFindings(findings.filter((f) => (routes || {})[itemKey(f)] !== 'exhausted'))
  const flow = (p || {}).flow || {}
  return {
    ...p,
    findings,
    bundles: part.bundles.map((b) => ((flow[b.doc] || {})[b.item_id] ? { ...b, flow: flow[b.doc][b.item_id] } : b)),
    decision: part.decision,
    blocking: uniq(findings.filter((f) => f.blocking).map((f) => f.id)),
  }
}

// canonicalText・fnv: この script は sha256 を計算できないので、next_args が打ち直しで変わっていないかをこの 2 つで照合する。
function canonicalText(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalText).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${k}:${canonicalText(v[k])}`).join(',')}}`
  return `${typeof v}:${String(v)}`
}

function fnv(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

// ENV_ARGS: 司令塔が next_args で変えてよい欄（run のデータではない環境。どれを変えてよいかは references/workflow-io.md §3）。
// nextArgsHash はこれと state_hash の外をすべて覆う。state だけを覆うと workspace・existing_docs・from の写し間違いが通る。
// 最上位の空の配列・オブジェクトは欄が無いのと同じに扱う（この script がそう読むので、打ち直しで [] を落としても意味は変わらない）。
const ENV_ARGS = ['skillDir', 'role_opts', 'boundary']
// RESUME_ARGS: resumeFromRunId で呼び直すときに元の run の args へ足す欄。next_args には載らないので hash の外に置く（入れると、next_args から
// 始めた run の resume が state_hash で止まる）。
const RESUME_ARGS = ['gates_answered']
const isEmpty = (v) => v === undefined || (Array.isArray(v) ? !v.length : v && typeof v === 'object' && !Object.keys(v).length)
const nextArgsHash = (a) => fnv(canonicalText(Object.fromEntries(Object.entries(a).filter(([k, v]) => k !== 'state_hash' && !ENV_ARGS.includes(k) && !RESUME_ARGS.includes(k) && !isEmpty(v)))))

// reRaised: 既裁定の再出（定義は references/workflow-io.md §4 の段 8）。writer の適用の申告は読まない（生成した側の自己判定になる）。
// prevAgain（前のパスの再出）も裁定を持ち越す。持ち越さないと 2 回目の再出が新しい blocking として数えられる。
function reRaised(prevFindings, prevAgain, findings, state, changed) {
  const passed = new Set(state.passed || [])
  const rulings = {}
  for (const [id, k] of Object.entries(state.about || {})) if (k && k.startsWith('finding:') && passed.has(id)) rulings[k.slice(8)] = [...(rulings[k.slice(8)] || []), id]
  const key = (f) => `${itemKey(f)}\u0000${f.direction}`
  const ruled = {}
  const add = (f, ids) => {
    if (f && ids && ids.length) ruled[key(f)] = uniq([...(ruled[key(f)] || []), ...ids])
  }
  for (const f of prevFindings || []) add(f, rulings[f && f.id])
  // このパスの段 6 に渡した decision の指摘の裁定は、この段 7 で渡した。それ以外（前のパスの再出・尽きた項目の持ち越し）の裁定は前に渡し終えている。
  const decided = new Set(pendingView(state.pending, state.item_routes).decision)
  const given = new Set((prevFindings || []).filter((f) => f && decided.has(f.id) && rulings[f.id]).map(key))
  for (const f of prevAgain || []) add(f, f && f.rulings)
  const bundled = new Set(pendingView(state.pending, state.item_routes).bundles.map(itemKey))
  const onlyRuling = (f) => !((changed || {})[f.doc] || []).includes(f.item_id) || (!bundled.has(itemKey(f)) && given.has(key(f)))
  return (findings || [])
    .filter((f) => f && f.id && ruled[key(f)] && onlyRuling(f))
    .map((f) => ({ id: f.id, doc: f.doc, item_id: f.item_id, direction: f.direction, rulings: ruled[key(f)] }))
}

// recurringItems: 前のパスと今のパスの両方で blocking の項目。origin は問わない（text 由来でも 2 パス続けば改稿で直っていない）。
function recurringItems(prevFindings, findings, again) {
  const drop = new Set((again || []).map((x) => x.id))
  const blockingItems = (fs) => new Set((fs || []).filter((f) => f && f.blocking && !drop.has(f.id)).map(itemKey))
  const before = blockingItems(prevFindings)
  return uniq([...blockingItems(findings)].filter((k) => before.has(k)))
}

// routeRecurring: 回数で打ち切らず、改稿で直らない項目の経路を decision → hold → 尽きた、と進める。
function routeRecurring(recurring, state) {
  const nextOf = { decision: 'hold', hold: 'exhausted', exhausted: 'exhausted' }
  const out = {}
  for (const k of recurring || []) out[k] = nextOf[(state.item_routes || {})[k]] || 'decision'
  return out
}

// rework: 差し戻しのループはここにだけ置く。不合格の件数が 0 になるまで回し、前の回より減らなければ止める（同じ指摘を返し続ける
// 生成者を上限まで回さない）。
// defect.stop は差し戻しても直らない不合格（生成者のどの書き込みでも消えない）で、生成者に回さずに止める。
async function rework(first, defectOf, redo, limit) {
  let got = first
  let defect = defectOf(got)
  for (let i = 0; defect && !defect.stop && i < limit; i++) {
    const again = await redo(got, defect, i + 1)
    if (again.error) return { got, defect, error: again }
    const next = defectOf(again)
    const stalled = next && next.count >= defect.count
    got = again
    defect = next
    if (stalled) break
  }
  return { got, defect, error: null }
}

// closedInCycle: before で引かないと、前の cycle で写した裁定を次の cycle（改稿のパスのゲートの後の 3a' など）で写し直す。
function closedInCycle(state, before, kind) {
  const done = new Set(before || [])
  const settled = new Set(usableResolutions(state).filter((id) => !done.has(id)))
  return uniq(Object.entries(state.about || {}).filter(([id, k]) => k && k.startsWith(`${kind}:`) && settled.has(id)).map(([, k]) => k.slice(kind.length + 1)))
}

// recurring: 再発した項目の ledger 由来の指摘も flow に写す（判定表の入力の次元として起こさないと、次のパスで同じ項目に戻る）。
function settledFlowFindings(pendingFindings, state, before, recurring) {
  const closed = new Set(closedInCycle(state, before, 'finding'))
  const toFlow = (f) => f.origin === 'flow' || (f.origin === 'ledger' && (recurring || {})[itemKey(f)])
  return uniq((pendingFindings || []).filter((f) => f && toFlow(f) && closed.has(f.id)).map((f) => f.id))
}

// undeclaredChanges: 生成した側の申告に無い変更の項目。監査の範囲は台帳の digest が決めるので、ここでは返り値の undeclared に挙げるだけである。
function undeclaredChanges(diff, declared) {
  const all = uniq([...((diff && diff.changed) || []), ...((diff && diff.added) || []), ...((diff && diff.removed) || [])])
  return minus(all, declared)
}

// undeclaredByDoc: 文書ごとの申告漏れ。木全体の集合だけでは、何も申告しなかった単位の文書の分が分からない。
function undeclaredByDoc(diff, changes, targetDocs) {
  const byDoc = diff && diff.by_doc
  const out = {}
  if (byDoc && typeof byDoc === 'object') {
    for (const doc of Object.keys(byDoc).sort()) {
      const extra = minus(undeclaredChanges(byDoc[doc], []), (changes && changes[doc]) || [])
      if (extra.length) out[doc] = extra
    }
    return out
  }
  const extra = undeclaredChanges(diff, uniq(Object.values(changes || {}).flat()))
  if (extra.length) for (const doc of uniq(targetDocs || [])) out[doc] = extra
  return out
}

// STDOUT_FNV: doc_check が stdout に付ける、本体の digest の欄（doc_check の STDOUT_FNV と同じ。tests が照合する）。
const STDOUT_FNV = 'stdout_fnv'
const BAD_JSON = Symbol('bad json')
function stdoutRaw(text) {
  if (text && typeof text === 'object') return text
  const line = String(text || '').trim().split('\n').filter((l) => l.trim().startsWith('{')).pop()
  if (!line) return null
  try {
    return JSON.parse(line)
  } catch {
    return BAD_JSON
  }
}

// parseStdout: agent は stdout を手で写すので、写しの本体から digest を計算し直し、合わない写し（壊れた JSON・要素の欠けた一覧）は
// 受け取らない。形を検査するだけだと、一覧から 1 件落とした写しが正しい stdout として通る。返す本体に STDOUT_FNV は載せない
// （--rulings の有無で違う stdout どうしを欄ごとに比べる呼び出しがある）。
function parseStdout(text) {
  const o = stdoutRaw(text)
  if (!o || o === BAD_JSON || typeof o !== 'object' || Array.isArray(o)) return null
  const { [STDOUT_FNV]: sum, ...body } = o
  return typeof sum === 'string' && sum === fnv(canonicalText(body)) ? body : null
}

// copyFault: JSON の行はあるのに受け取れない（写し損ね）。JSON の行の無い値（失敗したコマンドの stderr）は写し損ねではなく、これまでの経路で扱う。
const copyFault = (text) => stdoutRaw(text) !== null && !parseStdout(text)

// units は plan.json の units をそのまま写したもので、state.units の唯一の出所（doc_check の writesSpecOf と同じ材料）。purpose も同じく
// plan.json の目的の写しで、段 1 の分岐（purpose_unset・surveyor）と段 9 の食い違いの一覧の唯一の出所。
const PURPOSE_MODES = ['as-is', 'to-be', 'unset']
function planStdoutOf(text) {
  const o = parseStdout(text)
  const strs = (v) => Array.isArray(v) && v.every((k) => typeof k === 'string')
  const coversOk = (c) => c && typeof c === 'object' && !Array.isArray(c) && Object.values(c).every(strs)
  const unitsOk = (u) => Array.isArray(u) && u.length > 0 && u.every((x) => isMap(x) && typeof x.id === 'string' && strs(x.docs) && x.docs.length > 0 && strs(x.depends_on))
  return o && Number.isInteger(o.findings) && typeof o.content_sha256 === 'string' && o.content_sha256 && coversOk(o.covers) && unitsOk(o.units) ? o : null
}
const purposeOk = (p) => isMap(p) && PURPOSE_MODES.includes(p.mode) && Array.isArray(p.subject) && p.subject.every((k) => typeof k === 'string' && k)
// planCheckOf: 目的の形まで満たす stdout だけを受け取る。段 1 の差し戻しは planStdoutOf で受け、目的の崩れを指摘の件数に数える
// （stdout の欠如と同じ Infinity にすると、件数が減っていても次の差し戻しで止まる）。
const planCheckOf = (text) => {
  const o = planStdoutOf(text)
  return o && purposeOk(o.purpose) ? o : null
}
const unitsOf = (pc) => pc.units.map((u) => ({ id: u.id, docs: uniq(u.docs), depends_on: uniq(u.depends_on) }))
const purposeOf = (pc) => ({ mode: pc.purpose.mode, subject: [...pc.purpose.subject] })

// rulingRows: doc_check flow --rulings の resolutions（ruling・has_answer・verdict・fail_kind の組ごとに束ねたもの。束ね方は doc_check の rulingsCompact）を
// resolution ごとの行 {id, about, ruling, has_answer, verdict}（不合格は fail_kind も）に戻す。形の外の組が 1 つでもあれば null。並びは ID の番号順にする
// （束ねた順のままだと、合否が変わっただけで行の並びが変わり、state の holds・questions の並びと next_args が揺れる）。
const VERDICTS = ['pass', 'fail', null]
const isMap = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x)
const idOrder = (a, b) => {
  const [m, n] = [a, b].map((id) => (RESOLUTION_ID.test(id) ? Number(id.slice(3)) : Infinity))
  return m - n || (a < b ? -1 : a > b ? 1 : 0)
}
function rulingRows(groups) {
  if (!Array.isArray(groups)) return null
  const rows = []
  for (const g of groups) {
    if (!isMap(g) || typeof g.has_answer !== 'boolean' || !VERDICTS.includes(g.verdict) || Object.hasOwn(g, 'fail_kind') !== (g.verdict === 'fail') || !isMap(g.about)) return null
    for (const [id, about] of Object.entries(g.about)) {
      if (about !== null && !isMap(about)) return null
      rows.push({ id, about, ruling: g.ruling ?? null, has_answer: g.has_answer, verdict: g.verdict, ...(g.verdict === 'fail' ? { fail_kind: g.fail_kind } : {}) })
    }
  }
  if (new Set(rows.map((x) => x.id)).size !== rows.length) return null
  return rows.sort((a, b) => idOrder(a.id, b.id))
}

// flowCheckOf: rulings は doc_check flow --rulings の stdout（裁定と合否の resolutions を持つ）。台帳の集合と検証し残しはそこからだけ読むので、
// 生成者の stdout には求めない（全 resolution の行を毎回写すと、返り値の出力が台帳の大きさに比例して増える）。resolutions は、あれば
// --rulings の有無によらず行に戻す（--rulings を付けて実行した生成者の stdout も、ほかの stdout と同じ形で読む）。
function flowCheckOf(text, rulings = false) {
  const o = parseStdout(text)
  const ok = o && Number.isInteger(o.findings) && Number.isInteger(o.open) && typeof o.content_sha256 === 'string' && o.content_sha256
  if (!ok || !['answer_holds', 'unverified', 'failed_current', 'open_only', 'stale_refs', 'open_ids', 'pair_keys'].every((k) => Array.isArray(o[k]))) return null
  const rows = o.resolutions === undefined ? undefined : rulingRows(o.resolutions)
  if (rows === null || (rulings && !rows)) return null
  if (!o.answer_holds.every((x) => x && typeof x.id === 'string' && typeof x.file === 'string' && Number.isInteger(x.from) && Number.isInteger(x.to))) return null
  const codes = o.codes && typeof o.codes === 'object' && !Array.isArray(o.codes) ? Object.values(o.codes) : null
  if (!codes || !codes.every(Array.isArray) || codes.reduce((n, xs) => n + xs.length, 0) !== o.findings) return null
  return rows ? { ...o, resolutions: rows } : o
}

// splitFlowFindings: 生成者（役の名前）が消せる指摘の件数（own）と、settle の flow-framer に回す指摘（handoff）と、表に無い符号（unknown）。
function splitFlowFindings(fc, generator) {
  const out = { own: 0, handoff: [], unknown: [] }
  for (const [code, ats] of Object.entries(fc.codes).sort()) {
    const fixers = (FIXERS_BY_CODE[code] || {}).fixers
    if (!fixers) out.unknown.push(code)
    else if (fixers.includes(generator)) out.own += ats.length
    else out.handoff.push(...ats.map((at) => ({ code, at })))
  }
  return out
}

const flowFindings = (fc) => Object.entries(fc.codes).sort().flatMap(([code, ats]) => ats.map((at) => ({ code, at })))

// flowDefect: 生成者への差し戻しの件数は、生成者が消せる指摘だけで数える。fixer は生成者に消せない指摘を直す役の呼び名。表に無い符号は誰が消せるか分からないので、差し戻さずに止める。
function flowDefect(fc, generator, path, fixer) {
  if (!fc) return { count: Infinity, text: 'doc_check flow の stdout がありません' }
  const split = splitFlowFindings(fc, generator)
  if (split.unknown.length) return { count: Infinity, stop: true, text: `doc_check flow の指摘に直し手の表（FIXERS_BY_CODE）に無い符号があります: ${split.unknown.join(', ')}` }
  if (!split.own) return null
  const left = split.handoff.length ? `。${split.handoff.map((x) => `${x.at}（${x.code}）`).join(', ')} は ${fixer} が直すので触らない` : ''
  return { count: split.own, text: `doc_check flow の指摘が ${split.own} 件あります（${path}）${left}` }
}

function conflictsCheckOf(text) {
  const o = parseStdout(text)
  return o && Number.isInteger(o.pairs) && Array.isArray(o.pair_keys) ? o : null
}

// questionsDefect: 検査した ID まで照合するのは、別の ID の集合で通した stdout を合格として受け取らないため。
function questionsDefect(text, ids) {
  const o = parseStdout(text)
  if (!o || o.check !== true || !Array.isArray(o.ids) || !Number.isInteger(o.findings) || !Array.isArray(o.bad) || o.bad.length !== o.findings) return { count: Infinity, text: 'doc_check questions --check の stdout がありません' }
  const unchecked = minus(ids, o.ids)
  if (unchecked.length) return { count: Infinity, text: `検査していない問いがあります: ${unchecked.join(', ')}` }
  if (o.findings > 0) return { count: o.findings, text: `形の不合格が ${o.findings} 件あります: ${o.bad.join(' / ')}` }
  return null
}

// REQUIRES: from の入口ごとに、state に要る値。script はファイルを読めないので、ここに無ければ再開できない。
const REQUIRES = {
  1: [],
  2: ['units', 'plan_sha256', 'purpose'],
  3: ['units', 'flow_digest'],
  '3a': ['units', 'flow_digest', 'gate', 'gates', 'questions'],
  '3b': ['units', 'flow_digest', 'gate', 'gates', 'questions'],
  4: ['units', 'flow_digest'],
  5: ['units', 'flow_digest'],
  6: ['units', 'flow_digest', 'audit', 'pending', 'pass', 'settled_written'],
  "3a'": ['units', 'flow_digest', 'audit', 'pending', 'pass', 'settled_written', 'gate', 'gates', 'questions'],
  7: ['units', 'flow_digest', 'audit', 'pending', 'pass', 'settled_written'],
  8: ['units', 'flow_digest', 'audit', 'pending', 'pass', 'settled_written', 'revised'],
  9: ['units', 'tree_digest'],
}
function stateErrors(from, state) {
  if (!Object.prototype.hasOwnProperty.call(REQUIRES, from)) return [`from "${from}" は段の境界ではありません（${Object.keys(REQUIRES).join(' / ')}）`]
  return REQUIRES[from].filter((k) => !state || state[k] === undefined || state[k] === null).map((k) => `from "${from}" には state.${k} が要ります`)
}

// runEach: 各項目を 1 回だけ起動する。null（利用者が止めたか、runtime の出し直しの後も API エラーだった）を script は出し直さない:
// 利用者の停止を覆し、API エラーは runtime が既に出し直している。未実施は「指摘 0 件」ではないので、呼び出し側が段を止める。
// 添字は runtime が渡すものを持ち回る。pipeline の返り値が入力順に並ぶ保証は文書化されていないので、位置から逆算すると、
// 並びが変わったときに別の項目の結果を読む。
const runEach = async (items, issue) => {
  const results = new Array(items.length).fill(null)
  for (const e of await pipeline(items.map((_, i) => i), (i) => Promise.resolve(issue(items[i])).then((r) => ({ i, r })))) if (e) results[e.i] = e.r
  return results
}

// NOT_RUN: null の呼び出しの理由。script からは利用者の停止と API エラーを区別できないので、両方を書く。
const NOT_RUN_WHY = '利用者が止めたか、runtime の出し直しの後も API エラーだった。script は出し直さない'
const NOT_RUN = `応答しませんでした（${NOT_RUN_WHY}。この段からやり直せる（呼び直し方は SKILL.md「## 中継」））`

// STOP_REASONS: 返り値の stop_reason の閉集合（references/workflow-io.md §3。tests が照合する）。budget は token の目標（budget.total）に
// 達して agent を起動できなくなったとき。upstream_gap は仕様書だけを書く run（specOnly）で、初稿の監査の裁定（段 6）までに価値の問いが出たとき。
// purpose_unset は段 1 で目的（as-is / to-be）が依頼文から決まらなかったとき（司令塔が固定の問いを出し、回答を input.md に足して S0 からやり直す）。
const STOP_REASONS = ['pass_limit', 'no_progress', 'budget', 'upstream_gap', 'purpose_unset']
// BOUNDARIES: args.boundary の値。none は段をまたいで 1 回の run で進める。kind は、次の段の種類（STAGE_KIND）が今の run で最後に流した段の種類と
// 違えば、その段を始めずに status continue で返す（next_args はその段から始める）。呼ぶ側が作る段と確かめる段で別の runner を選べるようにする。
const BOUNDARIES = ['none', 'kind']
// STAGE_KIND: 段の種類。check は監査の役（implementer・grounding・crossDoc）を起動する段、make はそれ以外の役を起動する段。段 9 は、食い違いの一覧を
// 書く surveyor（to-be で現物がある run。state.drift_subject）を起動するときだけ make で、それ以外は役を起動しないので種類を持たない（kindOf）。
// 段 9 を常に make にすると、役を起動しない run でも段 8（check）の後に区切りの continue が 1 回増える。
// 区切りは段の境界だけで、段の中の起動は分けない。そのため次は種類と違う run で走る（next_args で続けられる段の境界が無いので、割り切っている）:
// - make の段の中の裁定の独立した検証（verifier）。裁定と同じ段の中で差し戻しを 1 回挟んで回る。
// - check の段 8 が輪を出るとき（pass_limit・no_progress）の finalHold の resolver（resolver:final）。この run は next_args の無い blocked で終わる。
// - check の段から始めた run の入口の照合（enterFromDisk → verifyLeft）が、不合格の要素を直す resolver・flow-framer を起動するとき（所有表の外の書き込みがあったときだけ）。
const STAGE_KIND = { 1: 'make', 2: 'make', 3: 'make', '3a': 'make', '3b': 'make', 4: 'make', 5: 'check', 6: 'make', "3a'": 'make', 7: 'make', 8: 'check', 9: null }
const kindOf = (s) => (String(s) === '9' && state.drift_subject ? 'make' : STAGE_KIND[s])

// SKIP_FACTS: 返り値の skipped の fact の閉集合（references/workflow-io.md §3。tests が照合する）。skipped は制御の流れの記録なので、
// W の状態の所見（notices）に混ぜず、state にも載せない（next_args を増やさない）。
const SKIP = { unchanged: 'unchanged', carriedOnly: 'carried_only' }
const SKIP_FACTS = Object.values(SKIP)
const skipped = []

// schemaDefects・callDefect: script が作る schema と opts の誤り（script の欠陥）を agent() の前に見分ける。見分けないと runtime が
// その呼び出しを例外にし、再実行できる blocked に化けて、同じ所で同じ理由の失敗を繰り返す（references/workflow-io.md §5）。
// 受ける keyword は今の schema が使うものだけにする（runtime が受けるかを確かめた集合ではない）。
const SCHEMA_KEYWORDS = {
  object: ['type', 'properties', 'required', 'additionalProperties'],
  array: ['type', 'items', 'minItems', 'maxItems'],
  string: ['type', 'enum'],
  integer: ['type', 'minimum'],
  boolean: ['type'],
}
function schemaDefects(schema, at = '$') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [`${at}: schema がオブジェクトでない`]
  const allowed = SCHEMA_KEYWORDS[schema.type]
  if (!allowed) return [`${at}: type「${schema.type}」は受けない`]
  const out = Object.keys(schema).filter((k) => !allowed.includes(k)).map((k) => `${at}: ${schema.type} に keyword「${k}」は受けない`)
  if (schema.type === 'object') {
    const props = schema.properties
    if (props === undefined ? schema.additionalProperties === undefined : !props || typeof props !== 'object' || Array.isArray(props)) out.push(`${at}: properties が無いかオブジェクトでない`)
    else if (props) for (const [k, v] of Object.entries(props)) out.push(...schemaDefects(v, `${at}.${k}`))
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) out.push(`${at}: required が配列でない`)
      else for (const k of schema.required) if (!props || !Object.hasOwn(props, k)) out.push(`${at}: required の「${k}」が properties に無い`)
    }
    if (schema.additionalProperties !== undefined) out.push(...schemaDefects(schema.additionalProperties, `${at}.*`))
  }
  if (schema.type === 'array') {
    if (schema.items === undefined) out.push(`${at}: items が無い`)
    else out.push(...schemaDefects(schema.items, `${at}[]`))
    for (const k of ['minItems', 'maxItems']) if (schema[k] !== undefined && !(Number.isInteger(schema[k]) && schema[k] >= 0)) out.push(`${at}: ${k} が 0 以上の整数でない`)
  }
  if (schema.type === 'string' && schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.length && schema.enum.every((x) => typeof x === 'string'))) out.push(`${at}: enum が文字列の配列でない`)
  if (schema.type === 'integer' && schema.minimum !== undefined && !Number.isInteger(schema.minimum)) out.push(`${at}: minimum が整数でない`)
  return out
}
const CALL_OPTS = ['model', 'effort', 'schema', 'phase', 'label']
// known: { schemas: 起動の前に検査した schema の Set }。schema は同一のオブジェクトであることで照合する（script の外から来る値では
// ないので、検査済みの定数を渡したかだけを見る）。phase の title は runtime の例外にならないので見ない（tests が meta.phases と照合する）。
function callDefect(prompt, opts, known) {
  if (!opts || typeof opts !== 'object') return 'opts がオブジェクトでない'
  const out = Object.keys(opts).filter((k) => !CALL_OPTS.includes(k)).map((k) => `opts.${k} は渡さない`)
  if (typeof prompt !== 'string' || !prompt.trim()) out.push('プロンプトが空')
  if (typeof opts.label !== 'string' || !opts.label) out.push('opts.label が無い')
  if (typeof opts.phase !== 'string' || !opts.phase) out.push('opts.phase が無い')
  if (!known.schemas.has(opts.schema)) out.push('opts.schema が起動の前に検査した schema でない')
  if (opts.model !== undefined && !MODELS.includes(opts.model) && !MODEL_ID.test(opts.model)) out.push(`opts.model「${opts.model}」は受けない`)
  if (opts.model === 'inherit') out.push('opts.model に inherit を渡さない（applyRoleOverrides が外す）')
  if (!EFFORTS.includes(opts.effort)) out.push(`opts.effort「${opts.effort}」は受けない`)
  return out.length ? out.join(' / ') : null
}

// ownsFlowOf: verifier を外した cycle の後の flow の食い違いを段のやり直しにしてよいのは、最後に起動した resolver が回答を当てた
// その段の呼び出し（flow.json を書ける）のときだけ。問いの形の修正のような後続の resolver は flow.json を書けない。
const ownsFlowOf = (unchecked, stage) => Boolean(unchecked) && unchecked.tag === stage
// PURE_END

const STR = { type: 'string' }
const INT = { type: 'integer', minimum: 0 }
const STRS = { type: 'array', items: STR }
const ABOUT = {
  type: 'object',
  properties: { open: STR, pair: { type: 'array', items: STR, minItems: 2, maxItems: 2 }, finding: STR, tbd: STR, verification: STR, domain: STR },
}
const RULED = { type: 'array', items: { type: 'object', properties: { id: STR, about: ABOUT }, required: ['id', 'about'] } }

const INTAKE_SCHEMA = { type: 'object', properties: { plan_check: STR }, required: ['plan_check'] }
const SURVEY_SCHEMA = { type: 'object', properties: { survey_check: STR }, required: ['survey_check'] }
const DRIFT_SCHEMA = { type: 'object', properties: { drift_check: STR }, required: ['drift_check'] }

const FLOW_CHECK_SCHEMA = { type: 'object', properties: { flow_check: STR, restore_check: STR }, required: ['flow_check'] }
const RESTORE_SCHEMA = { type: 'object', properties: { restore_check: STR }, required: ['restore_check'] }
const RESET_SCHEMA = { type: 'object', properties: { reset_check: STR }, required: ['reset_check'] }
const ANSWERS_SCHEMA = { type: 'object', properties: { answers_check: STR }, required: ['answers_check'] }
const BACKUP_SCHEMA = { type: 'object', properties: { backup_check: STR }, required: ['backup_check'] }
const COVERAGE_SCHEMA = { type: 'object', properties: { coverage_check: STR }, required: ['coverage_check'] }
const STASH_SCHEMA = { type: 'object', properties: { stash_check: STR, unstash_check: STR, flow_check: STR } }
const RECOPY_SCHEMA = {
  type: 'object',
  properties: { flow_check: STR, conflicts_check: STR, plan_check: STR, survey_check: STR, drift_check: STR, questions_check: STR, answers_check: STR, restore_check: STR, reset_check: STR, backup_check: STR, coverage_check: STR, stash_check: STR, unstash_check: STR, doc_check: STR, tree_digest: STR },
}

const FLOW_SCHEMA = {
  type: 'object',
  properties: { flow_check: STR, conflicts_check: STR, questions_check: STR, plan_check: STR, survey_check: STR },
  required: ['flow_check', 'conflicts_check'],
}

const RESOLVER_SCHEMA = {
  type: 'object',
  properties: {
    ruled: RULED,
    questions: RULED,
    holds: RULED,
    supersedes: STRS,
    free_text: STRS,
    routes: { type: 'array', items: { type: 'object', properties: { id: STR, unit: STR }, required: ['id', 'unit'] } },
    resolutions_sha256: STR,
    flow_check: STR,
    conflicts_check: STR,
    questions_check: STR,
  },
  required: ['ruled', 'questions', 'holds', 'supersedes', 'free_text', 'routes', 'resolutions_sha256', 'flow_check'],
}

// FAIL_KINDS: verifier の不合格の種類（意味は契約「## 決定の台帳」の verifications.json）。decidable だけが決める出典（source）を持つ。
const FAIL_KINDS = ['value_as_method', 'not_reproduced', 'insufficient_grounds', 'mapping', 'decidable']
const VERIFIER_SCHEMA = {
  type: 'object',
  properties: {
    pass: STRS,
    fail: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: STR, kind: { type: 'string', enum: FAIL_KINDS }, reason: STR, source: STR },
        required: ['id', 'kind', 'reason'],
      },
    },
    resolutions_sha256: STR,
    flow_check: STR,
  },
  required: ['pass', 'fail', 'resolutions_sha256', 'flow_check'],
}

const WRITER_SCHEMA = {
  type: 'object',
  properties: {
    unit: STR,
    docs: {
      type: 'array',
      items: { type: 'object', properties: { key: STR, digest: STR, doc_check_findings: INT, doc_check_blocking: INT }, required: ['key', 'digest', 'doc_check_findings', 'doc_check_blocking'] },
    },
    changed_items: STRS,
    open_tbd: STRS,
    new_tbd: STRS,
    applied_findings: STRS,
    applied_routes: STRS,
    resolutions_sha256: STR,
  },
  required: ['unit', 'docs', 'changed_items', 'open_tbd', 'new_tbd', 'applied_findings', 'applied_routes', 'resolutions_sha256'],
}

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    path: STR,
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: STR,
          doc: STR,
          item_id: STR,
          blocking: { type: 'boolean' },
          route: { type: 'string', enum: ['writer', 'decision'] },
          direction: { type: 'string', enum: DIRECTIONS },
          origin: { type: 'string', enum: ORIGINS },
        },
        required: ['id', 'doc', 'item_id', 'blocking', 'route', 'direction', 'origin'],
      },
    },
    designated: {
      type: 'object',
      properties: {
        doc_check: STR,
        diff: {
          type: 'object',
          properties: {
            stdout: STR,
            changed: STRS,
            added: STRS,
            removed: STRS,
            by_doc: { type: 'object', additionalProperties: { type: 'object', properties: { changed: STRS, added: STRS, removed: STRS }, required: ['changed', 'added', 'removed'] } },
          },
          required: ['stdout', 'changed', 'added', 'removed', 'by_doc'],
        },
        diff_error: STR,
        audited: STR,
        tree_digest: STR,
      },
    },
  },
  required: ['path', 'findings'],
}

if (typeof args === 'string') throw new Error('args は JSON の値（オブジェクト）で渡してください。JSON を文字列にした args は受け付けません（references/workflow-io.md §1）')
const input = args || {}
const W = String(input.workspace || '').replace(/\/+$/, '')
const SKILL_DIR = String(input.skillDir || '').replace(/\/+$/, '')
const ENTRY = input.entry || 'new'
const FROM = String(input.from || '1')
const BOUNDARY = input.boundary === undefined ? 'none' : input.boundary
if (!W.startsWith('/')) throw new Error('args.workspace に workspace の絶対パスを渡してください（S0 で作ったもの）')
if (!SKILL_DIR.startsWith('/')) throw new Error('args.skillDir にこのスキルの絶対パスを渡してください')
if (!ENTRIES.includes(ENTRY)) throw new Error(`args.entry は ${ENTRIES.join(' / ')} のどれかです（既存文書の監査と改訂は existing）: "${ENTRY}"`)
if (!BOUNDARIES.includes(BOUNDARY)) throw new Error(`args.boundary は ${BOUNDARIES.join(' / ')} のどれかです: "${BOUNDARY}"`)
if (!STAGES.includes(FROM)) throw new Error(`args.from は段の境界（${STAGES.join(' / ')}）のどれかです: "${FROM}"`)
const EXISTING = Array.isArray(input.existing_docs) ? input.existing_docs : []
const badDocs = EXISTING.filter((d) => !d || typeof d !== 'object' || typeof d.key !== 'string' || !DOC_KEY.test(d.key) || typeof d.fixed !== 'boolean')
if (badDocs.length) throw new Error(`args.existing_docs の要素は { key: "<requirements|specifications>/<topic>"（${DOC_KEY.source}）, fixed: true|false } です（合わない要素の key: ${badDocs.map((d) => String(d && d.key)).join(', ')}）`)
if (ENTRY !== 'new' && !EXISTING.length) throw new Error(`entry "${ENTRY}" には args.existing_docs（W に置いた既存文書のキーと fixed）が要ります`)
const FIXED_KEYS = uniq(EXISTING.filter((d) => d.fixed).map((d) => d.key))
const KEEP_KEYS = uniq(EXISTING.map((d) => d.key))
const OPTS = applyRoleOverrides(ROLE_OPTS, input.role_opts)
const SCHEMAS = { INTAKE_SCHEMA, SURVEY_SCHEMA, DRIFT_SCHEMA, FLOW_CHECK_SCHEMA, RESTORE_SCHEMA, RESET_SCHEMA, ANSWERS_SCHEMA, BACKUP_SCHEMA, COVERAGE_SCHEMA, STASH_SCHEMA, RECOPY_SCHEMA, FLOW_SCHEMA, RESOLVER_SCHEMA, VERIFIER_SCHEMA, WRITER_SCHEMA, AUDIT_SCHEMA }
const KNOWN_CALL = { schemas: new Set(Object.values(SCHEMAS)) }
{
  const defects = [
    ...Object.entries(SCHEMAS).flatMap(([name, schema]) => schemaDefects(schema, name)),
    ...Object.entries(OPTS).map(([role, o]) => callDefect('-', { ...o, schema: INTAKE_SCHEMA, phase: 'Intake', label: role }, KNOWN_CALL)).filter(Boolean),
  ]
  if (defects.length) throw new Error(`script の欠陥（schema か役の opts。prd-spec.js を直すまで run を続けない）: ${defects.join(' / ')}`)
}
// GATES_ANSWERED: 回答を書き終えたゲートと、そのゲートで聞いた問いの ID。プロンプトに入れない（入れると resume でゲートより前の agent が
// 保存された結果から外れ、段 1 の reset が live で走って W を消す）。
const GATES_ANSWERED = input.gates_answered === undefined ? {} : input.gates_answered
if (
  !GATES_ANSWERED || typeof GATES_ANSWERED !== 'object' || Array.isArray(GATES_ANSWERED) ||
  Object.entries(GATES_ANSWERED).some(([g, ids]) => !GATE_NAME.test(g) || Number(GATE_NAME.exec(g)[1]) > gateLimit(input.state) || !Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string' || !RESOLUTION_ID.test(id)))
) {
  throw new Error(`args.gates_answered は { <ゲート（g1〜g${gateLimit(input.state)}）>: [<needs_answers の question_ids>] } です: ${canonicalText(GATES_ANSWERED)}`)
}
if (input.state !== undefined && input.state_hash !== nextArgsHash(input)) {
  throw new Error('args が next_args の版と違います（state_hash が合いません）。環境の欄（ENV_ARGS）のほかは、返った next_args を変えずに渡し直してください（references/workflow-io.md §3）')
}
const state = JSON.parse(JSON.stringify(input.state || {}))
const startErrors = stateErrors(FROM, state)
// ゲートを g0・g0-2・g1 と名乗っていた版の state には開いた数が無い。0 から数え直すと、次のゲートが前の回答のファイルを同じ名前で上書きする。
if (state.gate !== undefined && state.gates === undefined) startErrors.push('state.gate があるのに state.gates がありません（ゲートを開いた数を持たない版の next_args です。S0 から流し直してください）')
if (startErrors.length) throw new Error(`再開に要る値が args.state にありません: ${startErrors.join(' / ')}`)
// 固定の文書の照合の基準は段 1 の入口の reset だけが作る。基準の無い run を通すと、照合が黙って飛ぶ。
if (FROM !== '1' && canonicalText(Object.keys(state.fixed_sha || {})) !== canonicalText(FIXED_KEYS)) {
  throw new Error(`args.state.fixed_sha（固定の文書 ${list(FIXED_KEYS)} の段 1 の入口の sha256）が existing_docs と合いません。返った next_args を変えずに渡すか、段 1 から始めてください`)
}

const BASE_ARGS = { workspace: W, skillDir: SKILL_DIR, entry: ENTRY, existing_docs: EXISTING, role_opts: input.role_opts || {}, ...(BOUNDARY !== 'none' ? { boundary: BOUNDARY } : {}) }
const argsFrom = (from, st) => {
  const out = { ...BASE_ARGS, from, state: JSON.parse(JSON.stringify(st)) }
  return { ...out, state_hash: nextArgsHash(out) }
}
const nextArgs = (from) => argsFrom(from, state)

let running = null
let entryState = null

// 段の token と restore の扱いは references/workflow-io.md §3 が正。token は state から決める（nonce はプロンプトのキャッシュを壊す）。
// 書く token（try で変わる）を戻す token と別にするのは、resumeFromRunId の再生が入口の restore を流し直しても、その run の書き込みを戻さないため。
const ENTRY_CHECK = REQUIRES[FROM].includes('flow_digest')
const RESUME_TX = state.tx && state.tx.restore && state.tx.stage === FROM ? state.tx : null
if (RESUME_TX && !(Number.isInteger(RESUME_TX.try) && RESUME_TX.try > 0)) throw new Error('args.state.tx の try が再実行の回数ではありません（返った next_args を変えずに渡し直してください）')
// txTry は state.tx に置かない（段を出た後の next_args を止まらなかった run と同じにする）。
let txTry = 0
const txToken = () => `t${state.tx.seq}${txTry ? `r${txTry}` : ''}`
const TX_ROLES = ['intake', 'surveyor', 'flowFramer', 'resolver', 'verifier', 'writer']

// failedCalls: 結果を返さずに終わった agent() の数。resume は完了した agent を保存された結果で返すので、失敗した agent が無い blocked を
// resume すると同じ結果を同じ所で返す（resumable が false）。
let failedCalls = 0
// scriptDefect: call() が agent() の前に見つけた script の欠陥（最初の 1 件）。
let scriptDefect = null

function finish(status, extra) {
  if (extra && extra.stop_reason != null && !STOP_REASONS.includes(extra.stop_reason)) throw new Error(`stop_reason "${extra.stop_reason}" は STOP_REASONS（${STOP_REASONS.join(' / ')}）にありません`)
  const written = new Set(state.settled_written || [])
  const holds = uniq(state.holds || [])
  const out = {
    status,
    questions_path: null,
    report_path: null,
    next_args: null,
    open_tbd: openTbdOf(state),
    holds: holds.filter((id) => written.has(id)),
    hold_drafts: holds.filter((id) => !written.has(id)),
    missed: uniq(state.missed || []),
    integrity: state.integrity || [],
    notices: state.notices || [],
    undeclared: state.undeclared || {},
    stop_reason: null,
    passes: state.pass || 0,
    item_routes: state.item_routes || {},
    skipped,
    ...extra,
  }
  const retry = Boolean(out.next_args) && (failedCalls > 0 || out.stop_reason === 'budget')
  return { ...out, resumable: out.resumable ?? (status === 'needs_answers' || (status === 'blocked' && retry)) }
}
// blocked で同じ段からやり直させるときは、その段に入った時点の state を渡す（W は再実行の入口の restore で段に入った時点に戻る）。
// tx.flow は止まった run が最後に照合を通した flow の版で、段に入った時点の版と同じなら載せない（next_args の上限）。
// 入口の restore が返る前に止まったら W は戻っていないかもしれないので、前の回の戻す token と版を渡し直す。
// tx.flow を読むのは restore が flow.json を戻したときの照合だけなので、flow を書く役のいない段（段 2 と settle を持つ段の外）には載せない。
let restorePending = Boolean(RESUME_TX)
const writesFlow = (stage) => stage === '2' || Object.hasOwn(ASKS, stage)
const rerunFlow = () => (!writesFlow(running) ? undefined : restorePending ? RESUME_TX.flow : state.flow_digest !== entryState.flow_digest ? state.flow_digest : undefined)
const rerunTx = () => {
  const flow = rerunFlow()
  return { ...entryState.tx, try: txTry + 1, restore: restorePending ? RESUME_TX.restore : txToken(), ...(flow !== undefined ? { flow } : {}) }
}
// 段 1 からの再実行は state を持たない。段 1 の入口の reset が W を S0 の直後に戻すので、止まった run の state を運ぶと W と食い違う。
const rerunArgs = (from) => (from === '1' ? argsFrom('1', {}) : argsFrom(from, from === running ? { ...entryState, tx: rerunTx() } : state))
const blocked = (reason, rerunFrom, extra) => finish('blocked', { reason, next_args: rerunFrom ? rerunArgs(rerunFrom) : null, ...extra })

const noteIntegrity = (line) => {
  state.integrity = uniq([...(state.integrity || []), line])
}

// ---------------------------------------------------------------- プロンプトの部品（本文も JSON も埋め込まずパスで渡す）

const fileKey = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '__')

// header: 作業用ディレクトリは起動の label ごとに分ける。役と段の組で分けると、同じ波の writer や文書ごとの
// 監査役が同じディレクトリを使い、片方の後片付けが他方の作業中のファイルを消す。
// 行は run の中で変わらないもの → 役で決まるもの → 呼び出しで決まるものの順に並べる。前半が同じ呼び出しどうしは prompt の先頭が揃い、
// キャッシュが効く。
function header(role, stage, label) {
  return [
    `W（workspace）: ${W}`,
    `SKILL_DIR: ${SKILL_DIR}`,
    `entry: ${ENTRY}`,
    `台帳を ID で引くとき: \`${GET_TEMPLATE}\`（台帳の名前と欄: \`${cli('describe')}\`）`,
    `台帳を全件読むとき: \`${VIEW_TEMPLATE}\``,
    `最初の 1 ターンで ${SKILL_DIR}/agents/${ROLE_FILES[role]}.md の Read と ${contractCmds(role)} を並べて実行する。前者の指示に従い、ファイルと返り値の形は後者の stdout をつなげた契約の節を正とする。`,
    `段: ${stage}`,
    `作業用ディレクトリ: ${W}/tmp/${fileKey(label)}/`,
    ...(TX_ROLES.includes(role)
      ? [`トークン: ${txToken()}`, `台帳を書く: \`${cli('put', `--ledger <台帳> --token ${txToken()} --input ${W}/tmp/${fileKey(label)}/<名前>.json`)}\`（または標準入力）`]
      : []),
  ].join('\n')
}

function groundsBlock() {
  return [
    '根拠一式（パス。丸ごと読むか ID で引くかは契約「## 共通の約束」の表）:',
    `- ${W}/input.md、${W}/answers/*.md、${W}/decisions.json、${W}/resolutions.json、${W}/flow.json、${W}/plan.json`,
    `- 根拠にしてよい resolution（合格・回答済み）: ${list(usableResolutions(state))}`,
    `- 保持規則として規範文で書く resolution（hold）: ${list(uniq(state.holds))}`,
    `- 無効な決定（覆された・検証に落ちた。根拠にしない）: ${list(invalidIds(state, failedFlow).decisions)}`,
    `- 出典が検証に落ちた流れの要素（この要素を根拠に規範を書かない）: ${list(invalidIds(state, failedFlow).flow)}`,
    `- 開いている TBD: ${list(openTbdOf(state))}`,
  ].join('\n')
}

// pointedLines: 論点ごとの指された根拠（pointedGrounds）。根拠一式の一覧は写さない（ID と about だけ。値は get で読ませる）。
function pointedLines(items) {
  const got = pointedGrounds(items, state)
  if (!got.length) return ''
  const ids = uniq(got.flatMap((x) => x.grounds.map((g) => g.id)))
  return [
    `指された根拠（同じ要素・不変条件・項目に触れる、根拠にしてよい resolution。値は \`${getCli('resolutions', ids)} --fields id,ruling,value\` で読む。扱いは resolver.md の「指された根拠」）:`,
    ...got.map((x) => `- ${x.key}: ${x.grounds.map((g) => `${g.id}（${g.about || 'about なし'}）`).join('、')}`),
  ].join('\n')
}
const issueItems = (keys) => (keys || []).map((key) => ({ key }))

function existingNote() {
  if (ENTRY === 'new') return ''
  const rows = EXISTING.map((d) => `- ${d.key}${d.fixed ? '（fixed: 固定の入力。書き換えない）' : ''}`)
  return ['既存文書（W に置いてある。topic を維持する）:', ...rows].join('\n')
}

function domainAssessmentNote() {
  const usable = new Set(usableResolutions(state))
  const rows = Object.entries(state.about || {})
    .filter(([id, about]) => usable.has(id) && String(about || '').startsWith('domain:'))
    .map(([id, about]) => ({ id, aspect: about.slice('domain:'.length) }))
    .sort((a, b) => a.aspect.localeCompare(b.aspect))
  const knownIds = Object.keys(state.about || {}).filter((id) => RESOLUTION_ID.test(id)).map((id) => Number(id.slice(3)))
  const next = `RS-${String(Math.max(0, ...knownIds) + 1).padStart(3, '0')}`
  if (!rows.length) return `現在の domain assessment はありません。新しい評価を作るときの次の resolution ID は ${next} です。`
  const ids = rows.map((r) => r.id)
  return [
    `有効な domain assessment: ${rows.map((r) => `${r.aspect}=${r.id}`).join('、')}`,
    `内容を読む: \`${getCli('resolutions', ids)} --fields id,about,value,supersedes,domain_assessment\`。新しい信号が同じ軸の状態を変える場合は、ここに示す同じ ID を更新する。`,
    `新しい軸の評価を作るときの次の resolution ID: ${next}`,
  ].join('\n')
}

// CONTRACT_PARTS: doc_check の CONTRACT_PARTS と同じ（tests が照合する）。契約の節は Bash の出力の上限ごとに分かれて出るので、全部を同じターンに並べる。
const CONTRACT_PARTS = 2
const contractCmds = (role) => Array.from({ length: CONTRACT_PARTS }, (_, i) => `\`${cli('contract', `--role ${ROLE_FILES[role]} --part ${i + 1}`)}\``).join('・')
const cli = (mode, rest) => `node ${SKILL_DIR}/scripts/doc_check.mjs ${mode} --workspace ${W}${rest ? ` ${rest}` : ''}`
const GET_TEMPLATE = cli('get', '--ledger <台帳> --ids <ID,…>')
const VIEW_TEMPLATE = cli('view', '--ledger <台帳> [--fields <欄,…>]')
const getCli = (ledger, ids) => cli('get', `--ledger ${ledger} --ids ${ids.join(',')}`)
const FINDINGS_READ = `中身の読み方は契約の「### 指摘の形」。ファイルは ${W}/findings/`
const questionsCheck = (ids) => cli('questions', `--ids ${ids.join(',')} --check`)
// recheckWaiting: flow-framer が flow を書き換えると、回答待ちの問いの候補の flow_refs が消えた要素を指しうる（ゲートで司令塔の doc_check questions が
// 止まり、戻る段が無い）。flow を書く同じ呼び出しに検査させ、checkQuestions に渡す。
const recheckWaiting = (ids) => (ids.length ? `続けて \`${questionsCheck(ids)}\` を実行する（返し方は §flow-framer の返り値）。` : '')
const RULINGS_FLOW = cli('flow', '--rulings')

// unchecked: 最後の独立な doc_check flow（verifier か flow-check が実行したもの）より後に起動した resolver の label と stdout。
// resolver はどの呼び出しでも台帳を書き、台帳の kind・supersedes・hold は flow.json を変えずに flow の指摘と stale_refs を変える。
// 印は起動の前に付ける（書いてから応答しなかった resolver:final の後も flow-check が数え直す。ほかの呼び出しの null は段を止める）。判断に使う stdout は independentFlow だけが返し、
// 段の境界で印が残っていれば止める（段を回す loop）。
// 呼び出しの場所ごとに flow-check を足す形にすると、足し忘れた呼び出しの後の判断が resolver の自己申告で決まる。
// ownsFlow: flow.json を書ける resolver の cycle で verifier を外した（unchanged）。flow-check が版の食い違いを見つけても所有表の外の書き込みとは限らず、
// 外す前の v1 の照合（absorbVerifier）と同じく段をやり直せる。
let unchecked = null

// seen: 最後に受け取った独立な doc_check flow の stdout（verifier か flow-check が実行したもの）。flow か台帳を書く役の起動で消える。
// 段を出るときの不変条件（exitViolation）はこれで確かめる。
// wrote: この run で flow か台帳を書く役を起動したか。seen が無いまま段を出るとき、書いていれば、書いたものを独立な stdout で確かめていない。
// failedFlow: 最後に見た独立な stdout の failed_current。writer に「根拠にしない要素」として渡す（state に写すと、止まった run の後で W と食い違う）。
// carry: W の resolution のうち、今の版に合否が無いか、script の持つ合否（passed・failed_ids）と合わないもの（reconcile が置く）。次の verifier に検証させる。
let seen = null
let wrote = false
let failedFlow = []
let carry = []
// holdFails: hold のまま続けて検証に落ちた回数（ID ごと。合格で消す）。落ちた保持規則は writer に渡すと検証を通っていない規範文が本文に入るので、1 回目は
// reholdFailed が書き直させて検証し直し、続けて 2 回目に落ちれば止める。変換（convertFailed）で hold になった裁定の不合格は、値の裁定が落ちたもので
// 保持規則の検証ではないので数えない。
const holdFails = {}
const see = (fc) => {
  seen = fc
  failedFlow = fc.failed_current
}

// reconcile: 返り値に載らなかった裁定（応答した resolver が書いたのに返さなかったもの・所有表の外の書き込み）の about と ruling を W から受け取り、
// 今の版に合否の無い resolution と、script の持つ合否が今の版の合否と合わない resolution（検証の後に書き換えたもの・受け取っていないもの・
// 求めていない合否が W にあるもの）を passed・failed_ids から外して carry にする。W の合否を passed・failed_ids に足すことはしない: 足すと、検証を求めていない合否が
// 回答済みの問いを不合格にし、根拠からも回答待ちからも黙って消す。合否は、検証を求めた verifier の返り値（absorbVerifier）からだけ入る。
// 返すのは、ここで初めて state に入った問い（返り値で受け取っていないので、形の検査を通っていない）。
function reconcile(fc) {
  const rs = fc.resolutions.filter((x) => RESOLUTION_ID.test(x.id))
  const where = (pred) => rs.filter(pred).map((x) => x.id)
  if (rs.length) state.about = { ...(state.about || {}), ...Object.fromEntries(rs.map((x) => [x.id, aboutKey(x.about)])) }
  const known = new Set(state.questions || [])
  const adopted = where((x) => x.ruling === 'question' && !known.has(x.id))
  if (adopted.length) state.questions = uniq([...(state.questions || []), ...adopted])
  rulingsFromW(fc)
  const passed = new Set(state.passed || [])
  const failed = new Set(state.failed_ids || [])
  const held = (id) => (passed.has(id) ? 'pass' : failed.has(id) ? 'fail' : null)
  // 続きの途中（state.cont）は、resolver:final が書いた hold の文案（continue_ids）を検証に回さない。検証するのは 3a'-continue が決定に変えたものだけで、
  // それは 3a'-continue の verifier に ruled として渡る（決定の無い文案を入口で検証すると、依頼者が決めていない hold の直しに回る）。
  const drafts = new Set(state.cont ? state.cont.ids : [])
  carry = where((x) => !drafts.has(x.id) && (!x.verdict || x.verdict !== held(x.id)))
  if (carry.length) {
    state.passed = minus(state.passed, carry)
    state.failed_ids = minus(state.failed_ids, carry)
  }
  forget(carry)
  return adopted
}

// rulingsFromW: state.holds と state.questions を W の今の ruling に合わせる。差し戻しや回答で hold でなくなった ID を残すと、保持規則として
// 数えられ、検証に落ちても変換に回らず、書き直しの回数（holdFails）で止まる。値の裁定になった問いを残すと、回答待ちとして数えられ、
// 誰にも聞かれないまま段の出口で止まる（hold になった問いは残す: 回答待ちからは holds が引く）。W に無い ID は、W から判断できないので残す。
function rulingsFromW(fc) {
  const rs = fc.resolutions.filter((x) => RESOLUTION_ID.test(x.id))
  const notHold = rs.filter((x) => x.ruling !== 'hold').map((x) => x.id)
  const next = minus([...(state.holds || []), ...rs.filter((x) => x.ruling === 'hold').map((x) => x.id)], notHold)
  if (canonicalText(next) !== canonicalText(uniq(state.holds))) state.holds = next
  for (const id of notHold) delete holdFails[id]
  const valued = rs.filter((x) => x.ruling && !UNDECIDED.includes(x.ruling)).map((x) => x.id)
  const asked = minus(state.questions, valued)
  if (canonicalText(asked) !== canonicalText(uniq(state.questions))) state.questions = asked
}

// forget: 書き直した resolution は、前の書き込みで writer に渡した版ではない。written に残すと、書き直した裁定が改稿のどの writer にも渡らない。
function forget(ids) {
  if (state.settled_written && ids.length) state.settled_written = minus(state.settled_written, ids)
}

// budgetOut: token の目標（budget.total）に達したか。達した後の agent() は throw するので、起動の前に見て、stop_reason を budget にして止める
// （見ないと throw が null になり、「応答しませんでした」の blocked に化ける）。目標が無いときの total は null で、0 は「使える token が無い」
// なので達した扱いにする。budget の無い実行環境では常に false。
const budgetOut = () => typeof budget !== 'undefined' && Boolean(budget) && budget.total != null && budget.remaining() <= 0
const budgetStop = (what) => Object.assign(new Error(`token の目標（budget.total）に達したので、${what} を起動できません。目標を上げてこの段からやり直す（呼び直し方は SKILL.md「## 中継」）`), { budgetStop: true })
// notRun: 起動したのに返り値の無い呼び出し。段をやり直させる（段を回す loop が blocked にする）。
const notRun = (what) => (budgetOut() ? budgetStop(what) : Object.assign(new Error(`${what} が${NOT_RUN}`), { rerunStage: true }))

// call: agent() を呼ぶ場所はここだけにする（budget の確かめを通らない呼び出しを作らない。tests が数える）。
// script が作ったプロンプト・schema・opts の誤りは agent() の前に止め、scriptDefect に積む。pipeline の中の throw は runtime が null にするので、
// 段を回す loop が scriptDefect を見て next_args の無い blocked にする（再実行しても同じ所で止まる）。
// それを通った後の agent() の例外（返り値の schema の検証の失敗など）は runtime の側の失敗なので、返り値の無い呼び出しと同じく段から
// やり直せる blocked にする。agentThrew は、null でも止めない finalHold が例外を null と同じに読むための印。
async function call(prompt, opts) {
  const defect = callDefect(prompt, opts, KNOWN_CALL)
  if (defect) {
    const label = opts && opts.label
    scriptDefect = scriptDefect || `${label}: ${defect}`
    throw Object.assign(new Error(`${label}: ${defect}`), { scriptDefect: true })
  }
  if (budgetOut()) throw budgetStop(opts.label)
  try {
    const r = await agent(prompt, opts)
    if (r == null) failedCalls += 1
    return r
  } catch (e) {
    if (budgetOut()) throw budgetStop(opts.label)
    failedCalls += 1
    throw Object.assign(new Error(`${opts.label} が例外で終わりました（${e && e.message ? e.message : e}）。原因を除いてからこの段からやり直す（呼び直し方は SKILL.md「## 中継」）`), { rerunStage: true, agentThrew: true })
  }
}

// issue: 返り値の無い呼び出しは null で返す（段を止めずに続ける呼び出しは finalHold だけ）。
// resolutions_sha256 の無い resolver の返り値を受け取ると、verifier・writer との照合が黙って飛ぶ。出し直すと
// 済んだ put（flow の put / del を含む）を二重に走らせるので、段を頭からやり直させる。
async function issue(label, role, prompt, schema, phaseTitle, cmds) {
  if (role === 'resolver') unchecked = { tag: label.replace(/^resolver:/, ''), responded: false, claimed: null }
  if (role === 'resolver' || role === 'flowFramer') {
    seen = null
    wrote = true
  }
  const got = await call(prompt, { ...OPTS[role], schema, phase: phaseTitle, label })
  if (!got && budgetOut()) throw budgetStop(label)
  const r = got && (await recopy(label, got, { ...copyCmds(role), ...cmds }, phaseTitle))
  if (r && role === 'resolver') unchecked = { ...unchecked, responded: true, claimed: flowCheckOf(r.flow_check) }
  // flow を数え直さない flow-check（入口の reset・restore だけ、本文の控え）は印を消さない。
  if (r && (role === 'verifier' || (role === 'flowCheck' && r.flow_check !== undefined))) unchecked = null
  if (r && role === 'resolver' && !r.resolutions_sha256) throw Object.assign(new Error(`${label}: resolver が resolutions_sha256 を返しませんでした`), { rerunStage: true })
  const badIds = r && role === 'resolver' ? [...(r.ruled || []), ...(r.questions || []), ...(r.holds || [])].map((x) => x && x.id).concat(r.free_text || []).filter((id) => !RESOLUTION_ID.test(id)) : []
  if (badIds.length) throw Object.assign(new Error(`${label}: resolver が resolution の ID の形（${RESOLUTION_ID.source}）に合わない ID を返しました: ${badIds.map((id) => `「${id}」`).join(', ')}`), { rerunStage: true })
  // 1 つの ID は 1 つの種類でしか返せない（問いと回答の両方で返すと、回答待ちか回答済みかが返り値から決まらない）。
  if (r && role === 'resolver') noTwice(label, r)
  const unordered = r && role === 'resolver' ? unorderedHolds(r) : []
  if (!unordered.length) return r || null
  const stop = () => Object.assign(new Error(`${label}: 依頼者に聞ける段 ${running} で、script が hold を指定していない ${list(unordered)} を resolver が hold で返しました（聞ける段の価値の判断は question にする。resolver.md「## 裁定の種類」）`), { rerunStage: true })
  if (label.endsWith(TO_QUESTION)) throw stop()
  return holdsToQuestions(label, r, unordered, phaseTitle, stop)
}

// noTwice: 1 つの ID は 1 つの種類でしか返せない（問いと回答の両方で返すと、回答待ちか回答済みかが返り値から決まらない）。書き換え直しを
// 写した返り値にも当てる（写し方を誤ると、同じ ID が hold と question の両方に残る）。
function noTwice(label, r) {
  const twice = uniq(Object.keys(KIND_WORDS).flatMap((k) => uniq(idsOf(r, k))).filter((id, i, xs) => xs.indexOf(id) !== i))
  if (twice.length) throw Object.assign(new Error(`${label}: resolver が ${list(twice)} を ruled・questions・holds・free_text の 2 つ以上で返しました（契約 §resolver の返り値）`), { rerunStage: true })
}

// rewriteHolds: 聞ける段で指定の外の hold になった ID だけを、同じ段の resolver に問いに書き換え直させる（1 回だけ。まだ hold なら止める）。
// checkIds: questions --check に渡す問い（返り値に写したあとの問いすべて）。
const TO_QUESTION = '-toquestion'
async function rewriteHolds(l, ids, checkIds, phaseTitle, stop) {
  const lines = ids.map((id) => `- ${id} → question`).join('\n')
  const task = keepFlow(`この段では依頼者に聞けるので、script が指定していない hold は受け取れない。次の ID を、値を決めずに question（候補と影響を付ける）に書き換え直す（ID は変えない。欄の消し方は resolver.md の「差し戻し」）。返り値の questions にはこの ID だけを入れる。\n${lines}`)
  const r2 = await issue(l, 'resolver', resolverPrompt(l, `${running}（hold を問いに）`, task, checkIds), RESOLVER_SCHEMA, phaseTitle, { questions_check: questionsCheck(checkIds) })
  if (!r2) throw notRun(l)
  if (onlyAsked(l, r2, ids, ['questions'])) throw stop()
  return r2
}

// holdsToQuestions: 返り値の指定の外の hold を書き換え直させ、その ID の分だけを返り値に写す（ほかの ID の裁定は最初の返り値のまま）。
// flow_check は書き換え直しの stdout を使う（台帳が変わった後の指摘）ので、flow.json が同じ版かを確かめる（conflicts_check は最初の返り値のまま使う）。
async function holdsToQuestions(label, r, ids, phaseTitle, stop) {
  const l = `${label}${TO_QUESTION}`
  const r2 = await rewriteHolds(l, ids, uniq([...idsOf(r, 'questions'), ...ids]), phaseTitle, stop)
  const [before, after] = [flowCheckOf(r.flow_check), flowCheckOf(r2.flow_check)]
  if (!after || (before && after.content_sha256 !== before.content_sha256)) {
    noteIntegrity(`${l} の後の flow.json（${after && after.content_sha256}）が、書き換え直す前の版（${before && before.content_sha256}）と違う`)
    throw Object.assign(new Error(`${l}: hold を問いに書き換え直す resolver が flow.json を変えました（この呼び出しは flow.json を書かない）`), { rerunStage: true })
  }
  const merged = { ...r, holds: (r.holds || []).filter((x) => !ids.includes(x && x.id)), questions: [...(r.questions || []), ...r2.questions], resolutions_sha256: r2.resolutions_sha256, flow_check: r2.flow_check, questions_check: r2.questions_check }
  noTwice(l, merged)
  return merged
}

// newHoldsInW: この段に入ってから W に現れた hold のうち、script が指定していないもの。返り値に載せずに台帳に書いた hold は unorderedHolds を
// 通らないので、W から数える（数えないと、聞ける段で依頼者に聞かれないまま保持規則になる）。
function newHoldsInW(fc) {
  if (!asksNow()) return []
  const before = new Set(entryState.holds || [])
  return uniq(fc.resolutions.filter((x) => RESOLUTION_ID.test(x.id) && x.ruling === 'hold' && !before.has(x.id) && !designatedHold(x.id, x.about, fc)).map((x) => x.id))
}

// holdOrders: この段で script が hold を指定した ID と論点（about のキー）。聞ける段（ASKS）で resolver が新しく hold にしてよいのはこれだけ。
// 聞ける段の hold は、聞けば答えの出る論点を依頼者に届けずに保持規則にする。段の入口で空にする。
let holdOrders = { ids: new Set(), abouts: new Set() }
const orderHolds = (ids, abouts = []) => {
  for (const id of ids) holdOrders.ids.add(id)
  for (const k of abouts) holdOrders.abouts.add(k)
}
const asksNow = () => Object.hasOwn(ASKS, running) && ASKS[running]()
// designatedHold: 聞ける段で resolver が新しく hold にしてよい ID。script の指定（holdOrders）と、依頼者のその問いへの回答を根拠にした hold
// （doc_check flow の answer_holds）。後者を問いに書き換えると、保留と答えた依頼者に聞き直す。unorderedHolds に渡す fc は resolver 自身の stdout なので
// 早い書き換え直しは申告で飛びうる。台帳で決めるのは、独立な stdout を渡す adopt と段の出口の newHoldsInW である。
const designatedHold = (id, about, fc) => holdOrders.ids.has(id) || holdOrders.abouts.has(aboutKey(about)) || Boolean(fc && fc.answer_holds.some((x) => x.id === id))
// answerChosen: decidable の出典がその hold 自身の回答の節の中にある（verifier がその回答を保留でなく実際の選択と読んだ）。
const answerChosen = (f, fc) => {
  const m = f.kind === 'decidable' && /^(.+)#L([1-9]\d*)$/.exec(String(f.source || ''))
  return Boolean(m && fc && fc.answer_holds.some((x) => x.id === f.id && x.file === m[1] && x.from <= Number(m[2]) && Number(m[2]) <= x.to))
}
function unorderedHolds(r) {
  if (!asksNow()) return []
  const held = new Set(state.holds || [])
  const fc = flowCheckOf(r.flow_check)
  return uniq((r.holds || []).filter((x) => x && !held.has(x.id) && !designatedHold(x.id, x.about, fc)).map((x) => x.id))
}

// recopy: doc_check の stdout の写しが copyFault なら、同じコマンドを flow-check に別の label で 1 回だけ実行させて取り直す。cmds は返り値の
// 欄ごとのコマンドで、流し直してよいもの（references/workflow-io.md §3 の「doc_check の stdout の写しが checksum に合わなければ」の項の表）に限る。判断する役（resolver・verifier・監査役）を
// 起動し直して写しを取らない（判断ごとやり直すことになる）。取り直しも合わなければ段からやり直させる。issue を通さないのは、resolver の flow の
// 取り直しで unchecked の印を消さないため（消すと independentFlow が飛ぶ）。
const recopyLabel = (label) => (label.startsWith('flow-check:') ? `${label}-recopy` : `flow-check:${label.replace(/:/g, '-')}-recopy`)
async function recopy(label, x, cmds, phaseTitle) {
  const bad = Object.keys(cmds).filter((k) => cmds[k] && copyFault(x[k]))
  if (!bad.length) return x
  const l = recopyLabel(label)
  const lines = bad.map((k) => `実行する: \`${cmds[k]}\`。stdout を加工せずに ${k} に入れる。`)
  const again = await call([header('flowCheck', running, l), ...lines].join('\n\n'), { ...OPTS.flowCheck, schema: RECOPY_SCHEMA, phase: phaseTitle, label: l })
  if (!again) throw notRun(l)
  const still = bad.filter((k) => !parseStdout(again[k]))
  if (still.length) {
    throw Object.assign(new Error(`${label} と ${l} が返した doc_check の stdout（${still.join('・')}）の写しが 2 回とも checksum（${STDOUT_FNV}）に合いませんでした（壊れた JSON か、欄や要素を欠いた写し）。受け取らずに止めます。この段から next_args で呼び直してください`), { rerunStage: true })
  }
  return { ...x, ...Object.fromEntries(bad.map((k) => [k, again[k]])) }
}

// copyCmds: 役の返り値の欄のうち、引数が呼び出しで変わらないコマンドの stdout。answers・backup・questions --check は呼び出しの場所が渡す。
const copyCmds = (role) => ({
  flow_check: role === 'verifier' || role === 'flowCheck' ? RULINGS_FLOW : cli('flow'),
  conflicts_check: cli('conflicts'),
  plan_check: cli('plan'),
  restore_check: RESUME_TX ? cli('restore', `--token ${RESUME_TX.restore}`) : null,
  reset_check: cli('reset', RESET_FLAGS),
})

// once: 返り値の無い呼び出しは段を止める。
async function once(label, role, prompt, schema, phaseTitle, cmds) {
  const r = await issue(label, role, prompt, schema, phaseTitle, cmds)
  if (!r) throw notRun(label)
  return r
}

// reRuled: 回答を当てる呼び出しでない resolver が ruled に入れた問いは、問いでなくなった（3b で組み直した flow から決まった）。
// 3a・3a' の ruled は回答が当たった問いなので、ここでは引かない。
// free_text は検証に回す。回答の対応づけは解釈を含み、合格しないと回答済みにならない。
// cycleKinds: ruleAndVerify の cycle の中で resolver が ID ごとに最後に返した種類。差し戻し・flow の直し・問いの形の直しの返り値も
// absorbResolver を通るので、ここで記録すれば記録漏れの呼び出しを作れない。
let cycleKinds = {}
function absorbResolver(r, reRuled) {
  for (const k of Object.keys(KIND_WORDS)) for (const id of idsOf(r, k)) cycleKinds[id] = k
  const { ids: aboutIds, about } = resolverIds(r)
  const ids = uniq([...aboutIds, ...(r.free_text || [])])
  state.about = { ...(state.about || {}), ...about }
  const asked = (r.questions || []).map((x) => x.id)
  state.questions = minus(uniq([...(state.questions || []), ...asked]), reRuled ? (r.ruled || []).map((x) => x.id) : [])
  // 問いとして返した ID は、前に回答が当たっていても今は回答待ちである（同じ ID の続きの問い。resolver.md の「回答の反映」）。
  if (asked.some((id) => (state.answered || []).includes(id))) state.answered = minus(state.answered, asked)
  state.holds = uniq([...(state.holds || []), ...(r.holds || []).map((x) => x.id)])
  // hold_items: 指摘を hold にした保持規則の項目。blocked から続けるとき、決定を得た hold の項目の経路を戻すのに使う（script は W の hold の
  // item_ids を読めないので、この run で見た指摘から引く）。
  for (const x of r.holds || []) {
    const item = x && x.about && x.about.finding ? findingItemOf(x.about.finding) : null
    if (item) state.hold_items = { ...(state.hold_items || {}), [x.id]: item }
  }
  state.superseded = uniq([...(state.superseded || []), ...(r.supersedes || [])])
  const seenRoutes = new Set((state.routes || []).map((x) => `${x.unit}|${x.id}`))
  state.routes = [...(state.routes || []), ...(r.routes || []).filter((x) => !seenRoutes.has(`${x.unit}|${x.id}`)).map((x) => ({ unit: x.unit, id: x.id }))]
  state.resolutions_sha256 = r.resolutions_sha256
  forget(ids)
  return ids
}

// absorbVerifier: 違う flow を見た合否を台帳の集合に入れると、検証していない版の合格が残る。
// flow の食い違いを同じ段のやり直しで直せるのは、この段の生成者が flow の stdout を返した（flowChecked）ときだけである。
// そうでない段（例: resolver が起動しない段 3）でやり直しても、flow.json も state.flow_digest も変わらず同じ所で止まる。
// generator: この cycle で flow.json を書いた役（null は誰も書いていない）。その役に消せない指摘は settle の flow-framer が直すので、
// ここでは止めない。誰も書いていなければ、指摘は台帳の書き込みで出たもので、flow-framer にしか直せない。
// ledgerMoved: settle の flow-framer が返した後に台帳が変わったか（settle の外では null）。flow-framer の返した stdout は指摘 0 件でしか
// 受け取らないので、変わっていればこの stdout の指摘は台帳の書き込みで出たもので、生成者に差し戻しても消えず settle の次の回に渡す。
// 変わっていなければ生成者の過少申告である。
function absorbVerifier(v, expectedSha, stage, flowChecked, generator, ledgerMoved = null) {
  const fc = flowCheckOf(v.flow_check, true)
  if (!fc) return { error: `resolver-verifier（段 ${stage}）が doc_check flow の stdout を返しませんでした`, rerun: true }
  if (fc.content_sha256 !== state.flow_digest) {
    noteIntegrity(`verifier（段 ${stage}）が検査した flow.json（${fc.content_sha256}）が、生成者が検査した版（${state.flow_digest}）と違う`)
    const noFixer = flowChecked ? '' : '。この段には flow を書く生成者がいないので、同じ段からやり直しても直らない。所有表の外で flow.json を書いたものを確かめる'
    return { error: `段 ${stage}: verifier が検査した flow.json が、生成者が doc_check flow で検査した版と違います${noFixer}`, rerun: flowChecked }
  }
  const ce = checkClaims(fc, `verifier（段 ${stage}）`, stage)
  if (ce) return ce
  const split = splitFlowFindings(fc, generator)
  if (split.unknown.length) return { error: `段 ${stage}: verifier の doc_check flow に直し手の表（FIXERS_BY_CODE）に無い符号があります: ${split.unknown.join(', ')}`, rerun: false }
  if (ledgerMoved) split.own = 0
  if (split.own && ledgerMoved === false) noteIntegrity(`${generator}（段 ${stage}）が返した doc_check flow の stdout に無い指摘が、同じ flow.json と台帳の verifier の stdout にある`)
  if (split.own) return { error: `段 ${stage}: verifier の doc_check flow に指摘が ${split.own} 件あります（${W}/checks/flow.json）`, rerun: true }
  const onlyFlow = (ids) => (ids || []).filter((id) => /^F-/.test(id))
  const unrecorded = [
    ...onlyFlow((v.fail || []).map((f) => f.id)).filter((id) => !fc.failed_current.includes(id)),
    ...onlyFlow(v.pass).filter((id) => fc.unverified.includes(id)),
  ]
  if (unrecorded.length) {
    noteIntegrity(`verifier（段 ${stage}）が返した F- の合否（${unrecorded.join(', ')}）が、doc_check flow の stdout（verifications.json の今の版）に無い`)
    return { error: `段 ${stage}: verifier が返した F- の合否 ${unrecorded.join(', ')} が verifications.json に記録されていません（put しなかったか、put の前に doc_check flow を実行した）`, rerun: true }
  }
  const undecidable = (v.fail || []).map((f) => decidableDefect(f, fc)).filter(Boolean)
  if (undecidable.length) return { error: `段 ${stage}: verifier の decidable が受け取れません（${undecidable.join(' / ')}）`, rerun: true }
  const notFlow = (ids) => (ids || []).filter((id) => !/^F-/.test(id))
  const failIds = notFlow((v.fail || []).map((f) => f.id))
  rulingsFromW(fc)
  const held = new Set(state.holds || [])
  // decidable は保持規則の文面の不合格ではなく、保持規則にしたこと自体の不合格なので、書き直し（reholdFailed）ではなく差し戻しに回す。
  const reheld = notFlow((v.fail || []).filter((f) => f.kind !== 'decidable').map((f) => f.id))
  for (const id of reheld) if (held.has(id)) holdFails[id] = (holdFails[id] || 0) + 1
  for (const id of v.pass || []) delete holdFails[id]
  // passed は resolution だけを持つ。D- の合格は次の行で failed_ids から引けば足り、運ぶと next_args が決定の数に比例して増える。
  state.passed = minus(uniq([...(state.passed || []), ...(v.pass || []).filter((id) => RESOLUTION_ID.test(id))]), failIds)
  state.failed_ids = minus(uniq([...(state.failed_ids || []), ...failIds]), v.pass || [])
  see(fc)
  if (expectedSha && v.resolutions_sha256 !== expectedSha) {
    noteIntegrity(`verifier が検証した resolutions.json（${v.resolutions_sha256}）が、resolver が書き終えた版（${expectedSha}）と違う`)
  }
  return null
}

// decidableDefect: decidable は「入力・回答・合格した裁定で値が決まるのに、問いか保持規則にした」の不合格である。決める出典が無い decidable は、
// 差し戻された resolver に決める材料を渡せず、同じ問いか保持規則が言い直されるだけになる。値のある裁定への decidable は種類の取り違え。
// deciding: verifier が書いた出典を決まった形に揃える（囲みの ` と引用符・// ・W の絶対パス・W/・行の範囲・:n・小文字の l・行の頭の 0）。揃えても形の外なら askVerifier が聞き直す。
function deciding(src) {
  let s = String(src ?? '').trim().replace(/^[`'"「]+|[`'"」]+$/g, '').trim().replace(/\/{2,}/g, '/')
  if (s.startsWith(`${W}/`)) s = s.slice(W.length + 1)
  s = s.replace(/^(?:W|\.)\//, '').replace(/:(\d+)(?:-\d+)?$/, '#L$1')
  return s.replace(/#[lL]0*(\d+)(?:-[lL]?\d+)?$/, '#L$1')
}
const DECIDING_EXAMPLE = '`input.md#L12`・`answers/g1.md#L3`・`requirements-auth.md#L40`（固定の文書）・`/repo/src/auth.py#L12`（仕様書を書く run の現物）・`RS-004`（行の範囲は最初の行だけ）'
const DECIDING_FILE = /^(?:input\.md|answers\/g[1-9]\d*\.md)#L[1-9]\d*$/
// 固定の文書は別のランで承認された決定なので、その行で値が決まる論点を問いにも保持規則にもしない（仕様書だけを書く run では、問いが
// upstream_gap になる）。仕様書を書く run では、現物（対象リポジトリの行）も実現の手段を決める出典になる（契約「## 現物と既存実装の扱い」）。
const fixedDocLine = (src) => { const m = /^((?:requirements|specifications)-[^/#]+)\.md#L[1-9]\d*$/.exec(src); return Boolean(m) && FIXED_KEYS.includes(m[1].replace('-', '/')) }
// writesSpec: doc_check の writesSpecOf の写し（同じ材料の plan.json の units に当てる）。判定の結果を state で運ぶと、next_args が
// 打ち直しの上限（test_prd_stages の NEXT_ARGS_MAX_CHARS）を超えるので、1 行の述語を写している。
const writesSpec = () => auditDocs().some((k) => k.startsWith('specifications/'))
const repoLine = (src) => writesSpec() && /^\/[^#]+#L[1-9]\d*$/.test(src)
function decidableDefect(f, fc) {
  if (!f || f.kind !== 'decidable') return null
  const row = fc.resolutions.find((x) => x.id === f.id)
  if (!row || !(row.ruling === 'hold' || (row.ruling === 'question' && !row.has_answer))) return `${f.id} は回答待ちの問いでも保持規則でもない`
  const src = typeof f.source === 'string' ? deciding(f.source) : ''
  if (DECIDING_FILE.test(src) || fixedDocLine(src) || repoLine(src)) return null
  if (RESOLUTION_ID.test(src) && src !== f.id && usableResolutions(state).includes(src)) return null
  return `${f.id} の source（${f.source == null ? 'なし' : f.source}）を決める出典として受け取れない（形の例: ${DECIDING_EXAMPLE}。RS- は根拠にしてよい resolution に限る）`
}

// checkIds: questions --check に渡す問いを script が決める呼び出し（書き換え直した分を前の返り値に写すもの）。
function resolverPrompt(label, stage, task, checkIds) {
  const domainContext = task && /plan\.domain|domain assessment/i.test(task) ? domainAssessmentNote() : ''
  return [
    header('resolver', stage, label),
    groundsBlock(),
    `${W}/checks/conflicts.json、${W}/precedent.json も読む。`,
    existingNote(),
    domainContext,
    task,
    checkIds
      ? `返る前に \`${questionsCheck(checkIds)}\` を実行し、stdout を加工せずに questions_check に入れる。`
      : `問いを出したら、返る前に \`${questionsCheck(['<question にした ID をカンマで>'])}\` を実行し、stdout を加工せずに questions_check に入れる。`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

// keepFlow: flow.json を書く権限の無い resolver の呼び出し（回答を当てる 3a・3a' 以外のすべて）。呼び出しの後の flow.json が
// state.flow_digest のままかを、その stdout で照合する（flowKept）。stdout を任意にすると、書き換えた版の stdout を返した
// 呼び出しが新しい digest として受け入れられ、verifier もその版と一致して通る。
const keepFlow = (task, why = '後に flow を照合する verifier が起動しない') =>
  `${task}\n\nこの呼び出しでは flow.json を書かない（${why}）。返る前に \`${cli('flow')}\` を実行し、stdout を加工せずに flow_check に入れる。`

// flowExtra: VERIFY_ALL の外でも検証させる要素（settle で直させたのに書き換えなかった不合格の要素）。
const flowExtra = (must) => (must.length ? `あわせて検証する: flow.json の要素 ${list(must)} の source（decision は各 case の source も。書き換えていなくても）。これらの F- も pass / fail に入れる。` : '')

// flowKept: flow.json を変えていたら同じ段をやり直しても元に戻らないので、rerun を付けない。
function flowKept(stage, ret) {
  const fc = flowCheckOf(ret.flow_check)
  if (!fc) return { error: `resolver（段 ${stage}）が doc_check flow の stdout を返しませんでした`, rerun: true }
  if (fc.content_sha256 === state.flow_digest) return null
  noteIntegrity(`resolver（段 ${stage}）の後の flow.json（${fc.content_sha256}）が、検証を通った版（${state.flow_digest}）と違う`)
  return { error: `段 ${stage}: flow.json を書く権限の無い resolver の呼び出しの後で flow.json が変わっています。所有表の外で flow.json を書いたものを確かめる`, rerun: false }
}

// VERIFY_ALL: 検証する要素は W から取らせる。script は書き換えた要素を返り値でしか知らないので、一覧だけにすると、返り値に載せずに書いた
// 呼び出しの書き込みや所有表の外の書き込みを、誰も検証しないまま通す。
const VERIFY_ALL = `検証の最初に \`${cli('flow')}\` を実行し、その unverified のうち failed_current に無い要素すべての source（decision は各 case の source も）を検証して、その F- も pass / fail に入れる。`

function verifierPrompt(label, stage, ids, extra) {
  return [
    header('verifier', stage, label),
    `検証する resolution の ID: ${list(ids)}`,
    `根拠にしてよい resolution（合格・回答済み。decidable の source に挙げてよい）: ${list(usableResolutions(state))}`,
    `decidable の source の形（例）: ${DECIDING_EXAMPLE}`,
    VERIFY_ALL,
    extra || '',
    `検証の最後に \`${RULINGS_FLOW}\` を実行し、stdout を加工せずに flow_check に入れる。`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

// askVerifier: 検証を求めていない resolution の合否は数えない。数えると、回答待ちの問いが差し戻しと変換で保持規則に書き換わり、
// 回答済みの問いは不合格の集合に入って黙って消える。W に put された合否が script の持つ合否と違えば、reconcile が carry にして検証させ直す。
// decidable を受け取れない返り値（形の外の出典・値のある裁定への decidable）は、同じ verifier に 1 回だけ聞き直す。止めると、出典の書き方だけで段が止まる。
async function askVerifier(label, stage, given, extra, phaseTitle) {
  const ids = uniq([...given, ...carry])
  const undecidable = (x) => {
    const fc = flowCheckOf(x.flow_check, true)
    const bad = fc ? x.fail.map((f) => decidableDefect(f, fc)).filter(Boolean) : []
    return bad.length ? { count: bad.length, text: bad.join(' / ') } : null
  }
  const ask = (l, note) => once(l, 'verifier', [verifierPrompt(l, stage, ids, extra), note].filter(Boolean).join('\n\n'), VERIFIER_SCHEMA, phaseTitle)
  const done = await rework(await ask(label, ''), undecidable, (_, d, n) => ask(reworkLabel(`${label}-source`, n), `前の返り値の decidable を受け取れなかった（${d.text}）。出典を例の形で書くか、値のある裁定なら decidable にせずに検証し直して返す。`), 1)
  const v = { ...done.got, fail: done.got.fail.map((f) => (f.kind === 'decidable' && typeof f.source === 'string' ? { ...f, source: deciding(f.source) } : f)) }
  carry = minus(carry, [...v.pass, ...v.fail.map((f) => f.id)])
  const unasked = (id) => RESOLUTION_ID.test(id) && !ids.includes(id)
  const dropped = uniq([...v.pass, ...v.fail.map((f) => f.id)].filter(unasked))
  if (dropped.length) state.notices = uniq([...(state.notices || []), `verifier（${label}）が検証を求めていない ${list(dropped)} の合否を返した（合否に数えていない）`])
  return { ...v, pass: v.pass.filter((id) => !unasked(id)), fail: v.fail.filter((f) => !unasked(f.id)) }
}

const ANSWERED_KINDS = ['ruled', 'free_text']
// 変換後の question は関連性と根拠を独立 verifier に再検証させるが、不合格後に resolver へ再度差し戻さない。
// resolver が doc_check flow の stdout を返したら、検証する ID が無くても verifier を起動する。flow の閉包は、生成者の
// stdout と別の agent の stdout の照合でしか script から確かめられない。例外は unchanged のときだけで、そのときは
// settle の independentFlow の flow-check が別の agent の stdout を取る。
async function resolveCycle(stage, opt) {
  const before = usableResolutions(state)
  const res = await ruleAndVerify(stage, opt)
  if (res.error) return res
  // 自由記述の回答は、対応づけが verifier に合格して初めて回答が当たったことになる。合格は問いの形の合格でもありうるので、この cycle の
  // resolver が最後に回答として返した（ANSWERED_KINDS）ものに限る。差し戻しで続きの問いに変えた ID を入れると、次のゲートで聞かれずに落ちる。
  if (opt.answered) state.answered = uniq([...(state.answered || []), ...opt.answered.filter((id) => (res.passed || []).includes(id) && ANSWERED_KINDS.includes((res.kinds || {})[id]))])
  const se = await settle(stage, res.verified || null, opt.phase, before, opt.allowQuestions, opt.reflectLater)
  if (se) return se
  return res
}

// unchanged: 回答を当てた resolver が、検証する resolution も flow の変更も持ち込まず、今の版に合否の無い要素も無い（依頼者の「変えたものの
// 再検証は AI の判断で飛ばさない」に触れないよう、変えたものが無いという事実だけで決める）。flow が段の入口の版のままなら、その版は前の段の出口
// （exitViolation の seen）か入口の enterFromDisk で別の agent が照合している。生成者の自己申告で外すが、settle の independentFlow が flow-check に
// 数え直させ、verifyLeft が reconcile で carry を数え直して残りを検証させる。外した cycle の ruleUnruled が申告した組（claimedIssues）は、
// その flow-check の doc_check flow の stdout の pair_keys と照合する（checkClaims）。
const unchanged = (fe, ids) => Boolean(fe && fe.fc) && !fe.changed && !ids.length && !unjudgedElements(fe.fc).length

// answering: 今の段で回答を当てている問い（stageApply が入れる）。差し戻しで問い（回答待ちの問いの decidable を含む）か回答の当たった問いを
// 直す resolver は、回答（answer）を put しうる。
let answering = new Set()
const putsAnswers = (ids) => ids.some((id) => answering.has(id) || pendingQuestions(state).includes(id) || (state.answered || []).includes(id))

// afterResolver: 生成者の resolver の結果を受ける 1 か所。flow を書ける呼び出し（writesFlow）は返した flow の stdout を照合し、flow を変えたか
// 回答を put しうる呼び出し（puts）は、返した conflicts の stdout から未裁定の組を同じ cycle で裁定に回す（組は flow と回答が当たった問いで決まる）。
// 段の本体・その差し戻し・settle と verifyLeft の差し戻し（fixFailed）が、呼び出し側ごとの条件を持たずにここを通る。conflicts の stdout が
// 無ければ、その stdout だけを取り直させる（上限は MAX_CHECK_REWORK。組を数えないまま段を止めない）。
async function afterResolver(stage, owner, r, phaseTitle, allowQuestions, { writesFlow, puts }) {
  const fe = writesFlow ? await applyReturnedFlow(owner, r, phaseTitle, puts) : flowKept(owner, r) || { checked: false }
  if (fe.error) return fe
  if (!fe.changed && !puts) return { fe, ids: [] }
  const missing = (x) => (conflictsCheckOf(x.conflicts_check) ? null : { text: 'conflicts_check が無い' })
  const done = await rework({ conflicts_check: writesFlow ? fe.conflicts : r.conflicts_check }, missing, async (_, d, n) => {
    const label = reworkLabel(`resolver:${owner}-conflicts`, n)
    const again = await once(label, 'resolver', resolverPrompt(label, `${owner}（組の数え直し）`, keepFlow(`組を数え直す（裁定は変えない）。\`${cli('conflicts')}\` → conflicts_check（stdout を加工せずに入れる）。`, '組を数え直すだけである')), RESOLVER_SCHEMA, phaseTitle)
    absorbResolver(again)
    return again
  }, MAX_CHECK_REWORK)
  const pe = await ruleUnruled(stage, owner, done.got.conflicts_check, null, phaseTitle, allowQuestions)
  if (pe.error) return pe
  return { fe, ids: pe.ids }
}

async function ruleAndVerify(stage, opt) {
  const phaseTitle = opt.phase
  const writesFlow = Boolean(opt.answered)
  const entryDigest = state.flow_digest
  // framed: cycle の前に flow-framer が flow を書いた（3b-reframe）ときの台帳の版。resolver が書かなければその書き込みとして照合し、settle と同じく
  // 台帳が動いたかで flow-framer の過少申告と台帳由来の指摘を分ける（null にすると過少申告が settle へ素通りする）。
  const flowWriter = () => (state.flow_digest !== entryDigest ? 'resolver' : opt.framed ? 'flowFramer' : null)
  const ledgerMoved = () => (flowWriter() === 'flowFramer' ? state.resolutions_sha256 !== opt.framed.ledger : null)
  const asTask = (t) => (writesFlow ? `${t}\n\ndoc_check flow の指摘のうち ${FRAMER_ONLY_CODES.join('・')} は触らない（${reflector(running)} が open.json に起票して直す。resolver.md の「回答の反映」）。` : keepFlow(t, '裁定を flow に写すのは flow-framer である'))
  const wasQuestion = new Set(pendingQuestions(state))
  let ids = []
  let flowChecked = Boolean(opt.flowChanged)
  let returned = null
  let byOption = []
  cycleKinds = {}
  const kinds = cycleKinds
  if (opt.task) {
    const label = `resolver:${stage}`
    const r = await once(label, 'resolver', resolverPrompt(label, stage, asTask(opt.task)), RESOLVER_SCHEMA, phaseTitle)
    ids = absorbResolver(r, !writesFlow)
    if (opt.targets) state.missed = uniq([...(state.missed || []), ...missedTargets(opt.targets, r)])
    const after = await afterResolver(stage, stage, r, phaseTitle, opt.allowQuestions, { writesFlow, puts: writesFlow })
    if (after.error) return after
    const fe = after.fe
    flowChecked = flowChecked || fe.checked
    returned = fe
    const qe = await checkQuestions(stage, stage, r, phaseTitle, opt.recheck)
    if (qe) return qe
    if (opt.answered) {
      // 検証に落ちて問いに変えた裁定は、候補が検証を通っていないので、候補の選択でも verifier に回す。
      const failed = new Set(state.failed_ids || [])
      byOption = (r.ruled || []).map((x) => x.id).filter((id) => opt.answered.includes(id) && !failed.has(id) && kinds[id] === 'ruled')
      state.answered = uniq([...(state.answered || []), ...byOption])
      ids = minus(ids, byOption)
    }
    ids = uniq([...ids, ...after.ids])
  }
  if (!ids.length && !carry.length && !opt.verifyExtra && !flowChecked) return { ok: true, passed: [], kinds }
  const v1Label = `verifier:${stage}v`
  if (unchanged(returned, ids)) {
    skipped.push({ step: v1Label, fact: SKIP.unchanged, ids: byOption })
    unchecked = { ...unchecked, ownsFlow: ownsFlowOf(unchecked, stage) }
    return { ok: true, passed: [], kinds }
  }
  const v1 = await askVerifier(v1Label, `${stage}v`, ids, opt.verifyExtra || '', phaseTitle)
  const ve1 = absorbVerifier(v1, state.resolutions_sha256, `${stage}v`, flowChecked, flowWriter(), ledgerMoved())
  if (ve1) return ve1
  let verified = flowCheckOf(v1.flow_check, true)
  if (!v1.fail.length) return { ok: true, passed: v1.pass, verified, kinds }

  const fix = fixOf(stage)
  // 落ちた決定・要素の検証の裁定は価値の論点ではない（落ちた出典の扱い）ので、変換と同じく聞ける段でも保持規則にしてよい。
  orderHolds([], v1.fail.filter((f) => !RESOLUTION_ID.test(f.id)).map((f) => `verification:${f.id}`))
  const r2Label = `resolver:${fix}`
  const puts2 = writesFlow || putsAnswers(v1.fail.map((f) => f.id))
  const r2 = await once(
    r2Label,
    'resolver',
    resolverPrompt(r2Label, `${fix}（差し戻し）`, asTask([`verifier が不合格にした項目だけを 1 回直す（resolver.md の「差し戻し」）。D- / F- の項目は about を {verification} にした resolution で置き換える。`, reworkLines(v1.fail), pointedLines(ownItems(v1.fail.map((f) => f.id), state)), opt.answered ? answerExcerpt(state.gate, v1.fail.map((f) => f.id)) : '', puts2 ? ANSWER_CONFLICTS : '', `${askNote(opt.allowQuestions)}${DECIDABLE_NOTE}`].filter(Boolean).join('\n'))),
    RESOLVER_SCHEMA,
    phaseTitle
  )
  const unfixed = unreturned(fix, r2, v1.fail.map((f) => f.id).filter((id) => RESOLUTION_ID.test(id)), Object.keys(KIND_WORDS))
  if (unfixed) return { error: unfixed }
  // 落ちた要素は問いにも保持規則にも変えられないので、{verification} の裁定が無いと settle に写す値も、進めてよい理由も無い。
  const ruledAbout = new Set(Object.values(resolverIds(r2).about))
  const unruledEls = v1.fail.map((f) => f.id).filter((id) => /^F-/.test(id) && !ruledAbout.has(`verification:${id}`))
  if (unruledEls.length) return { error: `段 ${fix}: 検証に落ちた要素 ${list(unruledEls)} の about を {verification} にした resolution を resolver が返しませんでした`, rerun: true }
  let ids2 = absorbResolver(r2, !writesFlow)
  const after2 = await afterResolver(stage, fix, r2, phaseTitle, opt.allowQuestions, { writesFlow, puts: puts2 })
  if (after2.error) return after2
  flowChecked = flowChecked || after2.fe.checked
  const qe2 = await checkQuestions(stage, fix, r2, phaseTitle, null)
  if (qe2) return qe2
  ids2 = uniq([...ids2, ...after2.ids])
  const v2Label = `verifier:${fix}v`
  const v2 = await askVerifier(v2Label, `${fix}v`, ids2, '', phaseTitle)
  const ve2 = absorbVerifier(v2, state.resolutions_sha256, `${fix}v`, flowChecked, flowWriter(), ledgerMoved())
  if (ve2) return ve2
  verified = flowCheckOf(v2.flow_check, true)
  let passed = uniq([...minus(v1.pass, v2.fail.map((f) => f.id)), ...v2.pass])
  const rh = await reholdFailed(stage, fix, phaseTitle)
  if (rh && rh.error) return rh
  if (rh) verified = rh.fc
  const domainFailures = domainAssessmentFailures(v2.fail, state.about)
  if (domainFailures.length) return { error: `段 ${stage}: domain assessment ${list(domainFailures.map((f) => f.id))} の独立検証が修正後も失敗しました。無効な質問や保持規則に変換せず run を停止します`, rerun: false }
  // 変換は resolution を question か hold に書き換えるだけで、決定や flow の要素は変えられない。落ちた要素は settle が直させる（failedOpen）。
  const toConvert = convertible(v2.fail)
  if (!toConvert.length) return { ok: true, passed, verified, kinds }
  const ce = await convertFailed(stage, stage, toConvert, phaseTitle, opt.allowQuestions, wasQuestion)
  if (ce && ce.error) return ce
  if (ce) {
    verified = ce.fc
    passed = uniq([...passed, ...(ce.passed || [])])
  }
  return { ok: true, passed, verified, kinds }
}

// reworkLines・askNote: 差し戻しのプロンプト。段の本体（ruleAndVerify）と settle・verifyLeft（fixFailed）で同じ文面にする。askNote は
// 裁定を返すどの呼び出しにも付ける（聞ける段で指定の外の hold を返すと、issue が問いに書き換え直させる）。
// decidable は決める出典を渡さないと、差し戻された resolver が同じ問いか保持規則を言い直すだけになる。
const reworkLines = (fails) => fails.map((f) => `- ${f.id}: ${f.kind}${f.reason ? `（${f.reason}）` : ''}${f.kind === 'decidable' ? `（決める出典: ${f.source}）` : ''}`).join('\n')
const askNote = (allowQuestions) =>
  allowQuestions
    ? 'この段では依頼者に聞けるので、script が指定しない hold を作らない（根拠を補えない価値の判断は question にする）。'
    : 'この段では依頼者に聞けないので、根拠を補えない価値の判断は question ではなく hold にする。'
const DECIDABLE_NOTE = 'decidable の項目は、その出典で値を決める。'
const ANSWER_CONFLICTS = `最後に \`${cli('flow')}\` → flow_check と \`${cli('conflicts')}\` → conflicts_check（回答を当て直すと組が変わる）。`

// convertible: 差し戻しの後も落ちた裁定のうち、変換に回すもの。hold のまま落ちた保持規則は書き直し（reholdFailed）に回すが、decidable で
// 落ちた保持規則は文面の誤りではないので変換に回す（聞ける段で価値の論点なら問いにする）。
const convertible = (fails) => fails.filter((f) => RESOLUTION_ID.test(f.id) && (f.kind === 'decidable' || !(state.holds || []).includes(f.id)))

// fixFailed: settle と verifyLeft の verifier に落ちた裁定（RS-）を、段の本体の差し戻しと同じく 1 回だけ直させて検証し直し、domain assessment 以外で
// まだ落ちるものを変換する。domain assessment は修正後も不合格なら下のガードで blocked にする。直さずに変換すると、補えた根拠や決まっていた値が問いや保持規則になる。
// 問いに変えたものは `convertFailed` の後続 verifier が関連性と根拠を再検証し、さらに resolver へは差し戻さない。
async function fixFailed(stage, owner, fails, phaseTitle, allowQuestions) {
  const ids = uniq(fails.map((f) => f.id))
  const label = `resolver:${owner}-fix`
  const puts = putsAnswers(ids)
  const r = await once(
    label,
    'resolver',
    resolverPrompt(label, `${owner}（差し戻し）`, keepFlow([`verifier が不合格にした項目だけを 1 回直す（resolver.md の「差し戻し」。理由は \`${getCli('verifications', ids)}\`）。`, reworkLines(fails), pointedLines(ownItems(ids, state)), answerExcerpt(state.gate, ids), puts ? ANSWER_CONFLICTS : '', `${askNote(allowQuestions)}${DECIDABLE_NOTE}`].filter(Boolean).join('\n'))),
    RESOLVER_SCHEMA,
    phaseTitle
  )
  const bad = onlyAsked(`${owner}-fix`, r, ids, ['ruled', ...answerKinds(allowQuestions)])
  if (bad) return { error: bad }
  absorbResolver(r)
  const after = await afterResolver(stage, `${owner}-fix`, r, phaseTitle, allowQuestions, { writesFlow: false, puts })
  if (after.error) return after
  const qe = await checkQuestions(stage, `${owner}-fix`, r, phaseTitle, null)
  if (qe) return qe
  const v = await askVerifier(`verifier:${owner}-fixv`, `${owner}v（差し戻し）`, uniq([...ids, ...after.ids]), '', phaseTitle)
  const ve = absorbVerifier(v, state.resolutions_sha256, `${owner}-fixv`, false, null)
  if (ve) return ve
  let fc = flowCheckOf(v.flow_check, true)
  const rh = await reholdFailed(stage, `${owner}-fix`, phaseTitle)
  if (rh && rh.error) return rh
  if (rh) fc = rh.fc
  const domainFailures = domainAssessmentFailures(v.fail, state.about)
  if (domainFailures.length) return { error: `段 ${stage}: domain assessment ${list(domainFailures.map((f) => f.id))} の独立検証が修正後も失敗しました。無効な質問や保持規則に変換せず run を停止します`, rerun: false }
  const ce = await convertFailed(stage, owner, convertible(v.fail), phaseTitle, allowQuestions)
  if (ce && ce.error) return ce
  return { fc: ce ? ce.fc : fc }
}

// independentFlow: 判断（settle の起動・残りの数え上げ・直す役の割り当て）に使う doc_check flow の stdout。最後の verifier の後に
// resolver を起動していたら（unchecked）、その resolver と別の agent（flow-check）に実行し直させ、その stdout だけを使う。
// verifier の stdout があれば、閉じた O- を引く要素（open_only）はそこから取る。その後の resolver は flow と合格の集合を変えない
// （変換と保持規則への変換は onlyAsked、flow は flowKept で確かめる）。
async function independentFlow(verified, phaseTitle) {
  if (!unchecked) return { fc: verified }
  const { tag, responded, claimed, ownsFlow } = unchecked
  const label = `flow-check:${tag}`
  const x = await once(label, 'flowCheck', [header('flowCheck', tag, label), `実行する: \`${RULINGS_FLOW}\`。stdout を加工せずに flow_check に入れて返す。`].join('\n\n'), FLOW_CHECK_SCHEMA, phaseTitle)
  const fc = x && flowCheckOf(x.flow_check, true)
  if (!fc) return { error: `flow-check（段 ${tag}）が doc_check flow の stdout を返しませんでした`, rerun: true }
  if (fc.content_sha256 !== state.flow_digest) {
    noteIntegrity(`flow-check（段 ${tag}）が検査した flow.json（${fc.content_sha256}）が、検証を通った版（${state.flow_digest}）と違う`)
    if (ownsFlow) return { error: `段 ${tag}: W の flow.json が、resolver が申告した版ではありません（この版は検証していません）`, rerun: true }
    return { error: `段 ${tag}: resolver の後に flow.json が変わっています。所有表の外で flow.json を書いたものを確かめる`, rerun: false }
  }
  const unknown = Object.keys(fc.codes).filter((code) => !FIXERS_BY_CODE[code])
  if (unknown.length) return { error: `段 ${tag}: flow-check の doc_check flow に直し手の表（FIXERS_BY_CODE）に無い符号があります: ${unknown.join(', ')}`, rerun: false }
  const ce = checkClaims(fc, `flow-check（段 ${tag}）`, running)
  if (ce) return ce
  see(fc)
  // resolutions は --rulings、lint の欄は --lint の実行にだけ出るので、両側から外して比べる（付けて実行しても申告の食い違いにしない）。
  const plain = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'resolutions' && !k.startsWith('lint')))
  const [ran, said] = [plain(fc), claimed && plain(claimed)]
  const differ = !responded ? [] : said ? uniq([...Object.keys(ran), ...Object.keys(said)].filter((k) => canonicalText(ran[k]) !== canonicalText(said[k]))) : ['stdout']
  if (differ.length) noteIntegrity(`resolver（段 ${tag}）が返した doc_check flow の stdout が、flow-check が同じ flow.json で実行した stdout と ${differ.join('・')} で違う`)
  if (!verified) return { fc }
  const stale = [...verified.stale_refs, ...fc.stale_refs.filter((x) => !verified.stale_refs.some((y) => y.el === x.el && y.ref === x.ref))]
  return { fc: { ...fc, open_only: verified.open_only, stale_refs: stale } }
}

// unreturned: 求めた ID を resolver が求めた種類で返したか。台帳の集合に入れる前に確かめる。返らない ID はどの検証にも変換にも
// 回らず、合否も保持規則も無いまま台帳に残る。
const KIND_WORDS = { ruled: 'ruled', questions: 'question', holds: 'hold', free_text: 'free_text' }
const idsOf = (r, k) => (r[k] || []).map((x) => (typeof x === 'string' ? x : x && x.id))
function unreturned(stage, r, asked, kinds) {
  const got = kinds.flatMap((k) => idsOf(r, k))
  const missing = asked.filter((id) => !got.includes(id))
  return missing.length ? `段 ${stage}: 求めた ${list(missing)} を resolver が ${kinds.map((k) => `${KIND_WORDS[k]} ${kinds.length > 1 ? 'にも' : 'に'}`).join(' ')}返しませんでした` : null
}

// onlyAsked: ID を question か hold に変える呼び出しの返り値の決まりは契約 §resolver。
function onlyAsked(stage, r, asked, kinds) {
  const missing = unreturned(stage, r, asked, kinds)
  if (missing) return missing
  const extra = uniq(['ruled', 'questions', 'holds'].flatMap((k) => idsOf(r, k).filter((id) => !kinds.includes(k) || !asked.includes(id))))
  if (extra.length) return `段 ${stage}: 変換を求めていない ${list(extra)} を resolver が返しました（この呼び出しは求めた ID を ${kinds.map((k) => KIND_WORDS[k]).join(' か ')} にするだけ）`
  return null
}

// answerKinds: 値を決めずに返す種類。聞けない段の question は、聞くゲートにも保持規則への変換（holdLeft は段の最後に 1 回）にも
// 届かないまま回答待ちで残るので、聞けない段の settle の中の resolver からは受け取らない。
const answerKinds = (allowQuestions) => (allowQuestions ? ['questions', 'holds'] : ['holds'])

function outsideKinds(stage, r, kinds) {
  const extra = uniq(['ruled', 'questions', 'holds'].filter((k) => !kinds.includes(k)).flatMap((k) => idsOf(r, k)))
  return extra.length ? `段 ${stage}: ${list(extra)} を resolver が ${kinds.map((k) => KIND_WORDS[k]).join('・')} 以外で返しました（この段では依頼者に聞けない）` : null
}

// convertFailed: 差し戻しの後も検証に落ちた裁定（RS-）を、値を決めずに question か hold に書き換える。question は独立 verifier に relevance と根拠を
// 再検証させ、落ちたら run を止める（根拠不足の裁定を問いに変えるだけで検証を迂回できると、質問条件を満たさない問いがゲートに届く）。聞ける段では、価値の論点（VALUE_ABOUT）・価値の判断・cycle の入口で問いだった ID を
// question にする。hold にすると、依頼者に聞けば答えの出る論点が保持規則になる。検証の裁定（{verification}）は decidable でも価値の論点ではない。
// 依頼者の回答を根拠にした hold（answer_holds。designatedHold）は hold のまま変える（問いにすると、保留と答えた依頼者に聞き直す）。ただし decidable の
// 出典がその回答の節なら回答は実際の選択で、差し戻しで当てさせても hold のままなので、これまでどおり問いにする（hold のままだと依頼者の回答が保持規則に化ける）。
// decidable で落ちたものは値の無い裁定（回答待ちの問いか保持規則。decidableDefect が verifier の stdout で確かめた）なので、既にその種類なら書き換えない。
// wasQuestion: 差し戻しの cycle の入口で回答待ちだった問い。settle の verifier の合否は askVerifier がその回に裁定した ID に限るので渡さない。
async function convertFailed(stage, owner, fails, phaseTitle, allowQuestions, wasQuestion = new Set()) {
  const answerHeld = (f) => Boolean(seen && seen.answer_holds.some((x) => x.id === f.id)) && !answerChosen(f, seen)
  const to = (f) => (allowQuestions && !answerHeld(f) && (f.kind === 'value_as_method' || wasQuestion.has(f.id) || valueKey((state.about || {})[f.id])) ? 'question' : 'hold')
  const already = (f) => f.kind === 'decidable' && (to(f) === 'hold') === (state.holds || []).includes(f.id)
  const todo = uniq(fails.filter((f) => !already(f)).map((f) => f.id)).map((id) => fails.find((f) => f.id === id))
  if (!todo.length) return null
  orderHolds(todo.filter((f) => to(f) === 'hold').map((f) => f.id))
  const convert = todo.map((f) => `- ${f.id} → ${to(f)}（${f.kind}）`).join('\n')
  log(`段 ${owner}: 検証に落ちた ${todo.length} 件を、理由で問いと保持規則に分けます`)
  const label = `resolver:${owner}-convert`
  const r = await once(
    label,
    'resolver',
    resolverPrompt(label, `${owner}（変換）`, keepFlow(`次の項目は検証に落ちた。値を決めずに、指定のとおり question（候補と影響を付ける）か hold（保持規則と Issue の文案）に書き換える。ID は変えない。\n${convert}`)),
    RESOLVER_SCHEMA,
    phaseTitle
  )
  const bad = onlyAsked(owner, r, todo.map((f) => f.id), answerKinds(allowQuestions))
  if (bad) return { error: bad }
  const kindOf = (f) => (to(f) === 'question' ? 'questions' : 'holds')
  const swappedIn = (x, fs) => fs.filter((f) => !idsOf(x, kindOf(f)).includes(f.id))
  let got = r
  const swapped = swappedIn(r, todo)
  if (swapped.length) {
    // 指定と違う種類で返したら 1 回だけ書き換え直させ、その ID の分だけを返り値に写す。
    const l = `resolver:${owner}-convert-kind`
    const ids = swapped.map((f) => f.id)
    const asked = uniq([...idsOf(r, 'questions').filter((id) => !ids.includes(id)), ...swapped.filter((f) => to(f) === 'question').map((f) => f.id)])
    const r2 = await once(l, 'resolver', resolverPrompt(l, `${owner}（変換の種類の直し）`, keepFlow(`次の項目を指定と違う種類で返した。値を決めずに、指定のとおりに書き換え直す。ID は変えない。\n${swapped.map((f) => `- ${f.id} → ${to(f)}（${f.kind}）`).join('\n')}`), asked.length ? asked : null), RESOLVER_SCHEMA, phaseTitle)
    const bad2 = onlyAsked(`${owner}-convert-kind`, r2, ids, answerKinds(allowQuestions))
    if (bad2) return { error: bad2 }
    const still = swappedIn(r2, swapped).map((f) => f.id)
    if (still.length) return { error: `段 ${owner}: ${list(still)} を resolver が書き換え直しても指定と違う種類（question と hold）で返しました` }
    const keep = (k) => [...(r[k] || []).filter((x) => !ids.includes(x && x.id)), ...(r2[k] || [])]
    got = { ...r, questions: keep('questions'), holds: keep('holds'), resolutions_sha256: r2.resolutions_sha256, flow_check: r2.flow_check, questions_check: asked.length ? r2.questions_check : r.questions_check }
    noTwice(l, got)
  }
  absorbResolver(got)
  const kept = flowKept(`${owner}-convert`, got)
  if (kept) return kept
  const qe = await checkQuestions(stage, `${owner}-convert`, got, phaseTitle, null)
  if (qe) return qe
  const questions = todo.filter((f) => to(f) === 'question').map((f) => f.id)
  if (!questions.length) return null
  const checked = await independentFlow(null, phaseTitle)
  if (checked.error) return checked
  if (!checked.fc) return { error: `段 ${stage}: 問いへの変換後に resolver の doc_check flow を独立に確認できませんでした`, rerun: false }
  const labelV = `verifier:${owner}-convertv`
  const v = await askVerifier(labelV, `${owner}v（問いへの変換）`, questions, '', phaseTitle)
  const ve = absorbVerifier(v, state.resolutions_sha256, `${owner}-convertv`, false, null)
  if (ve) return ve
  const rejected = v.fail.filter((f) => questions.includes(f.id))
  if (rejected.length) {
    return { error: `段 ${stage}: 問いへの変換後も関連性・根拠の検証に落ちました（${rejected.map((f) => `${f.id}: ${f.kind}${f.reason ? `（${f.reason}）` : ''}`).join(' / ')}）。条件を満たす質問として確認できるまで依頼者に提示できません`, rerun: false }
  }
  const missing = minus(questions, v.pass)
  if (missing.length) return { error: `段 ${stage}: 問いへの変換後の独立検証が合格を返しませんでした（${list(missing)}）。確認できるまで依頼者に提示できません`, rerun: false }
  return { fc: flowCheckOf(v.flow_check, true), passed: v.pass.filter((id) => questions.includes(id)) }
}

// claimedIssues: 未裁定の論点を選ぶのに使った組と O- は、flow か回答を書いた生成者の自己申告である。組と O- は flow.json・decisions.json・
// open.json と回答が当たった問いで決まる。申告の後の resolver は組を増やさない（組の裁定は組にならない）が、supersedes を書く put と
// 回答が外れることで組は減る（減った組は解消である）。照合する側が数えた組・O- のうち、申告にもどの resolution の about にも無いものが
// あれば、申告から漏れた論点が裁定されないまま進むので不一致にする（申告にあって今は無いものは不一致にしない）。
let claimedIssues = null
const claimIssues = (by, pairKeys, openIds) => {
  claimedIssues = { by, pair_keys: pairKeys, open_ids: openIds || null }
}
// checkClaims: 申告を照合するのは、申告の後で最初に同じ flow.json の doc_check flow を実行した別の agent（verifier か、verifier を外した
// cycle の後の settle の flow-check）である。
function checkClaims(fc, who, stage) {
  const told = claimedIssues
  claimedIssues = null
  const known = new Set(Object.values(state.about || {}))
  const keyOf = { pair_keys: (k) => k, open_ids: (id) => `open:${id}` }
  const leaked = (k) => uniq(fc[k] || []).filter((x) => !uniq(told[k]).includes(x) && !known.has(keyOf[k](x)))
  const differ = told ? ['pair_keys', ...(told.open_ids ? ['open_ids'] : [])].filter((k) => leaked(k).length) : []
  if (!differ.length) return null
  noteIntegrity(`${told.by} が申告した ${differ.join('・')} が、${who} の doc_check flow の stdout と違う`)
  return { error: `段 ${stage}: 裁定に回した未裁定の論点（${differ.join('・')}）が、${who} が同じ flow.json で数えたものと違います（${told.by} の申告）`, rerun: true }
}

// unruled: about の種類（pair: / open:）ごとに、どの resolution の about にもまだ無いキー。同じ呼び出しで裁定中の論点（まだ
// 合格していない）も about には入っているので、closedKeys だけで引くと裁定中の論点を二重に渡す。
const unruled = (keys, kind) => {
  const known = new Set(Object.values(state.about || {}).filter((k) => k && k.startsWith(`${kind}:`)))
  return uniq(keys).filter((k) => !known.has(k))
}

// unruledIssues: flow を書いた後の、まだどの resolution の about にも無い O- と組。3b の組み直しの後も settle の後も、この集合を裁定に回す。
const unruledIssues = (openIds, pairKeys) => ({ opens: unruled((openIds || []).map((id) => `open:${id}`), 'open'), pairs: unruled(pairKeys, 'pair') })

// ruleUnruled: 組は要素の id・label・constrained_by と、回答が当たった問い（answer の組）で決まるので、回答を当てるか裁定の反映で要素を足すと、
// まだ誰も裁定していない組が生まれる。組の裁定は組の側に入らない（doc_check の answerPairs）ので、この輪は 1 回で閉じる。
// settle の flow-framer は open.json に O- を足しうる（kind が invariant の O- で破壊的な工程を縛る）ので、その O- も同じ呼び出しで裁定に回す。
// openIds を渡すのは open.json を書く flow-framer の後だけ（resolver は open.json を書かない。それ以外は null）。
async function ruleUnruled(stage, owner, conflictsText, openIds, phaseTitle, allowQuestions) {
  const cc = conflictsCheckOf(conflictsText)
  if (!cc) return { error: `段 ${stage}: flow を変えたか回答を当てた呼び出しが doc_check conflicts の stdout を返しませんでした`, rerun: true }
  claimIssues(`段 ${owner} で flow か回答を書いた生成者`, cc.pair_keys, openIds)
  return ruleIssues(stage, owner, cc.pair_keys, openIds, phaseTitle, allowQuestions)
}

// ruleIssues: pairKeys・openIds のうち、どの resolution の about にも無い組と O- を 1 回の resolver に裁定させる。
async function ruleIssues(stage, owner, pairKeys, openIds, phaseTitle, allowQuestions) {
  const { opens, pairs } = unruledIssues(openIds, pairKeys)
  if (!opens.length && !pairs.length) return { ids: [] }
  const tag = opens.length ? 'opens' : 'pairs'
  const label = `resolver:${owner}-${tag}`
  const task = [
    `flow を変えたか回答を当てた後に、まだ裁定の無い論点がある。これだけを裁定する（resolver.md の「未裁定の論点」）。`,
    pairs.length ? `- まだ裁定の無い組（${W}/checks/conflicts.json）: ${list(pairs)}` : '',
    opens.length ? `- まだ裁定の無い open: ${list(opens.map((k) => k.slice(5)))}（\`${getCli('open', opens.map((k) => k.slice(5)))}\`）` : '',
    pointedLines(issueItems([...opens, ...pairs])),
    askNote(allowQuestions),
  ]
    .filter(Boolean)
    .join('\n')
  const r = await once(label, 'resolver', resolverPrompt(label, `${owner}（未裁定の論点）`, keepFlow(task, '組と未決の裁定は flow を変えない')), RESOLVER_SCHEMA, phaseTitle)
  const outside = outsideKinds(`${owner}-${tag}`, r, ['ruled', ...answerKinds(allowQuestions)])
  if (outside) return { error: outside }
  const ids = absorbResolver(r)
  state.missed = uniq([...(state.missed || []), ...missedTargets([...opens, ...pairs], r)])
  const kept = flowKept(`${owner}-${tag}`, r)
  if (kept) return kept
  const qe = await checkQuestions(stage, `${owner}-${tag}`, r, phaseTitle, null)
  if (qe) return qe
  return { ids }
}

// frameRun: lint は flow を起草する段（2・3b-reframe）の flow-framer だけに付ける。settle の flow-framer は裁定を写すだけで、lint で要素を
// 書き換えさせると <段>v-settle が検証する要素が増え、settle の収束（MAX_SETTLE_ROUNDS）が変わる。
const frameRun = (lint) =>
  lint
    ? `実行する: \`${cli('flow', '--lint')}\` を findings と lint の両方が 0 件になるまで（3 回まで。lint の直し方は ${W}/checks/flow.lint.json の fix）、最後に \`${cli('conflicts')}\`。最後に実行した 2 つの stdout を加工せずに flow_check と conflicts_check に入れる。`
    : `実行する: \`${cli('flow')}\` を 0 件になるまで（3 回まで）、最後に \`${cli('conflicts')}\`。最後に実行した 2 つの stdout を加工せずに flow_check と conflicts_check に入れる。`

const reworkLabel = (label, n) => (n === 1 ? label : `${label}-${n}`)
// fixOf: v1 の不合格の差し戻しの段名。段名（STAGES）に 3a' があるので、`'` を足す形にすると段 3a の差し戻しと段 3a' の本体が同じ label になり、
// label だけを持つ journal の started から起動の理由を分けられない。
const fixOf = (stage) => `${stage}-fix`

// lintOf: lint の件数（欄が無ければ null）。lint_codes の件数の和と合わない写しも受け取らない。
function lintOf(fc) {
  if (!fc || !Number.isInteger(fc.lint) || !fc.lint_codes || typeof fc.lint_codes !== 'object' || Array.isArray(fc.lint_codes)) return null
  const codes = Object.values(fc.lint_codes)
  return codes.every(Array.isArray) && codes.reduce((n, xs) => n + xs.length, 0) === fc.lint ? fc.lint : null
}

// frameFlow: lint の指摘と lint の欄の無い stdout は、flow が閉じた後に 1 回だけ差し戻し、残っても段を止めない（notices に出す）。lint は
// 生成者の自己点検で、止める判断は verifier の flow の検査が持つ。差し戻しで flow が閉じなくなったら、差し戻しの前の版に戻して進む
// （通常の差し戻しに入ると、直らないときに段が止まり、next_args の再実行も同じ差し戻しを通るので抜けられない）。
async function frameFlow(label, lines, phaseTitle, { lint = false, copy = {} } = {}) {
  const run = frameRun(lint)
  const prompt = (l) => {
    const [head, ...rest] = lines(l, run)
    // 仕様書を書かない run では、flow の要素は要求文書の要求になる。発生源の無い要素は doc_check が振らず NC_FLOW_NO_ORIGIN に回す（prd-and-spec.md §11.1）ので、描く範囲を絞らせる。
    return [head, !writesSpec() ? '作る文書は要求文書だけなので、flow-framer.md の「### 要求文書だけのラン」で描く。' : null, ...rest].filter(Boolean).join('\n\n')
  }
  const read = (x) => ({ fc: flowCheckOf(x.flow_check), cc: conflictsCheckOf(x.conflicts_check), conflicts: x.conflicts_check, questions_check: x.questions_check, plan_check: x.plan_check, survey_check: x.survey_check })
  const defectOf = (x) => {
    const { fc, cc } = read(x)
    return flowDefect(fc, 'flowFramer', `${W}/checks/flow.json`, reflector(running)) || (cc ? null : { count: Infinity, text: 'doc_check conflicts の stdout がありません' })
  }
  const lintCmd = cli('flow', '--lint')
  const cmds = { ...(lint ? { flow_check: lintCmd } : {}), ...copy }
  const redo = (base) => (_, d, n) => {
    const l = reworkLabel(base, n)
    return once(l, 'flowFramer', `${prompt(l)}\n\n返した stdout が不合格だった: ${d.text}。直して返す。`, FLOW_SCHEMA, phaseTitle, cmds)
  }
  const r = await once(label, 'flowFramer', prompt(label), FLOW_SCHEMA, phaseTitle, cmds)
  const done = await rework(r, defectOf, redo(`${label}:rework`), MAX_CHECK_REWORK)
  let got = read(done.got)
  // 閉じていない版でも W の flow.json は flow-framer が書いた版で、照合を通った書き込みとして入口の照合（enterFromDisk）に渡す。
  if (got.fc) state.flow_digest = got.fc.content_sha256
  if (done.defect) return { error: `flow が閉じていません: ${done.defect.text}`, rerun: !done.defect.stop }
  const n = lint ? lintOf(got.fc) : 0
  if (n !== 0) got = await lintOnce(label, got, n, redo(`${label}:lint`), defectOf, read, phaseTitle)
  if (got.error) return got
  const left = lint ? lintOf(got.fc) : 0
  if (left !== 0) state.notices = [...(state.notices || []), `${label} が lint を残して返した（${left === null ? 'lint の欄が無い' : `${left} 件。${W}/checks/flow.lint.json`}。verifier の検査は変わらない）`]
  return got
}

// lintOnce: 差し戻しの前に flow と open を控え（doc_check stash）、差し戻しの返り値が閉じていなければ控えに戻して（unstash）、戻した版の
// flow の stdout で進む。控えを取れなければ差し戻さない（戻せない差し戻しは、lint で段を止めうる）。
async function lintOnce(label, before, n, redoLint, defectOf, read, phaseTitle) {
  const tag = `${label.replace(/:/g, '-')}-lint`
  const call = (send, suffix, cmds) => {
    const l = `flow-check:${tag}-${suffix}`
    const lines = Object.entries(cmds).map(([k, c]) => `実行する: \`${c}\`。stdout を加工せずに ${k} に入れる。`)
    return send(l, 'flowCheck', [header('flowCheck', running, l), ...lines].join('\n\n'), STASH_SCHEMA, phaseTitle, cmds)
  }
  const sx = await call(issue, 'stash', { stash_check: cli('stash', `--save ${tag}`) })
  const st = sx && parseStdout(sx.stash_check)
  if (!st || st.stash !== tag || st.flow_sha256 !== before.fc.content_sha256) {
    state.notices = [...(state.notices || []), `${label} の lint を差し戻さなかった（差し戻しの前の flow の控えを取れなかった）`]
    return before
  }
  const text = n === null ? `\`${cli('flow', '--lint')}\` の stdout ではない（lint の欄が無い）` : `doc_check flow --lint の lint が ${n} 件あります（${W}/checks/flow.lint.json）`
  const again = await redoLint(before, { text }, 1)
  const after = read(again)
  if (after.fc) state.flow_digest = after.fc.content_sha256
  const broke = defectOf(again)
  if (!broke) return after
  const ux = await call(once, 'unstash', { unstash_check: cli('unstash', `--against ${tag} --token ${txToken()}`), flow_check: cli('flow', '--lint') })
  const us = parseStdout(ux.unstash_check)
  const fc = flowCheckOf(ux.flow_check)
  const sha = before.fc.content_sha256
  if (!us || us.unstash !== tag || us.flow_sha256 !== sha || !fc || fc.content_sha256 !== sha) {
    return { error: `${label} の lint の差し戻しで flow が閉じなくなり（${broke.text}）、差し戻しの前の版（${sha}）に戻せませんでした`, rerun: true }
  }
  state.flow_digest = sha
  state.notices = [...(state.notices || []), `${label} の lint の差し戻しで flow が閉じなくなった（${broke.text}）ので、差し戻しの前の版に戻した`]
  return { ...before, fc }
}

function reflection(fc, before) {
  const settled = new Set(usableResolutions(state))
  const ruled = (el) => verificationRulings(state, el).some((id) => settled.has(id))
  const failed = failedOpen(fc, state, true)
  return {
    left: settledTerminals(fc.open_only, state),
    found: settledFlowFindings(pendingFindings(state.pending), state, before, (state.pending || {}).recurring),
    verdicts: failed.filter(ruled),
    stale: fc.stale_refs,
    handoff: flowFindings(fc),
    redo: failed.filter((el) => !ruled(el)),
  }
}
const reflects = (m) => Object.values(m).some((xs) => xs.length)

// reflectLines: 裁定の反映のプロンプトの行。settle の flow-framer と、3a の反映を引き受ける 3b-reframe で同じ文面にする。
function reflectLines(m) {
  const settled = new Set(usableResolutions(state))
  const closers = (key) => uniq(Object.entries(state.about || {}).filter(([id, k]) => k === key && settled.has(id)).map(([id]) => id))
  const recurring = (state.pending || {}).recurring || {}
  const recurFound = m.found.filter((id) => pendingFindings(state.pending).some((f) => f.id === id && recurring[itemKey(f)]))
  return [
    m.left.some((x) => x.open) ? `要素（閉じた O- ← 閉じた resolution）: ${m.left.filter((x) => x.open).map((x) => `${x.el}${x.case ? ` の case ${x.case}` : ''}（${x.open} ← ${list(closers(`open:${x.open}`))}）`).join(', ')}` : '',
    m.left.some((x) => x.constraint) ? `constrained_by の閉じた O-（要素 の O- ← 閉じた resolution）: ${m.left.filter((x) => x.constraint).map((x) => `${x.el} の ${x.constraint} ← ${list(closers(`open:${x.constraint}`))}`).join(', ')}` : '',
    m.found.length ? `指摘（ID ← それを裁定した resolution）: ${m.found.map((id) => `${id}（← ${list(closers(`finding:${id}`))}）`).join(', ')}（${FINDINGS_READ}）` : '',
    recurFound.length ? `このうち ${list(recurFound)} は改稿で直らず再発した項目の指摘である。その項目の振る舞いを判定表の入力の次元として起こす。` : '',
    m.verdicts.length ? `検証の裁定（要素 ← 裁定した resolution）: ${m.verdicts.map((id) => `${id} ← ${list(closers(`verification:${id}`))}`).join(', ')}` : '',
    m.stale.length ? `覆された決定か検証に落ちた不変条件を出典か constrained_by に持つ要素（要素 ← その決定）: ${m.stale.map((x) => `${x.el} ← ${x.ref}`).join(', ')}` : '',
    m.redo.length ? `検証に落ちた要素: ${list(m.redo)}（理由は \`${getCli('verifications', m.redo)}\`）` : '',
    m.handoff.length ? `flow の指摘（要素: 何が無いか か符号。直し方は ${W}/checks/flow.json の fix）: ${m.handoff.map((x) => `${x.at}: ${FIXERS_BY_CODE[x.code].handoff || x.code}`).join(', ')}` : '',
  ]
}

// settle: 閉じた O- を出典に持つ「未決」の終端は閉包の検査を通るので、ここで拒否しないと未決のまま文書に届く。
// 値を決める呼び出しではないので resolver にしない（段 3・6 の resolver は flow を書かない）。
// about の種類のうち open・finding・verification を写し、supersedes で覆された決定を引く要素（stale_refs）も直させる。pair は見ない
// （flow を変えた後の新しい組は ruleUnruled が裁定に回すが、組の裁定を flow に写す経路は無い）。tbd は writer が本文で閉じる。
// flow の指摘（codes）はすべて flow-framer に渡す。verifier の stdout に残る指摘は生成者に消せないもの（符号か、台帳の書き込みで出たもの）
// だけで（生成者が消せる分は absorbVerifier が止める）、flow-check の stdout にはその後の resolver が台帳を変えて出た指摘も出る。どちらも flow-framer にしか直せない。
// 残りが 0 になるまで回し、減らなければ止める。
// 不合格の要素（failedOpen）は W の verifications.json から取る。この cycle で閉じた裁定から取ると、前の cycle で回答待ちだった検証の裁定が
// 回答で閉じた要素を、誰も直さないまま段を出る。検証の裁定（D- は stale_refs に出るので F- だけ）が合格していれば、その裁定を写させ、
// 無ければ落ちた理由で直させる。
// reflectLater: 反映を REFLECT_STAGE に渡す（渡せない不合格の要素があれば渡さずにここで直す）。
async function settle(stage, verified, phaseTitle, before, allowQuestions, reflectLater = false) {
  const checked = await verifyLeft(stage, 'left', verified, phaseTitle, allowQuestions)
  if (checked.error) return checked
  if (!checked.fc) return null
  if (reflectLater && failedOpen(checked.fc, state, true).every(reflectable)) {
    reflectFc = checked.fc
    return null
  }
  const first = reflection(checked.fc, before)
  if (!reflects(first)) return null
  const r1 = await settleRound(stage, 1, first, phaseTitle, allowQuestions)
  if (r1.error) return r1
  const done = await rework(r1, (x) => x.residual, (x, _, n) => settleRound(stage, n + 1, x.next, phaseTitle, allowQuestions), MAX_SETTLE_ROUNDS - 1)
  if (done.error) return done.error
  return done.defect ? { error: `段 ${stage}: 裁定の反映の後も直っていません（${done.defect.text}）` } : null
}

// adopt: 独立な stdout を state に写し（reconcile）、ここで初めて受け取った問いの形を検査させる。返り値で受け取った問いは返る前に
// 検査されているが、W から受け取った問いは誰も検査していない。形の崩れた問いは、ゲートで司令塔が導出するときに初めて落ち、戻る段が無い。
// 聞ける段で返り値に載らずに W に現れた指定の外の hold も、ここで問いに書き換え直させる（newHoldsInW）。
async function adopt(stage, tag, fc, phaseTitle) {
  const adopted = reconcile(fc)
  const held = newHoldsInW(fc)
  if (!adopted.length && !held.length) return { fc }
  if (held.length) {
    const l = `resolver:${stage}-${tag}${TO_QUESTION}`
    const stop = () => Object.assign(new Error(`${l}: 依頼者に聞ける段 ${running} で、script が hold を指定していない ${list(held)} が台帳にあり、問いに書き換え直させても hold のままです`), { rerunStage: true })
    const r2 = await rewriteHolds(l, held, held, phaseTitle, stop)
    absorbResolver(r2)
    const kept = flowKept(`${stage}-${tag}${TO_QUESTION}`, r2)
    if (kept) return kept
  }
  const qe = adopted.length ? await checkQuestions(stage, `${stage}-${tag}`, {}, phaseTitle, adopted) : null
  if (qe) return qe
  const again = await independentFlow(fc, phaseTitle)
  if (again.fc) reconcile(again.fc)
  const still = again.fc ? newHoldsInW(again.fc) : []
  if (still.length) return { error: `段 ${stage}: 依頼者に聞ける段で、script が hold を指定していない ${list(still)} が台帳に残っています`, rerun: true }
  return again
}

// verifyLeft: 判断に使う stdout（independentFlow）を取って W の裁定を state に写し（reconcile）、今の版に合否の無い要素か carry が
// 残っていれば verifier に検証させ、検証に落ちたまま問いにも保持規則にもなっていない裁定（unconverted）と decidable で落ちた問い・保持規則を
// 1 回だけ差し戻して、まだ落ちるものを変換する（fixFailed）。
// 残るのは、resolver が返り値に載せずに台帳を書いたとき、前の verifier が W の対象を検証し残したとき、問いの形の修正が検証した問いを
// 書き換えたとき、所有表の外の書き込みがあったときである。段を頭からやり直させずにここで拾う。ここの verifier の検証し残しは拾う役がもう無いので、
// 段をやり直させる。
async function verifyLeft(stage, tag, verified, phaseTitle, allowQuestions) {
  const now = await independentFlow(verified, phaseTitle)
  if (now.error || !now.fc) return now
  const took = await adopt(stage, tag, now.fc, phaseTitle)
  if (took.error) return took
  let fc = took.fc
  let decided = []
  if (unjudged(fc).elements.length || carry.length) {
    const v = await askVerifier(`verifier:${stage}v-${tag}`, `${stage}v（検証を通っていないもの）`, [], '', phaseTitle)
    const ve = absorbVerifier(v, null, `${stage}v-${tag}`, false, null)
    if (ve) return ve
    state.resolutions_sha256 = v.resolutions_sha256
    fc = flowCheckOf(v.flow_check, true)
    reconcile(fc)
    decided = v.fail.filter((f) => f.kind === 'decidable' && RESOLUTION_ID.test(f.id))
    const elements = unjudged(fc).elements
    if (elements.length || carry.length) {
      return { error: `段 ${stage}: verifier の後も、今の版に合否の無い要素（${list(elements)}）か、合否が W の今の版と合わない resolution（${list(carry)}）が残っています（${W}/verifications.json）`, rerun: true }
    }
  }
  const rh = await reholdFailed(stage, `${stage}-${tag}`, phaseTitle)
  if (rh && rh.error) return rh
  if (rh) {
    fc = rh.fc
    reconcile(fc)
  }
  const toFix = [...unconverted(fc).map((x) => ({ id: x.id, kind: x.fail_kind || '理由は verifications.json' })), ...decided]
  if (!toFix.length) return { fc }
  const fe = await fixFailed(stage, `${stage}-${tag}`, toFix, phaseTitle, allowQuestions)
  if (fe.error) return fe
  const after = await independentFlow(fe.fc, phaseTitle)
  if (after.fc) reconcile(after.fc)
  return after
}

async function settleRound(stage, n, m, phaseTitle, allowQuestions) {
  const tag = reworkLabel(`${stage}-settle`, n)
  const waiting = pendingQuestions(state)
  const got = await frameFlow(`flow-framer:${tag}`, (label, run) => [
    header('flowFramer', `${stage}（裁定の反映${n > 1 ? ` ${n} 回目` : ''}）`, label),
    `裁定を flow に写す（flow-framer.md の「裁定の反映」）。`,
    ...reflectLines(m),
    run,
    recheckWaiting(waiting),
  ], phaseTitle)
  if (got.error) return { error: `段 ${stage}（裁定の反映）: ${got.error}`, rerun: got.rerun }
  const ledgerAtFrame = state.resolutions_sha256
  const qe = await checkQuestions(tag, tag, { questions_check: got.questions_check }, phaseTitle, waiting)
  if (qe) return qe
  const fc = got.fc
  const pe = await ruleUnruled(tag, tag, got.conflicts, fc.open_ids, phaseTitle, allowQuestions)
  if (pe.error) return pe
  const vLabel = `verifier:${reworkLabel(`${stage}v-settle`, n)}`
  // 書き換えた要素は VERIFY_ALL が検証させる。直させたのに書き換えなかった不合格の要素は VERIFY_ALL から外れるので、名指しで検証させる。
  const asked = new Set([...m.left.map((x) => x.el), ...m.verdicts, ...m.stale.map((x) => x.el), ...m.redo])
  const v = await askVerifier(vLabel, `${stage}v（裁定の反映）`, pe.ids, flowExtra(fc.failed_current.filter((id) => asked.has(id))), phaseTitle)
  const ve = absorbVerifier(v, state.resolutions_sha256, reworkLabel(`${stage}v-settle`, n), true, 'flowFramer', state.resolutions_sha256 !== ledgerAtFrame)
  if (ve) return ve
  let vfc = flowCheckOf(v.flow_check, true)
  // flow-framer に直せない裁定（RS-）の不合格は、段の本体と同じく 1 回差し戻し、まだ落ちれば問いか保持規則に変える（fixFailed）。止めると、
  // 縛る不変条件の O- を足した破壊的な工程が、裁定が落ちただけで blocked になる。
  const rh = await reholdFailed(stage, tag, phaseTitle)
  if (rh && rh.error) return rh
  if (rh) vfc = rh.fc
  const toFix = convertible(v.fail)
  const failed = v.fail.map((f) => f.id).filter((id) => !RESOLUTION_ID.test(id))
  if (toFix.length) {
    const fe = await fixFailed(tag, tag, toFix, phaseTitle, allowQuestions)
    if (fe.error) return fe
    vfc = fe.fc
  }
  const now = await verifyLeft(stage, reworkLabel('left', n + 1), vfc, phaseTitle, allowQuestions)
  if (now.error) return now
  const after = now.fc
  const stale = after.stale_refs
  const still = settledTerminals(after.open_only, state)
  const found = flowFindings(after)
  const count = still.length + stale.length + failed.length + found.length
  const text = `閉じた未決を引く要素: ${list(still.map((x) => `${x.el}${x.case ? ` の case ${x.case}` : ''}（${x.open || x.constraint}）`))} / 覆された決定を引く要素: ${list(stale.map((x) => `${x.el}（${x.ref}）`))} / 不合格: ${list(failed)} / flow の指摘: ${list(found.map((x) => `${x.at}（${x.code}）`))}`
  if (failed.some((id) => !/^F-/.test(id))) return { error: `段 ${stage}: 裁定の反映の後も直っていません（${text}）` }
  return {
    residual: count ? { count, text } : null,
    next: { left: still, found: [], verdicts: [], stale, handoff: found, redo: failed },
  }
}

// reholdFailed: hold のまま検証に落ちた保持規則を、同じ ID のまま書き直させて検証し直す（resolver.md の「保持規則の書き直し」）。
// 書き直しても落ちるか、前に書き直した（差し戻しを含む）後に落ちたものがあれば、段の頭からやり直させる。
async function reholdFailed(stage, owner, phaseTitle) {
  const failing = Object.keys(holdFails).sort()
  if (!failing.length) return null
  const again = failing.filter((id) => holdFails[id] > 1)
  const stuck = (ids) => ({ error: `段 ${stage}: 保持規則 ${list(ids)} が書き直した後も検証に落ちました（${W}/verifications.json）。検証に落ちた保持規則は writer に渡さない`, rerun: true })
  if (again.length) return stuck(again)
  const label = `resolver:${owner}-rehold`
  const r = await once(label, 'resolver', resolverPrompt(label, `${owner}（保持規則の書き直し）`, keepFlow(`次の保持規則は検証に落ちた（理由は \`${getCli('verifications', failing)}\`）。値を決めずに、hold（保持規則・Issue の文案・触れる項目 ID）を落ちた理由で書き直す。ID は変えない: ${list(failing)}`)), RESOLVER_SCHEMA, phaseTitle)
  const bad = onlyAsked(`${owner}-rehold`, r, failing, ['holds'])
  if (bad) return { error: bad }
  absorbResolver(r)
  const kept = flowKept(`${owner}-rehold`, r)
  if (kept) return kept
  const vLabel = `verifier:${owner}-reholdv`
  const v = await askVerifier(vLabel, `${owner}v（保持規則の書き直し）`, failing, '', phaseTitle)
  const ve = absorbVerifier(v, state.resolutions_sha256, `${owner}-reholdv`, false, null)
  if (ve) return ve
  const still = failing.filter((id) => holdFails[id])
  if (still.length) return stuck(still)
  return { fc: flowCheckOf(v.flow_check, true) }
}

// holdLeft: 依頼者に聞かない問いを保持規則に変える。why はその理由（聞ける回数の上限か、回答済みの論点の再発）。
// 聞ける段でも呼ぶので、script の指定として holdOrders に入れる（入れないと newHoldsInW が段の出口で止める）。
async function holdLeft(stage, ids, phaseTitle, why) {
  orderHolds(ids)
  const label = `resolver:${stage}-hold`
  const r = await once(label, 'resolver', resolverPrompt(label, `${stage}（保持規則への変換）`, keepFlow(`次の問いは依頼者に聞かない（${why}）。hold（保持規則・Issue の文案・触れる項目 ID）に書き換える。ID は変えない: ${list(ids)}`)), RESOLVER_SCHEMA, phaseTitle)
  const bad = onlyAsked(`${stage}-hold`, r, ids, ['holds'])
  if (bad) return { error: bad }
  absorbResolver(r)
  return flowKept(`${stage}-hold`, r) || settle(`${stage}-hold`, null, phaseTitle, usableResolutions(state), false)
}

async function applyReturnedFlow(stage, ret, phaseTitle, required) {
  const given = ret.flow_check !== undefined && ret.flow_check !== null
  if (!given && !required) return { checked: false }
  const defectOf = (x) => flowDefect(flowCheckOf(x.flow_check), 'resolver', `${W}/checks/flow.json`, reflector(running))
  const done = await rework(ret, defectOf, async (_, d, n) => {
    const label = reworkLabel(`resolver:${stage}-flow`, n)
    const again = await once(
      label,
      'resolver',
      resolverPrompt(label, `${stage}（flow の修正）`, `flow.json が閉じていない。${d.text}。その指摘だけを直す（裁定の中身は変えない）。最後に \`${cli('flow')}\` と \`${cli('conflicts')}\` を実行し、stdout を加工せずに flow_check と conflicts_check に入れて返す。`),
      RESOLVER_SCHEMA,
      phaseTitle
    )
    absorbResolver(again)
    return again
  }, MAX_CHECK_REWORK)
  const fc = flowCheckOf(done.got.flow_check)
  if (!fc) return { error: `段 ${stage}: resolver が doc_check flow の stdout を返しませんでした` }
  if (done.defect) return { error: `段 ${stage}: 回答を当てた flow が閉じていません（${done.defect.text}）`, rerun: !done.defect.stop }
  const changed = fc.content_sha256 !== state.flow_digest
  state.flow_digest = fc.content_sha256
  return { checked: true, changed, fc, conflicts: done.got.conflicts_check }
}

// ゲートで司令塔が導出するまで形を検査しないと、落ちたときに戻る段が無く、run の外で止まる。
// recheck: 返り値の questions に無くても検査させる問い（flow を書き換えた後の回答待ちの問い・W から初めて受け取った問い）。裁定か hold に
// 変えたものは除く。
// owner: 問いの形の修正の label に付ける段。同じ段の中で問いを返す呼び出しは複数あり、label が重なると telemetry と再開の照合が
// 呼び出しを取り違える。
async function checkQuestions(stage, owner, r, phaseTitle, recheck) {
  const settledNow = [...(r.ruled || []), ...(r.holds || [])].map((x) => x && x.id)
  let target = minus(uniq([...(r.questions || []).map((x) => x && x.id), ...(recheck || [])]), settledNow)
  if (!target.length) return null
  const clean = (label, x) => recopy(label, x, { questions_check: questionsCheck(target) }, phaseTitle)
  const done = await rework(await clean(`flow-check:${owner}-questions`, r), (x) => (target.length ? questionsDefect(x.questions_check, target) : null), async (_, d, n) => {
    const label = reworkLabel(`resolver:${owner}-questions`, n)
    const again = await once(
      label,
      'resolver',
      resolverPrompt(
        label,
        `${owner}（問いの形の修正）`,
        keepFlow(`問い ${list(target)} が問いの形の検査を通っていない（${d.text}）。その問いの question・options だけを直し（裁定の中身は変えない。理由が answer の残りなら、契約「## 決定の台帳」の回答待ちの問いの項のとおり answer と value に null を送る）、\`${questionsCheck(target)}\` の stdout を加工せずに questions_check に入れて返す。`)
      ),
      RESOLVER_SCHEMA,
      phaseTitle
    )
    absorbResolver(again)
    const kept = flowKept(`${owner}-questions`, again)
    if (kept) return kept
    target = minus(uniq([...target, ...(again.questions || []).map((x) => x && x.id)]), (again.holds || []).map((x) => x && x.id))
    return clean(label, again)
  }, MAX_CHECK_REWORK)
  if (done.error) return done.error
  return done.defect ? { error: `段 ${stage}: 問いの形が検査を通りません（${done.defect.text}）` } : null
}

// gatePassed: 回答済みのゲート（args.gates_answered）を通った段。聞くゲートを通ったのと同じく、回答待ちの問いを持って段を出てよい（exitViolation）。
let gatePassed = null

// collecting: 仕様書だけを書く run の、段 6 より前の段。この run の問いは要求文書の抜けで、答えるには要求文書の改訂と run の起こし直しが要る。
// 段ごとに止めると、後の段（初稿・監査）でしか見えない論点が次の run に回り、要求文書の改訂が論点の見つかった段の数だけ増える（実測: 仕様書だけの
// run が初稿の前の 3 問で止まり、要求文書を改訂して起こし直した run が初稿の監査で 4 問目に止まった）ので、初稿の監査の裁定（段 6）まで持ち越して
// upstream_gap でまとめて返す。ほかの run は持ち越さない: 答えを知らずに書いた初稿は、回答の後に書き直すことになる（最初のゲートは初稿の前）。
const collecting = () => running !== '6' && specOnly()
// carrying: 持ち越した問いを持って、upstream_gap までの段を通っている。聞くゲートを通ったのと同じく、回答待ちの問いを持って段を出てよい（exitViolation）。
const carrying = () => specOnly()

// needsAnswers: 開いた順に g1, g2, … と名乗る。resume も next_args の再開も同じ段を同じ順に通るので、同じ名前になる。
// gates_answered のゲートを越えるのは、今の問いが聞いた問いと同じで、回答のファイルがそのすべてに答えているときだけ。
// resume が保存された結果から外れると（pipeline の起動の順・追い出し・runtime の違い）run は live で走り直し、違う問いに古い回答を当てるか、
// 段 1 の reset が消した回答の無いまま進む。onward は、問いを持ち越すとき（collecting）に進む段。
async function needsAnswers(from, onward) {
  if (onward && collecting()) return onward
  if (specOnly()) return upstreamGap()
  state.gates = gatesOpened() + 1
  const gate = `g${state.gates}`
  state.gate = gate
  const ids = pendingQuestions(state)
  const asked = GATES_ANSWERED[gate]
  if (!asked) return answersStop(gate, from, ids, {})
  if (canonicalText(uniq(asked)) !== canonicalText(uniq(ids))) {
    return answersStop(gate, from, ids, { reason: `gates_answered.${gate}（${list(asked)}）が今の問い（${list(ids)}）と違います（resume が保存された結果から外れて live で走り直した）。今の問いを聞き直してください` })
  }
  const unanswered = await answersUnchecked(gate, from, ids)
  if (unanswered) return unanswered
  gatePassed = gate
  return from
}

// specOnly: 書く文書がすべて仕様書で、そのどれもが固定の要求文書を実現する（plan の covers）run。価値の判断は要求文書が持ち、問いにして
// よいのは価値の判断だけなので、この run で出る問いは要求文書の抜けである。聞いて仕様書に書くと、要求文書に無い判断が仕様書にだけ入り、
// 仕様項目が要求に辿れなくなる。covers を見ないと、INDEX のために並べただけの無関係な固定の文書で、聞けば済む run まで止まる。
const fixedRequirements = () => new Set(EXISTING.filter((d) => d.fixed && String(d.key).startsWith('requirements/')).map((d) => d.key))
const specOnly = () => {
  const docs = auditDocs()
  const fixed = fixedRequirements()
  return docs.length > 0 && docs.every((k) => k.startsWith('specifications/') && ((state.covers || {})[k] || []).some((r) => fixed.has(r)))
}

// upstreamGap: 仕様書だけを書く run が、初稿の監査の裁定（段 6）までに出た価値の問いをまとめて返す。要求文書を直すと固定の文書の sha が変わり、
// この run は再開できないので next_args を付けない。
function upstreamGap() {
  const ids = pendingQuestions(state)
  return finish('blocked', {
    reason: `仕様書だけを書く run で、固定の要求文書に答えが見つからなかった価値の論点が ${ids.length} 件出ました（${list(ids)}）。仕様書では決めずに、初稿と監査を終えるまでに出た論点をまとめて返します。要求文書を改訂してから仕様書を起こし直してください`,
    stop_reason: 'upstream_gap',
    questions_path: `${W}/questions.md`,
    questions_json_path: `${W}/questions.json`,
    question_ids: ids,
  })
}

function answersStop(gate, from, ids, extra) {
  return finish('needs_answers', {
    gate,
    questions_path: `${W}/questions.md`,
    questions_json_path: `${W}/questions.json`,
    answers_path: `${W}/${gateAnswers(gate)}`,
    question_ids: ids,
    next_args: nextArgs(from),
    ...extra,
  })
}

// answersUnchecked: 回答を当てる段に入る前に、回答のファイルが問いのすべてに答えているかを doc_check answers で確かめる。gates_answered の
// resume と next_args の再開（段 3a・3a' から始める run）の両方が通る。落ちたら resumable を偽にする: resume すると落ちた検査の保存された結果が
// 返り、同じ所で止まり続ける。
async function answersUnchecked(gate, from, ids) {
  const label = `flow-check:${gate}-answers`
  const cmd = cli('answers', `--file ${gateAnswers(gate)} --ids ${ids.join(',')}`)
  const x = await once(label, 'flowCheck', [header('flowCheck', from, label), `実行する: \`${cmd}\`。stdout を加工せずに answers_check に入れて返す。`].join('\n\n'), ANSWERS_SCHEMA, PHASE_OF[from], { answers_check: cmd })
  const ac = parseStdout(x && x.answers_check)
  const echoed = ac && ac.file === gateAnswers(gate) && canonicalText(ac.ids) === canonicalText(uniq(ids)) && Array.isArray(ac.missing) && Array.isArray(ac.free)
  if (echoed && !ac.missing.length) {
    answersFree[gate] = ac.free
    return null
  }
  const why = !echoed ? 'doc_check answers の stdout が返りませんでした' : ac.exists !== true ? 'ファイルがありません（段 1 の reset が消したことがある）' : `回答の行の無い問い ${list(ac.missing)}`
  // 続きの run の宛先は hold で問いではないので、問いとして聞き直させない（questions の導出が hold を受けない）。同じ続きの呼び出しを返す。
  if (state.cont && from === "3a'") {
    return blocked(`${W}/${gateAnswers(gate)}: ${why.replace('問い', 'hold')}。continue_ids の hold ごとに \`<ID>: <決定>\` か \`<ID>:\` の行を書いた回答のファイルが要ります。書いてから next_args で呼び直してください`, "3a'", { answers_path: `${W}/${gateAnswers(gate)}`, continue_ids: ids, resumable: false })
  }
  return answersStop(gate, from, ids, { reason: `${W}/${gateAnswers(gate)}: ${why}。問いを聞き直して回答を書き、next_args で呼び直してください`, resumable: false })
}

// answersFree: ゲートごとの、候補の label だけでない回答の節の逐語（doc_check answers の free）。回答を当てる resolver のプロンプトに写す。
// state に載せない（W の回答のファイルから導ける）。
const answersFree = {}

// answerExcerpt: ids のうち、候補の label だけでない回答の逐語。パスだけを渡すと「ある（自由欄に書く）」の後の行を読み落とし、選ばなかった候補に当てる。
function answerExcerpt(gate, ids) {
  const rows = (answersFree[gate] || []).filter((x) => ids.includes(x.id))
  if (!rows.length) return ''
  return [
    `候補の label だけでない回答（${gateAnswers(gate)} の逐語。doc_check answers の stdout から写した。当て方は resolver.md の「回答の反映」）:`,
    ...rows.map((x) => `- ${x.id}（L${x.from}${x.to > x.from ? `〜L${x.to}` : ''}）: ${x.text.split('\n').map((l) => `「${l}」`).join('')}`),
  ].join('\n')
}

// resetEntry: 段 1 から始める run（新しい run も、段 1 からの再実行も）は、W を S0 の直後に戻した stdout を見てから intake を起動する。
// 戻さずに始めると、前のランや止まった段 1・2 の台帳の要素と欄が、再実行の put（キー単位で足す）の後にも残る。
const RESET_FLAGS = [KEEP_KEYS.length ? `--keep ${KEEP_KEYS.join(',')}` : '', FIXED_KEYS.length ? `--fixed ${FIXED_KEYS.join(',')}` : ''].filter(Boolean).join(' ')
async function resetEntry() {
  const label = 'flow-check:1-entry'
  const x = await once(label, 'flowCheck', [header('flowCheck', '1', label), `実行する: \`${cli('reset', RESET_FLAGS)}\`。stdout を加工せずに reset_check に入れて返す。`].join('\n\n'), RESET_SCHEMA, PHASE_OF[1])
  const rc = parseStdout(x && x.reset_check)
  const shas = rc && rc.fixed_sha256
  const shaOk = shas && typeof shas === 'object' && canonicalText(Object.keys(shas)) === canonicalText(FIXED_KEYS) && Object.values(shas).every((v) => typeof v === 'string' && v)
  // carried_tbd は保存した文書から引き継いだ開いている TBD（文書のキーごと）。writer の返り値だけから数えると、writer を起動しない文書（固定の文書・
  // 改稿の無い既存文書）の TBD が open_tbd と INDEX から消える。書き換えてよい文書のものは新しい TBD と同じく段 6 の裁定に回す（回さないと閉じる経路が無い）。
  const carried = rc && rc.carried_tbd
  const carriedOk = carried && typeof carried === 'object' && !Array.isArray(carried) &&
    Object.entries(carried).every(([key, ids]) => KEEP_KEYS.includes(key) && Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string' && id))
  if (rc && rc.reset === true && Array.isArray(rc.removed) && canonicalText(rc.kept) === canonicalText(KEEP_KEYS) && canonicalText(rc.fixed) === canonicalText(FIXED_KEYS) && shaOk && carriedOk) {
    if (FIXED_KEYS.length) state.fixed_sha = shas
    // entry_digest: 入口（checks/entry.json）の digest。doc_check はこれで既存の指摘を決めるので、監査の doc の値と照らす（entryMoved）。
    if (typeof rc.entry_digest === 'string' && rc.entry_digest) state.entry_digest = rc.entry_digest
    const all = Object.values(carried).flat()
    const editable = Object.entries(carried).filter(([key]) => !FIXED_KEYS.includes(key)).flatMap(([, ids]) => ids)
    if (all.length) state.open_tbd = uniq([...(state.open_tbd || []), ...all])
    if (editable.length) state.new_tbd = uniq([...(state.new_tbd || []), ...editable])
    return null
  }
  return blocked(`flow-check（段 1 の入口）が W を S0 の直後に戻した doc_check reset の stdout（残した文書 ${list(KEEP_KEYS)}、固定の文書 ${list(FIXED_KEYS)}）を返しませんでした（existing_docs の文書が W に無いと、reset は何も消さずに止まる）`, '1')
}

// entryMoved: 段 1 の入口で reset が返した entry_digest と、監査の doc_check の entry_digest が違えば、入口が書き換わっている。
// 入口はどの指摘を blocking から外すかを決めるので、書き換わったまま数えると、生成者が自分の指摘を既存の指摘にできる。
// reset が入口を書かなかった run（新しく書く文書だけ・残した文書が全て固定）では、reset が entry.json を消しているので、doc が入口の
// digest を返すなら W に後から置かれたもの。照らす値が無いからと通すと、置いた入口で指摘を既存の指摘にできる。
function entryMoved(docCheck) {
  if (!state.entry_digest) return docCheck && docCheck.entry_digest ? `段 1 の reset は入口（checks/entry.json）を書かなかったのに、監査の doc_check が入口の digest ${docCheck.entry_digest} を返しました。既存の指摘を決める入口が W に混入しているので、数えた blocking を信用できません。段 1 からやり直してください` : null
  if (docCheck && docCheck.entry_digest === state.entry_digest) return null
  return `監査の doc_check の入口（checks/entry.json）の digest が段 1 の reset の値 ${state.entry_digest} と違います（${docCheck ? docCheck.entry_digest || '無い' : 'doc_check の stdout が無い'}）。既存の指摘を決める入口が書き換わっているので、数えた blocking を信用できません。段 1 からやり直してください`
}

// FIXED_FLAG・fixedMoved: 監査の snapshot に固定の文書の sha256 を返させ、段 1 の入口の値と照合する。固定の文書を書く役はいないので、
// 変わっていれば別のランの承認を迂回した書き込みで、どの段からやり直しても本文は戻らない（reset は W の本文を残す）。
const FIXED_FLAG = FIXED_KEYS.length ? ` --fixed ${FIXED_KEYS.join(',')}` : ''
function fixedMoved(audited, label) {
  if (!FIXED_KEYS.length) return null
  const got = audited.fixed_sha256
  if (!got || typeof got !== 'object') return { error: `監査役が ${label} の snapshot の fixed_sha256（固定の文書 ${list(FIXED_KEYS)} の sha256）を返しませんでした`, rerun: true }
  const moved = FIXED_KEYS.filter((k) => got[k] !== state.fixed_sha[k])
  if (!moved.length) return null
  noteIntegrity(`固定の文書 ${moved.join(', ')} の本文か meta が、段 1 の入口から変わった（${label} の snapshot で照合）`)
  return { error: `固定の文書 ${moved.join(', ')} が段 1 の入口から変わりました（所有表の外の書き込み）。W の本文を existing_docs の source から doc_check place で置き直し、段 1 から始めてください`, rerun: false }
}

async function stage1() {
  const entry = await resetEntry()
  if (entry) return entry
  const prompt = (label) =>
    [
      header('intake', '1', label),
      `読む: ${W}/input.md、${W}/precedent.json（とそこに並ぶファイル）`,
      existingNote(),
      `書く: plan.json と、put で \`--ledger decisions\`・\`--ledger open\`。返る前に \`${cli('plan')}\` を実行して指摘を直し、最後の stdout を加工せずに plan_check に入れる。`,
    ]
      .filter(Boolean)
      .join('\n\n')
  const defectOf = (x) => {
    const pc = planStdoutOf(x.plan_check)
    if (!pc) return { count: Infinity, text: 'doc_check plan の stdout が無いか、plan.json の units が形（id・空でない docs・depends_on）を満たしません' }
    if (!purposeOk(pc.purpose)) return { count: Math.max(pc.findings, 1), text: `plan.json の purpose が形（mode は as-is / to-be / unset、subject は空でない文字列の配列）を満たしません（doc_check plan の指摘 ${pc.findings} 件。${W}/checks/plan.json）` }
    return pc.findings > 0 ? { count: pc.findings, text: `doc_check plan の指摘が ${pc.findings} 件あります（${W}/checks/plan.json）` } : null
  }
  const first = await once('intake', 'intake', prompt('intake'), INTAKE_SCHEMA, 'Intake')
  const done = await rework(first, defectOf, (_, d, n) => {
    const l = reworkLabel('intake:rework', n)
    return once(l, 'intake', `${prompt(l)}\n\n返した stdout が不合格だった: ${d.text}。直して返す。`, INTAKE_SCHEMA, 'Intake')
  }, MAX_CHECK_REWORK)
  if (done.defect) return blocked(`intake の出力が検査を通りません: ${done.defect.text}`, '1')
  const pc = planCheckOf(done.got.plan_check)
  const units = unitsOf(pc)
  try {
    unitWaves(units)
  } catch (e) {
    return blocked(`intake の writer の単位が不正です: ${e.message}`, '1')
  }
  // 単位の文書のキーは段 4・7 の本文の控え（doc_check backup）のコマンド文に入る。
  const badKeys = uniq(units.flatMap((u) => u.docs).filter((k) => !DOC_KEY.test(k)))
  if (badKeys.length) return blocked(`intake の writer の単位に文書のキーの形（${DOC_KEY.source}）でない文書があります: ${badKeys.join(', ')}`, '1')
  const inUnits = new Set(units.flatMap((u) => u.docs))
  const fixed = EXISTING.filter((d) => d.fixed).map((d) => d.key)
  const wrongFixed = fixed.filter((k) => inUnits.has(k))
  const lost = EXISTING.filter((d) => !d.fixed && !inUnits.has(d.key)).map((d) => d.key)
  if (wrongFixed.length) return blocked(`固定の文書が writer の単位に入っています: ${wrongFixed.join(', ')}`, '1')
  if (lost.length) return blocked(`既存文書がどの writer の単位にも入っていません（topic を変えると改稿が別名の新規執筆に化ける）: ${lost.join(', ')}`, '1')
  state.units = units
  state.plan_sha256 = pc.content_sha256
  state.covers = pc.covers
  // 目的は事実の調査・段 3 の問い・writer の根拠を全部変えるので、決まらないまま段 2 に進まない。ゲートにしないのは、ゲートの機構（resolver の
  // 問い・3a の反映）が flow と台帳を前提にしていて、段 1 の直後には重すぎるため。回答は input.md に足すので、同じ next_args では再開しない。
  const purpose = purposeOf(pc)
  if (purpose.mode === 'unset') {
    return blocked(`依頼文から文書の目的（as-is: 今の実装を文書にする / to-be: あるべき形を書く）が決まりませんでした（現物: ${list(purpose.subject)}）。SKILL.md「## 中継」の purpose_unset の問いを文面を変えずに依頼者に出し、回答を input.md の末尾に足して S0 からやり直してください`, null, { stop_reason: 'purpose_unset' })
  }
  state.purpose = purpose
  if (purpose.mode === 'as-is') {
    const se = await surveySubject(purpose.subject)
    if (se) return se
  }
  return '2'
}

// surveySubject: as-is の現物の事実を subject の要素ごとに 1 体の surveyor に起票させる。並行にすると decisions.json の put と D- の採番が
// ぶつかるので、順番に起動する。網羅（survey）は surveyor の自己申告だけで通さず、段 2 の flow-framer が subject 全体で独立に実行し直す。
async function surveySubject(subject) {
  for (const [i, path] of subject.entries()) {
    const n = i + 1
    const cmd = cli('survey', `--subject ${path}`)
    const prompt = (label) =>
      [
        header('surveyor', '1', label),
        `読む: ${path} の下のファイル（この呼び出しが受け持つのは subject の ${n} 番目の要素だけ）と ${W}/input.md、${W}/plan.json`,
        `書く: put で \`--ledger decisions\`（source: fact の決定と surveyed の行）。返る前に \`${cmd}\` の指摘が無くなるまで直し、その stdout をそのまま survey_check に入れる。`,
      ].join('\n\n')
    const defectOf = (x) => {
      const sc = parseStdout(x.survey_check)
      if (!sc || !Number.isInteger(sc.findings) || canonicalText([].concat(sc.subject)) !== canonicalText([path])) return { count: Infinity, text: `\`${cmd}\` の stdout がありません` }
      // 読むファイルが 0 個（SURVEY_NO_FILES）は subject の要素の誤りで、surveyor の書き込みでは消えないので差し戻さない。
      if (sc.files === 0) return { count: sc.findings, stop: true, text: `subject の ${path} の下に読むファイルがありません（除外: ${canonicalText(sc.excluded ?? null)}。${W}/checks/survey.json）。intake が決めた subject か依頼文の現物のパスを確かめてください` }
      return sc.findings > 0 ? { count: sc.findings, text: `doc_check survey の指摘が ${sc.findings} 件あります（${W}/checks/survey.json）` } : null
    }
    const label = `surveyor:1:${n}`
    const first = await once(label, 'surveyor', prompt(label), SURVEY_SCHEMA, 'Intake', { survey_check: cmd })
    const done = await rework(first, defectOf, (_, d, k) => {
      const l = reworkLabel(`surveyor:1:${n}:rework`, k)
      return once(l, 'surveyor', `${prompt(l)}\n\n返した stdout が不合格だった: ${d.text}。直して返す。`, SURVEY_SCHEMA, 'Intake', { survey_check: cmd })
    }, MAX_CHECK_REWORK)
    if (done.defect) return blocked(`surveyor（subject の ${n} 番目 ${path}）の出力が検査を通りません: ${done.defect.text}`, '1')
  }
  return null
}

async function stage2() {
  const purpose = state.purpose
  const asIs = purpose.mode === 'as-is'
  const SURVEY_ALL = cli('survey', `--subject ${purpose.subject.join(',')}`)
  const planSha = state.plan_sha256
  delete state.plan_sha256
  // 段 2 の後に目的を読むのは段 9 の食い違いの一覧だけなので、それが要る run（to-be で現物がある）の subject だけを運ぶ（next_args の上限）。
  delete state.purpose
  if (purpose.mode === 'to-be' && purpose.subject.length) state.drift_subject = purpose.subject
  const got = await frameFlow('flow-framer', (label, run) => [
    header('flowFramer', '2', label),
    `読む: ${W}/input.md、${W}/decisions.json、${W}/precedent.json、${W}/open.json`,
    existingNote(),
    run,
    `続けて \`${cli('plan')}\` を実行し、stdout を加工せずに plan_check に入れる。`,
    asIs ? `続けて \`${SURVEY_ALL}\` を実行し、stdout を加工せずに survey_check に入れる（段 1 の現物の網羅を独立に確かめる）。` : '',
  ], 'Flow', { lint: true, copy: asIs ? { survey_check: SURVEY_ALL } : {} })
  if (got.error) return blocked(`初稿を始めません（writer には flow を直す手段が無い）: ${got.error}`, got.rerun === false ? null : '2')
  // plan_check を intake の申告だけにすると、検査の後に書き換えた plan.json が通る。別の agent が実行した stdout と照合する。
  const pc = planCheckOf(got.plan_check)
  if (!pc) return blocked('flow-framer が doc_check plan の stdout を返しませんでした', '2')
  // covers・units も intake の写した stdout だけから入るので、同じ照合に含める（specOnly・writesSpec が読む）。
  const coversMoved = canonicalText(pc.covers) !== canonicalText(state.covers)
  const unitsMoved = canonicalText(unitsOf(pc)) !== canonicalText(state.units)
  const purposeMoved = canonicalText(purposeOf(pc)) !== canonicalText(purpose)
  if (pc.content_sha256 !== planSha || pc.findings > 0 || coversMoved || unitsMoved || purposeMoved) {
    if (pc.content_sha256 !== planSha) noteIntegrity(`flow-framer が検査した plan.json（${pc.content_sha256}）が、intake が検査した版（${planSha}）と違う`)
    else if (coversMoved) noteIntegrity(`flow-framer が返した plan の covers が、intake が返した covers と違う（${canonicalText(pc.covers)} / ${canonicalText(state.covers)}）`)
    else if (unitsMoved) noteIntegrity(`flow-framer が返した plan の units が、intake が返した units と違う（${canonicalText(unitsOf(pc))} / ${canonicalText(state.units)}）`)
    else if (purposeMoved) noteIntegrity(`flow-framer が返した plan の purpose が、intake が返した purpose と違う（${canonicalText(purposeOf(pc))} / ${canonicalText(purpose)}）`)
    return blocked(`plan.json が intake の検査を通った版ではありません（doc_check plan の指摘 ${pc.findings} 件。${W}/checks/plan.json）`, '1')
  }
  // 段 1 の surveyor の 0 件は自己申告なので、別の agent が subject 全体で実行した survey と照合する（decisions.json は段 1 の後は誰も書かない）。
  if (asIs) {
    const sc = parseStdout(got.survey_check)
    if (!sc || !Number.isInteger(sc.findings) || canonicalText(sc.subject) !== canonicalText(purpose.subject)) return blocked(`flow-framer が \`${SURVEY_ALL}\` の stdout を返しませんでした`, '2')
    if (sc.findings > 0) {
      noteIntegrity(`段 1 の surveyor が 0 件で返した現物の網羅に、段 2 の flow-framer の survey が ${sc.findings} 件の指摘を返した`)
      return blocked(`現物の網羅が段 1 の surveyor の申告と合いません（doc_check survey の指摘 ${sc.findings} 件。${W}/checks/survey.json）`, '1')
    }
  }
  framed = { open_ids: got.fc.open_ids, pair_keys: got.cc.pair_keys }
  return '3'
}

// ASKS: settle を持つ段と、その段で依頼者に問いを返してよいか。聞けるかは段の位置やパスではなく、聞ける回数（MAX_GATES）が残っているかで決める
// （位置で決めると、同じ論点が見つかった時期だけで問いにも保持規則にもなる）。入口の変換（enterFromDisk）も同じ値で回す（入口だけ聞けないことに
// すると、段の本体では問いになる不合格が、入口では保持規則になる）。数は段の入口の値を使う: 段の中でゲートを開いた後に偽になると、その段の出口の
// newHoldsInW の検査が抜ける。
const gatesOpened = () => state.gates || 0
const canAsk = () => (entryState.gates || 0) < gateLimit(entryState)
const ASKS = { 3: canAsk, '3a': canAsk, '3b': canAsk, 6: canAsk, "3a'": canAsk }
// limitWhy: 上限の数は段の入口の gateLimit（続けた回数で増える）。
const limitWhy = () => `依頼者に聞ける回数の上限（${gateLimit(entryState)} 回）に達した`

// REFLECT_STAGE: 聞ける回答の段（3b の組み直しの前の 3a）が settle の裁定の反映を回さずに渡す段。3b-reframe は同じ回答で flow を組み直すので、3a の反映も
// そこで書かせ、未裁定の組と O- は resolver:3b に、flow の検証は 3bv に 1 回にまとめる（別々に回すと同じ回答の反映を 2 回書いて 2 回検証する）。
// 3a は回答を当てた resolver の書き込みを 3av と verifyLeft で検証し終えてから出るので、渡すのは検証に落ちた要素と未反映の裁定だけで、
// 検証を通っていない書き込みは渡らない。渡した不合格の要素は 3b の出口の不変条件（緩めない）が止めるので、writer（段 4）には届かない。
const REFLECT_STAGE = '3b'
const defersReflection = (stage) => stage === '3a' && !state.reframed
const reflector = (stage) => (defersReflection(stage) ? `flow-framer:${REFLECT_STAGE}-reframe` : 'settle の flow-framer')
// reflectable: 3a が渡せる不合格の要素。3a の verifier に落ちた F- には差し戻しが必ず検証の裁定を返す（ruleAndVerify）ので、裁定の無い不合格は
// 3a の書き込みではなく、渡さずに 3a の settle で直す（REFLECT_STAGE の入口では所有表の外の書き込みとして止める）。
const reflectable = (el) => verificationRulings(state, el).length > 0
// reflectFc: 3a が反映を渡した判断の stdout（verifyLeft の返した fc）。3a が自分の settle を回したときは null（渡すものが無い）。3b から始めた run は
// 入口の verifyLeft の fc を使う。state に載せない（W から導ける）。
let reflectFc = null

// framed: 段 2 の flow-framer が数えた O- と組（段 3 の裁定の対象）。入口から始めた run は、入口の独立な stdout（seen）から数える。
let framed = null

async function stage3() {
  const src = seen || framed
  if (!seen) claimIssues('flow-framer（段 2）', src.pair_keys, src.open_ids)
  const { opens, pairs } = unruledIssues(src.open_ids, src.pair_keys)
  const res = await resolveCycle('3', {
    phase: 'Resolve',
    task: opens.length || pairs.length
      ? [
          `段 3（resolver.md の「段 3」）:`,
          `- まだ裁定の無い open: ${list(opens.map((k) => k.slice(5)))}${opens.length ? `（\`${getCli('open', opens.map((k) => k.slice(5)))}\`）` : ''}`,
          `- まだ裁定の無い組（${W}/checks/conflicts.json）: ${list(pairs)}`,
          pointedLines(issueItems([...opens, ...pairs])),
          askNote(ASKS[3]()),
        ]
          .filter(Boolean)
          .join('\n')
      : null,
    verifyExtra:
      'あわせて検証する: decisions.json の source が default / precedent / fact の決定と kind が invariant の決定すべて（fact は evidence の行で言える以上を value に書いていないか）。これらの D- も pass / fail に入れる（open も組も 0 件でも省かない。intake の既定と surveyor の事実が残るため）。',
    allowQuestions: ASKS[3](),
  })
  if (res.error) return blocked(res.error, res.rerun === false ? null : '3')
  const onward = ENTRY === 'existing' ? '5' : '4'
  if (pendingQuestions(state).length) return needsAnswers('3a', onward)
  return onward
}

// 3b の組み直しの前の 3a で出た問いは 3b へ持ち越す。3b が組み直した flow から出る問いと 1 回のゲートで聞くためで、裁定の反映も 3b へ渡す
// （REFLECT_STAGE）。ほかの回答の段で出た続きの問いは、聞ける回数が残っていれば次のゲートで聞き、残っていなければ保持規則にする。
async function stageApply(stageId) {
  const gate = state.gate
  // cont: 改稿の輪を出た blocked から続ける run。当てるのは問いではなく、続ける宛先の hold（continue_ids）への依頼者の決定である。
  const cont = stageId === "3a'" && state.cont
  const pending = cont ? uniq(state.cont.ids) : pendingQuestions(state)
  // 回答の逐語はこの stdout にしか無い。ゲートを越えた run（needsAnswers で取った）のほか、入口から始めた run もここで取る。
  if (!answersFree[gate]) {
    const unanswered = await answersUnchecked(gate, stageId, pending)
    if (unanswered) return unanswered
  }
  if (cont) return continueHolds(pending)
  answering = new Set(pending)
  const allowQuestions = ASKS[stageId]()
  const nextStage = defersReflection(stageId) ? REFLECT_STAGE : null
  const res = await resolveCycle(stageId, {
    phase: 'Answers',
    task: [
      `段 ${stageId}: ${W}/${gateAnswers(gate)} の回答を、問い ${list(pending)} に当てる（resolver.md の「回答の反映」）。`,
      answerExcerpt(gate, pending),
      `同じ回答で、初期 plan.domain の verdict / categories を変える具体的な signal があれば about.domain の effective assessment を作成または更新する。初期 verdict は該当・非該当・未評価のいずれでもよい。signal が無ければ変更しない。`,
      `実行する: \`${cli('flow')}\` → flow_check と \`${cli('conflicts')}\` → conflicts_check（flow.json を変えなくても。回答どうし・回答と決定の組が出る）。`,
      allowQuestions ? `反映で価値に関わる新しい矛盾が出たら question にする。${askNote(true)}` : `${limitWhy()}ので、価値に関わる新しい矛盾は hold にする（resolver.md の「8'」）。`,
    ]
      .filter(Boolean)
      .join('\n'),
    answered: pending,
    allowQuestions,
    reflectLater: Boolean(nextStage),
  })
  if (res.error) return blocked(res.error, res.rerun === false ? null : stageId)
  if (nextStage) return nextStage
  const left = pendingQuestions(state)
  if (left.length) {
    if (allowQuestions) return needsAnswers(stageId)
    const he = await holdLeft(stageId, left, 'Answers', limitWhy())
    if (he) return blocked(he.error, he.rerun === false ? null : stageId)
  }
  if (stageId === "3a'") return '7'
  return ENTRY === 'existing' ? '5' : '4'
}

// continueHolds: 改稿の輪を出た blocked から続ける run（3a' で state.cont がある）。依頼者が決めた hold だけを同じ ID の answered_by に変えて
// 検証し、その項目の経路を戻して段 7 へ進む。どの ID にも決定が無ければ、足す決定の無いままパスを足さずに止まる。
async function continueHolds(ids) {
  const gate = state.gate
  const decided = uniq((answersFree[gate] || []).filter((x) => ids.includes(x.id)).map((x) => x.id))
  if (!decided.length) {
    return finish('blocked', { reason: `${W}/${gateAnswers(gate)} のどの ID（${list(ids)}）にも依頼者の決定がありません。続ける決定が無いのでパスを足さずに止めます`, report_path: `${W}/report.md`, stop_reason: 'no_progress' })
  }
  const keep = minus(ids, decided)
  orderHolds(keep)
  const res = await resolveCycle("3a'-continue", {
    phase: 'Answers',
    task: [
      `改稿の輪を出た後の続き: ${W}/${gateAnswers(gate)} に依頼者が決めた hold ${list(decided)} を、同じ ID の answered_by（evidence は回答の行、hold の欄は null）に変えて ruled で返す（resolver.md の「回答の反映」）。`,
      answerExcerpt(gate, decided),
      keep.length ? `決定の無い ${list(keep)} は hold のまま holds で返す（script が指定した hold）。` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    targets: decided.map((id) => (state.about || {})[id]).filter(Boolean),
    allowQuestions: false,
  })
  if (res.error) return blocked(res.error, res.rerun === false ? null : "3a'")
  // 続けた決定が 1 つも検証に通らなければ、足す決定の無いのと同じなので cont_n を足さずに止まる（パスの上限を増やさない）。
  const passedIds = new Set(state.passed || [])
  if (!decided.some((id) => passedIds.has(id))) {
    return finish('blocked', { reason: `段 3a'-continue: 依頼者の決定を当てた ${list(decided)} がどれも検証に通りませんでした（${W}/verifications.json）。続ける決定が無いのでパスを足さずに止めます`, report_path: `${W}/report.md`, stop_reason: 'no_progress' })
  }
  const holdItems = { ...(state.hold_items || {}) }
  const routes = { ...(state.item_routes || {}) }
  for (const id of decided.filter((x) => !(state.holds || []).includes(x))) {
    if (holdItems[id]) delete routes[holdItems[id]]
    delete holdItems[id]
  }
  state.item_routes = routes
  state.hold_items = holdItems
  delete state.cont
  state.cont_n = (state.cont_n || 0) + 1
  return '7'
}

async function stage3b() {
  state.reframed = true
  const waiting = pendingQuestions(state)
  const carriedIn = reflectFc ? reflection(reflectFc, null) : null
  const reframe = await frameFlow('flow-framer:3b-reframe', (label, run) => [
    header('flowFramer', '3b（回答での組み直し）', label),
    groundsBlock(),
    `${W}/open.json も読む。`,
    existingNote(),
    '回答を入力に加えて flow を組み直す（flow-framer.md の「回答での組み直し」）。',
    ...(carriedIn && reflects(carriedIn) ? ['組み直しと同じ書き込みで、3a の裁定も flow に写す（flow-framer.md の「裁定の反映」）。', ...reflectLines(carriedIn)] : []),
    run,
    recheckWaiting(waiting),
  ], 'Answers', { lint: true })
  if (reframe.error) return blocked(`段 3b: ${reframe.error}`, reframe.rerun === false ? null : '3b')
  const framed = { ledger: state.resolutions_sha256 }
  claimIssues('flow-framer:3b-reframe', reframe.cc.pair_keys, reframe.fc.open_ids)
  const qe = await checkQuestions('3b', '3b-reframe', { questions_check: reframe.questions_check }, 'Answers', waiting)
  if (qe) return blocked(qe.error, qe.rerun === false ? null : '3b')
  const { opens, pairs } = unruledIssues(reframe.fc.open_ids, reframe.cc.pair_keys)
  const carried = pendingQuestions(state)
  // 持ち越した問いだけなら resolver を起動しない。問いの形は上の検査が組み直した flow で確かめており、決まっていたかの判定は依頼者の回答に委ねる
  // （次のゲートで 1 問余分に聞くことはあっても、推測で埋めない）。組み直した flow は flowChanged で verifier:3bv が照合する。
  if (!opens.length && !pairs.length && carried.length) skipped.push({ step: 'resolver:3b', fact: SKIP.carriedOnly, ids: carried })
  const res = await resolveCycle('3b', {
    phase: 'Answers',
    task:
      opens.length || pairs.length
        ? [
            `段 3b（resolver.md の「回答での組み直しの後」）:`,
            `- まだ裁定の無い open: ${list(opens.map((k) => k.slice(5)))}`,
            `- まだ裁定の無い組（${W}/checks/conflicts.json）: ${list(pairs)}`,
            `- 3a から持ち越した問い: ${list(carried)}`,
            pointedLines([...issueItems([...opens, ...pairs]), ...ownItems(carried, state)]),
            `回答で組み直した flow に初期 plan.domain の verdict / categories を変える新しいユーザー由来の signal が現れた場合は、domain assessment を同じ resolution ID で更新する。新しい signal が無ければ触らない。`,
            askNote(ASKS['3b']()),
          ]
            .filter(Boolean)
            .join('\n')
        : null,
    targets: [...opens, ...pairs, ...carried.map((id) => (state.about || {})[id]).filter(Boolean)],
    recheck: carried,
    flowChanged: true,
    framed,
    allowQuestions: ASKS['3b'](),
  })
  if (res.error) return blocked(res.error, res.rerun === false ? null : '3b')
  const onward = ENTRY === 'existing' ? '5' : '4'
  if (pendingQuestions(state).length) return needsAnswers('3a', onward)
  return onward
}

const writerLabel = (unit, mode) => `writer:${unit.id}:${mode}`

// waitingNote: 持ち越した回答待ちの問い（仕様書だけを書く run の collecting）。writer が決めると依頼者の判断の置き換えになり、監査役が「決まっていない」と指摘すると
// 同じ論点の問いがもう 1 つ立つ。
const WAITING_DO = { writer: '本文で決めず、TBD にも起票しない', auditor: '決まっていないことを指摘にしない', resolver: '同じ論点か、候補が互いを縛る論点を別の問いにしない' }
function waitingNote(role) {
  const ids = pendingQuestions(state)
  return ids.length ? `回答待ちの問い ${list(ids)}（中身は \`${getCli('resolutions', ids)}\`）の論点は依頼者の回答で決まる。${WAITING_DO[role]}。` : ''
}

function writerPrompt(unit, mode, extra) {
  const deps = state.units.filter((u) => (unit.depends_on || []).includes(u.id)).flatMap((u) => u.docs)
  return [
    header('writer', mode === 'draft' ? '4（初稿）' : '7（改稿）', writerLabel(unit, mode)),
    groundsBlock(),
    `担当の単位: ${unit.id}（文書: ${list(unit.docs)}）。書くのは ${unit.docs.map((k) => `${W}/${k.replace('/', '-')}.md とその .meta.json`).join('、')} だけ。`,
    deps.length ? `依存先の単位の文書（読むだけ）: ${deps.map((k) => `${W}/${k.replace('/', '-')}.md`).join('、')}` : '',
    existingNote(),
    waitingNote('writer'),
    `doc_check の内部ループ: \`${cli('doc', `--doc <キー> --lint --open-tbd "${openTbdOf(state).join(',')}"`)}\`（findings と lint の両方を直す。3 回まで）。続けて書いた項目ごとに契約の「着手できるかの表」を自分に当て、直せないものは TBD にする。最後に \`${cli('tree-digest', '--doc <キー>')}\` の digest を返す。`,
    extra || '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

function absorbWriter(r) {
  for (const d of r.docs || []) state.docs = { ...(state.docs || {}), [d.key]: d.digest }
  state.open_tbd = uniq([...(state.open_tbd || []), ...(r.open_tbd || [])])
  state.new_tbd = uniq([...(state.new_tbd || []), ...(r.new_tbd || [])])
  if (state.resolutions_sha256 && r.resolutions_sha256 !== state.resolutions_sha256) {
    noteIntegrity(`writer ${r.unit} が読んだ resolutions.json（${r.resolutions_sha256}）が、台帳の最新（${state.resolutions_sha256}）と違う`)
  }
}

// backupDocs: writer は本文を Edit で書き doc_check を通らないので、writer を起動する前に段の token で本文の控えを取らせる（doc_check backup）。
// 控えが無いと、blocked の後の同じ段の再実行の入口の restore が本文を戻せず、止まった run が途中まで書いた本文が再実行の入力になる
// （expand の既存文書は S0 の原文が W から失われる）。
async function backupDocs(stage, docs) {
  const label = `flow-check:${stage}-backup`
  const keys = uniq(docs)
  const token = txToken()
  const cmd = cli('backup', `${keys.map((k) => `--doc ${k}`).join(' ')} --token ${token}`)
  const x = await once(label, 'flowCheck', [header('flowCheck', stage, label), `実行する: \`${cmd}\`。stdout を加工せずに backup_check に入れて返す。`].join('\n\n'), BACKUP_SCHEMA, PHASE_OF[stage], { backup_check: cmd })
  const bc = parseStdout(x.backup_check)
  if (bc && bc.backup === true && bc.token === token && canonicalText(bc.docs) === canonicalText(keys)) return
  throw Object.assign(new Error(`flow-check（段 ${stage}）が token ${token} で文書 ${list(keys)} の本文の控えを取った doc_check backup の stdout を返しませんでした（控えが無いまま writer を起動すると、この段の再実行が止まった run の途中の本文から始まる）`), { rerunStage: true })
}

// designatedCmds: 指名された監査役の doc と tree-digest は読むだけなので取り直す。snapshot --save は監査の基準を書き直し、--live の一覧も
// 監査役の実行中の値なので、取り直さずに段からやり直させる（snapshotFault）。
const designatedCmds = () => ({ doc_check: cli('doc', `--open-tbd "${openTbdOf(state).join(',')}"`), tree_digest: cli('tree-digest') })
const snapshotFault = (d) => (d && copyFault(d.audited) ? `（snapshot の stdout の写しが checksum（${STDOUT_FNV}）に合いません。snapshot は基準を書き直すので取り直しません）` : '')

async function stage4() {
  const waves = unitWaves(state.units)
  await backupDocs('4', auditDocs())
  for (const wave of waves) {
    const units = wave.map((id) => state.units.find((u) => u.id === id))
    const results = await runEach(units, (u) => call(writerPrompt(u, 'draft'), { ...OPTS.writer, schema: WRITER_SCHEMA, phase: 'Draft', label: writerLabel(u, 'draft') }))
    const missing = units.filter((_, i) => !results[i]).map((u) => writerLabel(u, 'draft'))
    // 一度も書かれていない単位を監査に回さない。
    if (missing.length) throw notRun(missing.join(', '))
    for (const r of results) absorbWriter(r)
  }
  state.settled_written = uniq([...usableResolutions(state), ...(state.holds || [])])
  return '5'
}

function auditorPrompt(role, doc, round, opt) {
  const docs = auditDocs()
  const items = opt.items || []
  const prev = uniq(pendingFindings(state.pending).filter((f) => items.includes(f.item_id)).map((f) => f.id))
  const ruled = uniq(((state.pending || {}).again || []).filter((f) => items.includes(f.item_id)).flatMap((f) => f.rulings))
  const target = doc === 'all' ? `全文書: ${docs.map((k) => `${W}/${k.replace('/', '-')}.md`).join('、')}、${W}/plan.json` : `文書: ${W}/${doc.replace('/', '-')}.md とその .meta.json`
  const lines = [
    header(role, opt.stage, opt.label),
    groundsBlock(),
    target,
    existingNote(),
    waitingNote('auditor'),
    items.length
      ? `対象の項目（台帳の空き。doc_check coverage）: ${list(items)}（その項目の節から読む）。判定のために読んだ項目は、指摘の無いものも指摘のファイルの checked_items に入れる（入れない項目は台帳の空きのまま残り、渡し直される）。`
      : 'この役の台帳の空きは無い。指名された役の実行だけを行い、指摘のファイルの checked_items は [] にする。',
    prev.length ? `同じ項目への前のパスの指摘: ${list(prev)}（${FINDINGS_READ}）` : '',
    ruled.length ? `同じ項目への前のパスの指摘を裁定した resolution: ${list(ruled)}（中身は \`${getCli('resolutions', ruled)}\`）` : '',
    `指摘は ${W}/findings/${findingsName(role, doc, round, opt.cover)}.json に書き、ID の振り方は契約の「### 指摘の形」に従う。`,
  ]
  if (opt.designated) lines.push(`あなたは指名された監査役である。${opt.designated}`)
  return lines.filter(Boolean).join('\n\n')
}
const ROLE_TAG = { implementer: 'im', grounding: 'gr', crossDoc: 'cd' }
// ROLE_OF_FINDING: 指摘の ID（r<n>-<役の印>…）の役。findingsName と同じく doc_check の FINDINGS_NAME の写し。
const ROLE_OF_FINDING = (id) => Object.keys(ROLE_TAG).find((role) => ROLE_TAG[role] === (/^r\d+-([a-z]{2})/.exec(id) || [])[1]) || null
// 渡し直しの監査役は役の印に c<k> を付ける（文書の側に付けると、キーが -c1 で終わる文書の 1 体目と名前が重なる）。
// findingsName: doc_check の FINDINGS_NAME の写し（Workflow の script は doc_check.mjs を import できない。tests が全役・全 tag で照らす）。
const findingsName = (role, doc, round, cover) => `r${round}-${ROLE_TAG[role]}${cover ? `c${cover}` : ''}-${doc === 'all' ? 'all' : fileKey(doc)}`
const auditorLabel = (p, round) => `${p.role}:r${round}:${p.doc}${p.cover ? `:cover${p.cover}` : ''}`

// liveDirs: 指名された監査役が snapshot を取る間も、同じ plan の他の監査役が作業用ディレクトリを使っている。snapshot の --sweep は
// ここに無い label の作業用ディレクトリを消すので、snapshot と並行して動く呼び出しはすべてここに挙がっていなければならない。
function liveDirs(plan, round) {
  return plan.map((p) => fileKey(auditorLabel(p, round))).join(',')
}

// noteAudited: 所有表に無いファイルと分量の目安の超過は照合の食い違いではない所見なので、integrity ではなく
// notices に置く（integrity の件数は goal_selector の R4 が照合の食い違いとして数える）。一覧は載せず件数とパスだけにする。
function noteAudited(audited, label) {
  const found = [
    ['stray', 'W に所有表に無いファイル'],
    ['swept', '作業用ディレクトリに残っていて消したもの'],
    ['size_over', '分量の目安（SIZE_BUDGET）を超えたファイル'],
  ]
  for (const [key, what] of found) {
    const f = audited[key]
    if (f && Number.isInteger(f.count) && f.count > 0) state.notices = [...(state.notices || []), `監査の基準 ${label} の時点で、${what}が ${f.count} 件あった（${W}/${f.path}）`]
  }
}

function auditDocs() {
  return uniq(state.units.flatMap((u) => u.docs))
}

// runAuditors: 未実施の監査を「指摘 0 件」にしないため、返り値の無い監査役は missing に挙げる（呼び出した段が止める）。
async function runAuditors(plan, round, stage) {
  const results = await runEach(plan, (p) =>
    call(auditorPrompt(p.role, p.doc, round, { stage, items: p.items, designated: p.designatedText, cover: p.cover, label: auditorLabel(p, round) }), {
      ...OPTS[p.role],
      schema: AUDIT_SCHEMA,
      phase: stage === '5' ? 'Audit' : 'Revise',
      label: auditorLabel(p, round),
    })
  )
  const missing = plan.filter((_, i) => !results[i]).map((p) => auditorLabel(p, round))
  return { results, missing }
}

// coverage: 台帳の空きを数える（record なら、この試行の監査役が書いたファイルから記録してから数える）。stdout の形と round を照合する。
async function coverage(stage, label, round, reread, record) {
  const flags = [reread.length ? `--reread ${reread.join(',')}` : '', `--round ${round}`, record ? `--record --files ${record.files.join(',')} --token ${txToken()}` : ''].filter(Boolean).join(' ')
  const cmd = cli('coverage', flags)
  const x = await once(label, 'flowCheck', [header('flowCheck', stage, label), `実行する: \`${cmd}\`。stdout を加工せずに coverage_check に入れて返す。`].join('\n\n'), COVERAGE_SCHEMA, PHASE_OF[stage], { coverage_check: cmd })
  const cv = parseStdout(x && x.coverage_check)
  const ok = cv && cv.round === round && cv.recorded === Boolean(record) && cv.gaps && Array.isArray(cv.gaps.crossDoc) && Number.isInteger(cv.gap_count) && typeof cv.tree_digest === 'string'
  if (!ok) throw Object.assign(new Error(`flow-check（段 ${stage}）が \`${cmd}\` の stdout を返しませんでした（台帳の空きが分からないまま監査役を起動しない）`), { rerunStage: true })
  return cv
}

// gapPlan: 空きのある（役, 文書）ごとに 1 体。order は文書ごとの役の順（指名する役を先頭に置ける）。
function gapPlan(gaps, docs, order) {
  const plan = []
  for (const doc of docs) for (const role of order) if (((gaps[role] || {})[doc] || []).length) plan.push({ role, doc, items: gaps[role][doc] })
  if (gaps.crossDoc.length) plan.push({ role: 'crossDoc', doc: 'all', items: gaps.crossDoc })
  return plan
}

// auditRound: 監査の 1 回。台帳の空き（doc_check coverage）だけを監査役に渡し、記録の後に残った空き（読んだと申告されなかった項目）を
// 同じ round で渡し直す。空きが減らなければ段から止める（埋まらない台帳のまま次の段へ進むと、読まれていない項目を「指摘 0 件」にする）。
// 指名された役は空きが無くても起動する（snapshot・diff の照合を飛ばさない）。記録の tree_digest は指名された役の snapshot と照合する。
async function auditRound(stage, round, reread, designated) {
  const docs = auditDocs()
  const first = await coverage(stage, `flow-check:${stage}-coverage`, round, reread, null)
  // 読み直させる前の指摘が findings に無い（所有表の外で消えた）。同じ所で回り続けないよう、やり直しを付けずに止める。
  const lost = (first.unknown || []).filter((id) => reread.includes(id))
  if (lost.length) {
    noteIntegrity(`段 ${stage} の --reread の指摘 ${list(lost)} が ${W}/findings に無い`)
    return { error: `段 ${stage}: 読み直させる前のパスの指摘 ${list(lost)} が ${W}/findings にありません。所有表の外で findings を消したものを確かめる`, rerun: false }
  }
  const order = stage === '5' ? ['implementer', 'grounding'] : ['grounding', 'implementer']
  const plan = gapPlan(first.gaps, docs, order)
  const isLead = (p) => p.role === designated.role && p.doc === designated.doc
  if (!plan.some(isLead)) plan.push({ role: designated.role, doc: designated.doc, items: [] })
  const lead = plan.splice(plan.findIndex(isLead), 1)[0]
  if (stage === '5') plan.push(lead)
  else plan.unshift(lead)
  lead.designatedText = designated.text(plan)
  const { results, missing } = await runAuditors(plan, round, stage)
  if (missing.length) throw notRun(missing.join(', '))
  const leadAt = plan.indexOf(lead)
  const fixed = await designated.check(results[leadAt], lead)
  if (fixed.error) return fixed
  const files = (pl) => pl.map((p) => findingsName(p.role, p.doc, round, p.cover))
  const findings = plan.flatMap((p, i) => (results[i] && results[i].findings) || [])
  const recordLabel = `flow-check:${stage}-record`
  const recorded = async (label, pl) => {
    const cv = await coverage(stage, label, round, reread, { files: files(pl) })
    if (cv.tree_digest !== fixed.digest) {
      noteIntegrity(`${label} の台帳が数えた木（${cv.tree_digest}）が、指名された監査役の snapshot（${fixed.digest}）と違う`)
      return { error: `段 ${stage}: 監査の台帳を記録した W の文書が、監査の基準の snapshot と違います。監査の間に所有表の外で文書を書いたものを確かめる`, rerun: true }
    }
    return { cv }
  }
  const r1 = await recorded(recordLabel, plan)
  if (r1.error) return r1
  const defectOf = (x) => (x.cv.gap_count > 0 ? { count: x.cv.gap_count } : null)
  const done = await rework(r1, defectOf, async (x, _, k) => {
    const again = gapPlan(x.cv.gaps, docs, order).map((p) => ({ ...p, cover: k }))
    log(`監査 r${round}: 読んだと申告されなかった台帳の空きが ${x.cv.gap_count} 件ある。その役・文書に渡し直します（${k}/${MAX_CHECK_REWORK}）`)
    const more = await runAuditors(again, round, stage)
    if (more.missing.length) throw notRun(more.missing.join(', '))
    again.forEach((p, i) => findings.push(...((more.results[i] && more.results[i].findings) || [])))
    const next = await recorded(reworkLabel(recordLabel, k + 1), again)
    return next.error ? { error: next } : next
  }, MAX_CHECK_REWORK)
  if (done.error) return done.error.error
  if (done.defect) return { error: `段 ${stage}: 監査役に渡し直しても台帳の空きが ${done.got.cv.gap_count} 件残りました（${W}/${done.got.cv.path}）。読まれていない項目を指摘 0 件にして進めません`, rerun: true }
  return { findings, first, ...fixed }
}

async function stage5() {
  state.pass = 1
  // 初稿の監査は run に 1 回（最初のゲートは初稿の前なので、初稿を書き直して監査し直す経路は無い）。
  const round = 1
  const base = `audited-${round}`
  // 組み直しの印は初稿の前の 3a だけが読む。この先の next_args に運ぶと、読まれない値が字数を使う。
  delete state.reframed
  // existing は段 4 を通らず、この run の裁定をまだどの writer にも渡していない。
  if (ENTRY === 'existing') state.settled_written = []
  let docCheck = null
  const designated = {
    role: 'crossDoc',
    doc: 'all',
    text: (plan) =>
      [
        `監査の判定とは別に、次を実行して stdout を加工せずに designated に入れる。`,
        `最初に: \`${cli('doc', `--open-tbd "${openTbdOf(state).join(',')}"`)}\` → designated.doc_check`,
        `最後に: \`${cli('snapshot', `--save ${base} --role auditor --live ${liveDirs(plan, round)} --sweep${FIXED_FLAG}`)}\` → designated.audited`,
      ].join('\n'),
    check: async (cd, p) => {
      if (cd.designated) cd.designated = await recopy(auditorLabel(p, round), cd.designated, designatedCmds(), 'Audit')
      const audited = parseStdout(cd.designated && cd.designated.audited)
      docCheck = parseStdout(cd.designated && cd.designated.doc_check)
      if (!audited || !audited.digest) return { error: `cross-doc が監査の基準（${base} の snapshot）を返しませんでした${snapshotFault(cd.designated)}。どの版を監査したかの記録が無いまま進めません`, rerun: true }
      const moved1 = fixedMoved(audited, base)
      if (moved1) return { error: moved1.error, rerun: moved1.rerun }
      const entry1 = entryMoved(docCheck)
      if (entry1) return { error: entry1, rerun: false }
      noteAudited(audited, base)
      return { digest: audited.digest }
    },
  }
  const got = await auditRound('5', round, [], designated)
  if (got.error) return blocked(got.error, got.rerun === false ? null : '5')
  state.audit = { n: round, digest: got.digest }
  state.tree_digest = got.digest
  setPending(got.findings, docCheck, [])
  return '6'
}

// seenItems: この run で pending に入れた指摘の項目（指摘の ID → 項目）。前のパスの指摘を hold にした保持規則の項目を引く（hold_items）。
// state に載せない（next_args の上限。続ける宛先は同じ run の resolver:final が決める）。
const seenItems = new Map()
function findingItemOf(id) {
  const f = pendingFindings(state.pending).find((x) => x.id === id)
  return f ? itemKey(f) : seenItems.get(id) || null
}

// recurring: 再発した項目と、その項目への前のパスの指摘（段 6 に渡す）。again: 既裁定の再出。経路にも blocking にも入れず、次のパスの
// 照合のために裁定の ID だけを持ち越す。尽きた項目の指摘は経路に回さず、blocking には残す。
function setPending(findings, docCheck, carried, opt = {}) {
  for (const f of [...pendingFindings(state.pending), ...findings]) if (f && f.id) seenItems.set(f.id, itemKey(f))
  const drop = new Set((opt.again || []).map((x) => x.id))
  const recurring = opt.recurring || {}
  const kept = [...findings, ...carried].filter((f) => f && !drop.has(f.id))
  const all = toDecision(kept, [...(opt.reversed || []), ...kept.filter((f) => recurring[itemKey(f)]).map((f) => f.id)])
  const refs = (docCheck && docCheck.flow_refs) || {}
  // decision の指摘の項目も持つ: 段 6 の指された根拠（pointedGrounds）が、項目の trace が指す要素の検証の裁定を引く。
  const flow = {}
  for (const f of all.filter((x) => (state.item_routes || {})[itemKey(x)] !== 'exhausted')) {
    const ids = uniq((refs[f.doc] || {})[f.item_id])
    if (ids.length) flow[f.doc] = { ...(flow[f.doc] || {}), [f.item_id]: ids }
  }
  const packed = {}
  for (const f of all) {
    packed[f.doc] = packed[f.doc] || {}
    packed[f.doc][f.item_id] = { ...(packed[f.doc][f.item_id] || {}), [f.id]: packFinding({ ...f, blocking: Boolean(f.blocking) }) }
  }
  state.pending = {
    findings: packed,
    flow,
    doc_blocking: docCheck && Number.isInteger(docCheck.blocking) ? docCheck.blocking : 0,
    carried: uniq(carried.filter((f) => f && f.blocking && !drop.has(f.id)).map((f) => f.id)),
    recurring,
    again: (opt.again || []).map((x) => ({ id: x.id, doc: x.doc, item_id: x.item_id, direction: x.direction, rulings: x.rulings })),
  }
}

// 裁定に回すのは、どの resolution の about にも無い指摘と TBD だけにする（unruled）。前のパスで裁定した指摘が pending に残っていて
// 渡し直すと、同じ論点に 2 つ目の裁定を put させることになり、doc_check が拒んで段が止まる。回答待ちの問いは、裁定に回すものが無くても
// 聞くか保持規則にする。
async function stage6() {
  const decision = unruled(pendingView(state.pending, state.item_routes).decision.map((id) => `finding:${id}`), 'finding').map((k) => k.slice(8))
  const tbd = unruled((state.new_tbd || []).map((id) => `tbd:${id}`), 'tbd').map((k) => k.slice(4))
  const allowQuestions = ASKS[6]()
  const reasked = new Set(answeredRecurrences(decision).map((id) => `finding:${id}`))
  if (decision.length || tbd.length) {
    const res = await decide(decision, tbd, allowQuestions, reasked)
    if (res.error) return blocked(res.error, res.rerun === false ? null : '6')
  }
  state.new_tbd = []
  const again = pendingQuestions(state).filter((id) => reasked.has((state.about || {})[id]))
  if (again.length) {
    const he = await holdLeft('6', again, 'Decide', '前の裁定に回答か保持規則がある項目の再発で、同じことを二度聞かない')
    if (he) return blocked(he.error, he.rerun === false ? null : '6')
  }
  if (pendingQuestions(state).length) {
    if (allowQuestions) return needsAnswers("3a'", '7')
    const he = await holdLeft('6', pendingQuestions(state), 'Decide', limitWhy())
    if (he) return blocked(he.error, he.rerun === false ? null : '6')
  }
  return '7'
}

const rulingsOfFindings = (ids) => uniq(Object.entries(state.about || {}).filter(([, k]) => ids.some((id) => k === `finding:${id}`)).map(([id]) => id))

// answeredRecurrences: 再発した項目のうち、前のパスの指摘の裁定に依頼者の回答か保持規則があるものの今の指摘。同じ論点を二度聞くと、依頼者を
// 止める回数を増やすだけで答えは変わらない（保留と答えた論点も、上限で聞けなかった論点も同じ）ので、回答を当てるか保持規則にする。段 3・3b で答えた問い（about が open・組）と同じ論点の新しい指摘は、
// 項目の再発に数えられないので、verifier の decidable（回答で決まる論点を問いにした）が止める。
function answeredRecurrences(decision) {
  const rec = state.pending.recurring || {}
  const settled = new Set([...(state.answered || []), ...(state.holds || [])])
  const items = new Set(Object.keys(rec).filter((k) => rulingsOfFindings(rec[k]).some((id) => settled.has(id))))
  return uniq(pendingFindings(state.pending).filter((f) => decision.includes(f.id) && items.has(itemKey(f))).map((f) => f.id))
}

function decide(decision, tbd, allowQuestions, reasked) {
  const rec = state.pending.recurring || {}
  const routeOf = (k) => (state.item_routes || {})[k]
  const redecide = Object.keys(rec).filter((k) => routeOf(k) === 'decision')
  const toHold = uniq(pendingFindings(state.pending).filter((f) => rec[itemKey(f)] && routeOf(itemKey(f)) === 'hold').map((f) => f.id))
  orderHolds([], [...toHold.map((id) => `finding:${id}`), ...reasked])
  return resolveCycle('6', {
    phase: 'Decide',
    task: [
      `段 6（resolver.md の「段 6」）: route が decision の指摘 ${list(decision)}（${FINDINGS_READ}）、meta の新しい TBD（保存した文書から引き継いだ TBD を含む） ${list(tbd)}。`,
      redecide.length ? `再発した項目（項目: 前のパスの指摘 ← その裁定）: ${redecide.map((k) => `${k}: ${list(rec[k])} ← ${list(rulingsOfFindings(rec[k]))}`).join(' / ')}` : '',
      toHold.length ? `再発が続いた項目の指摘（hold にする）: ${list(toHold)}` : '',
      reasked.size ? `前の裁定に回答か保持規則がある再発の指摘（resolver.md の「段 6」）: ${list([...reasked].map((k) => k.slice(8)))}` : '',
      pointedLines([...findingItems(decision, state), ...issueItems(tbd.map((id) => `tbd:${id}`))]),
      waitingNote('resolver'),
      allowQuestions ? askNote(true) : `${limitWhy()}ので、価値の判断は question ではなく hold にする（resolver.md の「8'」）。`,
    ]
      .filter(Boolean)
      .join('\n'),
    targets: [...decision.map((id) => `finding:${id}`), ...tbd.map((id) => `tbd:${id}`)],
    allowQuestions,
  })
}

async function stage7() {
  const p = pendingView(state.pending, state.item_routes)
  const routesByUnit = {}
  for (const { unit, id } of state.routes || []) routesByUnit[unit] = uniq([...(routesByUnit[unit] || []), id])
  const applied = new Set(state.applied_routes || [])
  // 前回の書き込みの後に決まった裁定（合格・回答・保持規則）。routes は段 6 で resolver が起動したときにしか無く、
  // 問いを保持規則に変えたときや改稿のパスのゲートの回答を当てたときは載らないことがある。載らない分を落とすと、決まったことや
  // 決まっていないことが文書に入らないまま保存される。routes が無ければ全単位に渡し、各 writer が自分の分を当てる。
  const newSettled = minus(uniq([...usableResolutions(state), ...(state.holds || [])]), state.settled_written || [])
  const anyRoutes = state.units.some((u) => (routesByUnit[u.id] || []).some((id) => !applied.has(id)))
  const targets = state.units
    .map((u) => ({
      unit: u,
      bundles: p.bundles.filter((b) => u.docs.includes(b.doc)),
      routes: (routesByUnit[u.id] || []).filter((id) => !applied.has(id)),
    }))
    .filter((t) => t.bundles.length || t.routes.length || p.doc_blocking > 0 || (newSettled.length && !anyRoutes))
  if (!targets.length) {
    // blocking が残ったまま 9 へ進むと、止まる条件を通らずに done になる（尽きた項目・段 6 が裁定しなかった指摘）。
    if (p.blocking.length) return finalHold(p.blocking.length, [], 'no_progress', '改稿に回せる指摘も裁定も無いまま blocking が残った', '7')
    log('改稿する指摘も裁定も無いので、改稿と再監査を飛ばします（最後の書き込みは段 5 で全体を監査済み）')
    return '9'
  }
  // 改稿する単位の文書だけでなく全文書を控える。writer が自分の単位の外の文書に書いても、再実行の restore がそれを戻せるように。
  await backupDocs('7', auditDocs())
  const results = await runEach(targets, (t) => {
    const before = t.unit.docs.map((k) => `${k}: ${state.docs && state.docs[k] ? state.docs[k] : `${W}/checks/audited-${state.audit.n}.snapshot.json の docs["${k}"].digest`}`)
    const extra = [
      `改稿前の digest（照合してから書き始める）:\n${before.map((x) => `- ${x}`).join('\n')}`,
      `writer の指摘（項目ごとに束ねたもの。${FINDINGS_READ}）:\n${t.bundles.map((b) => `- ${b.doc} ${b.item_id}: ${b.findings.join(', ')}${b.flow ? `（trace が指す flow 要素: ${b.flow.join(', ')}）` : ''}`).join('\n') || '（なし）'}`,
      `routes の担当の ID: ${list(t.routes)}${t.routes.length ? `（\`${getCli('routes', t.routes)}\`）` : ''}`,
      p.doc_blocking > 0 ? `${W}/checks/doc.json に doc_check の指摘が ${p.doc_blocking} 件ある。自分の文書の分を直す。` : '',
      newSettled.length ? `前回の書き込みの後に決まった resolution: ${list(newSettled)}。自分の文書に関わるものを当てる。` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    return call(writerPrompt(t.unit, 'revise', extra), { ...OPTS.writer, schema: WRITER_SCHEMA, phase: 'Revise', label: writerLabel(t.unit, 'revise') })
  })
  const missing = targets.filter((_, i) => !results[i]).map((t) => writerLabel(t.unit, 'revise'))
  if (missing.length) throw notRun(missing.join(', '))
  // writer の申告（changed_items）は返り値の undeclared との突き合わせにだけ使う。読み直す範囲は台帳の digest と前のパスの指摘（--reread）が決める。
  const changes = {}
  targets.forEach((t, i) => {
    const r = results[i]
    absorbWriter(r)
    if (r.changed_items && r.changed_items.length) for (const k of t.unit.docs) changes[k] = uniq([...(changes[k] || []), ...r.changed_items])
    state.applied_routes = uniq([...(state.applied_routes || []), ...(r.applied_routes || [])])
  })
  if (!Object.keys(changes).length) for (const t of targets) for (const k of t.unit.docs) changes[k] = []
  state.settled_written = uniq([...usableResolutions(state), ...(state.holds || [])])
  state.revised = { changes, docs: uniq(targets.flatMap((t) => t.unit.docs)) }
  return '8'
}

async function stage8() {
  const n = state.audit.n
  const round = n + 1
  const { changes } = state.revised
  const prev = pendingView(state.pending, state.item_routes)
  // 前のパスの指摘はすべて（項目, 役）を読み直させる。尽きた項目は経路に回さないので読み直さず、版が変わらなければ持ち越す。
  const spent = (f) => (state.item_routes || {})[itemKey(f)] === 'exhausted'
  const reread = uniq(prev.findings.filter((f) => !spent(f)).map((f) => f.id))
  const docs = auditDocs()
  let d = null
  const designated = {
    role: 'grounding',
    doc: docs[0],
    text: (plan) =>
      [
        '監査の判定とは別に、次を実行して stdout を加工せずに designated に入れる。',
        `最初に（判定の前に）: \`${cli('diff', `--against audited-${n} --expect ${state.audit.digest}`)}\`。${W}/checks/diff-audited-${n}.json の changed・added・removed・by_doc を designated.diff に入れる（exit 3 なら designated.diff_error）。`,
        `最後に: \`${cli('snapshot', `--save audited-${round} --role auditor --live ${liveDirs(plan, round)} --sweep${FIXED_FLAG}`)}\` → designated.audited、\`${cli('doc', `--open-tbd "${openTbdOf(state).join(',')}"`)}\` → designated.doc_check、\`${cli('tree-digest')}\` → designated.tree_digest`,
      ].join('\n'),
    check: async (h, p) => {
      if (h.designated) h.designated = await recopy(auditorLabel(p, round), h.designated, designatedCmds(), 'Revise')
      d = h.designated || {}
      if (d.diff_error) return { error: `監査の基準 audited-${n} の digest が一致しません。基準が差し替わっているので、この監査が何と比べたのか分かりません: ${d.diff_error}`, rerun: false }
      if (!d.diff) return { error: '指名された監査役が diff の結果を返しませんでした', rerun: true }
      const audited = parseStdout(d.audited)
      const tree = parseStdout(d.tree_digest)
      if (!audited || !audited.digest || !tree || !tree.digest) return { error: `指名された監査役が audited-${round} の snapshot か tree-digest を返しませんでした${snapshotFault(d)}`, rerun: true }
      const moved = fixedMoved(audited, `audited-${round}`)
      if (moved) return { error: moved.error, rerun: moved.rerun }
      noteAudited(audited, `audited-${round}`)
      return { digest: audited.digest, tree: tree.digest }
    },
  }
  const got = await auditRound('8', round, reread, designated)
  if (got.error) return blocked(got.error, got.rerun === false ? null : '8')
  const findings = got.findings
  const extra = undeclaredByDoc(d.diff, changes, state.revised.docs || Object.keys(changes))
  const extraDocs = Object.keys(extra)
  if (extraDocs.length) {
    const shown = (doc) => `${doc}: ${extra[doc].slice(0, 5).join(', ')}${extra[doc].length > 5 ? ` ほか ${extra[doc].length - 5} 件（全件は返り値の undeclared）` : ''}`
    log(`writer の申告に無い変更がある（${extraDocs.map(shown).join(' / ')}）。台帳の空きとして監査しました`)
  }
  const undeclared = { ...(state.undeclared || {}) }
  for (const doc of extraDocs) undeclared[doc] = uniq([...(undeclared[doc] || []), ...extra[doc]])
  state.undeclared = undeclared
  state.audit = { n: round, digest: got.digest }
  state.tree_digest = got.tree
  const docCheck = parseStdout(d.doc_check)
  const entryN = entryMoved(docCheck)
  if (entryN) return blocked(entryN, null)
  // 進展は前後のパスの指摘と doc_check の件数だけから決める（agent の自己申告を読まない）。
  // 持ち越す: 尽きた項目の指摘のうち、その（項目, 役）がこの回の空きに無かった（誰も読み直していない）もの。
  const gapped = (f) => {
    const role = ROLE_OF_FINDING(f.id)
    const gaps = got.first.gaps
    return role === 'crossDoc' ? gaps.crossDoc.includes(f.item_id) : ((gaps[role] || {})[f.doc] || []).includes(f.item_id)
  }
  const carried = prev.findings.filter((f) => spent(f) && !gapped(f))
  const changed = { ...changes }
  for (const doc of extraDocs) changed[doc] = uniq([...(changed[doc] || []), ...extra[doc]])
  const again = reRaised(prev.findings, prev.again, findings, state, changed)
  if (again.length) {
    const line = `監査 r${round}: 既裁定の再出（再発に数えない）: ${again.map((x) => `${x.id} ← ${x.rulings.join(', ')}`).join(' / ')}`
    state.notices = [...(state.notices || []), line]
    log(line)
  }
  const recurring = recurringItems(prev.findings, [...findings, ...carried], again)
  state.item_routes = { ...(state.item_routes || {}), ...routeRecurring(recurring, state) }
  const recurPrev = {}
  for (const k of recurring) recurPrev[k] = uniq(prev.findings.filter((f) => itemKey(f) === k).map((f) => f.id))
  // 既裁定の再出も直前のパスの指摘なので、逆向きの判定には入れる（外すと、裁定に逆らう向きの指摘が writer に届く）。
  setPending(findings, docCheck, carried, { reversed: reversedFindings([...prev.findings, ...(prev.again || [])], findings), recurring: recurPrev, again })
  // 改稿で新しく起票された TBD も、裁定されないまま終わると「開いたまま完了」になる。blocking と同じく
  // もう 1 パスの理由にする。
  const newTbd = minus(state.new_tbd || [], closedKeys(state).filter((k) => k.startsWith('tbd:')).map((k) => k.slice(4)))
  const now = pendingView(state.pending, state.item_routes)
  const blocking = now.blocking.length + now.doc_blocking + newTbd.length
  if (!blocking) return '9'
  // 新しい TBD は段 6 が閉じうるので、残っていれば進展なしにしない。
  const items = uniq(now.findings.filter((f) => f.blocking).map(itemKey))
  // 指摘の blocking が無く doc_check の blocking だけが残るときは、writer が直せるので上限まで回す。
  const exhausted = items.length > 0 && items.every((k) => state.item_routes[k] === 'exhausted')
  if (!newTbd.length && exhausted && now.doc_blocking >= (prev.doc_blocking || 0)) {
    return finalHold(blocking, newTbd, 'no_progress', '残った blocking の項目がすべて経路を変え尽くし（尽きた項目）、doc_check の blocking も減らなかった', '8')
  }
  if (state.pass >= passLimit(state)) return finalHold(blocking, newTbd, 'pass_limit', `改稿と監査のパスが上限（MAX_AUDIT_PASSES = ${MAX_AUDIT_PASSES} × (1 + 続けた回数)）に達した`, '8')
  state.pass += 1
  log(`blocking が ${blocking} 件残った（新しい TBD ${newTbd.length} 件を含む。経路を変えた項目 ${list(recurring)}）。段 6 → 7 → 8 をもう 1 パス回します（${state.pass}/${passLimit(state)}）`)
  return '6'
}

// finalHold: 改稿と監査の輪を出たので文書に反映せず、決定が要るものを保持規則と Issue の文案に変える。
async function finalHold(blocking, newTbd, stopReason, why, stage) {
  phase('Report')
  const p = pendingView(state.pending, state.item_routes)
  const decision = p.decision
  const routes = state.item_routes || {}
  const label = 'resolver:final'
  // 輪を出た後の blocked は同じ段をやり直しても同じ所で止まるので、返り値が無くても段を止め直さず、文案が無いことを理由に載せる。
  const prompt = resolverPrompt(
    label,
    '改稿の輪を出た後（blocked）',
    keepFlow(
      [
        `${why}。blocking が ${blocking} 件残った。文書は直さない。`,
        decision.length || newTbd.length
          ? `route が decision の指摘 ${list(decision)} と新しい TBD ${list(newTbd)} を hold にする（resolver.md の「8'」）。`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    )
  )
  let r = null
  let threw = null
  try {
    r = await issue(label, 'resolver', prompt, RESOLVER_SCHEMA, 'Report')
  } catch (e) {
    if (!(e && e.agentThrew)) throw e
    threw = e.message
  }
  if (r) absorbResolver(r)
  const report = { report_path: `${W}/report.md`, remaining_blocking: p.blocking, carried_blocking: p.carried, doc_blocking: p.doc_blocking, tree_digest: state.tree_digest, stop_reason: stopReason }
  if (r) {
    const kept = flowKept('final', r)
    if (kept) return blocked(kept.error, kept.rerun ? stage : null, report)
  }
  // 輪を出た後は settle も writer も起動しないので、保持規則への変換で出た flow の残りは理由に載せて依頼者に渡す。
  const now = await independentFlow(null, 'Report')
  if (now.error) return blocked(now.error, now.rerun ? stage : null, report)
  const fc = now.fc
  const flowLeft = fc && (fc.findings || fc.stale_refs.length)
    ? `。保持規則への変換の後の flow に残ったもの（flow の指摘: ${list(flowFindings(fc).map((x) => `${x.at}（${x.code}）`))} / 覆された決定を引く要素: ${list(fc.stale_refs.map((x) => `${x.el}（${x.ref}）`))}）`
    : ''
  const byRoute = (route) => list(Object.keys(routes).filter((k) => (routes[k] === 'exhausted') === (route === 'exhausted')))
  const noDrafts = r ? '' : `。${threw || `${label} が応答しなかった（${NOT_RUN_WHY}）`}ので、残った論点の保持規則と Issue の文案はありません`
  const reason = `${why}。blocking が ${blocking} 件残りました（尽きた項目: ${byRoute('exhausted')} / 経路を変えた項目: ${byRoute('rerouted')}）${flowLeft}${noDrafts}`
  // 続ける宛先: 残った blocking の項目と尽きた項目（改稿で直らなかった）を指す hold と、残った新しい TBD の hold。無ければ足す決定の宛先が無いので
  // next_args を付けない。
  const blockingItems = new Set([...p.findings.filter((f) => f.blocking).map(itemKey), ...Object.keys(routes).filter((k) => routes[k] === 'exhausted')])
  const tbdKeys = new Set(newTbd.map((id) => `tbd:${id}`))
  const continueIds = uniq((state.holds || []).filter((id) => blockingItems.has((state.hold_items || {})[id]) || tbdKeys.has((state.about || {})[id])))
  if (!continueIds.length) return blocked(reason, null, report)
  const gates = gatesOpened() + 1
  const gate = `g${gates}`
  const contState = { ...state, gates, gate, questions: state.questions || [], cont: { ids: continueIds } }
  return finish('blocked', { reason, ...report, next_args: argsFrom("3a'", contState), answers_path: `${W}/${gateAnswers(gate)}`, continue_ids: continueIds, resumable: false })
}

// stage9: 事後報告そのものは resolutions からの導出物なので、生成する役を起動しない。report.md は司令塔が doc_check report で作る。
// 実装との食い違いの一覧（drift.json）だけは現物を読む surveyor の生成物で、report はそれを載せる。to-be で現物（subject）がある run に限り、
// 文書が収束した後（done の直前）に起動する。blocked で終わる run は文書が確定していないので照らさない（finalHold は段 9 に来ない）。
// 段 1 と同じく subject の要素ごとに 1 体にする（1 体で全要素を読むと、要素ごとの量の上限が段 9 の読む量を抑えない）。drift.json の put と
// DR- の採番がぶつからないよう、順番に起動する。
async function stage9() {
  const cmd = cli('drift')
  for (const [i, path] of (state.drift_subject || []).entries()) {
    const label = `surveyor:9-drift:${i + 1}`
    const prompt = [
      header('surveyor', '9（実装との食い違い）', label),
      `読む: 書いた文書 ${auditDocs().map((k) => `${W}/${k.replace('/', '-')}.md`).join('、')} と、現物 ${path}（この呼び出しが受け持つのは subject の ${i + 1} 番目の要素だけ）`,
      `書く: put で \`--ledger drift\`（surveyor.md の「段 9」）。文書の本文は変えない。最後に \`${cmd}\` の stdout をそのまま drift_check に入れて返す。`,
    ].join('\n\n')
    const x = await once(label, 'surveyor', prompt, DRIFT_SCHEMA, 'Report', { drift_check: cmd })
    const dc = parseStdout(x.drift_check)
    if (!dc || !Number.isInteger(dc.drift)) return blocked(`${label}（subject の ${i + 1} 番目 ${path}）が \`${cmd}\` の stdout を返しませんでした`, '9')
  }
  return finish('done', { report_path: `${W}/report.md`, tree_digest: state.tree_digest, docs: auditDocs(), fixed_docs: FIXED_KEYS })
}

const PHASE_OF = { 1: 'Intake', 2: 'Flow', 3: 'Resolve', '3a': 'Answers', '3b': 'Answers', 4: 'Draft', 5: 'Audit', 6: 'Decide', "3a'": 'Answers', 7: 'Revise', 8: 'Revise', 9: 'Report' }
const STAGE_FNS = { 1: stage1, 2: stage2, 3: stage3, '3a': () => stageApply('3a'), '3b': stage3b, 4: stage4, 5: stage5, 6: stage6, "3a'": () => stageApply("3a'"), 7: stage7, 8: stage8, 9: stage9 }

// exitViolation: 段を出るときの不変条件。破ると、数え直していない台帳の flow の指摘か、誰にも聞かれない問いを持ったまま次の段が走る。
// 回答待ちの問いを持って出てよいのは、聞くゲート（needs_answers）か回答済みのゲート（gatePassed）を通る段と、問いを持ち越している段（carrying）と、組み直しの後の問いと一緒に聞くために 3b へ持ち越す 3a だけ。
// 不合格の要素を持って出てよいのは、反映を REFLECT_STAGE に渡す 3a だけで、渡せる要素（reflectable）に限る（REFLECT_STAGE の出口では緩めない）。
function exitViolation(from, r) {
  if (unchecked) return `resolver:${unchecked.tag} の後に doc_check flow を独立に実行し直さないまま段を出ようとしました（independentFlow を通らない経路があります）`
  const reflectNext = defersReflection(from) && r === REFLECT_STAGE
  const asking = r.status === 'needs_answers' || gatePassed !== null || carrying() || reflectNext
  const waiting = asking ? [] : pendingQuestions(state)
  if (waiting.length) return `回答待ちの問い ${list(waiting)} を、聞くゲートも保持規則への変換も通らないまま段を出ようとしました`
  const failedHolds = Object.keys(holdFails).sort()
  if (failedHolds.length) return `検証に落ちた保持規則 ${list(failedHolds)} を、書き直して検証し直さないまま段を出ようとしました（writer に渡すと検証を通っていない規範文が本文に入る）`
  if (['1', '2'].includes(from)) return null
  if (!seen) return wrote ? 'flow か台帳を書いた後に、doc_check flow を独立に実行しないまま段を出ようとしました' : null
  const left = unverifiedLeft(seen, state, asking, reflectNext)
  return left ? `検証を通っていないものを持ったまま段を出ようとしました（${left}）` : null
}

// questionsDrift: 回答待ちの問いの正本は台帳（ruling が question で answer の無い resolution）で、pendingQuestions はその写しである。
// 写しがずれると、聞くべき問いがゲートで黙って落ちるか、答えた問いを聞き直す。ゲートは段の返り値としてだけ入るので（needsAnswers）、
// 段の出口ごとに最後の独立な stdout（seen）と照合すれば、ゲートの入口も含む。
function questionsDrift() {
  if (!seen) return null
  const ledger = uniq(seen.resolutions.filter((x) => RESOLUTION_ID.test(x.id) && x.ruling === 'question' && !x.has_answer).map((x) => x.id))
  const script = pendingQuestions(state)
  const [onlyLedger, onlyScript] = [minus(ledger, script), minus(script, ledger)]
  if (!onlyLedger.length && !onlyScript.length) return null
  return `回答待ちの問いが台帳（ruling が question で answer の無い resolution）と script の数えたものとで違います（台帳にだけある: ${list(onlyLedger)} / script にだけある: ${list(onlyScript)}）。resolver の返り値と台帳の書き込みが食い違っています`
}

// restoreEntry: flow.json の版を state に持たない段（段 2）の同じ段の再実行の入口。restore だけを実行させる（flow.json がまだ無いことがある）。
async function restoreEntry(from) {
  const label = `flow-check:${from}-entry`
  const x = await once(label, 'flowCheck', [header('flowCheck', from, label), `実行する: \`${cli('restore', `--token ${RESUME_TX.restore}`)}\`。stdout を加工せずに restore_check に入れて返す。`].join('\n\n'), RESTORE_SCHEMA, PHASE_OF[from])
  return restored(from, x)
}

// restored: restore の stdout を確かめる。控えが後の段の token の書き込みで消えていれば（pruned_by）、W を段の入口に戻せず、同じ next_args で
// やり直しても同じ所で止まるので next_args を付けない。
function restored(from, x) {
  const token = RESUME_TX.restore
  const rc = parseStdout(x && x.restore_check)
  if (!rc || rc.token !== token || typeof rc.flow_before !== 'string' || typeof rc.flow_after !== 'string' || !Array.isArray(rc.pruned_by)) {
    return blocked(`flow-check（段 ${from} の入口）が token ${token} の doc_check restore の stdout を返しませんでした`, from)
  }
  if (rc.pruned_by.length) {
    return blocked(`段 ${from} の入口: token ${token} の控えが、後の段の token（${rc.pruned_by.join(', ')}）の書き込みで消えています（打ち間違えた token か、古い next_args）。W を段の入口に戻せないので、S0 からやり直してください（段 1 の入口の reset が tx/ を消す）`, null)
  }
  restorePending = false
  const accepted = RESUME_TX.flow ?? state.flow_digest
  if (rc.flow_before !== rc.flow_after && rc.flow_before !== accepted) {
    noteIntegrity(`段 ${from} の restore の前の flow.json（${rc.flow_before}）が最後に照合を通った版（${accepted}）と違った（照合の前に止まった書き込みか、所有表の外の書き込み）。段の入口の版（${rc.flow_after}）に戻した`)
  }
  return null
}

// enterFromDisk: 段 3 以降から始める run は、最初に W を読み直す。blocked の後の同じ段の再実行は、その前に restore で止まった run の
// 台帳の書き込みを取り消すので、W の台帳は next_args の state と同じ段の入口の版になる（references/workflow-io.md §3）。needs_answers の再開も、
// 止まった run が段を出たときの W のまま（answers だけが増える）。違うのは所有表の外の書き込みだけで、flow.json の版が違えば integrity に 1 行足して
// W の版を使い、今の版に合否の無い要素と resolution を段の本体と同じ verifyLeft で検証させる。それでも不合格の要素が残れば、直す役が
// 段の本体に来るとは限らないので止める。
async function enterFromDisk(from) {
  const label = `flow-check:${from}-entry`
  const restoring = restorePending ? RESUME_TX.restore : null
  const restore = restoring ? `最初に実行する: \`${cli('restore', `--token ${restoring}`)}\`。stdout を加工せずに restore_check に入れる。続けて ` : ''
  const x = await once(label, 'flowCheck', [header('flowCheck', from, label), `${restore}実行する: \`${RULINGS_FLOW}\`。stdout を加工せずに flow_check に入れて返す。`].join('\n\n'), FLOW_CHECK_SCHEMA, PHASE_OF[from])
  if (restoring) {
    const re = restored(from, x)
    if (re) return re
  }
  const fc = x && flowCheckOf(x.flow_check, true)
  if (!fc) return blocked(`flow-check（段 ${from} の入口）が doc_check flow の stdout を返しませんでした`, from)
  if (fc.content_sha256 !== state.flow_digest) {
    const line = `段 ${from} の入口の flow.json（${fc.content_sha256}）が、next_args の版（${state.flow_digest}）と違う（所有表の外の書き込み。検証を通っていない要素は段に入る前に検証する）`
    noteIntegrity(line)
    state.flow_digest = fc.content_sha256
    // 入口で採った版と integrity の行は段に入った時点の state に入れる（検証の合否は入れない: 再実行の restore が戻す）。入れないと、
    // この段の再実行の next_args が古い版を運び、再実行の入口が同じ食い違いをもう一度数える。
    entryState.flow_digest = state.flow_digest
    entryState.integrity = uniq([...(entryState.integrity || []), line])
  }
  see(fc)
  const left = await verifyLeft(from, 'entry', fc, PHASE_OF[from], Boolean(ASKS[from] && ASKS[from]()))
  if (left.error) return blocked(left.error, left.rerun === false ? null : from)
  // REFLECT_STAGE の入口の渡せる不合格の要素（reflectable）は 3a が渡した反映で、段の最初の flow-framer が引き受ける。
  const open = failedOpen(left.fc, state, true).filter((el) => !(from === REFLECT_STAGE && reflectable(el)))
  if (open.length) return blocked(`段 ${from} の入口の flow に不合格の要素 ${list(open)} があります（所有表の外の書き込み。${W}/verifications.json）`, null)
  if (from === REFLECT_STAGE) reflectFc = left.fc
  return null
}

let next = FROM
let outcome = null
// ranKind: この run で最後に流した段の種類（args.boundary が kind のときの区切りに使う）。
let ranKind = null
while (outcome === null) {
  // 段の境界で返すので、next_args は次の段から始める（budget の止まりと同じ。段を出た run の台帳は戻さない）。
  if (BOUNDARY === 'kind' && ranKind && kindOf(next) && kindOf(next) !== ranKind) {
    outcome = finish('continue', { reason: `段の種類の区切り（boundary: kind）: 段 ${next} は ${kindOf(next)} の段なので、この run（${ranKind}）では始めません。next_args で段 ${next} から続ける`, next_args: nextArgs(next), next_kind: kindOf(next) })
    break
  }
  // 段の境界で止めるので、next_args は次の段から始める（その段の token を決める前。段を出た run の台帳は戻さない）。
  if (budgetOut()) {
    outcome = finish('blocked', { reason: `token の目標（budget.total）に達したので、段 ${next} を始めません。目標を上げて段 ${next} から続ける（呼び直し方は SKILL.md「## 中継」）`, stop_reason: 'budget', next_args: nextArgs(next) })
    break
  }
  const resuming = RESUME_TX && running === null
  if (!resuming) restorePending = false
  txTry = resuming ? RESUME_TX.try : 0
  state.tx = resuming ? { seq: RESUME_TX.seq, stage: next } : { seq: ((state.tx || {}).seq || 0) + 1, stage: next }
  running = next
  holdOrders = { ids: new Set(), abouts: new Set() }
  gatePassed = null
  entryState = JSON.parse(JSON.stringify(state))
  let r
  try {
    phase(PHASE_OF[next])
    r = next !== FROM ? null : ENTRY_CHECK ? await enterFromDisk(FROM) : restorePending ? await restoreEntry(FROM) : null
    if (!r) r = await STAGE_FNS[next]()
    if (kindOf(next)) ranKind = kindOf(next)
  } catch (e) {
    if (scriptDefect) r = null
    else if (e && e.budgetStop) r = blocked(e.message, running, { stop_reason: 'budget' })
    else if (e && e.rerunStage) r = blocked(e.message, running)
    else throw e
  }
  // answering は今の段で回答を当てている問いなので、段を出るときに戻す（次の段の差し戻しに持ち越さない）。
  answering = new Set()
  // 不変条件の違反は script の欠陥で、同じ段からやり直しても同じ所で破るので next_args を付けない。
  if (scriptDefect) r = blocked(`script の不変条件に反しました（段 ${running}）: ${scriptDefect}`, null)
  const violation = r.status === 'blocked' ? null : exitViolation(running, r)
  if (violation) r = blocked(`script の不変条件に反しました（段 ${running}）: ${violation}`, null)
  // upstream_gap の blocked も question_ids を run の外へ返すので、needs_answers と同じく台帳と照らす。
  const drift = r.status === 'blocked' && r.stop_reason !== 'upstream_gap' ? null : questionsDrift()
  if (drift) r = blocked(`段 ${running}: ${drift}`, running)
  const unasked = r.status === 'blocked' || !seen ? [] : newHoldsInW(seen)
  if (unasked.length) r = blocked(`段 ${running}: 依頼者に聞ける段で、script が hold を指定していない ${list(unasked)} を持ったまま段を出ようとしました`, running)
  if (typeof r === 'string') next = r
  else outcome = r
}
return outcome
