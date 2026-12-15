// loom P2 の段の driver の通し（docs/design/loom-p2-stage-driver.md「テストの計画」）。
// `expand`・`step` を CLI で叩き、子のスキルは呼ばずに、返った呼び出しを終える契約・status・指摘の記録を fixture として置く。
// 期待値は設計の文書が決めた返り値（step の 3 つの形・LOOM_RUN・todo・end・指摘の記録）だけから書き、driver の内部の形に依らない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { canon, openFindings, readFindings, readLog, readTodo, stageEntry, stageRounds } from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { attachDesignDocs } from '../.agents/skills/verify/scripts/test-harness.mjs'

const sha16 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16)
const HEX = 'a'.repeat(64)
const SPEC_REL = 'docs/spec.md'
const SPEC_TEXT = '# 仕様\n\n- SP-A-1: 入力 1 に 1 を返す。\n- SP-A-2: 入力 0 で終了状態 2 を返す。\n'
const TEST_REL = 'src/app.test.mjs'
const IMPL_REL = 'src/app.mjs'
const DEFAULT_SKIPS = [['prd', '既存の仕様を使う'], ['spec', '既存の仕様を使う']]
const SKIP_IMPL = ['impl', 'このテストでは実装まで進めない']

// ---------------- fixture ----------------

const cites = [{ source: 'request', quote: '値を返す' }]
export const CRITERIA = {
  none: { id: 'AC1', text: '値を返す', cites, kind: 'none' },
  repro: { id: 'AC2', text: '入力 0 で落ちない', cites, kind: 'repro', symptom: { text: '入力 0 で落ちる', cites } },
  invariant: { id: 'AC3', text: '既存の出力を変えない', cites, kind: 'invariant' },
  numeric: { id: 'AC4', text: '1 ms 未満で返す', cites, kind: 'numeric', fail: { op: '>=', value: 1, unit: 'ms', cites } },
}

function goalContract(version = 'gv1', criteria = [CRITERIA.none]) {
  return {
    schema: 1,
    text: '値を返す関数を作る',
    goal: [{ id: 'G1', text: '値を返す', cites }],
    criteria,
    constraints: [],
    decisions: [],
    sources: { request: HEX, decisions: null, spec: null },
    version,
    unmet: [],
  }
}

function status(stopped, extra = {}) {
  return { schema: 1, cycle: 1, stopped, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra }
}
const COMPLETE = { stop: 'complete', reasons: ['完了'] }
const QUESTION = { id: 'Q1', text: 'どちらの形にするか', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }

function auditStatus(phase, goalVersion, confirmed, stopped, loomCall) {
  return status(stopped, {
    loom_call: loomCall,
    phase,
    goal_version: goalVersion,
    units: [],
    context: [],
    coverage: { total: 1, seen: 1, disclosed: 0, unseen: 0, ratio: 1 },
    skip: [],
    full_review: { read: [], unread: [], state: 'read', reason: null, cause: null },
    findings: { verdict_counts: [], layer_counts: [], confirmed, unverifiable: [] },
    references: [],
    groups: [],
    intents: [],
    undecided: [],
    phases: [],
    saturation: [],
    calibration: null,
    metrics: { reads_new: 1, reads_carried: 0, role_agents: [] },
  })
}

// audit の status の確定の指摘（今の形。claim_kind と evidence_level が classifyFindings の分け方を決める）。
export function auditFinding({ id = 'F1', claim = '振る舞いの欠陥', claim_kind = 'behavior', evidence_level = 2, unverified = false } = {}) {
  return {
    id, ids: [id], verdict: 'confirmed', claim, quote: '引用文', layer: '実装', obligation: 'AC1', severity: 'high', confidence: 'high',
    origin: 'file', provenance: null, paths: [IMPL_REL], groups: [], claim_kind, evidence_level, unverified, restored: false, dropped: false,
  }
}

// verify の status の再現の行（VERIFY_STATUS の repro の欄の形）。
const reproRow = (finding_id, verdict, evidence_level = 4) => ({
  finding_id, verdict, evidence_level, command: 'node --test src/app.test.mjs', summary: `${finding_id} を流した`, evidence: [{ path: TEST_REL, description: '再現のテスト' }],
})

function verifyStatus(stopped, loomCall, repro = []) {
  return status(stopped, {
    loom_call: loomCall,
    mode: 'repro',
    impl_key: 'ik1',
    checks: { passed: true, key: 'ik1', results: [] },
    e2e: null,
    repro,
    numeric: [],
    symptom: [],
    before: null,
    mutants: null,
    after: null,
  })
}

// テストの設計（TEST_DESIGN）。version は files と spec の canon の sha の 16 桁。
function testDesign(specHash, extra = {}) {
  const files = extra.files || [{ id: 'TF1', path: TEST_REL, role: 'case', criteria: ['AC1'], cases: [{ id: 'TF1C1', covers: ['SP-A-1', 'SP-A-2'], condition: '入力 1', expect: '1 を返す' }] }]
  const spec = [{ path: SPEC_REL, hash: specHash }]
  return { schema: 1, version: sha16(canon({ files, spec })), goal_version: 'gv1', spec, files }
}

function designContract(docsDir) {
  return attachDesignDocs(docsDir, {
    schema: 1,
    goal_version: 'gv1',
    version: 'dv1',
    link_pattern: 'U\\d+',
    arch_file: 'docs/_architecture.md',
    files: [],
    units: [{
      id: 'U1', kind: 'code', title: '値を返す', responsibility: '値を返す処理',
      paths: [IMPL_REL], tests: [TEST_REL], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['SP-A-1', 'SP-A-2'],
      uncertainty: 'low', uncertain_about: '', design_hash: 'dh1', file: 'docs/U1.md', rounds: 0,
    }],
    contracts: [],
    copies: [],
    landings: [{ id: 'L1', purpose: '値を返す処理を入れる', depends_on: [], units: ['U1'] }],
    landings_version: 'lv1',
  })
}

// 記録の書き手の置き場（設計の文書「書き手と check の名前」）。
const OWNER_OF_CHECK = { cases: 'test', ids: 'test', units: 'design', before: 'verify', full: 'verify', repro: 'verify', llm: 'audit' }
// 層ごとの表記の既定（規則 3 の表記の表）。LLM の呼び出しの --layer-target から取れないときだけ使う。
const DEFAULT_TARGET = { test: 'contract:TEST_DESIGN', spec: SPEC_REL, goal: 'contract:GOAL', impl: IMPL_REL, design: 'attached:DESIGN:docs/U1.md' }

function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-playbook-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
function putFile(abs, text) {
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}
const putJson = (abs, data) => putFile(abs, JSON.stringify(data, null, 1))
const readJson = (abs) => JSON.parse(readFileSync(abs, 'utf8'))

// args（配列）の中で、名前の次に値が続く組が在るか。
function hasPair(args, name, value) {
  const a = Array.isArray(args) ? args : []
  return a.some((x, i) => x === name && a[i + 1] === value)
}
function argValues(args, name) {
  const a = Array.isArray(args) ? args : []
  return a.flatMap((x, i) => (x === name && i + 1 < a.length ? [a[i + 1]] : []))
}
const shape = (o) => [o.stage, o.round, o.hand, o.part, o.skill]

