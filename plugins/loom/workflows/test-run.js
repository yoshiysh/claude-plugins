export const meta = {
  name: 'test-run',
  description: 'test の波を流す',
  whenToUse: 'test から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'tests', detail: 'テストの担当が、文脈に収まる分の code の単位のテストを実装より先に書く' },
  ],
  limits: { maxAgents: 20, concurrency: 3, timeoutMs: 7200000, agentTimeoutMs: 3600000, maxOutputBytes: 4000000 },
}

// <checks> ここから </checks> までは CLI（test-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
const LIMITS = { maxAgents: 20, concurrency: 3, timeoutMs: 7200000, agentTimeoutMs: 3600000, maxOutputBytes: 4000000 }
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

const WRITE_SCHEMA = {
  type: 'object',
  properties: {
    unit_id: { type: 'string' },
    written: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
    unresolved: { type: 'array', items: { type: 'string' } },
  },
  required: ['unit_id', 'written', 'notes', 'unresolved'],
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
- 台帳を書くのは CLI だけ。入力は claim と query の出力と、そこが指す path のファイルにある。出力は結果の JSON を担当の result_path に書いて submit で出す。返り値で内容を返さない。
- 読めなかったもの・決められないものは推測で埋めない。CLI の出力に無いことを前提にしない。
`

const GUIDES = {
  tests: `## あなたの役: テストの担当（test_writer、担当ごとに単位 1 つ）
query の inputs の design（単位の設計の写し）のケースを全て、実装より先にテストとして書く。inputs に cases（テストの設計のケース。id・spec_ids・covers・condition・expect・before・property）があれば、ケースはそちらが正本で、下の「inputs.cases があるとき」の規則も守る。期待値は設計と基準から決め、実装を見て合わせない。他の単位のテストや補助ファイルに頼るときは inputs.unit.test_uses で参照する。
- 単位の公開の入口に具体的な入力を与え、利用者が観測できるもの（返り値・誤りの種類・読み返せる状態・外への効果）を確かめる。内部の関数や呼び出しの順・途中のデータは確かめない。振る舞いを壊す編集で落ち、内部だけを変える編集では通るテストにするため。
- 固定のファイル（inputs.unit.pins）以外の書いたテストは、実装の前に落ち、実装の後に振る舞いを壊す変異で落ちることを、verify が固定した argv で確かめる。何も確かめないテストは差し戻される。
- inputs.unit.pins のファイルには、inputs.invariants の基準の本文が言う範囲の、今の実装の振る舞いを固定するテストを書く。期待値は今の実装を読んで、今の実装が返すものにする（設計のケースから決めない）。単位の公開の入口に具体的な入力を与え、利用者が観測できるものを確かめる規則はそのまま当てる。
- 固定のファイルは今の実装で通り、実装の後も通ることを、verify が固定した argv で確かめる。型検査と lint は固定に数えない。
- inputs.unit.repros のファイルには、inputs.symptoms の症状（text）を再現するテストを書く。症状が起きた今の実装で落ち、基準の本文（inputs.symptoms の本文）の振る舞いが成り立てば通るようにする。症状を見せた実行（shown の command と summary）と同じ、利用者が見た面（入口・出力・状態）を観測し、内部の関数や症状と別の原因を確かめない。期待値は基準の本文から決め、今の実装の出力に合わせない。再現のファイルは落ちるのが期待で、固定のファイルではない。
- 差し戻し（inputs.causes）が固定のファイルを名指さない限り、固定のファイルを書き換えない。緑の記録は実装の前にしか取れず、実装が始まった後に書き換えた固定のファイルは緑の記録を持たないので、loom が止まるため。inputs.cases があるときだけ、次の 2 つを例外にする（段の before が実装前の写しで流し直し、緑の記録を取り直すため）。どちらも、既存のテストの本文と期待値は変えない。
  - 今の本文が今のケースの条件をそのまま確かめているなら、テストの名前の ID だけを今のケースの ID に付け替える。
  - 今の本文では確かめられないなら、そのテストは変えずに、足りない before: pass のケースのテストを足す（期待値は今の実装から取る）。
- 書いてよいのは inputs の paths（repo からの相対。repo は inputs の repo）だけ。他のファイルは書かない・消さない。
- 書いた path を written に、果たせなかったことを unresolved に返す。written にはその担当の inputs.paths だけを書く。

### inputs.cases があるとき
- ケースの id（例 TC-3-9f2c1a）を hash まで含めて、そのケースを確かめるテストの名前に必ず入れる。関数名では - を _ に替える（例 test_TC_3_9f2c1a_accepts）。表の各行と、入れ子の末端のテストの名前にも入れる。verify は末端のテストの名前だけを数え、親の名前や本文の ID は数えない。
- 全てのファイルに、その単位のケースのテストを置く。固定のファイル（inputs.unit.pins）には before: pass のケースだけを、ほかのファイルには before: fail のケースを 1 つ以上置く。1 つの ID を複数のファイルに書いてよい。
- 固定のファイルのケースは、ID と条件だけを設計から取り、期待値は今の実装から取る。
- 固定でないファイルに前からあるテストは、いつ誰が書いたかでなく、今の単位の設計（設計の文書、inputs.partitions の範囲と quote、inputs.cases）が言う振る舞いとの関係で扱う。
  - 期待が食い違うテストは、ケースに同じ条件が無くても、今の設計に合わせて直すか、置き換えるか、確かめる振る舞いがもう無ければ消す。例: 上限を 100 から 200 に変えたら、「101 件を拒む」は 101 のケースが無くても食い違う。
  - 食い違わないテストは、名前の ID が inputs.cases に無くても残す。設計が触れていない振る舞いのテストは、食い違いに数えない。
  - inputs.causes が名指すテストは直してよい。
- まだ無い実装はケースの中で import し、読めることと公開の口が在ることを assertion で確かめる。ファイルの先頭の import が失敗すると全てのケースが未収集になり、assertion で包まない import の失敗はテスト自体のエラーになるため。
- ケースに property（statement・range・runs・seed）があれば、範囲・実行数・seed をコードで固定し、落ちたときの文に seed と反例の値を入れる。`,
}

const promptFor = (w, waveId) => `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 ${w.stage}、波 ${waveId}）
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
node ${sq(A.cli)} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --wave ${sq(waveId)} --model ${sq(w.model)} --effort ${sq(w.effort)} --stage ${sq(w.stage)}
### 手順
1. 取る命令を流す。出力が done: true なら手順を終えて返り値を返す。終了状態 3（lock 待ち切れ）なら同じ命令を流し直す。
2. 出力の tasks の担当ごとに、query（claim と同じ --state・--call・--worker に --task <担当の id> を足す）で入力を引く。
3. 受け持ちのテストファイルを書き、結果の JSON を task の result_path に Write ツールで書いて submit_cmd の末尾に --task <担当の id> を足して Bash で流す。
4. ok が false で dropped が false なら、problems を読んで直して出し直す。
5. 1 に戻る。claim が done を返すまで繰り返す。
### 返り値
気づいたこと（notes）と、最後の claim の done の出力にある制御の印だけ。
- 出力に next_wave があれば、next_wave_id に next_wave.id を、rows に next_wave.rows を、書き換えずにそのまま入れる。
- 出力の halt が true なら、halt に true を入れる。
${GUIDES[w.stage]}
### 結果の形（JSON Schema）
${JSON.stringify(WRITE_SCHEMA)}`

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
