// 段の driver の核（docs/design/loom-p2-stage-driver.md「段の driver」）。ファイルに触れない純関数だけを置く。
// 段ごとの違いは playbook-data.mjs の data が持ち、ここは段の名前で分けない。黒板の読み書きは loom-cli.mjs の expand・step。
import path from 'node:path'
import {
  CRITERION_KINDS, FINDING_CHECKS, LAYER_IDS, LAYER_STAGE, PART_HANDS, PART_METHOD, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, TODO_STATES,
  afterRound, boardProblems, canon, classifyFindings, contentHash, findingKey, openFindings, stageEntry, stageRounds,
} from '../../ledger/scripts/api.mjs'
import { ARG_TOKENS, INPUT_FLAGS, PHASED_STATUS, SIG_NAMES, STAGES } from './playbook-data.mjs'

const arr = (x) => (Array.isArray(x) ? x : [])
const isText = (x) => typeof x === 'string' && x.trim() !== ''
// 手 2・4 の中の順（同「手の中の順と周の終わり」）。機械が先、記録が最後。
const CHECK_ORDER = Object.freeze(['machine', 'llm', 'repro', 'record'])
const WRITES_RECORD = new Set(Object.keys(PART_METHOD))
const ALL_CHECKS = new Set(Object.values(FINDING_CHECKS).flat())
// 同じ段の周の上限と、周 2 で開示して合格にできない重さ（設計文書「利用者へ返すとき」の 2）。
const MAX_ROUNDS = 2
const HEAVY = new Set(['block', 'high'])
const GOAL_LINE = 'goal の引用元のファイルは run の中で照らし直していない（goal の契約の版だけを毎回比べる）'

// ---------------- data の形 ----------------

function startProblems(where, s) {
  const p = []
  if (!s || typeof s !== 'object') return [`${where}.start が無い`]
  if (!isText(s.command)) p.push(`${where}.start.command が空`)
  for (const k of ['args', 'init']) {
    if (k === 'init' && s.init === undefined) continue
    if (!Array.isArray(s[k]) || s[k].some((a) => typeof a !== 'string' || !a)) { p.push(`${where}.start.${k} が文字列の配列でない`); continue }
    for (const a of s[k]) if (a.startsWith('$') && !ARG_TOKENS.includes(a)) p.push(`${where}.start.${k} に知らない語 ${a}`)
  }
  return p
}

function partsProblems(id, parts) {
  const p = []
  if (!Array.isArray(parts) || !parts.length) return [`段 ${id} の parts が空でない配列でも null でもない`]
  let prevHand = 0
  let prevRank = -1
  const checks = []
  parts.forEach((x, i) => {
    const w = `段 ${id} の parts[${i}]`
    if (!x || typeof x !== 'object') { p.push(`${w} が object でない`); return }
    if (!Object.hasOwn(PART_HANDS, x.part)) { p.push(`${w}.part が知らない部分: ${x.part}`); return }
    if (!PART_HANDS[x.part].includes(x.hand)) p.push(`${w} の部分 ${x.part} は手 ${PART_HANDS[x.part].join('・')} に置く: 手 ${x.hand}`)
    if (!isText(x.skill)) p.push(`${w}.skill が空`)
    if (WRITES_RECORD.has(x.part) !== Object.hasOwn(x, 'check')) p.push(`${w}.check は記録を書く部分だけが持ち、そのときは必ず持つ`)
    if (Object.hasOwn(x, 'check')) {
      if (!ALL_CHECKS.has(x.check)) p.push(`${w}.check が書き手の登録に無い: ${x.check}`)
      else if (x.part === 'machine' && checks.includes(x.check)) p.push(`${w}.check が段の中で重なる: ${x.check}`)
      if (x.part === 'machine') checks.push(x.check)
    }
    if ((x.part === 'llm') !== Object.hasOwn(x, 'layers')) p.push(`${w}.layers は LLM の部分だけが持ち、そのときは必ず持つ`)
    if (Object.hasOwn(x, 'layers')) {
      if (!Array.isArray(x.layers) || !x.layers.length) p.push(`${w}.layers が空`)
      else {
        for (const l of x.layers) if (!LAYER_IDS.includes(l)) p.push(`${w}.layers に知らない層: ${l}`)
        if (new Set(x.layers).size !== x.layers.length) p.push(`${w}.layers が重なる`)
      }
    }
    p.push(...startProblems(w, x.start))
    if (x.hand < prevHand) p.push(`${w} の手が前の部分より前: 手 ${x.hand}`)
    const rank = CHECK_ORDER.indexOf(x.part)
    if (x.hand !== prevHand) prevRank = -1
    if (rank >= 0) {
      if (rank < prevRank) p.push(`${w} が手 ${x.hand} の中で機械 → LLM → 再現 → 記録の順に並ばない`)
      prevRank = rank
    }
    prevHand = x.hand
  })
  for (const h of [1, 2, 3, 4]) {
    const hs = parts.filter((x) => x && x.hand === h)
    if (!hs.length) p.push(`段 ${id} が手 ${h} の部分を持たない`)
    if ((h === 1 || h === 3) && hs.length > 1) p.push(`段 ${id} の手 ${h} の部分が 1 つでない`)
    if (h === 2 || h === 4) {
      const count = (k) => hs.filter((x) => x.part === k).length
      if (count('llm') > 1 || count('repro') > 1 || count('record') > 1) p.push(`段 ${id} の手 ${h} に LLM・再現・記録が 2 つ以上ある`)
      if (count('llm') !== count('record')) p.push(`段 ${id} の手 ${h} の LLM と記録が対にならない`)
      if (count('repro') && !count('llm')) p.push(`段 ${id} の手 ${h} の再現が LLM を持たない`)
      if (!hs.length || hs[0].part !== 'machine') p.push(`段 ${id} の手 ${h} が機械検査から始まらない`)
    }
  }
  return p
}

