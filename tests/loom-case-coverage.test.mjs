// Issue #440（loom C13）: create の prd・spec の段で、F-020（#396）のような場合分けの多い要求を回答待ちなしに解く。
// docs/design/loom-playbook.md「生成物と照らす先」の case の照合（case_coverage）を、loom-cli の init → expand-todo → next → record-hand の
// 4 手で通す。役（設計・生成・audit）の応答は固定の fixture で、case の照合は loom が対象のファイルから計算する（呼び手は指摘を渡さない）。
// prd・spec の設計（手 1）は決定の value に場合の行を持つ契約で、手 2 は decisions.json の value だけを照らす。
// 1. 原文から固定した全ての case の欠け・矛盾を 1 回の検査でまとめて返し、全件を次の周の設計（手 1）へ渡す。
// 2. 改訂案（設計）を手 2 で照らしてから生成し、監査した版で合格する。仮定（自律判断）と残件（追加の提案）は報告に出て、合格を止めない。
// 3. 必須の case を 1 つ落とした改訂案は手 2 で落ち、生成へ進まない。手 4 の照合の後に生成物を変えると、前の結果で合格しない。
// 4. 問題の種別ごとに層を決める: PRD にもある問題は層 prd（PRD の path・quote）、仕様だけの問題は層 spec。仕様が正しくても既存の PRD の欠けは層 prd。
// 5. --cases の manifest は依頼文の全ての節を分岐か理由付きの対象外で覆い、分岐の条件・結果・根拠は同じ出典の節に要る。未指定は未検査と開示する。
// 6. 場合の行は id・条件・結果・完全な ID の根拠を同じ行に持つ（RS-0040 で RS-004 を満たさない。別の場合の条件や結果との組み合わせを拒む。同じ結果は許す）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, LOOM_CHECKS, findingsFile, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { FINDINGS_SCHEMA, LOOM_STATUS_SCHEMA, REPORT_SCHEMA, check } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { caseCoverageFor, main as loomMain, parseCaseManifest } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { beforeDocDesign, designFilesOf } from './helpers/doc-design.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { isComputed } from './helpers/test-design.mjs'
import { beforeDraftGenerate } from './helpers/draft-finished.mjs'
import { sha256 } from './helpers/file-sha256.mjs'

const run = (argv) => loomMain(argv)

// F-020 の依頼（tests/loom-convergence/README.md「実モデルに渡す固定入力」の F-020 の行）。case はこの原文から先に固定する。
const REQUEST = '処理の再起動判定を定める。RS-004 は同一処理が稼働中なら再起動せず状態を維持する。RS-009 は同一処理の稼働を確認できなければ失敗状態にする。停止を確認できた場合は再起動する。各分岐に根拠を示す。\n'
const S_RUNNING = 'RS-004 は同一処理が稼働中なら再起動せず状態を維持する。'
const S_UNKNOWN = 'RS-009 は同一処理の稼働を確認できなければ失敗状態にする。'
const S_STOPPED = '停止を確認できた場合は再起動する。'
const CASE_ITEMS = [
  { id: 'F-020/running', item: 'F-020', when: '同一処理が稼働中なら', then: '状態を維持する', grounds: ['RS-004'], source: S_RUNNING },
  { id: 'F-020/unknown', item: 'F-020', when: '稼働を確認できなければ', then: '失敗状態にする', grounds: ['RS-009'], source: S_UNKNOWN },
  { id: 'F-020/stopped', item: 'F-020', when: '停止を確認できた場合', then: '再起動する', grounds: [], source: S_STOPPED },
]
// 依頼文の全ての節を、分岐（cases）か理由付きの対象外（excluded）で覆う manifest。
const EXCLUDED = [
  { source: '処理の再起動判定を定める。', reason: '題目で、条件と結果の組を持たない' },
  { source: '各分岐に根拠を示す。', reason: '全ての分岐に掛かる横断の条件で、各場合の grounds の照合が受け持つ' },
]
const CASES = { cases: CASE_ITEMS, excluded: EXCLUDED }
const GOOD = [
  '- F-020/running: 同一処理が稼働中なら再起動せず状態を維持する（根拠 RS-004）',
  '- F-020/unknown: 稼働を確認できなければ失敗状態にする（根拠 RS-009）',
  '- F-020/stopped: 停止を確認できた場合は再起動する',
]
const doc = (title, lines) => `# ${title}\n${lines.join('\n')}\n`

