// 設計の依存と分離の照合（design の references/design.md「依存と分離の制約」）: import の辺を設計の depends_on と boundaries に照らす純関数と、
// 同じ照合を対象の repo に残すテストの本文。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LedgerError } from './store.mjs'

// 次の印の間は、作るテストに逐語で埋める。node の組込みだけに依り、外の名前を使わない。
// <boundary-check>
import { isBuiltin } from 'node:module'
import path from 'node:path'

const SCRIPT_EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']
// TypeScript のソースを出力の拡張子で import する書き方。
const SOURCE_EXTS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }
// pure のファイルが使ってよい builtin（最初の / までの名前）。
const PURE_BUILTINS = ['path', 'url', 'util', 'assert', 'buffer', 'string_decoder', 'querystring', 'crypto']
const isScript = (p) => SCRIPT_EXTS.includes(path.posix.extname(p))

// 字句に分ける。文字列は { str }、語と記号は { v }。コメント・正規表現・${} のあるテンプレートの本文は中身を出さない。
function tokensOf(source) {
  const text = source.replace(/\r\n?/g, '\n').replace(/^#!.*/, '')
  const SKIP = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/y
  const WORD = /[\p{ID_Continue}$]+/uy
  const STRING = /'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"/y
  const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\\/[\n])+\/[a-z]*/y
  const CHUNK = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*/y
  const BEFORE_REGEX = ['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof', 'yield', 'await', 'default']
  const out = []
  const open = [] // 開いている括弧。閉じた後の / が正規表現かと、テンプレートの本文に戻るかを決める。
  let at = 0
  let regexOk = true
  const eat = (re) => { re.lastIndex = at; const m = re.exec(text); if (!m) return null; at += m[0].length; return m[0] }
  const push = (token, next) => { out.push(token); regexOk = next }
  const plain = (s) => s.replace(/\\([\s\S])/g, '$1')
  const template = (first) => {
    const body = eat(CHUNK)
    if (text.startsWith('${', at)) {
      at += 2
      open.push('template')
      push({ v: '${' }, true)
    } else {
      at += 1
      push(first ? { str: plain(body) } : { v: '`' }, false)
    }
  }
  while (at < text.length) {
    if (eat(SKIP)) continue
    const word = eat(WORD)
    if (word) {
      const member = out.length > 0 && out.at(-1).v === '.'
      push({ v: word }, !member && BEFORE_REGEX.includes(word))
      continue
    }
    const string = eat(STRING)
    if (string) { push({ str: plain(string.slice(1, -1)) }, false); continue }
    // JSX の自己終了の /> を正規表現と読まない（<A b={c} />、<A<T> />、<track default />）。=> の後の / は正規表現。
    const before = out.at(-1)?.v
    const selfClosing = text.startsWith('/>', at) && (before === '}' || before === 'default' || (before === '>' && out.at(-2)?.v !== '='))
    if (regexOk && !selfClosing && eat(REGEX)) { push({ v: '/' }, false); continue }
    const c = ['...', '++', '--'].find((x) => text.startsWith(x, at)) || text[at]
    at += c.length
    if (c === '`') template(true)
    else if (c === '(') { open.push(['if', 'while', 'for', 'with'].includes(out.at(-1)?.v) ? 'head' : c); push({ v: c }, true) }
    else if (c === '{' || c === '[') { open.push(c); push({ v: c }, true) }
    else if (c === '}' && open.at(-1) === 'template') { open.pop(); template(false) }
    else if (c === ')' || c === ']' || c === '}') push({ v: c }, open.pop() === 'head' || c === '}')
    // < の後の / は JSX の閉じるタグ。
    else push({ v: c }, !['<', '++', '--', '.'].includes(c))
  }
  return out
}

