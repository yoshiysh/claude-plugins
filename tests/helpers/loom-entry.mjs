// 入口を loom:router 1 つにし、他を隠して playbook で振り分ける形（#341）の静的な検査器。
// 正本は plugins/loom/skills/loom/references/design.md「入口と playbook（#341）」の「テストで示す振る舞い」A・B・C・E・G。
// 検査は plugin のディレクトリ（skills/・workflows/・README.md を持つ）を引数に取り、違反を { kind, skill, detail } の配列で返す。
// 本物の木で正例を、一時ディレクトリの fixture の木で負例を流す（tests/loom-router.test.mjs）。
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { isMetaStatement, parseModule } from '../../plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/source.mjs'
import { literalValue } from './workflow-source.mjs'

export const ROUTER_DIR = 'loom' // router のディレクトリ名（公開名は frontmatter の name: router）
export const ROUTER_NAME = 'router'
// INV-5 の許した辺（ディレクトリ名）。
export const ALLOWED_EDGES = {
  loom: ['goal', 'design', 'test', 'implement', 'verify', 'audit'],
  audit: ['goal', 'probe'],
  retro: ['probe'],
  design: ['goal'],
}
export const BODY_PREFIX = 'node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body '
// 名前つき Workflow の meta.name の集合（設計の値: workflow-callers.test.mjs の 8 と prd-spec-run）。
export const WORKFLOW_NAMES = ['audit-run', 'design-run', 'goal-run', 'implement-run', 'locate-run', 'prd-spec-run', 'probe-run', 'test-run', 'verify-run']

const problem = (kind, skill, detail = '') => ({ kind, skill, detail })

// ---------------- 読み出し ----------------

// frontmatter を { fields, body } に分ける。fields の値は文字列（折り畳みの `>` は行を空白 1 つで連結、`|` は改行で連結）。
export function parseFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return null
  const fields = {}
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    let value = kv[2].trim()
    if (['>', '>-', '|', '|-', ''].includes(value)) {
      const block = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].trim())
      while (block.length && block[block.length - 1] === '') block.pop()
      value = value.startsWith('|') ? block.join('\n') : block.filter((l) => l !== '').join(' ')
    } else if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    fields[kv[1]] = value
  }
  return { fields, body: md.slice(m[0].length) }
}

// SKILL.md を持つディレクトリ名の一覧。
export function skillDirs(pluginDir) {
  const skills = path.join(pluginDir, 'skills')
  return readdirSync(skills).filter((d) => statSync(path.join(skills, d)).isDirectory() && existsSync(path.join(skills, d, 'SKILL.md'))).sort()
}

function readSkill(pluginDir, dir) {
  const md = readFileSync(path.join(pluginDir, 'skills', dir, 'SKILL.md'), 'utf8')
  const fm = parseFrontmatter(md)
  return { dir, md, fields: fm ? fm.fields : {}, body: fm ? fm.body : md }
}

// `## <title>` の節の本文（次の `## ` まで）。無ければ null。
export function section(md, title) {
  const lines = md.split(/\r?\n/)
  const start = lines.findIndex((l) => l.trim() === `## ${title}`)
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break }
  return lines.slice(start + 1, end).join('\n')
}

// 節の最初の表を { header, rows }（セルは trim した文字列）で返す。
export function firstTable(text) {
  const lines = (text ?? '').split(/\r?\n/)
  const i = lines.findIndex((l) => /^\s*\|/.test(l))
  if (i < 0) return null
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  const header = cells(lines[i])
  const rows = []
  for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) rows.push(cells(lines[j]))
  return { header, rows }
}

// 表のセルがディレクトリ名を backtick で囲んだ形（`goal`）ならその名前、違えば null。
export const nameCell = (c) => (c.match(/^`([a-z0-9-]+)`$/) || [])[1] ?? null

// router のディレクトリ（frontmatter の name が router のスキル）。無ければ null。
export function routerDir(pluginDir) {
  const hits = skillDirs(pluginDir).filter((d) => readSkill(pluginDir, d).fields.name === ROUTER_NAME)
  return hits.length === 1 ? hits[0] : null
}

// fm-run の SKILL.md が内部スキルとして挙げる名前（`loom:fm-*`）。
// 内部スキル: fm-run が呼ぶ fm-*（fm-run の本文の loom:fm-<名前>）と、description が自分を「内部スキル」と書くもの
// （create の prd・spec の段の triage・flow・settle・draft）。fm-run 自身は司令塔で、索引に載る。
export function internalSkills(pluginDir) {
  const out = new Set()
  const f = path.join(pluginDir, 'skills', 'fm-run', 'SKILL.md')
  if (existsSync(f)) for (const m of readFileSync(f, 'utf8').matchAll(/loom:(fm-[a-z0-9-]+)/g)) out.add(m[1])
  for (const d of skillDirs(pluginDir)) if ((readSkill(pluginDir, d).fields.description ?? '').includes('内部スキル')) out.add(d)
  out.delete('fm-run')
  return [...out].sort()
}

