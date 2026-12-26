// goal のテストの道具（references/design.md「テストの置き場」）: 一時ディレクトリ、入力ファイルを stateDir の外の兄弟のディレクトリに置く setup、
// main を呼ぶ cli、本物の Workflow source（goal-run.js）を native と同じ注入で流す drive と、claim・query・submit を CLI で流す偽の照合役。
// INV-2: stateDir を作る mkdirSync と、stateDir の中に入力ファイルを置く putInState はこの道具の中だけで行い、この道具は読み出しの口（readContract など）を呼ばない。
// テストの file は stateDir を CLI の引数と読み出しの口にだけ渡す。台帳の中は開かない。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openLedger, workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './goal-cli.mjs'
import { ledgerProblems, sha } from './goal-core.mjs'

// Workflow source の置き場は公開の前後で変わるので、ledger の workflowSource で探す（design.md「ファイル構成」）。
export const SOURCE = workflowSource('goal-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const arr = (a) => (Array.isArray(a) ? a : [])

// realpath にした一時ディレクトリ（macOS の /var は /private/var への symlink）。
export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'goal-test-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// CLI の main を同じ process で呼ぶ。返り値は { code, ...標準出力の JSON }。
export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

// ---------------- 引用の検証器（コンテナ）の偽物 ----------------

// goal は引用の照合を formal-method-core の check-evidence に頼み、それが LOOM_CONTAINER_RUNTIME の実行環境でコンテナを起動する。
// この道具を読み込むと、その実行環境を小さな偽物に替えるので、Lean もコンテナも無い環境で next が流れる（formal-method-core の実行体は要る）。
// 偽物は照合をしない。決めた答えを返し、渡された標準入力を残すだけ。client には環境変数が渡らないので、挙動は隣のファイルで決める。
const REAL_RUNTIME = process.env.LOOM_CONTAINER_RUNTIME
const CHECKER = realpathSync(mkdtempSync(path.join(tmpdir(), 'goal-checker-')))
process.on('exit', () => rmSync(CHECKER, { recursive: true, force: true }))
const FAKE_RUNTIME = path.join(CHECKER, 'fake-docker')
writeFileSync(FAKE_RUNTIME, `#!/bin/sh
d=\${0%/*}
case $1 in
image)
  [ ! -e "$d/no-image" ] || { echo "Error: No such image: $3" >&2; exit 1; }
  echo '[{"Id":"sha256:0","Config":{"Labels":{"loom.tool.version":"4.36.0","loom.image.fingerprint":"0"}}}]' ;;
run)
  while [ $# -gt 0 ]; do case $1 in loom-check-evidence:*) break ;; esac; shift; done
  [ $# -ge 3 ] || exit 125
  echo "at_ms=$(/bin/date +%s)000" > "$3/started"
  : > "$3/stderr"
  /bin/cat > "$d/input"
  . "$d/during"
  /bin/cat "$d/stdout"
  code=$(/bin/cat "$d/code")
  printf 'at_ms=%s000\\nexit_code=%s\\noom_kill=0\\ntimed_out=0\\npeak_bytes=1\\ncpu_ms=1\\n' "$(/bin/date +%s)" "$code" > "$3/finished"
  exit "$code" ;;
*) exit 1 ;;
esac
`)
chmodSync(FAKE_RUNTIME, 0o755)
process.env.LOOM_CONTAINER_RUNTIME = FAKE_RUNTIME

// 偽物の挙動。stdout と code は答え、image は image があるか、during は答える前に流す shell。省いた分は、全ての引用を受ける既定に戻す。
function setChecker({ stdout = '{"ok":true}', code = 0, image = true, during = '' } = {}) {
  writeFileSync(path.join(CHECKER, 'stdout'), `${stdout}\n`)
  writeFileSync(path.join(CHECKER, 'code'), `${code}\n`)
  writeFileSync(path.join(CHECKER, 'during'), `${during}\n`)
  if (image) rmSync(path.join(CHECKER, 'no-image'), { force: true })
  else writeFileSync(path.join(CHECKER, 'no-image'), '')
}
setChecker()
export function fakeChecker(t, answer) {
  setChecker(answer)
  t.after(() => setChecker())
}
// 直前の照合で、検証器に渡った標準入力。
export const checkerInput = () => JSON.parse(readFileSync(path.join(CHECKER, 'input'), 'utf8'))

// このテストの間だけ環境変数を替える（undefined は消す）。
export function setEnv(t, name, value) {
  const old = process.env[name]
  const put = (v) => { if (v === undefined) delete process.env[name]; else process.env[name] = v }
  put(value)
  t.after(() => put(old))
}
// 実物の image を使うテスト（名前の頭は `real: `）の skip の指定と、このテストの間だけ実物の実行環境に戻す口。
export const REAL = { skip: process.env.LOOM_REQUIRE_CONTAINER === '1' ? false : 'LOOM_REQUIRE_CONTAINER=1 のときだけ流す' }
export const useRealRuntime = (t) => setEnv(t, 'LOOM_CONTAINER_RUNTIME', REAL_RUNTIME)

// 既定のテスト入力。
export const REQUEST = '値を計算する関数を作り、使い方を書いてほしい'
export const DEFAULT_FILES = {
  'request.md': REQUEST,
  'decisions.md': '- 入力が 1 なら 2 を返す\n- 依存を足さない\n',
  'goal.md': `- G1: 値を計算する関数と、その使い方の文書 〔request: ${REQUEST}〕\n`,
  'criteria.md': '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n',
  'constraints.md': '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n',
  'material.md': '# 材料\n\n材料の本文の行。値は入力に 1 を足して返す。\n',
}
const FLAG_OF = { 'goal.md': '--goal', 'request.md': '--request', 'decisions.md': '--decisions', 'spec.md': '--spec', 'criteria.md': '--criteria', 'constraints.md': '--constraints', 'parts.json': '--parts' }

// d/state（stateDir。init の前に作る）・d/in（入力ファイル。stateDir の外の兄弟）・d/repo（path の照合の基準。src/old.mjs が実在する）を作る。
// files: 既定の入力に重ねる { 名前: 本文 | null }（null はそのファイルを置かず、旗も渡さない）。material.md は --context で渡す。
// init: false なら init を流さない。args: init に足す引数。返り値の r は init の出力（init を流したとき）。
export function setup(t, { files = {}, init = true, args = [] } = {}) {
  const d = tmp(t)
  const dir = path.join(d, 'in')
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  mkdirSync(dir, { recursive: true })
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(path.join(repo, 'src', 'old.mjs'), 'export const old = 1 // 既にあるファイルの本文の行\n')
  const all = { ...DEFAULT_FILES, ...files }
  for (const [name, text] of Object.entries(all)) if (text !== null) writeFileSync(path.join(dir, name), text)
  const p = (name) => path.join(dir, name)
  const initArgv = ['init', '--state', state, '--repo', repo]
  for (const [name, flag] of Object.entries(FLAG_OF)) if (all[name] !== null && all[name] !== undefined) initArgv.push(flag, p(name))
  if (all['material.md'] !== null) initArgv.push('--context', p('material.md'))
  initArgv.push(...args)
  const r = init ? cli(...initArgv) : null
  return { d, dir, repo, state, p, initArgv, r, saveLegacyInputDigest: (key) => saveLegacyInputDigest(state, key), drive: (agentFn, opts = {}) => drive(state, agentFn, { ...opts, out: d }) }
}

// もう 1 つの stateDir を d の下に作る（init を別の置き場で流すケース）。
export function newState(d, name) {
  const f = path.join(d, name)
  mkdirSync(f, { recursive: true })
  return f
}

// 入力ファイルを stateDir と同じ置き場の外の別の名前で書く（answer の --file や、引用元の変化の直し）。
export function put(dir, name, text) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), text)
  return path.join(dir, name)
}

