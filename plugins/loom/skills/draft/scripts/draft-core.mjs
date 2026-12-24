// draft の純関数（docs/design/prd-spec-split.md「スキルの一覧」の draft、「照合の連鎖」）。台帳にも node:fs にも触れない。
// 文書の検査の写し（doc-checks.mjs）を、前段の契約（TRIAGE・TRIAGE_DECISIONS・FLOW・SETTLE_RESOLUTIONS・SETTLE_STATUS）の値で組む。
// 持つもの: writer の波（wavesOf）、木の digest（treeDigest）、入口の基準（entryOf。旧 itemDigests・writeEntry）、引き継ぐ TBD（carriedTbd）、
// stray（strayOf）、申告漏れ（undeclaredOf。旧 diff と undeclaredByDoc）、meta の拒否（metaProblems。旧 put の meta の拒否）、
// 文書の検査（checkDocs。旧 wsDoc）。保存・INDEX の描画・formal-model は S9。
import {
  ANY_ID_IN_TEXT,
  CARRY_SUFFIX,
  GRAPH_CODES,
  ID_IN_TEXT,
  ITEM_LOCAL,
  LINT_TEXT,
  META_FIELDS,
  NEVER_PREEXISTING,
  TBD_ID_IN_TEXT,
  canonicalJson,
  carryShapeOk,
  conditionDecls,
  deriveDocs,
  digestOf,
  docLintCompact,
  expandWorkspace,
  groupCompact,
  idsIn,
  itemSections,
  lineTotal,
  listOf,
  passedResolutions,
  snapshotOf,
  structuralCompact,
  tablesOf,
  tbdItemOk,
  workspaceExtraCompact,
  writesSpecOf,
} from './doc-checks.mjs'

export { CARRY_SUFFIX, canonicalJson, carryShapeOk, digestOf }

export const DOC_KEY = /^(requirements|specifications)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/
const DOC_FILE = /^(requirements|specifications)-([A-Za-z0-9][A-Za-z0-9._-]*)\.md$/
export const docFileOf = (key) => `${String(key).replace('/', '-')}.md`
export const metaFileOf = (key) => `${String(key).replace('/', '-')}.meta.json`
export const carryFileOf = (key) => `${String(key).replace('/', '-')}${CARRY_SUFFIX}`
export const keyOfDocFile = (name) => {
  const m = DOC_FILE.exec(name)
  return m ? `${m[1]}/${m[2]}` : null
}
const arr = (v) => (Array.isArray(v) ? v : [])
const uniq = (xs) => [...new Set(xs)].sort()

// ---------------- writer の波 ----------------

// wavesOf: TRIAGE の units を依存の順の波に分ける（旧 prd-spec.js の unitWaves）。同じ波の単位は互いに依存しない。
// 知らない依存先と循環は拒む（triage の plan の検査が通した units でも、ここで黙って落とさない）。
export function wavesOf(units) {
  const ids = new Set(arr(units).map((u) => u.id))
  for (const u of arr(units)) {
    const bad = arr(u.depends_on).filter((d) => !ids.has(d))
    if (bad.length) throw new Error(`単位 ${u.id} の依存先が units に無い: ${bad.join(', ')}`)
  }
  const done = new Set()
  const waves = []
  let left = arr(units).map((u) => u.id)
  while (left.length) {
    const wave = left.filter((id) => arr(units.find((u) => u.id === id).depends_on).every((d) => done.has(d)))
    if (!wave.length) throw new Error(`単位の依存が循環している: ${left.join(', ')}`)
    for (const id of wave) done.add(id)
    waves.push(wave)
    left = left.filter((id) => !done.has(id))
  }
  return waves
}

// ---------------- 文書の読み込みの形 ----------------