// 段と playbook の data の形（同「data: 段と playbook」）。問題の文の配列を返し、投げない。
export function dataProblems(stages, playbooks) {
  const p = []
  if (!Array.isArray(stages)) return ['STAGES が配列でない']
  const ids = stages.map((s) => s && s.id)
  for (const id of ids) if (!STAGE_IDS.includes(id)) p.push(`段の id が STAGE_IDS に無い: ${id}`)
  if (new Set(ids).size !== ids.length) p.push(`段の id が重なる: ${ids.join('・')}`)
  for (const id of STAGE_IDS) if (!ids.includes(id)) p.push(`STAGES が段 ${id} を持たない`)
  for (const s of stages) {
    if (!s || typeof s !== 'object') continue
    if (!Array.isArray(s.targets)) p.push(`段 ${s.id} の targets が配列でない`)
    else for (const l of s.targets) if (!LAYER_IDS.includes(l)) p.push(`段 ${s.id} の targets に知らない層: ${l}`)
    if (!Array.isArray(s.requires)) p.push(`段 ${s.id} の requires が配列でない`)
    else for (const k of s.requires) if (!Object.hasOwn(CRITERION_KINDS, k)) p.push(`段 ${s.id} の requires に知らない基準の種類: ${k}`)
    if (s.sigs !== undefined) {
      for (const [h, n] of Object.entries(s.sigs || {})) {
        if (!['2', '4'].includes(h)) p.push(`段 ${s.id} の sigs の鍵は手 2・4: ${h}`)
        if (!SIG_NAMES.includes(n)) p.push(`段 ${s.id} の sigs に知らない指紋の名前: ${n}`)
      }
    }
    for (const x of arr(s.inputs)) {
      if (!x || !INPUT_FLAGS.includes(x.flag)) p.push(`段 ${s.id} の inputs に知らない入力: ${x && x.flag}`)
      else if (x.when !== undefined && !Object.hasOwn(CRITERION_KINDS, x.when)) p.push(`段 ${s.id} の inputs の when に知らない基準の種類: ${x.when}`)
    }
    if (s.parts !== null) p.push(...partsProblems(s.id, s.parts))
  }
  if (!Array.isArray(playbooks)) return [...p, 'PLAYBOOKS が配列でない']
  const pids = playbooks.map((b) => b && b.id)
  if (new Set(pids).size !== pids.length) p.push(`playbook の id が重なる: ${pids.join('・')}`)
  for (const b of playbooks) {
    if (!b || typeof b !== 'object') { p.push('playbook が object でない'); continue }
    const keys = Object.keys(b).sort().join(',')
    if (keys !== 'id,stages,when') p.push(`playbook ${b.id} の欄は id・stages・when だけ: ${keys}`)
    if (!isText(b.id)) p.push('playbook の id が空')
    if (!isText(b.when)) p.push(`playbook ${b.id} の when が空`)
    if (!Array.isArray(b.stages) || !b.stages.length) { p.push(`playbook ${b.id} の stages が空`); continue }
    for (const s of b.stages) if (!ids.includes(s)) p.push(`playbook ${b.id} の段 ${s} が STAGES に無い`)
    if (new Set(b.stages).size !== b.stages.length) p.push(`playbook ${b.id} の段が重なる`)
    const ranks = b.stages.filter((s) => s !== 'check').map((s) => STAGE_RANK[s])
    if (ranks.some((r, i) => r === undefined || (i > 0 && r <= ranks[i - 1]))) p.push(`playbook ${b.id} の段が上流から下流の順に並ばない: ${b.stages.join('・')}`)
  }
  return p
}

