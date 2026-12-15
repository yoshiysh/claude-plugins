// INV-1〜INV-4 の静的な検査器（.agents/skills/ledger/references/api.md「不変条件の静的な検査」）。
// 兄弟のスキルのファイルを読み、acorn（別の plugin の package）を使うので、ledger の scripts でなくリポジトリ直下の tests/ に置く。
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const acorn = createRequire(path.join(ROOT, 'plugins', 'workflow', 'skills', 'dynamic-workflow-runner', 'scripts', 'runtime', 'package.json'))('acorn')
const PARSE_OPTS = { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowHashBang: true, locations: true }

const ROUTER = 'loom' // INV-3 を当てないスキル（並びを持つ router）。ディレクトリ名で見分ける
const DESIGN = 'design' // INV-4 の design の置き場の規則を当てないスキル（置き場の持ち主）
// design の自分の置き場（<stateDir>/design/docs）を指す文字列。添付の置き場（out/design/docs）は当てない。
const DESIGN_DOCS_RE = /(?<!out\/)(?<![\w.-])design\/docs(?![\w.-])/
const FS_MODULES = ['node:fs', 'node:fs/promises', 'fs', 'fs/promises']
const PATH_MODULES = ['node:path', 'path']
const TWO_PATHS = ['rename', 'copyFile', 'cp', 'symlink', 'link']
// node:fs の export のうち関数のもの（constants などの値は参照してよい）。
const isFsFunction = (source, name) => typeof (source.endsWith('promises') ? nodeFsPromises : nodeFs)[name] === 'function'

const TEXT = {
  inv1: {
    api: ['手がかりの口と種類の定数を名前で束縛しないと、INV-2 と INV-3(b) の検査が呼び出しを見つけられない', 'api.mjs は名前つきの静的な import で読む'],
    other: ['兄弟のスキルか外のファイルの import', 'ledger の api.mjs が export する口を使うか、自分の scripts に置く。兄弟のファイルを読むテストはリポジトリ直下の tests/ へ移す'],
    expr: ['指定子を静的に照らせない', '文字列の literal で書く。一時ディレクトリの fixture は子プロセスで流す'],
    createRequire: ['createRequire の名前を使う（loom のスキルは ledger の api.mjs と組込みの import で足り、createRequire を通る import は束縛を追っても漏れる）', 'createRequire を使わず、静的な import で読む。別の package が要るテストはリポジトリ直下の tests/ へ移す'],
  },
  inv2: {
    meta: ['openLedger の第 1 引数が import.meta.url そのものでない（呼んだ file 以外から持ち主を導ける）', '第 1 引数に import.meta.url をそのまま書く。持ち主を引数で渡す関数を挟まない'],
    ref: ['openLedger を呼び出しの callee 以外で参照する（別名・引数・object への格納は、呼ぶ file と持ち主の結びを切る）', '第 1 引数に import.meta.url をそのまま書く。持ち主を引数で渡す関数を挟まない'],
    fsForm: ['`fs.writeFileSync` のように object 越しに呼ぶと、path の引数の規則が呼び出しを見つけられない', "`import { writeFileSync } from 'node:fs'` の形で読む"],
    fsRef: ['node:fs の名前つきの関数を呼び出しの callee 以外で参照する（別名・引数を通すと、path の引数の規則が呼び出しを見つけられない）', 'node:fs の関数は import した名前のまま、その場で呼ぶ'],
    fsPath: ['stateDir の中を node:fs で直に開く（stateDir の値か手がかりの操作の返す path を path の引数に渡す）', 'Ledger の操作か readContract を使う'],
  },
  inv3: {
    c: (roots, name) => [`CLI の引数・契約ファイル・自分の台帳の欄から来た値（${roots.join('・') || '出どころ'}）を兄弟のスキル名 ${name} と比べる`, '呼ぶ側で振る舞いを変えず、振る舞いの違いを入力の性質（契約の欄の値・CLI の意味の引数）で受ける。比べる値は自分の literal から書いた自分の台帳の欄から取る'],
    a: (key) => [`呼ぶ側を表す値の入口 ${key} が、兄弟のスキル名との比較の出どころになる`, '呼ぶ側を示す引数・欄を置かない。振る舞いの違いを入力の性質（契約の欄の値・CLI の意味の引数）で受ける'],
    b: ['種類の定数（KIND）を読み出しの引数の外で使う', '種類の定数は読み出しの引数にだけ渡す。書き込みは自分の契約ファイルの名前で行う'],
  },
  // ledger の references/api.md「INV-4 契約」の表。
  inv4: {
    log: ['判断ログは人が読む写しで、スキルが読む契約ファイルでない', '司令塔の判断は各スキルの status の出来事から読む'],
    docs: ['design の自分の置き場は契約でなく、照合していない設計書を読む', '契約の `files` の名前を `readAttached` で読む'],
  },
}