// 本文が import する指定子。型だけの import・export と、文字列でない動的な import は数えない。
function specifiersOf(source) {
  const ts = tokensOf(source)
  const v = (i) => ts[i]?.v
  const str = (i) => ts[i]?.str
  const out = []
  const add = (s) => { if (s !== undefined) out.push(s) }
  for (let i = 0; i < ts.length; i++) {
    const word = v(i)
    if (!['import', 'export', 'require'].includes(word) || v(i - 1) === '.') continue
    if (word !== 'export' && v(i + 1) === '(') {
      if ([')', ','].includes(v(i + 3))) add(str(i + 2))
    } else if (word === 'import') {
      if (str(i + 1) !== undefined) { add(str(i + 1)); continue }
      const typeOnly = v(i + 1) === 'type' && v(i + 2) !== ',' && !(v(i + 2) === 'from' && str(i + 3) !== undefined)
      if (typeOnly) continue
      let depth = 0
      for (let j = i + 1; j < ts.length; j++) {
        if (v(j) === '{') depth += 1
        else if (v(j) === '}') depth -= 1
        else if (depth > 0) continue
        else if (v(j) === 'from' && str(j + 1) !== undefined) { add(str(j + 1)); break }
        else if (!/^(?:[\p{ID_Continue}$]+|[*,])$/u.test(v(j) ?? '')) break
      }
    } else if (word === 'export') {
      let j = i + 1
      if (v(j) === '*') j += v(j + 1) === 'as' ? 3 : 1
      else if (v(j) === '{') { while (j < ts.length && v(j) !== '}') j += 1; j += 1 } else continue
      if (v(j) === 'from') add(str(j + 1))
    }
  }
  return out
}