// 1 つの黒板。repo・stateDir・goal と、呼び出しを終える fixture の書き手を持つ。
function world(t, { criteria = [CRITERIA.none], goalVersion = 'gv1', verified = true } = {}) {
  const root = tmp(t)
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  mkdirSync(state, { recursive: true })
  putFile(path.join(repo, SPEC_REL), SPEC_TEXT)
  putFile(path.join(repo, IMPL_REL), 'export const f = (x) => x\n')
  putFile(path.join(repo, TEST_REL), '// SP-A-1 SP-A-2\n')
  const out = (owner, ...rest) => path.join(state, 'out', owner, ...rest)
  const putGoal = (version, crit = criteria, ok = true) => {
    putJson(out('goal', 'goal.json'), goalContract(version, crit))
    putJson(out('goal', 'status.json'), status(COMPLETE, ok ? { verified_goal_version: version } : {}))
  }
  putGoal(goalVersion, criteria, verified)

  const w = {
    root, repo, state, out, putGoal, run: 1,
    // LLM の呼び出しに渡した層ごとの表記（段#周#手 → { 層: [表記] }）。記録の path に使う。
    targets: new Map(),
    expand({ playbook = 'create', skips = DEFAULT_SKIPS, spec = true, test: withTest = true, extra = [] } = {}) {
      const argv = ['expand', '--state', state, '--playbook', playbook, '--repo', repo]
      if (spec) argv.push('--spec', path.join(repo, SPEC_REL))
      for (const [s, r] of skips) argv.push('--skip', `${s}=${r}`)
      argv.push('--check', '["node","-v"]')
      if (withTest) argv.push('--test', '["node","--test"]')
      argv.push(...extra)
      return loomMain(argv)
    },
    step: () => loomMain(['step', '--state', state]),
    runFile: (n = w.run) => out('loom', `run-${n}.json`),
    runDoc: (n = w.run) => readJson(w.runFile(n)),
    todoFile: (n = w.run) => out('loom', `todo-${n}.json`),
    todo: () => readTodo(state),
    item: (stage) => (readTodo(state).items.find((x) => x.stage === stage) || null),
    callItem(id) {
      const c = w.runDoc().calls.find((x) => x.id === id)
      assert.ok(c, `LOOM_RUN.calls に ${id} が無い`)
      return c
    },
    testDesign: () => testDesign(sha16(readFileSync(path.join(repo, SPEC_REL)))),
    recordFile: (stage, owner, { run, entry, round, hand, check }) => out(owner, 'stages', stage, `findings-${run}-${entry}-${round}-${hand}-${check}.json`),
    // 記録を書く。findings の項は { layer, severity, claim?, path?, quote? }。
    writeRecord(call, item, findings, { method = item.part === 'machine' ? 'machine' : 'llm', callId = call.id } = {}) {
      const check = item.part === 'record' ? 'llm' : item.check
      const owner = OWNER_OF_CHECK[check]
      const tg = w.targets.get(`${call.stage}#${item.round}#${item.hand}`) || {}
      const data = {
        schema: 1, run: w.run, entry: item.entry, round: item.round, hand: item.hand, check, method, call: callId,
        findings: findings.map((f, i) => ({
          id: `F${i + 1}`, layer: f.layer, severity: f.severity, claim: f.claim || `${f.layer} の欠陥 ${i + 1}`,
          path: method === 'machine' ? (f.path ?? null) : (f.path || (tg[f.layer] || [])[0] || DEFAULT_TARGET[f.layer]),
          quote: method === 'machine' ? (f.quote ?? '') : (f.quote || '引用文'),
        })),
      }
      putJson(w.recordFile(call.stage, owner, { run: w.run, entry: item.entry, round: item.round, hand: item.hand, check }), data)
      return data
    },
    // 返った呼び出しを、plan に従って終える。
    complete(call, plan = {}) {
      const item = w.callItem(call.id)
      const stopped = plan.stopped ? plan.stopped(item, call) : COMPLETE
      const extra = stopped && stopped.stop === 'needs_input' ? { questions: [QUESTION] } : {}
      if (plan.before) plan.before(item, call)
      if (item.part === 'design' || item.part === 'generate') {
        if (call.stage === 'test') {
          if (!existsSync(out('test', 'test-design.json'))) putJson(out('test', 'test-design.json'), w.testDesign())
          const td = readJson(out('test', 'test-design.json'))
          putJson(out('test', 'status.json'), status(stopped, {
            ...extra,
            loom_call: call.id,
            design_version: td.version,
            units: td.files.map((f) => ({ id: f.id, design_hash: sha16(canon(f)), tests_for: sha16(canon(f)), tests_hash: [{ path: f.path, hash: sha16(readFileSync(path.join(repo, f.path))) }], rounds: 0 })),
          }))
        } else if (item.part === 'design') {
          if (!existsSync(out('design', 'design.json'))) putJson(out('design', 'design.json'), designContract(out('design', 'docs')))
          putJson(out('design', 'status.json'), status(stopped, { ...extra, loom_call: call.id }))
        } else {
          putJson(out('implement', 'status.json'), status(stopped, {
            ...extra,
            loom_call: call.id,
            design_version: 'dv1',
            units: [{ id: 'U1', design_hash: 'dh1', impl_for: 'dh1', impl_hash: [{ path: IMPL_REL, hash: sha16(readFileSync(path.join(repo, IMPL_REL))) }], rounds: 0 }],
          }))
        }
      } else if (item.part === 'llm') {
        const tg = {}
        for (const v of argValues(call.args, '--layer-target')) {
          const i = v.indexOf('=')
          const layer = v.slice(0, i)
          ;(tg[layer] = tg[layer] || []).push(v.slice(i + 1))
        }
        w.targets.set(`${call.stage}#${item.round}#${item.hand}`, tg)
        const phase = argValues(call.args, '--phase')[0] || `${call.stage}-h${item.hand}`
        const confirmed = plan.audit ? plan.audit(item, call) : []
        putJson(out('audit', `status-${phase}.json`), auditStatus(phase, 'gv1', confirmed, stopped, call.id))
      } else if (item.part === 'repro') {
        putJson(out('verify', 'status.json'), verifyStatus(stopped, call.id, plan.repro ? plan.repro(item, call) : []))
      } else {
        w.writeRecord(call, item, plan.findings ? plan.findings(item, call) : [])
      }
    },
    // until(出力) が真になるか、call 以外が返るまで、step と complete を繰り返す。返り値の seen は返った call の列。
    drive(plan = {}, until = () => false, max = 60) {
      const seen = []
      for (let i = 0; i < max; i++) {
        const r = w.step()
        if (r.code !== 0 || !r.output || r.output.action !== 'call') return { r, out: r.output, seen }
        if (until(r.output)) return { r, out: r.output, seen }
        seen.push(r.output)
        w.complete(r.output, plan)
      }
      throw new Error(`${max} 回の step で終わらない`)
    },
  }
  return w
}

// 指摘を、(段, 周, 手, 部分 or check) を鍵にした表から引く plan。
function findingsPlan(table) {
  return {
    findings(item, call) {
      const tag = item.part === 'record' ? 'llm' : item.check
      return table[`${call.stage}#${item.round}#${item.hand}#${tag}`] || []
    },
  }
}
const at = (pred) => (o) => pred(o)
const atStage = (stage, round = 1, hand = 1) => at((o) => o.stage === stage && o.round === round && o.hand === hand)

