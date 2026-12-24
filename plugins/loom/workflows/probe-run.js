export const meta = {
  name: 'probe-run',
  description: 'probe の波を流す',
  whenToUse: 'probe から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'plan', detail: '意図が無い問いのときだけ計画役が仮説と検証意図を立てる' },
    { title: 'exam', detail: '判定役が開いた意図を束で取り、根拠の事実と読めるファイルから閉集合で判定する' },
    { title: 'judge', detail: '確認役が別モデルで判定の確認と根本原因の束ねを行う' },
  ],
  limits: { maxAgents: 12, concurrency: 4, timeoutMs: 3600000, agentTimeoutMs: 3000000, maxOutputBytes: 1000000 },
}

// <checks> ここから </checks> までは CLI（probe-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
const LIMITS = { maxAgents: 12, concurrency: 4, timeoutMs: 3600000, agentTimeoutMs: 3000000, maxOutputBytes: 1000000 }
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
// 原因の 5 つの層（AUDIT_LAYERS）と、戻す先の 4 つの層（ROUTE_LAYERS）。
const AUDIT_LAYERS = ['方針', '要求', '方式設計', '詳細設計', '実装']
const ROUTE_LAYERS = ['目標', '設計', '実装', '進め方']
// 原因の層を、戻す先の層に写す。
const LAYER_MAP = { 方針: '目標', 要求: '目標', 方式設計: '設計', 詳細設計: '設計', 実装: '実装' }
// 生成物の ID の層（references/api.md「段・層・todo・指摘（P1）」）。
const LAYER_IDS = Object.freeze(['goal', 'analysis', 'prd', 'spec', 'test', 'design', 'impl'])
// </ledger-checks>

const SEVERITIES = ['HIGH', 'MEDIUM', 'LOW']
const CONFIDENCES = ['high', 'medium', 'low']
const CLAIM_KINDS = ['doc_mismatch', 'behavior']
const AUDIT_EVIDENCE_LEVELS = [1, 2, 3]
const CONFIRM_VERDICTS = ['agree', 'disagree', 'unverifiable']

function checkPlannedIntents(rep, knownFactIds) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const xs = arr(rep.intents)
  if (!xs.length) p.push('intents が 0 件')
  xs.forEach((it, i) => {
    const w = `intents[${i}]`
    if (!it || typeof it !== 'object') { p.push(`${w} が object でない`); return }
    const bs = arr(it.basis)
    if (!bs.length) p.push(`${w}: basis が空`)
    for (const id of bs) if (!knownFactIds.has(id)) p.push(`${w}: 実在しない事実 id: ${id}`)
    if (!isStr(it.hypothesis)) p.push(`${w}: hypothesis が空`)
    if (!ROUTE_LAYERS.includes(it.layer)) p.push(`${w}: layer が ${ROUTE_LAYERS.join('・')} のどれでもない: ${it.layer}`)
  })
  return p
}

function checkGroups(rep, keys) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const count = new Map()
  const gids = new Set()
  if (!Array.isArray(rep.groups)) p.push('groups が配列でない')
  for (const g of arr(rep.groups)) {
    if (!g || typeof g !== 'object') { p.push('群が object でない'); continue }
    if (!isStr(g.id) || gids.has(g.id)) p.push(`群の id が空か重複: ${g.id}`)
    gids.add(g.id)
    if (!isStr(g.root_cause)) p.push(`群 ${g.id} の root_cause が空`)
    if (!LAYER_IDS.includes(g.layer)) p.push(`群 ${g.id} の layer が不正`)
    if (!arr(g.keys).length) p.push(`群 ${g.id} の keys が空`)
    for (const k of arr(g.keys)) count.set(k, (count.get(k) || 0) + 1)
  }
  for (const k of arr(rep.unassigned)) count.set(k, (count.get(k) || 0) + 1)
  for (const k of count.keys()) if (!keys.includes(k)) p.push(`実在しない key: ${k}`)
  for (const k of keys) if (!count.has(k)) p.push(`どの群にも無い key: ${k}`)
  for (const [k, n] of count) if (n > 1) p.push(`2 つ以上の群にある key: ${k}`)
  return p
}
// </checks>

// ---------------- 起動 ----------------
const A = typeof args === 'string' ? JSON.parse(args) : args
const agents = []
const spentNow = () => { const v = typeof budget !== 'undefined' && budget && typeof budget.spent === 'function' ? budget.spent() : null; return typeof v === 'number' && Number.isFinite(v) ? v : null }
const spentStart = spentNow()
const tokens = () => { const end = spentNow(); return spentStart === null || end === null ? null : end - spentStart }
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const COMMON = `
## 共通の前提
- 台帳を書くのは CLI だけ。入力は claim と query の出力と、そこが指す読めるファイル（readable_files）にあり、出力は結果の JSON を result_path に書いて submit で出す。
- 対象ファイルや写しを変えない。書いてよいのは claim が渡した result_path だけ。
- 読めなかったもの・決められないものは推測で埋めない。
- 引用は読めるファイルの本文からの逐語の写しにする（readable_files が空のときは、basis・related の事実の本文から逐語で引用する）。${QUOTE_RULE}
`

const GUIDES = {
  plan: `#### kind: plan（仮説と検証意図の計画）
query の inputs の facts（出来事・根拠の事実）と plan_guide から、原因を確かめる検証意図を立てる。
結果は { intents: [{ basis: [事実の id], hypothesis: 仮説の文, layer: ${ROUTE_LAYERS.join('|')}, look_at: [見る対象] }] }。`,
  exam: `#### kind: exam（意図の束の判定）
claim は開いた意図の束を返す。各意図の inputs（query で取得）の guide・verdicts（閉集合）・basis・related・readable_files に従って判定する。
結果は { verdict, summary, quote, support?: [事実の id], obligation?, layer?, prevention?: { level, proposal, evidence_event, why_not_higher?, deep_dig?, cheap_signal? }（guide が求めたときだけ）, added_findings?: [{ claim, quote, layer, obligation?, severity, confidence, claim_kind, evidence_level, locations: [{ unit?, quote }] }] }。
verdict は必ずその意図の verdicts の中から選ぶ。`,
  judge: `#### kind: judge（別モデルによる確認・束ね）
担当の kind が confirm なら、対象の判定を本文に当たって確かめ { verdict: agree|disagree|unverifiable, quote, reason, obligation?, layer?, claim_kind?, evidence_level? } を返す（引用が本文に逐語でなければ unverifiable として受理される）。
担当の kind が group なら、確定した指摘の key を全てちょうど 1 つの群か unassigned に入れ { groups: [{ id, layer, root_cause, keys }], unassigned: [] } を返す。`,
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
### 結果の形
${GUIDES[w.stage]}`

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
