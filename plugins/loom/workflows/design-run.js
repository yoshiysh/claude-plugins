export const meta = {
  name: 'design-run',
  description: 'design の波を流す',
  whenToUse: 'design から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'arch', detail: '方式設計の役が単位分割・境界の約束・写し・phase・入力読了申告を提出する' },
    { title: 'spec', detail: '詳細設計の役が文脈に収まる分の単位の詳細設計を提出する' },
  ],
  limits: { maxAgents: 20, concurrency: 3, timeoutMs: 7200000, agentTimeoutMs: 3600000, maxOutputBytes: 4000000 },
}

// <checks> ここから </checks> までは CLI（design-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
const LIMITS = { maxAgents: 20, concurrency: 3, timeoutMs: 7200000, agentTimeoutMs: 3600000, maxOutputBytes: 4000000 }
// <ledger-checks>
// 引用の照合と層の名前。ledger/scripts/canon.mjs の <ledger-checks> 区間が正本。
const QUOTE_MIN = 12
const isStr = (s) => typeof s === 'string' && s.trim().length > 0
const arr = (a) => (Array.isArray(a) ? a : [])
// 値を key の順に並べた JSON の文にする（同一性の hash の元）。
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v))
// 行番号は外して照らす（「N| 」の形と、Read の「   N\t」の形）。
const stripNums = (s) => String(s ?? '').replace(/(^|\n)[ \t]*\d+(\| ?|\t)/g, '$1')
const norm = (s) => stripNums(s).replace(/\s+/g, ' ').trim()
// 短い引用は、本文の全体か、本文の空でない 1 行の全体を引くときだけ受け付ける。
const wholeLine = (n, text) => String(text).split('\n').some((l) => l.trim() && norm(l) === n)
// 行ごとに code fence の中か（開きと閉じの行を含む）。閉じは開きと同じ文字で開き以上の長さの行だけ。閉じない fence は終わりまで。
// 資産の切り方と見出しだけの引用の判定が同じ式を使う。
function fenceMask(lines) {
  const out = []
  let open = null
  for (const l of lines) {
    if (open) {
      out.push(true)
      const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l)
      if (c && c[1][0] === open[0] && c[1].length >= open.length) open = null
      continue
    }
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l)
    const opens = !!m && !(m[1][0] === '`' && m[2].includes('`'))
    if (opens) open = m[1]
    out.push(opens)
  }
  return out
}
// 本文を引く役に渡す引用の規則の文（quoteProblem が受け付ける引用を述べる。字数は QUOTE_MIN から作る）。quoteProblem で照らす引用を返す役の prompt だけが埋め込む。
const QUOTE_RULE = `引用は ${QUOTE_MIN} 字以上にする。${QUOTE_MIN} 字未満の短い引用は、本文の全体か、本文の空でない 1 行の全体を引くときだけ受け付ける。見出しの行だけの引用は証拠にならない。結果の中の引用の 1 つでも合わなければ、その提出ごと拒まれる。`
function quoteProblem(q, text) {
  const n = norm(q)
  const body = norm(text)
  if (!n) return '引用が空'
  if (n.length < QUOTE_MIN && n !== body && !wholeLine(n, text)) return `引用が ${QUOTE_MIN} 字未満`
  if (!body.includes(n)) return '引用が本文に逐語で無い'
  const ls = String(text).split('\n')
  const fenced = fenceMask(ls)
  const headings = ls.filter((l, i) => !fenced[i] && /^#{1,6}\s/.test(l)).map((l) => norm(l.replace(/^#{1,6}\s*/, '')))
  if (headings.includes(n.replace(/^#{1,6}\s*/, '')) && n !== body) return '見出しだけの引用は読んだ証拠にならない'
  return null
}
// 原因の 5 つの層（AUDIT_LAYERS）と、戻す先の 4 つの層（ROUTE_LAYERS）。
const AUDIT_LAYERS = ['方針', '要求', '方式設計', '詳細設計', '実装']
const ROUTE_LAYERS = ['目標', '設計', '実装', '進め方']
// 原因の層を、戻す先の層に写す。
const LAYER_MAP = { 方針: '目標', 要求: '目標', 方式設計: '設計', 詳細設計: '設計', 実装: '実装' }
// </ledger-checks>

const MAX_UNIT_PATHS = 3 // 1 単位が持つファイル（成果物・テストそれぞれ）の上限
const ARCH_INVARIANTS = [
  'kind は doc か code',
  `paths は 1〜${MAX_UNIT_PATHS} 件`,
  `code の単位の tests は 1〜${MAX_UNIT_PATHS} 件`,
  'doc の単位は tests と test_uses を持たない',
  '1 つのファイルは 1 つの単位だけが持つ',
  'paths と tests の path は、どれも別の path の祖先（a と a/...）でない',
  '境界の行は、使う単位ごとに扱いを 1 つずつ持つ',
  '全ての単位がちょうど 1 つの phase に入り、phase の依存は閉路を作らない',
  '単位の依存先は、同じ phase か依存する phase にある',
  '単位が 2 つ以上なら、異なる 2 つの方式の案と、選んだ案・負けた基準・却下の理由がある（1 つ以下なら案は無い）',
  '単位の不確かさは段のどれかで、最も低い段以外の単位は何が分からないかを持つ',
]
const ID_SHAPE = { landing: 'L[1-9]\\d*', contract: 'X\\d+', row: 'X\\d+-\\d+', behavior: 'U\\d+S\\d+', accept: 'U\\d+A\\d+', copy: 'C\\d+' }
const isId = (kind, s) => new RegExp(`^${ID_SHAPE[kind]}$`).test(String(s))
const LINK_PATTERN = [ID_SHAPE.row, ID_SHAPE.accept, ID_SHAPE.behavior].join('|')
const VAGUE_WORDS = ['してよい', 'してもよい', 'しても良い', '必要に応じて', '適切に', '場合によっては', 'なるべく', '可能なら', 'できれば']
const MAX_SPEC_LINES = 80
const isRel = (p) => isStr(p) && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === '')

function waves(units) {
  const ids = new Set(units.map((u) => u.id))
  if (units.some((u) => arr(u.depends_on).some((d) => !ids.has(d) || d === u.id))) return null
  const out = []
  const done = new Set()
  while (done.size < units.length) {
    const w = units.filter((u) => !done.has(u.id) && arr(u.depends_on).every((d) => done.has(d))).map((u) => u.id)
    if (!w.length) return null
    w.forEach((id) => done.add(id))
    out.push(w)
  }
  return out
}

// phase（着地の束）。全ての単位がちょうど 1 つに入り、依存は閉路を作らず、単位の依存先は届く phase にある。
// test_uses の持ち主は、既にある逆向きの依存の検査（持ち主が依存の閉包にある）とこの規則から届く phase にあるので、別に照らさない。
function checkLandings(ls, byId) {
  if (!Array.isArray(ls)) return ['landings が配列でない']
  if (!ls.length) return ['landings が 0 件']
  const p = []
  const lids = new Set()
  const home = new Map()
  const deps = new Map()
  for (const l of ls) {
    const lid = l && l.id
    if (!isId('landing', lid)) { p.push(`phase の id が L<数> でない: ${lid}`); continue }
    if (lids.has(lid)) { p.push(`phase の id の重複: ${lid}`); continue }
    lids.add(lid)
    deps.set(lid, arr(l.depends_on))
    if (!isStr(l.purpose)) p.push(`${lid}: purpose が空`)
    if (!arr(l.units).length) p.push(`${lid}: units が 0 件`)
    const seen = new Set()
    for (const u of arr(l.units)) {
      if (!byId.has(u)) p.push(`${lid}: 実在しない単位: ${u}`)
      else if (seen.has(u)) p.push(`${lid}: units に同じ単位が重複している: ${u}`)
      else if (home.has(u)) p.push(`${u} が 2 つの phase に入る: ${home.get(u)} と ${lid}`)
      else home.set(u, lid)
      seen.add(u)
    }
  }
  for (const id of byId.keys()) if (!home.has(id)) p.push(`${id} がどの phase にも入らない`)
  let badDeps = false
  for (const [lid, ds] of deps) for (const d of ds) if (!deps.has(d) || d === lid) { badDeps = true; p.push(`${lid}: depends_on に実在しない phase か自分自身: ${d}`) }
  if (badDeps) return p
  const reach = new Map()
  let cycle = null
  const visit = (lid, path) => {
    if (reach.has(lid)) return reach.get(lid)
    if (path.includes(lid)) { cycle = cycle || [...path.slice(path.indexOf(lid)), lid]; return null }
    const out = new Set([lid])
    for (const d of deps.get(lid)) { const r = visit(d, [...path, lid]); if (!r) return null; r.forEach((x) => out.add(x)) }
    reach.set(lid, out)
    return out
  }
  for (const lid of deps.keys()) visit(lid, [])
  if (cycle) return [...p, `phase の依存に閉路がある: ${cycle.join(' → ')}`]
  for (const u of byId.values()) {
    if (!home.has(u.id)) continue
    const mine = reach.get(home.get(u.id))
    for (const d of arr(u.depends_on)) if (home.has(d) && !mine.has(home.get(d))) p.push(`${u.id}: 依存先 ${d} の phase ${home.get(d)} が、${home.get(u.id)} にも、${home.get(u.id)} が依存する phase にも無い`)
  }
  return p
}

// 方式設計の形。
function checkArch(a, ctx) {
  if (!a || typeof a !== 'object') return ['返り値が無い']
  const p = []
  const units = arr(a.units)
  if (!units.length) p.push('単位が 0 件')
  const ids = new Set()
  const owned = new Map()
  for (const u of units) {
    if (!/^U[1-9]\d*$/.test(String(u && u.id))) { p.push(`単位の id が U<数> でない: ${u && u.id}`); continue }
    if (ids.has(u.id)) p.push(`単位の id の重複: ${u.id}`)
    ids.add(u.id)
    if (!['doc', 'code'].includes(u.kind)) p.push(`${u.id}: kind は doc か code`)
    if (!isStr(u.title) || !isStr(u.responsibility)) p.push(`${u.id}: title か responsibility が空`)
    const ps = arr(u.paths)
    const ts = arr(u.tests)
    if (!ps.length || ps.length > MAX_UNIT_PATHS) p.push(`${u.id}: paths は 1〜${MAX_UNIT_PATHS} 件`)
    if (u.kind === 'code' && (!ts.length || ts.length > MAX_UNIT_PATHS)) p.push(`${u.id}: code の単位の tests は 1〜${MAX_UNIT_PATHS} 件（テストは別の担当が先に書く）`)
    if (u.kind === 'doc' && ts.length) p.push(`${u.id}: doc の単位は tests を持たない`)
    for (const f of [...ps, ...ts]) {
      if (!isRel(f)) p.push(`${u.id}: repo からの相対 path でない: ${f}`)
      else if (owned.has(f)) p.push(`${f} を ${owned.get(f)} と ${u.id} の 2 つが持つ`)
      else owned.set(f, u.id)
    }
    if (!arr(u.covers).length) p.push(`${u.id}: covers が空（どの基準・制約に効くかが無い）`)
    for (const c of arr(u.covers)) if (!ctx.coverIds.includes(c)) p.push(`${u.id}: 実在しない基準・制約: ${c}`)
    const levels = arr(ctx.uncertainty)
    if (!levels.includes(u.uncertainty)) p.push(`${u.id}: uncertainty が ${levels.join('・')} のどれでもない: ${u.uncertainty}`)
    else if (u.uncertainty !== levels[levels.length - 1] && !isStr(u.uncertain_about)) p.push(`${u.id}: uncertainty が ${u.uncertainty} なのに uncertain_about（何が分からないか）が空`)
  }
  p.push(...alternativesProblems(a.alternatives, units.filter((u) => u && ids.has(u.id)).map((u) => u.id)))
  for (const [f, o] of owned) for (const [g, q] of owned) if (g.startsWith(`${f}/`)) p.push(`${o} の ${f} は ${q} の ${g} の祖先（ファイルの下に path を置けない）`)
  if (units.length && !p.length && !waves(units)) p.push('depends_on に循環か実在しない単位がある')
  const byId = new Map(units.filter((u) => u && ids.has(u.id)).map((u) => [u.id, u]))
  const closure = (id) => {
    const out = new Set()
    const stack = [...arr(byId.get(id) && byId.get(id).depends_on)]
    while (stack.length) { const d = stack.pop(); if (out.has(d) || !byId.has(d)) continue; out.add(d); stack.push(...arr(byId.get(d).depends_on)) }
    out.delete(id)
    return out
  }
  const testUses = new Set()
  for (const u of byId.values()) {
    if (!Array.isArray(u.test_uses)) { p.push(`${u.id}: test_uses が配列でない`); continue }
    if (u.kind === 'doc' && u.test_uses.length) p.push(`${u.id}: doc の単位は test_uses を持たない`)
    const cl = closure(u.id)
    for (const f of u.test_uses) {
      testUses.add(f)
      const o = owned.get(f)
      if (o && o !== u.id && !cl.has(o)) p.push(`${u.id}: test_uses の ${f} は ${o} が持つが、${o} が依存の閉包に無い（逆向きの依存）`)
    }
  }
  // 固定のファイル（pins。#327 の test の references/design.md「振る舞いの固定（#327）」の design の変更）。
  const invariantIds = arr(ctx.invariantIds)
  for (const u of byId.values()) {
    const pins = arr(u.pins)
    for (const f of pins) {
      if (!arr(u.tests).includes(f)) p.push(`${u.id}: pins が tests に無い: ${f}`)
      for (const v of byId.values()) if (arr(v.test_uses).includes(f)) p.push(`${u.id}: pins の ${f} が ${v.id} の test_uses にある（固定のファイルは単独で流すため test_uses に置かない）`)
    }
    if (pins.length && !arr(u.covers).some((c) => invariantIds.includes(c))) p.push(`${u.id}: pins を持つが、振る舞い不変の基準を covers に持たない`)
  }
  for (const c of invariantIds) {
    if (![...byId.values()].some((u) => u.kind === 'code' && arr(u.covers).includes(c) && arr(u.pins).length)) p.push(`振る舞い不変の基準 ${c} を固定するテストのファイル（pins）を持つ単位が無い`)
  }
  // 再現のファイル（repros。test の references/design.md「再現のテスト（#328）」の design の変更）。
  const reproIds = arr(ctx.reproIds)
  for (const u of byId.values()) {
    const repros = arr(u.repros)
    for (const f of repros) {
      if (!arr(u.tests).includes(f)) p.push(`${u.id}: repros が tests に無い: ${f}`)
      if (arr(u.pins).includes(f)) p.push(`${u.id}: repros と pins の両方に挙がっている: ${f}`)
      for (const v of byId.values()) if (arr(v.test_uses).includes(f)) p.push(`${u.id}: repros の ${f} が ${v.id} の test_uses にある（再現のファイルは単独で流すため test_uses に置かない）`)
    }
    if (repros.length && !arr(u.covers).some((c) => reproIds.includes(c))) p.push(`${u.id}: repros を持つが、再現の基準を covers に持たない`)
  }
  for (const c of reproIds) {
    if (![...byId.values()].some((u) => u.kind === 'code' && arr(u.covers).includes(c) && arr(u.repros).length)) p.push(`再現の基準 ${c} の症状を再現するテストのファイル（repros）を持つ単位が無い`)
  }
  p.push(...checkLandings(a.landings, byId))
  if (!Array.isArray(a.contracts)) p.push('contracts が配列でない')
  else {
    const xids = new Set()
    for (const c of a.contracts) {
      const cid = c && c.id
      if (!isId('contract', cid)) p.push(`境界の約束の id が X<数> でない: ${cid}`)
      else if (xids.has(cid)) p.push(`境界の約束の id の重複: ${cid}`)
      xids.add(cid)
      if (!c || typeof c !== 'object') continue
      if (!isStr(c.subject)) p.push(`${cid}: subject が空`)
      if (!byId.has(c.producer)) p.push(`${cid}: producer が実在しない単位: ${c.producer}`)
      const cons = Array.isArray(c.consumers) ? c.consumers : []
      if (!cons.length) p.push(`${cid}: consumers が空`)
      if (new Set(cons).size !== cons.length) p.push(`${cid}: consumers に重複がある`)
      for (const u of cons) {
        if (!byId.has(u)) p.push(`${cid}: consumers に実在しない単位: ${u}`)
        else if (u === c.producer) p.push(`${cid}: consumers が producer を含む`)
        else if (byId.has(c.producer) && !closure(u).has(c.producer)) p.push(`${cid}: ${u} の依存の閉包に producer ${c.producer} が無い`)
      }
      const rows = Array.isArray(c.rows) ? c.rows : []
      if (!rows.length) p.push(`${cid}: rows が空`)
      const values = new Set()
      rows.forEach((r, i) => {
        const rid = `${cid}-${i + 1}`
        if (!r || typeof r !== 'object') { p.push(`${rid}: 行が object でない`); return }
        if (!isStr(r.value) || !isStr(r.producer_does)) p.push(`${rid}: value か producer_does が空`)
        else if (values.has(norm(r.value))) p.push(`${rid}: 同じ約束の中で value が重複: ${r.value}`)
        if (isStr(r.value)) values.add(norm(r.value))
        if (!Array.isArray(r.handling)) { p.push(`${rid}: handling が配列でない`); return }
        const hs = r.handling.map((h) => h && h.unit)
        for (const u of cons) if (hs.filter((x) => x === u).length !== 1) p.push(`${rid}: 使う単位 ${u} の扱いがちょうど 1 つでない`)
        for (const u of new Set(hs)) if (!cons.includes(u)) p.push(`${rid}: 使う単位でない ${u} の扱いがある`)
        for (const h of r.handling) if (!isStr(h && h.does)) p.push(`${rid}: ${h && h.unit} の扱い（does）が空`)
      })
    }
  }
  if (!Array.isArray(a.copies)) p.push('copies が配列でない')
  else {
    const tests = new Set([...byId.values()].flatMap((u) => arr(u.tests)))
    const cids = new Set()
    for (const c of a.copies) {
      const cid = c && c.id
      if (!isId('copy', cid)) p.push(`写しの id が C<数> でない: ${cid}`)
      else if (cids.has(cid)) p.push(`写しの id の重複: ${cid}`)
      cids.add(cid)
      if (!c || typeof c !== 'object') continue
      if (!isStr(c.rule)) p.push(`${cid}: rule が空`)
      const cps = Array.isArray(c.copies) ? c.copies : []
      for (const f of [c.canonical, ...cps, c.check]) if (!isRel(f)) p.push(`${cid}: repo からの相対 path でない: ${f}`)
      if (!cps.length) p.push(`${cid}: copies が空`)
      if (cps.includes(c.canonical)) p.push(`${cid}: copies が canonical を含む`)
      if (isRel(c.check) && !tests.has(c.check) && !testUses.has(c.check)) p.push(`${cid}: 一致を照らすテスト ${c.check} が、どの単位の tests にも test_uses にも無い`)
    }
  }
  for (const c of ctx.coverIds) if (!units.some((u) => arr(u.covers).includes(c))) p.push(`基準・制約 ${c} の受け皿の単位が無い`)
  const seen = new Map()
  for (const r of arr(a.inputs_read)) { seen.set(r.path, (seen.get(r.path) || 0) + 1); if (!arr(r.quotes).length) p.push(`入力 ${r.path} を読んだ証拠の引用が無い`) }
  for (const r of arr(a.inputs_not_read)) { seen.set(r.path, (seen.get(r.path) || 0) + 1); if (!isStr(r.reason)) p.push(`入力 ${r.path} を読まない理由が空`) }
  for (const [k, n] of seen) if (!ctx.inputs.includes(k)) p.push(`入力に無い path: ${k}`); else if (n > 1) p.push(`入力 ${k} が 2 回以上ある`)
  for (const f of ctx.inputs) if (!seen.has(f)) p.push(`入力 ${f} を読んだか読まないかの申告が無い`)
  const qids = new Set()
  for (const q of arr(a.questions)) { if (!isStr(q.id) || qids.has(q.id)) p.push(`質問の id が空か重複: ${q.id}`); qids.add(q.id); p.push(...questionProblems(q)) }
  return p
}

// 方式の対案（#331。docs/design/loom.md「方式設計の対案と不確かな単位を先に」）。単位が 2 つ以上なら異なる 2 案と却下の理由が要り、1 つ以下なら案は無い。
// 2 案が本当に異なるか（言い換えでないか）は機械で判定できず、文面の正規化した一致だけを落とす。
const ALT_LOSSES = ['state_owner', 'ways', 'caller_knows']
const ALT_FIELDS = ['summary', 'split', 'state_owner', 'ways', 'caller_knows']
function alternativesProblems(alt, unitIds) {
  const at = 'alternatives'
  if (!alt || typeof alt !== 'object' || Array.isArray(alt)) return [`${at} が object でない`]
  const opts = arr(alt.options)
  if (unitIds.length < 2) return opts.length ? [`${at}.options は単位が 1 つ以下のとき 0 件（分ける案が無い）`] : []
  const p = []
  if (opts.length !== 2) return [`${at}.options は単位が 2 つ以上のとき 2 件（異なる 2 つの方式の案）。今は ${opts.length} 件`]
  const names = opts.map((o) => o && o.id)
  if (canon([...names].sort()) !== canon(['A', 'B'])) p.push(`${at}.options の id が A と B の 2 つでない`)
  if (!names.includes(alt.chosen)) p.push(`${at}.chosen が案の id のどれでもない: ${alt.chosen}`)
  for (const o of opts) {
    if (!o || typeof o !== 'object') { p.push(`${at}.options に object でない項がある`); continue }
    for (const k of ALT_FIELDS) if (!isStr(o[k])) p.push(`${at}.options の ${o.id} の ${k} が空`)
    if (!Array.isArray(o.units) || !o.units.length || o.units.some((x) => !isStr(x))) p.push(`${at}.options の ${o.id} の units が空か文字列でない`)
  }
  if (!p.length) {
    for (const k of ['summary', 'split']) if (norm(opts[0][k]) === norm(opts[1][k])) p.push(`${at}.options の 2 案の ${k} が同じ（異なる方式の案を描く）`)
    const chosen = opts.find((o) => o.id === alt.chosen)
    if (chosen && canon([...new Set(chosen.units)].sort()) !== canon([...unitIds].sort())) p.push(`${at}.chosen の案の units が、提出した単位の id の集合と違う`)
  }
  const lost = arr(alt.lost_on)
  if (!lost.length || new Set(lost).size !== lost.length || lost.some((x) => !ALT_LOSSES.includes(x))) p.push(`${at}.lost_on が空か、重複か、${ALT_LOSSES.join('・')} の外を含む`)
  if (!isStr(alt.rejected_reason)) p.push(`${at}.rejected_reason が空`)
  return p
}

// 質問の種類（#330）。value は価値判断で利用者に返す。experiment は動かして観測すれば選択肢の 1 つに決まる問いで、
// 選択肢ごとの予想される観測を付ける側が事前に登録する（実行役は選択肢を作らず、登録済みの 1 つを選ぶだけ）。種類ごとに持つ欄は閉じている。
const QUESTION_KINDS = ['value', 'experiment']
function questionProblems(q) {
  const p = []
  const at = `質問 ${q.id}`
  if (!QUESTION_KINDS.includes(q.kind)) return [`${at} の kind が ${QUESTION_KINDS.join('・')} のどちらでもない: ${q.kind}`]
  const opts = arr(q.options)
  const has = (k) => q[k] !== undefined && q[k] !== null
  if (q.kind === 'value') {
    if (!isStr(q.why_value_judgment)) p.push(`${at} に価値判断の理由が無い`)
    // 推奨の 4 欄（#379。欄の有無と型だけをここで照らす。options との一致・risk の「不明」などの整合は ledger の roleAdvice が提出時に照らす（規則を写さない））。
    if (typeof q.has_recommendation !== 'boolean') p.push(`${at} に has_recommendation（真偽）が無い`)
    else {
      if (!isStr(q.recommendation)) p.push(`${at} に recommendation が無い（推奨を持つなら options の 1 つ、持たないなら理由）`)
      if (!isStr(q.evidence)) p.push(`${at} に evidence（根拠の現物への参照）が無い`)
      if (!isStr(q.risk)) p.push(`${at} に risk（推奨を採るリスク。分からなければ「不明」）が無い`)
    }
    for (const k of ['observation', 'outcomes', 'why_by_run']) if (has(k)) p.push(`${at} は value なのに ${k} を持つ（実験の欄）`)
    return p
  }
  for (const k of ['has_recommendation', 'recommendation', 'evidence', 'risk']) if (has(k)) p.push(`${at} は experiment なのに ${k} を持つ（推奨は価値判断の問いだけ。実験は動かして決める）`)
  if (has('why_value_judgment')) p.push(`${at} は experiment なのに why_value_judgment を持つ（価値判断は実験で決めない）`)
  if (!isStr(q.observation)) p.push(`${at} に観測（何をどう動かして何を見るか）が無い`)
  if (!isStr(q.why_by_run)) p.push(`${at} に動かして決まる理由が無い`)
  if (opts.length < 2 || opts.some((o) => !isStr(o)) || new Set(opts).size !== opts.length) p.push(`${at} の options が 2 件未満か、空か重複を含む`)
  const outs = arr(q.outcomes)
  if (!Array.isArray(q.outcomes) || !outs.length) p.push(`${at} に選択肢ごとの予想される観測（outcomes）が無い`)
  else {
    const names = outs.map((o) => o && o.option)
    if (outs.some((o) => !o || typeof o !== 'object' || !isStr(o.option) || !isStr(o.observed))) p.push(`${at} の outcomes に option か observed が空の項がある`)
    else if (names.length !== opts.length || new Set(names).size !== names.length || names.some((n) => !opts.includes(n))) p.push(`${at} の outcomes の option が options と過不足なく 1 対 1 でない`)
  }
  return p
}

// 詳細設計の形。
function checkSpec(rep, unit, ctx = {}) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const rowIds = arr(ctx && ctx.rowIds)
  const readable = ctx && Array.isArray(ctx.readable) ? ctx.readable : null
  if (rep.unit_id !== unit.id) p.push(`unit_id が違う: ${rep.unit_id}`)
  if (!isStr(rep.spec)) p.push('spec が空')
  else if (String(rep.spec).split('\n').length > MAX_SPEC_LINES) p.push(`spec が ${MAX_SPEC_LINES} 行を超える（単位を分けるのは方式設計の仕事。ここでは詰める）`)
  const acc = arr(rep.acceptance)
  if (!acc.length || acc.some((x) => !isStr(x))) p.push('acceptance が空か空の行を含む')
  for (const k of ['behaviors', 'partitions', 'premises', 'unverified', 'allowed_optional']) if (!Array.isArray(rep[k])) p.push(`${k} が配列でない`)
  const cases = arr(rep.cases)
  // テストの設計の流れ（ctx.cases が false）では、ケースはテストの設計（TEST_DESIGN）が持ち、詳細設計は書かない。
  const withCases = !(ctx && ctx.cases === false)
  if (!withCases && cases.length) p.push('cases を書かない（ケースはテストの設計が持つ）')
  if (withCases && unit.kind === 'code' && !cases.length) p.push('code の単位なのに cases が空（テストの担当が書くケース）')
  const badAccepts = (a) => !Array.isArray(a) || !a.length || a.some((n) => !Number.isInteger(n) || n < 1 || n > acc.length)
  const behaviors = arr(rep.behaviors)
  if (Array.isArray(rep.behaviors) && !behaviors.length) p.push('behaviors が空')
  behaviors.forEach((b, i) => {
    const sid = `${unit.id}S${i + 1}`
    if (!b || typeof b !== 'object') { p.push(`${sid}: 振る舞いが object でない`); return }
    if (!isStr(b.text)) p.push(`${sid}: text が空`)
    if (badAccepts(b.accepts)) p.push(`${sid}: accepts が空か、受け入れの位置（1〜${acc.length}）に無い値を含む`)
    if (!Array.isArray(b.rows)) p.push(`${sid}: rows が配列でない`)
    for (const r of arr(b.rows)) if (!rowIds.includes(r)) p.push(`${sid}: 境界の行 ${r} はこの単位の行に無い`)
  })
  for (const r of rowIds) if (!behaviors.some((b) => arr(b && b.rows).includes(r))) p.push(`境界の行 ${r} を受ける振る舞いが無い`)
  acc.forEach((_, i) => { if (!behaviors.some((b) => arr(b && b.accepts).includes(i + 1))) p.push(`受け入れ ${unit.id}A${i + 1} がどの振る舞いの accepts にも無い`) })
  cases.forEach((c, i) => {
    const cid = `${unit.id}C${i + 1}`
    if (!isStr(c && c.condition) || !isStr(c && c.expect)) p.push(`${cid}: condition か expect が空`)
    if (badAccepts(c && c.accepts)) p.push(`${cid}: accepts が空か、受け入れの位置（1〜${acc.length}）に無い値を含む`)
    if (!Array.isArray(c && c.covers)) p.push(`${cid}: covers が配列でない`)
  })
  if (withCases && unit.kind === 'code') acc.forEach((_, i) => { if (!cases.some((c) => arr(c && c.accepts).includes(i + 1))) p.push(`受け入れ ${unit.id}A${i + 1} がどのケースの accepts にも無い`) })
  const parts = new Map()
  arr(rep.partitions).forEach((pt, i) => {
    const name = pt && pt.name
    if (!isStr(name)) { p.push(`partitions[${i}]: name が空`); return }
    if (parts.has(name)) p.push(`partitions の name が重複: ${name}`)
    const vs = Array.isArray(pt.values) ? pt.values : null
    if (!vs || vs.length < 2 || vs.some((v) => !isStr(v))) p.push(`partitions の ${name}: values が 2 件未満か空の値を含む`)
    parts.set(name, new Set(arr(vs)))
  })
  const covered = new Set()
  for (const c of cases) for (const cv of arr(c && c.covers)) {
    const k = String(cv).indexOf('=')
    const name = k < 0 ? null : String(cv).slice(0, k)
    if (name == null || !parts.has(name) || !parts.get(name).has(String(cv).slice(k + 1))) p.push(`ケースの covers が partitions に無い: ${cv}`)
    else covered.add(cv)
  }
  if (withCases) for (const [name, vs] of parts) for (const v of vs) if (!covered.has(`${name}=${v}`)) p.push(`分け方の値 ${name}=${v} をどのケースも覆わない`)
  arr(rep.premises).forEach((x, i) => {
    if (!isStr(x && x.claim) || !isStr(x && x.path) || !isStr(x && x.quote)) p.push(`premises[${i}]: claim・path・quote のどれかが空`)
    else if (readable && !readable.includes(x.path)) p.push(`premises[${i}]: 読める path に無い: ${x.path}`)
  })
  arr(rep.unverified).forEach((x, i) => { if (!isStr(x && x.claim) || !isStr(x && x.if_broken)) p.push(`unverified[${i}]: claim か if_broken が空`) })
  const texts = [rep.spec, ...acc, ...behaviors.map((b) => b && b.text), ...cases.flatMap((c) => [c && c.condition, c && c.expect])].filter(isStr).map(norm)
  const quotes = []
  arr(rep.allowed_optional).forEach((o, i) => {
    const q = norm(o && o.quote)
    if (!q) { p.push(`allowed_optional[${i}]: quote が空`); return }
    if (!isStr(o.why)) p.push(`allowed_optional[${i}]: why が空`)
    if (!VAGUE_WORDS.some((w) => q.includes(w))) p.push(`allowed_optional[${i}]: 引用が決めきらない語を含まない`)
    if (!texts.some((t) => t.includes(q))) p.push(`allowed_optional[${i}]: 引用が本文に逐語で無い`)
    quotes.push(q)
  })
  const spans = (t, s) => { const out = []; for (let k = t.indexOf(s); k >= 0; k = t.indexOf(s, k + 1)) out.push(k); return out }
  for (const t of texts) for (const w of VAGUE_WORDS) for (const at of spans(t, w)) {
    if (!quotes.some((q) => spans(t, q).some((k) => k <= at && at + w.length <= k + q.length))) p.push(`決めきらない語「${w}」が allowed_optional に無い箇所にある: ${t.slice(Math.max(0, at - 12), at + w.length + 12)}`)
  }
  return p
}

const ARCH_SCHEMA = {
  type: 'object',
  properties: {
    units: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['doc', 'code'] }, title: { type: 'string' }, responsibility: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }, tests: { type: 'array', items: { type: 'string' } }, pins: { type: 'array', items: { type: 'string' } }, repros: { type: 'array', items: { type: 'string' } }, test_uses: { type: 'array', items: { type: 'string' } }, depends_on: { type: 'array', items: { type: 'string' } }, covers: { type: 'array', items: { type: 'string' } }, uncertainty: { type: 'string' }, uncertain_about: { type: 'string' } }, required: ['id', 'kind', 'title', 'responsibility', 'paths', 'tests', 'pins', 'repros', 'test_uses', 'depends_on', 'covers', 'uncertainty', 'uncertain_about'] } },
    alternatives: { type: 'object', properties: { chosen: { type: 'string' }, options: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, summary: { type: 'string' }, units: { type: 'array', items: { type: 'string' } }, split: { type: 'string' }, state_owner: { type: 'string' }, ways: { type: 'string' }, caller_knows: { type: 'string' } }, required: ['id', 'summary', 'units', 'split', 'state_owner', 'ways', 'caller_knows'] } }, lost_on: { type: 'array', items: { type: 'string' } }, rejected_reason: { type: 'string' } }, required: ['chosen', 'options', 'lost_on', 'rejected_reason'] },
    inputs_read: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, quotes: { type: 'array', items: { type: 'string' } } }, required: ['path', 'quotes'] } },
    inputs_not_read: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path', 'reason'] } },
    questions: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, question: { type: 'string' }, kind: { type: 'string', enum: ['value', 'experiment'] }, why_value_judgment: { type: 'string' }, has_recommendation: { type: 'boolean' }, recommendation: { type: 'string' }, evidence: { type: 'string' }, risk: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, observation: { type: 'string' }, outcomes: { type: 'array', items: { type: 'object', properties: { option: { type: 'string' }, observed: { type: 'string' } }, required: ['option', 'observed'] } }, why_by_run: { type: 'string' } }, required: ['id', 'question', 'kind', 'options'] } },
    contracts: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, subject: { type: 'string' }, producer: { type: 'string' }, consumers: { type: 'array', items: { type: 'string' } }, rows: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' }, producer_does: { type: 'string' }, handling: { type: 'array', items: { type: 'object', properties: { unit: { type: 'string' }, does: { type: 'string' } }, required: ['unit', 'does'] } } }, required: ['value', 'producer_does', 'handling'] } } }, required: ['id', 'subject', 'producer', 'consumers', 'rows'] } },
    copies: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, rule: { type: 'string' }, canonical: { type: 'string' }, copies: { type: 'array', items: { type: 'string' } }, check: { type: 'string' } }, required: ['id', 'rule', 'canonical', 'copies', 'check'] } },
    landings: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, purpose: { type: 'string' }, depends_on: { type: 'array', items: { type: 'string' } }, units: { type: 'array', items: { type: 'string' } } }, required: ['id', 'purpose', 'depends_on', 'units'] } },
  },
  required: ['units', 'alternatives', 'inputs_read', 'inputs_not_read', 'questions', 'contracts', 'copies', 'landings'],
}
const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    unit_id: { type: 'string' },
    spec: { type: 'string' },
    acceptance: { type: 'array', items: { type: 'string' } },
    behaviors: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, accepts: { type: 'array', items: { type: 'integer' } }, rows: { type: 'array', items: { type: 'string' } } }, required: ['text', 'accepts', 'rows'] } },
    partitions: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, values: { type: 'array', items: { type: 'string' } } }, required: ['name', 'values'] } },
    cases: { type: 'array', items: { type: 'object', properties: { condition: { type: 'string' }, expect: { type: 'string' }, accepts: { type: 'array', items: { type: 'integer' } }, covers: { type: 'array', items: { type: 'string' } } }, required: ['condition', 'expect', 'accepts', 'covers'] } },
    premises: { type: 'array', items: { type: 'object', properties: { claim: { type: 'string' }, path: { type: 'string' }, quote: { type: 'string' } }, required: ['claim', 'path', 'quote'] } },
    unverified: { type: 'array', items: { type: 'object', properties: { claim: { type: 'string' }, if_broken: { type: 'string' } }, required: ['claim', 'if_broken'] } },
    allowed_optional: { type: 'array', items: { type: 'object', properties: { quote: { type: 'string' }, why: { type: 'string' } }, required: ['quote', 'why'] } },
  },
  required: ['unit_id', 'spec', 'acceptance', 'behaviors', 'partitions', 'cases', 'premises', 'unverified', 'allowed_optional'],
}
function shapeProblems(v, s, at = '結果') {
  if (!s) return []
  if (s.enum && !s.enum.includes(v)) return [`${at} が ${s.enum.join('・')} のどれでもない: ${JSON.stringify(v)}`]
  if (s.type === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [`${at} が object でない`]
    const p = arr(s.required).filter((k) => !Object.hasOwn(v, k)).map((k) => `${at}.${k} が無い`)
    for (const [k, sub] of Object.entries(s.properties || {})) if (Object.hasOwn(v, k)) p.push(...shapeProblems(v[k], sub, `${at}.${k}`))
    return p
  }
  if (s.type === 'array') return Array.isArray(v) ? v.flatMap((x, i) => shapeProblems(x, s.items, `${at}[${i}]`)) : [`${at} が配列でない`]
  if (s.type === 'string') return typeof v === 'string' ? [] : [`${at} が文字列でない`]
  if (s.type === 'integer') return Number.isInteger(v) ? [] : [`${at} が整数でない`]
  if (s.type === 'boolean') return typeof v === 'boolean' ? [] : [`${at} が真偽値でない`]
  return []
}
const RESULT_SCHEMAS = { architect: ARCH_SCHEMA, unit_designer: SPEC_SCHEMA }
// </checks>