// ---------------- todo の機械検査 ----------------

const stageData = (id) => STAGES.find((s) => s.id === id) || null

// todo の機械検査（同「todo の展開」の T1〜T3）。問題の全てを { code, text } で返し、投げない。
export function todoProblems(todo, playbook, goal, refs) {
  const p = []
  const items = arr(todo && todo.items)
  const want = arr(playbook && playbook.stages)
  const got = items.map((x) => x && x.stage)
  if (got.length !== want.length || got.some((s, i) => s !== want[i])) {
    p.push({ code: 'T1', text: `項目の段が playbook の段の並び（${want.join('・')}）と違う: ${got.join('・')}` })
  }
  items.forEach((x, i) => {
    if (!x || !TODO_STATES.includes(x.state)) p.push({ code: 'T1', text: `items[${i}] の state が知らない値: ${x && x.state}` })
    else if (x.state === 'skipped' && !isText(x.reason)) p.push({ code: 'T1', text: `items[${i}]（${x.stage}）を外したのに理由が無い` })
  })
  const refLayers = new Set(arr(refs).map((r) => r.layer))
  items.forEach((x, i) => {
    if (!x || x.state === 'skipped') return
    for (const layer of arr((stageData(x.stage) || {}).targets)) {
      // goal はどの段も作らず、expand が照合済みであることを求めるので、黒板に在る。
      if (!Object.hasOwn(LAYER_STAGE, layer)) continue
      const made = items.slice(0, i).some((y) => y && y.stage === LAYER_STAGE[layer] && y.state !== 'skipped')
      if (!made && !refLayers.has(layer)) p.push({ code: 'T2', text: `段 ${x.stage} の照らす先 ${layer} を作る段が前に無いか外していて、黒板にも無い` })
    }
  })
  const kinds = new Set(arr(goal && goal.criteria).map((c) => c && c.kind))
  for (const x of items) {
    if (!x || x.state !== 'skipped') continue
    const need = arr((stageData(x.stage) || {}).requires).filter((k) => kinds.has(k))
    if (need.length) p.push({ code: 'T3', text: `goal の基準の種類 ${need.join('・')} が要る段 ${x.stage} を外した` })
  }
  return p
}

// expand に要る入力のうち、渡されていないもの（data の inputs から導く）。
export function missingInputs(todo, goal, given) {
  const kinds = new Set(arr(goal && goal.criteria).map((c) => c && c.kind))
  const miss = []
  for (const x of arr(todo && todo.items)) {
    if (x.state === 'skipped') continue
    for (const i of arr((stageData(x.stage) || {}).inputs)) {
      if (i.when !== undefined && !kinds.has(i.when)) continue
      if (!given[i.flag] && !miss.includes(i.flag)) miss.push(i.flag)
    }
  }
  return miss
}

// ---------------- driver ----------------

const phaseOf = (stage, hand) => `${stage}-h${hand}`
const partKey = (x) => `${x.part}:${x.check || ''}`
const frameOf = (sd) => ({ checks: sd.parts.filter((x) => x.check).map((x) => x.check), sig: contentHash(canon(sd.parts)) })