// loadDocs: 作業ディレクトリの docs/ から読んだファイルを、写しの検査が読む形（旧 workspaceDocs）にする。
// files は { name: 本文 } で、CLI が docs/ の直下だけを読んで渡す。meta が読めない（JSON でない）文書は meta: undefined にして、metaProblems が拒む。
// resetMeta: init が引き継いだ TBD だけを書いたままの meta（旧 isResetMeta）。trace を未検査にする（根拠は前の run にしか無い）。
export function loadDocs(files) {
  return Object.keys(files)
    .filter((n) => DOC_FILE.test(n))
    .sort()
    .map((name) => {
      const key = keyOfDocFile(name)
      const [kind, topic] = key.split('/')
      const meta = parseOr(files[metaFileOf(key)])
      const carry = parseOr(files[carryFileOf(key)])
      const resetMeta = Boolean(meta && !meta.fixed && carry && carryShapeOk(carry) && canonicalJson(meta) === canonicalJson(resetMetaOf(carry)))
      return { key, kind, topic, path: name, markdown: files[name], meta: meta === null ? null : meta, resetMeta }
    })
}
function parseOr(text) {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
// init が引き継いだ TBD から作る meta（旧 reset の写し）。
export const resetMetaOf = (carry) => ({ tbd: carry.tbd, trace: [] })
export const fixedMeta = () => ({ fixed: true, tbd: [], trace: [] })

// ---------------- 木の digest・入口の基準・stray・申告漏れ ----------------

// treeDigest: 項目ごとの hash の木（旧 snapshotOf）の digest。保存は tree_digest と audited_digest の両方に一致するときだけ（S9）。
export const treeDigest = (wsDocs) => digestOf(snapshotOf(wsDocs))

// itemDigests: 項目 ID ごとの、本文の区間と項目自身の trace を合わせた digest（旧 itemDigests の写し）。同じ ID の見出しが 2 つ以上あれば 1 つにまとめる。
export function itemDigests(d) {
  const trace = d.meta && Array.isArray(d.meta.trace) ? d.meta.trace : []
  const byId = new Map()
  for (const s of itemSections(d.markdown, d.kind)) {
    const key = s.id || `${d.key}${s.key}`
    byId.set(key, [...(byId.get(key) || []), s])
  }
  return new Map([...byId].map(([id, secs]) => [id, { secs, digest: digestOf({ text: secs.map((s) => s.text), trace: trace.filter((t) => t && t.item_id === id) }) }]))
}
// entryOf: 既存文書の入口の基準（旧 writeEntry）。{ 文書キー: { 項目: digest } }。entry_digest はこの digest。
export function entryOf(wsDocs, keys) {
  const entry = {}
  for (const d of wsDocs.filter((x) => keys.includes(x.key))) entry[d.key] = Object.fromEntries([...itemDigests(d)].map(([id, v]) => [id, v.digest]))
  return entry
}

// carriedTbd: 引き継ぐ TBD（旧 resetEntry の carried_tbd）。open_tbd は全部、new_tbd は固定でない文書の分（この run で書き直しうる）。
export function carriedTbd(carries) {
  const all = arr(carries).flatMap((c) => arr(c.tbd).map((t) => ({ id: String(t.id), fixed: Boolean(c.fixed) })))
  return { open_tbd: uniq(all.map((t) => t.id)), new_tbd: uniq(all.filter((t) => !t.fixed).map((t) => t.id)) }
}

// strayOf: docs/ に置いてよいのは、plan の文書のキーから導いた本文・meta・引き継ぐ TBD の名前だけ（旧 planDocFiles・strayFiles）。
// 版名を付けた写し（requirements-auth-v2.md）は、キーに無いので stray になる。
export function strayOf(names, planKeys) {
  const ok = new Set(arr(planKeys).flatMap((k) => [docFileOf(k), metaFileOf(k), carryFileOf(k)]))
  return arr(names).filter((n) => !ok.has(n)).sort()
}

// diffItems: 2 つの木の項目ごとの差（旧 wsDiff の by_doc）。変わらない文書は載せない。
export function diffItems(prev, cur) {
  const out = {}
  for (const key of uniq([...Object.keys(prev || {}), ...Object.keys(cur || {})])) {
    const p = (prev || {})[key] || {}
    const c = (cur || {})[key] || {}
    const r = {
      changed: Object.keys(c).filter((k) => k in p && p[k] !== c[k]).sort(),
      added: Object.keys(c).filter((k) => !(k in p)).sort(),
      removed: Object.keys(p).filter((k) => !(k in c)).sort(),
    }
    if (r.changed.length || r.added.length || r.removed.length) out[key] = r
  }
  return out
}
// undeclaredOf: 監査した木から変わった項目のうち、writer が申告しなかったもの（旧 undeclaredByDoc）。文書ごとに返す。
// 申告は文書ごと（writer の changed_items は単位の文書の項目の key）。項目の key は ID か `<文書キー>§<見出し>`。
export function undeclaredOf(diff, declared) {
  const said = new Set(arr(declared).map(String))
  return Object.keys(diff || {})
    .sort()
    .map((doc) => ({ doc, items: uniq([...diff[doc].changed, ...diff[doc].added, ...diff[doc].removed]).filter((k) => !said.has(k)) }))
    .filter((x) => x.items.length)
}
// undeclaredUnion: 文書ごとの申告漏れの和（items は和集合で昇順、文書も昇順）。
export function undeclaredUnion(prev, cur) {
  const by = new Map()
  for (const { doc, items } of [...arr(prev), ...arr(cur)]) by.set(doc, [...(by.get(doc) || []), ...arr(items)])
  return [...by.keys()].sort().map((doc) => ({ doc, items: uniq(by.get(doc)) })).filter((x) => x.items.length)
}

// ---------------- meta の拒否（旧 put の meta の拒否の写し） ----------------

// metaProblems: meta の形（欄・TBD の形）と、逐語の引用（input は依頼文に、answers は回答に逐語であること）。
// trace の kind の誤りは拒まず、検査（ST-NO-EVIDENCE-）が指摘にする（旧 put と同じ）。旧は put が書く前に拒んだ。新は writer が meta を直接書くので、check と ingest が同じ規則で拒む。
export function metaProblems(meta, { request = '', answers = [] } = {}) {
  if (meta === undefined) return ['meta が JSON として読めない']
  if (meta === null) return []
  if (typeof meta !== 'object' || Array.isArray(meta)) return ['meta が object でない']
  const bad = []
  for (const k of Object.keys(meta)) if (!['tbd', 'trace', 'fixed'].includes(k)) bad.push(`meta の欄ではない: ${k}（欄は tbd / trace / fixed）`)
  if (meta.fixed !== undefined && typeof meta.fixed !== 'boolean') bad.push('fixed は真偽値')
  if (meta.tbd !== undefined && !Array.isArray(meta.tbd)) bad.push('tbd は配列')
  if (meta.trace !== undefined && !Array.isArray(meta.trace)) bad.push('trace は配列')
  const tbdIds = arr(meta.tbd).map((t) => t && t.id)
  for (const [i, t] of arr(meta.tbd).entries()) if (!tbdItemOk(t)) bad.push(`tbd[${i}] の形が違う（欄は ${META_FIELDS.tbd.join(' / ')}。id は TBD-<領域>-<数字>）`)
  for (const id of tbdIds.filter((x, i) => x && tbdIds.indexOf(x) !== i)) bad.push(`tbd の ID が重複している: ${id}`)
  for (const [i, t] of arr(meta.trace).entries()) {
    const where = `trace[${i}]`
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      bad.push(`${where} が object でない`)
      continue
    }
    for (const k of Object.keys(t)) if (!META_FIELDS.trace.includes(k)) bad.push(`${where} の欄ではない: ${k}（欄は ${META_FIELDS.trace.join(' / ')}）`)
    if (typeof t.item_id !== 'string' || !t.item_id) bad.push(`${where} に item_id が無い`)
    if (t.kind === 'input' && (typeof t.quote !== 'string' || !t.quote || !String(request).includes(t.quote))) bad.push(`${t.item_id}: 依頼文に逐語で無い ${JSON.stringify(t.quote)}`)
    if (t.kind === 'answers' && (typeof t.quote !== 'string' || !t.quote || !arr(answers).some((a) => String(a).includes(t.quote)))) bad.push(`${t.item_id}: 回答に逐語で無い ${JSON.stringify(t.quote)}`)
  }
  return bad
}

