// flow の静的な検査（旧 prd-spec の doc_check flow の移し先）・符号ごとの行き先（旧 prd-spec.js の FIXERS_BY_CODE）・書き換えた要素の検出。
// 台帳にも node:fs にも触れない純関数だけを持つ。入力は flowFramer の結果（flow と open）と、前段の決定・未決の ID。
// 文書の flow_refs を見る符号（FLOW_UNKNOWN_REF・FLOW_UNATTACHED）は draft の側。
import { createHash } from 'node:crypto'
import { quoteFound } from '../../ledger/scripts/api.mjs'

// 前段の波の、波の外の検査落ちの上限（旧 prd-spec.js の MAX_CHECK_REWORK）。超えたら needs_input（check_rework）。
export const MAX_CHECK_REWORK = 3
const FLOW_TYPES = ['input', 'step', 'decision', 'output']
export const EFFECT = ['read', 'reversible', 'destructive']
export const OBTAIN = ['always', 'may_fail']
const DT_WILDCARD = /^(\*|—|-|–|任意)?$/
const DT_MAX_COMBOS = 4096
const HISTORY_MARKS = [/段 ?\d/, /(?<![A-Za-z0-9])r\d+-(im|gr|cd)x?-/, /回答の反映/]

const arr = (v) => (Array.isArray(v) ? v : [])
const listOf = (value, key) => (Array.isArray(value) ? value : value && Array.isArray(value[key]) ? value[key] : [])
const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v)
export const canonicalJson = (v) => JSON.stringify(sortDeep(v))
export const sha256 = (s) => createHash('sha256').update(s).digest('hex')

// 再開できない停止（設計文書「停止規則」）。flow の CLI が FLOW_STATUS.stopped.cause に書く。再開の可否は共有の statusSchema に欄を足さず、この表が持つ。
export const CAUSES = Object.freeze({
  check_rework: Object.freeze({ resumable: false, why: '前段の検査が上限の回数の直しでも通らない', next: '指摘を読んで入力（triage の決定・未決）を直し、flow の init からやり直す' }),
  unknown_code: Object.freeze({ resumable: false, why: '符号の行き先の表に無い符号が出た（直った扱いにして続けない）', next: '符号の表（flow-core.mjs の FIXERS）と文面を直してから、flow の init からやり直す' }),
})

// ---------------- 符号の行き先と文面 ----------------

const EITHER = 'either'
const FRAMER_ONLY = 'framer_only'
// 旧 FIXERS_BY_CODE の移し先。値は呼び先のスキル名を持たない（INV-3(a)）。framer_only は flow の波でしか直せない符号、either は旧は裁定の台帳でも直せた符号で、新は常に flow の波へ回す。
export const FIXERS = Object.freeze({
  FLOW_SHAPE: EITHER, FLOW_BRANCH_OPEN: EITHER, FLOW_DANGLING: EITHER, FLOW_DEADEND: EITHER, FLOW_UNREACHABLE: EITHER,
  FLOW_NOSOURCE: FRAMER_ONLY, FLOW_SOURCE_SHAPE: EITHER, FLOW_SOURCE_UNKNOWN: EITHER, FLOW_INPUT_QUOTE: FRAMER_ONLY, FLOW_CONSTRAINT_UNKNOWN: EITHER, FLOW_EFFECT_MISSING: EITHER,
  FLOW_DESTRUCTIVE_UNCONSTRAINED: FRAMER_ONLY, FLOW_HISTORY: EITHER, FLOW_REFLECT_LEFT: FRAMER_ONLY, FLOW_CASE_NOSOURCE: FRAMER_ONLY, FLOW_NO_TABLE: EITHER,
  FLOW_INPUT_FROM: EITHER, FLOW_FAIL_UNHANDLED: EITHER, FLOW_ON_FAIL_AS: EITHER, FLOW_INPUT_ON_FAIL: EITHER, FLOW_OBTAIN_MISSING: EITHER,
  FLOW_INPUT_UNKNOWN: EITHER, FLOW_UNKNOWN_CASE: EITHER, FLOW_CASE_BRANCH: EITHER, FLOW_BRANCH_UNUSED: EITHER,
  FLOW_DT_GAP: EITHER, FLOW_DT_OVERLAP: EITHER, FLOW_DT_VALUE: EITHER, FLOW_DT_SIZE: EITHER, FLOW_SAME_NEXT: EITHER,
})
// 表に無い符号は unknown。呼ぶ側（check）が needs_input（unknown_code）で止める。
export const routeOf = (code) => (Object.hasOwn(FIXERS, code) ? FIXERS[code] : 'unknown')

const AT = '工程の流れ（flow）'
const FLOW_FILE = 'FLOW（flow.json）'