// agents/openai.yaml の最上位の区画 policy の直下の allow_implicit_invocation の値（無ければ null）。
export function implicitInvocation(yamlText) {
  const lines = yamlText.split(/\r?\n/)
  const start = lines.findIndex((l) => /^policy:\s*(#.*)?$/.test(l))
  if (start < 0) return null
  let indent = null
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (l.trim() === '' || /^\s*#/.test(l)) continue
    const ind = l.match(/^(\s*)/)[1].length
    if (ind === 0) break
    if (indent === null) indent = ind
    if (ind !== indent) continue
    const m = l.match(/^\s*allow_implicit_invocation:\s*(\S+?)\s*(#.*)?$/)
    if (m) return m[1]
  }
  return null
}

// ---------------- A. 隠していること ----------------

export function checkHidden(pluginDir) {
  const out = []
  const dirs = skillDirs(pluginDir)
  const skills = dirs.map((d) => readSkill(pluginDir, d))
  const routers = skills.filter((s) => s.fields.name === ROUTER_NAME)
  if (routers.length !== 1) out.push(problem('no-entry', null, `name: router のスキルが ${routers.length} 個`))
  for (const s of skills) {
    const isRouter = s.fields.name === ROUTER_NAME
    const hidden = s.fields['disable-model-invocation'] === 'true'
    const userOff = s.fields['user-invocable'] === 'false'
    if (isRouter) {
      if (hidden) out.push(problem('entry-hidden', s.dir, 'router が disable-model-invocation: true を持つ'))
      if (userOff) out.push(problem('entry-hidden', s.dir, 'router が user-invocable: false を持つ'))
    } else {
      if (!hidden) out.push(problem('not-hidden', s.dir, 'disable-model-invocation: true が無い（description が文脈に残る）'))
      if (userOff) out.push(problem('user-invocable', s.dir, 'user-invocable: false で利用者の / の呼び出しを失う'))
    }
    const yaml = path.join(pluginDir, 'skills', s.dir, 'agents', 'openai.yaml')
    const has = existsSync(yaml)
    const value = has ? implicitInvocation(readFileSync(yaml, 'utf8')) : null
    if (isRouter) {
      if (has && value === 'false') out.push(problem('entry-hidden-codex', s.dir, 'router の policy.allow_implicit_invocation が false'))
      else if (has) out.push(problem('entry-openai', s.dir, 'router に agents/openai.yaml がある'))
    } else if (!has) out.push(problem('openai-missing', s.dir, 'agents/openai.yaml が無い'))
    else if (value !== 'false') out.push(problem('openai-implicit', s.dir, `policy.allow_implicit_invocation が false でない（${value}）`))
  }
  return out
}

// ---------------- B. 索引と実在の 1 対 1 ----------------

// router の `## playbook` の表の行（{ name, when }）。名前の形でない行は name: null。
export function indexRows(pluginDir) {
  const r = routerDir(pluginDir)
  if (!r) return null
  const t = firstTable(section(readSkill(pluginDir, r).body, 'playbook'))
  if (!t) return []
  return t.rows.map((c) => ({ raw: c[0], name: nameCell(c[0] ?? ''), when: (c[1] ?? '').trim() }))
}

export function checkIndex(pluginDir) {
  const r = routerDir(pluginDir)
  if (!r) return [problem('no-entry', null, 'name: router のスキルが無い')]
  const t = firstTable(section(readSkill(pluginDir, r).body, 'playbook'))
  if (!t) return [problem('no-index', r, '## playbook の表が無い')]
  const out = []
  if (t.header[0] !== 'playbook' || t.header[1] !== 'いつ使うか') out.push(problem('index-header', r, t.header.join(' | ')))
  const internal = new Set(internalSkills(pluginDir))
  const dirs = skillDirs(pluginDir)
  const want = new Set(dirs.filter((d) => d !== r && !internal.has(d)))
  const seen = new Set()
  for (const c of t.rows) {
    const name = nameCell(c[0] ?? '')
    if (!name) { out.push(problem('index-form', c[0], '1 列目がディレクトリ名を backtick で囲んだ形でない')); continue }
    if (seen.has(name)) out.push(problem('duplicate', name))
    seen.add(name)
    if (!(c[1] ?? '').trim()) out.push(problem('empty-when', name))
    if (internal.has(name)) out.push(problem('internal', name, '内部スキル'))
    else if (!want.has(name)) out.push(problem('extra', name))
  }
  for (const n of want) if (!seen.has(n)) out.push(problem('missing', n))
  return out
}

// ---------------- C. 兄弟を読む形 ----------------

// 「## 呼ぶ」の表から作るグラフ（ディレクトリ名 → 名前の配列）と、形の違反。
export function callGraph(pluginDir) {
  const graph = new Map()
  const out = []
  for (const d of skillDirs(pluginDir)) {
    const sec = section(readSkill(pluginDir, d).body, '呼ぶ')
    graph.set(d, [])
    if (sec === null) continue
    const t = firstTable(sec)
    if (!t) { out.push(problem('call-table', d, '## 呼ぶ に表が無い')); continue }
    if (t.header[0] !== '呼ぶ') out.push(problem('call-header', d, `1 列目の見出しが ${t.header[0]}`))
    for (const c of t.rows) {
      const name = nameCell(c[0] ?? '')
      if (!name) { out.push(problem('not-name-form', d, c[0])); continue }
      graph.get(d).push(name)
    }
    if (!sec.includes('ledger-cli.mjs body')) out.push(problem('no-body-line', d, '## 呼ぶ の節に ledger-cli.mjs body の行が無い'))
  }
  return { graph, problems: out }
}

export function checkCallGraph(pluginDir) {
  const { graph, problems: out } = callGraph(pluginDir)
  for (const [src, dsts] of graph) {
    const allowed = new Set(ALLOWED_EDGES[src] || [])
    for (const dst of dsts) if (!allowed.has(dst)) out.push(problem('edge-not-allowed', src, `${src} -> ${dst}`))
  }
  const routerEdges = [...new Set(graph.get(ROUTER_DIR) || [])].sort()
  if (JSON.stringify(routerEdges) !== JSON.stringify([...ALLOWED_EDGES[ROUTER_DIR]].sort())) out.push(problem('router-edges', ROUTER_DIR, routerEdges.join(',')))
  const color = new Map()
  const dfs = (u) => {
    color.set(u, 1)
    for (const v of graph.get(u) || []) {
      if (color.get(v) === 1) out.push(problem('cycle', u, `${u} -> ${v}`))
      else if (!color.get(v)) dfs(v)
    }
    color.set(u, 2)
  }
  for (const n of graph.keys()) if (!color.get(n)) dfs(n)
  return out
}

// router の scripts/*.mjs（段の data・段を進める関数・CLI）の `skill: '<名前>'` と `skills: Object.freeze([...])` の literal の集合。
export function decideSkills(pluginDir) {
  const dir = path.join(pluginDir, 'skills', ROUTER_DIR, 'scripts')
  const src = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n')
  const single = [...src.matchAll(/\bskill:\s*'([a-z0-9-]+)'/g)].map((m) => m[1])
  const listed = [...src.matchAll(/\bskills:\s*Object\.freeze\(\[([^\]]*)\]\)/g)].flatMap((m) => [...m[1].matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1]))
  return [...new Set([...single, ...listed])].sort()
}

// 走査の範囲（C）: 全ての SKILL.md の本文（frontmatter の後）、skills/*/scripts/*.mjs（*.test.mjs を除く）、workflows/*.js。
// fm-run の SKILL.md の本文は外す: 内部スキル fm-* を `/loom:fm-*` で明示して呼ぶ経路 1 は、設計の「未決」の
// fm-run から内部スキルを呼ぶ経路で別の Issue に残したもので、#341 では変えないため（references/design.md「走査の範囲」）。
export function scanFiles(pluginDir) {
  const files = []
  for (const d of skillDirs(pluginDir)) {
    const s = readSkill(pluginDir, d)
    if (d !== 'fm-run') files.push({ owner: d, file: path.join('skills', d, 'SKILL.md'), text: s.body })
    const scripts = path.join(pluginDir, 'skills', d, 'scripts')
    if (existsSync(scripts)) {
      for (const f of readdirSync(scripts).sort()) {
        if (!f.endsWith('.mjs') || f.endsWith('.test.mjs')) continue
        files.push({ owner: d, file: path.join('skills', d, 'scripts', f), text: readFileSync(path.join(scripts, f), 'utf8') })
      }
    }
  }
  const wf = path.join(pluginDir, 'workflows')
  if (existsSync(wf)) {
    for (const f of readdirSync(wf).sort()) if (f.endsWith('.js')) files.push({ owner: null, file: path.join('workflows', f), text: readFileSync(path.join(wf, f), 'utf8') })
  }
  return files
}

// 自分以外のスキルの公開名を指す `loom:<名前>` と、兄弟の SKILL.md を Read で読ませる path。
// 公開名は各 SKILL.md の frontmatter の name とディレクトリ名。Workflow の名前（`loom:<x>-run`）は公開名でないので数えない。
export function checkReferences(pluginDir) {
  const names = new Map() // 名前 -> ディレクトリ
  for (const d of skillDirs(pluginDir)) {
    names.set(d, d)
    const n = readSkill(pluginDir, d).fields.name
    if (n) names.set(n, d)
  }
  const out = []
  for (const { owner, file, text } of scanFiles(pluginDir)) {
    for (const m of text.matchAll(/loom:([a-z0-9-]+)/g)) {
      const target = names.get(m[1])
      if (target && target !== owner) out.push(problem('skill-reference', owner, `${file}: loom:${m[1]}`))
    }
    for (const m of text.matchAll(/\.\.\/([a-z0-9-]+)\/SKILL\.md/g)) out.push(problem('read-path', owner, `${file}: ${m[0]}`))
  }
  return out
}

// README の allow rule（`Bash(node <...>/....ledger-cli.mjs body ...)`）。
export function allowRules(readme) {
  return [...readme.matchAll(/Bash\((node <[^>]+>[^)\s]*ledger-cli\.mjs body [^)]*)\)/g)].map((m) => m[1])
}