// ---------------- 前段の契約から検査の材料を組む ----------------

// ledgersOf: 写しの検査（originJudge）が読む形。決定は TRIAGE_DECISIONS、裁定は SETTLE_RESOLUTIONS、検証は SETTLE_STATUS.items。
// 旧の flow の欄 constrained_by は新の FLOW では constraints（S4）。写しの検査は flow の要素の constraints を読まないので、読み替えは要らない。
// 根拠にしない決定（standingOf の invalid）は決定の一覧から外す。写しの検査（originJudge）と prd-graph の事実（graphFacts）が、
// 覆された決定・検証に落ちた決定を根拠の終点として数えないため。
export const ledgersOf = ({ decisions = [], resolutions = [], items = [] }) => {
  const invalid = new Set(standingOf({ decisions, resolutions, items }).invalid)
  return { decisions: { decisions: arr(decisions).filter((d) => !(d && invalid.has(String(d.id)))) }, resolutions: { resolutions }, items: { items } }
}
// answerTextsOf: 回答の逐語（trace の kind answers の照合先）。settle の裁定の answer。
export const answerTextsOf = (resolutions) => arr(resolutions).map((r) => r && r.answer).filter((a) => typeof a === 'string' && a)
// openIdsOf: 開いている未決の ID（triage 分 O-T と flow 分 O-F を合わせる）。
export const openIdsOf = (triageOpen, flowOpen) => uniq([...arr(triageOpen), ...arr(flowOpen)].map((o) => o && o.id).filter(Boolean))
// standingOf: 裁定と決定の扱いの正本（draft の中はここだけを使う）。線は flow の usableOf と同じ（INV-1 で import せず、意味を写す）:
// 検証に通った裁定（passedResolutions）のうち、値を決めたもの（保持規則でも回答待ちの問いでもないもの）だけが覆す側になる。
// invalid: 根拠にしない決定の ID。覆された決定と、検証に落ちた決定（SETTLE_STATUS.items の decision が failed）の和。
// 落ちた決定は about.decision だけで覆われ、supersedes に出ないことがある（旧 prd-spec.js の invalidIds と同じ和）。
export function standingOf({ decisions = [], resolutions = [], items = [] }) {
  const passed = passedResolutions(resolutions, items)
  const pending = (r) => r.ruling === 'question' && r.answer === undefined
  const superseded = new Set(passed.filter((r) => r.ruling !== 'hold' && !pending(r)).flatMap((r) => arr(r.supersedes)).map(String))
  const failed = arr(items).filter((i) => i && i.kind === 'decision' && i.state === 'failed').map((i) => String(i.id))
  const decisionIds = new Set(listOf(decisions, 'decisions').filter((d) => d && d.id).map((d) => String(d.id)))
  return {
    settled: uniq(passed.filter((r) => !superseded.has(String(r.id)) && !pending(r)).map((r) => String(r.id))),
    invalid: uniq([...failed, ...[...superseded].filter((id) => decisionIds.has(id))]).sort(),
  }
}
// settledOf: 検証に通り、覆されていない裁定の ID と、保持規則（hold）の ID（旧 settled_written の材料）。回答待ちの問いは入れない。
export const settledOf = (resolutions, items) => standingOf({ resolutions, items }).settled