// ---------------- 起動 ----------------
const A = typeof args === 'string' ? JSON.parse(args) : args
const agents = []
const spentNow = () => { const v = typeof budget !== 'undefined' && budget && typeof budget.spent === 'function' ? budget.spent() : null; return typeof v === 'number' && Number.isFinite(v) ? v : null }
const spentStart = spentNow()
const tokens = () => { const end = spentNow(); return spentStart === null || end === null ? null : end - spentStart }
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const READ_ONLY = '- repo のファイルを書かない・消さない。書いてよいのは担当の result_path だけ。'
const COMMON = `
## 共通の前提
- 台帳を書くのは CLI だけ。入力は claim と query の出力と、そこが指す path のファイルにある。出力は結果の JSON を担当の result_path に書いて submit で出す。返り値で内容を返さない。
- 読めなかったもの・決められないものは推測で埋めない。CLI の出力に無いことを前提にしない。
- 引用は本文からの逐語の写しにする。${QUOTE_RULE}
`

const GUIDES = {
  arch: `## あなたの役: 方式設計の役（architect）
目標を、1 体が 1 回で設計・実装・検査できる大きさの単位に分ける。単位の数・例・型枠は与えない。query の inputs の目標・基準・制約と、input_paths の入力の中身から切る。前の方式設計（previous）があれば読み、戻ってきた原因（causes）と、inputs の findings（前の設計に出た指摘）を除くように切り直す。
- inputs の test_design があれば（テストの設計の流れ）、次の 4 つを下の規則より先に当てる。テストのファイルとケースはテストの設計が先に決めたので、方式設計は決め直さない。
  - covers には、inputs の cover_ids（仕様 spec の SP の ID）を選び、全ての ID に受け皿の単位を付ける。
  - code の単位の tests には test_design の files の path を置き、各 path をちょうど 1 つの code の単位に持たせる。test_design に無いテストのファイルを tests に置かない。
  - pins と repros は空にする（固定と再現のファイルは test_design の role が持つ）。
  - tests の path は既に決まっているので、下の tests の置き場所と役割の規則は当てない。
- 単位ごとに、持つファイル（paths。repo からの相対 path）、code の単位ならテストのファイル（tests。実装とは別の担当が先に書く）、依存（depends_on）、効く基準・制約の id（covers。inputs の cover_ids から選ぶ）を決める。1 つのファイルは 1 つの単位だけが持つ。
- 単位をまたぐ値は、約束ごとに contracts に挙げる（id は X<数>）。作る単位（producer）と使う単位（consumers。producer に depends_on で依存する）を決め、作る側が返しうる全ての値（正常・失敗・空・上限に達したとき・呼び直しで前の呼び出しが残したもの）を 1 行ずつ rows にし、行ごとに使う単位ごとの扱い（handling）を書く。片側だけの約束は、使う側の扱いが単位ごとにぶれるため。
- copies は、同じ規則・約束の文を 2 つ以上のファイルに置くときだけ挙げ、正本（canonical）・写し・一致を照らすテスト（check）を決める。参照で済むなら写しを置かない。一致を照らす手段の無い写しは食い違うため。
- 単位ごとに、そのテストが前提にする自分の paths・tests の外のファイルを test_uses に挙げる。
- tests のうちどの単位の test_uses にも無いファイルに置くのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、振る舞い不変（kind: 'invariant'）の基準を固定する新しいテスト（固定のファイル）だけで、1 つのファイルに 1 つの役割のテストだけを置く。固定のファイルは pins にも挙げる。verify はそのファイルごとに、実装の前に、固定のファイルは通り、それ以外は落ちることを求めるため。
- 振る舞い不変の基準を covers に持つ単位は、その基準の範囲の今の振る舞いを固定するテストのファイルを 1 つ以上、tests と pins に置く。期待の変わらない既存のテスト（下の test_uses の規則）は固定のファイルの代わりにならない。既存のテストは実装と別の担当が今回書いたものでなく、固定の範囲を基準から選んでいないため。
- 再現（kind: 'repro'）の基準のうち、inputs の repro_ids にあるもの（verify の症状の段の結果で、利用者の依頼の症状が今の実装で起きたと確かめたもの。repro_ids に無い再現の基準には repros を置かない）を covers に持つ code の単位は、その症状で落ち、基準の本文の振る舞いで通る新しいテストのファイル（再現のファイル）を 1 つ以上、tests と repros に置く。再現のファイルは pins に置かず、test_uses にも置かない（pins は実装の前に通るのが期待で、再現のファイルは落ちるのが期待）。既存のテストは再現のファイルの代わりにならない。
- 今回の変更で期待が変わらない既存のテストは、tests に置かず、落ちうる単位（持ち主）の test_uses に置く。持ち主の無いテストは誰も直さないため。
- ケースのテストでない補助（fixture・共有の関数）は、持ち主の単位の tests に置き、使う全ての単位（持ち主を含む）の test_uses にも挙げる。補助を除いた写しでケースのテストが補助の欠けで落ちると、落ちた理由を読み違えるため。
- tests のファイルは、repo の既存のテストの置き場所と名前の慣習（固定したテストの argv がファイルの置き場所と名前だけで拾う所）に置く。拾われないファイルは実装の前に通り、空振りとして差し戻されるため。
- 単位を phase（1 つの PR として単独で着地させる束。landings、id は L<数>）にまとめ、phase ごとに目的（purpose）を 1 文で書き、先に着地していなければならない phase を depends_on に挙げる。互いに依存しない phase は依存を付けず、独立に着地させる。全ての単位をちょうど 1 つの phase に入れる。
- 単位の依存先と、テストが前提にするファイルの持ち主は、同じ phase か、依存する phase に置く。
- 前の方式設計（previous）に phase があれば、同じ束の phase は同じ id を保つ。Issue は phase の id で対応づけるため。
- 書く粒度は単位・責務・境界まで。関数名・内部の印・prompt の文面は詳細設計に任せる。
- 全ての基準と制約に受け皿の単位を付ける。
- 方式の対案（alternatives）: 単位が 2 つ以上のとき、単位の切り方（境界・型・署名・モジュール）が異なる 2 つの案を描いて選ぶ。options は A・B の 2 件で、各案に summary（1 文）、units（その案の単位の id）、split（切り方）、state_owner（各状態の持ち主が誰か）、ways（各作業のやり方が 1 つか）、caller_knows（呼び出し側が知るべきこと）を書く。chosen は選んだ案の id で、その案の units は今回提出する単位の id の集合と同じにする（却下した案の units は比べるための名前でよい）。lost_on は、選ばなかった案が負けた基準を state_owner（状態の持ち主が複数になる）・ways（同じ作業のやり方が複数になる）・caller_knows（呼び出し側が知るべきことが多い）から 1 つ以上選び、rejected_reason に却下の理由を 1 文以上書く。2 案は言い換えにしない（CLI が落とすのは summary か split が空白と行番号の接頭辞を除いて同じ場合だけで、言い換えは通る。読む人がその 2 案から選べるかで書く）。単位が 1 つ以下のときは options を空にし、chosen・lost_on・rejected_reason は空の文字列・空の配列にしてよい（分ける案が無いため）。
- 単位ごとの不確かさ（uncertainty。query の inputs の uncertainty_levels から選ぶ）: 実装して初めて分かること（外の部品の振る舞い・性能・互換・前例の無い構造）が多い単位ほど高くする。最も低い段以外の単位は、何が分からないかを uncertain_about に 1 文で書く（最も低い段は空でよい。段の名前と意味は uncertainty_levels が正本）。implement はこの段が高い単位とその前提を先に実装する（依存の順は破らない）ので、確かめたいことが残る単位を後に回さないために付ける。全ての単位に同じ段を付けても害は無いが、順の手がかりにならない。
- input_paths の入力は全て、読んだなら逐語の引用（inputs_read）、読まないなら理由（inputs_not_read）を返す。引用は CLI が照らす。
- 質問（questions）は、基準・制約・入力の answers（利用者か実験が答えた問いとその答え。question に問いの文面）で答えが出ていないものだけ。answers にある問いを出し直さない（利用者が直した答えを実験が上書きしないため。CLI は文面の一致で落とす）。各質問に kind を付ける。
  - kind: "value" は価値判断が要る問い（why_value_judgment に理由）。利用者に返る。目標・方針の層の問いは必ず value にする。value には推奨の 4 欄を必ず書く。has_recommendation: true なら recommendation は options の 1 つ（逐語）、evidence は入力・基準・制約の現物への参照（パスと項目 id）、risk は推奨を採るリスク（「不明」は不可）。入力にも基準にも根拠を示せない問い（好み・予算・方針の優先）は、もっともらしい推奨を作らず has_recommendation: false にして recommendation に「なぜ推奨できないか」の理由を書く（evidence は問いの出どころの参照、risk は分からなければ「不明」）。experiment には推奨の欄を書かない。
  - kind: "experiment" は、動かして観測すれば選択肢の 1 つに決まる、方式の事実の問い（どちらが動くか・速いか・互換か）だけ。observation（何をどう動かして何を見るか）、why_by_run（動かして決まる理由）、outcomes（options の各項について、その選択肢が正しいときに観測されるもの。options と 1 対 1）を書く。価値判断・好み・方針を含む問いは experiment にしない（why_value_judgment を書くべき問いは value）。experiment の答えは verify が動かして選ぶので、outcomes の観測は互いに排他にする。
${READ_ONLY}`,
  spec: `## あなたの役: 詳細設計の役（unit_designer、担当ごとに単位 1 つ）
query の inputs の unit（方式設計が決めた受け持ちの単位）と architecture（方式設計の写し）を読み、受け持ちの単位の振る舞い・入出力・境界の条件を spec に書く（${MAX_SPEC_LINES} 行まで）。前の詳細設計（previous）と戻ってきた原因（causes）があれば、原因を除くように設計し直す。inputs の findings（前の設計に出た指摘）があれば、それも除く。
- inputs の test_design があれば（テストの設計の流れ）、cases は空にする。ケースはテストの設計が持ち、テストの担当はそこから書くため。partitions は振る舞いの分け方を示すために書いてよい。受け入れの条件（acceptance）は外から確かめられる文で 1 行 1 件。code の単位なら、テストの担当が書くケース（cases: 条件と期待）を、条件ごとに漏れなく挙げる。ケースの期待値は実装から取らず、基準と spec から決める。受け持ちの外の単位は決め直さない。
- behaviors: 振る舞いを 1 件ずつ挙げ、確かめる受け入れの位置（accepts。acceptance の 1 から数えた位置）と、受ける境界の行 id（rows。inputs の rows の X<n>-<行の位置>）を付ける。受け持ちの単位が作るか使う境界の行は、全てどれかの振る舞いで受ける。spec の文だけの振る舞いは受け入れから落ちるため。
- partitions と cases: 件数の 0・1・上限ちょうど・上限 + 1、未設定、mode や引数の組を分け方（partitions）に挙げ、ケースの covers（<name>=<value>）で全ての値を覆う。ケースには確かめる受け入れの位置（accepts）を付ける。期待は、比べる対象を持つ観測できる文にする。
- premises と unverified: 既存のファイルや外の部品の振る舞いを前提にするときは、入力の逐語の引用（premises: 主張・path・引用）で書く。確かめていない前提は、崩れたときの扱いと共に unverified に書く。「要らない」と判断した入力に頼る前提も同じ。
- premises の path は、inputs の premise_paths の一覧の path をそのまま書く。CLI はこの一覧と文字列で照らすので、同じファイルでも別の path では落ちる。
- 一覧に無いファイルや外の部品の振る舞いを前提にするときは、premises に書かず unverified に、崩れたときの扱いと共に書く。premises に書くと submit が詳細設計ごと拒む。
- 決めきらない語（${VAGUE_WORDS.map((w) => `「${w}」`).join('')}）で選択を実装の担当に残さない。役の権限を定めるときだけ、その箇所の逐語の引用と理由を allowed_optional に挙げる。
${READ_ONLY}`,
}

