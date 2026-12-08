import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, outsideChanges, readContract } from '../../ledger/scripts/api.mjs'
import {
  IMPL, TESTS, auditStatusFixture, cli, designFixture, driveUntil, e2eReport, openE2e, putFile, setup, setupPower, symlinkEvidence, writeResult,
} from './test-harness.mjs'

test('init: --check が配列でない・空配列なら拒否し、不正 --mode も拒否する', (t) => {
  assert.match(setup(t, { args: ['--check', '"make"'] }).r.error, /配列/)
  assert.match(setup(t, { args: ['--check', '[]'] }).r.error, /配列/)
  assert.equal(setup(t, { args: ['--mode', 'bogus'] }).r.code, 2)
})

test('check の argv を shell なしで実行し、ログを保存して e2e まで完了する', async (t) => {
  // shell メタ文字（; echo INJECTED）が解釈されず 1 引数としてそのまま渡ることを検証
  const checkArgv = JSON.stringify(['node', '-e', 'process.stdout.write(process.argv[1])', 'a; echo INJECTED'])
  const s = setup(t, { args: ['--check', checkArgv] })
  assert.equal(s.r.code, 0, s.r.error)

  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')

  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.checks.passed, true)
  assert.equal(st.checks.results.length, 1)
  assert.equal(st.checks.results[0].code, 0)
  assert.equal(s.readOwn(st.checks.results[0].log), 'a; echo INJECTED')
  assert.equal(st.e2e.outcome, 'passed')
  assert.equal(st.e2e.evidence[0].path, 'evidence/e2e.log')
})

test('check が失敗すると check_failed イベントを残し、e2e へ進まず complete で返す', async (t) => {
  const s = setup(t, { args: ['--check', JSON.stringify(['node', '-e', 'process.stderr.write("boom"); process.exit(1)'])] })
  assert.equal(s.r.code, 0)

  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.checks.passed, false)
  assert.equal(st.e2e, null)
  assert.ok(st.events.some((e) => e.kind === 'check_failed' && e.text.includes('exit 1')))
})

test('next の後・実行中に実装ファイルが変わると run-checks を拒否し、次の next でデッドロックせず回復できる。存在しないコマンドは code:-1、ingest --call checks も拒否', (t) => {
  // 1) next の後に実装ファイルが変わった場合 → run-checks 拒否 → 次の next で新 impl_key に更新されて回復
  const s = setup(t, { args: ['--check', JSON.stringify(['node', '-v'])] })
  assert.equal(s.r.code, 0)
  assert.equal(cli('next', '--state', s.state).step, 'checks')
  // checks 待ち中に ingest --call checks を呼んでも拒否される
  const badIngestFile = path.join(s.d, 'bad-ingest.json')
  writeFileSync(badIngestFile, JSON.stringify({ agents: [] }))
  const bi = cli('ingest', '--state', s.state, '--call', 'checks', '--result', badIngestFile)
  assert.equal(bi.code, 2)
  assert.match(bi.error, /run-checks/)

  s.writeRepo('src/app.mjs', 'console.log("changed")\n')
  const rc = cli('run-checks', '--state', s.state)
  assert.equal(rc.code, 2)
  assert.match(rc.error, /変わった/)
  // デッドロックせず next → run-checks が通る
  assert.equal(cli('next', '--state', s.state).step, 'checks')
  assert.equal(cli('run-checks', '--state', s.state).passed, true)

  // 2) check 実行中に実装ファイルが書き換わった場合も既存ログを上書きせず記録を拒否し、次の next で回復
  const mutScript = 'process.stdout.write("tampered-log"); require("node:fs").writeFileSync("src/app.mjs", "console.log(999)\\n")'
  const s2 = setup(t, { args: ['--check', JSON.stringify(['node', '-e', mutScript])] })
  assert.equal(cli('next', '--state', s2.state).step, 'checks')
  const rc2 = cli('run-checks', '--state', s2.state)
  assert.equal(rc2.code, 2)
  assert.match(rc2.error, /実行中/)
  assert.equal(readContract(s2.state, KIND.VERIFY_STATUS).checks.passed, null)
  assert.throws(() => s2.readOwn('checks/C1.log'))

  // 3) 存在しないコマンド（ENOENT）は code: -1 かつ check_failed
  const s3 = setup(t, { args: ['--check', JSON.stringify(['__nonexistent_binary_loom_verify__'])] })
  assert.equal(cli('next', '--state', s3.state).step, 'checks')
  const rc3 = cli('run-checks', '--state', s3.state)
  assert.equal(rc3.code, 0)
  assert.equal(rc3.passed, false)
  assert.equal(rc3.results[0].code, -1)
})