// 検査落ちの後の停止。表に無い符号は直しの回数によらず止め、無ければ直しの回数が上限を超えたときに止める。止めないなら null。
export function stopOf(codes, rework, findings) {
  const unknown = Object.keys(codes).filter((c) => routeOf(c) === 'unknown')
  if (unknown.length) return { stop: 'needs_input', reasons: [`符号の行き先の表に無い符号: ${unknown.join(', ')}（${CAUSES.unknown_code.next}）`], cause: 'unknown_code' }
  if (rework > MAX_CHECK_REWORK) return { stop: 'needs_input', reasons: [`flow の検査が ${MAX_CHECK_REWORK} 回の直しでも通らない（${findings} 件。${CAUSES.check_rework.next}）`], cause: 'check_rework' }
  return null
}
export const FLOW_TEXT = {
  FLOW_SHAPE: (key, detail) => ({ id: `ST-FLOW-SHAPE-${key}`, location: AT, quote: key, issue: `工程の流れの形が契約に合わない（${detail}）。流れは各項目を当てる軸であり、形が崩れていると閉じているかを判定できない。`, fix: `${FLOW_FILE} の形を契約（SKILL.md「出力」）に直す。型の外の欄は持たず、持てない欄は欄ごと消す（null は送らない）。` }),
  FLOW_BRANCH_OPEN: (id, value) => ({ id: `ST-FLOW-BRANCH-OPEN-${id}-${value}`, location: AT, quote: `${id}: ${value}`, issue: `判断 ${id} の値「${value}」に行き先が無い。行き先の無い値は、誰も振る舞いを決めていない枝になる。`, fix: `値「${value}」の行き先の要素を flow に描く。その値が起こりえないなら branches から外し、外せる根拠を closure に書く。` }),
  FLOW_DANGLING: (from, to) => ({ id: `ST-FLOW-DANGLING-${from}-${to}`, location: AT, quote: `${from} → ${to}`, issue: `流れの要素 ${from} の行き先 ${to} が flow の要素一覧に無い。`, fix: `${to} を要素として描くか、行き先を実在する要素に直す。` }),
  FLOW_UNREACHABLE: (id) => ({ id: `ST-FLOW-UNREACHABLE-${id}`, location: AT, quote: id, issue: `流れの要素 ${id} へ、どの入力からも辿り着けない。辿り着けない工程は、描いてあっても実行されない。`, fix: `${id} へ入る辺を描くか、実行されないなら要素ごと外す。` }),
  FLOW_DEADEND: (id) => ({ id: `ST-FLOW-DEADEND-${id}`, location: AT, quote: id, issue: `流れの要素 ${id} は出力ではないのに行き先が無い。中断点の後の戻り先や終わり方が決まっていない。`, fix: `${id} の次の要素（戻り先・終了）を描くか、流れの終わりなら type を output にする。` }),
  FLOW_NOSOURCE: (id) => ({ id: `ST-FLOW-NOSOURCE-${id}`, location: AT, quote: id, issue: `流れの要素 ${id} に出典（source）が無い。flow は項目を当てる原本になるので、出典の無い要素は根拠の無い記述のまま文書に流れ込む。`, fix: String(id).endsWith('.on_fail') ? `${id} に { input } か { decision } の出典を付ける。根拠が入力にも決定にも無いなら、on_fail ごと外す。` : `${id} に { input } / { decision } / { open } の出典を 1 つ付ける。根拠が無いなら、未決（open）として起票してその ID を出典にする。` }),
  FLOW_SOURCE_SHAPE: (id) => ({ id: `ST-FLOW-SOURCE-SHAPE-${id}`, location: AT, quote: id, issue: `流れの要素 ${id} の source が { input } / { decision } / { open } のどれか 1 つの形になっていない。形が決まらないと、出典が実在するかを照合できない。`, fix: String(id).endsWith('.on_fail') ? `${id} の source を { input } か { decision } のどれか 1 つの形にする（on_fail は { open } を受けない）。` : `${id} の source を { input } / { decision } / { open } のどれか 1 つの形にする。` }),
  FLOW_SOURCE_UNKNOWN: (id, kind, ref) => ({ id: `ST-FLOW-SOURCE-UNKNOWN-${id}-${ref}`, location: AT, quote: `${id}: ${ref}`, issue: `流れの要素 ${id} が出典に挙げた ${ref} が${kind === 'decision' ? '決定の記録に' : '未決の記録に'}無い。実在しない出典は、出典が無いのと同じである。`, fix: `${ref} を実在する ID に直すか、出典を付け直す。` }),
  FLOW_INPUT_QUOTE: (id, quote) => ({ id: `ST-FLOW-INPUT-QUOTE-${id}-${quote}`, location: AT, quote: `${id}: ${quote}`, issue: `流れの要素 ${id} の { input } の引用「${quote}」が、依頼文にも渡した文書にも goal の決定・引用にも逐語で無い。誰も言っていないことが、依頼者の要求として文書に入る。`, fix: '引用を逐語に直す。原文に無ければ、根拠になる決定の { decision } か、未決に起票した { open } に差し替える。on_fail の出典は { open } を受けないので、根拠になる決定も無ければ on_fail を外し、直後の判断の inputs の unknown で失敗を受け、その case の出典を { open } にする。' }),
  FLOW_CONSTRAINT_UNKNOWN: (id, ref) => ({ id: `ST-FLOW-CONSTRAINT-UNKNOWN-${id}-${ref}`, location: AT, quote: `${id}: ${ref}`, issue: `流れの要素 ${id} の constraints が挙げた ${ref} が決定の記録にも、kind が invariant の未決にも無い。無い決定とは組にならず、矛盾が見つからない。`, fix: `${ref} を実在する決定か kind が invariant の O- の ID に直すか外す。` }),
  FLOW_EFFECT_MISSING: (id, value) => ({ id: `ST-FLOW-EFFECT-MISSING-${id}`, location: AT, quote: `${id}: ${value}`, issue: `工程 ${id} の effect が ${EFFECT.join(' / ')} のどれでもない。何を失いうるかを宣言しない工程は、名前が「削除」でない破壊的な操作（reset など）を不変条件と組にできない。`, fix: `${id} に effect を付ける。ref・作業ツリー・未反映の変更・外部の状態のどれかを戻せない形で変えるなら destructive にする。` }),
  FLOW_DESTRUCTIVE_UNCONSTRAINED: (id) => ({ id: `ST-FLOW-DESTRUCTIVE-UNCONSTRAINED-${id}`, location: AT, quote: id, issue: `破壊的な工程 ${id} の constraints に、kind が invariant の決定も未決も無い。何を失ってはならないかと組にならず、破壊の範囲の論点が初稿の後まで見つからない。`, fix: `${id} の constraints に、その工程を縛る kind が invariant の決定を挙げる。無ければ flow の open に kind が invariant の O-F を足して挙げる。` }),
  FLOW_HISTORY: (where, mark) => ({ id: `ST-FLOW-HISTORY-${where}`, location: AT, quote: `${where}: ${mark}`, issue: `流れの ${where} に経緯の印「${mark}」がある。経緯が混ざると、どれが現行の値か読み手が区別できない。`, fix: `${where} を現行の値だけに書き直す。判断の記録は決定の記録と commit に置く。` }),
  FLOW_REFLECT_LEFT: (id, what, ref) => ({ id: `ST-FLOW-REFLECT-LEFT-${id}-${ref}`, location: AT, quote: `${id}: ${what} ${ref}`, issue: `流れの要素 ${id} に、裁定が決めた内容が写っていない（${what}: ${ref}）。写さずに閉じると、決まったことが「未決」や不合格の版のまま文書に届き、次の再計数も digest が一致して起きない。`, fix: `reflect の該当行（SKILL.md「手順」・flow-framer の「reflect の各行の直し方」）に従って ${id} を直す。裁定の中身は変えない。` }),
  FLOW_CASE_NOSOURCE: (id, no) => ({ id: `ST-FLOW-CASE-NOSOURCE-${id}-${no}`, location: AT, quote: `${id}: case ${no}`, issue: `判断 ${id} の ${no} 件目の case に、{ input } / { decision } / { open } の形の出典が無い。出典の無いマスは推測で埋めたものであり、grounding は flow を根拠と認めるので、そのまま要求文になる。`, fix: 'case に source を付ける。根拠から決まらないマスは open に起票し、その ID を出典にする。' }),
  FLOW_NO_TABLE: (id) => ({ id: `ST-FLOW-NO-TABLE-${id}`, location: AT, quote: id, issue: `判断 ${id} に入力（inputs: name・values・from）か case（cases）が無い。入力の値の組み合わせが無いと、欠けたマスも重なったマスも検査できない。`, fix: `${id} の入力の変数と取りうる値を inputs に閉じて書き、値の組み合わせごとの枝を cases に書く。` }),
  FLOW_INPUT_FROM: (id, name, from) => ({ id: `ST-FLOW-INPUT-FROM-${id}-${name}`, location: AT, quote: `${id}: ${name} ← ${from || '無し'}`, issue: `判断 ${id} の入力「${name}」の from（${from || '無し'}）が flow の要素に無い。値を作る上流が分からないと、その値の集合が閉じているかを確かめられない。`, fix: 'from に、その値を作る上流の要素の ID を書く。' }),
  FLOW_FAIL_UNHANDLED: (id, both) => ({ id: `ST-FLOW-FAIL-UNHANDLED-${id}`, location: AT, quote: id, issue: `may_fail の要素 ${id} の失敗が値になる場所が 1 つに決まらない。場所が無ければ得られないときの行き先を誰も決めず、2 つあれば扱いが食い違う（${both ? '2 つある' : '無い'}）。`, fix: `次のどちらか 1 つだけにする。(a) ${id} の next を 1 つの判断だけにし、その判断の inputs に from が ${id} で unknown を持つ入力を置く。(b) ${id} に on_fail: { as: 値が得られないときに下流へ渡す値, source: { input } か { decision } } を書く。要求文書だけの run で、その失敗の扱いに依頼者側の発生源が無いなら、両方を外す（SKILL.md「要求文書だけの run」）。` }),
  FLOW_ON_FAIL_AS: (id) => ({ id: `ST-FLOW-ON-FAIL-AS-${id}`, location: AT, quote: id, issue: `要素 ${id} の on_fail に as（値が得られないときに下流へ渡す値）が無いか空である。渡す値が無いと、得られないときのマスがどの表にも無い。`, fix: `on_fail を { as: 空でない値, source: { input } か { decision } } にする。on_fail で扱わないなら欄ごと外す。` }),
  FLOW_INPUT_ON_FAIL: (id, name, as) => ({ id: `ST-FLOW-INPUT-ON-FAIL-${id}-${name}`, location: AT, quote: `${id}: ${name} ← ${as}`, issue: `判断 ${id} の入力「${name}」の from は on_fail で失敗を扱う要素なのに、values に on_fail.as「${as}」が無い。得られないときに渡る値のマスが表に無い。`, fix: `values に「${as}」を足し、そのマスの case を出典付きで書く。` }),
  FLOW_OBTAIN_MISSING: (id, value) => ({ id: `ST-FLOW-OBTAIN-MISSING-${id}`, location: AT, quote: `${id}: ${value}`, issue: `判断の入力の from に挙がる要素 ${id} の obtain が ${OBTAIN.join(' / ')} のどれでもない。値が得られないことがあるかを宣言しないと、「得られない」値の欠けが判定表の検査に乗らない。`, fix: `${id} が input か step なら obtain を付ける。output なら、from をその値を作る上流の要素に直す。` }),
  FLOW_INPUT_UNKNOWN: (id, name, unknown) => ({ id: `ST-FLOW-INPUT-UNKNOWN-${id}-${name}`, location: AT, quote: `${id}: ${name} unknown=${unknown}`, issue: `判断 ${id} の入力「${name}」の from は直後の成否の判断で失敗を扱う may_fail の要素で、${id} はその判断自身か失敗の枝の先にあるのに、unknown が values の 1 つを指していない。値が得られないときのマスが表に無く、誰も行き先を決めない。`, fix: 'unknown に、値が得られないときに当たる values の値を書く（無ければ values に足す）。そのマスの case を出典付きで書く。' }),
  FLOW_UNKNOWN_CASE: (id, name, combo, value) => ({ id: `ST-FLOW-UNKNOWN-CASE-${id}-${name}-${combo}`, location: AT, quote: `${id}: ${combo}`, issue: `判断 ${id} の入力「${name}」が得られないときの組み合わせ「${combo}」を、その値を明示した case が受けていない（上記以外か * に任せている）。得られないときの行き先を誰も選ばない。`, fix: `when の「${name}」に「${value}」そのものを書いた case を、出典付きで足す。` }),
  FLOW_CASE_BRANCH: (id, no, branch) => ({ id: `ST-FLOW-CASE-BRANCH-${id}-${no}`, location: AT, quote: `${id}: case ${no} → ${branch}`, issue: `判断 ${id} の ${no} 件目の case の branch「${branch}」が branches の value に無い。そのマスの行き先が決まらない。`, fix: 'branch を branches の value のどれかにするか、branches に枝を足す。' }),
  FLOW_BRANCH_UNUSED: (id, value) => ({ id: `ST-FLOW-BRANCH-UNUSED-${id}-${value}`, location: AT, quote: `${id}: ${value}`, issue: `判断 ${id} の枝「${value}」を選ぶ case が無い。どの入力の組み合わせからも通らない枝は、行き先の検査を通っても意味を持たない。`, fix: 'その枝を選ぶ case を書くか、枝を消す。' }),
  FLOW_DT_GAP: (id, combo) => ({ id: `ST-FLOW-DT-GAP-${id}-${combo}`, location: AT, quote: `${id}: ${combo}`, issue: `判断 ${id} の入力の組み合わせ「${combo}」に当たる case が無い（上記以外の case も無い）。そのマスの行き先が決まらない。`, fix: 'その組み合わせの case を出典付きで足す。' }),
  FLOW_DT_OVERLAP: (id, combo, a, b) => ({ id: `ST-FLOW-DT-OVERLAP-${id}-${combo}`, location: AT, quote: `${id}: ${combo}`, issue: `判断 ${id} の ${a} 件目と ${b} 件目の case が、同じ組み合わせ「${combo}」に当たり、枝が違う。どちらを採るか決まらない。`, fix: '値を分けて、1 つの組み合わせが 1 つの case にだけ当たるようにする。' }),
  FLOW_DT_VALUE: (id, name, value) => ({ id: `ST-FLOW-DT-VALUE-${id}-${name}-${value}`, location: AT, quote: `${id}: ${name}=${value}`, issue: `判断 ${id} の case の「${name}」の値「${value}」が、inputs に宣言した入力と値に無い（書かれていない入力も含む）。宣言の外の値と書き漏らした入力は、網羅の検査に乗らない。`, fix: 'when には inputs のすべての name を書き、値は宣言した値か * にする。' }),
  FLOW_DT_SIZE: (id, n) => ({ id: `ST-FLOW-DT-SIZE-${id}`, location: AT, quote: `${id}: ${n} 通り`, issue: `判断 ${id} の入力の組み合わせが ${n} 通りあり、網羅を検査できない。`, fix: '判断を、入力の少ない複数の判断に分ける。' }),
  FLOW_SAME_NEXT: (id, next) => ({ id: `ST-FLOW-SAME-NEXT-${id}`, location: AT, quote: `${id} → ${next}`, issue: `判断 ${id} の枝がすべて ${next} へ行き、下流のどの判断も ${id} を inputs の from に挙げていない。値で何も変わらない判断は、分類を潰したまま閉包の検査を通る。`, fix: `${id} の値を使う下流の判断の inputs に from: ${id} を書くか、値ごとに行き先を分ける。値で何も変わらないなら判断ではなく工程にする。` }),
}
// 生成者の自己点検（止める規則ではなく通知）。findings・codes・stop には混ぜない。
export const LINT_TEXT = {
  LINT_OBTAIN_UNGROUNDED: (id, effect) => ({ id: `LINT-OBTAIN-UNGROUNDED-${id}`, location: AT, quote: `${id}: ${effect}`, issue: `実効のある工程 ${id}（${effect}）の obtain が always なのに、その根拠（obtain_source）が無い。常に得られるという主張が、根拠の無いまま検証に届く。`, fix: `${id} に obtain_source（{ input } か { decision }）を付ける。根拠が無いなら obtain を may_fail にして、失敗の扱いを描く。` }),
  LINT_GROUNDS_SHAPE: (where) => ({ id: `LINT-GROUNDS-SHAPE-${where}`, location: AT, quote: where, issue: `${where} が { input } か { decision } のどれか 1 つの形になっていない（根拠に { open } は使えない）。`, fix: `${where} を { input } か { decision } の 1 つにする。` }),
  LINT_GROUNDS_UNKNOWN: (where, ref) => ({ id: `LINT-GROUNDS-UNKNOWN-${where}-${ref}`, location: AT, quote: `${where}: ${ref}`, issue: `${where} が根拠に挙げた ${ref} が決定の記録に無いか、覆されている。`, fix: `${ref} を実在し、覆されていない決定の ID に直す。` }),
}

