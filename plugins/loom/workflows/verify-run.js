export const meta = {
  name: 'verify-run',
  description: 'verify の波を流す',
  whenToUse: 'verify から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'e2e', detail: '実行役が成果物を通しで実行し、証拠を残して後片付けする' },
    { title: 'power', detail: '実行役が変異の案を出し、測定を吟味する' },
    { title: 'repro', detail: '実行役が振る舞いの指摘を実際に動かして再現する' },
  ],
  limits: { maxAgents: 20, concurrency: 3, timeoutMs: 7200000, agentTimeoutMs: 3600000, maxOutputBytes: 4000000 },
}

// <checks> ここから </checks> までは CLI（verify-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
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
// 生成物の ID の層（references/api.md「段・層・todo・指摘（P1）」）。
const LAYER_IDS = Object.freeze(['goal', 'analysis', 'prd', 'spec', 'test', 'design', 'impl'])
// </ledger-checks>

const EVIDENCE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    description: { type: 'string' },
  },
  required: ['path', 'description'],
}
// 数値の基準の吟味の形（#329。references/design.md「数値の判定（#329）」）。意味の検査（sound の条件）は numeric.mjs の reviewProblems。
const NUMERIC_REVIEW_PROPS = {
  verdict: { type: 'string', enum: ['sound', 'inconclusive'] },
  limiter: { type: 'string' },
  checks: { type: 'object', properties: { both_sides_tuned: { type: 'boolean' }, within_limits: { type: 'boolean' }, reproducible: { type: 'boolean' }, matters: { type: 'boolean' } }, required: ['both_sides_tuned', 'within_limits', 'reproducible', 'matters'] },
  summary: { type: 'string' },
}
const NUMERIC_REVIEW_REQUIRED = ['verdict', 'limiter', 'checks', 'summary']
const NUMERIC_REVIEW_SCHEMA = {
  type: 'object',
  properties: { finding_id: { type: 'string' }, ...NUMERIC_REVIEW_PROPS, notes: { type: 'string' } },
  required: ['finding_id', ...NUMERIC_REVIEW_REQUIRED, 'notes'],
}
// 変異の案（#326）と、scripts が測った基準ごとに 1 件の数値の基準の吟味（#329）。段 e2e と power が同じ形で出す。
const PLAN_PROPS = {
  mutants: { type: 'array', items: { type: 'object', properties: { unit: { type: 'string' }, path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' }, why: { type: 'string' } }, required: ['unit', 'path', 'find', 'replace', 'why'] } },
  numeric_reviews: { type: 'array', items: { type: 'object', properties: { criterion: { type: 'string' }, ...NUMERIC_REVIEW_PROPS }, required: ['criterion', ...NUMERIC_REVIEW_REQUIRED] } },
}
// 段の full（references/design.md「段の実装の後の実行」）の、変異の案と測定の吟味だけの結果の形。
const POWER_SCHEMA = { type: 'object', properties: { ...PLAN_PROPS, notes: { type: 'string' } }, required: ['mutants', 'numeric_reviews', 'notes'] }
const E2E_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['passed', 'failed', 'not_applicable'] },
    summary: { type: 'string' },
    commands: { type: 'array', items: { type: 'string' } },
    cleanup_done: { type: 'boolean' },
    evidence: { type: 'array', items: EVIDENCE_ITEM_SCHEMA },
    notes: { type: 'string' },
    // 実装の前に落ちたテストのファイルごとの落ちた理由（#326。references/design.md「テストの検出力」）。
    reasons: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, verdict: { type: 'string', enum: ['intended', 'defect', 'environment'] }, quote: { type: 'string' } }, required: ['path', 'verdict', 'quote'] } },
    ...PLAN_PROPS,
  },
  required: ['outcome', 'summary', 'commands', 'cleanup_done', 'evidence', 'notes', 'reasons', 'mutants', 'numeric_reviews'],
}
// 1 つの単位に出せる変異の数の上限。
const MAX_MUTANTS_PER_UNIT = 3
const REPRO_SCHEMA = {
  type: 'object',
  properties: {
    finding_id: { type: 'string' },
    verdict: { type: 'string', enum: ['reproduced', 'not_reproduced', 'not_applicable'] },
    evidence_level: { type: 'integer', enum: [1, 2, 3, 4, 5] },
    command: { type: 'string' },
    summary: { type: 'string' },
    cleanup_done: { type: 'boolean' },
    evidence: { type: 'array', items: EVIDENCE_ITEM_SCHEMA },
    notes: { type: 'string' },
  },
  required: ['finding_id', 'verdict', 'evidence_level', 'command', 'summary', 'cleanup_done', 'evidence', 'notes'],
}
// 実験で決まる問いの結果の形（#330。references/design.md「実験（#330）」）。意味の検査（登録済みの選択肢との一致・証拠）は verify-core.mjs の submitExperiment。
const EXPERIMENT_SCHEMA = {
  type: 'object',
  properties: {
    finding_id: { type: 'string' },
    status: { type: 'string', enum: ['decided', 'undecided'] },
    option: { type: 'string' },
    observed: { type: 'string' },
    command: { type: 'string' },
    summary: { type: 'string' },
    cleanup_done: { type: 'boolean' },
    evidence: { type: 'array', items: EVIDENCE_ITEM_SCHEMA },
    notes: { type: 'string' },
  },
  required: ['finding_id', 'status', 'option', 'observed', 'command', 'summary', 'cleanup_done', 'evidence', 'notes'],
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
- repo のソースコード・テストファイルは編集しない（検証のための実行と証拠の保存、一時資源の後片付けだけを行う）。
`

// 段 e2e と power が共有する手引き。
const PLAN_GUIDE = `- 数値の基準の吟味（numeric_reviews）: inputs.numeric の基準ごとに 1 件 { criterion, verdict, limiter, checks, summary } を出す（inputs.numeric が空なら空の配列）。scripts は回数・中央値と範囲・エラー数・処理が走ったか・単位と条件の一致・閾値と比べを既に判定して inputs.numeric に載せている（log_path に各回の出力）。あなたは判断だけを行う。limiter は結果を決めている制限要因（CPU・I/O・ネットワーク・ロックなど）を名指し、名指せなければ空にして verdict を inconclusive にする。checks は、両側を同じに調整したか（both_sides_tuned）、限界（実行環境の上限）を超えていないか（within_limits）、ログから結果が再現していると読めるか（reproducible）、利用者の基準にとって重要な差か（matters）。全て true で limiter があるときだけ verdict を sound にする。数値や判定を書き換えない。
- 変異（mutants）: inputs.tests.argv があるときだけ、inputs.tests.units の単位ごとに 0〜${MAX_MUTANTS_PER_UNIT} 件の { unit, path, find, replace, why } を出す。変異は、設計のケースの観測できる振る舞いを壊す最小の編集（誤った値、効果の抜けか重なり）で、path はその単位の paths のファイル、find はそのファイルにちょうど 1 回現れる空でない文字列、replace は find と違う文字列、why に壊すケースと振る舞いを書く。inputs.tests.units の単位の tests に固定のファイル（inputs.design.units のその単位の pins）があるときは、invariants が空でも、その単位には 1 件以上出す。invariants が空でなければ、その基準の本文が言う範囲の、観測できる振る舞いを壊す最小の編集を選ぶ。repo のファイルは変えない（変異は CLI が写しに当てて流す）。inputs.tests.argv が無ければ mutants は空の配列にする。`
const GUIDES = {
  e2e: `## あなたの役: 通しの実行役（runner、段 e2e）
query の inputs（repo・design・evidence_dir）を読み、成果物を利用者と同じ経路で一度通しで実行する。
- 実行したコマンドと標準出力・標準エラー・出力物の写しを inputs.evidence_dir の中（例: evidence/e2e.log）に保存する。
- 作業用に作った一時ファイル・プロセス等を後片付けし、後片付けの後も inputs.evidence_dir の証拠ファイルが残っていることを確かめてから cleanup_done: true で submit する。
- 実行するものが無い成果物（文書だけ等）は outcome: "not_applicable" とし、理由を summary に書く。
- outcome が passed / failed のときは evidence を 1 件以上挙げ、path には evidence/<ファイル名>（または inputs.evidence_dir 配下の絶対パス）を書く。
- 落ちた理由（reasons）: inputs.tests.before の各ファイル（実装の前に、そのファイルだけを置いた写しでテストの argv が 0 以外で終わったもの）ごとに 1 件、ログ（log_path）を読んで { path, verdict, quote } を出す。verdict は、設計のケースの振る舞いが無いことで落ちた（設計がその単位の paths に置く実装のモジュールや関数がまだ無いことによる import の失敗を含む）なら intended、テストの欠陥で落ちた（構文の誤り、設計に無い path の import、テスト自身の fixture の誤り、期待値の誤り）なら defect、テストの外の環境で落ちた（依存の欠け、権限、外部の資源、写しの環境）なら environment。quote はそのログからの逐語の写し。inputs.tests.before に無いファイルの理由は出さない。固定のファイル（設計の pins。実装の前に通るのが期待のテスト）は inputs.tests.before に入らないので、その理由は出さない。
- inputs.tests.argv が無ければ reasons は空の配列にする。
${PLAN_GUIDE}`,
  power: `## あなたの役: 変異の案と測定の吟味の役（runner、段 power）
query の inputs（repo・design・tests・numeric）を読み、変異の案（mutants）と数値の基準の吟味（numeric_reviews）だけを出す。成果物は動かさず、証拠も残さない。
${PLAN_GUIDE}`,
  repro: `## あなたの役: 振る舞いの指摘の再現役（runner、段 repro）
query の inputs（repo・finding・evidence_dir）を読み、指摘された振る舞いが実際に起きるかを動かして確かめる。
- 再現できたら verdict: "reproduced"、evidence_level は 4（実行した）または 5（動いている成果物で再現した）とし、再現ログ等の証拠を inputs.evidence_dir に残して後片付け後に submit する。
- 再現できなかったら verdict: "not_reproduced"、evidence_level は 1〜3 とし、試したコマンドと結果を summary に書く。
- inputs.finding の origin が "symptom" のときは、claim が利用者の依頼の症状（実装の前の今の実装で起きるはずのもの）。今の repo で症状と同じ面（入口・出力・状態）を動かして起きるかを確かめる。起きなければ、引き金の合成・条件の絞り込み・計測を試してから not_reproduced とし（試し尽くす前に返さない）、証拠には試した引き金・条件・計測ごとのコマンドと結果を書く。症状を直すための編集や repo の変更はしない。
- inputs.finding の origin が "numeric" のときは、設計の前の数値の基準値（今の実装の測定）の吟味で、結果の形は下の「数値の基準値の吟味の形」。inputs.numeric（scripts が測った基準側の要約と log_path）を読み、判断だけを行う（コマンドは実行しなくてよい）。limiter（制限要因）を名指せなければ空にして verdict を inconclusive にする。checks（both_sides_tuned・within_limits・reproducible・matters）が全て true で limiter があるときだけ sound。
- inputs.finding の origin が "experiment" のときは、利用者に聞かず動かして決める問い（finding.question）で、結果の形は下の「実験の結果の形」。次の順で進める。
  1. まず、動かして決まる問いかを判断する。動かせない・価値判断や好みが決め手・観測が finding.outcomes のどれにも当たらない・観測が割れて決まらないときは status: "undecided"、option は空、理由を summary に書く（決まらないと返すのは失敗でない。選択肢を作らない・近いものに寄せない）。
  2. 決まるなら finding.observation のとおりに動かす。プロトタイプ・測定は inputs.experiment_dir の下に置き、repo のファイルは変えない（変えると出力が落ちる）。証拠（ログ・測定の出力）を inputs.evidence_dir に残し、後片付けをする。
  3. 見たことを observed に書き、finding.outcomes の observed と照らして当たる option を 1 つ選び status: "decided" にする。option は outcomes に登録済みの文字列のまま書く。コマンド（command）と証拠を要る。
- 実行できる対象が無い指摘は verdict: "not_applicable"、evidence_level は 1〜3 とし、理由を summary に書く。`,
}
const SCHEMAS = { e2e: E2E_SCHEMA, power: POWER_SCHEMA, repro: REPRO_SCHEMA }
// 段の既定の形のほかに、担当の種類で出す形（repro 段の origin が numeric の担当は NUMERIC_REVIEW_SCHEMA）。
const EXTRA_SCHEMAS = { repro: { numeric: ['数値の基準値の吟味の形（origin が numeric の担当）', NUMERIC_REVIEW_SCHEMA], experiment: ['実験の結果の形（origin が experiment の担当）', EXPERIMENT_SCHEMA] } }

const promptFor = (w, waveId) => `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 ${w.stage}、波 ${waveId}）
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
node ${sq(A.cli)} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --wave ${sq(waveId)} --model ${sq(w.model)} --effort ${sq(w.effort)} --stage ${sq(w.stage)}
### 手順
1. 取る命令を流す。出力が done: true なら手順を終えて返り値を返す。終了状態 3（lock 待ち切れ）なら同じ命令を流し直す。
2. 出力の tasks の担当ごとに、query（claim と同じ --state・--call・--worker に --task <担当の id> を足す）で入力を引く。
3. 実行・証拠の保存・後片付けを行い、結果の JSON を task の result_path に Write ツールで書いて submit_cmd の末尾に --task <担当の id> を足して Bash で流す。
4. ok が false で dropped が false なら、problems を読んで直して出し直す。
5. 1 に戻る。claim が done を返すまで繰り返す。
### 返り値
気づいたこと（notes）と、最後の claim の done の出力にある制御の印だけ。
- 出力に next_wave があれば、next_wave_id に next_wave.id を、rows に next_wave.rows を、書き換えずにそのまま入れる。
- 出力の halt が true なら、halt に true を入れる。
${GUIDES[w.stage]}
### 結果の形（JSON Schema）
${JSON.stringify(SCHEMAS[w.stage])}${Object.values(EXTRA_SCHEMAS[w.stage] || {}).map(([title, schema]) => `\n### ${title}\n${JSON.stringify(schema)}`).join('')}`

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