function started(t, opts = {}) {
  const w = world(t, opts.world)
  const e = w.expand(opts.expand)
  assert.equal(e.code, 0, JSON.stringify(e.output))
  return w
}
function assertEnd(w, kind, reason) {
  const end = w.runDoc().end
  assert.ok(end, 'LOOM_RUN.end が書かれる')
  assert.equal(end.kind, kind)
  if (reason !== undefined) assert.equal(end.reason, reason)
}
function assertReturn(out, kind, reason) {
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'return')
  assert.equal(out.kind, kind)
  assert.equal(out.reason, reason)
  assert.ok(Array.isArray(out.findings), 'findings は開いている指摘の配列')
  assert.ok(Array.isArray(out.disclosures), 'disclosures は文の配列')
}
// 拒んだこと（終了コード 2）。コマンドが無いことによる 2 と区別するため、未知のコマンドの拒否を除く。
function assertRefused(r) {
  assert.equal(r.code, 2, JSON.stringify(r.output))
  assert.doesNotMatch(String(r.output && r.output.error), /未知のコマンド/, 'expand が在って拒む')
}
const loomFiles = (w) => (existsSync(w.out('loom')) ? readdirSync(w.out('loom')).filter((f) => /^(run|todo)-\d+\.json$/.test(f)).sort() : [])

// test の段の部分の順（手の表）。
const TEST_TABLE = [
  ['test', 1, 1, 'design', 'test'],
  ['test', 1, 2, 'machine', 'test'],
  ['test', 1, 2, 'llm', 'audit'],
  ['test', 1, 2, 'record', 'audit'],
  ['test', 1, 3, 'generate', 'test'],
  ['test', 1, 4, 'machine', 'verify'],
  ['test', 1, 4, 'machine', 'test'],
  ['test', 1, 4, 'llm', 'audit'],
  ['test', 1, 4, 'record', 'audit'],
]
const IMPL_TABLE = [
  ['impl', 1, 1, 'design', 'design'],
  ['impl', 1, 2, 'machine', 'design'],
  ['impl', 1, 2, 'llm', 'audit'],
  ['impl', 1, 2, 'record', 'audit'],
  ['impl', 1, 3, 'generate', 'implement'],
  ['impl', 1, 4, 'machine', 'verify'],
  ['impl', 1, 4, 'llm', 'audit'],
  ['impl', 1, 4, 'record', 'audit'],
]

// ================ 完了の確認の 4 項目 ================

test('K1a テストが合格してから実装へ（正例）: test の手 4 の記録（before・ids・llm）が全て指摘 0 なら、step が impl の周 1 の手 1（design init --stage impl）を返す', (t) => {
  const w = started(t)
  const { out, seen } = w.drive({}, atStage('impl'))
  assert.deepEqual(seen.map(shape), TEST_TABLE, 'test の段の部分は手の表の順に返る')
  assert.deepEqual(seen.filter((o) => o.part === 'machine').map((o) => w.callItem(o.id).check), ['cases', 'before', 'ids'], '機械の部分の check')
  assert.deepEqual(shape(out), ['impl', 1, 1, 'design', 'design'])
  assert.equal(out.command, 'init')
  assert.ok(hasPair(out.args, '--stage', 'impl'), JSON.stringify(out.args))
  assert.ok(hasPair(out.args, '--loom-call', out.id))
  assert.equal(w.item('test').state, 'passed')
  assert.equal(w.item('impl').state, 'in_progress', '入りの周 1 の手 1 を返す時に in_progress')
})

test('K1b テストが合格してから実装へ（負例）: test の手 4 の before に block があれば、impl を返さず test の周 2 の手 1 を返す。周 1 の手 4 の ids は返り、LLM は返らない', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#4#before': [{ layer: 'test', severity: 'block', claim: 'case のファイルが実装の前に通った' }] })
  const { out, seen } = w.drive(plan, atStage('test', 2, 1))
  assert.deepEqual(shape(out), ['test', 2, 1, 'design', 'test'])
  assert.equal(out.command, 'restart')
  assert.ok(hasPair(out.args, '--step', 'plan') && hasPair(out.args, '--stage', 'test'), JSON.stringify(out.args))
  const h4 = seen.filter((o) => o.round === 1 && o.hand === 4)
  assert.deepEqual(h4.map((o) => o.part), ['machine', 'machine'], '機械の部分は全て流し、LLM・記録は返さない')
  assert.deepEqual(h4.map((o) => w.callItem(o.id).check), ['before', 'ids'])
  assert.ok(!seen.some((o) => o.stage === 'impl'), 'impl を返さない')
  assert.notEqual(w.item('test').state, 'passed')
})

test('K2a 指摘を設計へ戻す（正例）: 手 2 の LLM の記録に層 test の high があれば、周 2 の手 1（test restart --step plan --stage test）を返し、手 3 を返さない。test の開いている指摘にその鍵が入る', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'test', severity: 'high', claim: 'ケースが SP-A-2 の終了状態を確かめない' }] })
  const { out, seen } = w.drive(plan, atStage('test', 2, 1))
  assert.deepEqual(shape(out), ['test', 2, 1, 'design', 'test'])
  assert.ok(hasPair(out.args, '--step', 'plan') && hasPair(out.args, '--stage', 'test'), JSON.stringify(out.args))
  assert.ok(!seen.some((o) => o.hand === 3), '設計に欠陥のある周では生成の手を返さない')
  const keys = openFindings(readTodo(w.state), readFindings(w.state), 'test').map((f) => f.key)
  assert.deepEqual(keys, ['test/findings-1-1-1-2-llm#F1'])
})

test('K2b 指摘を設計へ戻す（負例）: 周 2 の手 2 の指摘が今の段の層の medium だけなら、設計へ戻さずに手 3（test generate）を返す', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const plan = findingsPlan({
    'test#1#2#llm': [{ layer: 'test', severity: 'high', claim: '周 1 の重い指摘' }],
    'test#2#2#llm': [{ layer: 'test', severity: 'medium', claim: '周 2 の軽い指摘' }],
  })
  const { out, seen } = w.drive(plan, atStage('test', 2, 3))
  assert.deepEqual(shape(out), ['test', 2, 3, 'generate', 'test'])
  assert.ok(hasPair(out.args, '--step', 'write'), JSON.stringify(out.args))
  assert.ok(!seen.some((o) => o.round === 3), '周 3 を返さない')
})

test('K2c 指摘を設計へ戻す（負例・渡していない層）: test の段の LLM の記録に、対象を渡していない層 impl の指摘があれば、持ち越さずに終わる返し 2（bad_record）', (t) => {
  const w = started(t)
  const { out: llm } = w.drive({}, at((o) => o.stage === 'test' && o.part === 'llm'))
  assert.deepEqual(argValues(llm.args, '--layer-target').filter((v) => v.startsWith('impl=')), [], 'test の段の LLM に impl の対象を渡さない')
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'impl', severity: 'high', claim: '実装が入力 0 を扱わない', path: IMPL_REL }] })
  w.complete(llm, plan)
  const { out } = w.drive(plan)
  assertReturn(out, 'limit', 'bad_record')
  assertEnd(w, 'limit', 'bad_record')
})