// ---------------- 検査の本体（旧 flowGraphCompact・flowSourceCompact・flowTableCompact・flowLintCompact・flowHistoryCompact の写し） ----------------

const constraintsOf = (el) => [...new Set(arr(el.constraints).map((x) => String(x).trim()).filter(Boolean))]
const isElse = (c) => Boolean(c && c.else === true)
const whenMap = (c) => Object.fromEntries(arr(c && c.when).filter((p) => p && typeof p === 'object').map((p) => [String(p.name), String(p.value)]))

// 型ごとの持てない欄（旧は put の拒否 fieldRejects。全体を書き直す形では put が無いので、静的な検査で受ける）。
const NEVER = {
  input: ['branches', 'inputs', 'cases', 'effect'],
  step: ['branches', 'inputs', 'cases'],
  decision: ['next', 'effect', 'obtain', 'on_fail', 'obtain_source'],
  output: ['branches', 'inputs', 'cases', 'effect', 'obtain', 'on_fail', 'obtain_source'],
}

function graph(flow) {
  const out = []
  const shape = (key, detail) => out.push({ c: 'FLOW_SHAPE', d: 'flow', a: [key, detail] })
  if (!flow || typeof flow !== 'object' || !Array.isArray(flow.elements)) {
    shape('elements', 'elements が配列ではない')
    return out
  }
  const kindNames = new Set()
  for (const k of arr(flow.kinds)) {
    if (!k || !k.name || !String(k.definition || '').trim()) shape(`kind-${(k && k.name) || '?'}`, '種類に name と definition が揃っていない')
    else kindNames.add(k.name)
  }
  if (!kindNames.size) shape('kinds', '要素の種類（kinds）が 1 つも定義されていない')
  if (!String(flow.closure || '').trim()) shape('closure', '一覧の外に要素が無いと言える根拠（closure）が無い')
  const byId = new Map()
  const noId = flow.elements.filter((e) => !e || !e.id).length
  if (noId) shape('id', `id の無い要素が ${noId} 件ある`)
  for (const el of flow.elements.filter((x) => x && x.id)) {
    if (byId.has(el.id)) shape(`dup-${el.id}`, `要素 ID ${el.id} が重複している`)
    byId.set(el.id, el)
    if (!FLOW_TYPES.includes(el.type)) shape(`type-${el.id}`, `${el.id} の type が ${FLOW_TYPES.join(' / ')} のいずれでもない`)
    if (!kindNames.has(el.kind)) shape(`kind-of-${el.id}`, `${el.id} の kind が kinds に定義されていない`)
    const branches = arr(el.branches)
    if (el.type === 'decision' && branches.length < 2) shape(`branches-${el.id}`, `判断 ${el.id} の値が 2 つ未満`)
    if (el.type !== 'decision' && branches.length) shape(`branches-${el.id}`, `判断でない ${el.id} が branches を持つ`)
    for (const k of NEVER[el.type] || []) if (el[k] !== undefined) shape(`never-${el.id}-${k}`, `${el.type} の ${el.id} は ${k} を持てない`)
    if (['input', 'step'].includes(el.type) && el.obtain !== 'may_fail' && el.on_fail !== undefined) shape(`never-${el.id}-on_fail`, `${el.id} は may_fail でないので on_fail を持てない`)
    if (el.obtain !== 'always' && el.obtain_source !== undefined && !NEVER[el.type]?.includes('obtain_source')) shape(`never-${el.id}-obtain_source`, `${el.id} は always でないので obtain_source を持てない`)
  }
  const types = new Set([...byId.values()].map((e) => e.type))
  if (!types.has('input')) shape('no-input', '入力（type: input）が無い')
  if (!types.has('output')) shape('no-output', '出力（type: output）が無い')
  const nextOf = new Map()
  for (const el of byId.values()) {
    const targets = [...arr(el.next)]
    for (const b of el.type === 'decision' ? arr(el.branches) : []) {
      if (!b || !b.next) out.push({ c: 'FLOW_BRANCH_OPEN', d: 'flow', a: [el.id, String((b && b.value) || '?')] })
      else targets.push(b.next)
    }
    for (const to of targets) if (!byId.has(to)) out.push({ c: 'FLOW_DANGLING', d: 'flow', a: [el.id, to] })
    nextOf.set(el.id, targets.filter((to) => byId.has(to)))
    if (el.type !== 'output' && el.type !== 'decision' && !targets.length) out.push({ c: 'FLOW_DEADEND', d: 'flow', a: [el.id] })
  }
  const seen = new Set()
  const queue = [...byId.values()].filter((e) => e.type === 'input').map((e) => e.id)
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    queue.push(...(nextOf.get(id) || []))
  }
  if (types.has('input')) for (const id of byId.keys()) if (!seen.has(id)) out.push({ c: 'FLOW_UNREACHABLE', d: 'flow', a: [id] })
  return out
}

