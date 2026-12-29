// ledger の写しの正本（references/api.md「写しの正本と一致のテスト」）。loom の Workflow source は他の file を import できないので、
// 下の 2 つの区間を自分の source に同じ文で写す。一致は tests/loom-copies.test.mjs が照らす。この file は Workflow の meta を持たない。

// <ledger-checks>
// 引用の照合と層の名前。ledger/scripts/canon.mjs の <ledger-checks> 区間が正本。
const QUOTE_MIN = 12
const isStr = (s) => typeof s === 'string' && s.trim().length > 0
const arr = (a) => (Array.isArray(a) ? a : [])
// repo からの相対 path で、空・.・.. の区切りを含まない。
const isRel = (f) => isStr(f) && !f.includes('\\') && !f.split('/').some((s) => s === '' || s === '.' || s === '..')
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
// 生成物の ID の層（references/api.md「段・層・todo・指摘（P1）」）。
const LAYER_IDS = Object.freeze(['goal', 'analysis', 'prd', 'spec', 'test', 'design', 'impl'])
// </ledger-checks>
// 引用が照合元のどれか 1 つに逐語で在るか（triage・flow・settle が共有する）。行番号と全ての空白を外して比べる: 空白を 1 つに畳む norm では、
// 日本語の文の途中の折り返しで正しい引用を拒む。quoteProblem の字数の下限は掛けない（「社員が予約する」のような短い正しい引用を拒む）。
const squash = (s) => stripNums(s).replace(/\s+/g, '')
function quoteFound(quote, texts) {
  const q = typeof quote === 'string' ? squash(quote) : ''
  return q !== '' && arr(texts).some((t) => squash(t).includes(q))
}
// GOAL のうち照合元に入る文: 会話で決めたこと（decisions の text。cites は空のことがある）と、goal が原文と照らした全ての引用。ほかの text は言い換えを含むので入れない。
function goalQuotes(goal) {
  if (!goal) return []
  const cited = [...goal.goal, ...goal.criteria, ...goal.constraints, ...goal.decisions, ...goal.criteria.flatMap((c) => [c.symptom, c.fail])]
  return [...goal.decisions.map((d) => d.text), ...cited.flatMap((x) => arr(x && x.cites).map((c) => c.quote))]
}
// 再発を止める提案の層の順（上ほど強い）。この配列が正本（retro の references/design.md「再発を止める提案（#332）」はこの定数を指す）。
const PREVENT_LEVELS = Object.freeze(['structure', 'type', 'lint', 'test', 'doc'])
// 段・層・指摘の重さ（references/api.md「段・層・todo・指摘（P1）」）。
// STAGE_IDS の並びに意味は無く、check 以外の段の上流から下流への順は STAGE_RANK が決める。goal は層だが、どの段も作らないので LAYER_STAGE の鍵に無い。
const STAGE_IDS = Object.freeze(['check', 'analyze', 'prd', 'spec', 'test', 'impl'])
const LAYER_STAGE = Object.freeze({ analysis: 'analyze', prd: 'prd', spec: 'spec', test: 'test', design: 'impl', impl: 'impl' })
const STAGE_LAYERS = Object.freeze(Object.fromEntries(STAGE_IDS.map((s) => [s, Object.freeze(LAYER_IDS.filter((l) => LAYER_STAGE[l] === s))])))
// 段の上流から下流への順は、段が持つ層の LAYER_IDS の位置の最小で並べたもの（生成物の層の順）。層を持たない check は鍵に無い。
const STAGE_RANK = Object.freeze(Object.fromEntries(STAGE_IDS.filter((s) => STAGE_LAYERS[s].length)
  .sort((a, b) => LAYER_IDS.indexOf(STAGE_LAYERS[a][0]) - LAYER_IDS.indexOf(STAGE_LAYERS[b][0]))
  .map((s, i) => [s, i])))
// 文書を書く段と、その段が書く文書の種類（docs/<種類>/ と文書のキーの先頭）。
const STAGE_DOC_KIND = Object.freeze({ prd: 'requirements', spec: 'specifications' })
const FINDING_SEVERITIES = Object.freeze(['block', 'high', 'medium', 'low'])

export { STAGE_IDS, STAGE_RANK, LAYER_IDS, LAYER_STAGE, STAGE_LAYERS, STAGE_DOC_KIND, FINDING_SEVERITIES }
export { PREVENT_LEVELS, isStr, arr, isRel, canon, stripNums, norm, wholeLine, fenceMask, QUOTE_MIN, QUOTE_RULE, quoteProblem, quoteFound, goalQuotes }

// 波のループの正本。呼ばない関数の本体に置き、構文だけを import で確かめる（実行しない）。rowsOk は引数で受ける（各 source が自分の段の名前で宣言する）。
async function waveLoop(A, agent, parallel, phase, log, promptFor, agents, rowsOk) {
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
}