// 規則の `*` を任意の文字列（空白・`/`・`..` を含む）として、コマンドの全体に当てて照らす（permissions の文書の Bash の規則）。
export function ruleMatches(rule, command) {
  const re = new RegExp(`^${rule.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*')}$`)
  return re.test(command)
}

// install 先の外へ出るコマンド（skills は plugin の skills の実体の絶対 path、callers は呼ぶ側のディレクトリ名）。
// どれも ledger の CLI の body でなく別の .js を node で流す形で、README のどの規則にも当たってはならない。
export function escapeCommands(skills, callers) {
  const tail = '/../ledger/scripts/ledger-cli.mjs body a'
  const out = [
    `node ${skills}/../../../../x.js ${tail}`, // `..` で skills の外へ出て別の .js を流す
    `node ${skills}/../x.js ${tail}`,
    `node /tmp/evil.js ${skills}/audit${tail}`, // 先頭に別の path
  ]
  for (const c of callers) {
    out.push(`node ${skills}/${c}/../../../x.js ${tail}`) // 呼ぶ側から `..` で外へ出る
    out.push(`node ${skills}/${c} /tmp/evil.js ${tail}`) // 空白で区切った別の path を挟む
    out.push(`node ${skills}/${c}/../../x.js ${tail}`)
  }
  return out
}