test('完了条件 1: 後片付けで証拠ファイルを消した fixture・空ファイル・cleanup_done:false・範囲外パスを受理しない', async (t) => {
  // 1) 証拠を書いた後に後片付けで消して提出 → 拒否され needs_input になる
  const s = setup(t)
  assert.equal(s.r.code, 0)
  const r = await s.drive({
    e2e: ({ writeEvidence, removeEvidence }) => {
      writeEvidence('e2e.log', 'run output\n')
      removeEvidence('e2e.log') // 後片付けで誤って証拠を消してしまう
      return { outcome: 'passed', summary: '実行した', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: '消えたログ' }], notes: '', reasons: [], mutants: [] }
    },
  })
  assert.equal(r.stop.stop, 'needs_input')
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.e2e, null)
  assert.ok(st.events.some((e) => e.kind === 'rejected_output' && e.text.includes('証拠ファイルが残っていないか空')))

  // 2) 空ファイル・cleanup_done:false・パストラバーサルも拒否
  const s2 = setup(t)
  const n = cli('next', '--state', s2.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s2.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  const q = cli('query', '--state', s2.state, '--call', n.call_id, '--worker', w.id, '--task', 'e2e')
  putFile(q.inputs.evidence_dir, 'empty.log', '   \n')
  symlinkEvidence(q.inputs.evidence_dir, 'sym.log', '../ledger.json')
  writeResult(c.tasks[0].result_path, {
    outcome: 'passed', summary: 'ok', commands: [], cleanup_done: false,
    evidence: [
      { path: 'evidence/empty.log', description: '空' },
      { path: 'evidence/sym.log', description: 'symlink' },
      { path: '../escape.log', description: '外' },
    ],
    notes: '',
    reasons: [],
    mutants: [],
  })
  const sub = cli('submit', '--state', s2.state, '--call', n.call_id, '--worker', w.id, '--task', 'e2e')
  assert.equal(sub.ok, false)
  assert.ok(sub.problems.some((p) => p.includes('cleanup_done')))
  assert.ok(sub.problems.some((p) => p.includes('evidence/empty.log')))
  assert.ok(sub.problems.some((p) => p.includes('evidence/sym.log')))
  assert.ok(sub.problems.some((p) => p.includes('evidence/ 配下')))
})

test('検証中に実行役が repo ファイルを改変すると write_outside で拒否される', async (t) => {
  const s = setup(t)
  const r = await s.drive({
    e2e: ({ writeEvidence }) => {
      s.writeRepo('src/app.mjs', 'console.log("tampered by verifier")\n')
      writeEvidence('e2e.log', 'ok\n')
      return { outcome: 'passed', summary: 'ok', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: 'log' }], notes: '', reasons: [], mutants: [] }
    },
  })
  assert.equal(r.stop.stop, 'needs_input')
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.e2e, null)
  assert.ok(st.events.some((e) => e.kind === 'write_outside' && e.text.includes('src/app.mjs')))
})

test('文書のみの成果物は outcome: not_applicable で証拠 0 件でも開示して完了し、outcome: failed は verify_failed を記録する', async (t) => {
  const s1 = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'doc', title: '文書', responsibility: '説明', paths: ['README.md'], tests: [], test_uses: [], depends_on: [], covers: ['AC1'], design_hash: 'h-doc-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
    repoFiles: { 'README.md': '# doc\n' },
  })
  const r1 = await s1.drive({
    e2e: () => ({ outcome: 'not_applicable', summary: '文書のみの成果物のため実行の対象なし', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [] }),
  })
  assert.equal(r1.stop.stop, 'complete')
  assert.equal(readContract(s1.state, KIND.VERIFY_STATUS).e2e.outcome, 'not_applicable')

  const s2 = setup(t)
  const r2 = await s2.drive({
    e2e: ({ writeEvidence }) => {
      writeEvidence('fail.log', 'TypeError: boom\n')
      return { outcome: 'failed', summary: '起動時に TypeError', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/fail.log', description: 'エラーログ' }], notes: '', reasons: [], mutants: [] }
    },
  })
  assert.equal(r2.stop.stop, 'complete')
  const st2 = readContract(s2.state, KIND.VERIFY_STATUS)
  assert.equal(st2.e2e.outcome, 'failed')
  assert.ok(st2.events.some((e) => e.kind === 'verify_failed'))
})