test('K3a 2 周目で返す（正例）: 周 2 の手 4 に block があれば stop: return・reason: round_limit になり end が書かれる。次の expand が run-2 を書ける', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const blk = [{ layer: 'test', severity: 'block', claim: '実装の前の結果を読めない' }]
  const { out } = w.drive(findingsPlan({ 'test#1#4#before': blk, 'test#2#4#before': blk }))
  assertReturn(out, 'limit', 'round_limit')
  assert.ok(out.findings.length >= 1)
  assertEnd(w, 'limit', 'round_limit')
  const e2 = w.expand({ skips: [...DEFAULT_SKIPS, SKIP_IMPL] })
  assert.equal(e2.code, 0, JSON.stringify(e2.output))
  assert.ok(existsSync(w.runFile(2)), 'run-2.json')
  assert.ok(existsSync(w.todoFile(2)), 'todo-2.json')
})

test('K3b 2 周目で返す（負例・軽い指摘）: 周 2 の指摘が medium だけなら返さずに合格し、disclosures に載る', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const plan = findingsPlan({
    'test#1#4#llm': [{ layer: 'test', severity: 'high', claim: '周 1 の重い指摘' }],
    'test#2#4#llm': [{ layer: 'test', severity: 'medium', claim: 'ケースの条件の書き方が曖昧' }],
  })
  const { out } = w.drive(plan)
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'complete')
  assert.equal(w.item('test').state, 'passed')
  assert.ok(out.disclosures.some((d) => String(d).includes('ケースの条件の書き方が曖昧')), JSON.stringify(out.disclosures))
  assertEnd(w, 'complete')
})

test('K3c 2 周目で返す（負例・周 1）: 周 1 の指摘が low だけでも合格にせず、周 2 の手 1 へ進む', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const plan = findingsPlan({ 'test#1#4#llm': [{ layer: 'test', severity: 'low', claim: '表現の欠陥' }] })
  const { out } = w.drive(plan, atStage('test', 2, 1))
  assert.deepEqual(shape(out), ['test', 2, 1, 'design', 'test'])
  assert.notEqual(w.item('test').state, 'passed')
})

test('K4a 外す段（正例）: goal の基準が none だけなら、test・impl を外した todo も T3 を通り、expand が書く', (t) => {
  const w = world(t)
  const e = w.expand({ skips: [...DEFAULT_SKIPS, ['test', '要らない'], ['impl', '要らない']], test: false })
  assert.equal(e.code, 0, JSON.stringify(e.output))
  assert.deepEqual(loomFiles(w), ['run-1.json', 'todo-1.json'])
  assert.deepEqual(w.todo().items.map((x) => [x.stage, x.state, x.reason]), [
    ['prd', 'skipped', '既存の仕様を使う'], ['spec', 'skipped', '既存の仕様を使う'], ['test', 'skipped', '要らない'], ['impl', 'skipped', '要らない'],
  ])
})

const problemText = (r) => JSON.stringify(r.output && r.output.problems)
const T3_CASES = [
  ['repro の基準があるのに test を外す', [CRITERIA.repro], [['test', '要らない']], { test: false }],
  ['invariant の基準があるのに impl を外す', [CRITERIA.invariant], [['impl', '要らない']], {}],
  ['numeric の基準があるのに test・impl を外す', [CRITERIA.numeric], [['test', '要らない'], ['impl', '要らない']], { test: false }],
]
for (const [what, criteria, skips, opts] of T3_CASES) {
  test(`K4b 外す段（負例・${what}）: expand が終了コード 2 で T3 を返し、run・todo のどちらも書かない`, (t) => {
    const w = world(t, { criteria })
    const r = w.expand({ skips: [...DEFAULT_SKIPS, ...skips], ...opts })
    assertRefused(r)
    assert.match(problemText(r), /T3/)
    assert.deepEqual(loomFiles(w), [])
  })
}

test('K4c 外す段（負例・T2）: --spec 無しで prd・spec を外すと T2 で拒み、どちらのファイルも書かない', (t) => {
  const w = world(t)
  const r = w.expand({ spec: false })
  assertRefused(r)
  assert.match(problemText(r), /T2/)
  assert.deepEqual(loomFiles(w), [])
})

test('K4d 外す段（負例・全ての問題）: --spec 無しで prd・spec を外し、repro の基準で test も外すと、T2 と T3 の両方を返す', (t) => {
  const w = world(t, { criteria: [CRITERIA.repro] })
  const r = w.expand({ spec: false, skips: [...DEFAULT_SKIPS, ['test', '要らない']], test: false })
  assertRefused(r)
  assert.match(problemText(r), /T2/)
  assert.match(problemText(r), /T3/)
})

// ================ ほかに確かめること ================

test('O1 部分の終わり（前の id の記録だけ）: 前の呼び出しの id の記録しか無ければ、同じ call を返す', (t) => {
  const w = started(t)
  const { out: cases } = w.drive({}, at((o) => o.part === 'machine'))
  const item = w.callItem(cases.id)
  const prev = w.runDoc().calls.filter((c) => c.id !== cases.id).at(-1)
  w.writeRecord(cases, item, [], { callId: prev.id })
  const again = w.step()
  assert.equal(again.output.action, 'call')
  assert.equal(again.output.id, cases.id, '同じ call')
})

test('O2 部分の終わり（前の id の status だけ）: 子の status が complete でも loom_call が前の id なら、同じ call を返す', (t) => {
  const w = started(t)
  const { out: gen } = w.drive({}, at((o) => o.part === 'generate'))
  // 手 1 の設計の呼び出しが書いた status（loom_call は前の id）が残ったまま step する。
  const again = w.step()
  assert.equal(again.output.id, gen.id)
  assert.deepEqual(shape(again.output), shape(gen))
})

test('O3 部分の終わり（今の id の記録）: 今の呼び出しの id の記録が在れば、次の部分へ進む', (t) => {
  const w = started(t)
  const { out: cases } = w.drive({}, at((o) => o.part === 'machine'))
  w.complete(cases)
  const next = w.step().output
  assert.notEqual(next.id, cases.id)
  assert.deepEqual(shape(next), ['test', 1, 2, 'llm', 'audit'])
})

test('O4 呼び直し: impl の手 4 の後に implKey が変わると、手 4 を新しい id で初めから返し直し、周は進めず、記録を置き換える', (t) => {
  const w = started(t)
  const { out: rec } = w.drive({}, at((o) => o.stage === 'impl' && o.hand === 4 && o.part === 'record'))
  const firstFull = w.runDoc().calls.find((c) => c.stage === 'impl' && c.hand === 4 && c.check === 'full')
  w.complete(rec)
  putFile(path.join(w.repo, IMPL_REL), 'export const f = (x) => x + 0\n')
  const again = w.step().output
  assert.deepEqual(shape(again), ['impl', 1, 4, 'machine', 'verify'])
  assert.notEqual(again.id, firstFull.id, '新しい id')
  assert.equal(w.callItem(again.id).check, 'full')
  assert.equal(w.callItem(again.id).round, 1, '周は進めない')
  // 記録の置き換え（同じ鍵の書き直し）は ledger の writeFindings のテスト（findings-p2.test.mjs の W5）が確かめる。
})