// 出典の欄の値を並びにし、1 つの出典が持つ種類（空でない欄）を数える。source・lint の根拠・反映の参照の 3 つがこの 2 つを使う（種類の数え方を揃える）。
const SOURCE_KINDS = ['input', 'decision', 'open']
const sourcesOf = (src) => (Array.isArray(src) ? src : src ? [src] : [])
const kindsOf = (s) => (s && typeof s === 'object' && !Array.isArray(s) ? SOURCE_KINDS.filter((k) => String(s[k] ?? '').trim()) : [])

function source(flow, decisionIds, openIds, inv) {
  const out = []
  const check = (where, src, badShape, allowed = ['input', 'decision', 'open']) => {
    const sources = sourcesOf(src)
    if (!sources.length) return badShape(true)
    for (const s of sources) {
      const kinds = kindsOf(s)
      if (kinds.length !== 1 || !allowed.includes(kinds[0])) {
        badShape(false)
        continue
      }
      const ref = String(s[kinds[0]]).trim()
      if (kinds[0] === 'decision' && !decisionIds.has(ref)) out.push({ c: 'FLOW_SOURCE_UNKNOWN', d: 'flow', a: [where, 'decision', ref] })
      if (kinds[0] === 'open' && !openIds.has(ref)) out.push({ c: 'FLOW_SOURCE_UNKNOWN', d: 'flow', a: [where, 'open', ref] })
    }
  }
  for (const el of listOf(flow, 'elements')) {
    if (!el || !el.id) continue
    check(el.id, el.source, (none) => out.push({ c: none ? 'FLOW_NOSOURCE' : 'FLOW_SOURCE_SHAPE', d: 'flow', a: [el.id] }))
    // obtain_source は任意の欄なので、在るときだけ見る。
    if (el.obtain_source !== undefined) check(`${el.id}.obtain_source`, el.obtain_source, () => out.push({ c: 'FLOW_SOURCE_SHAPE', d: 'flow', a: [`${el.id}.obtain_source`] }))
    // on_fail は settle が差し替えない出典なので、{ open } を受けない。
    if (el.on_fail) check(`${el.id}.on_fail`, el.on_fail.source, (none) => out.push({ c: none ? 'FLOW_NOSOURCE' : 'FLOW_SOURCE_SHAPE', d: 'flow', a: [`${el.id}.on_fail`] }), ['input', 'decision'])
    for (const ref of constraintsOf(el)) if (!decisionIds.has(ref) && !inv.open.has(ref)) out.push({ c: 'FLOW_CONSTRAINT_UNKNOWN', d: 'flow', a: [el.id, ref] })
    if (el.type === 'step' && !EFFECT.includes(el.effect)) out.push({ c: 'FLOW_EFFECT_MISSING', d: 'flow', a: [el.id, String(el.effect ?? '')] })
    const bound = (ref) => inv.live.has(ref) || inv.open.has(ref) || inv.dead.has(ref)
    if (el.type === 'step' && el.effect === 'destructive' && !constraintsOf(el).some(bound)) out.push({ c: 'FLOW_DESTRUCTIVE_UNCONSTRAINED', d: 'flow', a: [el.id] })
    if (el.type !== 'decision' || !Array.isArray(el.cases)) continue
    el.cases.forEach((c, i) => check(`${el.id}.case${i + 1}`, c && c.source, () => out.push({ c: 'FLOW_CASE_NOSOURCE', d: 'flow', a: [el.id, i + 1] })))
  }
  return out
}

