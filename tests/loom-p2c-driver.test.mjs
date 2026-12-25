// loom P2c（docs/design/loom-playbook.md「共通の段」の合格を止める指摘・再現・検証の枠、変わるもの 19〜21）の loom の側のテスト。
// 段の data の再現の手、driver が LLM の後に流す再現の位置、再現の鍵、手に載せる audit の phase と枠、報告の follow-up の行を、
// loom の CLI（next・record-hand）と黒板のファイルだけで確かめる。期待値は設計（P2c の最小の実装の設計 §2・§3・§7・§10）から決める。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LAYER_IDS, LOOM_CHECKS, STAGE_IDS, findingsFile, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { STAGE_SPECS, validateStageSpecs } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { putAfter } from './helpers/loom-run.mjs'
import { isComputed, noFindingsFor, putTestDesign } from './helpers/test-design.mjs'

const run = (argv) => loomMain(argv)
const GOAL_TEXT_REL = 'out/goal/goal.json'
const REPRO_STAGES = ['analyze', 'test', 'impl']

// ---------------- fixture（tests/loom-p2-driver.test.mjs と同じ形） ----------------

function setupEnv(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p2c-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo, docs,
    request: path.join(docs, 'request.md'),
    goal: path.join(docs, 'goal.md'),
    spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'),
    implFile: path.join(repo, 'app.mjs'),
    designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(s.implFile, 'export const add = (a, b) => a + b\n')
  writeFileSync(s.designFile, '# Design\nU1 implements SPEC-1\n')
  return s
}

function writeChildContract(stateDir, owner, file, data) {
  const d = path.join(stateDir, 'out', owner)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}

function writeStaged(stateDir, owner, stage, file, data) {
  const d = path.join(stateDir, 'out', owner, 'stages', stage)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}

const goalContract = () => ({
  schema: 1,
  text: '機能 A を実装する',
  version: 'gv1',
  goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
  criteria: [],
  constraints: [],
  decisions: [],
  unmet: [],
  sources: { request: '/req.md', decisions: null, spec: null },
})

