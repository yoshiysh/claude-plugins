#!/usr/bin/env node
// 人が読むだけの CLI（references/api.md「人が読む CLI」）。`<status|log> --state <stateDir>` だけを受け、標準出力に 2 字下げの 1 つの JSON を書く。
// 何も書かない。終了状態: 0 成功、2 スキーマに合わない契約ファイル・照合に落ちる判断ログ・stateDir が無い・引数の誤り、1 それ以外の例外。
import { existsSync, statSync } from 'node:fs'
import { LedgerError } from './store.mjs'
import { REGISTRY, inspectKind } from './contracts.mjs'
import { readLog } from './log.mjs'

class Usage extends Error {}

function parse(argv) {
  const [command, ...rest] = argv
  if (!['status', 'log'].includes(command)) throw new Usage(`コマンドは status か log: ${command ?? '（無い）'}`)
  if (rest.length !== 2 || rest[0] !== '--state') throw new Usage(`引数は ${command} --state <stateDir> だけ`)
  const state = rest[1]
  if (!state || state.startsWith('--')) throw new Usage('--state に値が無い')
  if (!existsSync(state) || !statSync(state).isDirectory()) throw new Usage(`stateDir が無い: ${state}`)
  return { command, state }
}

function status(state) {
  const statuses = []
  const invalid = []
  for (const e of REGISTRY.filter((x) => x.status)) {
    for (const r of inspectKind(state, e.kind)) {
      if (r.problems) invalid.push({ kind: e.kind, file: r.file, problems: r.problems })
      else statuses.push({ kind: e.kind, file: r.file, stopped: r.data.stopped, questions: r.data.questions, pending: r.data.pending, agents_total: r.data.agents_total })
    }
  }
  return { code: invalid.length ? 2 : 0, out: { ok: !invalid.length, statuses, invalid } }
}

function runMain(argv) {
  let code = 0
  let out
  try {
    const { command, state } = parse(argv)
    if (command === 'status') ({ code, out } = status(state))
    else out = { ok: true, rows: readLog(state) }
  } catch (e) {
    code = e instanceof Usage || e instanceof LedgerError ? 2 : 1
    out = { ok: false, error: String((e && e.message) || e) }
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
  process.exitCode = code
}

runMain(process.argv.slice(2))
