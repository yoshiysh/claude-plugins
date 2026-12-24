// formal-model: 仕様書（specifications/<topic>）の mermaid stateDiagram から、TLA+ のモデル（<Model>.tla・<Model>.cfg）と README.md・
// 有界の到達検査（check.test.mjs）を導出する（旧 prd-spec の doc_check.mjs formal-model の移植）。書く先は repo の tests/formal/<topic>/ で、
// 書くのは draft の put（監査した版だけ）。ここは純関数で、ファイルの中身を返すだけ（node:fs を使わない）。
import { sectionsOf2, stateDiagramOf } from './doc-checks.mjs'

const q = (s) => JSON.stringify(s)
export const modelNameOf = (topic) => String(topic).split(/[-_.]/).filter(Boolean).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('') || 'Spec'

// formalModelOf: 図の無い仕様書は null。files は tests/formal/<topic>/ からの相対名と中身。
export function formalModelOf({ key, topic, markdown }) {
  let edges = null
  for (const sec of sectionsOf2(markdown || '')) {
    const diag = stateDiagramOf(sec)
    if (diag && diag.length) {
      edges = diag
      break
    }
  }
  if (!edges) return null
  const initial = (edges.find((e) => e.from === '[*]') || {}).to || null
  const terminals = [...new Set(edges.filter((e) => e.to === '[*]').map((e) => e.from))]
  const valid = edges.filter((e) => e.from !== '[*]' && e.to !== '[*]')
  const states = [...new Set([...valid.flatMap((e) => [e.from, e.to]), ...(initial ? [initial] : []), ...terminals])].sort()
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
  const cfg = ['SPECIFICATION Spec', 'CONSTANTS', '    MaxSteps = 10', 'INVARIANTS', '    TypeOK', '    DeadlockFree', '    ValidTerminal', ''].join('\n')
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
    key, topic, model, states: states.length, transitions: valid.length,
    files: { [`${model}.tla`]: tla, [`${model}.cfg`]: cfg, 'README.md': readme, 'check.test.mjs': check },
  }
}
