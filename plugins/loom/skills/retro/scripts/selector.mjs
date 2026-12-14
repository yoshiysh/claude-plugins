// telemetry の在庫（1 run 1 件の記録）から、固定の規則表の述語だけで改善候補を選び、裁定を記録する（references/telemetry.md）。
// 候補は発明しない: 在庫に trace できない候補は出ない。
// 不変条件: C1 同じ在庫の select は goals を byte 同一に書く（タイムスタンプは decide だけが書く）。C2 生成直後は pending で、statement は解決策を含まない。
// C3 trace の runs と field は在庫に実在する。C4 在庫の増減で hit/present が述語どおりに変わる。
// C5 value = impact * frequency / cost、frequency = floor(1 + 4 * hit / present + 0.5)。C6 decide は status・decided_at・reason を同じファイルに書く。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { emit, fail, loadRecords, need, parseArgs, runCommands, safeName } from './telemetry.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

// 対象ごとの目的（trace.purpose_ref の出どころ）。未登録の対象は止める: 既定の目的で埋めると、実在しない目的へ trace する。
export const PURPOSE_REFS = { author: '文書生成の崩れ方を、書き手の注意ではなく構造で止める' }

// field は telemetry の SOURCES の鍵だけ（tests/retro-telemetry-fields.test.mjs が照らす）。述語は在庫の値だけを見る絶対条件で、問題の徴候だけを書く。
// 在庫相対の述語にすると、在庫の追加が既存の候補の意味を変える。
export const RULES = [
  {
    id: 'R2', field: 'status', vtype: 'string', symptom: '正常に終わらない（blocked・limit・needs_input で止まる）',
    pred: (v) => v !== 'complete',
    impact: 4, impact_why: '止まり方ごとに原因が違い（上限・前提の欠け・利用者の判断待ち）、切り分けが要る',
    cost: 3, cost_why: '止まり方の理由ごとに対応が分かれる',
  },
  {
    id: 'R4', field: 'integrity_count', vtype: 'int', symptom: 'sha256 の照合で食い違った事実が検出される',
    pred: (v) => v >= 1,
    impact: 5, impact_why: '読んだ版と書き終えた版の不一致は成果物の信頼の根を壊す',
    cost: 3, cost_why: '競合・タイミングの調査を要する',
  },
  {
    id: 'R5', field: 'undeclared_count', vtype: 'int', symptom: 'writer が申告せずに変えた項目が残る',
    pred: (v) => v >= 1,
    impact: 4, impact_why: '申告漏れは追加監査での事後検出に頼っており、一次防御ではない',
    cost: 2, cost_why: '申告チェックの強化で足りることが多い',
  },
]

const STATUSES = ['approved', 'rejected', 'done', 'superseded']
const goalsDir = () => path.join(process.env.SKILL_KAIZEN_DIR || path.join(homedir(), '.claude', 'skill-kaizen'), 'goals')

const typeOk = (vtype, v) => (vtype === 'int' ? typeof v === 'number' && Number.isInteger(v) : typeof v === 'string')

// 欠測（null・不在）と型が契約の外の値は present に数えない: 分母に入れると「測っていない」が「起きていない」に化ける。
export function select(skill) {
  if (!Object.hasOwn(PURPOSE_REFS, skill)) throw fail(`未登録の対象: ${skill}（登録済み: ${Object.keys(PURPOSE_REFS).sort().join(', ')}）`)
  const runs = loadRecords(skill)
  const goals = []
  for (const rule of RULES) {
    const present = []
    const hits = []
    for (const { label, rec } of runs) {
      const v = rec[rule.field]
      if (v === null || v === undefined || !typeOk(rule.vtype, v)) continue
      present.push(label)
      if (rule.pred(v)) hits.push(label)
    }
    if (!hits.length) continue
    const frequency = Math.floor(1 + (4 * hits.length) / present.length + 0.5)
    goals.push({
      id: `${skill}-${rule.id}`,
      skill,
      rule: rule.id,
      statement: `${skill} の run で ${rule.symptom}（${rule.field} 該当 ${hits.length}/${present.length} run）`,
      trace: { runs: hits, present_runs: present, field: rule.field, purpose_ref: PURPOSE_REFS[skill] },
      score: {
        impact: rule.impact, impact_why: rule.impact_why, frequency, cost: rule.cost, cost_why: rule.cost_why,
        value: Math.round((rule.impact * frequency / rule.cost) * 100) / 100,
      },
      status: 'pending',
    })
  }
  return goals.sort((a, b) => b.score.value - a.score.value || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

const readGoal = (f) => JSON.parse(readFileSync(f, 'utf8'))
const writeGoal = (f, g) => writeFileSync(f, `${JSON.stringify(g, null, 2)}\n`)

function cmdSelect(argv) {
  const { o } = parseArgs(argv, { values: ['skill'] })
  const goals = select(need(o, 'skill'))
  const dir = goalsDir()
  mkdirSync(dir, { recursive: true })
  const shown = goals.map((g) => {
    const f = path.join(dir, `${g.id}.json`)
    const prev = existsSync(f) ? readGoal(f) : null
    // 裁定済みは上書きしない（却下の履歴を消さない）。表示も保存済みを正とし、計算し直した pending で裁定済みを未裁定に見せない。
    if (prev && prev.status !== 'pending') return prev.statement === g.statement ? prev : { ...prev, stale: true }
    writeGoal(f, g)
    return g
  })
  return { ok: true, goals: shown }
}

function cmdDecide(argv) {
  const { o } = parseArgs(argv, { values: ['goal', 'status', 'reason'], bools: ['force'] })
  const id = safeName('goal', need(o, 'goal'))
  const status = need(o, 'status')
  if (!STATUSES.includes(status)) throw fail(`--status は ${STATUSES.join('・')} のどれか: ${status}`)
  const reason = need(o, 'reason')
  const f = path.join(goalsDir(), `${id}.json`)
  if (!existsSync(f)) throw fail(`候補が無い: ${f}`)
  const g = readGoal(f)
  if (g.status !== 'pending' && !o.force) throw fail(`裁定済み: ${id} は ${g.status}（${g.reason || ''}）。変えるなら --force（無警告の上書きは履歴を消す）`)
  const next = { ...g, status, decided_at: new Date().toISOString(), reason }
  writeGoal(f, next)
  return { ok: true, goal: next }
}

function cmdList(argv) {
  parseArgs(argv)
  const dir = goalsDir()
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []
  return { ok: true, goals: files.map((f) => readGoal(path.join(dir, f))) }
}

const COMMANDS = { select: cmdSelect, decide: cmdDecide, list: cmdList }

export const main = (argv) => runCommands(COMMANDS, argv)
export const runMain = (argv = process.argv.slice(2)) => emit(main(argv))

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