const realOr = (p) => { try { return realpathSync(p) } catch { return p } }
const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const isFn = (n) => n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')

function childrenOf(node) {
  const out = []
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k.startsWith('__')) continue
    const v = node[k]
    if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === 'string') out.push(x) } else if (v && typeof v.type === 'string') out.push(v)
  }
  return out
}
function walk(node, scope, fn) {
  fn(node, scope)
  const s = node.__scope || scope
  for (const c of childrenOf(node)) walk(c, s, fn)
}

function scriptFiles(dir) {
  const out = []
  const rec = (d) => {
    for (const e of readdirSync(d).sort()) {
      if (e === 'node_modules') continue
      const p = path.join(d, e)
      const st = lstatSync(p)
      if (st.isDirectory()) rec(p)
      else if (/\.(mjs|js)$/.test(e) && (st.isFile() || (st.isSymbolicLink() && existsSync(p) && statSync(p).isFile()))) out.push(p)
    }
  }
  if (existsSync(dir)) rec(dir)
  return out
}

// ---------------- 束縛（関数の単位の scope。ブロックは関数に寄せる） ----------------

function declarePattern(p, scope, b) {
  if (!p) return
  if (p.type === 'Identifier') scope.names.set(p.name, { name: p.name, scope, ...b, init: b.direct ? b.init : null })
  else if (p.type === 'ObjectPattern') for (const q of p.properties) declarePattern(q.type === 'RestElement' ? q.argument : q.value, scope, { ...b, direct: false })
  else if (p.type === 'ArrayPattern') for (const q of p.elements) declarePattern(q, scope, { ...b, direct: false })
  else if (p.type === 'AssignmentPattern') declarePattern(p.left, scope, b)
  else if (p.type === 'RestElement') declarePattern(p.argument, scope, { ...b, direct: false })
}
function prepare(file) {
  const newScope = (parent, node) => { const s = { parent, node, names: new Map() }; node.__scope = s; return s }
  const rec = (node, scope, parent) => {
    node.__parent = parent
    let inner = scope
    if (node.type === 'Program') inner = newScope(null, node)
    else if (isFn(node)) {
      if (node.type === 'FunctionDeclaration' && node.id) scope.names.set(node.id.name, { name: node.id.name, scope, kind: 'fn', fn: node, file })
      inner = newScope(scope, node)
      if (node.type === 'FunctionExpression' && node.id) inner.names.set(node.id.name, { name: node.id.name, scope: inner, kind: 'fn', fn: node, file })
      node.params.forEach((p, i) => declarePattern(p, inner, { kind: 'param', index: i, file, direct: true }))
    } else if (node.type === 'VariableDeclarator') {
      declarePattern(node.id, scope, { kind: node.__parent && node.__parent.kind === 'const' ? 'const' : 'var', init: node.init, file, direct: true })
      if (node.id.type === 'Identifier' && isFn(node.init)) scope.names.get(node.id.name).fn = node.init
    } else if (node.type === 'ClassDeclaration' && node.id) scope.names.set(node.id.name, { name: node.id.name, scope, kind: 'class', file })
    else if (node.type === 'CatchClause' && node.param) declarePattern(node.param, scope, { kind: 'var', file, direct: false })
    else if (node.type === 'ImportDeclaration') {
      for (const s of node.specifiers) scope.names.set(s.local.name, { name: s.local.name, scope, kind: 'import', file, imp: { source: node.source.value, type: s.type, imported: s.type === 'ImportSpecifier' ? (s.imported.name ?? s.imported.value) : null } })
    }
    for (const c of childrenOf(node)) rec(c, inner, node)
  }
  rec(file.ast, null, null)
}
function declaredNames(p, out) {
  if (!p) return
  if (p.type === 'Identifier') out.push(p.name)
  else if (p.type === 'ArrayPattern') for (const q of p.elements) declaredNames(q, out)
  else if (p.type === 'ObjectPattern') for (const q of p.properties) declaredNames(q.type === 'RestElement' ? q.argument : q.value, out)
  else if (p.type === 'AssignmentPattern') declaredNames(p.left, out)
  else if (p.type === 'RestElement') declaredNames(p.argument, out)
}
function resolve(name, scope) {
  for (let s = scope; s; s = s.parent) if (s.names.has(name)) return s.names.get(name)
  return null
}
// Identifier が値の参照か（宣言・欄の名前・import の名前でないか）。
function isReference(node, parent) {
  if (!parent) return true
  switch (parent.type) {
    case 'MemberExpression': return parent.object === node || parent.computed
    case 'Property': return parent.value === node || parent.computed
    case 'MethodDefinition': case 'PropertyDefinition': return parent.computed && parent.key === node
    case 'ImportSpecifier': case 'ImportDefaultSpecifier': case 'ImportNamespaceSpecifier': return false
    case 'ExportSpecifier': return parent.local === node
    case 'VariableDeclarator': return parent.init === node
    case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': return parent.body === node
    case 'ClassDeclaration': case 'ClassExpression': return parent.superClass === node
    case 'LabeledStatement': case 'BreakStatement': case 'ContinueStatement': return false
    case 'CatchClause': return false
    default: return true
  }
}