test('O4b 呼び直し（test の手 4）: 手 4 の後にテストのファイルが変わると、手 4 を新しい id で初めから返し直す', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const { out: rec } = w.drive({}, at((o) => o.hand === 4 && o.part === 'record'))
  w.complete(rec)
  putFile(path.join(w.repo, TEST_REL), '// SP-A-1 SP-A-2 書き換えた\n')
  const again = w.step().output
  assert.deepEqual(shape(again), ['test', 1, 4, 'machine', 'verify'])
  assert.equal(w.callItem(again.id).check, 'before')
})

test('O5 枠の変化: 同じ（段・入り）の後の周で枠が変わると、差し替えずに終わる返し 2（frame_changed）で end を書く', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'test', severity: 'high' }] })
  w.drive(plan, atStage('test', 2, 1))
  const doc = w.runDoc()
  assert.ok(doc.frames && doc.frames['test#1'], '段に入った時に frames["test#1"] を書く')
  // 書いた枠を、今の driver が作り直す枠と違う値にする（枠が変わったのと同じ）。
  const tampered = { ...doc.frames['test#1'], sig: 'changed-frame-sig', checks: ['other'] }
  doc.frames['test#1'] = tampered
  putJson(w.runFile(), doc)
  const r = w.step()
  assertReturn(r.output, 'limit', 'frame_changed')
  assertEnd(w, 'limit', 'frame_changed')
  assert.deepEqual(w.runDoc().frames['test#1'], tampered, '差し替えない（書いてあった値のまま）')
})

test('O6 goal の版の変化: goal の契約の version が goal_version と違えば、終わる返し 2（goal_changed）で end を書く', (t) => {
  const w = started(t)
  w.drive({}, at((o) => o.part === 'machine'))
  assert.equal(w.runDoc().goal_version, 'gv1')
  w.putGoal('gv2')
  const r = w.step()
  assertReturn(r.output, 'limit', 'goal_changed')
  assertEnd(w, 'limit', 'goal_changed')
})

test('O7 仕様の指紋の変化: refs の仕様の中身が変わると、終わる返し 2（ref_changed）で end を書く', (t) => {
  const w = started(t)
  const refs = w.runDoc().refs
  assert.deepEqual(refs, [{ layer: 'spec', path: SPEC_REL, hash: sha16(SPEC_TEXT) }], 'refs は repo からの相対 path と中身の sha の 16 桁')
  w.drive({}, at((o) => o.part === 'machine'))
  putFile(path.join(w.repo, SPEC_REL), `${SPEC_TEXT}- SP-A-3: 足した。\n`)
  const r = w.step()
  assertReturn(r.output, 'limit', 'ref_changed')
  assertEnd(w, 'limit', 'ref_changed')
})

test('O8 子の止まり（needs_input）: end を書かず答えて続く問いで中継し、答えた後の step が同じ呼び出しを続ける', (t) => {
  const w = started(t)
  const first = w.step().output
  assert.deepEqual(shape(first), ['test', 1, 1, 'design', 'test'])
  w.complete(first, { stopped: () => ({ stop: 'needs_input', reasons: ['価値の問い'] }) })
  const q = w.step().output
  assert.equal(q.action, 'stop')
  assert.equal(q.stop, 'needs_input')
  assert.equal(q.halted_skill, 'test')
  assert.deepEqual(q.questions.map((x) => x.id), ['Q1'])
  assert.ok(Array.isArray(q.disclosures))
  assert.equal(w.runDoc().end, null, 'end を書かない')
  // 利用者が子の CLI で答え、子が同じ呼び出しのまま動き出した。
  w.complete(first, { stopped: () => null })
  const cont = w.step().output
  assert.equal(cont.action, 'call')
  assert.equal(cont.id, first.id, '同じ呼び出しを続ける')
  w.complete(first)
  assert.deepEqual(shape(w.step().output), ['test', 1, 2, 'machine', 'test'])
})

for (const [stop, reason] of [['limit', 'child_limit'], ['blocked', 'child_blocked']]) {
  test(`O9 子の止まり（${stop}）: 終わる返し 2（${reason}）で end を書く`, (t) => {
    const w = started(t)
    const first = w.step().output
    w.complete(first, { stopped: () => ({ stop, reasons: [stop] }) })
    const r = w.step()
    assertReturn(r.output, 'limit', reason)
    assertEnd(w, 'limit', reason)
  })
}

test('O10 記録の path: LLM の記録の path が、その層に渡した表記の集合に無ければ、終わる返し 2（bad_record）', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'test', severity: 'high', path: 'not/passed.md' }] })
  const { out } = w.drive(plan)
  assertReturn(out, 'limit', 'bad_record')
  assertEnd(w, 'limit', 'bad_record')
})

test('O10b 記録の path（正例）: LLM の記録の path が渡した表記のどれかなら bad_record にしない（周 2 の手 2 の層 test の medium を contract:TEST_DESIGN に置くと、手 3 へ進む）', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const { out: llm } = w.drive({}, at((o) => o.part === 'llm'))
  const tg = argValues(llm.args, '--layer-target')
  assert.ok(tg.includes('test=contract:TEST_DESIGN'), JSON.stringify(llm.args))
  assert.ok(tg.includes(`spec=${SPEC_REL}`), JSON.stringify(llm.args))
  assert.ok(tg.includes('goal=contract:GOAL'), JSON.stringify(llm.args))
  assert.ok(hasPair(llm.args, '--phase', 'test-h2'))
  const plan = findingsPlan({
    'test#1#2#llm': [{ layer: 'test', severity: 'high', claim: '周 1 の重い指摘', path: 'contract:TEST_DESIGN' }],
    'test#2#2#llm': [{ layer: 'test', severity: 'medium', claim: '周 2 の軽い指摘', path: 'contract:TEST_DESIGN' }],
  })
  w.complete(llm, plan)
  const { out } = w.drive(plan, atStage('test', 2, 3))
  assert.equal(out.action, 'call', JSON.stringify(out))
  assert.deepEqual(shape(out), ['test', 2, 3, 'generate', 'test'])
})

// impl の手 4 の LLM まで進める（test の段は指摘 0 で合格させる）。
function toImplH4Llm(t, plan = {}) {
  const w = started(t)
  const { out } = w.drive(plan, at((o) => o.stage === 'impl' && o.hand === 4 && o.part === 'llm'))
  return { w, llm: out }
}

test('O11 再現（needsRepro が空でない）: impl の手 4 の LLM の status に、根拠の段 4 未満で再現の結果が無い振る舞いの指摘があれば、再現の部分を返す', (t) => {
  const { w, llm } = toImplH4Llm(t)
  w.complete(llm, { audit: () => [auditFinding({ evidence_level: 2 })] })
  const r = w.step().output
  assert.deepEqual(shape(r), ['impl', 1, 4, 'repro', 'verify'])
  assert.equal(r.command, 'repro')
  assert.ok(hasPair(r.args, '--phase', 'impl-h4') && hasPair(r.args, '--loom-call', r.id), JSON.stringify(r.args))
})

test('O11b 再現（needsRepro が空）: 振る舞いの指摘が根拠の段 4 以上なら再現を返さず、記録の部分へ進む', (t) => {
  const { w, llm } = toImplH4Llm(t)
  w.complete(llm, { audit: () => [auditFinding({ evidence_level: 4 })] })
  assert.deepEqual(shape(w.step().output), ['impl', 1, 4, 'record', 'audit'])
})