// 相対の指定子が指す repo のファイル。無いものと repo の外は null。
function resolveFrom(from, spec, exists) {
  for (const s of new Set([spec, spec.replace(/[?#].*$/, '')])) {
    const base = path.posix.join(path.posix.dirname(from), s)
    if (base === '..' || base.startsWith('../')) return null
    const ext = path.posix.extname(base)
    const index = SCRIPT_EXTS.map((e) => path.posix.join(base, `index${e}`))
    const isDir = /(?:^|\/)\.{0,2}$/.test(s)
    const found = (isDir ? index : [base, ...(SOURCE_EXTS[ext] || []).map((e) => base.slice(0, -ext.length) + e), ...SCRIPT_EXTS.map((e) => base + e), ...index]).find(exists)
    if (found) return found
  }
  return null
}

// files（path → { allow, pure }）の import の違反。readText は repo からの path の本文か null を返す。
// allow は直接の import だけに当てる。pure は、files に無いファイルを介した先まで辿る。
// only は照らす path、except は違反に数えない辺（{ from, to }。to は path か、node: を外した module の名前）。
export function boundaryProblems(files, readText, { only = Object.keys(files), except = [] } = {}) {
  const texts = new Map()
  const read = (p) => { if (!texts.has(p)) texts.set(p, readText(p)); return texts.get(p) }
  const specs = new Map()
  const specsOf = (p) => { if (!specs.has(p)) specs.set(p, specifiersOf(read(p) ?? '')); return specs.get(p) }
  const owned = (p) => Object.hasOwn(files, p)
  const exists = (p) => owned(p) || read(p) !== null
  const problems = new Set()
  for (const from of only.filter(owned)) {
    if (read(from) === null) { problems.add(`${from}: ファイルが無い`); continue }
    const { allow, pure } = files[from]
    const report = (to, why) => { if (!except.some((e) => e.from === from && e.to === to)) problems.add(`${from}: ${why}（型だけなら import type … from にする）: ${to}`) }
    const seen = new Set([from])
    for (const file of seen) {
      for (const spec of specsOf(file)) {
        if (/^\.\.?(?:\/|$)/.test(spec)) {
          const to = resolveFrom(file, spec, exists)
          if (to === null) continue
          if (!owned(to)) { if (pure && isScript(to)) seen.add(to) } else if (file === from && !allow.includes(to)) report(to, '許していないファイルを import している')
          else if (pure && !files[to].pure) report(to, 'pure のファイルから pure でないファイルに import で届く')
        } else if (pure && isBuiltin(spec)) {
          const name = spec.replace(/^node:/, '')
          if (!PURE_BUILTINS.includes(name.split('/')[0])) report(name, 'pure のファイルから使えない builtin に import で届く')
        }
      }
    }
  }
  return [...problems]
}
// </boundary-check>

export const BOUNDARY_MARK = 'loom:design-boundaries'

const sorted = (xs) => [...new Set(xs)].sort()
const byPath = (files) => Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))

// 設計の契約（units・boundaries）から、code の単位のファイルごとの規則と、照らせない path を導く。
export function boundaryRulesOf({ units, boundaries }) {
  const byId = new Map(units.map((u) => [u.id, u]))
  const code = units.filter((u) => u.kind === 'code')
  const files = {}
  for (const u of code) {
    const reach = new Set([u.id])
    for (const id of reach) for (const d of byId.get(id)?.depends_on || []) reach.add(d)
    const allow = sorted(code.filter((x) => reach.has(x.id)).flatMap((x) => x.paths).filter(isScript))
    for (const p of u.paths.filter(isScript)) files[p] = { allow, pure: boundaries.pure.includes(u.id) }
  }
  return { files: byPath(files), unchecked: sorted(code.flatMap((u) => u.paths).filter((p) => !isScript(p))) }
}

const isPaths = (x) => Array.isArray(x) && x.every((p) => typeof p === 'string')
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
// loom が作ったテストの本文か（先頭行の印）。
export const isBoundaryTest = (text) => text.split('\n', 1)[0].includes(BOUNDARY_MARK)
function rulesIn(text) {
  if (!isBoundaryTest(text)) throw new LedgerError(`先頭行に生成の印（${BOUNDARY_MARK}）が無い。loom が作ったテストではないので書き換えない`)
  const m = /^const RULES = ([\s\S]*?)^\/\/ <\/rules>\r?$/m.exec(text)
  let rules = null
  try { rules = JSON.parse(m[1]) } catch { /* 下の形の照合で拒む */ }
  const ok = isObject(rules) && isPaths(rules.unchecked) && isObject(rules.files)
    && Object.values(rules.files).every((r) => isObject(r) && isPaths(r.allow) && typeof r.pure === 'boolean')
  if (!ok) throw new LedgerError('RULES を読めない（JSON の { files: { path: { allow, pure } }, unchecked } でない）。RULES を直すか、このファイルを消す')
  return rules
}

// 前に作ったテストの本文から、今の設計に無く repo に在るファイルの規則を引き継ぐ。
// 引き継いだファイルと今の設計のファイルの間は、前の規則が決めていた向き（前の RULES にあったファイルへの allow）だけを保ち、ほかは許す。
export function mergeBoundaryRules(prevText, rules, exists) {
  if (prevText === null) return rules
  const prev = rulesIn(prevText)
  const left = (p) => !Object.hasOwn(rules.files, p) && exists(p)
  const kept = Object.keys(prev.files).filter(left)
  const added = Object.keys(rules.files).filter((p) => !Object.hasOwn(prev.files, p))
  const widen = (r, more) => ({ ...r, allow: sorted([...r.allow, ...more]) })
  const files = Object.fromEntries([...kept.map((p) => [p, widen(prev.files[p], added)]), ...Object.entries(rules.files).map(([p, r]) => [p, widen(r, kept)])])
  return { files: byPath(files), unchecked: sorted([...rules.unchecked, ...prev.unchecked.filter(left)]) }
}

// repo の file に置く、node:test のテストの本文。
export function boundaryTestOf(rules, { path: file }) {
  const self = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const check = /^\/\/ <boundary-check>\r?\n([\s\S]*?)^\/\/ <\/boundary-check>\r?$/m.exec(self)[1]
  const root = '../'.repeat(file.split('/').length - 1) || './'
  return `// ${BOUNDARY_MARK}: loom の implement が設計の依存と分離から作ったテスト。この行を消すと、次の設計が規則を引き継げない。
//
// RULES は、ファイルごとに import してよいファイル（allow）と、I/O を持たないか（pure）。設計を変えたら JSON のまま直す。
// 流すには node --test にこのファイルを渡す。repo のテストの命令が拾わなければ、この命令を CI に足す。
// 照らすのは JS/TS の文字列の import・export from・import()・require() だけ。照らさないもの:
// - RULES の unchecked（ほかの言語のファイル。skip として出る）
// - npm の package の中身、path の別名（tsconfig の paths、package.json の imports）、workspace の名前、文字列でない動的な import
// - RULES に無いファイルを介した allow の違反（pure は介した先まで照らす）
// - 時計・乱数・global（fetch、process など）と、共有の状態
// 型の位置の import('./x').T と import type X = require('./x') は、型だけでも import に数える。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
${check}
// <rules>
const RULES = ${JSON.stringify({ files: byPath(rules.files), unchecked: rules.unchecked }, null, 2)}
// </rules>

const ROOT = fileURLToPath(new URL('${root}', import.meta.url))
const readText = (p) => { try { return readFileSync(path.join(ROOT, p), 'utf8') } catch { return null } }

test('設計の依存と分離: import が RULES に合う', () => {
  const problems = boundaryProblems(RULES.files, readText)
  assert.equal(problems.length, 0, \`\${problems.join('\\n')}\\n設計を変えたのなら、このファイルの RULES の allow と pure を直す（消したファイルは項目ごと消す）。\`)
})
for (const p of RULES.unchecked) test(\`照らしていない（JS/TS でない）: \${p}\`, { skip: true }, () => {})
`
}
