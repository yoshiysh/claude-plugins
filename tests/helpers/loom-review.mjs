// loom の `review` のテスト（tests/loom-review*.test.mjs）が共有する道具。
// 利用者の git の設定と記録の置き場から切り離した repo、偽の gh、本物の audit の CLI を流す偽の役だけを持つ。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { cli as auditCli, defaultFile, defaultFullReview, drive as driveAudit } from '../../plugins/loom/skills/audit/scripts/test-harness.mjs'

export function put(root, rel, data) {
  const file = path.join(root, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 1))
  return file
}

// ---------------- 環境 ----------------

// 実装は同じプロセスの環境で git と gh を呼ぶので、fixture の spawn だけでなく process.env を切り離し、テストの後に戻す。
const ISOLATED = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
}
function setEnv(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  const apply = (o) => { for (const [k, v] of Object.entries(o)) if (v === undefined) delete process.env[k]; else process.env[k] = v }
  apply(vars)
  t.after(() => apply(before))
}

// ---------------- git ----------------

export function git(repo, args, { env = {}, input } = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, input })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
export const hasCommit = (repo, sha) => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`]).status === 0
export function commitAll(repo, message) {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message])
  return git(repo, ['rev-parse', 'HEAD'])
}
// 作業ツリーと索引に触れずに、parent に files を足した commit を作る。
export function commitOn(repo, parent, files, dir) {
  const env = { GIT_INDEX_FILE: path.join(dir, `index-${Object.keys(files).join('-').replace(/\W/g, '_')}`) }
  git(repo, ['read-tree', parent], { env })
  for (const [rel, text] of Object.entries(files)) {
    const blob = git(repo, ['hash-object', '-w', '--stdin'], { input: text })
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`], { env })
  }
  return git(repo, ['commit-tree', git(repo, ['write-tree'], { env }), '-p', parent, '-m', 'fixture'])
}

// commit が 1 つある repo と、その外の置き場（黒板・文書・run の記録）。
export function fixtureRepo(t, files) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-review-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  setEnv(t, { ...ISOLATED, LOOM_RUNS_ROOT: path.join(dir, 'runs') })
  const s = { dir, repo: path.join(dir, 'repo'), state: path.join(dir, 'state') }
  mkdirSync(s.repo)
  mkdirSync(s.state)
  git(s.repo, ['init', '-q', '-b', 'main'])
  for (const [rel, text] of Object.entries(files)) put(s.repo, rel, text)
  s.first = commitAll(s.repo, 'first')
  return s
}

// PR を持つ remote（手元の bare repo）と、PATH の先頭に置く偽の gh。
// 7: head は作業ツリーと同じで、base の先端だけが手元に無い。8: head が手元に無い。9: どこにも無い commit を指す。
export function withPullRequests(t, s) {
  const bare = path.join(s.dir, 'origin.git')
  s.head = git(s.repo, ['rev-parse', 'HEAD'])
  git(s.dir, ['clone', '-q', '--bare', s.repo, bare])
  git(s.repo, ['remote', 'add', 'origin', bare])
  s.advanced = commitOn(bare, s.first, { 'src/base-only.mjs': 'export const baseOnly = 1\n' }, s.dir)
  s.unseenHead = commitOn(bare, s.head, { 'src/unseen.mjs': 'export const unseen = 1\n' }, s.dir)
  for (const [ref, sha] of [['refs/heads/main', s.advanced], ['refs/pull/7/head', s.head], ['refs/pull/8/head', s.unseenHead]]) git(bare, ['update-ref', ref, sha])
  const pr = (number, headRefOid) => ({
    number, baseRefName: 'main', baseRefOid: s.advanced, headRefName: `pr-${number}`, headRefOid, isCrossRepository: false, state: 'OPEN',
    title: `PR ${number}`, url: `https://example.invalid/o/r/pull/${number}`, headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' },
  })
  const prs = { 7: pr(7, s.head), 8: pr(8, s.unseenHead), 9: pr(9, 'dead'.repeat(10)) }
  // 本物の gh と同じく、--json で求めた欄だけを返し、知らない呼び方・欄・番号は失敗する。
  const gh = put(s.dir, 'bin/gh', `#!/usr/bin/env node
const a = process.argv.slice(2)
const fail = (m) => { console.error('fake gh: ' + m + ': ' + a.join(' ')); process.exit(1) }
const prs = ${JSON.stringify(prs)}
if (a[0] !== 'pr' || a[1] !== 'view') fail('unknown command')
if (a.some((x) => x === '--jq' || x === '-q' || x === '--template')) fail('formatting is not supported')
const pr = prs[a.slice(2).find((x) => /^\\d+$/.test(x))]
if (!pr) fail('no such pull request')
const i = a.findIndex((x) => x === '--json' || x.startsWith('--json='))
if (i < 0) fail('--json is required')
const names = (a[i] === '--json' ? a[i + 1] : a[i].slice(7)).split(',')
const bad = names.filter((n) => !(n in pr))
if (bad.length) fail('unknown field ' + bad.join(','))
console.log(JSON.stringify(Object.fromEntries(names.map((n) => [n, pr[n]]))))
`)
  chmodSync(gh, 0o755)
  setEnv(t, { PATH: `${path.dirname(gh)}${path.delimiter}${process.env.PATH}` })
  return s
}

