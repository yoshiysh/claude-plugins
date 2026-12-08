// goal の CLI（references/design.md「CLI」「次の 1 手」「役と波」「回答」）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// main(argv) は同期で { code, output } を返し、直接起動されたとき（と stateDir の入口から呼ばれたとき）は runMain が出力と終了状態にする。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LedgerError, MAX_ATTEMPTS, addEvent, openLedger, sq, submitCmd } from '../../ledger/scripts/api.mjs'
import { C, allIds, contractOf, framePathProblems, freeAnswerId, itemsText, ledgerProblems, sha, sourcesOf, statusOf, unmetQuestions } from './goal-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const ROLE = 'goal_checker'
const STEP = 'goal'
const TASK_ID = 'goal'
const GOAL_FILE = 'goal.json'
const STATUS_FILE = 'status.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'
// 入力の旗と台帳の texts・inputs の欄。前後の空白を除く本文（goal・request・decisions・spec）と、そのまま読む本文（criteria・constraints）。
const INPUT_KEYS = ['goal', 'request', 'decisions', 'spec', 'criteria', 'constraints']
const TRIMMED = new Set(['goal', 'request', 'decisions', 'spec'])
const REPEAT = new Set(['target', 'context'])
const FLAGS = {
  init: ['state', 'goal', 'request', 'decisions', 'spec', 'criteria', 'constraints', 'target', 'context', 'repo', 'roles'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  answer: ['state', 'id', 'file', 'text'],
  status: ['state'],
}

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (REPEAT.has(m[1])) (o[m[1]] = o[m[1]] || []).push(argv[i + 1])
    else if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    else o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => {
  if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`)
  return o[k]
}
const read = (f) => readFileSync(f, 'utf8')
const fileSha = (f) => sha(readFileSync(f))
const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const realOr = (p) => { try { return realpathSync(p) } catch { return p } }
const textOf = (k, raw) => (TRIMMED.has(k) ? raw.trim() : raw)

const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const validate = (L) => ledgerProblems(L)
const writeStatus = (H, L) => H.writeContract(STATUS_FILE, statusOf(L))
const persist = (H, L) => { H.save(L); writeStatus(H, L) }

// 台帳の本文から、readGoalFiles に渡す本文を作る（criteria・constraints は項目から戻す）。
const checkTexts = (L) => ({ goal: L.texts.goal, request: L.texts.request, decisions: L.texts.decisions, spec: L.texts.spec, criteria: L.texts.criteria, constraints: L.texts.constraints })
// 今の引用元: 台帳の本文を出発点に、受け付けた入力ファイル（inputs が null でないもの）のうち sha が変わったものだけを読み直した本文で上書きする。
// 読めないファイルは読み直さない（next の 2 が受ける）。changed は [欄, 今の sha] の配列で、照らして通ったら呼ぶ側が inputs の sha を更新する。
function currentTexts(L) {
  const t = checkTexts(L)
  const changed = INPUT_KEYS.filter((k) => L.inputs[k] && existsSync(L.inputs[k].path)).map((k) => [k, fileSha(L.inputs[k].path)]).filter(([k, h]) => h !== L.inputs[k].sha)
  for (const [k] of changed) t[k] = textOf(k, read(L.inputs[k].path))
  return { t, changed }
}
// 照らして通った本文の、読み直した入力の sha を台帳に入れる（except は回答が自分で inputs を決める欄）。
function takeChanged(L, changed, except = []) {
  for (const [k, h] of changed) if (!except.includes(k)) L.inputs[k].sha = h
  if (changed.length) addEvent(L, { stage: STEP, kind: 'sources_changed', text: `引用元のファイルが変わった: ${changed.map(([k]) => k).join('・')}（目標の照合からやり直す）` })
}
// 本文を照らす。通れば項目、通らなければ problems つきで拒む。
function checkFrame(t, L, message) {
  const g = C.readGoalFiles(t)
  const pp = framePathProblems(g, { repo: L.repo, targets: L.targets, contexts: L.contexts })
  if (g.problems.length || pp.length) throw fail(message, { problems: [...g.problems, ...pp] })
  return g
}
// 照らし済みの本文と項目を台帳に入れ、照合をやり直す状態にする。
function setFrame(L, t, g) {
  L.texts = { goal: t.goal, request: t.request, decisions: t.decisions, spec: t.spec, criteria: itemsText(g.criteria), constraints: itemsText(g.constraints) }
  L.items = { goal: g.goal, criteria: g.criteria, constraints: g.constraints }
}
function applyFrame(L, t, g) {
  setFrame(L, t, g)
  resetMatch(L)
}
// answered は答えた O<n> の id（照合のやり直しは次の next が呼び出しを開くときまで遅らせる）。
function resetMatch(L) {
  L.match = { done: false, unmet: [], answered: [] }
  L.task = { claimed: false, done: false }
  L.attempts = 0
}
// 入力ファイルが stateDir の中にあれば（path か realpath で）拒む。stateDir は path.resolve だけで比べる（node:fs に渡さない）。
function rejectInside(stateArg, files) {
  const root = path.resolve(stateArg)
  const bad = files.filter((f) => inside(root, path.resolve(f)) || inside(root, realOr(path.resolve(f))))
  if (bad.length) throw fail('入力ファイルが stateDir の中にある（stateDir の外に置く。台帳は作っていない・変えていない）', { inside: bad })
}
function rolesOf(o) {
  const base = JSON.parse(read(path.join(HERE, 'roles.json')))
  if (o.roles === undefined) return base
  let over
  try { over = JSON.parse(read(o.roles)) } catch (e) { throw fail(`--roles のファイルを JSON として読めない: ${o.roles}（${e.message}）`) }
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObj(over)) throw fail('--roles のファイルは役の名前から { model, effort } への object')
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (!Object.hasOwn(base, k)) throw fail(`--roles に知らない役: ${k}（役は ${Object.keys(base).join('・')}）`)
    if (!isObj(v)) throw fail(`--roles の役 ${k} の値が object でない`)
    out[k] = { ...base[k], ...v }
  }
  for (const [k, v] of Object.entries(out)) if (typeof v.model !== 'string' || !v.model || typeof v.effort !== 'string' || !v.effort) throw fail(`役 ${k} の model か effort が空`)
  return out
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  need(o, 'goal')
  need(o, 'request')
  const repo = path.resolve(o.repo ?? process.cwd())
  const files = Object.fromEntries(INPUT_KEYS.filter((k) => o[k] !== undefined).map((k) => [k, path.resolve(o[k])]))
  const targets = (o.target || []).map((p) => path.resolve(p))
  const contexts = (o.context || []).map((p) => path.resolve(p))
  const missing = [repo, ...Object.values(files), ...targets, ...contexts].filter((p) => !existsSync(p))
  if (missing.length) throw fail('読めないファイルがある（台帳は作っていない）', { stop: 'blocked', cause: 'input', missing })
  rejectInside(stateArg, Object.values(files))
  const t = Object.fromEntries(INPUT_KEYS.map((k) => [k, files[k] ? textOf(k, read(files[k])) : TRIMMED.has(k) ? null : '']))
  const g = checkFrame(t, { repo, targets, contexts }, '目標・基準・制約に、引用か path の照合を通らない項目がある（台帳は作っていない。直して init をやり直す）')
  const L = {
    version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null,
    questions: [], repo, targets, contexts, texts: null, items: null,
    inputs: Object.fromEntries(INPUT_KEYS.map((k) => [k, files[k] ? { path: files[k], sha: fileSha(files[k]) } : null])),
    answers: [], roles: rolesOf(o),
  }
  applyFrame(L, t, g)
  const H = ledgerOf(o)
  H.withLock(() => {
    H.init(L)
    writeStatus(H, L)
  })
  return { ok: true, state: path.resolve(stateArg) }
}

// ---------------- next ----------------
function stop(H, L, stopName, reasons, { cause, questions = [], extra = {} } = {}) {
  L.stopped = { stop: stopName, reasons, ...(cause ? { cause } : {}) }
  L.questions = questions
  persist(H, L)
  return { stop: stopName, reasons, questions, ...(cause ? { cause } : {}), ...extra }
}
function cmdNext(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    // 1. 開いた呼び出しがあれば同じ args を返す。
    if (P) return { step: P.step, call_id: P.call_id, args: P.args, estimate_agents: P.workers.length }
    // 2. 受け付けた入力ファイルが読めない。
    const live = INPUT_KEYS.filter((k) => L.inputs[k])
    const missing = live.map((k) => L.inputs[k].path).filter((f) => !existsSync(f))
    if (missing.length) return stop(H, L, 'blocked', ['受け付けた入力ファイルが読めない（置き直して next を流す）'], { cause: 'input', extra: { missing } })
    // 3. 引用元の変化。照合を通れば差し替えてやり直し、通らなければ台帳の本文を変えずに止まる。
    const { t, changed } = currentTexts(L)
    if (changed.length) {
      let g
      try { g = checkFrame(t, L, '') } catch (e) {
        H.removeContract(GOAL_FILE)
        return stop(H, L, 'blocked', [`引用元のファイルが変わり、引用か path の照合を通らない: ${changed.map(([k]) => L.inputs[k].path).join(', ')}（直すか元に戻して next を流す）`], { cause: 'input', extra: { problems: e.extra.problems } })
      }
      applyFrame(L, t, g)
      takeChanged(L, changed)
      H.removeContract(GOAL_FILE)
    }
    // 4. 提出の無い呼び出しが続いた（環境の失敗）。止めるときに数を戻す。
    if (L.fail_streak >= 2) {
      L.fail_streak = 0
      return stop(H, L, 'blocked', ['照合役の提出が無い呼び出しが 2 回続いた（環境の失敗。原因を直して next を流す）'], { cause: 'failure' })
    }
    // O<n> に答えた後は、照合をやり直す（答えた全ての回答を 1 回の照合で受ける）。
    if (L.match.done && (L.match.answered || []).length) resetMatch(L)
    // 5・6. 照合済み。契約を書く。
    if (L.match.done) {
      const contract = contractOf(L)
      H.writeContract(GOAL_FILE, contract)
      if (!L.match.unmet.length) return stop(H, L, 'complete', ['目標・基準・制約が、依頼文・決定の記録・仕様の求める成果を全て受け止めている'], { extra: { version: contract.version } })
      return stop(H, L, 'needs_input', ['依頼文・決定の記録・仕様が求める成果のうち、目標・基準・制約のどの項目も受け止めていないものがある'], { questions: unmetQuestions(L.match.unmet), extra: { version: contract.version } })
    }
    // 7. 照合役の提出が試行の上限まで照合に落ちた。
    if (L.attempts >= MAX_ATTEMPTS) {
      return stop(H, L, 'needs_input', [`目標の照合役の提出が照合に ${L.attempts} 回落ちた（理由は出来事 rejected_output）`], { questions: [{ id: 'attempts:goal', text: '照合役の提出が照合に落ち続けた。入力を確かめて answer --id attempts:goal --text で試行を戻すと、照合をやり直す' }] })
    }
    // 8. 照合の呼び出しを開く。
    return openCall(H, L, o)
  })
}
function openCall(H, L, o) {
  const r = L.roles[ROLE]
  const row = { id: 'W1', role: ROLE, model: r.model, effort: r.effort, stage: STEP }
  const call = `C${L.calls.length + 1}`
  const cli = H.writeLauncher(CLI_PATH, 'goal-cli.mjs')
  const args = { state: path.resolve(need(o, 'state')), callId: call, wave: { id: 1, rows: [row] }, cli }
  L.pending = { call_id: call, step: STEP, wave_id: 1, workers: [row], launched: [{ id: 1, step: STEP, workers: [row] }], next: null, claims: 0, submits: 0, accepted: 0, hints: [], args, events_at: L.events.length }
  L.task = { claimed: false, done: false }
  L.stopped = null
  L.questions = []
  persist(H, L)
  return { step: STEP, call_id: call, args, estimate_agents: 1 }
}

// ---------------- 呼び出しの枠（ledger の ingest・claim・query・submit への hook） ----------------
function cmdIngest(o) {
  const H = ledgerOf(o)
  let rejected = []
  const L = H.ingest({ call: need(o, 'call'), resultFile: path.resolve(need(o, 'result')) }, {
    validate,
    progressOf: () => 'submits',
    promote: () => {},
    closeWave: (X) => {
      rejected = X.events.slice(X.pending.events_at || 0).filter((e) => e.kind === 'rejected_output').map((e) => e.text)
      X.task.claimed = false
    },
  })
  writeStatus(H, L)
  return { ok: true, rejected }
}
function cmdClaim(o) {
  const H = ledgerOf(o)
  return H.claim(o, {
    validate,
    take: (L, P, { w }) => {
      if (L.task.done || L.match.done) return { ok: true, done: true }
      L.task.claimed = true
      P.claims += 1
      const query = [process.execPath, P.args.cli, 'query', '--state', P.args.state, '--call', P.call_id, '--worker', w.id].map(sq).join(' ')
      return { ok: true, task: { id: TASK_ID, query_cmd: query, result_path: H.resultPath(P.call_id, w.id, TASK_ID), submit_cmd: submitCmd(P.args.state, P.call_id, w, P.args.cli) } }
    },
  })
}
const itemOf = (c) => ({ id: c.id, text: c.text })
function cmdQuery(o) {
  const H = ledgerOf(o)
  const inputs = H.query(o, {
    validate,
    inputs: (L) => ({
      goal: L.texts.goal, items: L.items.goal.map(itemOf), criteria: L.items.criteria.map(itemOf), constraints: L.items.constraints.map(itemOf),
      request: L.texts.request, decisions: L.texts.decisions, ...(L.texts.spec != null ? { spec: L.texts.spec } : {}), item_ids: allIds(L.items),
    }),
  })
  return { ok: true, task: TASK_ID, inputs }
}
function cmdSubmit(o) {
  const H = ledgerOf(o)
  let saved = null
  const out = H.submit(o, {
    validate,
    accept: (L, P, w, result) => {
      if (!L.task.claimed || L.task.done) throw fail('取っていないか出し終えた担当の提出（claim から流す）')
      saved = L
      P.submits += 1
      let problems = [NO_RESULT]
      if (result != null) {
        const shape = C.shapeProblems(result, C.OUTCOMES_SCHEMA)
        problems = shape.length ? shape : C.checkGoalMap(result, allIds(L.items), sourcesOf(L.texts))
      }
      if (problems.length) {
        L.attempts += 1
        addEvent(L, { stage: STEP, kind: 'rejected_output', text: `目標の照合: ${problems.join(' / ')}`, ref: w.id })
        const dropped = L.attempts >= MAX_ATTEMPTS
        if (dropped) L.task.done = true
        return { ok: false, problems, dropped }
      }
      L.match = { done: true, unmet: C.goalGaps(result).map((x, i) => ({ id: `O${i + 1}`, outcome: x.outcome, quotes: x.quotes.map((q) => ({ source: q.source, quote: q.quote })) })) }
      L.task.done = true
      L.attempts = 0
      P.accepted += 1
      return { ok: true, problems: [], dropped: false }
    },
  })
  if (saved) writeStatus(H, saved)
  return out
}

// ---------------- answer ----------------
// 目標・基準・制約・決定の記録・仕様の本文の差し替え。--file か --text のどちらか 1 つ。
function answerFrame(L, id, o) {
  if ((o.file === undefined) === (o.text === undefined)) throw fail('--file か --text のどちらか 1 つを渡す')
  let file = null
  if (o.file !== undefined) {
    file = path.resolve(o.file)
    if (!existsSync(file)) throw fail('読めないファイル（台帳は変えていない）', { stop: 'blocked', cause: 'input', missing: [file] })
    rejectInside(need(o, 'state'), [file])
  }
  const raw = file ? read(file) : o.text
  const { t, changed } = currentTexts(L)
  t[id] = textOf(id, raw)
  const g = checkFrame(t, L, `直した ${id} が引用か path の照合を通らない（台帳は変えていない）`)
  applyFrame(L, t, g)
  takeChanged(L, changed, [id])
  L.inputs[id] = file ? { path: file, sha: fileSha(file) } : null
  return file
}
// 受け止められていない成果（O<n>）への回答: 決定の記録に行を足し、その行の全体を引く制約を足す。
// 照合の結果（match.unmet）は捨てず、答えた id を記録する。並んだ問いに続けて答えられ、照合のやり直しは次の next が呼び出しを開くときに 1 回行う。
function answerOutcome(L, id, o) {
  if (!L.match.done || !L.match.unmet.some((u) => u.id === id)) throw fail(`今の受け止められていない成果に無い id: ${id}`)
  const answered = L.match.answered || []
  if (answered.includes(id)) throw fail(`${id} には既に答えた（直すなら answer --id decisions か constraints で本文を直す）`)
  if (o.file !== undefined) throw fail(`${id} への回答は --text で渡す`)
  const said = `${id} への利用者の回答: ${need(o, 'text').replace(/\s*\n\s*/g, ' ').trim()}`
  const { t, changed } = currentTexts(L)
  t.decisions = `${t.decisions != null ? `${t.decisions}\n` : ''}- ${said}`
  t.constraints = itemsText([...L.items.constraints, { id: freeAnswerId(allIds(L.items)), text: said, cites: [{ source: 'decisions', quote: said }] }])
  const g = checkFrame(t, L, `${id} への回答から作る制約が照合を通らない（台帳は変えていない）`)
  setFrame(L, t, g)
  takeChanged(L, changed, ['decisions', 'constraints'])
  L.match = { ...L.match, answered: [...answered, id] }
  L.inputs.decisions = null
  L.inputs.constraints = null
  return null
}
function answerAttempts(L, id, o) {
  if (o.file !== undefined) throw fail(`${id} への回答は --text で渡す`)
  need(o, 'text')
  resetMatch(L)
  return null
}
const FRAME_IDS = new Set(['goal', 'criteria', 'constraints', 'decisions', 'spec'])
const SPECIAL_IDS = { 'attempts:goal': answerAttempts }
function answerOf(id) {
  if (FRAME_IDS.has(id)) return answerFrame
  if (/^O\d+$/.test(id)) return answerOutcome
  if (Object.hasOwn(SPECIAL_IDS, id)) return SPECIAL_IDS[id]
  throw fail(`知らない回答の id: ${id}（goal・criteria・constraints・decisions・spec・O<n>・attempts:goal）`)
}
function cmdAnswer(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const id = need(o, 'id')
    const file = answerOf(id)(L, id, o)
    const n = `N${L.answers.length + 1}`
    L.answers.push({ id: n, target: id, path: file })
    // O<n> への回答は、残りの問いを消さない（続けて答えられる）。
    L.questions = /^O\d+$/.test(id) ? L.questions.filter((q) => q.id !== id) : []
    if (!L.questions.length) L.stopped = null
    H.removeContract(GOAL_FILE)
    persist(H, L)
    H.log({ kind: 'answer', decision: `answer ${id}`, pointers: [`id:${n}`] })
    return { ok: true, next: 'next を流す' }
  })
}

function cmdStatus(o) {
  return statusOf(ledgerOf(o).load(validate))
}

const COMMANDS = { init: cmdInit, next: cmdNext, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit, answer: cmdAnswer, status: cmdStatus }

// 終了状態: 成功 0、拒否 2（{ ok: false, error, ...extra }）、lock の待ち切れ 3、それ以外 1。
export function main(argv) {
  const [command, ...rest] = argv
  try {
    if (!Object.hasOwn(COMMANDS, command)) throw fail(`知らないコマンド: ${command}（${Object.keys(COMMANDS).join('・')}）`)
    return { code: 0, output: COMMANDS[command](parse(command, rest)) }
  } catch (e) {
    if (e instanceof LedgerError) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}
export function runMain(argv) {
  const r = main(argv)
  process.stdout.write(`${JSON.stringify(r.output)}\n`)
  process.exitCode = r.code
}
if (process.argv[1] && realOr(process.argv[1]) === CLI_PATH) runMain(process.argv.slice(2))
