// #441: 設計の trace の 1 行（仕様 ID → 設計単位 → 性質）が指す fm-run の証拠（state dir）を照合する。
// 判定の範囲: 契約の形と連鎖（core の status）、仕様・単位ファイルが検証対象で今の内容と同じこと、
// inventory → mapping → model → plan → checks を ID で辿った対象の性質の検査と sanity、run_id の一致、
// 検査の入力（query）の digest、終わり方から core の check-det で出し直した判定と result の一致、stdout と終わり方の整合。
// 限界: result → reviews（意味の確認）の連鎖は照らさない（reviews を残さない run がある）。stdout の digest は core が記録しないため内容の整合だけを見る。
// モデルが仕様を正しく表すかは意味の確認の範囲で、ここでは見ない。
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { SPEC_ID } from '../../ledger/scripts/api.mjs'

const CHECKER_VERSION = 'design-evidence/3'
const CORE_NAME = 'formal-method-core'
const CORE_CRATE = path.resolve(import.meta.dirname, '..', '..', '..', 'crates', CORE_NAME)
// core の check-plan（checks_plan.rs）と同じ、adapter を省いた検査の既定。
const DEFAULT_ADAPTER = 'z3'
// 定理を証明する道具。記録の proof.result を core の check-det は判定に使わないため、proved であることをここで照らす。
const PROOF_ADAPTERS = ['isabelle', 'lean']
const CHAIN_FRESH = ['request', 'manifest', 'inventory', 'model', 'mapping', 'partitions', 'plan']

const sha256 = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`

// 印の付いた宣言行の形。行頭（箇条書き・見出しの記号）と印の定義はここに置き、ID の形は ledger の SPEC_ID を使う。
export const TRACE_KINDS = ['状態遷移', '組み合わせ', '不変条件']
const DECLARATION_RE = new RegExp(`^\\s*(?:([-*]|#{1,6})\\s+)?(${SPEC_ID})\\s*\\[(${TRACE_KINDS.join('|')})\\]`)

// 印付きの宣言行なら { id, kind, heading }、そうでなければ null。
export function specDeclaration(line) {
  const m = line.match(DECLARATION_RE)
  return m && { id: m[2], kind: m[3], heading: (m[1] || '').startsWith('#') }
}

// 宣言の見出し（1 始まりの行 line）の項目の最後の行。次の見出しの形の行か宣言行の直前まで。コードフェンスは解析せず、中の「# …」でも終える（狭い側に倒す）。
function headingItemEnd(lines, line) {
  const next = lines.findIndex((l, i) => i >= line && (/^\s*#{1,6}(?:\s|$)/.test(l) || specDeclaration(l)))
  return next < 0 ? lines.length : next
}

const executable = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile() } catch { return false } }

// fm-run と同じ順（環境変数 → PATH）で探し、最後に checkout の crate の build を使う。
function resolveCoreBin() {
  const install = `cargo install --locked --path ${CORE_CRATE}`
  const env = process.env.FORMAL_METHOD_CORE_BIN
  if (env) {
    if (executable(env)) return env
    throw new Error(`${CORE_NAME} が無い: FORMAL_METHOD_CORE_BIN の ${env} が実行できるファイルでない。値を直すか外す（導入は ${install}）`)
  }
  const built = path.join(CORE_CRATE, 'target', 'release', CORE_NAME)
  const onPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, CORE_NAME))
  const found = [...onPath, built].find(executable)
  if (!found) throw new Error(`${CORE_NAME} が無い: FORMAL_METHOD_CORE_BIN（未設定）・PATH・${built} を探した。${install} で導入する`)
  return found
}

function callCore(sub, input) {
  const bin = resolveCoreBin()
  const r = spawnSync(bin, [sub], { input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000 })
  if (r.status !== 0) throw new Error(`formal-method-core ${sub} が失敗した（実行体 ${bin}）: ${(r.stderr || r.error || '').toString().trim()}`)
  return JSON.parse(r.stdout)
}

// sanity（前提が同時に成り立つことの確認）を要する検査か。SMT の unsat は前提の矛盾でも出るため Z3 だけが要する。
// TLC・Isabelle など他の道具は sanity を求めない。
export function sanityRequired(tool) {
  return String(tool || '').toLowerCase() === 'z3'
}

// stdout の最初の判定語（sat/unsat）と終わり方の整合。期待どおりなら「満たす」、逆なら「満たす」でない。
export function stdoutConsistent(stdout, expected, end) {
  const tok = String(stdout || '').split(/\s+/).find((w) => w === 'sat' || w === 'unsat')
  if (!tok) return false
  return (tok === expected) === ((end || {}).tool_result === '満たす')
}