// ---------------- 本物の audit と偽の役 ----------------

const readUnit = (u) => readFileSync(u.file, 'utf8').split('\n').slice(u.start - 1, u.end)

// 照らす先の文は、担当が受け取った context に載った単位のファイルからだけ引く。載っていなければ basis を付けられない。
function basisFrom(task, { path: rel, mark }) {
  const line = task.context.filter((u) => u.path === rel).flatMap(readUnit).find((l) => l.includes(mark))
  return line === undefined ? {} : { basis: { path: rel, quote: line }, need: 'counterexample' }
}

// 問いの束に、undecided（{ claim, reason }）の指摘は判定できないと答え、ほかの全ての指摘を残す答えを返す。確定した指摘は 1 件ずつ別の群（層は指摘の層）に入れる。
function agreeAll(q, line, undecided) {
  const factOf = (id) => q.facts.find((f) => f.id === id) || {}
  const keys = []
  const reasonOf = (it) => (it.kind === 'finding' ? undecided.find((u) => u.claim === factOf(it.basis[0]).claim)?.reason : undefined)
  const judgments = q.intents.filter((it) => reasonOf(it) === undefined).map((it) => {
    const base = { intent_id: it.id, key: it.key, summary: '確認', support: [], added_findings: [], confirm: null }
    if (it.kind !== 'finding') {
      const verdict = { goal: 'supported', subject: 'consistent', premise: 'satisfied', alias: 'yes' }[it.kind]
      return { ...base, verdict, quote: line, support: it.kind === 'goal' ? it.related : [] }
    }
    const { quote, layer } = factOf(it.basis[0])
    // 層の無い指摘（静的な事実）は、判定が層を付けない限り確定しないので、確定した指摘だけを入れる群の鍵にしない。
    if (layer !== null) keys.push(...it.basis)
    return { ...base, verdict: 'keep', quote, confirm: { verdict: 'agree', quote, reason: '本文と一致' } }
  })
  const groups = (q.group.keys || keys).map((k, i) => ({ id: String(i + 1), layer: factOf(k).layer, root_cause: `原因 ${i + 1}`, keys: [k] }))
  const open = q.intents.filter((it) => reasonOf(it) !== undefined).map((it) => ({ intent_id: it.id, key: it.key, reason: reasonOf(it) }))
  return { schema: 1, bundle_id: q.bundle_id, judgments, undecided: open, groups: q.group.enabled ? { groups, unassigned: [] } : null }
}

// audit を init から complete まで流す。defects は { path, quote, claim, layer, kind, basis: { path, mark } } で、担当がその path の単位を読んだときに提出する。
// unread の path の単位の担当は、契約に合わない返答を続ける。undecided の指摘は probe が判定できない。
// 役が受け取ったファイルの段の task と、全文レビューの units を返す。
export async function runAudit(s, { phase, stage, stageHand, targets, contexts = [], defects = [], unread = [], undecided = [], line, args = [] }) {
  const seen = { tasks: [], units: [] }
  const init = auditCli('init', '--state', s.state, '--repo', s.repo, '--phase', phase, '--stage', stage, '--stage-hand', JSON.stringify(stageHand),
    ...targets.flatMap((f) => ['--target', f]), ...contexts.flatMap((f) => ['--context', f]), ...args)
  assert.equal(init.code, 0, `audit init: ${JSON.stringify(init)}`)
  const log = []
  const r = await driveAudit(s.state, {
    full_review: ({ inputs }) => { seen.units.push(inputs.units); return defaultFullReview() },
    file: ({ task }) => {
      seen.tasks.push(task)
      if (unread.includes(task.unit.path)) return '{}'
      const out = defaultFile(task)
      const lens = out.seen[0].lens
      out.findings = defects.filter((d) => d.path === task.unit.path).map((d) => ({
        lens, claim: d.claim, quote: d.quote, obligation: 'G1', confidence: 'high', severity: 'HIGH', layer: d.layer, claim_kind: d.kind, evidence_level: 2,
        ...(d.basis ? basisFrom(task, d.basis) : {}),
      }))
      if (out.findings.length) out.seen[0].answer = 'found'
      return out
    },
  }, { out: s.dir, maxSteps: 15, log, onProbe: (n) => agreeAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), line, undecided) })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify({ stop: r.stop, rejected: log.flatMap((e) => e.submits).filter((x) => !x.ok) }))
  return seen
}