// SKILL.md と README の `ledger-cli.mjs body` を含む行のコマンドの形と、README の allow rule のどれかに当たること、
// どの規則も install 先の外へ出るコマンド（escapeCommands）に当たらないこと。
export function checkBodyCommands(pluginDir) {
  const out = []
  const skillsReal = realpathSync(path.join(pluginDir, 'skills'))
  const readmeFile = path.join(pluginDir, 'README.md')
  const readme = existsSync(readmeFile) ? readFileSync(readmeFile, 'utf8') : ''
  const rules = allowRules(readme).map((r) => r.replace(/^node <[^>]+>/, `node ${skillsReal}`))
  if (rules.length === 0) out.push(problem('allow-rule', null, 'README に allow rule が無い'))
  const sources = skillDirs(pluginDir).map((d) => ({ owner: d, text: readFileSync(path.join(pluginDir, 'skills', d, 'SKILL.md'), 'utf8'), dir: realpathSync(path.join(pluginDir, 'skills', d)) }))
  // README の allow rule 自身は規則で、流すコマンドでないので形の照合から除く。
  sources.push({ owner: 'README.md', text: readme.replace(/Bash\(node <[^>]+>[^)\s]*ledger-cli\.mjs body [^)]*\)/g, ''), dir: null })
  const callers = new Set()
  for (const { owner, text, dir } of sources) {
    for (const line of text.split(/\r?\n/)) {
      let from = 0
      for (;;) {
        const at = line.indexOf('ledger-cli.mjs body', from)
        if (at < 0) break
        from = at + 1
        const start = line.lastIndexOf('node ', at)
        const tail = line.slice(at).match(/^ledger-cli\.mjs body[^`]*/)[0]
        const command = start < 0 ? null : (line.slice(start, at) + tail).trimEnd()
        if (!command || !command.startsWith(BODY_PREFIX) || /`/.test(line.slice(start, at))) {
          out.push(problem('body-form', owner, line.trim()))
        }
        if (command && dir) {
          callers.add(owner)
          const real = command.split('[SKILL_DIR]').join(dir)
          if (rules.length && !rules.some((r) => ruleMatches(r, real))) out.push(problem('rule-mismatch', owner, real))
        }
      }
    }
  }
  for (const cmd of escapeCommands(skillsReal, [...callers].sort())) {
    const hit = rules.find((r) => ruleMatches(r, cmd))
    if (hit) out.push(problem('rule-too-broad', null, `${hit} が ${cmd} に当たる`))
  }
  return out
}