function statusOf(snap, skill, phase) {
  if (PHASED_STATUS.includes(skill)) return ((snap.phased || {})[skill] || {})[phase] || null
  return (snap.statuses || {})[skill] || null
}

// 層ごとに LLM の部分へ渡す表記（同「3 つの規則」の 3）。手 2 は設計の形、手 4 は生成物の形と、自分の段の層の設計の形。
function layerTargets(snap, stage, hand, layers) {
  const forms = snap.forms || { design: {}, made: {} }
  return layers.map((l) => {
    const made = forms.made[l]
    const vals = hand === 4 && made ? [...made] : []
    if (hand !== 4 || !made || STAGE_LAYERS[stage].includes(l)) vals.push(...arr(forms.design[l]))
    return [l, [...new Set(vals)]]
  })
}

function argsOf(snap, run, tokens, call) {
  const out = []
  for (const t of tokens) {
    if (!t.startsWith('$')) { out.push(t); continue }
    if (t === '$repo') out.push('--repo', run.repo)
    else if (t === '$spec') for (const r of run.refs.filter((x) => x.layer === 'spec')) out.push('--spec', path.join(run.repo, r.path))
    else if (t === '$stage') out.push('--stage', call.stage)
    else if (t === '$call') out.push('--loom-call', call.id)
    else if (t === '$phase') out.push('--phase', phaseOf(call.stage, call.hand))
    else if (t === '$targets') {
      const pd = partOf(call)
      for (const [l, vs] of layerTargets(snap, call.stage, call.hand, pd.layers)) for (const v of vs) out.push('--layer-target', `${l}=${v}`)
    } else if (t === '$checks') for (const a of run.checks) out.push('--check', JSON.stringify(a))
    else if (t === '$test' && run.test) out.push('--test', JSON.stringify(run.test))
    else if (t === '$measure' && snap.measureFile) out.push('--measure', snap.measureFile)
  }
  return out
}

function partOf(call) {
  const sd = stageData(call.stage)
  return sd.parts.find((x) => x.hand === call.hand && partKey(x) === partKey(call))
}

// 1 つの step の作業。todo と LOOM_RUN を写して変え、最後に変わったものだけを返す。
function makeWork(snap) {
  const t = JSON.parse(JSON.stringify(snap.todo))
  const r = JSON.parse(JSON.stringify(snap.run))
  const records = arr(snap.records)
  const runRecords = records.filter((x) => x.data.run === r.run)
  return { snap, t, r, records, runRecords }
}

function openAll(w) {
  const seen = new Map()
  for (const it of w.t.items) for (const f of openFindings(w.t, w.records, it.stage)) if (!seen.has(f.key)) seen.set(f.key, f)
  return [...seen.values()]
}

// 開示（同「開示」）。毎回導き、写しを持たない。
// 外した段を先頭に出す（設計文書「todo の展開」の「報告の先頭」）。
function disclosuresOf(w) {
  const out = w.t.items.filter((x) => x.state === 'skipped').map((it) => `段 ${it.stage} を外した: ${it.reason}`)
  const phases = new Map()
  for (const c of w.r.calls) if (c.part === 'llm') phases.set(phaseOf(c.stage, c.hand), c)
  const ids = new Set(w.r.calls.map((c) => c.id))
  for (const [phase, c] of phases) {
    const audit = statusOf(w.snap, partOf(c).skill, phase)
    if (!audit || !ids.has(audit.loom_call)) continue
    out.push(...unrecorded(w, c, audit).map(([why, f]) => `記録に入れなかった LLM の指摘（${why}・${phase}）: ${f.claim}`))
  }
  for (const it of w.t.items.filter((x) => x.state === 'passed')) {
    for (const f of openFindings(w.t, w.records, it.stage)) {
      if (!HEAVY.has(f.severity)) out.push(`段 ${it.stage} は軽い指摘を残して合格にした（${f.severity}・${f.key}）: ${f.claim}`)
    }
  }
  out.push(GOAL_LINE)
  return out
}