// stateDir の中に入力ファイルを置く（init が stateDir の中の入力を拒むことを照らすためだけ）。stateDir の中に node:fs で触れるのはこの道具の中だけで、
// テストはこの返り値を CLI の引数にだけ渡す。これを使うテストは、同じテストの中で読み出しの口に stateDir を渡さない。
export function putInState(state, rel, text) {
  const f = path.join(state, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, text)
  return f
}
// stateDir の外の linkPath に、stateDir の中の rel（putInState で置いたファイル）を指す symlink を作る（realpath で中に解ける入力の拒否を照らすためだけ）。
export function linkIntoState(state, rel, linkPath) {
  symlinkSync(path.join(state, rel), linkPath)
  return linkPath
}

// 旧版の分割読み取りで、現在の入力の指紋と古い本文を保存した状態を再現する。
function saveLegacyInputDigest(state, key) {
  const h = openLedger(import.meta.url, state)
  h.withLock(() => {
    const ledger = h.load(ledgerProblems)
    const input = ledger.inputs[key]
    input.sha = sha(readFileSync(input.path))
    delete ledger.verifiedGoalVersion
    h.save(ledger)
    h.removeContract('status.json')
  })
}

// ---------------- Workflow と偽の照合役 ----------------

const body = () => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', readFileSync(SOURCE, 'utf8').replace(/^export const meta = /m, 'const meta = '))
// text を渡すと差し替えた source で流す（規則の文の字数のテスト）。
export async function runWorkflow(args, agentFn, { text } = {}) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  const fn = text === undefined ? body() : new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', text.replace(/^export const meta = /m, 'const meta = '))
  return fn(agentFn, parallel, pipeline, () => {}, () => {}, args, undefined)
}
export const sourceText = () => readFileSync(SOURCE, 'utf8')