// tableFindings: decision の判定表の網羅と一意（旧は文書の判定表と共用。文書の側は draft が持つ）。
function tableFindings(conds, rows, hasElse) {
  const found = []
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
    if (new Set(hit.map((r) => r.res)).size > 1) {
      const a = hit[0]
      const b = hit.find((r) => r.res !== a.res)
      found.push({ kind: 'overlap', combo: comboText(combo), a: a.no, b: b.no })
    }
  }
  return found
}

function failBranches(el, x) {
  const unknowns = arr(el.inputs).filter((i) => i && i.from === x && i.unknown != null && Array.isArray(i.values) && i.values.map(String).includes(String(i.unknown)))
  return new Set(arr(el.cases).filter((c) => c && unknowns.some((i) => Object.hasOwn(whenMap(c), i.name) && whenMap(c)[i.name] === String(i.unknown))).map((c) => String(c.branch)))
}

function table(flow, writesSpec) {
  const out = []
  const els = listOf(flow, 'elements').filter((e) => e && e.id)
  const byId = new Map(els.map((e) => [e.id, e]))
  const nextOf = (el) => [...arr(el.next), ...(el.type === 'decision' ? arr(el.branches).map((b) => b && b.next) : [])].filter((x) => byId.has(x))
  const reach = (starts, stop) => {
    const seen = new Set()
    const queue = starts.filter((x) => byId.has(x) && x !== stop)
    while (queue.length) {
      const id = queue.shift()
      if (seen.has(id)) continue
      seen.add(id)
      queue.push(...nextOf(byId.get(id)).filter((x) => x !== stop))
    }
    return seen
  }
  // 失敗が値になる場所は may_fail の要素ごとに 1 つ: (a) next が 1 つの判断で、それが unknown 付きでこの要素を読む。(b) on_fail.as。
  const handled = new Map()
  for (const el of els.filter((x) => x.type !== 'decision' && x.obtain === 'may_fail')) {
    const next = arr(el.next)
    const d = next.length === 1 ? byId.get(next[0]) : null
    const a = Boolean(d && d.type === 'decision' && arr(d.inputs).some((i) => i && i.from === el.id && i.unknown != null))
    const b = el.on_fail != null
    const as = b && typeof el.on_fail === 'object' && !Array.isArray(el.on_fail) && String(el.on_fail.as ?? '').trim() ? String(el.on_fail.as) : null
    if (b && as === null) out.push({ c: 'FLOW_ON_FAIL_AS', d: 'flow', a: [el.id] })
    if (a === b) {
      if (a || writesSpec) out.push({ c: 'FLOW_FAIL_UNHANDLED', d: 'flow', a: [el.id, a] })
    } else if (b) {
      if (as !== null) handled.set(el.id, { as })
    } else {
      const fails = failBranches(d, el.id)
      handled.set(el.id, { at: new Set([d.id, ...reach(arr(d.branches).filter((x) => x && fails.has(String(x.value))).map((x) => x.next), el.id)]) })
    }
  }
  const usedBy = new Map()
  for (const el of els.filter((x) => x.type === 'decision')) {
    for (const inp of arr(el.inputs)) {
      if (!inp || !inp.from) continue
      if (!usedBy.has(inp.from)) usedBy.set(inp.from, new Set())
      usedBy.get(inp.from).add(el.id)
    }
  }
  for (const el of els.filter((x) => x.type === 'decision')) {
    const inputs = arr(el.inputs)
    const cases = arr(el.cases)
    const branchValues = arr(el.branches).map((b) => b && String(b.value))
    const targets = new Set(arr(el.branches).map((b) => b && b.next))
    if (targets.size === 1 && branchValues.length > 1) {
      const seen = reach(nextOf(el))
      if (![...(usedBy.get(el.id) || [])].some((id) => seen.has(id))) out.push({ c: 'FLOW_SAME_NEXT', d: 'flow', a: [el.id, [...targets][0]] })
    }
    const badInput = inputs.find((i) => !i || !String(i.name || '').trim() || !Array.isArray(i.values) || !i.values.length)
    if (!inputs.length || !cases.length || badInput) {
      out.push({ c: 'FLOW_NO_TABLE', d: 'flow', a: [el.id] })
      continue
    }
    for (const inp of inputs) {
      const from = byId.get(inp.from)
      if (!from) {
        out.push({ c: 'FLOW_INPUT_FROM', d: 'flow', a: [el.id, String(inp.name), String(inp.from ?? '')] })
        continue
      }
      const values = inp.values.map(String)
      if (from.type === 'decision') continue
      if (!OBTAIN.includes(from.obtain)) out.push({ c: 'FLOW_OBTAIN_MISSING', d: 'flow', a: [from.id, String(from.obtain ?? '')] })
      const h = from.obtain === 'may_fail' && handled.get(from.id)
      if (h && h.as !== undefined && !values.includes(h.as)) out.push({ c: 'FLOW_INPUT_ON_FAIL', d: 'flow', a: [el.id, String(inp.name), h.as] })
      if (h && h.at && h.at.has(el.id) && (inp.unknown == null || !values.includes(String(inp.unknown)))) out.push({ c: 'FLOW_INPUT_UNKNOWN', d: 'flow', a: [el.id, String(inp.name), String(inp.unknown ?? '')] })
    }
    const names = inputs.map((i) => String(i.name))
    const rows = []
    cases.forEach((c, i) => {
      if (!c || !branchValues.includes(String(c.branch))) out.push({ c: 'FLOW_CASE_BRANCH', d: 'flow', a: [el.id, i + 1, String(c && c.branch)] })
      if (isElse(c)) return
      const when = whenMap(c)
      for (const p of arr(c && c.when)) if (p && !names.includes(String(p.name))) out.push({ c: 'FLOW_DT_VALUE', d: 'flow', a: [el.id, String(p.name), String(p.value)] })
      rows.push({ no: i + 1, vals: names.map((n) => (n in when ? when[n] : '（書かれていない）')), res: String(c && c.branch) })
    })
    const chosen = new Set(cases.map((c) => c && String(c.branch)))
    for (const v of branchValues) if (!chosen.has(v)) out.push({ c: 'FLOW_BRANCH_UNUSED', d: 'flow', a: [el.id, v] })
    const conds = inputs.map((i) => ({ name: String(i.name), values: i.values.map(String) }))
    const found = tableFindings(conds, rows, cases.some(isElse))
    for (const f of found) {
      if (f.kind === 'value') out.push({ c: 'FLOW_DT_VALUE', d: 'flow', a: [el.id, f.name, f.value] })
      if (f.kind === 'too_many') out.push({ c: 'FLOW_DT_SIZE', d: 'flow', a: [el.id, f.total] })
      if (f.kind === 'gap') out.push({ c: 'FLOW_DT_GAP', d: 'flow', a: [el.id, f.combo] })
      if (f.kind === 'overlap') out.push({ c: 'FLOW_DT_OVERLAP', d: 'flow', a: [el.id, f.combo, f.a, f.b] })
    }
    if (found.some((f) => f.kind === 'too_many')) continue
    // 得られないときの値（unknown と on_fail.as）のマスは、その値を when に書いた case だけが受ける。
    const gaps = new Set(found.filter((f) => f.kind === 'gap').map((f) => f.combo))
    inputs.forEach((inp, at) => {
      const h = handled.get(inp.from)
      for (const v of new Set([inp.unknown, h && h.as].filter((x) => x != null).map(String))) {
        if (!inp.values.map(String).includes(v)) continue
        const only = conds.map((c, ci) => (ci === at ? { ...c, values: [v] } : c))
        const explicit = rows.filter((r) => r.vals[at] === v)
        for (const f of tableFindings(only, explicit, false)) if (f.kind === 'gap' && !gaps.has(f.combo)) out.push({ c: 'FLOW_UNKNOWN_CASE', d: 'flow', a: [el.id, String(inp.name), f.combo, v] })
      }
    })
  }
  return out
}