// ---------------- E. 入口の description と参照 ----------------

export function checkRouterDescription(pluginDir) {
  const r = routerDir(pluginDir)
  if (!r) return [problem('no-entry', null)]
  const desc = readSkill(pluginDir, r).fields.description ?? ''
  const out = []
  if ([...desc].length > 1024) out.push(problem('description-length', r, String([...desc].length)))
  if (!desc.includes('対象外:')) out.push(problem('description-exclusion', r))
  return out
}

// `loom:loom` の出現（後ろを区切る）。files は絶対 path の配列。走査の範囲（E）は scanFiles と README 等。
export function loomLoomHits(files) {
  const out = []
  for (const f of files) {
    if (!existsSync(f)) { out.push(problem('missing-file', null, f)); continue }
    const text = readFileSync(f, 'utf8')
    text.split(/\r?\n/).forEach((l, i) => { if (/loom:loom(?![a-z0-9-])/.test(l)) out.push(problem('loom-loom', null, `${f}:${i + 1}`)) })
  }
  return out
}

// 走査の範囲（E）の絶対 path: C の範囲（SKILL.md は全体）と、plugin の README・2 つの plugin.json、extra（直下の README・2 つの marketplace の定義）。
export function eScopeFiles(pluginDir, extra = []) {
  const files = []
  for (const d of skillDirs(pluginDir)) files.push(path.join(pluginDir, 'skills', d, 'SKILL.md'))
  for (const f of scanFiles(pluginDir)) if (!f.file.endsWith('SKILL.md')) files.push(path.join(pluginDir, f.file))
  files.push(path.join(pluginDir, 'README.md'), path.join(pluginDir, '.claude-plugin', 'plugin.json'), path.join(pluginDir, '.codex-plugin', 'plugin.json'))
  return [...files, ...extra]
}

// ---------------- G. 名前つき Workflow の meta ----------------

// meta を値の検証なしで読む（空の description も検査に掛けるため）。
export function readMeta(source) {
  const first = parseModule(source).body[0]
  if (!isMetaStatement(first)) return null
  return literalValue(first.declaration.declarations[0].init)
}

export function checkWorkflowMeta(pluginDir, expectedNames = WORKFLOW_NAMES) {
  const out = []
  const wf = path.join(pluginDir, 'workflows')
  const names = []
  for (const f of readdirSync(wf).filter((x) => x.endsWith('.js')).sort()) {
    const meta = readMeta(readFileSync(path.join(wf, f), 'utf8'))
    if (!meta) { out.push(problem('meta', f)); continue }
    names.push(meta.name)
    const d = typeof meta.description === 'string' ? meta.description.match(/^([a-z0-9-]+) の波を流す$/) : null
    const w = typeof meta.whenToUse === 'string' ? meta.whenToUse.match(/^([a-z0-9-]+) から呼ぶ。直接は起動しない$/) : null
    if (!d) out.push(problem('description-form', f, String(meta.description)))
    if (!w) out.push(problem('whenToUse-form', f, String(meta.whenToUse)))
    if (!d || !w) continue
    if (d[1] !== w[1]) { out.push(problem('name-mismatch', f, `${d[1]} / ${w[1]}`)); continue }
    const md = path.join(pluginDir, 'skills', d[1], 'SKILL.md')
    if (!existsSync(md)) { out.push(problem('no-skill', f, d[1])); continue }
    const re = new RegExp(`loom:${meta.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-])`)
    if (!re.test(readFileSync(md, 'utf8'))) out.push(problem('no-callsite', f, `${d[1]} の SKILL.md に loom:${meta.name} が無い`))
  }
  if (JSON.stringify([...names].sort()) !== JSON.stringify([...expectedNames].sort())) out.push(problem('names-set', null, names.sort().join(',')))
  return out
}
