// retro の SKILL.md が run の記録の使い方を案内すること（U4 の受け入れ U4A20）。CLI の振る舞いは runs-cli.test.mjs、probe を子として流す U4C12 は tests/loom-run-record.test.mjs が確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

// 手順の節の本文。
function stepsOf(md) {
  const start = md.indexOf('\n## 手順')
  assert.ok(start >= 0, '## 手順 の節がある')
  const rest = md.slice(start + 1)
  const end = rest.indexOf('\n## ', 1)
  return end < 0 ? rest : rest.slice(0, end)
}

test('U4C31 (U4A20): retro の SKILL.md の手順に init の --repo、開く前と後の init の失敗の残り方、置き場の根の値を写さず api.md の「run の記録」を指すこと、4 つの cause の blocked の後に直して流し直すことが書かれ、案内するのは runs-cli.mjs と --count だけで旧い経路でないこと', () => {
  const steps = stepsOf(readFileSync(path.join(import.meta.dirname, '..', 'SKILL.md'), 'utf8'))
  assert.match(steps, /CLI init --state <stateDir>[^\n]*--repo/, 'init の命令の行に --repo が無い')
  assert.match(steps, /何も残さ/, '手順に run を開く前の失敗では何も残さない旨が無い')
  assert.match(steps, /failed/, '手順に開いた後の失敗で受付と終了（failed）が残る旨が無い')
  assert.match(steps, /終了状態 2/, '手順に init が終了状態 2 で終わる旨が無い')
  assert.match(steps, /references\/api\.md#run-の記録/, '手順に ledger の references/api.md の「run の記録」へのリンクが無い')
  assert.ok(!steps.includes('LOOM_RUNS_ROOT') && !steps.includes('.claude/loom-runs'), '手順に置き場の根の値を写さない')
  for (const cause of ['run_record_failed', 'run_ref_missing', 'run_ref_broken', 'ledger_load']) assert.ok(steps.includes(cause), `手順に ${cause} が無い`)
  assert.match(steps, /流し直/, '手順に原因を直して同じ命令を流し直す旨が無い')
  const md = readFileSync(path.join(import.meta.dirname, '..', 'SKILL.md'), 'utf8')
  assert.ok(md.includes('runs-cli.mjs'), 'SKILL.md が runs-cli.mjs を案内しない')
  assert.match(steps, /--count/, '手順に --count が無い')
  for (const old of ['retro-cli.mjs', '--units', '--events', 'routes.json']) assert.ok(!md.includes(old), `SKILL.md が旧い経路の ${old} を案内する`)
})
