// loom の prd・spec の手 1・手 3 を、本物の triage・flow・settle・draft の CLI（main）と、役（intake・flowFramer・probe・writer）の固定の応答で流す補助。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, readContract } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as draft } from '../../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { main as flow } from '../../plugins/loom/skills/flow/scripts/flow-cli.mjs'
import { baseFlow } from '../../plugins/loom/skills/flow/scripts/flow-fixture.mjs'
import { main as settle } from '../../plugins/loom/skills/settle/scripts/settle-cli.mjs'
import { main as triage } from '../../plugins/loom/skills/triage/scripts/triage-cli.mjs'
import { domainAspects } from '../../plugins/loom/skills/triage/scripts/triage-core.mjs'
import { DOC_KEYS } from './doc-design.mjs'
import { seedProbeAnswer } from './settle-seed.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ASPECTS = domainAspects(readFileSync(path.join(ROOT, 'plugins/loom/references/doc-principles/domain-check.md'), 'utf8'))
const ok = (r) => {
  assert.equal(r.code, 0, JSON.stringify(r.output))
  return r.output
}
const putJson = (dir, name, data) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data))
  return path.join(dir, name)
}

// ---------------- 役の固定の応答（子プロセスで CLI を流すテストも使う） ----------------

// intake の結果: 文書 key を 1 単位で書く plan と、values を value に持つ決定（ID は D-001 から）。
// quote は決定の引用（依頼文に逐語で在る文。requestQuote で取る）。
// fixedKeys は照らす先の固定の文書（intake の規約どおり plan.docs に fixed: true で入れ、単位には入れない）。
export const intakeResult = (key, { values = ['文書を 1 つにする'], fixedKeys = [], quote }) => ({
  plan: {
    targets: [key.split('/')[0]],
    docs: [{ key, concern: '対象', covers: [], fixed: false }, ...fixedKeys.map((k) => ({ key: k, concern: '照らす先', covers: [], fixed: true }))],
    units: [{ id: 'U-1', docs: [key], depends_on: [] }],
    domain: ASPECTS.map((aspect) => ({ aspect, verdict: '非該当', decision: 'D-001' })),
    required_categories: [],
    self_containment: { inline: ['本文'], reference: [] },
  },
  decisions: values.map((value, i) => ({ id: `D-00${i + 1}`, topic: `論点 ${i + 1}`, value, why: '依頼から', source: 'input', quote })),
  open: [],
})
// 依頼文の最初の行。決定と flow の要素の引用に使う。
export const requestQuote = (file) => readFileSync(file, 'utf8').split('\n')[0]
// flowFramer の応答。quote は fixture の { input } に置き換える引用、edit は検査に通らない応答を作るときの書き換え。
export function flowResult(quote, edit = () => {}) {
  // fixture の決定の出典を、intakeResult の決定の ID に合わせる。
  const { kinds, closure, elements, open } = JSON.parse(JSON.stringify(baseFlow()).replaceAll('"D-1"', '"D-001"'))
  for (const e of elements) for (const s of [e.source, e.obtain_source, e.on_fail?.source, ...(e.cases || []).map((c) => c.source)].flat()) if (s?.input) s.input = quote
  edit(elements)
  return { kinds, closure, elements, open }
}
// settle が今待っている probe の束の全ての問いに、合格を返す。
export function passProbe(state) {
  const { bundle } = readContract(state, KIND.SETTLE_STATUS)
  const { intents } = readContract(state, KIND.SETTLE_QUERY, { file: `probe-query-${bundle.id}.json` })
  seedProbeAnswer(state, bundle.id, Object.fromEntries(intents.map((x) => [x.id, 'pass'])), { keys: Object.fromEntries(intents.map((x) => [x.id, x.key])) })
}
// writer: begin の返した単位 u の path に textOf(doc) の { md, meta } を書き、dir に置いた結果のファイルを返す。
export function writeUnit(dir, u, textOf) {
  for (const doc of u.docs) {
    const { md, meta } = textOf(doc)
    for (const [file, text] of [[doc.path, md], [doc.meta, JSON.stringify(meta)]]) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, text)
    }
  }
  return putJson(dir, `writer-${u.unit}.json`, { unit: u.unit, changed_items: [], resolutions_digest: u.resolutions_digest })
}