test('振る舞いの指摘の再現（repro）: AUDIT_STATUS から behavior かつ evidence_level < 4 のみを取り込み、reproduced / not_reproduced を記録する', async (t) => {
  const audit = auditStatusFixture([
    { id: 'F1', claim: '空入力で落ちる', layer: '実装', severity: 'high', evidence_level: 2, claim_kind: 'behavior', paths: ['src/app.mjs'], groups: [] },
    { id: 'F2', claim: '設計書の表記ゆれ', layer: '詳細設計', severity: 'low', evidence_level: 2, claim_kind: 'doc_mismatch', paths: ['docs/U1.md'], groups: [] },
    { id: 'F3', claim: '既に再現済みの振る舞い', layer: '実装', severity: 'high', evidence_level: 4, claim_kind: 'behavior', paths: ['src/app.mjs'], groups: [] },
    { id: 'F4', claim: '再現しない仮説', layer: '実装', severity: 'medium', evidence_level: 3, claim_kind: 'behavior', paths: ['src/app.mjs'], groups: [] },
  ])
  const s = setup(t, { auditStatus: audit, args: ['--mode', 'repro', '--phase', 'impl'] })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(s.r.repro_queued, 2) // F1 と F4 のみ

  const r = await s.drive({
    repro: ({ task, writeEvidence }) => {
      if (task.id === 'F1') {
        writeEvidence('f1.log', 'repro F1 exit 1\n')
        return { finding_id: 'F1', verdict: 'reproduced', evidence_level: 5, command: 'node src/app.mjs ""', summary: '空入力でクラッシュ再現', cleanup_done: true, evidence: [{ path: 'evidence/f1.log', description: '再現ログ' }], notes: '' }
      }
      return { finding_id: 'F4', verdict: 'not_reproduced', evidence_level: 3, command: 'node src/app.mjs test', summary: '再現せず', cleanup_done: true, evidence: [], notes: '' }
    },
  })
  assert.equal(r.stop.stop, 'complete')
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.repro.length, 2)
  assert.equal(st.repro.find((x) => x.finding_id === 'F1').verdict, 'reproduced')
  assert.equal(st.repro.find((x) => x.finding_id === 'F1').evidence_level, 5)
  assert.equal(st.repro.find((x) => x.finding_id === 'F4').verdict, 'not_reproduced')

  // impl_key が変わると旧実装の repro 結果は無効化され、同じ F1 を再再現できる
  s.writeRepo('src/app.mjs', 'console.log("fixed")\n')
  const fFile = path.join(s.d, 'findings.json')
  writeFileSync(fFile, JSON.stringify({ findings: [{ id: 'F1', claim: '空入力で落ちる', claim_kind: 'behavior', evidence_level: 2, paths: ['src/app.mjs'] }] }))
  const re = cli('repro', '--state', s.state, '--file', fFile)
  assert.equal(re.code, 0)
  assert.deepEqual(re.added, ['F1'])
  const r2 = await s.drive({
    repro: ({ task }) => ({
      finding_id: task.id,
      verdict: task.id === 'F1' ? 'not_reproduced' : 'not_applicable',
      evidence_level: 3,
      command: 'node src/app.mjs ""',
      summary: task.id === 'F1' ? '修正後は再現せず' : '対象外',
      cleanup_done: true,
      evidence: [],
      notes: '',
    }),
  })
  assert.equal(r2.stop.stop, 'complete')
  const st2 = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st2.repro.find((x) => x.finding_id === 'F1').verdict, 'not_reproduced')
  assert.equal(st2.repro.find((x) => x.finding_id === 'F4').verdict, 'not_applicable')

  // repro 異常系: reproduced で evidence_level<=3 / command 空 / 証拠無し、not_reproduced で evidence_level>=4 を拒否
  const badFile = path.join(s.d, 'bad-repro.json')
  writeFileSync(badFile, JSON.stringify([{ id: 'F9', claim: '異常系確認', claim_kind: 'behavior', evidence_level: 2, paths: ['src/app.mjs'] }]))
  const s3 = setup(t, { args: ['--mode', 'repro', '--file', badFile] })
  const n = cli('next', '--state', s3.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s3.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s3.state, '--call', n.call_id, '--worker', w.id, '--task', 'F9')
  writeResult(c.tasks[0].result_path, { finding_id: 'F9', verdict: 'reproduced', evidence_level: 3, command: '', summary: 'bad', cleanup_done: false, evidence: [], notes: '' })
  const sub = cli('submit', '--state', s3.state, '--call', n.call_id, '--worker', w.id, '--task', 'F9')
  assert.equal(sub.ok, false)
  assert.ok(sub.problems.some((p) => p.includes('4 または 5')))
  assert.ok(sub.problems.some((p) => p.includes('command')))
  assert.ok(sub.problems.some((p) => p.includes('証拠')))

  // 上限まで試行した指摘を同じ契約で repro し直しても added は空のままで、attempts:<id> の needs_input が維持される
  const s4 = setup(t, { args: ['--mode', 'repro', '--file', badFile] })
  const r4 = await s4.drive({
    repro: () => ({ finding_id: 'F9', verdict: 'reproduced', evidence_level: 3, command: '', summary: 'bad', cleanup_done: false, evidence: [], notes: '' }),
  })
  assert.equal(r4.stop.stop, 'needs_input')
  assert.equal(r4.stop.questions[0].id, 'attempts:F9')
  const re4 = cli('repro', '--state', s4.state, '--file', badFile)
  assert.equal(re4.code, 0)
  assert.deepEqual(re4.added, [])
  const next4 = cli('next', '--state', s4.state)
  assert.equal(next4.stop, 'needs_input')
  assert.equal(next4.questions[0].id, 'attempts:F9')
})

test('mode: full で e2e 完了後に同一 Workflow 内で repro へ promoteWave する遷移', async (t) => {
  const audit = auditStatusFixture([
    { id: 'F1', claim: '振る舞い指摘', layer: '実装', severity: 'high', evidence_level: 2, claim_kind: 'behavior', paths: ['src/app.mjs'], groups: [] },
  ])
  const s = setup(t, { auditStatus: audit, args: ['--mode', 'full', '--phase', 'impl'] })
  assert.equal(s.r.code, 0)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  // 1 回の Workflow 呼び出しの中で e2e → repro へ波が進んでいる
  assert.equal(r.steps.length, 1)
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.e2e.outcome, 'passed')
  assert.equal(st.repro.length, 1)
  assert.equal(st.repro[0].verdict, 'reproduced')
})

