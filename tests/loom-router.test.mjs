// S9 loom router の入口（init・config の引数、起動数の合計、description の競合解消）と、入口と playbook（#341）の A〜G（INV-5 依存の向きは C）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { totalAgents } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { partsArgs } from './helpers/goal-inputs.mjs'
import { fixtureRepo } from './helpers/loom-review.mjs'
import { expandTodo, run, setup } from './helpers/loom-run.mjs'
import {
  ALLOWED_EDGES, allowRules, checkBodyCommands, escapeCommands, ruleMatches, checkCallGraph, checkHidden, checkIndex, checkReferences, checkRouterDescription,
  checkWorkflowMeta, decideSkills, eScopeFiles, indexRows, loomLoomHits, nameCell, section, firstTable,
} from './helpers/loom-entry.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SKILLS_ROOT = path.join(ROOT, '.agents', 'skills')
const LOOM_NAMES = ['loom', 'ledger', 'goal', 'design', 'test', 'implement', 'verify', 'audit', 'probe', 'retro', 'locate']

function tmp(t, prefix = 'loom-router-') {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// ---------------- init・config の引数 ----------------

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const ledgerFile = (state) => path.join(state, 'loom', 'ledger.json')

// 始める前の黒板と、playbook ごとの正しい init の引数。
function board(t) {
  const root = tmp(t)
  const e = { root, repo: path.join(root, 'repo'), state: path.join(root, 'state'), docs: path.join(root, 'docs') }
  for (const d of [e.repo, e.state, e.docs]) mkdirSync(d, { recursive: true })
  const request = path.join(e.docs, 'request.md')
  const goal = path.join(e.docs, 'goal.md')
  writeFileSync(request, '機能 A を実装してテストを通す。\n')
  writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  e.common = ['--repo', e.repo, '--request', request, '--goal', goal, ...partsArgs(request)]
  e.init = (...extra) => run(['init', '--state', e.state, ...e.common, ...extra])
  return e
}
// 引数の名前を挙げて拒む。
const rejects = (r, flag) => {
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.ok(r.output.error.includes(flag), r.output.error)
}

const CREATE = ['--playbook', 'create']
const REFUSED = {
  '--mode': { args: ['--mode', 'create'], rest: [] },
  '--max-cycles': { args: ['--max-cycles', '4'], rest: CREATE },
  '--max-unit-rounds': { args: ['--max-unit-rounds', '4'], rest: CREATE },
  '--audit-max-cycles': { args: ['--audit-max-cycles', '4'], rest: CREATE },
  '--audit-max-agents-total': { args: ['--audit-max-agents-total', '4'], rest: CREATE },
  '--issue-repo': { args: ['--issue-repo', 'o/r'], rest: CREATE },
  '--no-exec': { args: ['--no-exec'], rest: CREATE },
}
for (const [flag, { args, rest }] of Object.entries(REFUSED)) {
  test(`init: ${flag} を名前を挙げて拒んで台帳を作らず、無ければ同じ引数で始まる`, (t) => {
    const e = board(t)
    rejects(e.init(...rest, ...args), flag)
    assert.equal(existsSync(ledgerFile(e.state)), false)
    const ok = e.init(...CREATE)
    assert.equal(ok.code, 0, JSON.stringify(ok))
  })
}

test('init: --no-exec を fix でも拒み、review では受ける', (t) => {
  const e = board(t)
  rejects(e.init('--playbook', 'fix', '--no-exec'), '--no-exec')
  assert.equal(existsSync(ledgerFile(e.state)), false)
  const { repo } = fixtureRepo(t, { 'app.mjs': 'export const a = 1\n' })
  const ok = e.init('--playbook', 'review', '--repo', repo, '--target', path.join(repo, 'app.mjs'), '--no-exec')
  assert.equal(ok.code, 0, JSON.stringify(ok))
})

for (const flag of ['--max-cycles', '--max-unit-rounds', '--audit-max-cycles', '--audit-max-agents-total']) {
  test(`config: ${flag} を名前を挙げて拒んで台帳を変えず、--max-agents-total は受ける`, (t) => {
    const e = board(t)
    assert.equal(e.init(...CREATE).code, 0)
    const before = readFileSync(ledgerFile(e.state), 'utf8')
    rejects(run(['config', '--state', e.state, flag, '4']), flag)
    assert.equal(readFileSync(ledgerFile(e.state), 'utf8'), before)
    const ok = run(['config', '--state', e.state, '--max-agents-total', '4'])
    assert.deepEqual([ok.code, ok.output.config?.max_agents_total], [0, 4], JSON.stringify(ok))
  })
}

for (const [what, args] of [['--test', () => ['--test', '["node","tool.mjs"]']], ['--measure だけ（--test 無し）', (e) => ['--measure', measureFile(e)]]]) {
  test(`init: stateDir が repo の中で ${what} なら拒む（verify が repo を写すため）。repo の外なら受ける`, (t) => {
    const e = board(t)
    const inside = path.join(e.repo, '.state')
    const r = run(['init', '--state', inside, ...e.common, ...CREATE, ...args(e)])
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.equal(existsSync(path.join(inside, 'out', 'loom', 'status.json')), false)
    const ok = e.init(...CREATE, ...args(e))
    assert.equal(ok.code, 0, JSON.stringify(ok))
  })
}

function measureFile(e, text = '[{"criterion":"AC1","argv":["node","bench.mjs"],"runs":5}]') {
  const f = path.join(e.root, 'measure.json')
  writeFileSync(f, text)
  return f
}
test('init: --measure が JSON でない・配列でない・criterion が無いなら拒む', (t) => {
  const e = board(t)
  for (const text of ['not json', '{}', '[]', '[{"argv":["node"]}]', '[{"criterion":"AC1","argv":["node","b.mjs"],"runs":4}]', '[{"criterion":"AC1","argv":[]}]', '[{"criterion":"AC1","argv":["node"],"extra":1}]']) {
    assert.equal(e.init(...CREATE, '--measure', measureFile(e, text)).code, 2, text)
  }
})

for (const playbook of ['create', 'fix']) {
  test(`expand-todo: --no-exec で始めた review から ${playbook} への切り替えを拒み、台帳も todo も変えない。--no-exec が無ければ切り替えられる`, (t) => {
    for (const noExec of [true, false]) {
      const s = setup(t, { expand: false })
      const { repo, state } = fixtureRepo(t, { 'app.mjs': 'export const a = 1\n' })
      const init = run(['init', '--state', state, '--playbook', 'review', '--repo', repo, '--request', s.request, '--goal', s.goal, '--parts', path.join(path.dirname(s.request), 'parts.json'), '--target', path.join(repo, 'app.mjs'), '--layer-files', JSON.stringify({ spec: [s.spec] }), ...(noExec ? ['--no-exec'] : [])])
      assert.equal(init.code, 0, JSON.stringify(init))
      cpSync(path.join(s.state, 'out', 'goal'), path.join(state, 'out', 'goal'), { recursive: true })
      const before = readFileSync(ledgerFile(state), 'utf8')
      const skips = ['prd', 'spec'].flatMap((x) => ['--skip', `${x}:既存の仕様を使う`])
      const r = run(['expand-todo', '--state', state, '--playbook', playbook, '--layer-files', JSON.stringify({ spec: [s.spec] }), ...skips])
      if (!noExec) { assert.equal(r.code, 0, JSON.stringify(r)); continue }
      rejects(r, '--no-exec')
      assert.equal(readFileSync(ledgerFile(state), 'utf8'), before)
      assert.equal(existsSync(path.join(state, 'out', 'loom', 'todo-1.json')), false)
    }
  })
}

// ---------------- 起動数の合計と、goal の照合 ----------------

const status = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra })
const triageStatus = (extra = {}) => status({ units: [], covers: [], plan_sha256: null, fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0, ...extra })
const HALTED = { stopped: { stop: 'needs_input', reasons: ['入力が要る'] }, questions: [{ id: 'O1', text: '確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }] }
function writeStatus(state, owner, data) {
  const f = path.join(state, 'out', owner, 'status.json')
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(data))
}

test('totalAgents: 子スキルの起動数の和。audit は 1 つの台帳の累積なので最大の値だけ数え、triage も数える', () => {
  assert.equal(totalAgents({
    goalStatus: status({ agents_total: 2 }), triageStatus: triageStatus({ agents_total: 3 }),
    audits: { design: status({ agents_total: 20 }), impl: status({ agents_total: 30 }) },
  }), 35)
})

test('手を担っていない triage・retro が同じ stateDir で止まっていても loom は進み、triage の起動数は合計に数えて上限で止まる', (t) => {
  const s = setup(t)
  writeStatus(s.state, 'retro', status(HALTED))
  writeStatus(s.state, 'triage', triageStatus({ ...HALTED, agents_total: 4 }))
  const n = run(['next', '--state', s.state]).output
  assert.equal(n.action, 'hand', JSON.stringify(n))
  // goal(1) + triage(4) = 5。triage を数えなければ上限 5 に届かない。
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '5']).code, 0)
  const lim = run(['next', '--state', s.state]).output
  assert.deepEqual([lim.stop, lim.agents_total], ['limit', 5], JSON.stringify(lim))
})