test('O11c 再現は 1 つの手に 1 回: 再現の部分が complete した後に needsRepro が残っても、再現を返し直さず記録の部分へ進み、残りは記録に入らず disclosures に載る', (t) => {
  const { w, llm } = toImplH4Llm(t)
  const audit = () => [auditFinding({ id: 'F1', claim: '再現しなかった主張', evidence_level: 2 }), auditFinding({ id: 'F2', claim: '再現を流せなかった欠陥', evidence_level: 2 })]
  w.complete(llm, { audit })
  const r1 = w.step().output
  assert.equal(r1.part, 'repro')
  // verify は F1 だけを流せた（F2 は needsRepro に残る）。
  w.complete(r1, { repro: () => [reproRow('F1', 'not_reproduced')] })
  const r2 = w.step().output
  assert.deepEqual(shape(r2), ['impl', 1, 4, 'record', 'audit'], '再現を返し直さない')
  // audit record が書く記録は required だけ（ここでは 0 件）。needsRepro に残った F2 は入れない。
  w.complete(r2)
  const { out } = w.drive({})
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'complete')
  assert.ok(out.disclosures.some((d) => String(d).includes('再現を流せなかった欠陥')), JSON.stringify(out.disclosures))
  assert.equal(w.runDoc().calls.filter((c) => c.part === 'repro').length, 1, '再現の呼び出しは run の中で 1 つ')
})

test('O12 再現（not_reproduced）: 再現で解消した指摘は記録に入らず、disclosures に載る', (t) => {
  const { w, llm } = toImplH4Llm(t)
  w.complete(llm, { audit: () => [auditFinding({ id: 'F1', claim: '入力 0 で落ちるという主張', evidence_level: 2 })] })
  const rep = w.step().output
  assert.equal(rep.part, 'repro')
  w.complete(rep, { repro: () => [reproRow('F1', 'not_reproduced')] })
  const { out } = w.drive({})
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'complete')
  assert.ok(out.disclosures.some((d) => String(d).includes('入力 0 で落ちるという主張')), JSON.stringify(out.disclosures))
  const llmRecords = readFindings(w.state).filter((r) => r.stage === 'impl' && r.data.check === 'llm' && r.data.hand === 4)
  assert.deepEqual(llmRecords.flatMap((r) => r.data.findings), [])
})

test('O13 goal の層: 周の指摘に層 goal があれば、終わる返し 1（kind: goal・reason: goal_layer）で end を書く', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'goal', severity: 'high', claim: 'goal の基準が仕様と矛盾する', path: 'contract:GOAL' }] })
  const { out } = w.drive(plan)
  assertReturn(out, 'goal', 'goal_layer')
  assertEnd(w, 'goal', 'goal_layer')
})

// test の段の LLM には impl の対象を渡さないので（K2c）、外した段が持ち主の指摘は、渡した上流の層（spec）で出す。
test('O14 revive: 外した段が持ち主の指摘が出ると、その周の後、その段が pending に戻り reason が消える（返して終わる周でも戻す）', (t) => {
  const w = started(t)
  assert.equal(w.item('spec').state, 'skipped')
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'spec', severity: 'high', claim: '仕様の欠陥', path: SPEC_REL }] })
  const { out } = w.drive(plan)
  assertReturn(out, 'limit', 'upstream')
  const spec = w.todo().items.find((x) => x.stage === 'spec')
  assert.equal(spec.state, 'pending')
  assert.ok(!Object.hasOwn(spec, 'reason'), 'reason を消す')
  assert.equal(w.item('prd').state, 'skipped', '持ち主の指摘の無い外した段は戻さない')
})

test('O15 reorder（P3 までの暫定）: impl の周に層 test の指摘が出ると、upstream で end を書き、reorders を書かない', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'impl#1#2#llm': [{ layer: 'test', severity: 'high', claim: 'テストが仕様と食い違う', path: 'contract:TEST_DESIGN' }] })
  const { out } = w.drive(plan)
  assertReturn(out, 'limit', 'upstream')
  assert.ok(Object.hasOwn(out, 'from') || JSON.stringify(out).includes('"from"'), 'from を返り値に載せる')
  assert.ok(JSON.stringify(out).includes('impl/findings-1-1-1-2-llm#F1'), 'cause を返り値に載せる')
  assertEnd(w, 'limit', 'upstream')
  assert.deepEqual(w.todo().reorders, [])
})

test('O16 書く順（expand の途中で落ちる）: LOOM_RUN があって同じ番号の todo が無ければ、次の expand が同じ番号で両方を書き直す', (t) => {
  const w = started(t)
  unlinkSync(w.todoFile(1))
  const r = w.expand()
  assert.equal(r.code, 0, JSON.stringify(r.output))
  assert.deepEqual(loomFiles(w), ['run-1.json', 'todo-1.json'])
})

test('O17 書く順（周の後の途中で落ちる）: todo を書いて LOOM_RUN を書く前に落ちても、次の step が同じ値を書き直す', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#2#llm': [{ layer: 'test', severity: 'high' }] })
  const { out: rec } = w.drive(plan, at((o) => o.part === 'record'))
  w.complete(rec, plan)
  const runBefore = readFileSync(w.runFile())
  const r1 = w.step().output
  const todoAfter = readFileSync(w.todoFile())
  // LOOM_RUN だけ前の値に戻す（todo は書いた後）。
  writeFileSync(w.runFile(), runBefore)
  const r2 = w.step().output
  assert.deepEqual([r2.action, r2.id, ...shape(r2)], [r1.action, r1.id, ...shape(r1)])
  assert.deepEqual(readFileSync(w.todoFile()), todoAfter)
})

test('O18 機械が先（手 2）: 手 2 の機械の記録に指摘があれば、その手の LLM・記録を返さずに周を終える', (t) => {
  const w = started(t)
  const plan = findingsPlan({ 'test#1#2#cases': [{ layer: 'test', severity: 'block', claim: 'SP-A-2 がどのケースの covers にも無い' }] })
  const { out, seen } = w.drive(plan, atStage('test', 2, 1))
  assert.deepEqual(shape(out), ['test', 2, 1, 'design', 'test'])
  assert.ok(!seen.some((o) => o.round === 1 && o.hand === 2 && o.part !== 'machine'), '周 1 の手 2 で LLM・記録を返さない')
})

test('O19 goal を照らし直さない: run の中で goal の照合を呼ばず、goal の status が照合済みでなくなっても止めず、disclosures に毎回載せる', (t) => {
  const w = started(t)
  const { seen } = w.drive({}, at((o) => o.hand === 3))
  assert.ok(!seen.some((o) => o.skill === 'goal'), 'goal のスキルを返さない')
  assert.ok(!seen.some((o) => Object.hasOwn(o, 'pre_check')), 'pre_check を持たない')
  // 契約は同じ版のまま、status だけ未照合にする（照らし直すなら止まる）。
  putJson(w.out('goal', 'status.json'), status(COMPLETE))
  const r = w.step().output
  assert.equal(r.action, 'call', JSON.stringify(r))
  assert.equal(r.hand, 3)
  w.complete(r, { stopped: () => ({ stop: 'blocked', reasons: ['止めて開示を見る'] }) })
  const stop = w.step().output
  assert.equal(stop.action, 'stop')
  assert.ok(stop.disclosures.length >= 1, 'goal の引用元を照らし直していないことの 1 行')
})

