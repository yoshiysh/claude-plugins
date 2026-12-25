// formal-model: 仕様書（specifications/<topic>）の mermaid stateDiagram から、TLA+ のモデル（<Model>.tla・<Model>.cfg）と README.md・
// 有界の到達検査（check.test.mjs）を導出する（旧 prd-spec の doc_check.mjs formal-model の移植）。書く先は repo の tests/formal/<topic>/ で、
// 書くのは draft の put（監査した版だけ）。ここは純関数で、ファイルの中身を返すだけ（node:fs を使わない）。
import { markedSpecIdsOf } from '../../ledger/scripts/api.mjs'
import { sectionsOf2, stateDiagramOf } from './doc-checks.mjs'

// モデルが探索する遷移の数の上限。
export const MAX_STEPS = 10
const INVARIANT_KIND = '不変条件'
const INVARIANT_MARK = `[${INVARIANT_KIND}]`

const q = (s) => JSON.stringify(s)
export const modelNameOf = (topic) => String(topic).split(/[-_.]/).filter(Boolean).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('') || 'Spec'

// loom の design_trace が証拠を求める ID と同じ読み方をする。
const markedInvariants = (key, markdown) => markedSpecIdsOf([key], () => markdown).filter((x) => x.kind === INVARIANT_KIND).map((x) => x.id)

// 初期状態から MAX_STEPS 回の遷移では着かず、それより多ければ着く状態。
function statesBeyondBound(initial, transitions) {
  const depth = new Map([[initial, 0]])
  for (const [s, d] of depth) for (const e of transitions) if (e.from === s && !depth.has(e.to)) depth.set(e.to, d + 1)
  return [...depth].filter(([, d]) => d > MAX_STEPS).map(([s]) => s)
}

// 図と印だけから決まる、モデルが確かめていないこと。put を止めない開示。
function warningsOf({ marked, initial, valid, used, skipped }) {
  const beyond = initial ? statesBeyondBound(initial, valid) : []
  const nameOf = (d) => `「${d.heading || '(冒頭)'}」`
  return [
    ...(marked.length ? [] : [{ code: 'invariant_unmarked', text: `\`${INVARIANT_MARK}\` の印の付いた仕様項目が無い。不変条件が書かれているかは判定していない。このモデルが確かめるのは \`TypeOK\`・\`DeadlockFree\`・\`ValidTerminal\` の 3 つの性質だけ。この警告を消すためだけに印を付けない（付ける基準は loom の doc-principles/doc-structure.md §6）。` }]),
    ...(initial ? [] : [{ code: 'initial_missing', text: 'モデルにした状態遷移図に初期状態（`[*] -->`）が無いので、モデルは全ての状態から始まる。' }]),
    ...(beyond.length ? [{ code: 'state_beyond_bound', text: `初期状態から ${MAX_STEPS} 回（\`MaxSteps\`）の遷移では着かず、モデルが確かめない状態がある: ${beyond.join('、')}` }] : []),
    ...(skipped.length ? [{ code: 'diagram_skipped', text: `モデルに入るのは節${nameOf(used)}の状態遷移図だけで、次の節の図は入らない: ${skipped.map(nameOf).join('、')}` }] : []),
  ]
}