test('Lean の照合の済んでいない goal の status が残る黒板では、次は goal を呼び、todo を展開できない', (t) => {
  const s = setup(t, { expand: false })
  const f = path.join(s.state, 'out', 'goal', 'status.json')
  const { verified_goal_version: _v, verified_inputs: _i, ...unverified } = readJson(f)
  const verified = readFileSync(f, 'utf8')
  writeFileSync(f, JSON.stringify(unverified))
  const n = run(['next', '--state', s.state]).output
  assert.deepEqual([n.action, n.skill], ['call', 'goal'], JSON.stringify(n))
  assert.equal(expandTodo(s).code, 2)
  writeFileSync(f, verified)
  assert.equal(expandTodo(s).code, 0)
})

test('全 11 スキルの description: 依頼例が重複せず（router を含む）、router 以外は通し依頼（loom:router）を対象外に持つ', () => {
  const examples = new Map() // example -> skill
  for (const name of LOOM_NAMES) {
    const md = readFileSync(path.join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8')
    const fm = md.match(/^---\n([\s\S]*?)\n---/)
    assert.ok(fm, `${name}/SKILL.md に frontmatter がある`)
    const desc = fm[1]
    assert.ok(desc.includes('対象外:'), `${name} の description に対象外がある`)
    if (name !== 'loom') {
      assert.ok(desc.includes('loom:router'), `${name} の description に通しの依頼（loom:router）との境界がある`)
    }
    for (const m of desc.matchAll(/「([^」]+)」/g)) {
      const ex = m[1].trim()
      if (examples.has(ex)) {
        assert.fail(`依頼例「${ex}」が ${examples.get(ex)} と ${name} で重複している`)
      }
      examples.set(ex, name)
    }
  }
  assert.ok(examples.size >= 15, `依頼例を十分抽出できた（${examples.size} 件）`)
})

// ---------------- 入口と playbook（#341）: loom の references/design.md「テストで示す振る舞い」A〜G ----------------
// 検査は tests/helpers/loom-entry.mjs の、plugin のディレクトリを引数に取る関数。本物の木で正例を流し、
// 負例は一時ディレクトリに設計どおりの最小の木（ENTRY_DIRS）を組んで、1 か所だけ変えて流す（基準の木が違反 0 件であることも照らす）。

const PLUGIN = realpathSync(path.join(ROOT, 'plugins', 'loom'))
const LEDGER_CLI = path.join(PLUGIN, 'skills', 'ledger', 'scripts', 'ledger-cli.mjs')
const kinds = (ps) => ps.map((p) => p.kind)
const has = (ps, kind, skill) => ps.some((p) => p.kind === kind && (skill === undefined || p.skill === skill || (p.detail || '').includes(skill)))
const show = (ps) => JSON.stringify(ps, null, 1)

// 基準の fixture の木: router（ディレクトリ loom）、12 の playbook、fm-run の内部スキル 1 つ。
const PLAYBOOKS = ['goal', 'design', 'test', 'implement', 'verify', 'audit', 'retro', 'probe', 'locate', 'ledger', 'prd-spec', 'fm-run']
const ENTRY_DIRS = ['loom', ...PLAYBOOKS, 'fm-extract']
// 名前つき Workflow と呼ぶスキル（ディレクトリ名）。
const WF_OWNER = { 'audit-run': 'audit', 'design-run': 'design', 'goal-run': 'goal', 'implement-run': 'implement', 'locate-run': 'locate', 'prd-spec-run': 'prd-spec', 'probe-run': 'probe', 'test-run': 'test', 'verify-run': 'verify' }
const BODY_LINE = '本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。'
// 呼ぶ側（router のディレクトリ loom・audit・design・retro）ごとに 1 つの規則。`*` は末尾の引数の位置にだけ置く。
const ruleOf = (caller) => `Bash(node <plugin の skills の絶対 path>/${caller}/../ledger/scripts/ledger-cli.mjs body *)`
const RULES = ['loom', 'audit', 'design', 'retro'].map(ruleOf)
// 呼ぶ側の位置に `*` を置いた 1 つの規則（install 先の外の .js を流すコマンドにも当たる）。
const WIDE_RULE = 'Bash(node <plugin の skills の絶対 path>/*/../ledger/scripts/ledger-cli.mjs body *)'
const callTable = (names) => `## 呼ぶ\n\n${BODY_LINE}\n\n| 呼ぶ | 条件 |\n|---|---|\n${names.map((n) => `| \`${n}\` | 条件 |`).join('\n')}\n`

function entryTree(t) {
  const root = tmp(t, 'loom-entry-')
  const skills = path.join(root, 'skills')
  for (const d of ENTRY_DIRS) {
    const isRouter = d === 'loom'
    const fm = ['---', `name: ${isRouter ? 'router' : d}`, 'description: >', `  ${d} の fixture。`, `  対象外: 通しの依頼（loom:router）`]
    if (!isRouter) fm.push('disable-model-invocation: true')
    fm.push('---')
    const body = [`# ${d}`, '']
    if (isRouter) body.push(callTable(ALLOWED_EDGES.loom), '## playbook', '', '| playbook | いつ使うか |', '|---|---|', ...PLAYBOOKS.map((n) => `| \`${n}\` | ${n} だけを頼まれたとき |`), '')
    else if (ALLOWED_EDGES[d]) body.push(callTable(ALLOWED_EDGES[d]))
    if (d === 'fm-run') body.push('内部スキルは `/loom:fm-extract` で呼ぶ。', '')
    for (const [wf, owner] of Object.entries(WF_OWNER)) if (owner === d) body.push('```js', `Workflow({ name: "loom:${wf}" })`, '```', '')
    mkdirSync(path.join(skills, d), { recursive: true })
    writeFileSync(path.join(skills, d, 'SKILL.md'), `${fm.join('\n')}\n${body.join('\n')}`)
    if (!isRouter) {
      mkdirSync(path.join(skills, d, 'agents'), { recursive: true })
      writeFileSync(path.join(skills, d, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
    }
  }
  mkdirSync(path.join(skills, 'audit', 'scripts'), { recursive: true })
  writeFileSync(path.join(skills, 'audit', 'scripts', 'audit-cli.mjs'), "throw new Error('先に goal の next を実行する')\n")
  mkdirSync(path.join(root, 'workflows'), { recursive: true })
  for (const [wf, owner] of Object.entries(WF_OWNER)) {
    writeFileSync(path.join(root, 'workflows', `${wf}.js`), `export const meta = {\n  name: '${wf}',\n  description: '${owner} の波を流す',\n  whenToUse: '${owner} から呼ぶ。直接は起動しない',\n}\nconst x = 'prompt: 役は台帳を読む'\n`)
  }
  writeFileSync(path.join(root, 'README.md'), `# loom\n\n\`/loom:router <依頼>\`\n\n許可:\n\n${RULES.map((r) => `- \`${r}\``).join('\n')}\n`)
  for (const d of ['.claude-plugin', '.codex-plugin']) {
    mkdirSync(path.join(root, d), { recursive: true })
    writeFileSync(path.join(root, d, 'plugin.json'), '{"description": "router（loom:router）"}\n')
  }
  return root
}
const fileOf = (root, ...p) => path.join(root, ...p)
function edit(file, fn) { writeFileSync(file, fn(readFileSync(file, 'utf8'))) }
const skillMd = (root, d) => fileOf(root, 'skills', d, 'SKILL.md')
function addSkill(root, d, { fm = '', withYaml = false } = {}) {
  mkdirSync(fileOf(root, 'skills', d), { recursive: true })
  writeFileSync(skillMd(root, d), `---\nname: ${d}\ndescription: 新しいスキル。対象外: 通しの依頼（loom:router）\n${fm}---\n# ${d}\n`)
  if (withYaml) {
    mkdirSync(fileOf(root, 'skills', d, 'agents'), { recursive: true })
    writeFileSync(fileOf(root, 'skills', d, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
  }
}
const allChecks = (root) => [
  ...checkHidden(root), ...checkIndex(root), ...checkCallGraph(root), ...checkReferences(root), ...checkBodyCommands(root),
  ...checkRouterDescription(root), ...checkWorkflowMeta(root), ...loomLoomHits(eScopeFiles(root)),
]

test('#341 基準の fixture の木は A・B・C・E・G のどの検査にも違反 0 件（負例の対照）', (t) => {
  const root = entryTree(t)
  assert.deepEqual(allChecks(root), [])
})

// ---------- A. 隠していること ----------

test('#341 A: 本物の skills で、disable-model-invocation: true を持たないスキルがちょうど 1 つで name が router、user-invocable: false が無く、router を除く全てが agents/openai.yaml の policy.allow_implicit_invocation: false を持ち、router は持たない', () => {
  const ps = checkHidden(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

const A_NEGATIVES = [
  ['兄弟の 1 つから disable-model-invocation: true を外す', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', '')), 'not-hidden', 'audit'],
  ['兄弟の 1 つを user-invocable: false だけにする', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', 'user-invocable: false\n')), 'not-hidden', 'audit'],
  ['兄弟の 1 つに user-invocable: false を足す（両方の欄）', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', 'disable-model-invocation: true\nuser-invocable: false\n')), 'user-invocable', 'audit'],
  ['router に disable-model-invocation: true を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('name: router\n', 'name: router\ndisable-model-invocation: true\n')), 'entry-hidden', 'loom'],
  ['frontmatter の欄の無い新しいスキルを足す', (r) => addSkill(r, 'bar', { withYaml: true }), 'not-hidden', 'bar'],
  ['兄弟の 1 つの agents/openai.yaml を消す', (r) => unlinkSync(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml')), 'openai-missing', 'audit'],
  ['兄弟の 1 つの値を true にする', (r) => edit(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml'), (s) => s.replace('false', 'true')), 'openai-implicit', 'audit'],
  ['policy の外（interface の下）に allow_implicit_invocation: false を書く', (r) => writeFileSync(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml'), 'interface:\n  allow_implicit_invocation: false\npolicy:\n  other: 1\n'), 'openai-implicit', 'audit'],
  ['router に allow_implicit_invocation: false の agents/openai.yaml を置く', (r) => { mkdirSync(fileOf(r, 'skills', 'loom', 'agents'), { recursive: true }); writeFileSync(fileOf(r, 'skills', 'loom', 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n') }, 'entry-hidden-codex', 'loom'],
  ['新しいスキルを足し、agents/openai.yaml を置かない', (r) => addSkill(r, 'bar', { fm: 'disable-model-invocation: true\n' }), 'openai-missing', 'bar'],
]
for (const [what, mutate, kind, skill] of A_NEGATIVES) {
  test(`#341 A 負例: ${what} → ${kind}（${skill}）で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkHidden(root)
    assert.ok(has(ps, kind, skill), show(ps))
  })
}

// ---------- B. 索引と実在の 1 対 1 ----------

test('#341 B: 本物の router の ## playbook の名前の集合が、skills から router と fm-run の内部スキルを除いた集合と等しく、どの行も「いつ使うか」が空でなく、どの名前でも ledger の body が終了コード 0', () => {
  const ps = checkIndex(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
  const rows = indexRows(PLUGIN)
  assert.ok(rows && rows.length > 0, '索引の行がある')
  for (const { name } of rows) {
    const r = spawnSync(process.execPath, [LEDGER_CLI, 'body', name], { encoding: 'utf8' })
    assert.equal(r.status, 0, `body ${name}: ${r.stdout}${r.stderr}`)
    assert.ok(r.stdout.startsWith('SKILL_DIR='), `body ${name} の 1 行目`)
  }
})

const B_NEGATIVES = [
  ['locate の行を消す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace(/^\| `locate` .*\n/m, '')), 'missing', 'locate'],
  ['実在しない foo の行を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `foo` | foo のとき |\n| `goal` | goal だけ')), 'extra', 'foo'],
  ['fm-extract の行を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `fm-extract` | 抽出のとき |\n| `goal` | goal だけ')), 'internal', 'fm-extract'],
  ['同じ名前の行が 2 つ', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `goal` | 二重 |\n| `goal` | goal だけ')), 'duplicate', 'goal'],
  ['「いつ使うか」が空', (r) => edit(skillMd(r, 'loom'), (s) => s.replace(/^\| `probe` \| .* \|$/m, '| `probe` |  |')), 'empty-when', 'probe'],
  ['skills に新しいディレクトリ bar を足し、索引に足さない', (r) => addSkill(r, 'bar', { fm: 'disable-model-invocation: true\n', withYaml: true }), 'missing', 'bar'],
]
for (const [what, mutate, kind, skill] of B_NEGATIVES) {
  test(`#341 B 負例: ${what} → ${kind}（${skill}）で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkIndex(root)
    assert.ok(has(ps, kind, skill), show(ps))
  })
}

// ---------- C. 兄弟を読む形（INV-5 と呼び出しの文） ----------

test('#341 C（INV-5）: 本物の全ての SKILL.md の ## 呼ぶ の 1 列目（ディレクトリ名）から作ったグラフが許した辺に含まれ、循環が無く、router の辺がちょうど 6（retro を含まない）で、## 呼ぶ を持つ SKILL.md は節の中に ledger-cli.mjs body の行を持つ', () => {
  const ps = checkCallGraph(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の段の data と loom の next が返しうる skill の値が、全て router の ## 呼ぶ か ## playbook の行か、段の手の流し方（references/create.md）にある', () => {
  const t = firstTable(section(readFileSync(path.join(PLUGIN, 'skills', 'loom', 'SKILL.md'), 'utf8'), '呼ぶ'))
  assert.ok(t, 'router に ## 呼ぶ の表がある')
  const rows = new Set([...t.rows.map((c) => nameCell(c[0])), ...indexRows(PLUGIN).map((r) => r.name)])
  const manual = readFileSync(path.join(PLUGIN, 'skills', 'loom', 'references', 'create.md'), 'utf8')
  const values = decideSkills(PLUGIN)
  assert.ok(values.length >= 6, `skill の値を拾えた: ${values}`)
  for (const v of values) assert.ok(rows.has(v) || new RegExp(`\\b${v}\\b`).test(manual), `loom が返す skill: '${v}' の呼び方が router に無い`)
})

test('#341 C: 本物の走査の範囲に、自分以外のスキルの公開名を指す loom:<名前> と、兄弟の SKILL.md を Read で読ませる path が無い', () => {
  const ps = checkReferences(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の全ての SKILL.md と plugins/loom/README.md の ledger-cli.mjs body の行が全て node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body で始まり、README の allow rule に当たる', () => {
  const ps = checkBodyCommands(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の README の allow rule のどれも、install 先の外へ出るコマンド（`..` で外の .js を流す形・空白で別の path を挟む形）に当たらない', () => {
  const skills = realpathSync(path.join(PLUGIN, 'skills'))
  const rules = allowRules(readFileSync(path.join(PLUGIN, 'README.md'), 'utf8')).map((r) => r.replace(/^node <[^>]+>/, `node ${skills}`))
  assert.ok(rules.length > 0, 'README に allow rule がある')
  for (const cmd of escapeCommands(skills, ['loom', 'audit', 'design', 'retro'])) {
    const hit = rules.find((r) => ruleMatches(r, cmd))
    assert.equal(hit, undefined, `${hit} が ${cmd} に当たる`)
  }
})

test('#341 C: 規則の照合は * を空白・/・.. を含む任意の文字列としてコマンドの全体に当てる（呼ぶ側の位置の * は外へ出るコマンドに当たり、呼ぶ側を固定した規則は当たらない）', () => {
  const S = '/p/skills'
  const wide = `node ${S}/*/../ledger/scripts/ledger-cli.mjs body *`
  const narrow = `node ${S}/audit/../ledger/scripts/ledger-cli.mjs body *`
  const ok = `node ${S}/audit/../ledger/scripts/ledger-cli.mjs body probe`
  assert.ok(ruleMatches(wide, ok) && ruleMatches(narrow, ok))
  assert.ok(ruleMatches(narrow, `${ok} --x a b`), '末尾の * は空白を含む')
  assert.ok(!ruleMatches(narrow, `x ${ok}`), '全体に当てる（前に別の語があれば当たらない）')
  for (const cmd of escapeCommands(S, ['audit'])) {
    // 先頭に別の path を置く形は、どちらの規則にも当たらない（接頭辞の固定で拒む）。
    if (cmd.startsWith(`node ${S}/`)) assert.ok(ruleMatches(wide, cmd), `呼ぶ側の位置の * は ${cmd} に当たる`)
    assert.ok(!ruleMatches(narrow, cmd), `呼ぶ側を固定した規則は ${cmd} に当たらない`)
  }
  assert.ok(!ruleMatches(narrow, `node ${S}/audit/scripts/../../ledger/scripts/ledger-cli.mjs body probe`), 'scripts/../../ledger の形は呼ぶ側を固定した規則に当たらない')
})

const C_NEGATIVES = [
  // 設計は「規則に当たらないとして落ちる」とするが、規則の * は / と .. を含む任意の文字列に当たるので、この行は規則には当たる。
  // 同じ C の行の「node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body で始まる」の形で落ちる。
  // 呼ぶ側を固定した規則には当たらず（rule-mismatch）、行の形でも落ちる（body-form）。
  ['audit の本文の body の行を node [SKILL_DIR]/scripts/../../ledger/scripts/ledger-cli.mjs body probe にする', checkBodyCommands,
    (r) => edit(skillMd(r, 'audit'), (s) => s.replace('`node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>`', '`node [SKILL_DIR]/scripts/../../ledger/scripts/ledger-cli.mjs body probe`')), [['body-form', 'audit'], ['rule-mismatch', 'audit']]],
  ['README の allow rule を loom（router）の 1 つだけにする', checkBodyCommands,
    (r) => edit(fileOf(r, 'README.md'), (s) => s.split('\n').filter((l) => !RULES.slice(1).some((x) => l.includes(x))).join('\n')), [['rule-mismatch', 'audit'], ['rule-mismatch', 'design'], ['rule-mismatch', 'retro']]],
  ['README の allow rule を呼ぶ側の位置に * を置いた 1 つの規則にする', checkBodyCommands,
    (r) => edit(fileOf(r, 'README.md'), (s) => `${s.split('\n').filter((l) => !RULES.some((x) => l.includes(x))).join('\n')}\n- \`${WIDE_RULE}\`\n`), [['rule-too-broad']]],
  ['audit の本文に「`loom:probe` を呼ぶ」', checkReferences, (r) => edit(skillMd(r, 'audit'), (s) => `${s}\n\`loom:probe\` を呼ぶ。\n`), [['skill-reference', 'audit']]],
  ['audit の scripts の拒否の文に「先に loom:goal の next を実行する」', checkReferences,
    (r) => writeFileSync(fileOf(r, 'skills', 'audit', 'scripts', 'audit-cli.mjs'), "throw new Error('先に loom:goal の next を実行する')\n"), [['skill-reference', 'audit']]],
  ['workflows の役の prompt に「`loom:audit` を呼ぶ」', checkReferences,
    (r) => edit(fileOf(r, 'workflows', 'audit-run.js'), (s) => s.replace('役は台帳を読む', '役は `loom:audit` を呼ぶ')), [['skill-reference', 'workflows/audit-run.js']]],
  ['router の本文に [SKILL_DIR]/../goal/SKILL.md を読む文', checkReferences, (r) => edit(skillMd(r, 'loom'), (s) => `${s}\n\`[SKILL_DIR]/../goal/SKILL.md\` を Read で読む。\n`), [['read-path', 'loom']]],
  ['## 呼ぶ の行が今の `loom:goal` の形', checkCallGraph, (r) => edit(skillMd(r, 'design'), (s) => s.replace('| `goal` | 条件 |', '| `loom:goal` | 条件 |')), [['not-name-form', 'design']]],
  ['probe の ## 呼ぶ に `audit`', checkCallGraph, (r) => edit(skillMd(r, 'probe'), (s) => `${s}\n${callTable(['audit'])}`), [['edge-not-allowed', 'probe']]],
  ['goal → design と design → goal', checkCallGraph, (r) => edit(skillMd(r, 'goal'), (s) => `${s}\n${callTable(['design'])}`), [['cycle']]],
]
for (const [what, check, mutate, expected] of C_NEGATIVES) {
  test(`#341 C 負例: ${what} → 落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = check(root)
    for (const [kind, skill] of expected) assert.ok(has(ps, kind, skill), `${kind} ${skill ?? ''}: ${show(ps)}`)
  })
}

// ---------- D. 通しの流れが変わらないこと ----------
// create・update・review と #326 の関門の通しテスト（このファイルの上）、tests/loom-verify.test.mjs、tests/loom-audit-probe.test.mjs が
// 期待を変えずに通ることが証拠になる。C の decide の skill の値と B の body の実行で、CLI が返す段から出す本文が欠けないことを照らす。

// ---------- E. 入口の description と参照 ----------

test('#341 E: router の description が 1,024 字以内で 対象外: を持つ', () => {
  const ps = checkRouterDescription(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 E: 走査の範囲（C の範囲と plugin の README・直下の README・2 つの plugin.json・2 つの marketplace の定義）に loom:loom が 0 件', () => {
  const extra = [path.join(ROOT, 'README.md'), path.join(ROOT, '.claude-plugin', 'marketplace.json'), path.join(ROOT, '.agents', 'plugins', 'marketplace.json')]
  const ps = loomLoomHits(eScopeFiles(PLUGIN, extra))
  assert.deepEqual(ps, [], show(ps))
})

test('#341 E 負例: router の description が 1,025 字、対象外: が無い、README に /loom:loom があると落ちる', (t) => {
  const root = entryTree(t)
  edit(skillMd(root, 'loom'), (s) => s.replace('  対象外: 通しの依頼（loom:router）\n', `  ${'あ'.repeat(1025)}\n`))
  const ps = checkRouterDescription(root)
  assert.ok(has(ps, 'description-length') && has(ps, 'description-exclusion'), show(ps))
  edit(fileOf(root, 'README.md'), (s) => `${s}\n/loom:loom <依頼>\n`)
  edit(fileOf(root, 'README.md'), (s) => `${s}\n\`loom:loom-x\` は別の名前\n`)
  assert.deepEqual(kinds(loomLoomHits(eScopeFiles(root))), ['loom-loom'], '後ろが続く別の名前（loom:loom-x）は数えない')
})

// ---------- G. 名前つき Workflow の meta ----------

test('#341 G: 本物の workflows の meta.description と whenToUse が呼ぶスキルの 1 文ずつで名前が揃い、そのスキルの SKILL.md が loom:<meta.name> を呼び、meta.name の集合が 9 つ', () => {
  const ps = checkWorkflowMeta(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

const G_NEGATIVES = [
  ['description を長い文に戻す', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "'目標の照合を 1 つの波で流す。args の波の行の照合役を 1 体起動する'")), 'description-form'],
  ['whenToUse を消す', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace(/^ {2}whenToUse: .*\n/m, '')), 'whenToUse-form'],
  ['description と whenToUse の名前が違う', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal から呼ぶ", "'design から呼ぶ")), 'name-mismatch'],
  ['description と whenToUse が audit なのに audit の SKILL.md に loom:goal-run の呼び出しが無い', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "'audit の波を流す'").replace("'goal から呼ぶ", "'audit から呼ぶ")), 'no-callsite'],
  ['description を空にする', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "''")), 'description-form'],
]
for (const [what, mutate, kind] of G_NEGATIVES) {
  test(`#341 G 負例: ${what} → ${kind} で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkWorkflowMeta(root)
    assert.ok(has(ps, kind, 'goal-run.js'), show(ps))
  })
}