test('O20 開示（外した段）: disclosures に外した段と理由が載る', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, ['test', 'テストは要らない'], ['impl', '実装は要らない']], test: false } })
  const out = w.step().output
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'complete')
  for (const reason of ['既存の仕様を使う', 'テストは要らない', '実装は要らない']) assert.ok(out.disclosures.some((d) => String(d).includes(reason)), reason)
  assertEnd(w, 'complete')
})

const SKIP_REASONS = [['prd', '要求は書き起こし済み'], ['spec', '仕様は書き起こし済み'], ['impl', '実装はこの run で扱わない']]

test('O20b 外した段の判断ログ: expand が外した段ごとに、kind が skip の行を判断ログへ 1 行書く（readLog で読める）', (t) => {
  const w = started(t, { expand: { skips: SKIP_REASONS } })
  const rows = readLog(w.state).filter((r) => r.skill === 'loom')
  assert.equal(rows.length, SKIP_REASONS.length, JSON.stringify(rows))
  assert.deepEqual(rows.map((r) => r.kind), SKIP_REASONS.map(() => 'skip'), '外した段の行は kind skip（mode には入れない）')
  for (const [stage, reason] of SKIP_REASONS) {
    assert.equal(rows.filter((r) => r.decision.includes(stage) && r.decision.includes(reason)).length, 1, `${stage} の行`)
  }
})

test('O20c 外した段の判断ログ（負例）: 拒んだ expand は判断ログに書かない', (t) => {
  const w = world(t, { criteria: [CRITERIA.repro] })
  assertRefused(w.expand({ skips: [...SKIP_REASONS, ['test', '要らない']], test: false }))
  assert.deepEqual(readLog(w.state).filter((r) => r.skill === 'loom'), [])
})

test('O20d 開示の順: disclosures の先頭は外した段（todo の順）で、開示して合格にした指摘はその後', (t) => {
  const w = started(t, { expand: { skips: SKIP_REASONS } })
  const plan = findingsPlan({
    'test#1#4#llm': [{ layer: 'test', severity: 'high', claim: '周 1 の重い指摘' }],
    'test#2#4#llm': [{ layer: 'test', severity: 'medium', claim: '開示して合格にした軽い指摘' }],
  })
  const { out } = w.drive(plan)
  assert.equal(out.action, 'stop', JSON.stringify(out))
  assert.equal(out.stop, 'complete')
  const d = out.disclosures.map(String)
  SKIP_REASONS.forEach(([stage, reason], i) => {
    assert.ok(d[i] && d[i].includes(stage) && d[i].includes(reason), `disclosures[${i}] は外した段 ${stage}: ${JSON.stringify(d)}`)
  })
  const medium = d.findIndex((x) => x.includes('開示して合格にした軽い指摘'))
  assert.ok(medium >= SKIP_REASONS.length, JSON.stringify(d))
})

test('O20e 開示の順（止まりの返り）: 子の止まりで終わる返しでも disclosures の先頭は外した段', (t) => {
  const w = started(t, { expand: { skips: SKIP_REASONS } })
  const first = w.step().output
  w.complete(first, { stopped: () => ({ stop: 'blocked', reasons: ['止める'] }) })
  const out = w.step().output
  assertReturn(out, 'limit', 'child_blocked')
  SKIP_REASONS.forEach(([stage, reason], i) => assert.ok(String(out.disclosures[i]).includes(reason), `${stage}: ${JSON.stringify(out.disclosures)}`))
})

test('O21 手を持たない段: prd を外さない create では、prd の段に来て終わる返し 2（no_stage）で end を書く', (t) => {
  const w = started(t, { expand: { skips: [] } })
  const r = w.step()
  assertReturn(r.output, 'limit', 'no_stage')
  assertEnd(w, 'limit', 'no_stage')
})

test('O22 黒板の崩れ: 周の前の boardProblems が空でなければ、終わる返し 2（board）で end を書く', (t) => {
  const w = started(t)
  // impl の入りより大きい entry の記録（B1）を置く。
  putJson(w.recordFile('impl', 'audit', { run: 1, entry: 2, round: 1, hand: 4, check: 'llm' }), {
    schema: 1, run: 1, entry: 2, round: 1, hand: 4, check: 'llm', method: 'llm', call: 'c1', findings: [],
  })
  const r = w.step()
  assertReturn(r.output, 'limit', 'board')
  assertEnd(w, 'limit', 'board')
})

test('O23 mode の流れとの両立: mode の台帳があれば expand を拒み、LOOM_RUN があれば mode の init を拒む', (t) => {
  const a = world(t)
  const req = path.join(a.root, 'request.md')
  putFile(req, '値を返す関数を作る\n')
  const goalDoc = path.join(a.root, 'goal.md')
  putFile(goalDoc, 'G1: 値を返す\n')
  assert.equal(loomMain(['init', '--state', a.state, '--mode', 'create', '--repo', a.repo, '--request', req, '--goal', goalDoc]).code, 0)
  assertRefused(a.expand())
  assert.deepEqual(loomFiles(a), [])
  const b = started(t)
  const r = loomMain(['init', '--state', b.state, '--mode', 'create', '--repo', b.repo, '--request', req, '--goal', goalDoc])
  assert.equal(r.code, 2, JSON.stringify(r.output))
})

test('O24 始めてよい黒板: goal が照合済みでなければ、expand を拒み何も書かない', (t) => {
  const w = world(t, { verified: false })
  assertRefused(w.expand())
  assert.deepEqual(loomFiles(w), [])
})

test('O24b 始めてよい黒板: 前の run が end を持たなければ、expand を拒む', (t) => {
  const w = started(t)
  w.step()
  assertRefused(w.expand())
  assert.deepEqual(loomFiles(w), ['run-1.json', 'todo-1.json'])
})

test('O25 入力の固定: test を外さないのに --test が無ければ、expand を拒む', (t) => {
  const w = world(t)
  assertRefused(w.expand({ test: false }))
  assert.deepEqual(loomFiles(w), [])
})

test('O25b 入力の固定: goal に numeric の基準があり impl を外さないのに --measure が無ければ、expand を拒む', (t) => {
  const w = world(t, { criteria: [CRITERIA.numeric] })
  assertRefused(w.expand())
  assert.deepEqual(loomFiles(w), [])
})

test('O25c 入力の固定: --spec が SP- の ID を持たなければ、expand を拒む', (t) => {
  const w = world(t)
  putFile(path.join(w.repo, SPEC_REL), '# 仕様\n\nID が無い。\n')
  assertRefused(w.expand())
  assert.deepEqual(loomFiles(w), [])
})

test('O26 入力の契約: expand が書く LOOM_RUN は repo・goal_version・refs・checks・test を持ち、calls は空、end は null。呼び出しの id は c<連番>', (t) => {
  const w = started(t)
  const doc = w.runDoc()
  assert.equal(doc.schema, 1)
  assert.equal(doc.run, 1)
  assert.equal(doc.repo, w.repo)
  assert.equal(doc.goal_version, 'gv1')
  assert.deepEqual(doc.checks, [['node', '-v']])
  assert.deepEqual(doc.test, ['node', '--test'])
  assert.deepEqual(doc.calls, [])
  assert.equal(doc.end, null)
  const { seen } = w.drive({}, at((o) => o.hand === 3))
  assert.deepEqual(seen.map((o) => o.id), seen.map((_, i) => `c${i + 1}`))
  for (const o of seen) {
    const c = w.callItem(o.id)
    assert.deepEqual([c.stage, c.entry, c.round, c.hand, c.part], [o.stage, 1, o.round, o.hand, o.part])
    assert.ok(Object.hasOwn(c, 'sig'))
    assert.ok(hasPair(o.args, '--loom-call', o.id), JSON.stringify(o.args))
  }
  // 手 1・3 は照らすものが無いので sig は null。手 2 の test は TEST_DESIGN.version。
  assert.equal(w.callItem(seen[0].id).sig, null)
  assert.equal(w.callItem(seen[1].id).sig, w.testDesign().version)
})