const promptFor = (w, waveId) => `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 ${w.stage}、波 ${waveId}）
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
node ${sq(A.cli)} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --wave ${sq(waveId)} --model ${sq(w.model)} --effort ${sq(w.effort)} --stage ${sq(w.stage)}
### 手順
1. 取る命令を流す。出力が done: true なら手順を終えて返り値を返す。終了状態 3（lock 待ち切れ）なら同じ命令を流し直す。
2. 出力の tasks の担当ごとに、query（claim と同じ --state・--call・--worker に --task <担当の id> を足す）で入力を引く。
3. 結果の JSON を task の result_path に Write ツールで書き、submit_cmd の末尾に --task <担当の id> を足して Bash で流す。
4. ok が false で dropped が false なら、problems を読んで直して出し直す。
5. 1 に戻る。claim が done を返すまで繰り返す。
### 返り値
気づいたこと（notes）と、最後の claim の done の出力にある制御の印だけ。
- 出力に next_wave があれば、next_wave_id に next_wave.id を、rows に next_wave.rows を、書き換えずにそのまま入れる。
- 出力の halt が true なら、halt に true を入れる。
${GUIDES[w.stage]}
### 結果の形（JSON Schema）
${JSON.stringify(RESULT_SCHEMAS[w.role])}`

const rowsOk = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((w) => w && typeof w === 'object' && ['id', 'role', 'model', 'effort', 'stage'].every((k) => typeof w[k] === 'string' && w[k]) && Object.hasOwn(GUIDES, w.stage)) && new Set(rows.map((w) => w.id)).size === rows.length

