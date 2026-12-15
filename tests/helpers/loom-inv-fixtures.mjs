// 静的な検査器（tests/helpers/loom-inv.mjs）の fixture の表（.agents/skills/ledger/references/api.md「不変条件の静的な検査」、完了の条件 3）。
// 各項は一時ディレクトリの skillsRoot に作るファイル（skillsRoot からの相対 path → 中身）。当たるべき行は行末の「// ←INV-n」の印で示し、
// 印の無い項は違反 0 件を期待する。印の注釈は兄弟のスキル名を含まない（注釈の中の名前は拾わないことも同時に照らす）。
// loom の 16 の名前（loom.md の決定 3 の 11 と決定 9 の issue と、prd-spec 分割の内部スキル triage・flow・settle・draft）。ledger は兄弟とみなさず、ledger の引数で渡す。
export const LOOM_NAMES = ['loom', 'ledger', 'goal', 'design', 'test', 'implement', 'verify', 'audit', 'probe', 'retro', 'locate', 'issue', 'triage', 'flow', 'settle', 'draft']
export const SIBLINGS = LOOM_NAMES.filter((n) => n !== 'ledger')

// ledger は本物の scripts のうちテストでないファイル（api.mjs・store.mjs など）をテストが一時ディレクトリへ写す（LEDGER_FILES）。
export const LEDGER_FILES = (name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'test-harness.mjs'

// CLI の引数を解く同じスキルの関数（process.argv の配列をそのまま渡す）。
const PARSE = [
  'function parseArgs(argv) {',
  '  const o = {}',
  '  for (let i = 0; i < argv.length; i += 2) o[argv[i].slice(2)] = argv[i + 1]',
  '  return o',
  '}',
  'const o = parseArgs(process.argv.slice(2))',
]
const API = "import { openLedger, readContract, KIND } from '../../ledger/scripts/api.mjs'"
const src = (...lines) => lines.flat().join('\n') + '\n'

export const CASES = [
  // ---------------- INV-1 ----------------
  {
    name: '兄弟のスキルの scripts の import',
    files: {
      'goal/scripts/a.mjs': src("import { x } from '../../design/scripts/core.mjs' // ←INV-1", 'export const y = x'),
      'design/scripts/core.mjs': src('export const x = 1'),
    },
  },
  {
    name: 'ledger の api.mjs 以外のファイルの import',
    files: { 'goal/scripts/a.mjs': src("import { sha16 } from '../../ledger/scripts/store.mjs' // ←INV-1", 'export const y = sha16') },
  },
  {
    name: '式の指定子（計算した path の import() と式を含む template）',
    files: {
      'goal/scripts/a.mjs': src(
        "import path from 'node:path'",
        'const name = process.argv[2]',
        "export const m = await import(path.join(import.meta.dirname, 'x.mjs')) // ←INV-1",
        'export const n = await import(`./${name}.mjs`) // ←INV-1',
      ),
    },
  },
  {
    name: 'api.mjs の namespace import',
    files: { 'goal/scripts/a.mjs': src("import * as api from '../../ledger/scripts/api.mjs' // ←INV-1", 'export const y = api') },
  },
  {
    name: 'api.mjs の default import',
    files: { 'goal/scripts/a.mjs': src("import api from '../../ledger/scripts/api.mjs' // ←INV-1", 'export const y = api') },
  },
  {
    name: 'api.mjs の literal の指定子の動的な import()',
    files: { 'goal/scripts/a.mjs': src("export const api = await import('../../ledger/scripts/api.mjs') // ←INV-1") },
  },
  {
    name: 'api.mjs の require',
    files: { 'goal/scripts/a.mjs': src("export const a = require('../../ledger/scripts/api.mjs') // ←INV-1") },
  },
  {
    name: 'api.mjs の default を名前つきの形（{ default as x }）で import する',
    files: { 'goal/scripts/a.mjs': src("import { default as x } from '../../ledger/scripts/api.mjs' // ←INV-1", 'export const y = x') },
  },
  {
    name: 'api.mjs の再 export（名前つきと全て）',
    files: {
      'goal/scripts/a.mjs': src(
        "export { openLedger } from '../../ledger/scripts/api.mjs' // ←INV-1",
        "export * from '../../ledger/scripts/api.mjs' // ←INV-1",
      ),
    },
  },
  {
    name: 'api.openLedger(new URL(兄弟の path, import.meta.url).href, dir) は namespace import の段で INV-1 に当たる',
    files: {
      'design/scripts/a.mjs': src(
        "import * as api from '../../ledger/scripts/api.mjs' // ←INV-1",
        'const dir = process.argv[2]',
        "export const L = api.openLedger(new URL('../../goal/scripts/x.mjs', import.meta.url).href, dir)",
      ),
    },
  },
  {
    name: 'loom（router）にも INV-1 は当たる',
    files: { 'loom/scripts/a.mjs': src("import { x } from '../../goal/scripts/core.mjs' // ←INV-1", 'export const y = x'), 'goal/scripts/core.mjs': src('export const x = 1') },
  },
  {
    name: 'ledger 自身の file も、./api.mjs は名前つきの静的な import だけ（表の api.mjs の行を自分のスキルの行より先に当てる）',
    files: {
      'ledger/scripts/own.test.mjs': src(
        "import * as api from './api.mjs' // ←INV-1",
        "import { openLedger } from './api.mjs'",
        "import { sha16 } from './store.mjs'",
        'export const y = [api, openLedger, sha16]',
      ),
    },
  },
  // ---------------- INV-2 ----------------
  {
    name: 'node:fs の default・namespace・動的な import と require',
    files: {
      'goal/scripts/a.mjs': src(
        "import fs from 'node:fs' // ←INV-2",
        "import * as fs2 from 'node:fs' // ←INV-2",
        "import fsp from 'node:fs/promises' // ←INV-2",
        "const fs3 = await import('node:fs') // ←INV-2",
        "const fs4 = require('node:fs') // ←INV-2",
        'export const all = [fs, fs2, fsp, fs3, fs4]',
      ),
    },
  },
  {
    name: '--dir のような別の名前の旗で受けて openLedger の第 2 引数に渡した値から path.join で作った path を writeFileSync に渡す',
    files: {
      'goal/scripts/cli.mjs': src(
        API,
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        PARSE,
        'const L = openLedger(import.meta.url, o.dir)',
        "writeFileSync(path.join(o.dir, 'ledger.json'), '{}') // ←INV-2",
        'export { L }',
      ),
    },
  },
  {
    name: '--state から作った path を writeFileSync に渡す（束縛を通す）',
    files: {
      'goal/scripts/cli.mjs': src(
        API,
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        PARSE,
        'const dir = o.state',
        'const L = openLedger(import.meta.url, dir)',
        "const f = path.join(dir, 'out', 'design', 'status.json')",
        "writeFileSync(f, '{}') // ←INV-2",
        'export { L }',
      ),
    },
  },
  {
    name: 'openLedger に import.meta.url 以外を渡す・別名にする・引数に渡す・object に入れる',
    files: {
      'goal/scripts/a.mjs': src(
        API,
        'const dir = process.argv[2]',
        'const here = import.meta.url',
        "export const a = openLedger(new URL('../../design/scripts/x.mjs', import.meta.url).href, dir) // ←INV-2",
        'export const b = openLedger(here, dir) // ←INV-2',
        'const open = openLedger // ←INV-2',
        'const use = (f) => f',
        'export const c = use(openLedger) // ←INV-2',
        'export const d = { openLedger } // ←INV-2',
        'export const e = [open, use]',
      ),
    },
  },
  {
    name: '手がかりの ownPath・linkOwn が返す path を node:fs に渡す',
    files: {
      'goal/scripts/cli.mjs': src(
        API,
        "import { readFileSync, writeFileSync } from 'node:fs'",
        PARSE,
        'const L = openLedger(import.meta.url, o.state)',
        "readFileSync(L.ownPath('map.json'), 'utf8') // ←INV-2",
        "writeFileSync(L.linkOwn('snap/a.txt', 'verify/a.txt'), 'x') // ←INV-2",
      ),
    },
  },
  // ---------------- INV-3 ----------------
  {
    name: 'CLI の引数を書いた自分の台帳の欄を兄弟の名前と比べる（ledger-cli.mjs:614 の形）',
    files: {
      'goal/scripts/cli.mjs': src(
        PARSE,
        'const L = { origin: { source: o.source } }',
        "if (L.origin.source !== 'design') console.log('x') // ←INV-3",
      ),
    },
  },
  {
    name: 'CLI の引数を loom:<兄弟> と比べる（ledger-cli.mjs:241 の形）',
    files: {
      'design/scripts/cli.mjs': src(
        PARSE,
        'const from = o.from ?? null',
        "if (from !== null && from !== 'loom:goal') throw new Error('x') // ←INV-3",
      ),
    },
  },
  {
    name: '契約ファイルの値を兄弟の名前と比べる',
    files: {
      'goal/scripts/cli.mjs': src(
        API,
        'const dir = process.argv[2]',
        'const s = readContract(dir, KIND.GOAL_STATUS)',
        "if (s === 'test') console.log('x') // ←INV-3",
      ),
    },
  },
  {
    name: '同じ file で兄弟の名前で初期化した const の識別子と比べる（1 段だけ解く）',
    files: {
      'goal/scripts/cli.mjs': src(
        PARSE,
        "const OTHER = 'verify'",
        'if (o.caller_name === OTHER) console.log(1) // ←INV-3',
      ),
    },
  },
  {
    name: 'KIND を比べる・変数に入れる',
    files: {
      'goal/scripts/a.mjs': src(
        API,
        'const k = process.argv[2]',
        'if (k === KIND.GOAL) console.log(1) // ←INV-3',
        'export const g = KIND.GOAL // ←INV-3',
      ),
    },
  },
  {
    // 照合の口 contractProblems の第 1 引数だけは種類の定数を受ける（読み出しの口と同じ扱い）。ほかの位置・ほかの pure の関数では今のまま違反。
    name: 'contractProblems の第 1 引数の KIND は許し、第 2 引数・ほかの pure の関数・別名の関数への KIND は違反',
    files: {
      'goal/scripts/a.mjs': src(
        "import { contractProblems, contractText, KIND } from '../../ledger/scripts/api.mjs'",
        'const data = JSON.parse(process.argv[2])',
        'export const p = contractProblems(KIND.GOAL, data)',
        'export const q = contractProblems(data, KIND.GOAL) // ←INV-3',
        'export const t = contractText(KIND.GOAL) // ←INV-3',
        'const check = (k, d) => contractProblems(k, d)',
        'export const r = check(KIND.GOAL, data) // ←INV-3',
      ),
    },
  },
  // ---------------- 変異テストで生き残った規則（1〜7 の当たる側） ----------------
  {
    name: 'openLedger の第 2 引数の束縛 dir（CLI の印を持たない値）から作った path を writeFileSync に渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { openLedger } from '../../ledger/scripts/api.mjs'",
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        "const dir = path.resolve('state')",
        'export const L = openLedger(import.meta.url, dir)',
        "writeFileSync(path.join(dir, 'ledger.json'), '{}') // ←INV-2",
      ),
    },
  },
  {
    name: 'renameSync・copyFileSync の 2 つ目の path の引数に stateDir の値を渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { openLedger } from '../../ledger/scripts/api.mjs'",
        "import { renameSync, copyFileSync } from 'node:fs'",
        "import path from 'node:path'",
        "const dir = path.resolve('state')",
        'export const L = openLedger(import.meta.url, dir)',
        "renameSync('a.txt', path.join(dir, 'y')) // ←INV-2",
        "copyFileSync('b.txt', path.join(dir, 'z')) // ←INV-2",
      ),
    },
  },
  {
    name: 'stateDir の値を式に持つ template literal の path を writeFileSync に渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { openLedger } from '../../ledger/scripts/api.mjs'",
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        "const dir = path.resolve('state')",
        'export const L = openLedger(import.meta.url, dir)',
        "writeFileSync(`${dir}/x`, 'y') // ←INV-2",
      ),
    },
  },
  {
    name: 'CLI の引数を switch の判別式にして兄弟の名前の case と比べる',
    files: { 'goal/scripts/cli.mjs': src(PARSE, "switch (o.from) { case 'design': break } // ←INV-3") },
  },
  {
    name: '解いた引数の object を分割代入した値を兄弟の名前と比べる',
    files: { 'goal/scripts/cli.mjs': src(PARSE, 'const { from } = o', "if (from === 'design') console.log(1) // ←INV-3") },
  },
  {
    name: '契約ファイルの値の欄を読んで兄弟の名前と比べる',
    files: {
      'goal/scripts/cli.mjs': src(
        "import { readContract, KIND } from '../../ledger/scripts/api.mjs'",
        'const dir = process.argv[2]',
        'const s = readContract(dir, KIND.GOAL_STATUS)',
        "if (s.stopped.stop === 'test') console.log('x') // ←INV-3",
      ),
    },
  },
  // ---------------- 検査器の修正で拾う形（h1〜h9。当たる側） ----------------
  {
    name: '（h9）stateDir の値と文字列の + で作った path を writeFileSync に渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { openLedger } from '../../ledger/scripts/api.mjs'",
        "import { writeFileSync } from 'node:fs'",
        'const stateDir = process.argv[2]',
        'export const L = openLedger(import.meta.url, stateDir)',
        "writeFileSync(stateDir + '/x', 'y') // ←INV-2",
      ),
    },
  },
  {
    name: '（h1）node:module から名前つきで取った createRequire を使う',
    files: {
      'goal/scripts/a.mjs': src(
        "import { createRequire } from 'node:module' // ←INV-1",
        'export const req = createRequire(import.meta.url) // ←INV-1',
      ),
    },
  },
  {
    name: '（h5）process.argv の配列の分割代入と、argv を受けた関数の中の分割代入を兄弟の名前と比べる',
    files: {
      'goal/scripts/cli.mjs': src(
        'const [, , cmd] = process.argv',
        "if (cmd === 'design') console.log(1) // ←INV-3",
        "function main(argv) { const [command] = argv; if (command === 'design') return 1 } // ←INV-3",
        'main(process.argv.slice(2))',
      ),
    },
  },
  {
    name: '（h4）名前つきの node:fs の関数を別名にして stateDir の path を渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { openLedger } from '../../ledger/scripts/api.mjs'",
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        'const stateDir = process.argv[2]',
        'export const L = openLedger(import.meta.url, stateDir)',
        'const w = writeFileSync // ←INV-2',
        "w(path.join(stateDir, 'x'), 'y')",
      ),
    },
  },
  {
    name: '（h3）node:fs の promises を名前つきで import する（object 越しに呼ぶ形）',
    files: { 'goal/scripts/a.mjs': src("import { promises } from 'node:fs' // ←INV-2", 'export const p = promises') },
  },
  {
    name: '（h2）process.getBuiltinModule で node:fs を読む',
    files: { 'goal/scripts/a.mjs': src("export const fs = process.getBuiltinModule('node:fs') // ←INV-2") },
  },
  // ---------------- 別名と namespace を通した node:fs と createRequire（当たる側） ----------------
  {
    name: 'node:fs と node:fs/promises の default を名前つきの形（{ default as fs }）で import する',
    files: {
      'goal/scripts/a.mjs': src(
        "import { default as fs } from 'node:fs' // ←INV-2",
        "import { default as fsp } from 'node:fs/promises' // ←INV-2",
        'export const all = [fs, fsp]',
      ),
    },
  },
  {
    name: 'createRequire を別名 cr で import する',
    files: { 'goal/scripts/a.mjs': src("import { createRequire as cr } from 'node:module' // ←INV-1", 'export const x = cr') },
  },
  {
    name: 'node:module の namespace の createRequire で兄弟のファイルを読む',
    files: {
      'goal/scripts/a.mjs': src(
        "import * as mod from 'node:module'",
        "export const x = mod.createRequire(import.meta.url)('../../design/scripts/core.mjs') // ←INV-1",
      ),
      'design/scripts/core.mjs': src('export const x = 1'),
    },
  },
  {
    name: '（c1）動的な import の返り値を分割代入して createRequire を取る',
    files: {
      'goal/scripts/a.mjs': src(
        "const { createRequire } = await import('node:module') // ←INV-1",
        'export const req = createRequire(import.meta.url) // ←INV-1',
      ),
    },
  },
  {
    name: '（c2）node:module の namespace を分割代入して createRequire を取る',
    files: {
      'goal/scripts/a.mjs': src(
        "import * as m from 'node:module'",
        'const { createRequire } = m // ←INV-1',
        'export const req = createRequire(import.meta.url) // ←INV-1',
      ),
    },
  },
  {
    name: "（c3）node:module の namespace の createRequire を別名にする（m.createRequire と m['createRequire']）",
    files: {
      'goal/scripts/a.mjs': src(
        "import * as m from 'node:module'",
        'const cr = m.createRequire // ←INV-1',
        "const cr2 = m['createRequire'] // ←INV-1",
        'export const all = [cr, cr2]',
      ),
    },
  },
  {
    name: 'createRequire と名付けた自作の関数',
    files: {
      'goal/scripts/a.mjs': src(
        'function createRequire() { return () => 0 } // ←INV-1',
        'export const req = createRequire() // ←INV-1',
      ),
    },
  },
  // ---------------- 当たらない（違反 0 件） ----------------
  {
    name: '名前つきで import した node:fs の constants（関数でない export）を引数に渡す',
    files: {
      'goal/scripts/a.mjs': src(
        "import { accessSync, constants, existsSync } from 'node:fs'",
        "accessSync('/tmp', constants.R_OK)",
        "export const e = existsSync('/tmp')",
      ),
    },
  },
  {
    name: '自分の名前（goal が goal）と CLI の引数を比べる',
    files: { 'goal/scripts/cli.mjs': src(PARSE, "if (o.from === 'goal') console.log(1)", "if (o.from === 'loom:goal') console.log(2)") },
  },
  {
    name: 'audit の意図の種類 goal を自分の literal で台帳に書いて比べる',
    files: {
      'audit/scripts/a.mjs': src(
        PARSE,
        "const L = { intent: { kind: 'goal' }, phase: o.phase }",
        "if (L.intent.kind === 'goal') console.log(1)",
      ),
    },
  },
  {
    name: '段のラベル design を status-${label}.json と object の鍵にだけ使う',
    files: {
      'audit/scripts/a.mjs': src(
        API,
        PARSE,
        "const label = 'design'",
        'const L = openLedger(import.meta.url, o.state)',
        'L.writeContract(`status-${label}.json`, {})',
        'export const perStage = { design: 1, [label]: 2 }',
      ),
    },
  },
  {
    name: "import test from 'node:test' と test('design ...')",
    files: {
      'design/scripts/a.test.mjs': src(
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('design の段を流す', () => { assert.equal(1, 1) })",
        "test('goal と test の名前を持つテスト', () => {})",
      ),
    },
  },
  {
    name: 'readContract(stateDir, KIND.GOAL) と openLedger(import.meta.url, stateDir)、名前つきの node:fs で stateDir の外を書く',
    files: {
      'design/scripts/a.mjs': src(
        API,
        "import { writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        PARSE,
        'const stateDir = o.state',
        'const L = openLedger(import.meta.url, stateDir)',
        'const g = readContract(stateDir, KIND.GOAL)',
        "writeFileSync(path.join(o.repo, 'out.txt'), String(g))",
        'export { L }',
      ),
    },
  },
  // ---------------- INV-4 ----------------
  {
    name: 'ledger の外での readLog の参照（呼び出し・別名・値としての参照）',
    files: {
      'goal/scripts/a.mjs': src(
        "import { readLog, readLog as rl } from '../../ledger/scripts/api.mjs'",
        'export const rows = (s) => readLog(s) // ←INV-4',
        'export const rows2 = (s) => rl(s) // ←INV-4',
        'export const f = readLog // ←INV-4',
      ),
    },
  },
  {
    name: 'router（loom）でも readLog の参照は違反',
    files: { 'loom/scripts/a.mjs': src("import { readLog } from '../../ledger/scripts/api.mjs'", 'export const rows = readLog(process.argv[2]) // ←INV-4') },
  },
  {
    name: 'design の外で design の自分の置き場（design/docs）を指す文字列と path の組み立て',
    files: {
      'test/scripts/a.mjs': src(
        "import path from 'node:path'",
        'const s = process.argv[2]',
        "export const a = path.join(s, 'design/docs') // ←INV-4",
        "export const b = path.join(s, 'design', 'docs', 'U1.md') // ←INV-4",
        "export const c = path.resolve(s, 'design', 'docs') // ←INV-4",
        'export const d = `${s}/design/docs/U1.md` // ←INV-4',
        "export const e = s + '/design/docs' // ←INV-4",
      ),
    },
  },
  {
    name: 'INV-4 に当たらない形: design 自身の置き場、ledger とテストのファイルの readLog、契約と添付の読み出し、離れた design と docs、添付の置き場（out/design/docs）',
    files: {
      'design/scripts/a.mjs': src("import path from 'node:path'", "export const d = path.join(process.argv[2], 'design', 'docs')", "export const e = 'design/docs'"),
      'ledger/scripts/own.mjs': src("import { readLog } from './api.mjs'", 'export const rows = readLog(process.argv[2])'),
      'goal/scripts/own.test.mjs': src("import { readLog } from '../../ledger/scripts/api.mjs'", 'export const rows = readLog(process.argv[2])'),
      'test/scripts/b.mjs': src(
        "import path from 'node:path'",
        "import { readContract, readAttached, KIND } from '../../ledger/scripts/api.mjs'",
        'const s = process.argv[2]',
        'const des = readContract(s, KIND.DESIGN)',
        'export const p = des ? readAttached(s, KIND.DESIGN, des.arch_file).path : null',
        "export const q = path.join(s, 'design', 'x', 'docs')",
        "export const r = ['design', 'docs']",
        "export const o = path.join(s, 'out', 'design', 'docs', 'U1.md')",
        "export const o2 = `${s}/out/design/docs/U1.md`",
        "export const o3 = path.join(s, 'out', 'design/docs', 'U1.md')",
        '// design/docs は注釈の中だけ',
      ),
    },
  },
  {
    name: '注釈と文字列の中の名前、template literal の中の import の文',
    files: {
      'goal/scripts/a.mjs': src(
        '// design や loom:goal と比べない。test の名前は注釈の中だけ',
        "/* import { x } from '../../design/scripts/core.mjs' */",
        "export const msg = `import { writeFileSync } from 'node:fs'; import x from '../../design/scripts/core.mjs'`",
        "export const label = 'design'",
      ),
    },
  },
  {
    name: 'loom（router）は INV-3 の外: CLI の引数を下のスキルの名前と比べてよい',
    files: {
      'loom/scripts/a.mjs': src(
        PARSE,
        "if (o.mode === 'design') console.log(1)",
        "if (o.next === 'loom:goal') console.log(2)",
      ),
    },
  },
  {
    name: 'ledger には INV-1 だけを当てる: node:fs の default import と兄弟の名前との比較は ledger では違反にしない',
    files: {
      'ledger/scripts/own.mjs': src(
        "import fs from 'node:fs'",
        'const o = { from: process.argv[2] }',
        "if (o.from === 'goal') fs.writeFileSync(process.argv[3], 'x')",
      ),
    },
  },
]