function setup(t, { prd = GOOD, cases = CASES, skipPrd = false, noCases = false, extraPrd = null } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-440-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo,
    request: path.join(docs, 'request.md'), goal: path.join(docs, 'goal.md'), cases: path.join(docs, 'cases.json'),
    prd: path.join(docs, 'prd.md'), spec: path.join(docs, 'spec.md'), prdExtra: path.join(docs, 'prd-extra.md'),
    // 段の設計の決定の value（手 1 の契約に置く行）。
    design: { prd: GOOD, spec: GOOD },
    testFile: path.join(repo, 'app.test.mjs'), implFile: path.join(repo, 'app.mjs'), designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(s.request, REQUEST)
  writeFileSync(s.goal, 'G1: 処理の再起動判定が全ての分岐で根拠を持つ。\n')
  writeFileSync(s.cases, JSON.stringify(cases, null, 1))
  writeFileSync(s.prd, doc('PRD', prd))
  if (extraPrd) writeFileSync(s.prdExtra, doc('PRD の補足', extraPrd))
  writeFileSync(s.spec, doc('仕様', GOOD))
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(1, 1)\n')
  writeFileSync(s.implFile, 'export const restart = () => true\n')
  writeFileSync(s.designFile, '# Design\nU1 implements F-020\n')
  const init = run([
    'init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), ...(noCases ? [] : ['--cases', s.cases]),
    '--layer-files', JSON.stringify({ prd: [s.prd, ...(extraPrd ? [s.prdExtra] : [])], spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const goal = {
    schema: 1, text: '処理の再起動判定を定める', version: 'gv1',
    goal: [{ id: 'G1', text: '再起動判定の全ての分岐に根拠がある', cites: [{ source: 'request', quote: '各分岐に根拠を示す' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  }
  const goalStatus = {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: 1, unseen: [], ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  }
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify(goal, null, 1))
  writeFileSync(path.join(state, 'out', 'goal', 'status.json'), JSON.stringify(goalStatus, null, 1))
  putGoalRequest(state, s.request)
  // 既定では prd・spec を外さない（create の 4 段を全て通す）。
  // 対象は prd・spec の段。test・impl の段は既存の作りを使い、この検査の外に置く。
  const exp = run(['expand-todo', '--state', state, ...(skipPrd ? ['--skip', 'prd:既存の PRD を使う'] : []), '--skip', 'test:既存のテストを使う', '--skip', 'impl:既存の実装を使う'])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return s
}

const next = (s) => { const n = run(['next', '--state', s.state]); assert.equal(n.code, 0, JSON.stringify(n)); return n.output }
const isCase = (h) => h.action === 'hand' && h.check === 'case_coverage'

// 役の固定応答。prd・spec の手 1 は s.design の決定の契約を置き、ほかの手 1・3 は対象のファイルを渡し、LLM の手は指摘 0 件（と、任意の follow-up）を書く。
// loom の機械検査のうち case_coverage は loom が計算するので指摘を渡さず、ほかは指摘 0 件を渡す。
function completeHand(s, h, { followups = null } = {}) {
  const review = h.hand === 2 || h.hand === 4
  const args = [
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
    '--hand', String(h.hand), '--subkind', h.subkind, ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
  ]
  if (review && h.method === 'llm') {
    const d = path.join(s.state, 'out', 'audit', 'stages', h.stage)
    mkdirSync(d, { recursive: true })
    const rec = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [], ...goalRows(s.state, h) }
    writeFileSync(path.join(d, findingsFile(rec)), JSON.stringify(rec, null, 1))
    if (followups) {
      writeFileSync(path.join(d, `followups-${h.todo_run}-${h.entry}-${h.round}-${h.hand}-llm.json`), JSON.stringify({
        schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: 'llm', items: followups, reproduced: [],
      }, null, 1))
    }
  } else if (review && h.method === 'machine' && LOOM_CHECKS.includes(h.check) && !isComputed(h.check)) {
    const p = path.join(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`)
    writeFileSync(p, '[]')
    args.push('--findings-file', p)
  }
  const designed = beforeDocDesign(s.state, h, { values: s.design[h.stage] })
  if (!designed && (h.hand === 1 || h.hand === 3)) {
    const file = h.hand === 1 ? s.designFile : { prd: s.prd, spec: s.spec, test: s.testFile, impl: s.implFile }[h.stage]
    args.push('--target-files', JSON.stringify((h.hand === 3 && s.generated && s.generated[h.stage]) || [file]))
  }
  // 手 3 の前に draft が書き終えた状態を置く（段の合格の前の mark-audited は本物の draft が流す）。docs/ は s.dir の下。
  beforeDraftGenerate(s.state, h, s.dir)
  const rec = run(args)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

// 条件を満たす next が来るまで手を進める（条件の手は確定させずに返す）。
function driveUntil(s, pred, opts = {}) {
  for (let i = 0; i < 80; i++) {
    const n = next(s)
    if (pred(n) || n.action !== 'hand') return n
    completeHand(s, n, typeof opts.respond === 'function' ? opts.respond(n) : {})
  }
  assert.fail('80 手で条件の手に届かなかった')
}

const stageRecords = (s, stage) => {
  const d = path.join(s.state, 'out', 'loom', 'stages', stage)
  let names = []
  try { names = readdirSync(d) } catch { names = [] }
  return names.filter((f) => f.includes('case_coverage')).map((f) => JSON.parse(readFileSync(path.join(d, f), 'utf8')))
}

const BAD_RUNNING = '- F-020/running: 同一処理が稼働中なら失敗状態にする（根拠 RS-004）'
const BAD_UNKNOWN = '- F-020/unknown: 稼働を確認できなければ失敗状態にする（根拠 D-029・D-030・D-036）'
const NOTE = '- 補足: 判定の周期は運用の設定に従う'

test('#440-1: F-020 の全ての case の欠けと矛盾を 1 回の照合でまとめて返し、改訂案の手 2（機械と LLM）が合格した後でだけ手 3 で局所に直し、監査した版で complete する', (t) => {
  const s = setup(t)
  // 仕様の初稿は #396 の 2 つの理由（稼働中を失敗にする・確認不能の根拠が RS-009 でない）と、停止を確認した場合の欠落を同時に持つ。補足の行は直す対象でない。
  const firstSpec = doc('仕様', [BAD_RUNNING, NOTE, BAD_UNKNOWN])
  writeFileSync(s.spec, firstSpec)

  // PRD の段は原文どおりの case を持つので、手 2・手 4 の照合を 1 周で通る。
  const prdChecks = []
  const h4 = driveUntil(s, (n) => n.stage === 'spec' && isCase(n) && n.hand === 4, {
    respond: (n) => { if (n.stage === 'prd' && isCase(n)) prdChecks.push(n.hand); return {} },
  })
  assert.deepEqual(prdChecks, [2, 4], 'PRD の段の設計と生成物を case で照らす')
  assert.equal(h4.round, 1)
  const r1 = completeHand(s, h4)
  assert.deepEqual(r1.case_coverage, { findings: 4, checked: true, state: 'checked', passed: false }, JSON.stringify(r1))

  // 1 回の照合で全ての case の欠けを返す（最初の 1 つで止めない）。層は全て spec（PRD は全ての case を持つ）。
  const rec1 = stageRecords(s, 'spec').find((r) => r.round === 1 && r.hand === 4)
  assert.ok(rec1, '手 4 の case の照合の記録が段の記録にある')
  // 実施の記録（#596）は照らす先の PRD も指紋つきで持つ。
  assert.deepEqual(check(FINDINGS_SCHEMA, rec1), [])
  assert.deepEqual(rec1.case_coverage.targets.map((x) => [x.role, x.layer, x.path]), [['target', 'spec', s.spec], ['basis', 'prd', s.prd]])
  assert.deepEqual(rec1.case_coverage.failed_cases, ['F-020/running', 'F-020/unknown', 'F-020/stopped'])
  const claims = rec1.findings.map((f) => f.claim)
  assert.equal(rec1.findings.length, 4, JSON.stringify(claims))
  assert.ok(rec1.findings.every((f) => f.layer === 'spec' && f.severity === 'block' && f.path === s.spec), JSON.stringify(rec1.findings))
  const find = (re) => rec1.findings.find((f) => re.test(f.claim))
  // 差し戻しの原因箇所: 各指摘の quote は仕様の欠陥の行そのもの（補足の行は指さない）。欠落は行が無いので quote が空。
  assert.equal(find(/F-020\/running の結果が要求の「状態を維持する」/).quote, BAD_RUNNING)
  assert.equal(find(/F-020\/running の行が別の場合の結果「失敗状態にする」/).quote, BAD_RUNNING)
  assert.equal(find(/F-020\/unknown の根拠 RS-009/).quote, BAD_UNKNOWN)
  assert.equal(find(/F-020\/stopped.*行が無い/).quote, '')
  assert.ok(!rec1.findings.some((f) => f.quote === NOTE))

  // 機械検査が落ちた周は LLM を呼ばず、全ての指摘を持って次の周の手 1 へ戻る。
  const d2 = next(s)
  assert.deepEqual([d2.action, d2.stage, d2.round, d2.hand], ['hand', 'spec', 2, 1], JSON.stringify(d2))
  assert.equal(d2.open_findings.length, 4, JSON.stringify(d2.open_findings))

  // 改訂案は返った全ての指摘を 1 度に扱い、直す所だけを挙げる。
  s.design.spec = [...GOOD, '- 直す所: 稼働中と確認不能の 2 行を置き換え、停止を確認した場合の行を足す。他の行は変えない']
  completeHand(s, d2)
  const h2 = next(s)
  assert.ok(isCase(h2) && h2.hand === 2 && h2.round === 2, JSON.stringify(h2))
  assert.equal(completeHand(s, h2).case_coverage.findings, 0)
  // 改訂案の独立のレビュー（手 2 の LLM）を記録する前は、手 3 の改訂へ進まない。
  const llm2 = next(s)
  assert.deepEqual([llm2.stage, llm2.round, llm2.hand, llm2.method], ['spec', 2, 2, 'llm'], JSON.stringify(llm2))
  assert.equal(readFileSync(s.spec, 'utf8'), firstSpec, '手 2 の判定の前に生成物を変えない')
  completeHand(s, llm2)
  const llmRec = readdirSync(path.join(s.state, 'out', 'audit', 'stages', 'spec')).filter((f) => f.includes(`-2-2-`) && f.startsWith('findings-'))
  assert.equal(llmRec.length, 1, '手 2 の LLM の判定が記録された')

  // 自律判断（仮定）を記録する: 確認不能の判定の待ち時間は原文に無い。
  const j = run(['record-hand', '--state', s.state, '--judgment', JSON.stringify({
    id: 'q:timeout', question: '稼働を確認できないと判じるまでの待ち時間', step: 'judgment', chosen: '30 秒',
    rejected: ['待たない'], grounds: ['原文・決定に指定が無い'], assumptions: ['30 秒で応答の無い処理は確認不能とみなせる'], impact: 'F-020/unknown の判定時間を直す',
  })])
  assert.equal(j.code, 0, JSON.stringify(j))

  const h3 = next(s)
  assert.deepEqual([h3.stage, h3.round, h3.hand], ['spec', 2, 3], JSON.stringify(h3))
  // 局所の直し: 指摘の行だけを置き換え、足りない case を足す。見出しと補足の行は元のまま。
  const revised = firstSpec.replace(BAD_RUNNING, GOOD[0]).replace(BAD_UNKNOWN, `${GOOD[1]}\n${GOOD[2]}`)
  writeFileSync(s.spec, revised)
  const before = firstSpec.split('\n')
  const after = revised.split('\n')
  assert.equal(after[0], before[0])
  assert.equal(after.filter((l) => l === NOTE).length, 1)
  assert.deepEqual(before.filter((l) => !after.includes(l)), [BAD_RUNNING, BAD_UNKNOWN], '変わった行は指摘の行だけ')
  completeHand(s, h3)

  const proposal = {
    key: 'k-retry', class: 'proposal', claim: '再起動の前に通知を送る案', layer: 'spec', severity: 'medium',
    path: s.spec, quote: GOOD[2], basis: null, cause: null, command: null,
  }
  const end = driveUntil(s, (n) => n.action !== 'hand', {
    respond: (n) => (n.stage === 'spec' && n.method === 'llm' && n.hand === 4 ? { followups: [proposal] } : {}),
  })
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.deepEqual(check(REPORT_SCHEMA, end.report), [])
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, readContract(s.state, KIND.LOOM_STATUS)), [])
  // 仮定は報告の先頭に条件付きで出て、無関係な追加の提案は合格を止めずに残件として開示される。対象外の節も理由付きで開示する。
  assert.match(end.report.disclosures[0], /^自律判断（条件付き） q:timeout: .*30 秒.*仮定: 30 秒で応答の無い処理は確認不能とみなせる/)
  assert.ok(end.report.disclosures.some((d) => d === 'follow-up [spec/周2/手4] 追加の提案（合格を止めない）: 再起動の前に通知を送る案'), JSON.stringify(end.report.disclosures))
  for (const x of EXCLUDED) assert.ok(end.report.disclosures.some((d) => d.includes(x.source) && d.includes(x.reason)), JSON.stringify(end.report.disclosures))
  // 合格した周の照合は、監査した版（今の仕様）を全ての case が通った記録。
  assert.deepEqual(stageRecords(s, 'spec').find((r) => r.round === 2 && r.hand === 4).findings, [])
})

test('#440-2: 必須の case を 1 つ落とした改訂案は手 2 で落ちて生成へ進まず、手 4 の照合の後に生成物を変えると前の結果で合格しない', (t) => {
  const s = setup(t)
  // 仕様の設計が F-020/stopped を落とす（LLM の役は 0 件を返すが、機械の照合で落ちる）。
  s.design.spec = GOOD.slice(0, 2)
  const h2 = driveUntil(s, (n) => n.stage === 'spec' && isCase(n) && n.hand === 2)
  const out = completeHand(s, h2)
  assert.equal(out.case_coverage.findings, 1, JSON.stringify(out))
  const after = next(s)
  assert.equal(after.stage, 'spec')
  assert.equal(after.hand, 1, '設計に欠陥がある周では生成しない')
  assert.equal(after.round, 2)
  assert.ok(after.open_findings.some((f) => f.claim.includes('F-020/stopped')), JSON.stringify(after.open_findings))

  // 設計を直して手 4 の照合を通した後、LLM の検証の前に生成物から case を消すと、照合をやり直して落ちる。
  s.design.spec = GOOD
  const h4 = driveUntil(s, (n) => n.stage === 'spec' && isCase(n) && n.hand === 4)
  assert.equal(completeHand(s, h4).case_coverage.findings, 0)
  const llm = next(s)
  assert.equal(llm.method, 'llm', JSON.stringify(llm))
  writeFileSync(s.spec, doc('仕様', GOOD.slice(1)))
  const again = next(s)
  assert.ok(isCase(again) && again.hand === 4 && again.round === 2, `生成物の版が変わったら照合をやり直す: ${JSON.stringify(again)}`)
  assert.equal(completeHand(s, again).case_coverage.findings, 1)
  const back = next(s)
  assert.notEqual(back.action, 'round_end')
  assert.ok(!(back.action === 'stop' && back.stop === 'complete'), JSON.stringify(back))
})


const BAD_PRD_UNKNOWN = '- F-020/unknown: 稼働を確認できなければ失敗状態にする'
const badPrd = [GOOD[0], BAD_PRD_UNKNOWN, GOOD[2]]
// 既存の PRD を使って PRD の段を外した run で、仕様の設計（手 2）の照合を流す。
function specHand2(t, spec) {
  const s = setup(t, { prd: badPrd, skipPrd: true })
  s.design.spec = spec
  const h = driveUntil(s, (n) => n.stage === 'spec' && isCase(n) && n.hand === 2)
  completeHand(s, h)
  return { s, rec: stageRecords(s, 'spec').find((r) => r.hand === 2) }
}

test('#440-3: 問題の種別ごとに層を決め、PRD の欠けは PRD の path・quote で層 prd、仕様だけの誤りは層 spec のまま', (t) => {
  // PRD の段の照合は、PRD の欠け（F-020/unknown の根拠）だけを 1 件返す。
  const s = setup(t, { prd: badPrd })
  const p4 = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  assert.equal(completeHand(s, p4).case_coverage.findings, 1)
  const prdRec = stageRecords(s, 'prd').find((r) => r.hand === 4)
  assert.equal(prdRec.findings.length, 1)
  assert.match(prdRec.findings[0].claim, /F-020\/unknown.*RS-009/)

  // 仕様が PRD と同じ根拠を欠き、別の case も欠く: 同じ根拠の欠けは層 prd（PRD の行）で 1 件、仕様だけの欠落は層 spec。
  const a = specHand2(t, [GOOD[0], BAD_PRD_UNKNOWN])
  assert.deepEqual(a.rec.findings.map((f) => [f.layer, f.path, f.quote, f.claim.match(/F-020\/\w+/)[0]]), [
    ['prd', a.s.prd, BAD_PRD_UNKNOWN, 'F-020/unknown'],
    ['spec', designFilesOf(a.s.state, 'spec').find((f) => f.endsWith('decisions.json')), '', 'F-020/stopped'],
  ], JSON.stringify(a.rec.findings))
  // 層 prd の指摘で PRD の段から並べ直し、外していた PRD の段が原因の指摘を持って手 1 から入る（#415）。
  const back = next(a.s)
  assert.deepEqual([back.stage, back.entry, back.round, back.hand], ['prd', 2, 1, 1], JSON.stringify(back))
  assert.deepEqual(back.open_findings.map((f) => [f.layer, f.quote]), [['prd', BAD_PRD_UNKNOWN]])

  // 同じ case で仕様が固有の結果の誤りを持つ: 結果の誤りは層 spec のまま（PRD に帰さない）、根拠の欠けだけ層 prd。
  const wrong = '- F-020/unknown: 稼働を確認できなければ再起動する'
  const b = specHand2(t, [GOOD[0], wrong, GOOD[2]])
  const byLayer = b.rec.findings.map((f) => [f.layer, f.quote, /結果が要求/.test(f.claim) ? 'then' : /根拠 RS-009/.test(f.claim) ? 'ground' : f.claim])
  assert.deepEqual(byLayer.sort(), [
    ['prd', BAD_PRD_UNKNOWN, 'ground'],
    ['spec', wrong, 'then'],
    ['spec', wrong, '場合 F-020/unknown の行が別の場合の結果「再起動する」（F-020/stopped）を含む（矛盾）'],
  ].sort(), JSON.stringify(b.rec.findings))

  // 仕様が正しくても、既存の PRD の欠けを見逃さない（層 prd、PRD の path・quote）。
  const c = specHand2(t, GOOD)
  assert.deepEqual(c.rec.findings.map((f) => [f.layer, f.path, f.quote]), [['prd', c.s.prd, BAD_PRD_UNKNOWN]], JSON.stringify(c.rec.findings))
})

const initWith = (t, manifest) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-440-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const d of ['state', 'repo']) mkdirSync(path.join(dir, d), { recursive: true })
  writeFileSync(path.join(dir, 'request.md'), REQUEST)
  writeFileSync(path.join(dir, 'goal.md'), 'G1\n')
  writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(manifest))
  return run([
    'init', '--state', path.join(dir, 'state'), '--playbook', 'create', '--repo', path.join(dir, 'repo'),
    '--request', path.join(dir, 'request.md'), '--goal', path.join(dir, 'goal.md'), ...partsArgs(path.join(dir, 'request.md')), '--cases', path.join(dir, 'cases.json'),
  ])
}

test('#440-4: --cases の manifest は依頼文の全ての節を逐語の出典で覆い、分岐の条件・結果・根拠が同じ出典の節にあるときだけ受ける', (t) => {
  const reject = (manifest, re) => {
    const r = initWith(t, manifest)
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.match(r.output.error, re)
  }
  const withCase = (i, patch) => ({ cases: CASE_ITEMS.map((c, k) => (k === i ? { ...c, ...patch } : c)), excluded: EXCLUDED })
  reject(withCase(0, { then: '失敗状態にしない' }), /F-020\/running: then が出典の節に逐語で無い/)
  // 必須の分岐を部分集合で落とす: 落とした節が覆われないので拒む（対象外にするには理由付きの excluded が要る）。
  reject({ cases: CASE_ITEMS.slice(0, 2), excluded: EXCLUDED }, /依頼文の節が場合にも対象外にも無い: 停止を確認できた場合は再起動する。/)
  reject({ cases: CASE_ITEMS, excluded: EXCLUDED.slice(0, 1) }, /依頼文の節が場合にも対象外にも無い: 各分岐に根拠を示す。/)
  // 別の節の条件と結果を組み合わせた分岐・別の節の根拠を拒む。
  reject(withCase(0, { when: '停止を確認できた場合' }), /F-020\/running: when が出典の節に逐語で無い/)
  reject(withCase(0, { grounds: ['RS-009'] }), /F-020\/running: 根拠 RS-009 が出典の節に無い/)
  reject(withCase(0, { grounds: ['RS-00'] }), /F-020\/running: 根拠 RS-00 が出典の節に無い/)
  reject(withCase(0, { source: '同一処理が稼働中なら再起動しない。' }), /source が依頼文に逐語で無い/)
  reject({ cases: CASE_ITEMS, excluded: [EXCLUDED[0], { source: EXCLUDED[1].source }] }, /reason が空でない文字列でない/)
  // 初稿の配列の形（覆いの無い場合の列）は受けない。
  reject(CASE_ITEMS, /manifest/)
  assert.equal(initWith(t, CASES).code, 0)
})

test('#440-5: 場合の行は id・条件・結果・完全な ID の根拠を同じ行に持つ。別の場合の条件や結果との組み合わせを拒み、条件が違う同じ結果は許す', (t) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-440-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'spec.md')
  const claimsOf = (lines, cases = CASE_ITEMS) => {
    writeFileSync(file, doc('仕様', lines))
    return caseCoverageFor(cases, [file], 'spec', []).map((f) => f.claim)
  }
  assert.deepEqual(claimsOf(GOOD), [])
  // RS-0040 は RS-004 を満たさない。
  assert.deepEqual(claimsOf([GOOD[0].replace('RS-004', 'RS-0040'), GOOD[1], GOOD[2]]), ['場合 F-020/running の根拠 RS-004 が示されていない'])
  // id は合うが条件が別の場合のもの（停止を確認した場合に状態を維持する）。
  assert.deepEqual(claimsOf([GOOD[1], GOOD[2], '- F-020/running: 停止を確認できた場合は状態を維持する（根拠 RS-004）']), [
    '場合 F-020/running の行の条件が要求の「同一処理が稼働中なら」でない',
    '場合 F-020/running の行が別の場合の条件「停止を確認できた場合」（F-020/stopped）を含む（矛盾）',
  ])
  // 別の場合の条件を自分の結果と組み合わせて足した行（両方の条件で状態を維持する）。
  assert.deepEqual(claimsOf(['- F-020/running: 同一処理が稼働中なら、また稼働を確認できなければ状態を維持する（根拠 RS-004）', GOOD[1], GOOD[2]]), [
    '場合 F-020/running の行が別の場合の条件「稼働を確認できなければ」（F-020/unknown）を含む（矛盾）',
  ])
  // 根拠を別の行で補えない（条件の行に根拠が要る）。場合の id を持つ行は全て、条件と結果を持つ分岐の行として照らす。
  assert.deepEqual(claimsOf(['- F-020/running: 同一処理が稼働中なら再起動せず状態を維持する', '- F-020/running の出典: RS-004', GOOD[1], GOOD[2]]), [
    '場合 F-020/running の行の条件が要求の「同一処理が稼働中なら」でない',
    '場合 F-020/running の結果が要求の「状態を維持する」でない',
    '場合 F-020/running の根拠 RS-004 が示されていない',
  ])
  // 条件が違い結果が同じ 2 つの場合は矛盾にしない。
  const same = [
    { id: 'A/one', item: 'A', when: '条件甲なら', then: '止める', grounds: [], source: 'x' },
    { id: 'A/two', item: 'A', when: '条件乙なら', then: '止める', grounds: [], source: 'x' },
  ]
  assert.deepEqual(claimsOf(['- A/one: 条件甲なら止める', '- A/two: 条件乙なら止める'], same), [])
  assert.throws(() => parseCaseManifest({ cases: same, excluded: [] }, '条件甲なら止める。'), /source が依頼文に逐語で無い/)
})

test('#440-6: --cases の無い run は場合の照合を検査済みとせず、未検査と報告に開示する（旧呼出しは init・照合とも通る）', (t) => {
  const s = setup(t, { noCases: true })
  const h = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 2)
  assert.deepEqual(completeHand(s, h).case_coverage, { findings: 0, checked: false, state: 'no_manifest', passed: false })
  const end = driveUntil(s, (n) => n.action !== 'hand')
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.ok(end.report.disclosures.some((d) => d.startsWith('場合の照合（case_coverage）は未検査')), JSON.stringify(end.report.disclosures))
})

// ID の直後の . は、その連なりの後に ID の文字が続くときだけ ID の続き。GOOD の i 行目を line に置き換えて照らす。
const NO_GROUND = ['場合 F-020/running の根拠 RS-004 が示されていない']
for (const [name, i, line, expected] of [
  ['行末の根拠 RS-009.', 1, '- F-020/unknown: 稼働を確認できなければ失敗状態にする。根拠 RS-009.', []],
  ['根拠 RS-009. の後に次の文', 1, '- F-020/unknown: 稼働を確認できなければ失敗状態にする。根拠 RS-009. Next step.', []],
  ['行末の根拠 RS-009...', 1, '- F-020/unknown: 稼働を確認できなければ失敗状態にする。根拠 RS-009...', []],
  ['行末の場合 ID F-020/running.', 0, '- 同一処理が稼働中なら再起動せず状態を維持する（根拠 RS-004） F-020/running.', []],
  ['RS-004.1 は RS-004 でない', 0, GOOD[0].replace('RS-004', 'RS-004.1'), NO_GROUND],
  ['RS-004..1 は RS-004 でない', 0, GOOD[0].replace('RS-004', 'RS-004..1'), NO_GROUND],
  ['RS-004-x は RS-004 でない', 0, GOOD[0].replace('RS-004', 'RS-004-x'), NO_GROUND],
  ['F-020/running.1 は F-020/running でない', 0, GOOD[0].replace('F-020/running', 'F-020/running.1'), ['場合 F-020/running（同一処理が稼働中なら → 状態を維持する）の行が無い']],
]) {
  test(`#440-7: 生成物の ID の右の境界: ${name}`, (t) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-440-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'spec.md')
    writeFileSync(file, doc('仕様', GOOD.map((l, k) => (k === i ? line : l))))
    assert.deepEqual(caseCoverageFor(CASE_ITEMS, [file], 'spec', []).map((f) => f.claim), expected)
  })
}

// ---------------- #596: 場合の照合の実施の記録 ----------------
// 標準出力を失っても、段の指摘の記録（out/loom/stages/<stage>/findings-*-case_coverage.json）だけで、未指定・空・全件除外・一部欠落・
// 実施済み 0 件・改訂後の旧版を区別する。対象なしを合格にしない。照合は #459 の caseCoverageFor のままで、記録は数えた結果だけを持つ。
// 期待値は tests/fixtures/loom-case-coverage-records.json（この節のテストが同じ流れで書いた記録を正規化したもの）。連携側はこの fixture で照合を試す。
const FIXTURE = new URL('./fixtures/loom-case-coverage-records.json', import.meta.url)
const ALL_EXCLUDED = {
  cases: [],
  excluded: [
    { source: '処理の再起動判定を定める。', reason: '題目' },
    { source: S_RUNNING, reason: '既存の仕様で確定済みで、この依頼では分岐を変えない' },
    { source: S_UNKNOWN, reason: '既存の仕様で確定済みで、この依頼では分岐を変えない' },
    { source: S_STOPPED, reason: '既存の仕様で確定済みで、この依頼では分岐を変えない' },
    { source: '各分岐に根拠を示す。', reason: '横断の条件' },
  ],
}

// 記録の検証と、fixture 用の正規化（一時ディレクトリの path と、path を含む版の指紋・黒板の中のファイルの指紋を置き換える）。
function caseRecordOf(s, stage, hand, round = 1) {
  const rec = stageRecords(s, stage).find((r) => r.hand === hand && r.round === round)
  assert.ok(rec, `段 ${stage} の周 ${round} の手 ${hand} の case_coverage の記録が無い`)
  assert.deepEqual(check(FINDINGS_SCHEMA, rec), [], JSON.stringify(rec))
  assert.ok(rec.case_coverage, '記録が実施の状態を持つ')
  return rec
}
const normalized = (s, rec) => JSON.parse(JSON.stringify(rec, (k, v) => {
  if (k === 'versions') return Object.fromEntries(Object.entries(v).map(([x, h]) => [x, h === null ? null : x === 'goal' ? h : '<HASH16>']))
  return typeof v === 'string' ? v.split(s.dir).join('<ROOT>') : v
}))
const normalizeTargets = (rec) => ({
  ...rec,
  case_coverage: { ...rec.case_coverage, targets: rec.case_coverage.targets.map((t) => (t.path.startsWith('<ROOT>/state/') && t.sha256 ? { ...t, sha256: '<SHA256>' } : t)) },
})
function checkFixture(name, s, rec, extra = {}) {
  const want = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const actual = { record: normalizeTargets(normalized(s, rec)), ...extra }
  const { state, passed } = want.expect[name]
  assert.deepEqual([rec.case_coverage.state, rec.case_coverage.passed], [state, passed], name)
  if (process.env.LOOM_UPDATE_FIXTURE === '1') {
    want.records[name] = actual
    writeFileSync(FIXTURE, JSON.stringify(want, null, 2) + '\n')
  } else {
    assert.deepEqual(actual, want.records[name], name)
  }
}

test('#596-1: 未指定（--cases 無し）の記録は no_manifest で合格にせず、manifest と場合の数が無い', (t) => {
  const s = setup(t, { noCases: true })
  const h = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  const out = completeHand(s, h)
  const rec = caseRecordOf(s, 'prd', 4)
  assert.deepEqual(rec.findings, [])
  assert.deepEqual([rec.case_coverage.state, rec.case_coverage.passed, rec.case_coverage.cases, rec.case_coverage.manifest], ['no_manifest', false, 0, null])
  // 記録は確定の行と同じ版を持つ（標準出力の versions と同じ）。
  assert.deepEqual(rec.case_coverage.versions, out.versions)
  assert.equal(rec.case_coverage.request.sha256, sha256(s.request))
  checkFixture('no_manifest', s, rec)
})

test('#596-2: 空の manifest は init が拒み、全件除外の manifest は受けて all_excluded で合格にせず、除外の理由を記録から戻せる', (t) => {
  const empty = initWith(t, { cases: [], excluded: [] })
  assert.equal(empty.code, 2, JSON.stringify(empty))
  assert.match(empty.output.error, /依頼文の節が場合にも対象外にも無い/)
  const s = setup(t, { cases: ALL_EXCLUDED })
  const h = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  assert.deepEqual(completeHand(s, h).case_coverage, { findings: 0, checked: false, state: 'all_excluded', passed: false })
  const rec = caseRecordOf(s, 'prd', 4)
  assert.equal(rec.case_coverage.cases, 0)
  assert.deepEqual(rec.case_coverage.excluded, ALL_EXCLUDED.excluded)
  assert.match(rec.case_coverage.manifest.digest, /^[0-9a-f]{16}$/)
  const end = driveUntil(s, (n) => n.action !== 'hand')
  assert.ok(end.report.disclosures.some((d) => d.startsWith('場合の照合（case_coverage）は全件除外')), JSON.stringify(end.report.disclosures))
  checkFixture('all_excluded', s, rec)
})

// 報告の開示の元になる notes に、どの確定で何が欠けていたかを残す。
const assertMissingNote = (s, h, file) => {
  const { notes } = readContract(s.state, KIND.LOOM_STATUS)
  const want = `段 ${h.stage}（入り ${h.entry}・周 ${h.round}）の手 ${h.hand} の場合の照合（case_coverage）は、確定した時点で対象か照らす先の一部が無かった: ${file}`
  assert.ok(notes.includes(want), JSON.stringify(notes))
}

test('#596-3: 段の層の対象が 1 つも無ければ no_targets、一部が無ければ missing_targets で、どちらも合格にしない', (t) => {
  const a = setup(t)
  const ha = driveUntil(a, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  unlinkSync(a.prd)
  completeHand(a, ha)
  const none = caseRecordOf(a, 'prd', 4)
  assert.deepEqual([none.case_coverage.state, none.case_coverage.passed], ['no_targets', false])
  assert.equal(none.findings.length, CASE_ITEMS.length, '場合ごとに行が無いと返す')
  checkFixture('no_targets', a, none)

  const b = setup(t)
  const extra = path.join(b.dir, 'docs', 'prd-extra.md')
  writeFileSync(extra, doc('PRD の補足', ['- 補足: 判定の周期は運用の設定に従う']))
  b.generated = { prd: [b.prd, extra] }
  const hb = driveUntil(b, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  unlinkSync(extra)
  completeHand(b, hb)
  const part = caseRecordOf(b, 'prd', 4)
  // 残ったファイルが全ての場合を持つので指摘は 0 件だが、対象の一部が無いので合格にしない。
  assert.deepEqual([part.findings.length, part.case_coverage.state, part.case_coverage.passed], [0, 'missing_targets', false])
  assert.deepEqual(part.case_coverage.targets.filter((x) => x.role === 'target').map((x) => [x.path, x.sha256 === null]), [[b.prd, false], [extra, true]])
  assertMissingNote(b, hb, extra)
  checkFixture('missing_targets', b, part)

  // 照らす先（PRD）のファイルの一部が無い: 残った PRD と仕様が全ての場合を持っても合格にしない。
  const c = setup(t, { skipPrd: true, extraPrd: [NOTE] })
  const hc = driveUntil(c, (n) => n.stage === 'spec' && isCase(n) && n.hand === 2)
  unlinkSync(c.prdExtra)
  completeHand(c, hc)
  const basis = caseRecordOf(c, 'spec', 2)
  assert.deepEqual([basis.findings.length, basis.case_coverage.state, basis.case_coverage.passed], [0, 'missing_targets', false], JSON.stringify(basis))
  assert.deepEqual(basis.case_coverage.targets.filter((x) => x.role === 'basis').map((x) => [x.path, x.sha256 === null]), [[c.prd, false], [c.prdExtra, true]])
  assertMissingNote(c, hc, c.prdExtra)
  checkFixture('missing_basis', c, basis)
})

test('#596-4: 一部の場合が欠けた設計は checked で落ちた場合を記録し、照合した 0 件だけが passed になる', (t) => {
  const s = setup(t)
  s.design.prd = GOOD.slice(0, 2)
  const h = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 2)
  completeHand(s, h)
  const failed = caseRecordOf(s, 'prd', 2)
  assert.deepEqual([failed.case_coverage.state, failed.case_coverage.passed, failed.case_coverage.failed_cases], ['checked', false, ['F-020/stopped']])
  assert.deepEqual(failed.case_coverage.case_ids, CASE_ITEMS.map((c) => c.id))
  checkFixture('checked_findings', s, failed)

  s.design.prd = GOOD
  const h2 = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 2)
  completeHand(s, h2)
  const ok = caseRecordOf(s, 'prd', 2, 2)
  assert.deepEqual([ok.findings, ok.case_coverage.state, ok.case_coverage.passed, ok.case_coverage.cases], [[], 'checked', true, 3])
  checkFixture('checked_passed', s, ok)
})

test('#596-5: 改訂後の旧版は、記録の対象の指紋が今のファイルと違うことで読め、照合をやり直した記録は新しい指紋を持つ', (t) => {
  const s = setup(t)
  const h = driveUntil(s, (n) => n.stage === 'prd' && isCase(n) && n.hand === 4)
  completeHand(s, h)
  const old = caseRecordOf(s, 'prd', 4)
  assert.equal(old.case_coverage.passed, true)
  const target = old.case_coverage.targets.find((x) => x.role === 'target')
  assert.equal(target.sha256, sha256(s.prd))
  // 合格の後に PRD を改訂する。記録は旧版の指紋のままで、今のファイルと照らせば旧版と分かる。
  writeFileSync(s.prd, doc('PRD', GOOD.slice(1)))
  const stale = caseRecordOf(s, 'prd', 4)
  assert.notEqual(stale.case_coverage.targets.find((x) => x.role === 'target').sha256, sha256(s.prd))
  checkFixture('stale', s, old, { current_sha256: { [s.prd.split(s.dir).join('<ROOT>')]: sha256(s.prd) } })
  // driver も版の違いで照合をやり直し、新しい記録は今の版の指紋と指摘を持つ。
  const again = next(s)
  assert.ok(isCase(again) && again.hand === 4, JSON.stringify(again))
  completeHand(s, again)
  const renewed = caseRecordOf(s, 'prd', 4, again.round)
  assert.equal(renewed.case_coverage.targets.find((x) => x.role === 'target').sha256, sha256(s.prd))
  assert.deepEqual([renewed.case_coverage.state, renewed.case_coverage.passed, renewed.case_coverage.failed_cases], ['checked', false, ['F-020/running']])
})

test('#596-6: 実施の記録は case_coverage の機械の記録だけが持ち、#596 より前の記録（欄の無い記録）も schema を通る', () => {
  const base = { schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'case_coverage', method: 'machine', findings: [] }
  assert.deepEqual(check(FINDINGS_SCHEMA, base), [])
  const cc = {
    state: 'checked', passed: true, cases: 1, case_ids: ['A/one'], failed_cases: [], excluded: [], manifest: { path: '/m.json', digest: '0123456789abcdef' },
    request: { path: '/r.md', sha256: null }, targets: [{ role: 'target', layer: 'prd', path: '/p.md', sha256: 'a'.repeat(64) }],
    versions: { goal: 'gv1', basis: null, target: null, check: null },
  }
  assert.deepEqual(check(FINDINGS_SCHEMA, { ...base, case_coverage: cc }), [])
  const whys = (d) => check(FINDINGS_SCHEMA, d).map((p) => p.why).join(' / ')
  assert.match(whys({ ...base, check: 'design_spec', case_coverage: cc }), /case_coverage は check が case_coverage の machine の記録だけが持つ/)
  assert.match(whys({ ...base, case_coverage: { ...cc, state: 'no_manifest', cases: 0, case_ids: [], manifest: null } }), /passed は state が checked/)
  assert.match(whys({ ...base, case_coverage: { ...cc, state: 'all_excluded', passed: false } }), /cases が 0 になるのは/)
  assert.match(whys({ ...base, findings: [{ id: 'F1', layer: 'prd', severity: 'block', claim: 'x', path: null, quote: '' }], case_coverage: cc }), /passed は state が checked で指摘が 0 件/)
  assert.match(whys({ ...base, case_coverage: { ...cc, targets: [{ ...cc.targets[0], sha256: null }] } }), /checked なのに無いファイル/)
})