// <wave-loop>
// 返り値は notes と、最後の claim が返した制御の印（next_wave_id・rows・halt。任意）だけ。
const ROW_SCHEMA = { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, stage: { type: 'string' } } }
const WORKER_SCHEMA = { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' } }, next_wave_id: { type: 'integer' }, rows: { type: 'array', items: ROW_SCHEMA }, halt: { type: 'boolean' } }, required: ['notes'] }
// 行ごとに 1 体。モデルと effort は行の値（正本は roles.json で、CLI が行に写す）。agent の失敗（throw）も起動の記録に残す。起動の記録は段と波を持つ。
async function launch(w, waveId) {
  const label = `${w.role}-${w.id}`
  let out = null
  try { out = await agent(promptFor(w, waveId), { label, phase: w.stage, schema: WORKER_SCHEMA, model: w.model, effort: w.effort }) } catch (e) { log(`${label}: agent が失敗した（${String((e && e.message) || e).slice(0, 160)}）`) }
  agents.push({ role: w.role, label, model: w.model, effort: w.effort, stage: w.stage, wave: waveId, ok: out != null })
  return out
}

// 波の id（CLI の連番）と行の形。行は段（GUIDES の名前）を持ち、id は波の中で重ならない。
const waveIdOk = (id) => Number.isSafeInteger(typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id)
const argProblems = []
if (!A || typeof A !== 'object') argProblems.push('args が object でない')
else {
  if (typeof A.state !== 'string' || !A.state) argProblems.push('state が無い')
  if (typeof A.callId !== 'string' || !A.callId) argProblems.push('callId が無い')
  if (!A.wave || typeof A.wave !== 'object') argProblems.push('wave が無い')
  else {
    if (!waveIdOk(A.wave.id)) argProblems.push(`wave の id が整数でない: ${A.wave.id}`)
    if (!rowsOk(A.wave.rows)) argProblems.push('wave の rows が {id, role, model, effort, stage} の配列でない（stage は段の名前、id は重ならない）')
  }
}
// args が壊れていれば起動しない（起動の記録が空の呼び出しとして ingest が閉じる）。
if (argProblems.length) log(`args の検査に落ちた: ${argProblems.join(' / ')}`)
else {
  // 波を順に流す。次の波は、返り値の中で最大の next_wave_id の行（id は今の波より大きく、行の形が正しいときだけ）。halt が 1 つでもあれば起動しない。
  let wave = { id: Number(A.wave.id), rows: A.wave.rows }
  for (;;) {
    for (const st of new Set(wave.rows.map((w) => w.stage))) phase(st)
    const outs = await parallel(wave.rows.map((w) => () => launch(w, wave.id)))
    const rets = (Array.isArray(outs) ? outs : []).filter((r) => r && typeof r === 'object')
    if (rets.some((r) => r.halt === true)) { log(`波 ${wave.id} の役が止まる印を返したので、新しい波を起動しない`); break }
    const cands = rets.filter((r) => waveIdOk(r.next_wave_id))
    if (!cands.length) break
    const best = cands.reduce((a, b) => (Number(b.next_wave_id) > Number(a.next_wave_id) ? b : a))
    if (!(Number(best.next_wave_id) > wave.id) || !rowsOk(best.rows)) { log(`波 ${wave.id} の後の次の波の印が不正なので起動しない（id ${best.next_wave_id}）`); break }
    wave = { id: Number(best.next_wave_id), rows: best.rows }
  }
}
// </wave-loop>

return { agents, tokens: tokens() }