// sq で囲んで空白でつないだ命令の文を語に戻す。
export const words = (line) => [...String(line).matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]))
// prompt から claim の命令（入口 goal-cli.mjs の claim）を取り出し、claim から後の語を返す。
export function claimArgv(prompt) {
  const line = String(prompt).split('\n').find((l) => l.includes('goal-cli.mjs') && /\sclaim\s/.test(` ${l} `))
  if (!line) return null
  const w = words(line)
  return w.slice(w.indexOf('claim'))
}

// 照合役が基準ごとに付ける種類（結果の kinds。design.md「受け入れ基準の種類」）: query の基準の全てに同じ種類を付ける。
export const kindsAll = (q, kind = 'none') => arr(q && q.criteria).map((c) => ({ id: c.id, kind }))
// 照合役の既定の結果: 依頼文の全体を、全ての項目が受け止め、全ての基準に種類 none を付ける（欄の無い基準なら受理される組）。
export const defaultResult = (q) => ({ outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: q.request }], items: arr(q.item_ids) }], kinds: kindsAll(q) })

// 偽の照合役（Workflow の agent に渡す）。prompt の claim の命令で担当を取り、query の入力から結果を作り、result_path に書いて submit を流す。
// make(inputs, { attempt, problems }) が undefined 以外を返せばそれを結果にし、null なら結果を書かず submit も流さない（提出しない体）。
// resubmit が真なら、照合に落ちて dropped でない提出を同じ体が作り直して出し直す。偽なら 1 回の提出で返る。
// log には { prompt, opts, claim, inputs, submits: [submit の出力] } を担当ごとに足す。
export function fakeAgent(make = () => undefined, { log = [], resubmit = true } = {}) {
  return async (prompt, opts) => {
    const argv = claimArgv(prompt)
    const entry = { prompt, opts, claim: null, inputs: null, submits: [] }
    log.push(entry)
    if (!argv) throw new Error(`役の prompt に claim の命令が無い: ${opts && opts.label}`)
    for (let guard = 0; guard < 10; guard++) {
      const c = cli(...argv)
      entry.claim = c
      if (c.code !== 0 || c.done || !c.task) break
      const qw = words(c.task.query_cmd)
      const q = cli(...qw.slice(qw.indexOf('query')))
      entry.inputs = q.inputs !== undefined ? q.inputs : q
      let attempt = 0
      let problems = []
      for (;;) {
        attempt++
        let r = make(entry.inputs, { attempt, problems })
        if (r === undefined) r = defaultResult(entry.inputs)
        if (r === null) return { notes: ['提出しない'] }
        writeFileSync(c.task.result_path, typeof r === 'string' ? r : JSON.stringify(r))
        const sw = words(c.task.submit_cmd)
        const sargv = sw.slice(sw.indexOf('submit'))
        const s = cli(...sargv, ...(sargv.includes('--task') ? [] : ['--task', c.task.id]))
        entry.submits.push(s)
        if (s.code !== 0 || s.ok || s.dropped || !resubmit) break
        problems = arr(s.problems)
      }
      const last = entry.submits[entry.submits.length - 1]
      if (!last || !last.ok) return { notes: ['照合に落ちた'] }
    }
    return { notes: [] }
  }
}

// next → Workflow → ingest を止まるまで回す。Workflow の返り値は stateDir の外の out（setup の d）の wf-results に JSON で書いて ingest に渡す。
// steps の要素は { call, next, args, res, ingest }。止まった next（か失敗した CLI）の出力を stop で返す。
// テストは setup の返す drive（stateDir と out を結んだもの）を使い、読み出しの口に渡す stateDir の束縛をこの道具の関数に渡さない。
export async function drive(state, agentFn, { out, maxSteps = 8, text } = {}) {
  if (typeof out !== 'string' || !out) throw new Error('drive には stateDir の外の out が要る')
  const steps = []
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop) return { stop: n, steps }
    const res = await runWorkflow(n.args, agentFn, { text })
    mkdirSync(outDir, { recursive: true })
    const f = path.join(outDir, `${n.call_id}-${i}.json`)
    writeFileSync(f, JSON.stringify(res === undefined ? null : res))
    const g = cli('ingest', '--state', state, '--call', n.call_id, '--result', f)
    steps.push({ call: n.call_id, next: n, args: n.args, res, ingest: g })
    if (g.code !== 0) return { stop: g, steps }
  }
  return { stop: null, steps }
}
