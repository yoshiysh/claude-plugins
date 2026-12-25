// issue のテストの道具（references/design.md「テスト」）。
// INV-2: stateDir の作成と fixture の契約ファイルの書き出しはこの道具の中だけで行う（goal と design の代わりに手で置く）。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GOAL_INPUT_KEYS, contentHash } from '../../ledger/scripts/api.mjs'
import { main } from './issue-cli.mjs'

const FAKE_GH = fileURLToPath(new URL('./fake-gh.cjs', import.meta.url))

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'issue-skill-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export const cli = (...argv) => { const r = main(argv); return { code: r.code, ...r.output } }

function put(dir, rel, text) {
  const f = path.join(dir, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, text)
}
const putJson = (state, owner, file, data) => put(state, path.join('out', owner, file), JSON.stringify(data, null, 1))

// 確定した goal の status の 2 欄（照合済み版と確定した時点の指紋。GOAL_STATUS のスキーマは両方を揃えて求める）。
// このスキルは goal の引用元の変化を比べない（goalSourceChanges を呼ばない）ので、指紋は形だけの値にする。
const verifiedGoal = (version) => ({
  verified_goal_version: version,
  verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: 'a'.repeat(64) } : null])),
})
const status = (extra = {}) => ({
  schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: [] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [], ...extra,
})
const Q = [{ source: 'request', quote: '引用の文はここに置く' }]

export function goalFixture(version = 'g1') {
  return {
    schema: 1,
    text: 'CSV の取り込みを速くする\n二行目は題に入れない',
    goal: [{ id: 'G1', text: '取り込みが速い', cites: Q }],
    criteria: [
      { id: 'AC1', text: '空の行で落ちない', cites: Q, kind: 'repro', symptom: { text: '空の行で例外が出る', cites: Q } },
      { id: 'AC2', text: '1 万行を速く読む', cites: Q, kind: 'numeric', fail: { op: '>', value: 2, unit: '秒', cites: Q } },
      { id: 'AC3', text: '既存の出力を変えない', cites: Q, kind: 'invariant' },
    ],
    constraints: [{ id: 'C1', text: 'node の組込みだけを使う', cites: Q }],
    decisions: [],
    sources: { request: 'a'.repeat(64), decisions: null, spec: null },
    version,
    unmet: [],
  }
}

const unit = (id, extra) => ({
  id, kind: 'code', title: `${id} の題`, responsibility: `${id} の責務`, paths: [`src/${id}.mjs`], tests: [`src/${id}.test.mjs`], pins: [], repros: [], test_uses: [],
  depends_on: [], covers: [], uncertainty: 'low', uncertain_about: '', design_hash: `dh-${id}`, file: `docs/${id}.md`, rounds: 0, ...extra,
})

// 設計の契約と写し。phases が 1 なら単位 U1 だけを P1 に、2 なら P2（P1 に依存）に U2 を足す。
export function designFixture({ phases = 2, version = 'd1', goalVersion = 'g1', docs = {}, landings = null } = {}) {
  const units = [unit('U1', { covers: ['AC1', 'AC3'] })]
  if (phases >= 2) units.push(unit('U2', { depends_on: ['U1'], covers: ['AC2'], uncertainty: 'low', uncertain_about: '' }))
  const ls = landings || (phases >= 2
    ? [{ id: 'P1', purpose: '読み込みの土台', depends_on: [], units: ['U1'] }, { id: 'P2', purpose: '速さ', depends_on: ['P1'], units: ['U2'] }]
    : [{ id: 'P1', purpose: '全部を入れる', depends_on: [], units: ['U1'] }])
  const text = {
    '_architecture': '# 方式設計\n',
    U1: '# U1\n\n入力は /Users/someone/work/input.csv を読む。\n',
    U2: '# U2\n\n速くする。\n',
    ...docs,
  }
  return {
    design: {
      schema: 1, goal_version: goalVersion, version, link_pattern: 'U\\d+', arch_file: 'docs/_architecture.md',
      files: ['_architecture', ...units.map((u) => u.id)].map((n) => ({ name: `docs/${n}.md`, hash: contentHash(Buffer.from(text[n])) })),
      units,
      contracts: [{ id: 'K1', subject: '行の形', producer: 'U1', consumers: phases >= 2 ? ['U2'] : [], rows: [] }],
      copies: [],
      boundaries: { test: 'tests/design-boundaries.test.mjs', pure: [], reason: '入出力の無い単位が無い', removes: [] },
      landings: ls,
      landings_version: `lv-${version}`,
    },
    text: Object.fromEntries(['_architecture', ...units.map((u) => u.id)].map((n) => [`docs/${n}.md`, text[n]])),
  }
}

// goal と design の契約を置く。
export function putInputs(state, { goal = goalFixture(), design = designFixture(), goalStatus = null, designStatus = null } = {}) {
  putJson(state, 'goal', 'goal.json', goal)
  putJson(state, 'goal', 'status.json', goalStatus || status(verifiedGoal(goal.version)))
  putJson(state, 'design', 'design.json', design.design)
  putJson(state, 'design', 'status.json', designStatus || status())
  for (const [name, text] of Object.entries(design.text)) put(state, path.join('out', 'design', name), text)
}

// 偽の gh を PATH の先頭に置く。状態のファイルを読み書きする手がかりを返す。
export function fakeGh(t, dir, init = {}) {
  const bin = path.join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const wrapper = path.join(bin, 'gh')
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_GH)} "$@"\n`)
  chmodSync(wrapper, 0o755)
  const file = path.join(dir, 'gh-state.json')
  const write = (s) => writeFileSync(file, JSON.stringify(s, null, 1))
  write({ next_number: 1, next_id: 1001, issues: [], subs: {}, faults: [], calls: [], ...init })
  const old = { PATH: process.env.PATH, GH_FAKE_STATE: process.env.GH_FAKE_STATE }
  process.env.PATH = `${bin}${path.delimiter}${old.PATH}`
  process.env.GH_FAKE_STATE = file
  t.after(() => {
    process.env.PATH = old.PATH
    if (old.GH_FAKE_STATE === undefined) delete process.env.GH_FAKE_STATE
    else process.env.GH_FAKE_STATE = old.GH_FAKE_STATE
  })
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  return {
    read,
    write,
    // 状態を部分的に書き換える。
    edit: (fn) => { const s = read(); fn(s); write(s) },
    mutations: () => read().calls.filter((c) => c.method !== 'GET'),
  }
}

// 1 つの run の場（stateDir と偽の gh）を作る。
export function setup(t, opts = {}) {
  const dir = tmp(t)
  const state = path.join(dir, 'state')
  mkdirSync(state)
  putInputs(state, opts)
  const gh = fakeGh(t, dir, opts.gh)
  return { dir, state, gh }
}

export const readOut = (state, file) => JSON.parse(readFileSync(path.join(state, 'out', 'issue', file), 'utf8'))