// ---------------- prd-graph に渡す事実（旧 impactOf・graphCheck の事実の組み立て。spawn は CLI） ----------------

export function impactFacts(docs, entry) {
  return {
    entry,
    docs: docs.map((d) => ({
      key: d.key,
      fixed: Boolean(d.fixed),
      items: [...itemDigests(d)].map(([id, v]) => ({ id, digest: v.digest, refs: v.secs[0].id ? idsIn(v.secs.map((s) => s.text).join('\n'), id) : [] })),
      links: d.traceability || [],
    })),
  }
}
export function graphFacts(docs, ledgers, flow, impact) {
  const trace = (d) => (d.meta && Array.isArray(d.meta.trace) ? d.meta.trace : []).filter((t) => t && t.item_id).map((t) => ({ item_id: t.item_id, kind: String(t.kind || ''), ref: t.ref == null ? null : String(t.ref) }))
  const changed = impact ? impact.changed : docs.filter((d) => !d.fixed).flatMap((d) => d.ids)
  const glossaryOf = (d, secs) =>
    secs
      .filter((sec) => !sec.id && /用語/.test(String(sec.lines[0] || '')))
      .flatMap((sec) =>
        tablesOf(sec).flatMap((t) =>
          t.rows.flatMap((r) => {
            const term = String(r.cells[0] || '').replace(/^`|`$/g, '').trim()
            const def = r.cells.slice(1).find((c) => String(c).includes('定義は'))
            const target = def ? (String(def).slice(String(def).indexOf('定義は')).match(ANY_ID_IN_TEXT) || [])[0] : null
            return term && target ? [{ section: `${d.key}${sec.key}`, term, target }] : []
          })
        )
      )
  return {
    docs: docs.map((d) => {
      const secs = itemSections(d.markdown, d.kind)
      return {
        key: d.key,
        fixed: Boolean(d.fixed),
        sections: secs.map((sec) => ({ key: sec.id ? sec.key : `${d.key}${sec.key}`, id: sec.id, body: sec.lines.slice(1).join('\n'), ids: idsIn(sec.lines.slice(1).join('\n'), sec.id), conditions: conditionDecls(sec) })),
        trace: trace(d),
        glossary: glossaryOf(d, secs),
      }
    }),
    decisions: listOf(ledgers.decisions, 'decisions')
      .filter((x) => x && x.id)
      .map((x) => ({ id: String(x.id), named: idsIn(`${x.value || ''} ${x.quote || ''}`).filter((id) => !(x.layer === '手段' && id.startsWith('PR-'))) })),
    flow: listOf(flow, 'elements').filter((e) => e && e.type === 'decision' && Array.isArray(e.inputs)).map((e) => ({ id: String(e.id), inputs: e.inputs.filter((i) => i && i.name && Array.isArray(i.values)).map((i) => ({ name: String(i.name), values: i.values.map(String) })) })),
    holds: listOf(ledgers.resolutions, 'resolutions').filter((r) => r && r.ruling === 'hold' && r.hold && Array.isArray(r.hold.item_ids)).map((r) => ({ id: String(r.id), item_ids: r.hold.item_ids.map(String) })),
    changed,
  }
}
// graphFindings: prd-graph check の結果を写しの compact の形にする。知らない種別は拒む（黙って落とさない）。
export function graphFindings(out) {
  const found = arr(out && out.findings)
  const unknown = found.filter((f) => !GRAPH_CODES.includes(f.code))
  if (unknown.length) throw new Error(`prd-graph check が知らない種別を返した: ${uniq(unknown.map((f) => f.code)).join(', ')}`)
  return found.map((f) => ({ c: f.code, d: f.doc, a: f.args }))
}