// 再現の status は、同じ phase の再現の呼び出しが書いたものだけを使う（別の phase の指摘の id と混ぜない）。
function reproStatus(w, stage, hand) {
  const rp = stageData(stage).parts.find((x) => x.hand === hand && x.part === 'repro')
  if (!rp) return null
  const vs = statusOf(w.snap, rp.skill, phaseOf(stage, hand))
  const reproIds = new Set(w.r.calls.filter((c) => c.part === 'repro' && c.stage === stage && c.hand === hand).map((c) => c.id))
  return vs && reproIds.has(vs.loom_call) ? vs : null
}

function unrecorded(w, llmCall, audit) {
  const vs = reproStatus(w, llmCall.stage, llmCall.hand)
  const cls = classifyFindings(audit, vs)
  return [...cls.unverified.map((f) => ['未実証', f]), ...cls.refuted.map((f) => ['再現で解消', f])]
}

function result(w, output) {
  const todoChanged = canon(w.t) !== canon(w.snap.todo)
  const runChanged = canon(w.r) !== canon(w.snap.run)
  return { output, todo: todoChanged ? w.t : null, run: runChanged ? w.r : null }
}

function finish(w, kind, reason, extra = {}) {
  w.r.end = reason ? { kind, reason } : { kind }
  return result(w, endOutput(w, w.r.end, extra))
}

function endOutput(w, end, extra = {}) {
  return {
    action: 'stop',
    stop: end.kind === 'complete' ? 'complete' : 'return',
    kind: end.kind,
    ...(end.reason ? { reason: end.reason } : {}),
    ...extra,
    findings: openAll(w),
    disclosures: disclosuresOf(w),
  }
}

// 子の台帳が在るか: status が在るか、この run で前に同じスキルを呼んだか（機械の部分は status を書かないことがある）。
function initialized(w, skill, beforeId) {
  const statuses = PHASED_STATUS.includes(skill) ? Object.keys(((w.snap.phased || {})[skill]) || {}) : [statusOf(w.snap, skill)].filter(Boolean)
  if (statuses.length) return true
  const n = w.r.calls.findIndex((c) => c.id === beforeId)
  return w.r.calls.slice(0, n < 0 ? w.r.calls.length : n).some((c) => partOf(c).skill === skill)
}

function callOutput(w, call) {
  const pd = partOf(call)
  const st = statusOf(w.snap, pd.skill, phaseOf(call.stage, call.hand))
  const base = { action: 'call', id: call.id, stage: call.stage, round: call.round, hand: call.hand, part: call.part, skill: pd.skill }
  // 子がこの呼び出しを始めた後は、子の手順の next を回す（始め直さない）。
  if (st && st.loom_call === call.id) return { ...base, command: 'next', args: ['--state', w.snap.state] }
  const fresh = pd.start.init && !initialized(w, pd.skill, call.id)
  const command = fresh ? 'init' : pd.start.command
  return { ...base, command, args: ['--state', w.snap.state, ...argsOf(w.snap, w.r, fresh ? pd.start.init : pd.start.args, call)] }
}

function sigFor(w, sd, hand) {
  const name = sd.sigs && sd.sigs[hand]
  if (!name) return null
  const v = (w.snap.sigs || {})[name]
  return v === undefined ? null : v
}

// 呼び出しの番号は黒板の中で一意にし、前の run の calls の続きから振る。子の台帳は run をまたいで残るので、
// run ごとに振り直すと、前の run の子の status の loom_call を今の呼び出しの終わりと取り違える。
const callNo = (id) => Number(id.slice(1))
function emit(w, sd, entry, round, part) {
  const n = Math.max(w.snap.prevCallMax || 0, ...w.r.calls.map((c) => callNo(c.id))) + 1
  const call = { id: `c${n}`, stage: sd.id, entry, round, hand: part.hand, part: part.part, ...(part.check ? { check: part.check } : {}), sig: sigFor(w, sd, part.hand) }
  w.r.calls.push(call)
  return result(w, callOutput(w, call))
}

function setState(w, stage, state) {
  const it = w.t.items.find((x) => x.stage === stage)
  it.state = state
  delete it.reason
}

