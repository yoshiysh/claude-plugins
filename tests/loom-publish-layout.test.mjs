// ledger に公開の操作が移す Workflow script が無いことと、公開の後の形（plugins/loom/skills/{ledger,<fixture>}）で兄弟が ledger の api.mjs を
// 相対 path で import できることを照らす（.agents/skills/ledger/references/api.md「テストの置き場」、loom.md「未確認の前提」の 1 行目と 5 行目の S1 の側）。
// 公開の操作のファイルを読むので、配布物に入らないリポジトリ直下の tests/ に置く。fixture は計算した path を import() で読まず、子プロセスで流す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const LEDGER = path.join(ROOT, '.agents', 'skills', 'ledger')

test('初めての公開の操作が ledger から移す Workflow script は無い（inspect_workflow_scripts が空）', () => {
  const code = [
    'import json, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import register_plugin as r',
    'print(json.dumps(r.inspect_workflow_scripts(Path(sys.argv[2]), sys.argv[3], set(), set(), set())))',
  ].join('\n')
  const out = spawnSync('python3', ['-I', '-c', code, path.join(ROOT, '.agents', 'skills', 'manage-marketplace-plugin', 'scripts'), LEDGER, 'ledger'], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout), [])
})

test('公開の後の形: plugins/loom/skills/goal/scripts の fixture が ../../ledger/scripts/api.mjs を名前つきで import し、持ち主 goal の台帳と契約ファイルを書ける', (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-publish-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const skills = path.join(d, 'plugins', 'loom', 'skills')
  cpSync(realpathSync(path.join(LEDGER, 'scripts')), path.join(skills, 'ledger', 'scripts'), { recursive: true, filter: (p) => !p.endsWith('.test.mjs') })
  const fixture = path.join(skills, 'goal', 'scripts', 'run.mjs')
  mkdirSync(path.dirname(fixture), { recursive: true })
  writeFileSync(fixture, [
    "import { openLedger, readContract, KIND } from '../../ledger/scripts/api.mjs'",
    'const state = process.argv[2]',
    'const L = openLedger(import.meta.url, state)',
    'L.init({ version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null })',
    "const status = { schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] }",
    "L.writeContract('status.json', status)",
    'process.stdout.write(JSON.stringify(readContract(state, KIND.GOAL_STATUS)))',
  ].join('\n'))
  const state = path.join(d, 'state')
  mkdirSync(state)
  const r = spawnSync(process.execPath, [fixture, state], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).agents_total, 0)
  assert.ok(existsSync(path.join(state, 'goal', 'ledger.json')))
  assert.ok(existsSync(path.join(state, 'out', 'goal', 'status.json')))
})