function lintFindings(flow, scope, decisionIds, superseded) {
  const out = []
  const grounded = (where, src) => {
    const sources = sourcesOf(src)
    for (const s of sources) {
      const kinds = kindsOf(s)
      if (kinds.length !== 1 || kinds[0] === 'open') {
        out.push({ c: 'LINT_GROUNDS_SHAPE', d: 'flow', a: [where] })
        continue
      }
      const ref = String(s[kinds[0]]).trim()
      if (kinds[0] === 'decision' && (!decisionIds.has(ref) || superseded.has(ref))) out.push({ c: 'LINT_GROUNDS_UNKNOWN', d: 'flow', a: [where, ref] })
    }
    return sources.length > 0
  }
  for (const el of listOf(flow, 'elements')) {
    if (!el || !el.id || el.type !== 'step' || !scope.has(el.id) || !EFFECT.includes(el.effect) || el.effect === 'read') continue
    if (el.obtain === 'always' && !grounded(`${el.id}.obtain_source`, el.obtain_source)) out.push({ c: 'LINT_OBTAIN_UNGROUNDED', d: 'flow', a: [el.id, el.effect] })
  }
  return out
}

// 経緯の印は flow の欄（closure・要素の label・種類の definition）だけで拾う。
function history(flow) {
  const out = []
  const scan = (where, text) => {
    for (const re of HISTORY_MARKS) {
      const m = re.exec(String(text ?? ''))
      if (m) {
        out.push({ c: 'FLOW_HISTORY', d: 'flow', a: [where, m[0]] })
        return
      }
    }
  }
  scan('closure', flow && flow.closure)
  for (const el of listOf(flow, 'elements')) if (el && el.id) scan(`${el.id}.label`, el.label)
  for (const k of listOf(flow, 'kinds')) if (k && k.name) scan(`${k.name}.definition`, k.definition)
  return out
}