// formalModelOf: 図の無い仕様書は null。files は tests/formal/<topic>/ からの相対名と中身。warnings は { code, text } の配列。
export function formalModelOf({ key, topic, markdown }) {
  const [used, ...skipped] = sectionsOf2(markdown || '').map((sec) => ({ heading: sec.heading, edges: stateDiagramOf(sec) || [] })).filter((d) => d.edges.length)
  if (!used) return null
  const { edges } = used
  const initial = (edges.find((e) => e.from === '[*]') || {}).to || null
  const terminals = [...new Set(edges.filter((e) => e.to === '[*]').map((e) => e.from))]
  const valid = edges.filter((e) => e.from !== '[*]' && e.to !== '[*]')
  const states = [...new Set([...valid.flatMap((e) => [e.from, e.to]), ...(initial ? [initial] : []), ...terminals])].sort()
  const marked = markedInvariants(key, markdown)
  const warnings = warningsOf({ marked, initial, valid, used, skipped })
  const model = modelNameOf(topic)
  const termSet = `{ ${terminals.map(q).join(', ')} }`
  const actions = valid.map((e, i) => ({ name: `Trans_${i + 1}`, ...e }))
  const tla = [
    `------------------------------ MODULE ${model} ------------------------------`,
    'EXTENDS Naturals, Sequences',
    '',
    'CONSTANTS MaxSteps',
    '',
    'VARIABLES state, stepCount',
    '',
    'vars == <<state, stepCount>>',
    '',
    `States == { ${states.map(q).join(', ')} }`,
    '',
    'TypeOK ==',
    '    /\\ state \\in States',
    '    /\\ stepCount \\in 0..MaxSteps',
    '',
    'Init ==',
    initial ? `    /\\ state = ${q(initial)}` : '    /\\ state \\in States',
    '    /\\ stepCount = 0',
    '',
    ...actions.flatMap((a) => [`${a.name} ==`, `    /\\ state = ${q(a.from)}`, '    /\\ stepCount < MaxSteps', `    /\\ state' = ${q(a.to)}`, "    /\\ stepCount' = stepCount + 1", '']),
    ...(actions.length ? [] : ['Stutter == UNCHANGED vars', '']),
    'Next ==',
    ...(actions.length ? actions.map((a) => `    \\/ ${a.name}`) : ['    \\/ Stutter']),
    '',
    'Spec == Init /\\ [][Next]_vars',
    '',
    'DeadlockFree ==',
    terminals.length ? `    (state \\notin ${termSet}) => (stepCount < MaxSteps => ENABLED Next)` : '    stepCount < MaxSteps => ENABLED Next',
    '',
    'ValidTerminal ==',
    terminals.length ? `    (state \\in ${termSet}) => (stepCount <= MaxSteps)` : '    TRUE',
    '',
    '=============================================================================',
    '',
  ].join('\n')
  const cfg = ['SPECIFICATION Spec', 'CONSTANTS', `    MaxSteps = ${MAX_STEPS}`, 'INVARIANTS', '    TypeOK', '    DeadlockFree', '    ValidTerminal', ''].join('\n')
  const readme = [
    `# ${topic} 仕様の形式モデル`,
    '',
    `この形式モデルは \`${key}\` の状態遷移図から draft の put が導出した。手で直さず、仕様書を直して導出し直す。`,
    '',
    '## 状態遷移',
    '',
    '```mermaid',
    'stateDiagram-v2',
    ...(initial ? [`    [*] --> ${initial}`] : []),
    ...valid.map((e) => `    ${e.from} --> ${e.to}${e.label ? ` : ${e.label}` : ''}`),
    ...terminals.map((t) => `    ${t} --> [*]`),
    '```',
    '',
    '## 検証する性質',
    '',
    '| 性質 | 内容 |',
    '|---|---|',
    '| `TypeOK` | 状態変数が仕様書の状態の集合に入る |',
    '| `DeadlockFree` | 終端でない状態では、ステップの上限まで次の遷移がある |',
    '| `ValidTerminal` | 終端の状態に着いた実行がステップの上限の内にある |',
    '',
    `- \`MaxSteps\`（${MAX_STEPS}）は導出が置いた探索の範囲で、仕様の上限ではない。`,
    '- 矢印のラベルに書いた条件はモデルに入らない。',
    ...(marked.length ? [`- このモデルが確かめない性質（\`${INVARIANT_MARK}\` の印の付いた仕様項目）: ${marked.join('、')}`] : []),
    '',
    ...(warnings.length ? ['## 警告', '', ...warnings.map((w) => `- ${w.text}`), ''] : []),
    '## 実行',
    '',
    '```bash',
    'node --test check.test.mjs',
    `java -cp /path/to/tla2tools.jar tlc2.TLC ${model}.tla -config ${model}.cfg`,
    '```',
    '',
  ].join('\n')
  const check = [
    "import assert from 'node:assert/strict'",
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    "import test from 'node:test'",
    '',
    'const here = path.dirname(fileURLToPath(import.meta.url))',
    `const states = ${q(states)}`,
    `const initial = ${q(initial)}`,
    `const terminals = new Set(${q(terminals)})`,
    `const transitions = ${q(valid.map((e) => ({ from: e.from, to: e.to })))}`,
    '',
    "test('モデルのファイルがあり、性質を持つ', () => {",
    `  const tla = fs.readFileSync(path.join(here, ${q(`${model}.tla`)}), 'utf8')`,
    `  assert.match(tla, /MODULE ${model}\\b/)`,
    '  for (const p of ["TypeOK", "DeadlockFree", "ValidTerminal"]) assert.match(tla, new RegExp(`^${p} ==`, "m"))',
    `  assert.ok(fs.existsSync(path.join(here, ${q(`${model}.cfg`)})))`,
    '})',
    '',
    "test('有界の到達検査: 終端でない状態は出口を持ち、終端に着ける', () => {",
    '  const next = new Map()',
    '  for (const t of transitions) next.set(t.from, [...(next.get(t.from) || []), t.to])',
    '  const seen = new Set()',
    '  const queue = initial ? [initial] : [...states]',
    '  let reached = terminals.size === 0',
    '  while (queue.length) {',
    '    const s = queue.shift()',
    '    if (seen.has(s)) continue',
    '    seen.add(s)',
    '    assert.ok(states.includes(s), `宣言に無い状態: ${s}`)',
    '    if (terminals.has(s)) reached = true',
    '    else assert.ok((next.get(s) || []).length > 0, `終端でない状態に出口が無い: ${s}`)',
    '    queue.push(...(next.get(s) || []).filter((n) => !seen.has(n)))',
    '  }',
    "  assert.ok(reached, '終端に着けない')",
    '})',
    '',
  ].join('\n')
  return {
    key, topic, model, states: states.length, transitions: valid.length, warnings,
    files: { [`${model}.tla`]: tla, [`${model}.cfg`]: cfg, 'README.md': readme, 'check.test.mjs': check },
  }
}
