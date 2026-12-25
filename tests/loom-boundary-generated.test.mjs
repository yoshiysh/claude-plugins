// #261: ledger の boundaryTestOf が作るテストを一時の repo に書き、子プロセスの node で流す。対象の repo は plugin を持たない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as api from '../plugins/loom/skills/ledger/scripts/api.mjs'

const AT = 'tests/design-boundaries.test.mjs'
const unit = (id, paths, depends_on = []) => ({ id, kind: 'code', paths, tests: [], test_uses: [], depends_on })
// U1（pure）← U2。U2 は対象外の言語のファイルも持つ。
const UNITS = [unit('U1', ['src/core.mjs']), unit('U2', ['src/cli.mjs', 'src/tool.py'], ['U1'])]
const GOOD = {
  'src/core.mjs': "import path from 'node:path'\nexport const core = path.sep\n",
  'src/cli.mjs': "import { readFileSync } from 'node:fs'\nimport { core } from './core.mjs'\nexport const cli = [core, readFileSync]\n",
  'src/tool.py': 'print(1)\n',
}
const rules = (units = UNITS, pure = ['U1']) => api.boundaryRulesOf({ units, boundaries: { test: AT, pure, reason: '', removes: [] } })

// 外の node --test の NODE_TEST_CONTEXT を継ぐと、入れ子の node --test は何も流さず 0 で終わる。
function node(args, cwd) {
  const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ...env } = process.env
  const r = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.error, undefined, String(r.error))
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

function repoWith(t, files, { at = AT, text = api.boundaryTestOf(rules(), { path: at }) } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-boundary-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo')
  const put = (rel, body) => { const f = path.join(repo, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, body) }
  for (const [rel, body] of Object.entries(files)) put(rel, body)
  put(at, text)
  return { root, repo, put, run: (cwd = repo) => node(['--test', '--test-reporter=tap', path.join(repo, at)], cwd) }
}

// tests/design-boundaries.mjs は、ほかの runner に拾わせない名前。
for (const at of ['boundaries.test.mjs', AT, 'tests/design-boundaries.mjs', 'packages/app/tests/arch/boundaries.test.mjs']) {
  test(`生成したテスト（${at}）: 設計どおりの repo で 0、依存の外の import で 0 以外。repo の外を cwd にしても同じ`, (t) => {
    const s = repoWith(t, GOOD, { at })
    for (const cwd of [s.repo, s.root]) {
      const r = s.run(cwd)
      assert.equal(r.code, 0, r.out)
    }
    s.put('src/core.mjs', "import { cli } from './cli.mjs'\nexport const core = cli\n")
    for (const cwd of [s.repo, s.root]) {
      const r = s.run(cwd)
      assert.notEqual(r.code, 0, r.out)
      assert.ok(r.out.includes('src/core.mjs') && r.out.includes('src/cli.mjs'), r.out)
    }
  })
}

for (const [what, change, parts] of [
  ['pure の単位の I/O', { 'src/core.mjs': "import { readFileSync } from 'node:fs'\nexport const core = readFileSync\n" }, ['src/core.mjs', 'fs']],
  ['所有外のファイルを介した pure の単位の I/O', { 'src/core.mjs': "export * from '../lib/io.mjs'\n", 'lib/io.mjs': "export * from 'node:fs'\n" }, ['src/core.mjs', 'fs']],
  ['単位のファイルの欠け', { 'src/cli.mjs': null }, ['src/cli.mjs']],
]) {
  test(`生成したテスト: ${what}で 0 以外になり、相手と RULES の直し方を示す`, (t) => {
    const s = repoWith(t, Object.fromEntries(Object.entries({ ...GOOD, ...change }).filter(([, v]) => v !== null)))
    const r = s.run()
    assert.notEqual(r.code, 0, r.out)
    for (const x of [...parts, 'RULES']) assert.ok(r.out.includes(x), `${x} が無い: ${r.out}`)
  })
}

test('生成したテスト: 対象外の言語の path を skip として出し、対象外が無ければ skip は 0 件', (t) => {
  const r = repoWith(t, GOOD).run()
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.split('\n').some((l) => /# SKIP\b/.test(l) && l.includes('src/tool.py')), r.out)
  assert.match(r.out, /^# skipped 1$/m)

  const only = [unit('U1', ['src/core.mjs'])]
  const none = repoWith(t, { 'src/core.mjs': GOOD['src/core.mjs'] }, { text: api.boundaryTestOf(rules(only), { path: AT }) }).run()
  assert.equal(none.code, 0, none.out)
  assert.match(none.out, /^# skipped 0$/m)
})

test('生成したテスト: repo の外（plugin を含む）を読む権限が無くても流れ、判定も変わらない', (t) => {
  const s = repoWith(t, GOOD)
  // --test は子プロセスを起こすので、権限を絞るときはファイルを直に流す。
  const run = () => node(['--permission', `--allow-fs-read=${s.repo}`, path.join(s.repo, AT)], s.repo)
  const ok = run()
  assert.equal(ok.code, 0, ok.out)
  s.put('src/core.mjs', "import './cli.mjs'\n")
  const bad = run()
  assert.notEqual(bad.code, 0, bad.out)
  assert.ok(bad.out.includes('src/cli.mjs'), bad.out)
  assert.doesNotMatch(bad.out, /ERR_ACCESS_DENIED/)
})

test('生成したテスト: 引用符・バッククォート・$ を含む path でも壊れない', (t) => {
  const odd = "src/it's `$&` ${x} \"q\".mjs"
  const text = api.boundaryTestOf(rules([unit('U1', ['src/core.mjs']), unit('U2', [odd])], []), { path: AT })
  const s = repoWith(t, { 'src/core.mjs': '', [odd]: '' }, { text })
  const ok = s.run()
  assert.equal(ok.code, 0, ok.out)
  s.put(odd, "import './core.mjs'\n")
  assert.notEqual(s.run().code, 0)
})

test('生成したテスト: 人が RULES を直せば、直した規則で照らす', (t) => {
  const text = api.boundaryTestOf(rules([unit('U1', ['src/core.mjs'])]), { path: AT })
  const edited = text.replace(/"pure":\s*true/g, '"pure": false')
  assert.notEqual(edited, text)
  const io = { 'src/core.mjs': "import 'node:fs'\n" }
  assert.notEqual(repoWith(t, io, { text }).run().code, 0)
  const r = repoWith(t, io, { text: edited }).run()
  assert.equal(r.code, 0, r.out)
})