export function checkDesignEvidence({ dir, property, unitFile, specFile, specId, specLine }) {
  const problems = []
  const seen = new Map()
  const read = (rel) => {
    const p = path.join(dir, rel)
    let bytes = null
    try { bytes = readFileSync(p) } catch { seen.set(rel, 'missing'); return null }
    seen.set(rel, sha256(bytes))
    return bytes
  }
  const json = (rel, what) => {
    const b = read(rel)
    if (b === null) { problems.push(`証拠に ${what}（${rel}）が無い`); return null }
    try { return JSON.parse(b.toString('utf8')) } catch { problems.push(`証拠の ${what}（${rel}）が JSON として読めない`); return null }
  }
  const fileHash = (f) => { try { return sha256(readFileSync(f)) } catch { return 'missing' } }
  const absSpec = specFile ? path.resolve(specFile) : ''
  const absUnit = unitFile ? path.resolve(unitFile) : ''
  let status = null
  try {
    run()
  } catch (e) {
    problems.push(`証拠を照合できない: ${e && e.message ? e.message : e}`)
  }
  const version = sha256(JSON.stringify({
    v: CHECKER_VERSION, property, specId, specLine: specLine ?? null,
    files: [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    spec: absSpec ? fileHash(absSpec) : null, unit: absUnit ? fileHash(absUnit) : null,
    // checker の版が判定の変化を漏らさないよう、status の鮮度と問題そのものも指紋に含める。
    status, problems,
  }))
  return { problems, version }

  function run() {
    if (!dir || !existsSync(dir)) { problems.push(`証拠の state dir が無い: ${dir}`); return }
    // 契約の形と前段の連鎖は core の status に任せる。q/ の入力と reviews は status が辿らないため、下で自前に見る。
    const st = callCore('status', { state_dir: dir })
    status = (st.spaces || []).map((s) => [s.space, s.state, s.problems || []])
    for (const s of st.spaces || []) {
      if (s.state === 'invalid') problems.push(`契約 ${s.space} が壊れている: ${(s.problems || []).join('; ')}`)
      else if (CHAIN_FRESH.includes(s.space) && s.state !== 'fresh') problems.push(`契約 ${s.space} が ${s.state}: ${(s.problems || []).join('; ')}`)
    }
    const contracts = {}
    for (const [k, rel] of [['request', 'out/request.json'], ['manifest', 'out/manifest.json'], ['inventory', 'out/inventory.json'], ['mapping', 'out/mapping.json'], ['plan', 'out/plan.json'], ['result', 'out/result.json']]) contracts[k] = json(rel, k)
    const { manifest, inventory, mapping, plan, result } = contracts
    // 診断で止まった run には計画も結果も無いので、連鎖の欠けで返る前に、直す場所を出す。
    for (const g of blockedGaps(inventory)) problems.push(`性質 ${property} の検証を妨げる構造 ${g.code}（層 ${g.layer}、${g.source.file}:${g.source.span}）: ${g.detail}。改善案: ${g.improvement}`)
    if (!manifest || !inventory || !mapping || !plan || !result) { problems.push('証拠の連鎖が揃わない（未証明）'); return }

    // 仕様と当該単位が検証の対象で、今の内容と同じこと。
    const files = ((manifest.payload || {}).targets || []).flatMap((t) => t.files || [])
    const scope = ((result.payload || {}).verified_scope || {}).files || []
    const fileOf = (abs) => files.find((f) => f.abs_path && path.resolve(f.abs_path) === abs)
    for (const [label, abs] of [['仕様', absSpec], ['単位', absUnit]]) {
      const f = abs && fileOf(abs)
      if (!f) { problems.push(`${label} ${abs || '(未指定)'} が証拠の manifest の対象に無い`); continue }
      if (!scope.includes(f.path) && !scope.includes(f.workspace_path)) problems.push(`${label} ${f.path} が result の verified_scope に無い`)
      if (fileHash(abs) !== f.content_hash) problems.push(`証拠が古い: ${label} ${f.path} が検証した内容と違う`)
    }

    // 性質の出典が仕様のこの ID の宣言行（traceRequiredIds が得た specLine）であること。ID を含むだけの別の行（「RF-2 … RF-1 を参照」）は流用させない。
    const inv = inventory.payload || {}
    const prop = (inv.properties || []).find((p) => p.id === property)
    if (!prop) { problems.push(`性質 ${property} が証拠の inventory に無い`); return }
    const line = Number(specLine)
    if (!Number.isInteger(line) || line < 1) { problems.push(`仕様 ${specId} の宣言行（specLine）が指定されていない`); return }
    const specLines = readFileSync(absSpec, 'utf8').split('\n')
    const decl = specDeclaration(specLines[line - 1] || '')
    // 見出しの項目は規範文が下の本文にあるので、項目の範囲に丸ごと収まる出典も認める。
    const itemEnd = decl && decl.heading ? headingItemEnd(specLines, line) : line
    const cites = decl && decl.id === specId && (inv.elements || []).filter((e) => (prop.source_ids || []).includes(e.id)).some((e) => {
      const f = files.find((x) => x.path === e.source?.file || x.workspace_path === e.source?.file)
      const m = String(e.source?.span || '').match(/^L(\d+)-L(\d+)$/)
      if (!f || !m || path.resolve(f.abs_path || '') !== absSpec) return false
      const [from, to] = [Number(m[1]), Number(m[2])]
      return (from <= line && line <= to) || (line < from && from <= to && to <= itemEnd)
    })
    if (!cites) problems.push(`性質 ${property} の出典が仕様 ${specId} の行でない`)

    // inventory の性質 → mapping → model の性質 → plan の検査と sanity。
    const rows = ((mapping.payload || {}).rows || []).filter((r) => r.property_id === property && r.model_element)
    if (!rows.length) { problems.push(`性質 ${property} が mapping でモデルに対応していない`); return }
    const runId = (manifest.meta || {}).run_id
    for (const [k, c] of Object.entries(contracts)) if (c && (c.meta || {}).run_id !== runId) problems.push(`契約 ${k} の run_id ${(c.meta || {}).run_id} が manifest の ${runId} と違う（別 run の混入）`)
    const P = plan.payload || {}
    // 計画の規則は core の check-plan の selection-count・adapter-mismatch・expected・missing-sanity と同じ。
    const selection = (P.selection || []).filter((s) => s.property_id === property)
    if (selection.length !== 1) problems.push(`性質 ${property} の plan の selection が ${selection.length} 件（ちょうど 1 件が要る）`)
    const R = result.payload || {}
    const rp = (R.properties || []).find((p) => p.id === property)
    for (const row of rows) {
      const mp = row.model_element
      // 名前の切り出しで推さず、plan の (model_id, target_id) が一意にモデルとその性質を指すことを確かめる。
      const props = (P.checks || []).filter((c) => c.kind === 'property' && c.target_id === mp)
      if (!props.length) { problems.push(`性質 ${mp} の検査が plan に無い`); continue }
      const modelIds = [...new Set(props.map((c) => c.model_id))]
      if (modelIds.length !== 1 || !modelIds[0]) { problems.push(`性質 ${mp} の検査が plan で一意のモデルを指さない（${modelIds.join(', ') || 'model_id 無し'}）`); continue }
      const modelId = modelIds[0]
      const model = json(`out/models/${modelId}.json`, `モデル ${modelId}`)
      if (!model) continue
      const M = model.payload || {}
      if (M.model_id !== modelId) problems.push(`モデル ${modelId} の記録の model_id ${M.model_id} が plan と違う（取り違え）`)
      const mprops = (M.properties || []).filter((p) => p.id === mp)
      if (mprops.length !== 1) { problems.push(`モデル ${modelId} に性質 ${mp} が一意に無い（${mprops.length} 件）`); continue }
      const mprop = mprops[0]
      if ((model.meta || {}).run_id !== runId) problems.push(`モデル ${modelId} の run_id が manifest と違う（別 run の混入）`)
      for (const c of props) {
        if (!(c.input_refs || []).includes(mprop.query_ref)) problems.push(`検査 ${c.id} の入力がモデルの query ${mprop.query_ref} でない`)
        const adapter = c.adapter || DEFAULT_ADAPTER
        const chosen = selection.length === 1 ? (selection[0].chosen || {}).tool : adapter
        if (chosen !== adapter) problems.push(`検査 ${c.id} の adapter ${adapter} が性質 ${property} の selection で選んだ ${chosen ?? '（無し）'} と違う`)
        if (c.expected !== 'unsat') problems.push(`検査 ${c.id} の expected が unsat でない（${c.expected ?? '無し'}）`)
        checkRun(c, c.expected, runId, R, adapter)
      }
      const sans = (P.sanity || []).filter((s) => s.model_property_id === mp)
      if (!sans.length && props.some((c) => sanityRequired(c.adapter || DEFAULT_ADAPTER))) problems.push(`性質 ${mp} に前提の充足（sanity）の検査が無い（空虚な成功を除けない）`)
      for (const s of sans) {
        const v = checkRun({ ...s, kind: 'sanity' }, 'sat', runId, null, s.adapter || DEFAULT_ADAPTER)
        if (v && v !== '成功') problems.push(`前提の充足（sanity）${s.id} が成功でない（${v}）`)
      }
    }
    if (!(((R.verified_scope || {}).property_ids) || []).includes(property)) problems.push(`性質 ${property} が result の verified_scope.property_ids に無い`)
    if (!rp) problems.push(`性質 ${property} が証拠の結果に無い（未証明）`)
    else if (!(rp.verdict || []).includes('検証済み')) problems.push(`性質 ${property} が検証済みでない（${(rp.verdict || []).join('・') || '判定無し'}）`)
    const ce = (R.counterexamples || []).filter((c) => !c.property_id || c.property_id === property)
    if (ce.length) problems.push(`性質 ${property} に反例がある: ${JSON.stringify(ce[0].witness ?? ce[0])}`)
    if (R.status !== '完了') problems.push(`証拠の fm-run が完了していない（${R.status || '状態無し'}）`)
  }

  function blockedGaps(inventory) {
    const entries = ((inventory && inventory.payload) || {}).verifiability || []
    return entries.filter((v) => v.property_id === property).flatMap((v) => v.gaps).filter((g) => g.handling.kind === 'blocked')
  }

  // 1 つの検査の記録を照らし、終わり方から出し直した判定を返す。result が渡れば result の記録とも比べる。
  function checkRun(item, expected, runId, R, adapter) {
    const c = json(`out/checks/${item.id}.json`, `検査 ${item.id}`)
    if (!c) return null
    const m = c.meta || {}
    const pl = c.payload || {}
    // 記録が計画のこの検査のものであること（取り違えを拒む）。
    if (pl.check_id !== item.id) problems.push(`検査 ${item.id} の記録の check_id ${pl.check_id} が plan と違う（取り違え）`)
    if (pl.kind !== undefined && pl.kind !== item.kind) problems.push(`検査 ${item.id} の記録の kind ${pl.kind} が plan の ${item.kind} と違う（取り違え）`)
    if (adapter && pl.adapter !== adapter) problems.push(`検査 ${item.id} の記録の adapter ${pl.adapter} が plan の ${adapter} と違う（取り違え）`)
    // 未実行は成功にしない。
    if (!(pl.end || {}).started || pl.unavailable_reason) problems.push(`検査 ${item.id} が実行されていない（${pl.unavailable_reason || '未開始'}）`)
    if (PROOF_ADAPTERS.includes(pl.adapter) && item.kind === 'property' && (pl.proof || {}).result !== 'proved') problems.push(`検査 ${item.id} の証明が proved でない（${(pl.proof || {}).result || '証明無し'}）`)
    if (m.run_id !== runId) problems.push(`検査 ${item.id} の run_id ${m.run_id} が manifest の ${runId} と違う（別 run の混入）`)
    for (const d of m.input_digests || []) {
      const b = read(d.path)
      if (b === null) problems.push(`検査 ${item.id} の入力 ${d.path} が無い`)
      else if (sha256(b) !== d.digest) problems.push(`検査 ${item.id} の入力 ${d.path} が検査の後に変わった（digest が違う）`)
    }
    for (const ref of item.input_refs || []) if (!(m.input_digests || []).some((d) => d.path === ref)) problems.push(`検査 ${item.id} の記録に入力 ${ref} の digest が無い`)
    const det = callCore('check-det', { checks: [{ id: item.id, kind: item.kind, end: pl.end, ...(pl.proof ? { proof: pl.proof } : {}) }] })
    const v = ((det.checks || [])[0] || {}).verdict
    if (pl.verdict !== undefined && pl.verdict !== v) problems.push(`検査 ${item.id} の記録の判定 ${pl.verdict} が終わり方から出す判定 ${v} と違う（偽の結果）`)
    if (R) {
      const rc = (R.checks || []).find((x) => x.id === item.id)
      if (!rc) problems.push(`検査 ${item.id} が result に無い`)
      else if (rc.kind !== undefined && rc.kind !== item.kind) problems.push(`result の検査 ${item.id} の kind ${rc.kind} が plan の ${item.kind} と違う（取り違え）`)
      else if (rc.verdict !== v) problems.push(`result の検査 ${item.id} の判定 ${rc.verdict} が終わり方から出す判定 ${v} と違う（偽の結果）`)
      const rp = (R.properties || []).find((p) => p.id === property)
      if (v !== '成功' && rp && (rp.verdict || []).includes('検証済み')) problems.push(`検査 ${item.id} が ${v} なのに result が性質 ${property} を検証済みにしている（偽の結果）`)
    }
    const outs = (pl.evidence_paths || []).map((p) => read(p))
    if (!outs.length || outs.some((b) => b === null)) problems.push(`検査 ${item.id} の実行の出力（evidence_paths）が無い`)
    else if (pl.adapter === 'z3' && !stdoutConsistent(outs.map((b) => b.toString('utf8')).join('\n'), expected, pl.end)) problems.push(`検査 ${item.id} の出力が終わり方（${(pl.end || {}).tool_result}）と合わない（偽の結果）`)
    return v
  }
}