function startRound(w, sd, entry, round) {
  if (boardProblems(w.t, w.records).length) return finish(w, 'limit', 'board')
  if (round === 1) {
    if (w.t.items.find((x) => x.stage === sd.id).state !== 'in_progress') setState(w, sd.id, 'in_progress')
    const fk = `${sd.id}#${entry}`
    if (!w.r.frames[fk]) w.r.frames[fk] = frameOf(sd)
  }
  return emit(w, sd, entry, round, sd.parts.find((x) => x.hand === 1))
}

const recordOf = (w, call) => w.runRecords.find((x) => x.stage === call.stage && x.data.entry === call.entry && x.data.round === call.round && x.data.hand === call.hand && x.data.check === call.check && x.data.call === call.id) || null

function partDone(w, call) {
  if (WRITES_RECORD.has(call.part)) return !!recordOf(w, call)
  const st = statusOf(w.snap, partOf(call).skill, phaseOf(call.stage, call.hand))
  return !!st && st.loom_call === call.id && !!st.stopped && st.stopped.stop === 'complete'
}

// LLM の部分の直後だけに呼ぶので、照らす再現の結果はまだ無い。
function needsRepro(w, llm) {
  const audit = statusOf(w.snap, partOf(llm).skill, phaseOf(llm.stage, llm.hand))
  if (!audit || audit.loom_call !== llm.id) return false
  return classifyFindings(audit).needsRepro.length > 0
}

// 手の中で次に返す部分（無ければ手が終わった）。
function nextPart(w, sd, hand, attempt) {
  const parts = sd.parts.filter((x) => x.hand === hand)
  const last = attempt[attempt.length - 1]
  const i = parts.findIndex((x) => partKey(x) === partKey(last))
  const after = parts.slice(i + 1)
  const byPart = (k) => parts.find((x) => x.part === k) || null
  if (last.part === 'machine') {
    if (after[0] && after[0].part === 'machine') return after[0]
    const failed = attempt.filter((c) => c.part === 'machine').some((c) => (recordOf(w, c)?.data.findings || []).length > 0)
    return failed ? null : after[0] || null
  }
  // 再現は 1 つの手に 1 回だけ返す。その後に残る needsRepro は記録に入れず、開示に回す（同「再現を流す条件」）。
  if (last.part === 'llm') return byPart('repro') && needsRepro(w, last) ? byPart('repro') : byPart('record')
  if (last.part === 'repro') return byPart('record')
  return null
}

// 周の記録の LLM の指摘の path が、その層に渡した表記に入るか（同「3 つの規則」の 3）。全ての層の指摘に当て、例外を置かない。
function badRecord(w, sd, entry, round, hand) {
  const llm = sd.parts.find((x) => x.hand === hand && x.part === 'llm')
  if (!llm) return false
  const targets = new Map(layerTargets(w.snap, sd.id, hand, llm.layers))
  return w.runRecords
    .filter((x) => x.stage === sd.id && x.data.entry === entry && x.data.round === round && x.data.hand === hand && x.data.method === 'llm')
    .some((x) => x.data.findings.some((f) => !(targets.get(f.layer) || []).includes(f.path)))
}

// 周の後の黒板（ledger の api.md「定義域と呼ぶ順」）: 問題が無いか、B6 だけでその鍵が全てこの周の指摘。
function boardAfterRound(w, sd, entry, round) {
  const keys = new Set(w.runRecords
    .filter((x) => x.stage === sd.id && x.data.entry === entry && x.data.round === round)
    .flatMap((x) => x.data.findings.map((f) => findingKey(x.stage, x.file, f.id))))
  return boardProblems(w.t, w.records).every((b) => b.code === 'B6' && b.keys.every((k) => keys.has(k)))
}