function initPlaybook(t) {
  const s = setupEnv(t)
  const r = run([
    'init', '--state', s.state, '--playbook', 'create', '--repo', s.repo,
    '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(s.state, 'goal', 'goal.json', goalContract())
  writeChildContract(s.state, 'goal', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  putTestDesign(s.state)
  const exp = run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存'])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return s
}

const next = (s) => {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  return n.output
}
const viaLoom = (h) => LOOM_CHECKS.includes(h.check)
const isRepro = (h) => h.action === 'hand' && h.subkind === 'machine:repro'
const isLlm = (h) => h.action === 'hand' && h.method === 'llm'

// 1 つの手を確定させる。記録を書かない（noRecord）と、確定だけが残る。LLM と再現の手の記録は書き手（audit・verify）の置き場に直に書く。
function completeHand(s, h, { findings = [], noRecord = false } = {}) {
  const checkHand = h.hand === 2 || h.hand === 4
  if (checkHand && !viaLoom(h) && !noRecord) {
    putAfter(s.state, h, s.repo, [s.implFile, s.testFile])
    const data = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings, ...goalRows(s.state, h) }
    writeStaged(s.state, h.method === 'llm' ? 'audit' : 'verify', h.stage, findingsFile(data), data)
  }
  if (isComputed(h.check)) noFindingsFor(h.check, findings)
  const ff = checkHand && viaLoom(h) && !isComputed(h.check) ? ['--findings-file', writeJson(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`, findings)] : []
  const tf = h.hand === 1 ? [s.designFile] : h.hand === 3 ? [h.stage === 'test' ? s.testFile : s.implFile] : null
  const rec = run([
    'record-hand', '--state', s.state,
    '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
    '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []),
    ...(h.method ? ['--method', h.method] : []),
    ...ff,
    ...(tf ? ['--target-files', JSON.stringify(tf)] : []),
  ])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}
function writeJson(dir, name, data) {
  const p = path.join(dir, name)
  writeFileSync(p, JSON.stringify(data, null, 1))
  return p
}

// pred を満たす手が返るまで、途中の手を指摘 0 件で確定させる。
function driveUntil(s, pred, { max = 40, onHand = null } = {}) {
  for (let i = 0; i < max; i++) {
    const n = next(s)
    if (pred(n)) return n
    assert.equal(n.action, 'hand', `目的の手に届く前に止まった: ${JSON.stringify(n)}`)
    if (onHand) onHand(n)
    completeHand(s, n)
  }
  throw new Error('目的の手に届かない')
}

const dash = (v) => (v === null || v === undefined ? '-' : v)
const expectedReproKey = (h) => `${h.todo_run}:${h.stage}:${h.entry}:${h.round}:4:${dash(h.versions.basis)}:${dash(h.versions.target)}:${dash(h.versions.check)}`

// ---------------- driver-repro-position: 段の data の再現の手（§2） ----------------

test('P2c driver-repro-position(data): 再現の手は analyze・test・impl の手 4 だけが持ち、手 2 には無い', () => {
  for (const stage of STAGE_IDS) {
    const checks = STAGE_SPECS[stage].checks || {}
    assert.equal(checks.hand4 && checks.hand4.repro === true, REPRO_STAGES.includes(stage), `${stage} の hand4.repro`)
    assert.notEqual(checks.hand2 && checks.hand2.repro, true, `${stage} の hand2 に repro がある`)
  }
  assert.deepEqual(validateStageSpecs(STAGE_SPECS), [])
})

const withHand = (stage, hand, extra) => ({
  ...STAGE_SPECS,
  [stage]: { ...STAGE_SPECS[stage], checks: { ...STAGE_SPECS[stage].checks, [hand]: { ...STAGE_SPECS[stage].checks[hand], ...extra } } },
})
for (const [label, specs] of [
  ['手 2 に repro: true', withHand('test', 'hand2', { repro: true })],
  ['手 4 の repro が真偽値でない', withHand('test', 'hand4', { repro: 'yes' })],
  // 再現の手は手 4 の LLM が書く follow-up から指摘を積むので、llm の無い手 4 の repro は必ず blocked になる
  ['llm の無い手 4 に repro: true', withHand('test', 'hand4', { llm: undefined })],
]) {
  test(`P2c driver-repro-position(data): validateStageSpecs は ${label} を拒む`, () => {
    assert.ok(validateStageSpecs(specs).length > 0, `${label} を受けた`)
  })
}

// ---------------- driver-repro-position: driver の再現の位置と missingRecord（§2・§3） ----------------

test('P2c driver-repro-position(CLI): test と impl の手 4 で LLM の後に再現の手が返り、確定して記録が無ければ missingRecord で止まる', (t) => {
  const s = initPlaybook(t)
  const seen = []
  const h = driveUntil(s, isRepro, { onHand: (n) => seen.push(`${n.stage}:h${n.hand}:${n.subkind}`) })
  // 手 2 には再現の手が入らず、手 4 の LLM の直後に来る
  assert.equal(seen.at(-1), 'test:h4:llm:audit')
  assert.ok(!seen.some((x) => x.includes('repro')), JSON.stringify(seen))
  assert.equal(h.stage, 'test')
  assert.equal(h.hand, 4)
  assert.equal(h.method, 'machine')
  assert.equal(h.check, 'repro')
  assert.equal(h.skill, 'verify')
  assert.equal(h.repro_key, expectedReproKey(h))

  // 確定させたが verify の記録が無い → 証拠不足で止まる（指摘 0 件と読まない）
  completeHand(s, h, { noRecord: true })
  const stop = next(s)
  assert.equal(stop.action, 'stop', JSON.stringify(stop))
  assert.equal(stop.stop, 'blocked')
  assert.equal(stop.cause, 'insufficient_evidence')
  assert.equal(stop.check, 'repro')

  // 記録（指摘 0 件）を書けば先へ進み、test が合格して impl へ
  const data = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: 4, check: 'repro', method: 'machine', findings: [] }
  writeStaged(s.state, 'verify', 'test', findingsFile(data), data)
  const implH1 = next(s)
  assert.equal(implH1.stage, 'impl')
  assert.equal(implH1.hand, 1)
  assert.equal(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'passed')

  // impl の手 4 も LLM の後に再現の手が来る
  const implRepro = driveUntil(s, isRepro)
  assert.equal(implRepro.stage, 'impl')
  assert.equal(implRepro.repro_key, expectedReproKey(implRepro))
})

// ---------------- 再現した指摘はその周で数えられる（§2「変えないもの」） ----------------

test('P2c repro-undetermined-not-stopping(loom): 再現の手の記録の指摘はその周で数えられ、2 周目の手 1 に open_findings として渡る', (t) => {
  const s = initPlaybook(t)
  const h = driveUntil(s, isRepro)
  assert.equal(h.round, 1)
  completeHand(s, h, { findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: '再現した: add(1, 2) が 3 でない', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }] })
  const r2 = next(s)
  assert.equal(r2.action, 'hand')
  assert.equal(r2.stage, 'test')
  assert.equal(r2.round, 2)
  assert.equal(r2.hand, 1)
  assert.ok(r2.open_findings.some((f) => f.claim === '再現した: add(1, 2) が 3 でない'), JSON.stringify(r2.open_findings))
})

// ---------------- repro-key-fresh（loom の側。§3 の repro_key） ----------------

test('P2c repro-key-fresh(loom): 同じ手の版の変化・別の周・別の段で repro_key が変わり、鍵は todo の run から始まる', (t) => {
  const s = initPlaybook(t)
  const r1a = driveUntil(s, isRepro)

  // 同じ手（test・周 1・手 4）を、対象の版の変化で流し直す
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\nassert.equal(add(0, 0), 0)\n')
  const r1b = driveUntil(s, isRepro)
  assert.equal(r1b.stage, 'test')
  assert.equal(r1b.round, 1)
  assert.notEqual(r1b.versions.target, r1a.versions.target)
  assert.notEqual(r1b.repro_key, r1a.repro_key)

  // 別の周
  completeHand(s, r1b, { findings: [{ id: 'F1', layer: 'test', severity: 'high', claim: '再現した欠陥', path: s.testFile, quote: 'assert.equal(add(0, 0), 0)' }] })
  const r2 = driveUntil(s, isRepro)
  assert.equal(r2.round, 2)
  assert.notEqual(r2.repro_key, r1b.repro_key)

  // 別の段
  completeHand(s, r2)
  const i1 = driveUntil(s, isRepro)
  assert.equal(i1.stage, 'impl')
  for (const k of [r1a, r1b, r2, i1].map((x) => x.repro_key)) assert.ok(k.startsWith(`${i1.todo_run}:`), k)
  assert.equal(new Set([r1a, r1b, r2, i1].map((x) => x.repro_key)).size, 4)
})

// ---------------- 手に載せる audit の phase と枠（§3。frame-h2-pass-h4-fail-round2 の loom の側） ----------------

test('P2c frame(loom): LLM の手は audit の phase と stage_hand を持ち、2 周目は手 2・手 4 とも 1 周目と同じ frame、照らす先の版が変われば frame が変わる', (t) => {
  const s = initPlaybook(t)
  const llm = []
  const machine = []
  const record = (n) => { if (isLlm(n)) llm.push(n); else if (n.action === 'hand' && n.method === 'machine' && !isRepro(n)) machine.push(n) }

  // 1 周目: 手 2 は通り、手 4 の LLM で今の段の層の指摘 → 2 周目
  const h4r1 = driveUntil(s, (n) => isLlm(n) && n.hand === 4, { onHand: record })
  llm.push(h4r1)
  completeHand(s, h4r1, { findings: [{ id: 'F1', layer: 'test', severity: 'high', claim: '境界の欠落', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }] })
  const rep = next(s)
  assert.ok(isRepro(rep), JSON.stringify(rep))
  completeHand(s, rep)

  // 2 周目の手 3 が対象を書き換えても、手 2・手 4 の frame は 1 周目と同じ
  const h2r2 = driveUntil(s, (n) => isLlm(n) && n.hand === 2, { onHand: record })
  assert.equal(h2r2.round, 2)
  completeHand(s, h2r2)
  const h4r2 = driveUntil(s, (n) => isLlm(n) && n.hand === 4, {
    onHand: (n) => { record(n); if (n.hand === 3) writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\nassert.equal(add(-1, 1), 0)\n') },
  })
  assert.equal(h4r2.round, 2)

  const [h2r1] = llm.filter((n) => n.hand === 2 && n.round === 1)
  assert.ok(h2r1, '1 周目の手 2 の LLM が返らない')
  for (const n of [h2r1, h4r1, h2r2, h4r2]) {
    assert.ok(n.audit && n.audit.stage_hand, `LLM の手に audit が無い: ${JSON.stringify(n)}`)
    const sh = n.audit.stage_hand
    assert.equal(n.audit.phase, `test-h${n.hand}`)
    assert.equal(sh.frame, `${n.versions.basis}|${n.versions.check}`)
    assert.equal(sh.runnable, n.hand === 4)
    assert.equal(sh.goal_text_rel, GOAL_TEXT_REL)
    assert.equal(sh.goal_rows, n.hand === 4 ? true : undefined, '項目ごとの判定を書かせる印は create の手 4 にだけ付く（#415）')
    assert.deepEqual(Object.keys(sh.basis).sort(), [...LAYER_IDS].sort())
    assert.deepEqual(sh.basis.analysis, [], '層 analysis は照らす先を持たない（M10）')
    assert.deepEqual(sh.basis.prd, [GOAL_TEXT_REL], '層 prd は goal の本文で照らす')
    assert.deepEqual(sh.basis.goal, [s.request], '層 goal は依頼文で照らす')
    assert.ok(sh.basis.test.includes(s.spec), JSON.stringify(sh.basis))
    assert.ok(sh.basis.impl.includes(s.spec) && sh.basis.impl.includes(s.testFile), JSON.stringify(sh.basis))
    assert.deepEqual(sh.targets.goal, [GOAL_TEXT_REL])
    assert.deepEqual(sh.targets.impl, [s.implFile])
  }
  assert.ok(h2r1.audit.stage_hand.targets.test.includes(s.designFile), '手 2 の対象は段の設計')
  assert.ok(h4r1.audit.stage_hand.targets.test.includes(s.testFile), '手 4 の対象は生成物')
  assert.equal(h2r2.audit.stage_hand.frame, h2r1.audit.stage_hand.frame)
  assert.equal(h4r2.audit.stage_hand.frame, h4r1.audit.stage_hand.frame)
  assert.notEqual(h4r2.versions.target, h4r1.versions.target, '前提: 2 周目は対象の版が違う')

  // 機械の手は audit を持たない
  assert.ok(machine.length > 0)
  for (const n of machine) assert.equal(n.audit, undefined, JSON.stringify(n))

  // 照らす先（spec）の版が変われば frame が変わる
  completeHand(s, h4r2)
  writeFileSync(s.spec, '# Spec v2\nSPEC-1: add(1, 2) === 3\nSPEC-2: add(0, 0) === 0\n')
  const h2v2 = driveUntil(s, (n) => isLlm(n) && n.hand === 2)
  assert.notEqual(h2v2.audit.stage_hand.frame, h2r1.audit.stage_hand.frame)
})

// ---------------- report-followups（§7） ----------------

const item = (key, cls, claim, extra = {}) => ({
  key, class: cls, claim, layer: 'test', severity: 'medium', path: 'app.test.mjs', quote: 'assert.equal(add(1, 2), 3)', basis: null, cause: null, command: null, ...extra,
})

test('P2c report-followups: 報告に follow-up が区分ごとに出て、unverifiable は「判定できなかった」、awaiting_repro は verify の結果で解かれて出る', (t) => {
  const s = initPlaybook(t)
  const h4 = driveUntil(s, (n) => isLlm(n) && n.hand === 4 && n.stage === 'test')
  const hdr = { schema: 1, run: h4.todo_run, entry: h4.entry, round: h4.round }
  writeStaged(s.state, 'audit', 'test', `followups-${h4.todo_run}-${h4.entry}-${h4.round}-4-llm.json`, {
    ...hdr, hand: 4, check: 'llm',
    items: [
      item('k-nb', 'no_basis', '照らす先の無い指摘'),
      item('k-qm', 'quote_mismatch', '引用の合わない指摘', { basis: { path: 'spec.md', quote: 'SPEC-1' } }),
      item('k-nr', 'no_runnable', '動かせる物の無い指摘'),
      item('k-uv', 'undetermined', '確認できなかった指摘', { cause: 'unverifiable' }),
      item('k-pp', 'proposal', '追加の提案の指摘'),
      item('k-rr', 'reopen_refused', '前の決定を逆にする指摘', { refused: { run_id: 'R1', items: ['I1', 'I2'], versions: { basis: 'b1', target: 't1', check: 'c1' } } }),
      item('k-rn', 'reopen_refused', '対象の版の無い手の指摘', { refused: { run_id: 'R1', items: ['I1'], versions: { basis: 'b1', target: null, check: 'c1' } } }),
      item('k-rp', 'awaiting_repro', '再現した振る舞いの指摘'),
      item('k-np', 'awaiting_repro', '再現しなかった振る舞いの指摘'),
      item('k-na', 'awaiting_repro', '当てはまらない振る舞いの指摘'),
      item('k-gone', 'awaiting_repro', '再現が流れなかった振る舞いの指摘'),
    ],
    reproduced: [],
  })
  completeHand(s, h4)
  const rep = next(s)
  assert.ok(isRepro(rep), JSON.stringify(rep))
  writeStaged(s.state, 'verify', 'test', `followups-${rep.todo_run}-${rep.entry}-${rep.round}-4-repro.json`, {
    ...hdr, hand: 4, check: 'repro',
    items: [
      item('k-np', 'not_reproduced', '再現しなかった振る舞いの指摘', { command: 'node app.test.mjs' }),
      item('k-na', 'undetermined', '当てはまらない振る舞いの指摘', { cause: 'not_applicable' }),
    ],
    reproduced: ['k-rp'],
  })
  completeHand(s, rep)
  const done = driveUntil(s, (n) => n.action !== 'hand')
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  const lines = done.report.disclosures.filter((d) => d.startsWith('follow-up '))
  const tag = 'follow-up [test/周1/手4]'
  for (const want of [
    `${tag} 照らす先の文が無い: 照らす先の無い指摘`,
    `${tag} 引用が合わない: 引用の合わない指摘`,
    `${tag} 動かせる物が無い: 動かせる物の無い指摘`,
    `${tag} 追加の提案（合格を止めない）: 追加の提案の指摘`,
    `${tag} 前の決定を新しい根拠なしに逆にする指摘（R4。run R1 の事項 I1・I2 で既に照らした文で、この手の版 basis=b1・target=t1・check=c1 にも決定からの変化が無い）: 前の決定を逆にする指摘`,
    `${tag} 前の決定を新しい根拠なしに逆にする指摘（R4。run R1 の事項 I1 で既に照らした文で、この手の版 basis=b1・check=c1 にも決定からの変化が無い）: 対象の版の無い手の指摘`,
    `${tag} 再現しなかった: 再現しなかった振る舞いの指摘`,
    `${tag} 判定できなかった（再現が流れていない）: 再現が流れなかった振る舞いの指摘`,
  ]) assert.ok(lines.includes(want), `${want} が無い: ${JSON.stringify(lines)}`)
  for (const claim of ['確認できなかった指摘', '当てはまらない振る舞いの指摘']) {
    const l = lines.filter((x) => x.endsWith(`: ${claim}`))
    assert.equal(l.length, 1, `${claim}: ${JSON.stringify(lines)}`)
    assert.ok(l[0].startsWith(`${tag} 判定できなかった`), l[0])
  }
  // 再現した指摘は follow-up に出ず、待ちのままの区分も出ない
  assert.ok(!lines.some((x) => x.includes('再現した振る舞いの指摘')), JSON.stringify(lines))
  assert.equal(lines.length, 10, JSON.stringify(lines))
})