function group(list) {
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

function expand(grouped, texts) {
  const out = []
  const codes = {}
  for (const g of grouped) {
    const t = texts[g.c]
    for (const args of g.a) {
      const x = t ? t(...args) : { id: `UNKNOWN-${g.c}`, location: AT, quote: String(args[0]), issue: `符号 ${g.c} の文面が表に無い`, fix: '符号の文面の表を直す' }
      out.push({ code: g.c, id: x.id, location: x.location, quote: x.quote, issue: x.issue, fix: x.fix })
      codes[g.c] = [...(codes[g.c] || []), String(args[0])]
    }
  }
  return { list: out, codes }
}

// invariantsOf: 覆された（supersedes）・検証に落ちた不変条件は dead（縛りにならない）。dead を引く要素は stale として settle に直させるので、その間は FLOW_DESTRUCTIVE_UNCONSTRAINED にしない。
export function invariantsOf({ decisions = [], resolutions = [], open = [], failed = [] }) {
  const superseded = new Set(arr(resolutions).flatMap((r) => (r && r.supersedes != null ? [].concat(r.supersedes) : [])).map((x) => String(x).trim()).filter(Boolean))
  const dead = new Set([...superseded, ...arr(failed).map(String)])
  const kinds = [...arr(decisions), ...arr(resolutions)].filter((x) => x && x.id && x.kind === 'invariant').map((x) => String(x.id))
  return {
    live: new Set(kinds.filter((id) => !dead.has(id))),
    dead: new Set(kinds.filter((id) => dead.has(id))),
    open: new Set(arr(open).filter((x) => x && x.id && x.kind === 'invariant').map((x) => String(x.id))),
  }
}

// checkFlow: flowFramer の結果（flow = { kinds, closure, elements, open }）を静的に数える。前段の決定と未決の ID・不変条件・要求文書だけの run かは引数で受ける（台帳を読まない）。
// 戻り: findings（展開した指摘）・codes（符号 → 要素の ID）・lint・lintCodes。lint は通知で、findings・codes に混ぜない。
// inputs は { input } の引用の照合元の文。渡されたときだけ照らす。
// scope は lint を見る要素（今の版に合格の無い要素）。既定は全要素（検証の記録が無いとき）。検証の記録がある run では lintScope が検証に通った要素を外す。
export function checkFlow({ flow, triageOpen = [], decisionIds = [], inv, writesSpec = true, scope, lint = false, superseded = new Set(), inputs }) {
  const own = listOf(flow, 'open').filter((x) => x && x.id)
  const openIds = new Set([...arr(triageOpen).map(String), ...own.map((x) => String(x.id))])
  const dec = new Set([...decisionIds].map(String))
  const base = inv || { live: new Set(), dead: new Set(), open: new Set() }
  const invs = { live: base.live, dead: base.dead, open: new Set([...base.open, ...own.filter((x) => x.kind === 'invariant').map((x) => String(x.id))]) }
  const grouped = group([...graph(flow), ...source(flow, dec, openIds, invs), ...(inputs ? inputQuotes(flow, inputs) : []), ...table(flow, writesSpec), ...history(flow)])
  const checked = expand(grouped, FLOW_TEXT)
  const ids = new Set(listOf(flow, 'elements').filter((e) => e && e.id).map((e) => e.id))
  const linted = expand(lint ? group(lintFindings(flow, scope || ids, dec, superseded)) : [], LINT_TEXT)
  return { findings: checked.list, codes: checked.codes, lint: linted.list, lintCodes: linted.codes }
}

// 書き換えた要素の検出（設計文書「settle の周」の 4）: 書く前後の flow の要素ごとの digest の比較（静的）。after にあって、before に無いか digest が違う要素の ID。
export const elementDigests = (flow) => Object.fromEntries(listOf(flow, 'elements').filter((e) => e && e.id).map((e) => [String(e.id), sha256(canonicalJson(e))]))
export function rewrittenIds(before, after) {
  const b = elementDigests(before)
  const a = elementDigests(after)
  return Object.keys(a).filter((id) => b[id] !== a[id]).sort()
}

// ---------------- settle の契約を読んだ結果（flow は settle の scripts を import せず、契約のファイルを読んだ値だけを受ける） ----------------

// 使える裁定: 検証に通った（SETTLE_STATUS.items の resolution が verified）うち、値を決めたもの（下）で、覆されていないもの。覆す側（supersedes）は検証に通った裁定だけが持てる。
// dead: 覆された決定・裁定の ID と、検証に落ちた決定の ID（不変条件が縛りにならない）。
export function usableOf({ resolutions = [], items = [] }) {
  const ok = new Set(arr(items).filter((i) => i && i.kind === 'resolution' && i.state === 'verified').map((i) => String(i.id)))
  // 回答待ちの問い（answer の無い question）と保持規則（hold）は、検証に通っても値を決めていない。出典にも、未決を閉じるものにも、覆す側にもしない
  // （決まっていない値が決まった顔で flow に入る。旧 flow-framer の「回答待ちの問いや保持規則を出典にすると…」、旧 prd-spec.js の「回答待ちの問いでも保持規則でもない」と同じ線）。
  const verified = arr(resolutions).filter((r) => r && ok.has(String(r.id)) && r.ruling !== 'hold' && !(r.ruling === 'question' && r.answer === undefined))
  const superseded = new Set(verified.flatMap((r) => arr(r.supersedes)).map(String))
  const failed = arr(items).filter((i) => i && i.kind === 'decision' && i.state === 'failed').map((i) => String(i.id))
  return { verified, usable: verified.filter((r) => !superseded.has(String(r.id))), superseded, failed, dead: new Set([...superseded, ...failed]) }
}

// lint の範囲: 検証に通った要素を外す。外すのは、検証した版（item.digest）が今検査している版の要素と同じものだけ。
// flow が書き換えた要素は、settle が同期するまで item が古い digest を持つので、範囲に戻る。
export function lintScope(flow, items = []) {
  const now = elementDigests(flow)
  const passed = new Set(arr(items).filter((i) => i && i.kind === 'element' && i.state === 'verified' && i.digest === now[String(i.id)]).map((i) => String(i.id)))
  return new Set(Object.keys(now).filter((id) => !passed.has(id)))
}

// 要素が出典として持つ参照（source・obtain_source・on_fail.source・判断の case の source）。where は case なら case の枝。
function refsOf(el) {
  const out = []
  const add = (src, where) => {
    for (const s of sourcesOf(src)) {
      const kinds = kindsOf(s)
      if (kinds.length === 1) out.push({ kind: kinds[0], ref: String(s[kinds[0]]).trim(), where })
    }
  }
  add(el.source, null)
  add(el.obtain_source, null)
  add(el.on_fail && el.on_fail.source, null)
  for (const c of arr(el.cases)) add(c && c.source, c && c.branch !== undefined ? String(c.branch) : '')
  return out
}

const inputQuotes = (flow, inputs) => listOf(flow, 'elements').filter((e) => e && e.id)
  .flatMap((el) => refsOf(el).filter((x) => x.kind === 'input' && !quoteFound(x.ref, inputs)).map((x) => ({ c: 'FLOW_INPUT_QUOTE', d: 'flow', a: [el.id, x.ref] })))

// 裁定の反映が要る箇所の静的な数え上げ（旧 reflection の移し先。旧 doc_check flow の open_only・stale_refs・failed_current に当たる）。
//   rulings は、その箇所を決めた裁定の ID。
//   left: 閉じた未決（検証に通った裁定の about.open）を出典に持つ要素（case なら枝つき）。constraint: 閉じた未決を constraints に持つ要素。
//   stale: 覆された決定・落ちた不変条件を出典か constraints に持つ要素。
//   verdicts: 検証に落ちた要素のうち、使える裁定（about.element）が直し方を決めたもの。redo: 裁定の無い、検証に落ちた要素。
//   answers: 回答を持つ使える裁定（候補で答えた問いと、自由記述の回答を value に当てはめた裁定）のうち、まだ flow に写していないもの（reflected に無い）。組み直し（reframe）の入力。
// 検証に落ちた要素は、落ちた版（item.digest）が今の版と同じものだけ数える（書き換え済みなら、settle が同期するまで待つ）。
export function reflectionOf({ flow, resolutions = [], items = [], reflected = [] }) {
  const u = usableOf({ resolutions, items })
  const closedBy = new Map()
  for (const r of u.usable) if (r.about && r.about.open) closedBy.set(String(r.about.open), [...(closedBy.get(String(r.about.open)) || []), String(r.id)])
  const left = []
  const constraint = []
  const stale = []
  for (const el of listOf(flow, 'elements')) {
    if (!el || !el.id) continue
    for (const { kind, ref, where } of refsOf(el)) {
      if (kind === 'open' && closedBy.has(ref)) left.push({ el: el.id, ...(where === null ? {} : { case: where }), open: ref, rulings: closedBy.get(ref) })
      if (kind === 'decision' && u.dead.has(ref)) stale.push({ el: el.id, ref })
    }
    for (const c of arr(el.constraints).map(String)) {
      if (closedBy.has(c)) constraint.push({ el: el.id, open: c, rulings: closedBy.get(c) })
      if (u.dead.has(c)) stale.push({ el: el.id, ref: c })
    }
  }
  const now = elementDigests(flow)
  const verdicts = []
  const redo = []
  for (const i of arr(items)) {
    if (!i || i.kind !== 'element' || i.state !== 'failed' || i.digest !== now[String(i.id)]) continue
    const rulings = u.usable.filter((r) => r.about && r.about.element === i.id).map((r) => String(r.id))
    if (rulings.length) verdicts.push({ el: String(i.id), rulings })
    else redo.push({ el: String(i.id), reason: i.reason || '' })
  }
  const seen = new Set(arr(reflected).map(String))
  const answers = u.usable.filter((r) => r.answer !== undefined && !seen.has(String(r.id)))
    .map((r) => ({ id: String(r.id), ...Object.fromEntries(['about', 'value', 'question', 'options', 'answer'].filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) }))
  const needed = [left, constraint, stale, verdicts, redo, answers].some((x) => x.length > 0)
  return { left, constraint, stale, verdicts, redo, answers, needed }
}

// 波が閉じる条件: reflectionOf の行のうち、写し直す要素に関わるもの（answers は組み直しの入力で、写したかは reflected が持つ）を指摘にする。
// checkFlow は閉じた未決が残る出典も、覆された決定の出典も数えない（未決・決定は実在する）ので、写さずに返す版を閉じてしまう。ここで数える。
export function reflectFindings(r) {
  const out = []
  for (const x of r.left) out.push({ c: 'FLOW_REFLECT_LEFT', d: 'flow', a: [x.el, '閉じた未決', x.open] })
  for (const x of r.constraint) out.push({ c: 'FLOW_REFLECT_LEFT', d: 'flow', a: [x.el, '閉じた未決（constraints）', x.open] })
  for (const x of r.stale) out.push({ c: 'FLOW_REFLECT_LEFT', d: 'flow', a: [x.el, '覆された・落ちた決定', x.ref] })
  for (const x of r.verdicts) out.push({ c: 'FLOW_REFLECT_LEFT', d: 'flow', a: [x.el, '検証に落ちた要素の裁定', x.rulings.join('+')] })
  for (const x of r.redo) out.push({ c: 'FLOW_REFLECT_LEFT', d: 'flow', a: [x.el, '検証に落ちた要素', 'redo'] })
  return expand(group(out), FLOW_TEXT)
}