function afterHand(w, sd, entry, round, hand, calls) {
  const last = calls[calls.length - 1]
  const first = sd.parts.find((x) => x.hand === hand)
  // 呼び直し: 検査の後に照らすものが変わったら、その手を初めから新しい id で流す（周は進めない）。
  if (sigFor(w, sd, hand) !== last.sig) return emit(w, sd, entry, round, first)
  if (badRecord(w, sd, entry, round, hand)) return finish(w, 'limit', 'bad_record')
  if (!boardAfterRound(w, sd, entry, round)) return finish(w, 'limit', 'board')
  const ar = afterRound(w.t, w.records, sd.id)
  for (const s of ar.revive) setState(w, s, 'pending')
  if (ar.kind === 'unplaceable') return ar.layers.includes('goal') ? finish(w, 'goal', 'goal_layer') : finish(w, 'limit', 'unplaceable')
  // 並べ直しは P3 から。それまでは止まったまま閉じない run を残さないよう、終わる返しにする。
  if (ar.kind === 'reorder') return finish(w, 'limit', 'upstream', { from: ar.from, cause: ar.cause })
  const open = openFindings(w.t, w.records, sd.id)
  const rounds = stageRounds(w.t, w.records, sd.id)
  const pass = !open.length || (rounds >= MAX_ROUNDS && open.every((f) => !HEAVY.has(f.severity)))
  if (pass) {
    if (hand === 2) return emit(w, sd, entry, round, sd.parts.find((x) => x.hand === 3))
    setState(w, sd.id, 'passed')
    return null
  }
  if (rounds < MAX_ROUNDS) return startRound(w, sd, entry, rounds + 1)
  return finish(w, 'limit', 'round_limit')
}

function haltOf(w, call) {
  const pd = partOf(call)
  const st = statusOf(w.snap, pd.skill, phaseOf(call.stage, call.hand))
  if (!st || st.loom_call !== call.id || !st.stopped || st.stopped.stop === 'complete') return null
  if (st.stopped.stop === 'needs_input') {
    return result(w, { action: 'stop', stop: 'needs_input', halted_skill: pd.skill, questions: arr(st.questions), disclosures: disclosuresOf(w) })
  }
  return finish(w, 'limit', st.stopped.stop === 'limit' ? 'child_limit' : 'child_blocked')
}

// 段の 1 手を決める（同「手の進め方」）。返り値は { output, todo, run }。todo・run は書くべき新しい値（変わらなければ null）で、
// 書く順は todo → LOOM_RUN（todo は値なので、途中で落ちても次の step が同じ値を書き直す）。
export function stageStep(snap) {
  const w = makeWork(snap)
  if (w.r.end) return result(w, endOutput(w, w.r.end))
  // goal は run の中で照らし直さず、契約の版だけを比べる（同「goal を照らし直さない」）。
  if (!snap.goal || snap.goal.version !== w.r.goal_version) return finish(w, 'limit', 'goal_changed')
  if (w.r.refs.some((x) => (snap.refHashes || {})[x.path] !== x.hash)) return finish(w, 'limit', 'ref_changed')
  for (;;) {
    const it = w.t.items.find((x) => x.state === 'in_progress') || w.t.items.find((x) => x.state === 'pending')
    if (!it) return finish(w, 'complete')
    const sd = stageData(it.stage)
    if (!sd || !sd.parts) return finish(w, 'limit', 'no_stage')
    const entry = stageEntry(w.t, sd.id)
    const stored = w.r.frames[`${sd.id}#${entry}`]
    if (stored && canon(stored) !== canon(frameOf(sd))) return finish(w, 'limit', 'frame_changed')
    const calls = w.r.calls.filter((c) => c.stage === sd.id && c.entry === entry)
    if (!calls.length) return startRound(w, sd, entry, 1)
    const last = calls[calls.length - 1]
    const inHand = calls.filter((c) => c.round === last.round && c.hand === last.hand)
    const firstKey = partKey(sd.parts.find((x) => x.hand === last.hand))
    const from = inHand.map((c) => partKey(c)).lastIndexOf(firstKey)
    const attempt = inHand.slice(Math.max(0, from))
    if (!partDone(w, last)) return haltOf(w, last) || result(w, callOutput(w, last))
    const next = last.hand === 1 || last.hand === 3 ? null : nextPart(w, sd, last.hand, attempt)
    if (next) return emit(w, sd, entry, last.round, next)
    if (last.hand === 1 || last.hand === 3) return emit(w, sd, entry, last.round, sd.parts.find((x) => x.hand === last.hand + 1))
    const r = afterHand(w, sd, entry, last.round, last.hand, attempt)
    if (r) return r
  }
}
