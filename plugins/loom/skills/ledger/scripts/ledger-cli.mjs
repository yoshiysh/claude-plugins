#!/usr/bin/env node
// 人が読むだけの CLI（references/api.md「人が読む CLI」）。`<status|log> --state <stateDir>` を受け、標準出力に 2 字下げの 1 つの JSON を書く。
// `body <ディレクトリ名>` は兄弟のスキルの本文を出す（loom の references/design.md「入口と playbook（#341）」）。
// 何も書かない。終了状態: 0 成功、2 スキーマに合わない契約ファイル・照合に落ちる判断ログ・stateDir が無い・引数の誤り・body の拒否、1 それ以外の例外。
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { LedgerError } from './store.mjs'
import { REGISTRY, inspectKind } from './contracts.mjs'
import { readLog } from './log.mjs'

class Usage extends Error {}

function parse(argv) {
  const [command, ...rest] = argv
  if (!['status', 'log'].includes(command)) throw new Usage(`コマンドは status・log・body: ${command ?? '（無い）'}`)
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

// ---------------- body ----------------
// 出力の上限（字）。Bash の結果に全文が載る大きさ。超えると作業ディレクトリの外の Read の経路に戻るので出さない。
const BODY_LIMIT = 30000
const BODY_NAME = /^[a-z0-9-]+$/

// SKILL.md の中身と兄弟のディレクトリの実体の path から出力を組む。frontmatter を除き、[SKILL_DIR] を path に置き換える。
function renderBody(md, dir) {
  const fm = md.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!fm) return { ok: false, reason: 'SKILL.md に frontmatter が無い' }
  const text = `SKILL_DIR=${dir}\n${md.slice(fm[0].length).replace(/^(?:\r?\n)+/, '').split('[SKILL_DIR]').join(dir)}`
  const size = [...text].length
  if (size > BODY_LIMIT) return { ok: false, reason: `出力が ${size} 字で上限 ${BODY_LIMIT} 字を超える（本文を references に分ける）` }
  return { ok: true, text }
}

// 名前を照らし、ledger の隣（skillsDir）のディレクトリの SKILL.md を読んで出力を組む。名前の一覧とは比べない。
function bodyOf(name, skillsDir) {
  if (typeof name !== 'string' || !BODY_NAME.test(name)) return { ok: false, reason: `名前は ^[a-z0-9-]+$ のディレクトリ名: ${name ?? '（無い）'}` }
  const dir = path.join(skillsDir, name)
  const md = path.join(dir, 'SKILL.md')
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, reason: `ディレクトリが無い: ${name}` }
  if (!existsSync(md) || !statSync(md).isFile()) return { ok: false, reason: `SKILL.md が無い: ${name}` }
  return renderBody(readFileSync(md, 'utf8'), realpathSync(dir))
}

// 読み出しの例外（読めない SKILL.md など）も拒否と同じ形（終了状態 2、標準エラーに理由 1 行、標準出力は空）にする。
function runBody(args) {
  let r
  try {
    const skillsDir = path.join(realpathSync(import.meta.dirname), '..', '..')
    r = args.length === 1 ? bodyOf(args[0], skillsDir) : { ok: false, reason: '引数は body <ディレクトリ名> だけ' }
  } catch (e) {
    r = { ok: false, reason: `読めない: ${String((e && e.message) || e).replace(/\s*\r?\n\s*/g, ' ')}` }
  }
  if (r.ok) process.stdout.write(r.text.endsWith('\n') ? r.text : `${r.text}\n`)
  else process.stderr.write(`body を出せない: ${r.reason}\n`)
  process.exitCode = r.ok ? 0 : 2
}

function runMain(argv) {
  if (argv[0] === 'body') return runBody(argv.slice(1))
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