// ---------------- 文書の検査（旧 wsDoc の写し） ----------------

// 前提 8（docs/design/prd-spec-split.md「未確認の前提」）: triage と flow の未決の ID（O-T・O-F）は内部の ID で、保存する文書に出さない。
// 写しの ID の抽出（ID_IN_TEXT・TBD_ID_IN_TEXT）は PR-・SP-・TBD- だけを拾うので、O- は項目 ID にも参照にも snapshot の key にもならない。
// 本文と meta（tbd・trace の文字列）に O- を書いたことは lint（LINT_OPEN_ID）で writer に知らせる（止める規則ではない）。
const OPEN_ID_IN_TEXT = /(?<![A-Za-z0-9-])O-[TF]\d+\b/g
const stringsIn = (v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(stringsIn) : v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : [])
export function openIdLint(docs) {
  const out = []
  for (const d of docs) {
    for (const s of itemSections(d.markdown, d.kind)) {
      for (const id of uniq(s.text.match(OPEN_ID_IN_TEXT) || [])) out.push({ id: `LINT-OPEN-ID-${d.key}-${s.key}-${id}`, document: d.key, location: s.id || s.key, quote: id, issue: `本文に未決の内部の ID ${id} がある。O-T・O-F は run の中の台帳の ID で、保存する文書の読み手には指す先が無い。`, fix: '内部の ID を消し、決まっていないことは保持規則か未確定事項（meta の tbd）として書く。' })
    }
    for (const id of uniq(stringsIn(d.meta).join('\n').match(OPEN_ID_IN_TEXT) || [])) out.push({ id: `LINT-OPEN-ID-${d.key}-meta-${id}`, document: d.key, location: 'meta', quote: id, issue: `meta に未決の内部の ID ${id} がある。meta の tbd は保存する文書の未確定事項になり、読み手には指す先が無い。`, fix: '内部の ID を消し、未決の中身を TBD の文として書く。' })
  }
  return out
}