// ---------------- 本物の CLI（main） ----------------

// s は { dir, state, repo, request }（dir は state の外で、役の結果を置く）。values は決定の value の並び（ID は D-001 から）。
// fixed・existing は { <文書のキー>: <ファイル> }、past は過去の stateDir。
export function runTriage(s, stage, { values, fixed = {}, existing = {}, past = [] } = {}) {
  const key = DOC_KEYS[stage]
  const pairs = (flag, files) => Object.entries(files).flatMap(([k, f]) => [flag, `${k}=${f}`])
  ok(triage(['init', '--state', s.state, '--request', s.request, '--stage', stage, ...pairs('--fixed', fixed), ...pairs('--existing', existing), ...past.flatMap((p) => ['--past', p])]))
  assert.equal(ok(triage(['next', '--state', s.state])).step, 'intake')
  const r = ok(triage(['ingest', '--state', s.state, '--result', putJson(s.dir, 'intake.json', intakeResult(key, { values, fixedKeys: Object.keys(fixed), quote: requestQuote(s.request) }))]))
  assert.equal(r.stop, 'complete', JSON.stringify(r))
}

function flowWave(s, edit) {
  const b = ok(flow(['begin', '--state', s.state]))
  assert.equal(b.step, 'flowFramer', JSON.stringify(b))
  writeFileSync(b.result, JSON.stringify(flowResult(requestQuote(s.request), edit)))
  return ok(flow(['check', '--state', s.state, '--result', b.result]))
}
export function runFlow(s) {
  ok(flow(['init', '--state', s.state]))
  const r = flowWave(s)
  assert.equal(r.stop, 'complete', JSON.stringify(r))
}
// 検査に落ちる応答を返し続け、直しの上限の needs_input で止める。
export function runFlowToNeedsInput(s) {
  ok(flow(['init', '--state', s.state]))
  for (let i = 0; i < 10; i++) {
    const r = flowWave(s, (elements) => { elements.find((e) => e.next).next = ['無い要素'] })
    if (r.stop) return assert.equal(r.stop, 'needs_input', JSON.stringify(r))
  }
  return assert.fail('flow が 10 回の直しで止まらない')
}
// settle の後の flow の再計数（裁定の反映は要らないので波は起きない）。
export function recountFlow(s) {
  const r = ok(flow(['begin', '--state', s.state]))
  assert.equal(r.step, null, JSON.stringify(r))
}

export const initSettle = (s) => ok(settle(['init', '--state', s.state]))
// 裁定する物が無いので resolver は起きず、probe の束だけに合格を返す。
export function runSettle(s) {
  initSettle(s)
  for (let i = 0; i < 5; i++) {
    const b = ok(settle(['begin', '--state', s.state]))
    if (b.step === null) return assert.equal(b.stop, 'complete', JSON.stringify(b))
    assert.equal(b.step, 'probe', JSON.stringify(b))
    passProbe(s.state)
    ok(settle(['absorb', '--state', s.state]))
  }
  return assert.fail('settle が 5 周で止まらない')
}

// 手 1 の全て（create.md「手 1: 文書の設計」の順）。
export function runDesign(s, stage, opts) {
  runTriage(s, stage, opts)
  if (stage === 'spec') runFlow(s)
  runSettle(s)
  if (stage === 'spec') recountFlow(s)
}

// 手 3: writer は begin の返す path に md と meta を書く。書いた文書の path を返す。監査の控えは段の合格の前に loom が流す。
export function runDraft(s, stage, { md, meta }) {
  ok(draft(['init', '--state', s.state, '--repo', s.repo, '--request', s.request, '--stage', stage]))
  const written = []
  for (let i = 0; i < 5; i++) {
    const b = ok(draft(['begin', '--state', s.state]))
    if (b.step !== 'writer') return written
    for (const u of b.units) {
      ok(draft(['ingest', '--state', s.state, '--unit', u.unit, '--result', writeUnit(s.dir, u, () => ({ md, meta }))]))
      written.push(...u.docs.map((doc) => doc.path))
    }
  }
  return assert.fail('draft が 5 波で書き終わらない')
}
export const putDraft = (s) => ok(draft(['put', '--state', s.state]))