test('O26b 呼び出しの id の一意: run-2 の呼び出しの番号は run-1 の calls の最大の続きから振り、前の run の子の status の loom_call と取り違えない', (t) => {
  const w = started(t)
  // run-1: c1（test の設計）を complete で終え、c2 を返した後に goal の版を変えて終える。test の status の loom_call は c1 で残る。
  const c1 = w.step().output
  assert.equal(c1.id, 'c1')
  w.complete(c1)
  assert.equal(w.step().output.id, 'c2')
  w.putGoal('gv2')
  assertReturn(w.step().output, 'limit', 'goal_changed')
  const run1Max = Math.max(...w.runDoc(1).calls.map((c) => Number(c.id.slice(1))))
  assert.equal(readJson(w.out('test', 'status.json')).loom_call, 'c1', '前の run の子の status が残っている')
  // run-2: 最初の呼び出しも test の設計（run-1 の c1 と同じ位置）。
  const e2 = w.expand()
  assert.equal(e2.code, 0, JSON.stringify(e2.output))
  w.run = 2
  const first = w.step().output
  assert.equal(first.action, 'call', JSON.stringify(first))
  assert.deepEqual(shape(first), ['test', 1, 1, 'design', 'test'])
  // 前の run の status（loom_call c1・complete）では、この呼び出しを終えたとしない。
  const again = w.step().output
  assert.equal(again.action, 'call', JSON.stringify(again))
  assert.deepEqual(shape(again), ['test', 1, 1, 'design', 'test'], '前の run の status で手 2 へ進まない')
  assert.equal(again.id, first.id, '同じ呼び出しを返す')
  assert.ok(!w.runDoc(1).calls.some((c) => c.id === first.id), 'run-1 の id と重ならない')
  assert.equal(first.id, `c${run1Max + 1}`, '前の run の最大の次')
})

test('O27 呼び出しの項: driver が LOOM_RUN.calls に書く entry は ledger の stageEntry、round は stageRounds に照らした周の番号', (t) => {
  const w = started(t, { expand: { skips: [...DEFAULT_SKIPS, SKIP_IMPL] } })
  const plan = findingsPlan({ 'test#1#4#llm': [{ layer: 'test', severity: 'high' }] })
  const { out } = w.drive(plan, atStage('test', 2, 1))
  const c = w.callItem(out.id)
  assert.equal(c.entry, stageEntry(readTodo(w.state), 'test'))
  assert.equal(c.round, stageRounds(readTodo(w.state), readFindings(w.state), 'test') + 1, '周 1 の記録の後の新しい周')
})

// implKey は ledger の 1 つの関数で作る（設計「子の入力の前提」の implKey の置き場）。値の一致では示せないので、写しが無いことを静的に照らす。
test('O28 implKey の置き場: verify は implKeyOf を定義せず、verify と loom の scripts は ledger の api から implKey を import する', () => {
  const ROOT = path.resolve(import.meta.dirname, '..')
  const scripts = (skill) => readdirSync(path.join(ROOT, 'plugins', 'loom', 'skills', skill, 'scripts')).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && f !== 'test-harness.mjs')
  const text = (skill) => scripts(skill).map((f) => readFileSync(path.join(ROOT, 'plugins', 'loom', 'skills', skill, 'scripts', f), 'utf8')).join('\n')
  const importsImplKey = (src) => /import\s*\{[^}]*\bimplKey\b[^}]*\}\s*from\s*'\.\.\/\.\.\/ledger\/scripts\/api\.mjs'/.test(src)
  assert.doesNotMatch(text('verify'), /function\s+implKeyOf\b/)
  assert.ok(importsImplKey(text('verify')), 'verify が implKey を import する')
  assert.ok(importsImplKey(text('loom')), 'loom が implKey を import する')
})

// ledger の共通の部品（設計「子の入力の前提」の共通の部品）は ledger に 1 つずつ置き、子のスキルと driver は写しを持たずに import する。
// 値の一致では写しの有無を示せないので、O28 と同じく静的に照らす。
const SKILLS_DIR = path.resolve(import.meta.dirname, '..', 'plugins', 'loom', 'skills')
const skillScripts = (skill) => readdirSync(path.join(SKILLS_DIR, skill, 'scripts')).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && f !== 'test-harness.mjs')
const skillText = (skill) => skillScripts(skill).map((f) => readFileSync(path.join(SKILLS_DIR, skill, 'scripts', f), 'utf8')).join('\n')
const importsFromApi = (src, name) => new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'\\.\\./\\.\\./ledger/scripts/api\\.mjs'`).test(src)
const CHILDREN = ['test', 'design', 'implement', 'verify', 'audit']

test('O28b 部分の表の置き場: loom は PART_HANDS・PART_METHOD を定義せず、ledger の api から import する', () => {
  const loom = skillText('loom')
  assert.doesNotMatch(loom, /\b(const|let|var)\s+(PART_HANDS|PART_METHOD)\s*=/)
  assert.ok(importsFromApi(loom, 'PART_HANDS'), 'loom が PART_HANDS を import する')
})

test('O28c 呼び出しの id の判定の置き場: 子のスキルと loom は c<数> の形の正規表現を持たない', () => {
  for (const skill of [...CHILDREN, 'loom']) assert.doesNotMatch(skillText(skill), /c\[1-9\]\\d\*/, skill)
})

test('O28d 開いた呼び出しを閉じる処理の置き場: test・design・implement は閉じる処理（call_dropped の出来事）の写しを持たない', () => {
  for (const skill of ['test', 'design', 'implement']) {
    const src = skillText(skill)
    assert.doesNotMatch(src, /function\s+dropPending\b/, skill)
    assert.doesNotMatch(src, /['"]call_dropped['"]/, skill)
  }
})

test('O28e check の骨組みの置き場: test・design の check は ledger の runStagedCheck を import し、writeFindings を直に呼ばない', () => {
  for (const skill of ['test', 'design']) {
    const src = skillText(skill)
    assert.ok(importsFromApi(src, 'runStagedCheck'), `${skill} が runStagedCheck を import する`)
    assert.doesNotMatch(src, /\.writeFindings\(/, skill)
  }
})

test('O28f 契約の照合と本文の置き場: test は contractProblems を、audit は contractText を ledger の api から import し、audit は契約を自分で直列化しない', () => {
  assert.ok(importsFromApi(skillText('test'), 'contractProblems'), 'test が contractProblems を import する')
  const audit = skillText('audit')
  assert.ok(importsFromApi(audit, 'contractText'), 'audit が contractText を import する')
  assert.doesNotMatch(audit, /JSON\.stringify\(data,\s*null,\s*\d\)/, 'contract: の本文を自分で作らない')
})