const calleeName = (c) => (c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' ? propName(c) : null)
// createRequire の名前の出現（識別子・specifier・分割代入の鍵・member の property・計算した member の文字列の literal）。
function namesCreateRequire(n) {
  if (n.type === 'Identifier') return n.name === 'createRequire'
  if (n.type === 'Literal' && n.value === 'createRequire') {
    const p = n.__parent
    return !!p && ((p.type === 'MemberExpression' && p.computed && p.property === n) || (p.type === 'Property' && p.key === n) || ((p.type === 'ImportSpecifier' || p.type === 'ExportSpecifier') && p.local !== n))
  }
  return false
}
const literalString = (n) => {
  if (!n) return null
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value
  if (n.type === 'TemplateLiteral' && n.expressions.length === 0) return n.quasis[0].value.cooked
  return null
}
const propName = (n) => (!n.computed ? (n.property.type === 'Identifier' ? n.property.name : null) : literalString(n.property))
const keyName = (p) => (p.computed ? literalString(p.key) : p.key.type === 'Identifier' ? p.key.name : typeof p.key.value === 'string' ? p.key.value : null)
// member の鍵の並び（根の識別子は含めない）。静的に決まらない鍵があれば、その後ろだけ。
function keyChain(n) {
  const out = []
  let cur = n
  while (cur && cur.type === 'MemberExpression') {
    const k = propName(cur)
    if (k === null) break
    out.unshift(k)
    cur = cur.object
  }
  return out
}
const tracked = (m) => m.startsWith('--') || m.startsWith('field:') || m.startsWith('contract:') || m === 'argv'

// ledger の api.mjs の SURFACE を、実行せずに AST から読む（名前を検査器に写さない）。
function surfaceOf(apiFile) {
  const empty = { bind: [], read: [], kinds: [] }
  if (!apiFile || !existsSync(apiFile)) return empty
  const ast = acorn.parse(readFileSync(apiFile, 'utf8'), PARSE_OPTS)
  const unfreeze = (n) => (n && n.type === 'CallExpression' && n.arguments.length === 1 ? unfreeze(n.arguments[0]) : n)
  let lit = null
  walk(ast, null, (n) => { if (n.type === 'VariableDeclarator' && n.id.name === 'SURFACE') lit = unfreeze(n.init) })
  if (!lit || lit.type !== 'ObjectExpression') return empty
  const out = { ...empty }
  for (const p of lit.properties) {
    const arr = unfreeze(p.value)
    if (arr && arr.type === 'ArrayExpression') out[keyName(p)] = arr.elements.map(literalString).filter(Boolean)
  }
  return out
}

// ---------------- 1 つのスキルの解析 ----------------

function analyzeSkill(ctx, name) {
  const skillDir = path.join(ctx.skillsRoot, name)
  const selfReal = realOr(skillDir)
  const isLedger = name === ctx.ledger
  const want = (inv) => ctx.invariants.includes(inv) && (inv === 'INV-1' || !isLedger) && !(inv === 'INV-3' && name === ROUTER)
  const siblings = ctx.skills.filter((s) => s !== name)
  const nameValue = (v) => (siblings.includes(v) || (v.startsWith('loom:') && siblings.includes(v.slice(5))) ? v : null)

  const files = scriptFiles(path.join(skillDir, 'scripts')).map((abs) => {
    const src = readFileSync(abs, 'utf8')
    return { abs, dir: path.dirname(abs), rel: path.relative(ctx.skillsRoot, abs), ast: acorn.parse(src, PARSE_OPTS) }
  })
  for (const f of files) prepare(f)

  const resolveSpec = (file, v) => (v.startsWith('.') || v.startsWith('/') ? realOr(path.resolve(file.dir, v)) : null)
  const isApi = (file, v) => !!ctx.apiReal && resolveSpec(file, v) === ctx.apiReal
  const ownSpec = (file, v) => { const r = resolveSpec(file, v); return !!r && inside(selfReal, r) }
  // api.mjs から名前つきで束縛した名前の類（bind・read・kinds）。
  const apiRole = (b) => {
    if (!b || b.kind !== 'import' || b.imp.type !== 'ImportSpecifier' || !isApi(b.file, b.imp.source)) return null
    for (const r of ['bind', 'read', 'kinds']) if (ctx.surface[r].includes(b.imp.imported)) return r
    return null
  }
  const roleOf = (n, scope) => (n && n.type === 'Identifier' ? apiRole(resolve(n.name, scope)) : null)
  const moduleOf = (n, scope) => { const b = n && n.type === 'Identifier' ? resolve(n.name, scope) : null; return b && b.kind === 'import' ? b.imp : null }

  // 同じスキルの名前つきの関数。
  const skillFns = new Map()
  for (const f of files) walk(f.ast, null, (n) => {
    const add = (k, fn) => { if (!skillFns.has(k)) skillFns.set(k, []); skillFns.get(k).push(fn) }
    if (n.type === 'FunctionDeclaration' && n.id) add(n.id.name, n)
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFn(n.init)) add(n.id.name, n.init)
  })
  function calleeFns(callee, scope, depth = 0) {
    if (!callee || depth > 3) return []
    if (isFn(callee)) return [callee]
    if (callee.type === 'MemberExpression' && callee.object.type === 'ObjectExpression') return tableFns(callee.object, scope, depth)
    if (callee.type !== 'Identifier') return []
    const b = resolve(callee.name, scope)
    if (!b) return skillFns.get(callee.name) || []
    if (b.fn) return [b.fn]
    if (b.kind === 'import') return b.imp.type === 'ImportSpecifier' && ownSpec(b.file, b.imp.source) ? skillFns.get(b.imp.imported) || [] : []
    if (b.init && b.init.type === 'MemberExpression' && b.init.object.type === 'ObjectExpression') return tableFns(b.init.object, b.scope, depth)
    if (b.init && b.init.type === 'Identifier') return calleeFns(b.init, b.scope, depth + 1)
    return []
  }
  const tableFns = (obj, scope, depth) => obj.properties.flatMap((p) => (p.type === 'Property' ? calleeFns(p.value, scope, depth + 1) : []))
  const returnsOf = (fn) => {
    if (fn.__returns) return fn.__returns
    const out = []
    if (fn.body.type !== 'BlockStatement') out.push(fn.body)
    else walk(fn.body, null, (n) => { if (n.type === 'ReturnStatement' && n.argument && enclosingFn(n) === fn) out.push(n.argument) })
    fn.__returns = out
    return out
  }
  const enclosingFn = (n) => { let c = n.__parent; while (c && !isFn(c)) c = c.__parent; return c }
  const paramIndex = (fn, nm) => fn.params.findIndex((p) => (p.type === 'Identifier' ? p.name : p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name : null) === nm)

  // ---------------- 印の伝わり ----------------
  const marks = new Map() // 束縛 → Set
  const paths = new Map() // 'a.b' → ['a','b']（印の付いた値を書いた台帳の欄の path）
  const stateCli = new Set()
  let changed = false
  const addTo = (b, ms) => {
    if (!b) return
    if (!marks.has(b)) marks.set(b, new Set())
    const s = marks.get(b)
    for (const m of ms) if (!s.has(m)) { s.add(m); changed = true }
  }
  const addPath = (ks) => { const k = ks.join('.'); if (ks.length && !paths.has(k)) { paths.set(k, ks); changed = true } }
  const fieldMarks = (chain) => {
    const out = []
    for (const [k, p] of paths) if (p.length <= chain.length && p.every((x, i) => chain[chain.length - p.length + i] === x)) out.push(`field:${k}`)
    return out
  }
  const memberOf = (objMarks, key) => {
    const out = new Set()
    for (const m of objMarks) {
      if (m === 'argv') out.add('argv')
      else if (m === 'args' && key !== null) out.add(`--${key}`)
      else if (m.startsWith('contract:')) out.add(m)
    }
    return out
  }

  function marksOf(e, scope) {
    if (!e) return new Set()
    switch (e.type) {
      case 'Identifier': return new Set(marks.get(resolve(e.name, scope)) || [])
      case 'MemberExpression': {
        if (e.object.type === 'Identifier' && e.object.name === 'process' && !resolve('process', scope) && propName(e) === 'argv') return new Set(['argv'])
        const out = memberOf(marksOf(e.object, scope), propName(e))
        for (const m of fieldMarks(keyChain(e))) out.add(m)
        return out
      }
      case 'ChainExpression': case 'AwaitExpression': return marksOf(e.expression || e.argument, scope)
      case 'LogicalExpression': return new Set([...marksOf(e.left, scope), ...marksOf(e.right, scope)])
      case 'ConditionalExpression': return new Set([...marksOf(e.consequent, scope), ...marksOf(e.alternate, scope)])
      case 'AssignmentExpression': return marksOf(e.right, scope)
      case 'SequenceExpression': return marksOf(e.expressions[e.expressions.length - 1], scope)
      case 'TemplateLiteral': return new Set(e.expressions.flatMap((x) => [...marksOf(x, scope)]))
      case 'BinaryExpression': return e.operator === '+' ? new Set([...marksOf(e.left, scope), ...marksOf(e.right, scope)]) : new Set()
      case 'CallExpression': return callMarks(e, scope)
      default: return new Set()
    }
  }
  function callMarks(e, scope) {
    const c = e.callee
    const args = e.arguments
    // node:path の関数の返り値は引数の印を受け継ぐ。
    const mod = c.type === 'MemberExpression' ? moduleOf(c.object, scope) : moduleOf(c, scope)
    if (mod && PATH_MODULES.includes(mod.source)) return new Set(args.flatMap((a) => [...marksOf(a, scope)]))
    const role = roleOf(c, scope)
    if (role === 'read') { const k = args[1] && args[1].type === 'MemberExpression' ? propName(args[1]) : null; return new Set([`contract:${k || '?'}`]) }
    if (role === 'bind') return new Set(['ledger'])
    if (c.type === 'MemberExpression') {
      const om = marksOf(c.object, scope)
      if (om.has('argv')) return new Set(['argv'])
      if (om.has('ledger') && ['writeSnap', 'writeLauncher', 'resultPath', 'ownPath', 'linkOwn'].includes(propName(c))) return new Set(['ledgerPath'])
    }
    const fns = calleeFns(c, scope)
    if (!fns.length) return new Set()
    if (args.some((a) => marksOf(a, scope).has('argv'))) return new Set(['args'])
    // 仮引数の欄を返す関数（need(o, 'state') は --state）。
    const out = new Set()
    for (const fn of fns) for (const r of returnsOf(fn)) {
      if (r.type !== 'MemberExpression' || r.object.type !== 'Identifier') continue
      const i = paramIndex(fn, r.object.name)
      if (i < 0 || !args[i]) continue
      let key = propName(r)
      if (r.computed && r.property.type === 'Identifier') { const j = paramIndex(fn, r.property.name); key = j >= 0 ? literalString(args[j]) : null }
      for (const m of memberOf(marksOf(args[i], scope), key)) out.add(m)
    }
    return out
  }
  // 仮引数の型（Identifier・既定値・object の分割代入）へ実引数の印を渡す。
  function intoParam(p, fnScope, arg, scope) {
    if (!p || !arg || arg.type === 'SpreadElement') return
    if (p.type === 'AssignmentPattern') return intoParam(p.left, fnScope, arg, scope)
    if (p.type === 'Identifier') return addTo(fnScope.names.get(p.name), marksOf(arg, scope))
    if (p.type === 'ArrayPattern') {
      // 配列の分割代入の要素は、配列の要素の読み出しと同じ印を受ける（process.argv の要素は argv）。
      const em = memberOf(marksOf(arg, scope), null)
      const names = []
      declaredNames(p, names)
      for (const nm of names) addTo(fnScope.names.get(nm), em)
      return
    }
    if (p.type !== 'ObjectPattern') return
    const am = arg.type === 'ObjectExpression' ? null : marksOf(arg, scope)
    for (const q of p.properties) {
      if (q.type !== 'Property') continue
      const k = keyName(q)
      const target = q.value.type === 'AssignmentPattern' ? q.value.left : q.value
      if (target.type !== 'Identifier') continue
      if (am) addTo(fnScope.names.get(target.name), memberOf(am, k))
      else {
        const src = arg.properties.find((x) => x.type === 'Property' && keyName(x) === k)
        if (src) addTo(fnScope.names.get(target.name), marksOf(src.value, scope))
      }
    }
  }
  function recordObject(obj, prefix, scope) {
    for (const p of obj.properties) {
      if (p.type !== 'Property') continue
      const k = keyName(p)
      if (k === null) continue
      if (p.value.type === 'ObjectExpression') recordObject(p.value, [...prefix, k], scope)
      else if ([...marksOf(p.value, scope)].some(tracked)) addPath([...prefix, k])
    }
  }
  const seedState = (arg, scope) => {
    if (!arg) return
    if (arg.type === 'Identifier') addTo(resolve(arg.name, scope), ['state'])
    for (const m of marksOf(arg, scope)) if (m.startsWith('--') && !stateCli.has(m)) { stateCli.add(m); changed = true }
  }

  function propagate(n, scope) {
    if (n.type === 'VariableDeclarator' && n.init) {
      if (n.id.type === 'Identifier') addTo(resolve(n.id.name, scope), marksOf(n.init, scope))
      else if (n.id.type === 'ObjectPattern' || n.id.type === 'ArrayPattern') intoParam(n.id, scope, n.init, scope)
    } else if (n.type === 'AssignmentExpression' && n.operator === '=') {
      if (n.left.type === 'Identifier') addTo(resolve(n.left.name, scope), marksOf(n.right, scope))
      else if (n.left.type === 'MemberExpression' && [...marksOf(n.right, scope)].some(tracked)) addPath(keyChain(n.left))
    } else if (n.type === 'ObjectExpression') {
      const p = n.__parent
      if (!(p && p.type === 'Property' && p.value === n && p.__parent && p.__parent.type === 'ObjectExpression')) recordObject(n, [], scope)
    } else if (n.type === 'CallExpression') {
      const role = roleOf(n.callee, scope)
      if (role === 'bind') seedState(n.arguments[1], scope)
      if (role === 'read') seedState(n.arguments[0], scope)
      for (const fn of calleeFns(n.callee, scope)) fn.params.forEach((p, i) => intoParam(p, fn.__scope, n.arguments[i], scope))
    }
  }
  for (let pass = 0; pass < 50; pass++) {
    changed = false
    for (const f of files) walk(f.ast, null, propagate)
    if (!changed) break
  }

  // ---------------- 検査 ----------------
  const out = []
  const push = (inv, file, node, [reason, fix], extra = {}) => out.push({ inv, file: file.rel, line: node.loc.start.line, end_line: node.loc.end.line, reason, fix, ...extra })
  const cRoots = new Map() // (a) の根 → 最初の (c) の違反
  const fsNamed = (b) => b && b.kind === 'import' && b.imp.type === 'ImportSpecifier' && FS_MODULES.includes(b.imp.source)

  function checkEdge(file, node, specNode) {
    const v = literalString(specNode)
    if (v === null) { if (want('INV-1')) push('INV-1', file, node, TEXT.inv1.expr); return }
    if (v.startsWith('node:') ? isBuiltin(v) : FS_MODULES.includes(v) || PATH_MODULES.includes(v)) {
      // node:fs の promises と default を名前で受けると、promises.writeFile・fs.writeFileSync のように object 越しに呼べる。
      const objectForm = node.type !== 'ImportDeclaration' || node.specifiers.some((s) => s.type !== 'ImportSpecifier' || ['promises', 'default'].includes(s.imported.name ?? s.imported.value))
      if (FS_MODULES.includes(v) && want('INV-2') && objectForm) push('INV-2', file, node, TEXT.inv2.fsForm)
      if (!v.startsWith('node:') && want('INV-1')) push('INV-1', file, node, TEXT.inv1.other)
      return
    }
    if (!want('INV-1')) return
    if (isApi(file, v)) {
      const named = node.type === 'ImportDeclaration' && node.specifiers.length > 0 && node.specifiers.every((s) => s.type === 'ImportSpecifier' && (s.imported.name ?? s.imported.value) !== 'default')
      if (!named) push('INV-1', file, node, TEXT.inv1.api)
      return
    }
    if (ownSpec(file, v)) return
    push('INV-1', file, node, TEXT.inv1.other)
  }

  // require の辺: require の名前の呼び出し、createRequire(...)(...)、createRequire(...) で初期化した束縛の呼び出し（字面で見る。createRequire の名前は別に INV-1 で断つ）。
  const isCreateRequireCall = (c) => !!c && c.type === 'CallExpression' && calleeName(c.callee) === 'createRequire'
  function isRequireCall(n, scope) {
    const c = n.callee
    if (isCreateRequireCall(c)) return true
    if (c.type !== 'Identifier') return false
    if (c.name === 'require') return true
    const b = resolve(c.name, scope)
    return !!(b && isCreateRequireCall(b.init))
  }

  function check(file) {
    return (n, scope) => {
      if (want('INV-1') && namesCreateRequire(n)) push('INV-1', file, n, TEXT.inv1.createRequire)
      if (n.type === 'ImportDeclaration' || ((n.type === 'ExportNamedDeclaration' || n.type === 'ExportAllDeclaration') && n.source)) checkEdge(file, n, n.source)
      else if (n.type === 'ImportExpression') checkEdge(file, n, n.source)
      else if (n.type === 'CallExpression' && isRequireCall(n, scope)) checkEdge(file, n, n.arguments[0])
      if (want('INV-2') && n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier' && n.callee.object.name === 'process' && !resolve('process', scope) && propName(n.callee) === 'getBuiltinModule') {
        const v = literalString(n.arguments[0])
        if (v === null || FS_MODULES.includes(v)) push('INV-2', file, n, TEXT.inv2.fsForm)
      }

      if (want('INV-2') && n.type === 'CallExpression') {
        if (roleOf(n.callee, scope) === 'bind') {
          const a = n.arguments[0]
          const ok = a && a.type === 'MemberExpression' && !a.computed && a.object.type === 'MetaProperty' && a.object.meta.name === 'import' && propName(a) === 'url'
          if (!ok) push('INV-2', file, n, TEXT.inv2.meta)
        }
        if (n.callee.type === 'Identifier' && fsNamed(resolve(n.callee.name, scope))) {
          const base = resolve(n.callee.name, scope).imp.imported.replace(/Sync$/, '')
          const idx = TWO_PATHS.includes(base) ? [0, 1] : [0]
          const bad = idx.some((i) => { const ms = marksOf(n.arguments[i], scope); return ms.has('state') || ms.has('ledgerPath') || [...ms].some((m) => stateCli.has(m)) })
          if (bad) push('INV-2', file, n, TEXT.inv2.fsPath)
        }
      }
      if (n.type === 'Identifier' && isReference(n, n.__parent)) {
        const role = roleOf(n, scope)
        const p = n.__parent
        if (role === 'bind' && want('INV-2') && !(p.type === 'CallExpression' && p.callee === n)) push('INV-2', file, n, TEXT.inv2.ref)
        const fb = resolve(n.name, scope)
        if (want('INV-2') && fsNamed(fb) && fb.imp.imported !== 'promises' && isFsFunction(fb.imp.source, fb.imp.imported) && !(p.type === 'CallExpression' && p.callee === n)) push('INV-2', file, n, TEXT.inv2.fsRef)
        if (role === 'kinds' && want('INV-3')) {
          const use = p.type === 'MemberExpression' && p.object === n ? p : n
          const call = use.__parent
          const inRead = call && call.type === 'CallExpression' && call.arguments[1] === use && roleOf(call.callee, scope) === 'read'
          // 照合の口 contractProblems(kind, data) の第 1 引数（api.md の INV-3(b)。読み出しの口と同じ扱い）。api.mjs から名前つきで束縛した関数の呼び出しだけ。
          const callee = call && call.type === 'CallExpression' ? moduleOf(call.callee, scope) : null
          const inCheck = !!callee && call.arguments[0] === use && callee.type === 'ImportSpecifier' && callee.imported === 'contractProblems' && isApi(resolve(call.callee.name, scope).file, callee.source)
          if (!inRead && !inCheck) push('INV-3(b)', file, use, TEXT.inv3.b)
        }
      }
      if (want('INV-4')) {
        if (n.type === 'Identifier' && isReference(n, n.__parent)) {
          const b = resolve(n.name, scope)
          // テストのファイル（*.test.mjs）は自分の書いた判断ログの確認のために除く（docs/design/loom.md の INV-4 の行）。
          if (!file.rel.endsWith('.test.mjs') && b && b.kind === 'import' && b.imp.type === 'ImportSpecifier' && isApi(b.file, b.imp.source) && b.imp.imported === 'readLog') push('INV-4', file, n, TEXT.inv4.log)
        }
        if (name !== DESIGN) {
          // 呼び出しの引数で直前の引数が 'out' なら、'design/docs' で始まる文字列は添付の置き場（out/design/docs）を指すので当てない。
          const p = n.__parent
          const at = p && p.type === 'CallExpression' ? p.arguments.indexOf(n) : -1
          const afterOut = at > 0 && literalString(p.arguments[at - 1]) === 'out'
          const docsIn = (t) => DESIGN_DOCS_RE.test(t) && !(afterOut && t.startsWith('design/docs'))
          const docsText = (n.type === 'Literal' && typeof n.value === 'string' && docsIn(n.value))
            || (n.type === 'TemplateLiteral' && n.quasis.some((q, i) => (i === 0 ? docsIn(q.value.cooked ?? '') : DESIGN_DOCS_RE.test(q.value.cooked ?? ''))))
          const docsArgs = n.type === 'CallExpression' && n.arguments.some((a, i) => i > 0 && literalString(n.arguments[i - 1]) === 'design' && literalString(a) === 'docs' && (i < 2 || literalString(n.arguments[i - 2]) !== 'out'))
          if (docsText || docsArgs) push('INV-4', file, n, TEXT.inv4.docs)
        }
      }
      if (want('INV-3')) {
        const nameSide = (e) => {
          let v = literalString(e)
          if (v === null && e.type === 'Identifier') {
            const b = resolve(e.name, scope)
            if (b && b.kind === 'const' && b.file === file && b.init) v = literalString(b.init)
          }
          return v === null ? null : nameValue(v)
        }
        const compare = (node, a, b) => {
          for (const [x, y] of [[a, b], [b, a]]) {
            const nm = nameSide(x)
            if (!nm) continue
            const ms = [...marksOf(y, scope)].filter(tracked)
            if (!ms.length) continue
            const roots = [...new Set(ms.flatMap((m) => (m.startsWith('--') ? [m] : m.startsWith('field:') ? [m.slice(6)] : [])))]
            push('INV-3(c)', file, node, TEXT.inv3.c(roots, nm))
            for (const r of roots) if (!cRoots.has(r)) cRoots.set(r, out[out.length - 1])
            return
          }
        }
        if (n.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(n.operator)) compare(n, n.left, n.right)
        if (n.type === 'SwitchStatement') for (const c of n.cases) if (c.test) compare(c.test, n.discriminant, c.test)
      }
    }
  }
  for (const f of files) walk(f.ast, null, check(f))
  for (const [key, v] of cRoots) out.push({ inv: 'INV-3(a)', file: v.file, line: v.line, end_line: v.end_line, reason: TEXT.inv3.a(key)[0], fix: TEXT.inv3.a(key)[1], key })
  return out
}

// skills: 兄弟とみなすスキルのディレクトリ名。ledger: ledger のディレクトリ名か null。invariants: 'INV-1'・'INV-2'・'INV-3'・'INV-4' の部分集合（既定は INV-1〜INV-3）。
export function checkSkills({ skillsRoot, skills, ledger = null, invariants = ['INV-1', 'INV-2', 'INV-3'] }) {
  const apiFile = ledger ? path.join(skillsRoot, ledger, 'scripts', 'api.mjs') : null
  const ctx = { skillsRoot, skills, ledger, invariants, apiReal: apiFile && existsSync(apiFile) ? realOr(apiFile) : null, surface: surfaceOf(apiFile) }
  const names = [...skills, ...(ledger && !skills.includes(ledger) ? [ledger] : [])]
  const seen = new Set()
  const out = []
  for (const name of names) {
    for (const v of analyzeSkill(ctx, name)) {
      const id = `${v.inv}|${v.file}|${v.line}|${v.key ?? ''}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(v)
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.inv.localeCompare(b.inv))
}