test('実装変更での自動再実行、blocked (cause: failure) 再開時の env_tries 戻し、answer / dismiss / config / hint / limit', async (t) => {
  const s = setup(t, { args: ['--check', JSON.stringify(['node', '-v']), '--max-agents-total', '2'] })
  assert.equal(cli('hint', '--state', s.state, '--text', 'タイムアウト注意').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  // 実装ファイルを変えると impl_key が変わり checks → e2e が再実行対象になる
  s.writeRepo('src/app.mjs', 'console.log("v2")\n')
  assert.equal(cli('next', '--state', s.state).step, 'checks')
  assert.equal(cli('run-checks', '--state', s.state).passed, true)

  // max-agents-total を 1 に下げると limit → config で拡張
  assert.equal(cli('config', '--state', s.state, '--max-agents-total', '1').code, 0)
  assert.equal(cli('next', '--state', s.state).stop, 'limit')
  assert.equal(cli('config', '--state', s.state, '--max-agents-total', '10').code, 0)

  // 空 agents: [] + 環境失敗で blocked (cause: failure) → 再開で env_tries が戻る
  const n1 = cli('next', '--state', s.state)
  const f1 = path.join(s.d, 'e1.json')
  writeFileSync(f1, JSON.stringify({ agents: [] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n1.call_id, '--result', f1).code, 0)
  const n2 = cli('next', '--state', s.state)
  const w = n2.args.wave.rows[0]
  cli('claim', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--wave', String(n2.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--task', 'e2e')
  const f2 = path.join(s.d, 'e2.json')
  writeFileSync(f2, JSON.stringify({ agents: [{ role: w.role, label: `${w.role}-${w.id}`, model: w.model, effort: w.effort, stage: w.stage, wave: n2.args.wave.id, ok: false }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n2.call_id, '--result', f2).code, 0)
  const blk = cli('next', '--state', s.state)
  assert.equal(blk.stop, 'blocked')
  assert.equal(blk.cause, 'failure')

  // 試行上限で needs_input → answer で再開 → 再び試行上限 → dismiss で再開して完了
  const rFail = await s.drive({
    e2e: () => ({ outcome: 'passed', summary: '証拠無し', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [] }),
  })
  assert.equal(rFail.stop.stop, 'needs_input')
  assert.equal(rFail.stop.questions[0].id, 'attempts:e2e')
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:e2e', '--text', '証拠ファイルを残すこと').code, 0)

  const rFail2 = await s.drive({
    e2e: () => ({ outcome: 'passed', summary: '証拠無し 2', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [] }),
  })
  assert.equal(rFail2.stop.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', s.state, '--id', 'attempts:e2e', '--reason', 'やり直し許可').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')
})

// ================ テストの検出力（#326）: 実装の前の実行（before） ================
// references/design.md「テストの検出力（#326）」の「負例のテスト」の「実装の前の実行」の表。テストの argv は repo 直下の偽の道具（test-harness の toolText）。

const status = (s) => readContract(s.state, KIND.VERIFY_STATUS)
const unseenText = (st) => (st.unseen || []).map((u) => `${u.what} ${u.why}`)
const testFailed = (st) => st.events.filter((e) => e.kind === 'test_failed')
const resultOf = (st, p) => st.before.results.find((r) => r.path === p)
// T = add（実装が無いと落ちる）・vacuous（何も確かめない）、test_uses = smoke（期待の変わらない既存のテスト）。
const BEFORE_FILES = { 'src/add.test.mjs': TESTS.add, 'src/vacuous.test.mjs': TESTS.vacuous, 'src/smoke.test.mjs': TESTS.vacuous }
const BEFORE_UNITS = [{ tests: ['src/add.test.mjs', 'src/vacuous.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
const beforeRun = (t, extra = {}) => setupPower(t, { files: BEFORE_FILES, units: BEFORE_UNITS, args: ['--mode', 'before'], ...extra })

test('#326 before: テストの argv が無い run で before を頼むと、流さずに before: null で complete し、unseen に「テストの argv が無い」を載せる', async (t) => {
  const s = setupPower(t, { files: BEFORE_FILES, units: BEFORE_UNITS, test: false })
  assert.equal(s.r.code, 0, s.r.error)
  const b = cli('before', '--state', s.state)
  assert.equal(b.code, 0, b.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'complete')
  const st = status(s)
  assert.equal(st.before, null)
  assert.ok(unseenText(st).some((x) => x.includes('テストの argv が無い')), JSON.stringify(st.unseen))
  assert.deepEqual(s.runs(), [])
})

test('#326 before: test の契約が無いか complete でなければ before を拒み（終了状態 2）、complete なら受ける', (t) => {
  const s = setupPower(t, { files: BEFORE_FILES, units: BEFORE_UNITS, testStatus: null })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(cli('before', '--state', s.state).code, 2, 'test の契約が無い')
  s.putTest({ stop: 'needs_input' })
  assert.equal(cli('before', '--state', s.state).code, 2, 'test の契約が complete でない')
  s.putTest()
  const ok = cli('before', '--state', s.state)
  assert.equal(ok.code, 0, ok.error)
  assert.equal(cli('next', '--state', s.state).step, 'before')
})

test('#326 before: 比べる元（T を全て除いた写し）が 0 以外なら readable: false、results は空、unseen に理由とログ、出来事なしで complete', async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/smoke.test.mjs': "throw new Error('既存のテストが落ちる')\n" } })
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.deepEqual(st.before.results, [])
  assert.notEqual(st.before.baseline.code, 0)
  assert.ok(st.before.baseline.log)
  assert.ok(unseenText(st).some((x) => x.includes(st.before.baseline.log)), JSON.stringify(st.unseen))
  assert.deepEqual(testFailed(st), [])
  assert.equal(s.runs().length, 1, '個別の実行をしない')
})

test('#326 before: f だけを置いて 0 以外は ok: true（hash は契約の hash）、0 は ok: false と test_failed、test_uses は results に無く全ての実行で写しにあり、repo は変わらない', async (t) => {
  const s = beforeRun(t)
  assert.equal(s.r.code, 0, s.r.error)
  const contract = readContract(s.state, KIND.TEST_STATUS)
  const hashOf = Object.fromEntries(contract.units.flatMap((u) => u.tests_hash).map((x) => [x.path, x.hash]))
  const repoBefore = s.repoHashes()
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.mode, 'before')
  assert.equal(st.before.readable, true)
  assert.equal(st.before.baseline.code, 0)
  assert.deepEqual(st.before.tests_hash, [{ path: 'src/add.test.mjs', hash: hashOf['src/add.test.mjs'] }, { path: 'src/vacuous.test.mjs', hash: hashOf['src/vacuous.test.mjs'] }])
  // 落ちたファイル
  const add = resultOf(st, 'src/add.test.mjs')
  assert.equal(add.unit, 'U1')
  assert.notEqual(add.code, 0)
  assert.equal(add.ok, true)
  assert.equal(add.hash, hashOf['src/add.test.mjs'])
  assert.equal(add.reason, null)
  assert.match(s.readOwn(add.log), /add\(1, 2\) が 3 を返さない/)
  // 通ったファイル
  const vac = resultOf(st, 'src/vacuous.test.mjs')
  assert.equal(vac.code, 0)
  assert.equal(vac.ok, false)
  assert.equal(vac.hash, hashOf['src/vacuous.test.mjs'])
  const ev = testFailed(st)
  assert.equal(ev.length, 1)
  assert.equal(ev[0].unit, 'U1')
  assert.equal(ev[0].ref, 'src/vacuous.test.mjs')
  // test_uses
  assert.equal(resultOf(st, 'src/smoke.test.mjs'), undefined)
  const runs = s.runs()
  assert.equal(runs.length, 1 + 2, '1 + |T| 回流す')
  for (const run of runs) assert.ok(run.files.includes('src/smoke.test.mjs'), JSON.stringify(run))
  assert.deepEqual(runs[0].files, ['src/smoke.test.mjs'], '比べる元は T を全て除く')
  assert.deepEqual(runs.slice(1).map((x) => x.files.filter((f) => f !== 'src/smoke.test.mjs')), [['src/add.test.mjs'], ['src/vacuous.test.mjs']], 'T の path の順に 1 つずつ戻す')
  assert.ok(runs.every((x) => x.cwd !== s.repo), 'repo のままでなく写しで流す')
  // 実行の後の repo
  assert.deepEqual(outsideChanges(repoBefore, new Set()), [])
  assert.deepEqual(Object.keys(s.repoHashes()).sort(), Object.keys(repoBefore).sort())
})

test('#326 before: 流す前に repo の T の hash が test の契約と違えば、流さず blocked（cause: input）', (t) => {
  const s = beforeRun(t)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  s.writeRepo('src/vacuous.test.mjs', '// 契約の後に書き換えた\n')
  cli('run-tests', '--state', s.state)
  const st = status(s)
  assert.equal(st.stopped.stop, 'blocked')
  assert.equal(st.stopped.cause, 'input')
  assert.equal(st.before, null)
  assert.deepEqual(s.runs(), [])
})

test('#326 before: 流している間に repo の実装のファイルが変わると記録せず pending を捨て、blocked にならず、次の next から回復する', (t) => {
  const s = beforeRun(t, { init: false, testStatus: null })
  s.writeRepo('src/vacuous.test.mjs', `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(`${s.repo}/src/app.mjs`)}, 'export const changed = 1\\n')\n`)
  s.putTest()
  assert.equal(cli(...s.initArgv).code, 0)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  cli('run-tests', '--state', s.state)
  assert.ok(s.runs().length > 1, '流した')
  const st = status(s)
  assert.equal(st.before, null, '記録しない')
  assert.notEqual(st.stopped && st.stopped.stop, 'blocked')
  assert.equal(st.pending, null, 'pending を捨てる')
  assert.equal(cli('next', '--state', s.state).step, 'before', '次の next から回復する')
})

test('#326 before: before の後に test の契約の tests_hash が変わると、次の before で step: before をもう一度返す', async (t) => {
  const s = beforeRun(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(cli('next', '--state', s.state).stop, 'complete', '同じ指紋なら流し直さない')
  s.writeRepo('src/vacuous.test.mjs', '// 書き直した。まだ何も確かめない\n')
  s.putTest()
  assert.equal(cli('before', '--state', s.state).code, 0)
  assert.equal(cli('next', '--state', s.state).step, 'before')
})

test('#326 before: before の後に full を頼むと before の結果が残り、step: checks が返る（テストの argv が check に入る）', async (t) => {
  const s = beforeRun(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const kept = status(s).before
  const f = cli('full', '--state', s.state)
  assert.equal(f.code, 0, f.error)
  assert.equal(cli('next', '--state', s.state).step, 'checks')
  const st = status(s)
  assert.equal(st.mode, 'full')
  assert.deepEqual(st.before, kept)
})

test('#326 before: stateDir が repo の中で --test つきの init を単独で流すと init は受け、before は copyIn の拒否で readable: false・unseen、blocked にならない', async (t) => {
  const s = beforeRun(t, { stateInRepo: true })
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.ok(st.unseen.length > 0)
  assert.deepEqual(s.runs(), [])
})

test('#326 before: 前の回の写しに余分なファイルがあっても、写しを作り直して余分なファイルの無い状態で流す', async (t) => {
  const s = beforeRun(t)
  s.putWork('src/stale.test.mjs', "throw new Error('前の回の写しが残っている')\n")
  s.putWork('stale.txt', 'old\n')
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, true)
  assert.equal(resultOf(st, 'src/vacuous.test.mjs').ok, false)
  assert.ok(s.runs().every((x) => !x.files.includes('src/stale.test.mjs')))
  assert.ok(!s.workFiles().includes('stale.txt'))
})

test('#326 before: repo の木の中を指す symlink は link のまま写り、流れる', async (t) => {
  const s = beforeRun(t, {
    init: false,
    files: {
      ...BEFORE_FILES,
      'src/data.txt': 'data\n',
      'src/smoke.test.mjs': "import { lstatSync } from 'node:fs'\nif (!lstatSync('src/link.txt').isSymbolicLink()) throw new Error('link が link のまま写っていない')\n",
    },
  })
  s.linkRepo('src/link.txt', 'data.txt')
  assert.equal(cli(...s.initArgv).code, 0)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, true)
  assert.equal(st.before.baseline.code, 0)
  assert.equal(resultOf(st, 'src/add.test.mjs').ok, true)
  assert.ok(s.isWorkLink('src/link.txt'))
})

for (const [what, target] of [['repo の外を指す symlink', (s) => `${s.d}/outside.txt`], ['壊れた symlink', () => 'missing.txt']]) {
  test(`#326 before: ${what} があれば写さず readable: false、unseen にその path、blocked にならず、写しに何も無い`, async (t) => {
    const s = beforeRun(t, { init: false })
    putFile(s.d, 'outside.txt', 'outside\n')
    s.linkRepo('src/out.txt', target(s))
    assert.equal(cli(...s.initArgv).code, 0)
    const r = await s.drive({})
    assert.equal(r.stop.stop, 'complete')
    const st = status(s)
    assert.equal(st.before.readable, false)
    assert.ok(unseenText(st).some((x) => x.includes('src/out.txt')), JSON.stringify(st.unseen))
    assert.deepEqual(s.workFiles(), [])
    assert.deepEqual(s.runs(), [])
  })
}

test('#326 before: 同じファイルが 2 回の実行で同じく通ると、ログの path は違っても 2 つの出来事の本文が同じ', async (t) => {
  const s = beforeRun(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const log1 = resultOf(status(s), 'src/vacuous.test.mjs').log
  s.writeRepo('src/add.test.mjs', `${TESTS.add}// 書き直した\n`)
  s.putTest()
  assert.equal(cli('before', '--state', s.state).code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const st = status(s)
  assert.notEqual(resultOf(st, 'src/vacuous.test.mjs').log, log1)
  const ev = testFailed(st).filter((e) => e.ref === 'src/vacuous.test.mjs')
  assert.equal(ev.length, 2)
  assert.equal(ev[0].text, ev[1].text)
})

test('#326 before: f が時間切れか signal で終わると code: null・ok: null、unseen に載り、出来事を残さない', async (t) => {
  const s = beforeRun(t, {
    files: { ...BEFORE_FILES, 'src/hang.test.mjs': TESTS.killed },
    units: [{ tests: ['src/add.test.mjs', 'src/hang.test.mjs'], test_uses: ['src/smoke.test.mjs'] }],
  })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  const hang = resultOf(st, 'src/hang.test.mjs')
  assert.equal(hang.code, null)
  assert.equal(hang.ok, null)
  assert.ok(unseenText(st).some((x) => x.includes('src/hang.test.mjs')), JSON.stringify(st.unseen))
  assert.deepEqual(testFailed(st), [])
  assert.equal(resultOf(st, 'src/add.test.mjs').ok, true)
})

test('#326 before: 比べる元が時間切れか signal で終わると readable: false', async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/smoke.test.mjs': TESTS.killed } })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.equal(st.before.baseline.code, null)
  assert.deepEqual(st.before.results, [])
})

// ================ テストの検出力（#326）: 実装の後（full）の変異と落ちた理由 ================
// 同じ表の「実装の後」。T = add（実装が無いと固定の文で落ちる）・hang（実装が無い間だけ signal で止まる）、test_uses = smoke（実装があれば import する既存のテスト）。

const SMOKE = "import { existsSync } from 'node:fs'\nif (existsSync('src/app.mjs')) await import('./app.mjs')\n"
const AFTER_FILES = { 'src/add.test.mjs': TESTS.add, 'src/hang.test.mjs': TESTS.killedUntilImpl, 'src/smoke.test.mjs': SMOKE }
const AFTER_UNITS = [{ tests: ['src/add.test.mjs', 'src/hang.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
const ADD_QUOTE = 'add(1, 2) が 3 を返さない'
const INTENDED = { path: 'src/add.test.mjs', verdict: 'intended', quote: ADD_QUOTE }
const mutant = (find, replace, extra = {}) => ({ unit: 'U1', path: 'src/app.mjs', find, replace, why: `${find} を ${replace} に変えると add の結果か読み込みが壊れる`, ...extra })
const CHECK = JSON.stringify(['node', '-e', 'process.exit(0)'])

// before を流し、実装を置いて full を頼んだ run。
async function toFull(t, { files = AFTER_FILES, units = AFTER_UNITS, impl = IMPL, extraImpl = {}, init = true, prepare = null } = {}) {
  const s = setupPower(t, { files, units, args: ['--mode', 'before', '--check', CHECK], init: false, testStatus: null })
  if (prepare) prepare(s)
  s.putTest()
  const r0 = cli(...s.initArgv)
  assert.equal(r0.code, 0, r0.error)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  s.writeRepo('src/app.mjs', impl)
  for (const [rel, text] of Object.entries(extraImpl)) s.writeRepo(rel, text)
  if (init) assert.equal(cli('full', '--state', s.state).code, 0)
  return s
}
const e2eWith = (extra) => ({ writeEvidence }) => {
  writeEvidence('e2e.log', 'exit 0: ok\n')
  return e2eReport(extra)
}

test('#326 full: テストの argv（T1、check の最後）が実装の後に落ちると checks.passed: false、e2e・mutants に進まず complete', async (t) => {
  const s = await toFull(t, { impl: 'export const add = (a, b) => a - b\n' })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.checks.passed, false)
  assert.equal(st.checks.results.at(-1).id, 'T1')
  assert.deepEqual(st.checks.results.at(-1).argv, ['node', 'tool.mjs'])
  assert.notEqual(st.checks.results.at(-1).code, 0)
  assert.equal(st.e2e, null)
  assert.equal(st.mutants, null)
})

test('#326 full: 受理される提出（reasons の intended と mutants）を受け、before.results に理由を付ける', async (t) => {
  const s = await toFull(t)
  const n = await driveUntil(s.state, 'e2e', {}, { out: s.d })
  assert.equal(n.step, 'e2e')
  const { submit } = openE2e(s.state)
  const sub = submit({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] })
  assert.equal(sub.ok, true, JSON.stringify(sub.problems))
})

const BAD_REASONS = [
  ['判定の要るファイルの抜け', []],
  ['判定の要らない code: null（時間切れ）の行への判定', [INTENDED, { path: 'src/hang.test.mjs', verdict: 'environment', quote: ADD_QUOTE }]],
  ['知らない path', [INTENDED, { path: 'src/nope.test.mjs', verdict: 'intended', quote: ADD_QUOTE }]],
  ['閉集合の外の verdict', [{ ...INTENDED, verdict: 'maybe' }]],
  ['ログに逐語でない quote', [{ ...INTENDED, quote: 'add(1, 2) は 4 を返した、というログ' }]],
]
for (const [what, reasons] of BAD_REASONS) {
  test(`#326 full: reasons に「${what}」があれば提出を拒む`, async (t) => {
    const s = await toFull(t)
    await driveUntil(s.state, 'e2e', {}, { out: s.d })
    const { submit } = openE2e(s.state)
    const sub = submit({ reasons, mutants: [] })
    assert.equal(sub.ok, false)
  })
}

test('#326 full: hash が今の test の契約と違う結果（実装の後に書き直したテスト）への判定は拒み、判定しない提出は受ける', async (t) => {
  const s = await toFull(t)
  s.writeRepo('src/add.test.mjs', `${TESTS.add}// 実装の後に書き直した\n`)
  s.putTest()
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [INTENDED], mutants: [] }).ok, false, '要らない判定')
  const ok = submit({ reasons: [], mutants: [] })
  assert.equal(ok.ok, true, JSON.stringify(ok.problems))
})

test('#326 full: reasons の defect は出来事 test_failed（unit・ref）、environment は unseen で出来事なし', async (t) => {
  const twoFiles = {
    ...AFTER_FILES,
    'src/sub.test.mjs': "const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(2, 2) !== 4) throw new Error('add(2, 2) が 4 を返さない')\n",
  }
  const units = [{ tests: ['src/add.test.mjs', 'src/hang.test.mjs', 'src/sub.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
  const s = await toFull(t, { files: twoFiles, units })
  const r = await s.drive({
    e2e: e2eWith({
      reasons: [
        { path: 'src/add.test.mjs', verdict: 'defect', quote: ADD_QUOTE },
        { path: 'src/sub.test.mjs', verdict: 'environment', quote: 'add(2, 2) が 4 を返さない' },
      ],
      mutants: [mutant('a + b', 'a - b')],
    }),
  })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(resultOf(st, 'src/add.test.mjs').reason.verdict, 'defect')
  assert.equal(resultOf(st, 'src/sub.test.mjs').reason.verdict, 'environment')
  const ev = testFailed(st)
  assert.ok(ev.some((e) => e.unit === 'U1' && e.ref === 'src/add.test.mjs'), JSON.stringify(st.events))
  assert.ok(!ev.some((e) => e.ref === 'src/sub.test.mjs'))
  assert.ok(unseenText(st).some((x) => x.includes('src/sub.test.mjs')), JSON.stringify(st.unseen))
})

const BAD_MUTANTS = [
  ['単位ごとに 4 件以上', [mutant('a + b', 'a - b'), mutant('(a, b)', '(b, a)'), mutant('label', 'name'), mutant('"app"', '"x"')]],
  ['path がその単位の paths の外（テストのファイル）', [mutant('a + b', 'a - b', { path: 'src/add.test.mjs' })]],
  ['find が 0 回現れる', [mutant('a * b', 'a - b')]],
  ['find が 2 回以上現れる', [mutant('export const', 'const')]],
  ['replace が find と同じ', [mutant('a + b', 'a + b')]],
]
for (const [what, mutants] of BAD_MUTANTS) {
  test(`#326 full: mutants が「${what}」なら提出を拒む`, async (t) => {
    const s = await toFull(t)
    await driveUntil(s.state, 'e2e', {}, { out: s.d })
    const { submit } = openE2e(s.state)
    assert.equal(submit({ reasons: [INTENDED], mutants }).ok, false)
  })
}

test('#326 full: テストの argv が無い run で mutants を 1 件以上出すと拒み、空なら受ける', async (t) => {
  const s = setup(t)
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [], mutants: [mutant('console.log', 'console.error')] }).ok, false)
  const ok = submit({ reasons: [], mutants: [] })
  assert.equal(ok.ok, true, JSON.stringify(ok.problems))
})

test('#326 full: path が依存先の単位の paths で、別の単位の test_uses にもある変異は、持ち主の単位の変異として受ける', async (t) => {
  const files = {
    'src/add.test.mjs': TESTS.add,
    'src/b.test.mjs': "const m = await import('./b.mjs').catch(() => null)\nif (!m || m.twice(2) !== 4) throw new Error('twice(2) が 4 を返さない')\n",
  }
  const units = [
    { id: 'U1', paths: ['src/app.mjs'], tests: ['src/add.test.mjs'] },
    { id: 'U2', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], test_uses: ['src/app.mjs'], depends_on: ['U1'] },
  ]
  const s = await toFull(t, { files, units, extraImpl: { 'src/b.mjs': "import { add } from './app.mjs'\nexport const twice = (x) => add(x, x)\n" } })
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  const sub = submit({
    reasons: [INTENDED, { path: 'src/b.test.mjs', verdict: 'intended', quote: 'twice(2) が 4 を返さない' }],
    mutants: [mutant('a + b', 'a - b')],
  })
  assert.equal(sub.ok, true, JSON.stringify(sub.problems))
})

test('#326 full: T のファイルを持つ単位に変異が 0 件なら受け、unseen に「単位に変異を当てていない」を載せる', async (t) => {
  const s = await toFull(t)
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.ok(unseenText(st).some((x) => x.includes('U1') && x.includes('変異を当てていない')), JSON.stringify(st.unseen))
})

test('#326 full: 変異を当てない写しが 0 以外なら mutants.readable: false、unseen、変異を流さない', async (t) => {
  const files = {
    ...AFTER_FILES,
    'src/smoke.test.mjs': `import { existsSync } from 'node:fs'\nif (existsSync('src/app.mjs') && process.cwd().endsWith(${JSON.stringify(path.join('verify', 'work'))})) throw new Error('写しでは落ちる')\n`,
  }
  const s = await toFull(t, { files })
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.mutants.readable, false)
  assert.deepEqual(st.mutants.results, [])
  assert.ok(st.unseen.length > 0)
  assert.equal(s.runs().filter((x) => x.cwd.endsWith(path.join('verify', 'work')) && x.files.includes('src/add.test.mjs') && x.files.includes('src/hang.test.mjs')).length, 1, '変異を当てない写しだけを流す')
})

test('#326 full: 変異ごとに、1 が 0 なら survived と test_failed、1 が 0 以外で 2 が 0 なら killed、2 も 0 以外（全てを落とす変異）なら unattributed。変異の後の写しは repo と同じに戻る', async (t) => {
  const s = await toFull(t)
  const survive = mutant('export const label = "app"', 'export const label = "changed"')
  const kill = mutant('a + b', 'a - b')
  const breakAll = mutant('export const add = (a, b) => a + b', 'export const add = (a, b) => a + b +')
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [breakAll, survive, kill] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.mutants.readable, true)
  assert.equal(st.mutants.key, st.impl_key)
  assert.equal(st.mutants.baseline.code, 0)
  const verdictOf = (m) => st.mutants.results.find((x) => x.why === m.why).verdict
  assert.equal(verdictOf(survive), 'survived')
  assert.equal(verdictOf(kill), 'killed')
  assert.equal(verdictOf(breakAll), 'unattributed')
  assert.ok(st.mutants.results.every((x) => x.unit === 'U1' && x.path === 'src/app.mjs' && Array.isArray(x.logs) && x.logs.length >= 1))
  const ev = testFailed(st)
  assert.equal(ev.length, 1, JSON.stringify(st.events))
  assert.equal(ev[0].unit, 'U1')
  assert.ok(st.unseen.length > 0, 'unattributed を unseen に載せる')
  for (const rel of ['src/app.mjs', 'src/add.test.mjs', 'src/hang.test.mjs']) assert.equal(s.readWork(rel), s.readRepo(rel), rel)
})

test('#326 full: 1 か 2 が時間切れか signal で終わる変異は unattributed、unseen、出来事なし', async (t) => {
  const s = await toFull(t)
  const killFirst = mutant('export const label = "app"', "process.kill(process.pid, 'SIGKILL')\nexport const label = \"app\"")
  const killSecond = mutant('export const add = (a, b) => a + b', "if (!(await import('node:fs')).existsSync('src/add.test.mjs')) process.kill(process.pid, 'SIGKILL')\nexport const add = (a, b) => a - b")
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [killFirst, killSecond] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  for (const m of [killFirst, killSecond]) assert.equal(st.mutants.results.find((x) => x.why === m.why).verdict, 'unattributed', m.replace)
  assert.deepEqual(testFailed(st), [])
  assert.ok(st.unseen.length > 0)
})

test('#326 full: 変異を流している間に impl_key が変わると記録せず pending を捨て、次の next から回復する', async (t) => {
  const s = await toFull(t, {
    prepare: (x) => x.writeRepo('src/smoke.test.mjs', `import { existsSync, readFileSync, writeFileSync } from 'node:fs'\nif (existsSync('src/app.mjs') && readFileSync('src/app.mjs', 'utf8').includes('MUTATED')) writeFileSync(${JSON.stringify(`${x.repo}/src/app.mjs`)}, 'export const add = (a, b) => a + b\\nexport const label = "edited"\\n')\n`),
  })
  const n = await driveUntil(s.state, 'mutants', { e2e: e2eWith({ reasons: [INTENDED], mutants: [mutant('export const label = "app"', 'export const label = "MUTATED"')] }) }, { out: s.d })
  assert.equal(n.step, 'mutants')
  cli('run-tests', '--state', s.state)
  const st = status(s)
  assert.equal(st.mutants, null, '記録しない')
  assert.equal(st.pending, null, 'pending を捨てる')
  assert.notEqual(st.stopped && st.stopped.stop, 'blocked')
  assert.equal(cli('next', '--state', s.state).step, 'checks', '新しい impl_key で次の next から回復する')
})