export const planDocsOf = (plan) => new Map(listOf(plan, 'docs').filter((p) => p && p.key).map((p) => [p.key, p]))
// fixedMismatch: meta の fixed が plan.docs の fixed と違う文書（init は固定の文書にだけ fixed: true を書く。writer はこの欄を変えない）。
export const fixedMismatch = (wsDocs, plan) => {
  const planDocs = planDocsOf(plan)
  return wsDocs.filter((d) => d.meta && typeof d.meta === 'object' && Boolean(d.meta.fixed) !== Boolean(planDocs.get(d.key) && planDocs.get(d.key).fixed)).map((d) => d.key)
}

// checkDocs: 文書の検査（旧 wsDoc）。入力は全文書（wsDocs）と、検査する文書（selected。空なら全部）、前段の契約の値、入口の基準（entry。無ければ null）。
// prd-graph は graphRun(cmd, facts) で呼ぶ（CLI が wrapper を spawn する。テストは差し替える）。openTbd を渡さなければ meta の tbd の全部を開いているとみなす（旧と同じ）。
// 返すのは件数と指摘（blocking・degraded・既存の指摘）と lint。固定の文書の指摘と既存の指摘は blocking に数えない。
export function checkDocs({ wsDocs, selected = [], plan, units, flow, ledgers, openTbd, entry = null, graphRun }) {
  if (!wsDocs.length) throw new Error('docs/ に文書（requirements-*.md / specifications-*.md）が無い')
  const keys = wsDocs.map((d) => d.key)
  const unknown = selected.filter((k) => !keys.includes(k))
  if (unknown.length) throw new Error(`docs/ に無い文書: ${unknown.join(', ')}`)
  const chosen = selected.length ? selected : keys
  // fixed は plan.docs が正本。meta.fixed は writer が書ける自己申告なので、検査の入力にしない（固定の印で自分の指摘を外させない）。
  const planDocs = planDocsOf(plan)
  const docs = deriveDocs(wsDocs).map((d) => {
    const p = planDocs.get(d.key)
    return { ...d, covers: p && Array.isArray(p.covers) ? p.covers : [], fixed: Boolean(p && p.fixed) }
  })
  const unitDocs = arr(units).flatMap((u) => arr(u.docs))
  const structural = structuralCompact(docs, flow, writesSpecOf(unitDocs), ledgers, plan)
  const open = new Set(openTbd === undefined ? docs.flatMap((d) => d.tbd_items.map((x) => x && x.id).filter(Boolean)) : arr(openTbd))
  const kept = structural.findings.map((g) => (g.c === 'UNDECLARED_TBD' ? { ...g, a: g.a.filter((a) => !open.has(a[0])) } : g)).filter((g) => g.a.length)
  const metaOf = new Map(wsDocs.map((d) => [d.key, d.meta]))
  const withMeta = docs.map((d) => ({ ...d, meta: metaOf.get(d.key) }))
  const impact = entry ? graphRun('impact', impactFacts(withMeta, entry)) : null
  const graph = graphFindings(graphRun('check', graphFacts(withMeta, ledgers, flow, impact)))
  const all = [...kept, ...groupCompact([...workspaceExtraCompact(docs, [...open].sort()), ...graph])]
  const expanded = expandWorkspace({ findings: selected.length ? all.filter((g) => chosen.includes(g.d)) : all, not_checked: structural.not_checked })
  if (impact) {
    const hit = new Set(arr(impact.impact))
    const changed = new Set(arr(impact.changed))
    for (const f of expanded.findings) {
      if (!entry[f.document] || !Object.hasOwn(entry[f.document], f.location) || changed.has(f.location)) continue
      if (NEVER_PREEXISTING.some((p) => f.id.startsWith(p))) continue
      if (f.id.startsWith('ST-GLOSSARY-BACKREF-') && hit.has((f.id.match(ANY_ID_IN_TEXT) || []).at(-1))) continue
      if (ITEM_LOCAL.some((p) => f.id.startsWith(p)) || !hit.has(f.location)) f.preexisting = true
    }
  }
  const fixedKeys = new Set(docs.filter((d) => d.fixed).map((d) => d.key))
  const counted = expanded.findings.filter((f) => !f.preexisting && (!fixedKeys.has(f.document) || f.id.startsWith('ST-ORPHAN-REQ-')))
  const preexisting = expanded.findings.filter((f) => f.preexisting).length
  const degraded = counted.filter((f) => f.severity === 'degraded').length
  const writable = docs.filter((d) => chosen.includes(d.key) && !d.fixed)
  const lint = [...expandWorkspace({ findings: groupCompact(docLintCompact(writable)), not_checked: [] }, LINT_TEXT).findings, ...openIdLint(writable)]
  const flowRefs = {}
  for (const d of docs.filter((x) => chosen.includes(x.key))) {
    for (const { item_id: item, ref } of d.flow_refs) {
      const byItem = (flowRefs[d.key] ||= {})
      byItem[item] = uniq([...(byItem[item] || []), ref])
    }
  }
  return {
    counts: {
      findings: expanded.findings.length,
      blocking: counted.length - degraded,
      degraded,
      fixed_findings: expanded.findings.length - counted.length - preexisting,
      preexisting,
      not_checked: expanded.not_checked.length,
      lint: lint.length,
    },
    findings: expanded.findings,
    not_checked: expanded.not_checked,
    lint,
    flow_refs: flowRefs,
    documents: docs.filter((d) => chosen.includes(d.key)).map((d) => ({ key: d.key, path: d.path, fixed: d.fixed, line_count: lineTotal(d.markdown), ids: d.ids })),
  }
}
// 前提 8 の確かめに使う（tests）。ID の抽出が O- を拾わないこと。
export const idPatterns = Object.freeze([ANY_ID_IN_TEXT, TBD_ID_IN_TEXT, ...Object.values(ID_IN_TEXT)])

// PRD の段の plan: 書く文書が要求文書（requirements/）だけ（triage の stageProblems が段 prd の plan をこの形に限る）。
// この段は flow を通らないので、draft は FLOW・FLOW_STATUS を読まず、要素の無い flow として扱う（settle の isPrdPlan と同じ線。INV-1 で import しない）。
export const isPrdPlan = (plan) => {
  const docs = Array.isArray(plan && plan.docs) ? plan.docs : []
  return docs.length > 0 && docs.every((d) => d && typeof d.key === 'string' && d.key.startsWith('requirements/'))
}
export const NO_FLOW = Object.freeze({ elements: Object.freeze([]), open: Object.freeze([]) })
