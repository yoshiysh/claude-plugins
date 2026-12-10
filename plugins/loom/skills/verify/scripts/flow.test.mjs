import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, outsideChanges, readContract } from '../../ledger/scripts/api.mjs'
import {
  IMPL, TESTS, auditStatusFixture, cannotDenyByMode, cli, designFixture, driveUntil, e2eReport, killParentTest, lastWork, nestedCliTest, openE2e, putFile,
  setup, setupPower, spawnCli, symlinkEvidence, writeResult,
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
      return { outcome: 'passed', summary: '実行した', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: '消えたログ' }], notes: '', reasons: [], mutants: [], numeric_reviews: [] }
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
    mutants: [], numeric_reviews: [],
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
      return { outcome: 'passed', summary: 'ok', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: 'log' }], notes: '', reasons: [], mutants: [], numeric_reviews: [] }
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
        { id: 'U1', kind: 'doc', title: '文書', responsibility: '説明', paths: ['README.md'], tests: [], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-doc-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
    repoFiles: { 'README.md': '# doc\n' },
  })
  const r1 = await s1.drive({
    e2e: () => ({ outcome: 'not_applicable', summary: '文書のみの成果物のため実行の対象なし', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [], numeric_reviews: [] }),
  })
  assert.equal(r1.stop.stop, 'complete')
  assert.equal(readContract(s1.state, KIND.VERIFY_STATUS).e2e.outcome, 'not_applicable')

  const s2 = setup(t)
  const r2 = await s2.drive({
    e2e: ({ writeEvidence }) => {
      writeEvidence('fail.log', 'TypeError: boom\n')
      return { outcome: 'failed', summary: '起動時に TypeError', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/fail.log', description: 'エラーログ' }], notes: '', reasons: [], mutants: [], numeric_reviews: [] }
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
    e2e: () => ({ outcome: 'passed', summary: '証拠無し', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [], numeric_reviews: [] }),
  })
  assert.equal(rFail.stop.stop, 'needs_input')
  assert.equal(rFail.stop.questions[0].id, 'attempts:e2e')
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:e2e', '--text', '証拠ファイルを残すこと').code, 0)

  const rFail2 = await s.drive({
    e2e: () => ({ outcome: 'passed', summary: '証拠無し 2', commands: [], cleanup_done: true, evidence: [], notes: '', reasons: [], mutants: [], numeric_reviews: [] }),
  })
  assert.equal(rFail2.stop.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', s.state, '--id', 'attempts:e2e', '--reason', 'やり直し許可').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')
})

// ================ テストの検出力（#326）: 実装の前の実行（before） ================
// references/design.md「テストの検出力（#326）」の「負例のテスト」の「実装の前の実行」の表。テストの argv は repo 直下の偽の道具（test-harness の toolText）。
// 時間切れは実時間で起こさない（上限は外から変えない設計）。終了コードが無い実行は signal と起動の誤り（ENOENT）で作る。
// 同時に流れる run-tests と中断は、偽のテストのファイルが写しの中から CLI を子プロセスとして流して作る（test-harness の nestedCliTest・killParentTest）。

const status = (s) => readContract(s.state, KIND.VERIFY_STATUS)
const unseenText = (st) => (st.unseen || []).map((u) => `${u.what} ${u.why}`)
// unseen の 1 件の文に needles が全て入っているか（文の細部には縛らない）。
const unseenHas = (st, ...needles) => unseenText(st).some((x) => needles.every((n) => x.includes(n)))
const testFailed = (st) => st.events.filter((e) => e.kind === 'test_failed')
const resultOf = (st, p) => st.before.results.find((r) => r.path === p)
const notBlocked = (st) => !(st.stopped && st.stopped.stop === 'blocked')
// T = add（実装が無いと落ちる）・vacuous（何も確かめない）、test_uses = smoke（期待の変わらない既存のテスト）。
const BEFORE_FILES = { 'src/add.test.mjs': TESTS.add, 'src/vacuous.test.mjs': TESTS.vacuous, 'src/smoke.test.mjs': TESTS.vacuous }
const BEFORE_UNITS = [{ tests: ['src/add.test.mjs', 'src/vacuous.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
const beforeRun = (t, extra = {}) => setupPower(t, { files: BEFORE_FILES, units: BEFORE_UNITS, args: ['--mode', 'before'], ...extra })
// 同じ run で実装の前の実行をもう一度頼む: T のファイル rel を text に書き換え、test の契約を置き直して before を頼む。
function rerunBefore(s, rel, text) {
  s.writeRepo(rel, text)
  s.putTest()
  const b = cli('before', '--state', s.state)
  assert.equal(b.code, 0, b.error)
}
const ledgerExists = (s) => existsSync(path.join(s.state, 'verify', 'ledger.json'))
const statusExists = (s) => existsSync(path.join(s.state, 'out', 'verify', 'status.json'))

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

for (const [what, testStatus] of [['test の契約が無い', null], ['test の契約が complete でない', 'needs_input']]) {
  test(`#326 before: --mode before の init は、${what}とき拒み（終了状態 2）、台帳を作らない`, (t) => {
    const s = beforeRun(t, { init: false, testStatus })
    const r = cli(...s.initArgv)
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.ok(!ledgerExists(s), '台帳を作らない')
    assert.ok(!statusExists(s), 'status を書かない')
    assert.deepEqual(s.runs(), [])
  })
}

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
  assert.equal(ev[0].stage, 'before')
  // test_uses
  assert.equal(resultOf(st, 'src/smoke.test.mjs'), undefined)
  const runs = s.runs()
  assert.equal(runs.length, 1 + 2, '1 + |T| 回流す')
  for (const run of runs) assert.ok(run.files.includes('src/smoke.test.mjs'), JSON.stringify(run))
  assert.deepEqual(runs[0].files, ['src/smoke.test.mjs'], '比べる元は T を全て除く')
  assert.deepEqual(runs.slice(1).map((x) => x.files.filter((f) => f !== 'src/smoke.test.mjs')), [['src/add.test.mjs'], ['src/vacuous.test.mjs']], 'T の path の順に 1 つずつ戻す')
  const work = lastWork(r)
  assert.ok(typeof work === 'string' && work.length > 0, `run-tests の出力に写しの work がある: ${work}`)
  assert.ok(runs.every((x) => x.cwd === s.workPath(work)), `repo のままでなく、出力の work の写しで流す: ${JSON.stringify(runs.map((x) => x.cwd))}`)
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

test('#326 before: 流す前に repo の実装のファイルだけが変わる（テストのファイルは契約と同じ）と、流さず、blocked にならず、pending を捨てて終了状態 2、次の next が before を返す', (t) => {
  const s = beforeRun(t)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  s.writeRepo('src/app.mjs', 'export const add = (a, b) => a + b\n')
  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 2, JSON.stringify(rt))
  assert.deepEqual(s.runs(), [], '流さない')
  const st = status(s)
  assert.ok(notBlocked(st), JSON.stringify(st.stopped))
  assert.equal(st.pending, null, 'pending を捨てる')
  assert.equal(st.before, null)
  assert.equal(cli('next', '--state', s.state).step, 'before')
})

test('#326 before: 流している間に repo の実装のファイルが変わると記録せず pending を捨て、blocked にならず、次の next から回復する。記録しなかった回は出来事を残さず、次に記録した before で出来事が残る', async (t) => {
  // vacuous は、初めて流れたときだけ repo の実装のファイルを書き換える（それ以外は何も確かめずに通る）。
  const s = beforeRun(t, {
    files: {
      ...BEFORE_FILES,
      'src/vacuous.test.mjs': ({ d, repo }) => `import { existsSync, writeFileSync } from 'node:fs'\nif (!existsSync(${JSON.stringify(path.join(d, 'marker-edited'))})) {\n  writeFileSync(${JSON.stringify(path.join(d, 'marker-edited'))}, '1')\n  writeFileSync(${JSON.stringify(path.join(repo, 'src', 'app.mjs'))}, 'export const changed = 1\\n')\n}\n`,
    },
  })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  cli('run-tests', '--state', s.state)
  assert.ok(s.runs().length > 1, '流した')
  let st = status(s)
  assert.equal(st.before, null, '記録しない')
  assert.notEqual(st.stopped && st.stopped.stop, 'blocked')
  assert.equal(st.pending, null, 'pending を捨てる')
  assert.deepEqual(testFailed(st), [], '記録しなかった回は出来事を残さない')
  assert.equal(cli('next', '--state', s.state).step, 'before', '次の next から回復する')
  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 0, JSON.stringify(rt))
  st = status(s)
  assert.equal(resultOf(st, 'src/vacuous.test.mjs').ok, false)
  assert.deepEqual(testFailed(st).map((e) => e.ref), ['src/vacuous.test.mjs'], '次に記録した before で出来事が残る')
})

test('#326 before: before の後に test の契約の tests_hash が変わると、次の before で step: before をもう一度返す', async (t) => {
  const s = beforeRun(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(cli('next', '--state', s.state).stop, 'complete', '同じ指紋なら流し直さない')
  rerunBefore(s, 'src/vacuous.test.mjs', '// 書き直した。まだ何も確かめない\n')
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

test('#326 before: pending が before のまま full を頼むと拒む（終了状態 2）', (t) => {
  const s = beforeRun(t)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const f = cli('full', '--state', s.state)
  assert.equal(f.code, 2, JSON.stringify(f))
  assert.equal(status(s).mode, 'before')
  assert.equal(cli('next', '--state', s.state).step, 'before')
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

test('#326 before: 前の回の写し（work/<前の run>）に余分なファイルを置いてから run-tests を流すと、新しい番号の写し（出力の work）で余分なファイルの無い状態で流れ、前の写しは消える', async (t) => {
  const s = beforeRun(t)
  const r1 = await s.drive({})
  assert.equal(r1.stop.stop, 'complete')
  const w1 = lastWork(r1)
  assert.ok(typeof w1 === 'string' && s.workExists(w1), `run-tests の出力の work: ${w1}`)
  s.putWork(w1, 'src/stale.test.mjs', "throw new Error('前の回の写しが残っている')\n")
  s.putWork(w1, 'stale.txt', 'old\n')
  rerunBefore(s, 'src/add.test.mjs', `${TESTS.add}// 書き直した\n`)
  const n0 = s.runs().length
  const r2 = await s.drive({})
  assert.equal(r2.stop.stop, 'complete')
  const w2 = lastWork(r2)
  assert.ok(typeof w2 === 'string', `run-tests の出力の work: ${w2}`)
  assert.notEqual(w2, w1, '新しい番号の写し')
  assert.ok(!s.workExists(w1), '前の写しは消える')
  const st = status(s)
  assert.equal(st.before.readable, true)
  assert.equal(resultOf(st, 'src/vacuous.test.mjs').ok, false)
  const runs = s.runs().slice(n0)
  assert.ok(runs.length > 0)
  assert.ok(runs.every((x) => !x.files.includes('src/stale.test.mjs')), JSON.stringify(runs))
  assert.ok(runs.every((x) => x.cwd === s.workPath(w2)), '新しい番号の写しで流す')
  assert.ok(!s.workFiles(w2).includes('stale.txt'))
})

test('#326 before: run-tests の始めに消すのは自分より前の番号の写しだけで、後の番号の写し（後から始めた run-tests のもの）は残る', async (t) => {
  const s = beforeRun(t)
  const r1 = await s.drive({})
  assert.equal(r1.stop.stop, 'complete')
  const w1 = lastWork(r1)
  const n1 = Number(path.basename(w1))
  assert.ok(Number.isInteger(n1), `写しは work/<番号>: ${w1}`)
  rerunBefore(s, 'src/add.test.mjs', `${TESTS.add}// 書き直した\n`)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  // 次の run-tests の番号（n1 + 1）より大きい番号の写しを置く。
  const later = `work/${n1 + 100}`
  s.putWork(later, 'x', 'later\n')
  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 0, JSON.stringify(rt))
  assert.ok(Number(path.basename(rt.work)) < n1 + 100, `置いた写しは今の番号より後: ${rt.work}`)
  assert.equal(s.readWork(later, 'x'), 'later\n', '後の番号の写しは消さない')
  assert.ok(!s.workExists(w1), '前の番号の写しは消える')
  assert.ok(s.workExists(rt.work))
  assert.ok(status(s).before.readable)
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
  assert.ok(s.isWorkLink(lastWork(r), 'src/link.txt'))
})

for (const [what, target] of [['repo の外を指す symlink', (s) => `${s.d}/outside.txt`], ['壊れた symlink', () => 'missing.txt']]) {
  test(`#326 before: ${what} があれば写さず readable: false、unseen にその path（outside_link）、blocked にならず、写しに何も無い`, async (t) => {
    const s = beforeRun(t, { init: false })
    putFile(s.d, 'outside.txt', 'outside\n')
    s.linkRepo('src/out.txt', target(s))
    assert.equal(cli(...s.initArgv).code, 0)
    const r = await s.drive({})
    assert.equal(r.stop.stop, 'complete')
    const st = status(s)
    assert.equal(st.before.readable, false)
    assert.ok(unseenHas(st, 'src/out.txt', 'outside_link'), JSON.stringify(st.unseen))
    assert.deepEqual(s.workFiles(), [])
    assert.deepEqual(s.runs(), [])
  })
}

test('#326 before: repo の中で exclude した先（.git/x）を指す symlink は link のまま写り、写しの中では壊れた link で外を指さず、流れる', async (t) => {
  const s = beforeRun(t, { init: false, files: { ...BEFORE_FILES, '.git/x': 'git の中\n' } })
  s.linkRepo('src/git.txt', '../.git/x')
  assert.equal(cli(...s.initArgv).code, 0)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, true, JSON.stringify(st.unseen))
  assert.equal(st.before.baseline.code, 0)
  const w = lastWork(r)
  const link = s.workPath(w, 'src/git.txt')
  assert.ok(s.isWorkLink(w, 'src/git.txt'), 'link のまま写る')
  assert.ok(!existsSync(link), '写しの中では壊れた link（.git は写さない）')
  const resolved = path.resolve(path.dirname(link), readlinkSync(link))
  assert.ok(resolved.startsWith(s.workPath(w) + path.sep), `写しの外を指さない: ${resolved}`)
})

test('#326 before: repo の木の中を指す symlink の 3 つの形（余分な .. がルートで止まって repo の絶対 path に続く形、../<repo の名前>/x の形、絶対 path）は、写しの link の中身が元の文字列でなく、写しの中で解くと写しの中の同じ実体に着く', async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/a.txt': 'a\n' } })
  const depth = s.repo.split(path.sep).length + 2
  const links = {
    'src/up.txt': `${'../'.repeat(depth)}${s.repo.slice(1)}/src/a.txt`,
    'name.txt': `../${path.basename(s.repo)}/src/a.txt`,
    'abs.txt': path.join(s.repo, 'src', 'a.txt'),
  }
  for (const [rel, target] of Object.entries(links)) s.linkRepo(rel, target)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  assert.equal(status(s).before.readable, true, JSON.stringify(status(s).unseen))
  const w = lastWork(r)
  const real = realpathSync(s.workPath(w, 'src/a.txt'))
  for (const [rel, target] of Object.entries(links)) {
    assert.ok(s.isWorkLink(w, rel), `${rel} は link のまま`)
    const body = readlinkSync(s.workPath(w, rel))
    assert.notEqual(body, target, `${rel} の中身は元の文字列でない`)
    assert.ok(!path.isAbsolute(body), `${rel} の中身は相対 path: ${body}`)
    assert.equal(realpathSync(s.workPath(w, rel)), real, `${rel} は写しの中の同じ実体に着く`)
  }
})

test('#326 before: repo の木の中で自分の親ディレクトリを指す symlink（src/self -> .、ルート直下の self -> .）は、写しの link の中身が空でなく、写しの中で解くと写しの中の同じ位置のディレクトリに着き、流れる', async (t) => {
  const s = beforeRun(t)
  s.linkRepo('src/self', '.')
  s.linkRepo('self', '.')
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  assert.equal(status(s).before.readable, true, JSON.stringify(status(s).unseen))
  const w = lastWork(r)
  for (const [rel, dir] of [['src/self', 'src'], ['self', '']]) {
    assert.ok(s.isWorkLink(w, rel), `${rel} は link のまま`)
    assert.notEqual(readlinkSync(s.workPath(w, rel)), '', `${rel} の中身は空でない`)
    assert.equal(realpathSync(s.workPath(w, rel)), realpathSync(s.workPath(w, dir)), `${rel} は写しの中の同じ位置のディレクトリに着く`)
  }
})

test('#326 before: 出来事はファイルの中身ごとに 1 回。同じ中身で 2 回通ると 1 件、書き直した新しい中身でも通ると本文が同じ 1 件が足され、前の中身に戻して通ると足されない', async (t) => {
  const s = beforeRun(t)
  const ofVac = () => testFailed(status(s)).filter((e) => e.ref === 'src/vacuous.test.mjs')
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(ofVac().length, 1)
  const text1 = ofVac()[0].text

  // 同じ中身の vacuous のまま、もう一度 before を流す（add を書き換えて指紋を変える）。
  rerunBefore(s, 'src/add.test.mjs', `${TESTS.add}// 書き直した\n`)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(resultOf(status(s), 'src/vacuous.test.mjs').ok, false)
  assert.equal(ofVac().length, 1, '同じ中身では出来事を残さない')

  // vacuous を書き直し、新しい中身でも通る。
  rerunBefore(s, 'src/vacuous.test.mjs', '// 書き直した。まだ何も確かめない\n')
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(resultOf(status(s), 'src/vacuous.test.mjs').ok, false)
  assert.equal(ofVac().length, 2, '新しい中身で 1 件')
  assert.equal(ofVac()[1].text, text1, '本文は 1 回目と同じ')

  // 前の中身に戻して通る。
  rerunBefore(s, 'src/vacuous.test.mjs', TESTS.vacuous)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(resultOf(status(s), 'src/vacuous.test.mjs').ok, false)
  assert.equal(ofVac().length, 2, '前の中身に戻したファイルは出来事を残さない')
})

test('#326 before: f が signal で終わる（偽の道具が自分に SIGKILL を送る）と code: null・ok: null、出来事なし、unseen に「終了コードが無い（SIGKILL）」と f', async (t) => {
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
  assert.ok(unseenHas(st, '終了コードが無い', 'SIGKILL', 'src/hang.test.mjs'), JSON.stringify(st.unseen))
  assert.deepEqual(testFailed(st), [])
  assert.equal(resultOf(st, 'src/add.test.mjs').ok, true)
})

test('#326 before: argv の実行ファイルが無い（ENOENT）と比べる元が code: null で readable: false、unseen に ENOENT', async (t) => {
  const s = beforeRun(t, { test: ['loom-verify-no-such-tool-326'] })
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.equal(st.before.baseline.code, null)
  assert.deepEqual(st.before.results, [])
  assert.ok(unseenHas(st, 'ENOENT'), JSON.stringify(st.unseen))
  assert.deepEqual(testFailed(st), [])
})

test('#326 before: 比べる元が signal で終わると readable: false', async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/smoke.test.mjs': TESTS.killed } })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.equal(st.before.baseline.code, null)
  assert.deepEqual(st.before.results, [])
})

test('#326 before: T のファイルが repo で symlink なら、戻しが outside_link で拒まれ before.readable: false、unseen にその path、blocked にならない', async (t) => {
  const s = beforeRun(t, {
    init: false,
    testStatus: null,
    files: { ...BEFORE_FILES, 'fixtures/linked.mjs': TESTS.add },
    units: [{ tests: ['src/add.test.mjs', 'src/linked.test.mjs'], test_uses: ['src/smoke.test.mjs'] }],
  })
  s.linkRepo('src/linked.test.mjs', '../fixtures/linked.mjs')
  s.putTest()
  assert.equal(cli(...s.initArgv).code, 0)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.ok(unseenHas(st, 'src/linked.test.mjs'), JSON.stringify(st.unseen))
  assert.ok(notBlocked(st))
})

test('#326 before: repo の 0o600 のファイル（git が追わない）は、写しでも group・other が読めない（0o600 のまま）', async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, '.env': 'SECRET=1\n' } })
  chmodSync(path.join(s.repo, '.env'), 0o600)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  assert.equal(status(s).before.readable, true)
  assert.equal(statSync(s.workPath(lastWork(r), '.env')).mode & 0o777, 0o600)
})

test('#326 before: run-tests の途中で中断（pending の run が残る）した後に before は終了状態 0 で受けて mode・pending を変えず、next が before を返し、次の run-tests が新しい番号の写しで始めから流して記録する', (t) => {
  // smoke（test_uses）は、子プロセスとして流した run-tests の下で 1 回だけ、その run-tests を SIGKILL で止める。
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/smoke.test.mjs': ({ d }) => killParentTest({ done: path.join(d, 'marker-killed') }) } })
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const killed = spawnCli('run-tests', '--state', s.state)
  assert.equal(killed.signal, 'SIGKILL', `中断した: ${JSON.stringify(killed)}`)
  assert.equal(s.runs().length, 1, '比べる元の途中で止まった')
  const killedCwd = s.runs()[0].cwd
  const cut = status(s)
  assert.equal(cut.before, null)
  assert.ok(cut.pending, 'pending が残る')

  const b = cli('before', '--state', s.state)
  assert.equal(b.code, 0, JSON.stringify(b))
  const kept = status(s)
  assert.equal(kept.mode, 'before')
  assert.deepEqual(kept.pending, cut.pending, 'pending を変えない')
  assert.equal(cli('next', '--state', s.state).step, 'before')

  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 0, JSON.stringify(rt))
  assert.ok(typeof rt.work === 'string', `出力の work: ${rt.work}`)
  assert.notEqual(s.workPath(rt.work), killedCwd, '新しい番号の写しで流す')
  assert.equal(s.runs().length - 1, 1 + 2, '始めから流す')
  const st = status(s)
  assert.equal(st.before.readable, true)
  assert.equal(resultOf(st, 'src/vacuous.test.mjs').ok, false)
  assert.equal(testFailed(st).length, 1)
})

test('#326 before: 1 つ目の run-tests が流している間に 2 つ目の run-tests を流すと、2 つは別の写しで流れ、2 つ目が記録し、1 つ目は記録せず終了状態 2', (t) => {
  // smoke（test_uses）は、初めて流れたとき（1 つ目の比べる元）だけ、写しの中から 2 つ目の run-tests を子プロセスとして流す。
  const s = beforeRun(t, {
    files: {
      ...BEFORE_FILES,
      'src/smoke.test.mjs': ({ d, state }) => nestedCliTest({ once: path.join(d, 'marker-spawned'), argv: ['run-tests', '--state', state], out: path.join(d, 'inner.json') }),
    },
  })
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const outer = cli('run-tests', '--state', s.state)
  const inner = JSON.parse(readFileSync(path.join(s.d, 'inner.json'), 'utf8'))
  assert.equal(inner.status, 0, inner.stdout)
  const innerOut = JSON.parse(inner.stdout)
  assert.equal(outer.code, 2, JSON.stringify(outer))
  const outerCwd = s.runs()[0].cwd
  assert.ok(typeof innerOut.work === 'string', inner.stdout)
  assert.notEqual(s.workPath(innerOut.work), outerCwd, '2 つは別の写しで流れる')
  const st = status(s)
  assert.ok(st.before, '2 つ目が記録した')
  assert.equal(st.before.readable, true)
  assert.equal(resultOf(st, 'src/vacuous.test.mjs').ok, false)
  assert.equal(testFailed(st).length, 1, '記録したのは 2 つ目の 1 回だけ')
})

test('#326 before: 2 つ目の run-tests が中断され、1 つ目が先に終わっても、1 つ目は 2 つ目の pending を捨てない（記録せず終了状態 2）', (t) => {
  // smoke は 1 つ目の比べる元で 2 つ目の run-tests を子プロセスとして流し、その後の status を写す。zkill は 2 つ目の下で 2 つ目を止める。
  const s = beforeRun(t, {
    files: {
      ...BEFORE_FILES,
      'src/smoke.test.mjs': ({ d, state }) => nestedCliTest({
        once: path.join(d, 'marker-spawned'), argv: ['run-tests', '--state', state], out: path.join(d, 'inner.json'),
        statusFile: path.join(state, 'out', 'verify', 'status.json'), afterCopy: path.join(d, 'status-mid.json'),
      }),
      'src/zkill.test.mjs': ({ d }) => killParentTest({ done: path.join(d, 'marker-killed') }),
    },
    units: [{ tests: ['src/add.test.mjs', 'src/vacuous.test.mjs'], test_uses: ['src/smoke.test.mjs', 'src/zkill.test.mjs'] }],
  })
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const outer = cli('run-tests', '--state', s.state)
  const inner = JSON.parse(readFileSync(path.join(s.d, 'inner.json'), 'utf8'))
  assert.equal(inner.signal, 'SIGKILL', `2 つ目は中断された: ${JSON.stringify(inner)}`)
  assert.equal(outer.code, 2, JSON.stringify(outer))
  const mid = JSON.parse(readFileSync(path.join(s.d, 'status-mid.json'), 'utf8'))
  const st = status(s)
  assert.equal(st.before, null, '1 つ目は記録しない')
  assert.ok(st.pending, '2 つ目の pending が残る')
  assert.deepEqual(st.pending, mid.pending, '1 つ目は 2 つ目の pending に触れない')
  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 0, JSON.stringify(rt))
  assert.ok(status(s).before, '次の run-tests で記録する')
})

test('#326 before: run-tests が流している間に実装のファイルが変わり next が pending を作り直すと、流していた run-tests は記録しない', (t) => {
  // smoke は 1 つ目の比べる元で、repo の実装のファイルを書き換えてから next を子プロセスとして流す。
  const s = beforeRun(t, {
    files: {
      ...BEFORE_FILES,
      'src/smoke.test.mjs': ({ d, repo, state }) => nestedCliTest({
        once: path.join(d, 'marker-spawned'), argv: ['next', '--state', state], out: path.join(d, 'inner.json'),
        before: `writeFileSync(${JSON.stringify(path.join(repo, 'src', 'app.mjs'))}, 'export const changed = 1\\n')`,
      }),
    },
  })
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const outer = cli('run-tests', '--state', s.state)
  const inner = JSON.parse(readFileSync(path.join(s.d, 'inner.json'), 'utf8'))
  assert.equal(inner.status, 0, inner.stdout)
  assert.equal(JSON.parse(inner.stdout).step, 'before', 'next が pending を作り直した')
  assert.equal(outer.code, 2, JSON.stringify(outer))
  const st = status(s)
  assert.equal(st.before, null, '記録しない')
  assert.deepEqual(testFailed(st), [])
  assert.equal(cli('next', '--state', s.state).step, 'before')
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  assert.ok(status(s).before)
  assert.deepEqual(testFailed(status(s)).map((e) => e.ref), ['src/vacuous.test.mjs'], '置き換えられた回の後でも、次に記録した before で出来事が残る')
})

test('#326 before: ログの置き場（verify/tests/）を書けなくして run-tests を流すと終了状態 1 で、結果を記録せず pending を残し、書けるように戻した run-tests で記録する', { skip: cannotDenyByMode() }, (t) => {
  const s = beforeRun(t)
  assert.equal(cli('next', '--state', s.state).step, 'before')
  const logs = path.join(s.state, 'verify', 'tests')
  mkdirSync(logs, { recursive: true })
  chmodSync(logs, 0o555)
  const rt = cli('run-tests', '--state', s.state)
  chmodSync(logs, 0o755)
  assert.equal(rt.code, 1, JSON.stringify(rt))
  let st = status(s)
  assert.equal(st.before, null, '結果を変えない')
  assert.deepEqual(testFailed(st), [])
  assert.ok(st.pending && st.pending.step === 'before', 'pending を残す')
  assert.ok(notBlocked(st), JSON.stringify(st.stopped))
  const rt2 = cli('run-tests', '--state', s.state)
  assert.equal(rt2.code, 0, JSON.stringify(rt2))
  st = status(s)
  assert.equal(st.before.readable, true)
  assert.equal(testFailed(st).length, 1)
})

test('#326 before: 偽の道具が写しの中に読み出し専用（0o555）のディレクトリを残しても、次の run-tests は止まらず、前の写しが消える', { skip: cannotDenyByMode() }, async (t) => {
  const leaveReadOnly = "import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'\nif (!existsSync('ro')) {\n  mkdirSync('ro/sub', { recursive: true })\n  writeFileSync('ro/sub/f.txt', 'x')\n  chmodSync('ro/sub', 0o555)\n  chmodSync('ro', 0o555)\n}\n"
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/smoke.test.mjs': leaveReadOnly } })
  const r1 = await s.drive({})
  assert.equal(r1.stop.stop, 'complete')
  const w1 = lastWork(r1)
  assert.ok(existsSync(s.workPath(w1, 'ro/sub/f.txt')), '読み出し専用のディレクトリが残っている')
  rerunBefore(s, 'src/add.test.mjs', `${TESTS.add}// 書き直した\n`)
  const r2 = await s.drive({})
  assert.equal(r2.stop.stop, 'complete', JSON.stringify(r2.stop))
  assert.notEqual(lastWork(r2), w1)
  assert.ok(!s.workExists(w1), '前の写しが消える')
  assert.equal(status(s).before.readable, true)
})

test('#326 before: repo に読めないファイル（権限 0）があれば写さず readable: false、unseen に「repo を写せない」とその path、blocked にならず終了状態 0', { skip: cannotDenyByMode() }, async (t) => {
  const s = beforeRun(t, { files: { ...BEFORE_FILES, 'src/secret.txt': 'secret\n' } })
  chmodSync(path.join(s.repo, 'src', 'secret.txt'), 0o000)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  const step = r.steps.find((x) => x.step === 'before')
  assert.equal(step.runTests.code, 0, JSON.stringify(step.runTests))
  const st = status(s)
  assert.equal(st.before.readable, false)
  assert.ok(unseenHas(st, 'repo を写せない', 'src/secret.txt'), JSON.stringify(st.unseen))
  assert.ok(notBlocked(st))
  assert.deepEqual(s.runs(), [])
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
// 写しの置き場（<stateDir>/verify/work/<run>）の中の cwd。
const IN_WORK = /[\\/]verify[\\/]work[\\/][^\\/]+$/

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
  ['判定の要らない code: null（終了コードが無い）の行への判定', [INTENDED, { path: 'src/hang.test.mjs', verdict: 'environment', quote: ADD_QUOTE }]],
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
  const ok = submit({ reasons: [], mutants: [], numeric_reviews: [] })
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
  ['設計に無い unit', [mutant('a + b', 'a - b', { unit: 'U9' })]],
  ['空の find', [mutant('', 'x')]],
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
  const ok = submit({ reasons: [], mutants: [], numeric_reviews: [] })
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
    'src/smoke.test.mjs': `import { existsSync } from 'node:fs'\nif (existsSync('src/app.mjs') && /[\\\\/]verify[\\\\/]work[\\\\/][^\\\\/]+$/.test(process.cwd())) throw new Error('写しでは落ちる')\n`,
  }
  const s = await toFull(t, { files })
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.mutants.readable, false)
  assert.deepEqual(st.mutants.results, [])
  assert.ok(unseenHas(st, '変異を当てない写し', '0 以外'), `mutants.readable: false の理由を unseen に載せる: ${JSON.stringify(st.unseen)}`)
  const inCopy = s.runs().filter((x) => IN_WORK.test(x.cwd))
  assert.equal(inCopy.filter((x) => x.files.includes('src/add.test.mjs') && x.files.includes('src/hang.test.mjs')).length, 1, '変異を当てない写しだけを流す')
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
  assert.ok(unseenHas(st, 'どのテストが落としたか決められない', breakAll.why), `unattributed の変異を unseen に載せる: ${JSON.stringify(st.unseen)}`)
  const w = lastWork(r, 'mutants')
  assert.ok(typeof w === 'string', `run-tests の出力の work: ${w}`)
  for (const rel of ['src/app.mjs', 'src/add.test.mjs', 'src/hang.test.mjs']) assert.equal(s.readWork(w, rel), s.readRepo(rel), rel)
})

test('#326 full: 1 か 2 が signal で終わる変異は unattributed、unseen に終わり方（SIGKILL）、出来事なし', async (t) => {
  const s = await toFull(t)
  const killFirst = mutant('export const label = "app"', "process.kill(process.pid, 'SIGKILL')\nexport const label = \"app\"")
  const killSecond = mutant('export const add = (a, b) => a + b', "if (!(await import('node:fs')).existsSync('src/add.test.mjs')) process.kill(process.pid, 'SIGKILL')\nexport const add = (a, b) => a - b")
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [killFirst, killSecond] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  for (const m of [killFirst, killSecond]) assert.equal(st.mutants.results.find((x) => x.why === m.why).verdict, 'unattributed', m.replace)
  assert.deepEqual(testFailed(st), [])
  for (const m of [killFirst, killSecond]) assert.ok(unseenHas(st, 'どのテストが落としたか決められない', 'SIGKILL', m.why), `unattributed の変異の終わり方を unseen に載せる: ${JSON.stringify(st.unseen)}`)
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

test('#326 full: mutants の path が repo で symlink なら提出を拒む', async (t) => {
  const units = [{ paths: ['src/app.mjs', 'src/alias.mjs'], tests: ['src/add.test.mjs', 'src/hang.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
  const s = await toFull(t, { units })
  s.linkRepo('src/alias.mjs', 'app.mjs')
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b', { path: 'src/alias.mjs' })] }).ok, false)
  const ok = submit({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] })
  assert.equal(ok.ok, true, JSON.stringify(ok.problems))
})

test('#326 full: mutants の path が単位の paths にあっても repo に無いファイルなら提出を拒む', async (t) => {
  const units = [{ paths: ['src/app.mjs', 'src/missing.mjs'], tests: ['src/add.test.mjs', 'src/hang.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
  const s = await toFull(t, { units })
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b', { path: 'src/missing.mjs' })] }).ok, false)
})

// T のファイルを持たない単位: tests が全て test_uses にある code の単位（U2）と、code でない単位（U3）。
const NO_T_UNITS = [
  ...AFTER_UNITS,
  { id: 'U2', paths: ['src/b.mjs'], tests: ['src/old.test.mjs'], test_uses: ['src/old.test.mjs'] },
  { id: 'U3', kind: 'doc', paths: ['README.md'], tests: [], test_uses: [] },
]
for (const [what, m] of [
  ['tests が全て test_uses にある単位', mutant('b = 1', 'b = 2', { unit: 'U2', path: 'src/b.mjs' })],
  ['code でない単位', mutant('使い方', '使わない', { unit: 'U3', path: 'README.md' })],
]) {
  test(`#326 full: T のファイルを持たない単位（${what}）の変異は提出を拒む`, async (t) => {
    const s = await toFull(t, {
      files: { ...AFTER_FILES, 'src/old.test.mjs': TESTS.vacuous, 'README.md': '# 使い方\n' },
      units: NO_T_UNITS,
      extraImpl: { 'src/b.mjs': 'export const b = 1\n' },
    })
    await driveUntil(s.state, 'e2e', {}, { out: s.d })
    const { submit } = openE2e(s.state)
    assert.equal(submit({ reasons: [INTENDED], mutants: [m] }).ok, false)
    const ok = submit({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] })
    assert.equal(ok.ok, true, JSON.stringify(ok.problems))
  })
}

test('#326 full: e2e の波の途中で中断（pending が残る）した後に full を頼むと終了状態 0 で受け、next が同じ呼び出しを返す', async (t) => {
  const s = await toFull(t)
  const n = await driveUntil(s.state, 'e2e', {}, { out: s.d })
  assert.equal(n.step, 'e2e')
  const f = cli('full', '--state', s.state)
  assert.equal(f.code, 0, JSON.stringify(f))
  const again = cli('next', '--state', s.state)
  assert.equal(again.step, 'e2e')
  assert.equal(again.call_id, n.call_id, '同じ呼び出し')
})

test('#326 full: repo に読み出し専用（0o444）の実装のファイルがあっても、写しで書けて変異が当たり、戻る', async (t) => {
  const s = await toFull(t)
  chmodSync(path.join(s.repo, 'src', 'app.mjs'), 0o444)
  const kill = mutant('a + b', 'a - b')
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [kill] }) })
  assert.equal(r.stop.stop, 'complete')
  const st = status(s)
  assert.equal(st.mutants.readable, true, JSON.stringify(st.unseen))
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['killed'])
  const w = lastWork(r, 'mutants')
  assert.equal(s.readWork(w, 'src/app.mjs'), s.readRepo('src/app.mjs'), '写しの実装のファイルが戻る')
})

test('#326 full: mutants の why が空の提出は拒み、台帳は壊れず、続く正しい提出で mutants まで流して status を書ける', async (t) => {
  const s = await toFull(t)
  let calls = 0
  const log = []
  const r = await s.drive({
    e2e: ({ writeEvidence }) => {
      calls += 1
      writeEvidence('e2e.log', 'exit 0: ok\n')
      return e2eReport({ reasons: [INTENDED], mutants: [calls === 1 ? mutant('a + b', 'a - b', { why: '' }) : mutant('a + b', 'a - b')] })
    },
  }, { log })
  const submits = log.flatMap((x) => x.submits)
  assert.equal(submits[0].ok, false, `why が空の提出を拒む: ${JSON.stringify(submits[0])}`)
  assert.ok(submits.some((x) => x.ok === true), JSON.stringify(submits))
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.equal(st.mutants.readable, true)
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['killed'])
  assert.ok(st.mutants.results.every((x) => x.why !== ''))
})

test('#326 full: mutants の find が重なって 2 回現れる（本文 aaa に find aa）なら、ちょうど 1 回でないので提出を拒む', async (t) => {
  const s = await toFull(t, { impl: `${IMPL}export const pad = "aaa"\n` })
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [INTENDED], mutants: [mutant('aa', 'ab')] }).ok, false)
  const ok = submit({ reasons: [INTENDED], mutants: [mutant('"aaa"', '"aab"')] })
  assert.equal(ok.ok, true, JSON.stringify(ok.problems))
})

test('#326 full: 単位の paths にテストが直接実行する 0o755 のファイルがあり、テストを落とさない変異を当てると、実行の bit が保たれて survived になる（EACCES で killed にならない）', async (t) => {
  const RUN_TEST = "import { spawnSync } from 'node:child_process'\nconst r = spawnSync('./bin/run.sh', { encoding: 'utf8' })\nif (r.status !== 0) throw new Error('bin/run.sh が 0 で終わらない')\n"
  const files = { ...AFTER_FILES, 'src/run.test.mjs': RUN_TEST }
  const units = [{ paths: ['src/app.mjs', 'bin/run.sh'], tests: ['src/add.test.mjs', 'src/hang.test.mjs', 'src/run.test.mjs'], test_uses: ['src/smoke.test.mjs'] }]
  const s = await toFull(t, { files, units, extraImpl: { 'bin/run.sh': '#!/bin/sh\necho ok\n' } })
  chmodSync(path.join(s.repo, 'bin', 'run.sh'), 0o755)
  const keep = mutant('echo ok', 'echo changed', { path: 'bin/run.sh', why: 'bin/run.sh の出力を変えるが、どのテストも出力を確かめない' })
  const r = await s.drive({
    e2e: e2eWith({ reasons: [INTENDED, { path: 'src/run.test.mjs', verdict: 'intended', quote: 'bin/run.sh が 0 で終わらない' }], mutants: [keep] }),
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.equal(st.checks.passed, true, '実装の後の T1 は repo のままで通る')
  assert.equal(st.mutants.readable, true, JSON.stringify(st.unseen))
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['survived'], `実行の bit が落ちると EACCES で落ちて killed になる: ${JSON.stringify(st.mutants.results)}`)
  const w = lastWork(r, 'mutants')
  assert.equal(statSync(s.workPath(w, 'bin/run.sh')).mode & 0o111, 0o111, '変異の後に戻した写しも実行の bit を持つ')
})

// ================ 振る舞いの固定（#327）: test の references/design.md「振る舞いの固定（#327）」の「テストのケース」の verify の表 ================
// 固定のファイル PIN は、今ある実装（repo に始めから置く src/app.mjs の add）を確かめ、実装の前に通る。実装は振る舞いを変えない作り直し（REFACTOR）。

const PIN = 'src/pin.test.mjs'
const TWICE = 'src/twice.test.mjs'
const PIN_QUOTE = '固定: add(1, 2) が 3 を返さない'
// 今の実装の add を固定する（今の実装で通る）。
const PIN_TEST = `const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 3) throw new Error('${PIN_QUOTE}')\n`
// 今の実装で落ちる固定のファイル（今の実装を読まずに期待を決めた）。
const PIN_RED = "const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 4) throw new Error('固定: add(1, 2) が 4 を返さない')\n"
// 実装の中身に印 mark があるときだけ signal で止まり、それ以外は PIN_TEST と同じ。
const pinKilledWhen = (mark) => `import { readFileSync } from 'node:fs'\nif (readFileSync('src/app.mjs', 'utf8').includes('${mark}')) process.kill(process.pid, 'SIGKILL')\n${PIN_TEST}`
// 変わるケースのテスト（今の実装に twice が無いので実装の前に落ちる）。
const TWICE_QUOTE = 'twice(2) が 4 を返さない'
const TWICE_TEST = `const m = await import('./app.mjs').catch(() => null)\nif (!m || typeof m.twice !== 'function' || m.twice(2) !== 4) throw new Error('${TWICE_QUOTE}')\n`
// 振る舞いを変えない作り直し・twice を足した作り直し・振る舞いを変えた実装。
const REFACTOR = 'export const add = (a, b) => b + a\nexport const label = "app"\n'
const REFACTOR_TWICE = `${REFACTOR}export const twice = (x) => add(x, x)\n`
const BROKEN = 'export const add = (a, b) => a - b\nexport const label = "app"\n'
// 振る舞い不変の基準 AC1（U1 が covers に持つ）と、どの単位も covers に持たない AC2。
const INV_TEXT = 'add の今の結果を変えない'
const INV_CRITERIA = [
  { id: 'AC1', text: INV_TEXT, cites: [{ source: 'request', quote: 'add の今の結果を変えないこと' }], kind: 'invariant' },
  { id: 'AC2', text: 'label の今の値を変えない', cites: [{ source: 'request', quote: 'label の今の値を変えないこと' }], kind: 'invariant' },
]
const PIN_ONLY = [{ tests: [PIN], pins: [PIN] }]
const PIN_AND_TWICE = [{ tests: [PIN, TWICE], pins: [PIN] }]
const plain = (x) => String(x).replace(/`/g, '')
const pinEvents = (st, stage) => st.events.filter((e) => e.stage === stage)
const labelMutant = () => mutant('export const label = "app"', 'export const label = "changed"', { why: 'label の値を変える（add の固定の範囲の外）' })
const addMutant = () => mutant('b + a', 'a - b', { why: 'add が差を返す（固定の範囲の振る舞いを壊す）' })
const TWICE_INTENDED = { path: TWICE, verdict: 'intended', quote: TWICE_QUOTE }

// 実装の前の実行（--mode before）の run。repo に今の実装（IMPL）を置く。
const pinBefore = (t, { files = {}, units = PIN_ONLY, pin = PIN_TEST } = {}) => setupPower(t, {
  files: { 'src/app.mjs': IMPL, [PIN]: pin, ...files }, units, args: ['--mode', 'before'], criteria: INV_CRITERIA,
})
// before を流し、実装を impl に書き換えて full を頼んだ run。
async function pinFull(t, { files = {}, units = PIN_ONLY, impl = REFACTOR, extraImpl = {}, pin = PIN_TEST, check = true, goal = true } = {}) {
  const s = setupPower(t, {
    files: { 'src/app.mjs': IMPL, [PIN]: pin, ...files }, units, args: ['--mode', 'before', ...(check ? ['--check', CHECK] : [])], criteria: INV_CRITERIA, goal,
  })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  s.writeRepo('src/app.mjs', impl)
  for (const [rel, text] of Object.entries(extraImpl)) s.writeRepo(rel, text)
  const f = cli('full', '--state', s.state)
  assert.equal(f.code, 0, f.error)
  return s
}
const afterOf = (st, p) => st.after.results.find((r) => r.path === p)

// ---- 実装の前（before） ----

test('#327 verify before: 固定のファイル p だけを置いて 0 → ok: true、出来事なし、before.pins に p', async (t) => {
  const s = pinBefore(t)
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const st = status(s)
  assert.deepEqual(st.before.pins, [PIN])
  const row = resultOf(st, PIN)
  assert.equal(row.code, 0)
  assert.equal(row.ok, true)
  assert.equal(row.unit, 'U1')
  assert.deepEqual(pinEvents(st, 'before'), [])
  assert.deepEqual(testFailed(st), [])
})

test('#327 verify before: 固定のファイル p だけを置いて 0 以外 → ok: false、出来事 test_failed（stage: before、unit・ref: p、本文「固定のテストが今の実装で落ちた: p」）', async (t) => {
  const s = pinBefore(t, { pin: PIN_RED })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const st = status(s)
  assert.deepEqual(st.before.pins, [PIN])
  const row = resultOf(st, PIN)
  assert.notEqual(row.code, 0)
  assert.notEqual(row.code, null)
  assert.equal(row.ok, false)
  const ev = testFailed(st)
  assert.equal(ev.length, 1, JSON.stringify(st.events))
  assert.equal(ev[0].stage, 'before')
  assert.equal(ev[0].unit, 'U1')
  assert.equal(ev[0].ref, PIN)
  assert.equal(plain(ev[0].text), `固定のテストが今の実装で落ちた: ${PIN}`)
})

test('#327 verify before: 同じ中身の p が 2 回の before で赤 → 出来事は 1 件', async (t) => {
  const s = pinBefore(t, { pin: PIN_RED, files: { [TWICE]: TWICE_TEST }, units: PIN_AND_TWICE })
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const ofPin = () => testFailed(status(s)).filter((e) => e.ref === PIN)
  assert.equal(ofPin().length, 1)
  // 変わるケースのテストだけを書き直して指紋を変え、同じ中身の p のまま before をもう一度流す。
  rerunBefore(s, TWICE, `${TWICE_TEST}// 書き直した\n`)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(resultOf(status(s), PIN).ok, false)
  assert.equal(ofPin().length, 1, '同じ中身では出来事を残さない')
})

test('#327 verify before: p が signal で終わる → ok: null、出来事なし、unseen', async (t) => {
  const s = pinBefore(t, { pin: TESTS.killed })
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const st = status(s)
  assert.deepEqual(st.before.pins, [PIN])
  const row = resultOf(st, PIN)
  assert.equal(row.code, null)
  assert.equal(row.ok, null)
  assert.deepEqual(pinEvents(st, 'before'), [])
  assert.ok(unseenHas(st, '終了コードが無い', PIN), JSON.stringify(st.unseen))
})

test('#327 verify before: 同じ run の変わるケースのテスト f が 0 以外 → ok: true（#326 のまま）', async (t) => {
  const s = pinBefore(t, { files: { [TWICE]: TWICE_TEST }, units: PIN_AND_TWICE })
  assert.equal((await s.drive({})).stop.stop, 'complete')
  const st = status(s)
  assert.deepEqual(st.before.pins, [PIN])
  const f = resultOf(st, TWICE)
  assert.notEqual(f.code, 0)
  assert.equal(f.ok, true)
  assert.equal(resultOf(st, PIN).ok, true)
  assert.deepEqual(testFailed(st), [])
})

test('#327 verify before: before の後に設計の pins だけが変わる（テストのファイルは同じ） → 次の next が step: before を返す', async (t) => {
  const s = pinBefore(t, { units: [{ tests: [PIN], pins: [] }] })
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.deepEqual(status(s).before.pins, [])
  assert.equal(cli('next', '--state', s.state).stop, 'complete', '同じなら流し直さない')
  s.putDesign(designFixture(s.docsDir, { units: s.units.map((u) => ({ ...u, pins: [PIN] })) }))
  assert.equal(cli('next', '--state', s.state).step, 'before')
})

// ---- 実装の後の落ちた理由（reasons） ----

test('#327 verify full: e2e の reasons に固定のファイルの行への判定がある → 提出を拒む', async (t) => {
  const s = await pinFull(t, { files: { [TWICE]: TWICE_TEST }, units: PIN_AND_TWICE, impl: REFACTOR_TWICE })
  const pre = status(s)
  assert.deepEqual(pre.before.pins, [PIN])
  assert.equal(resultOf(pre, PIN).ok, true, '固定のファイルは実装の前に通った')
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  const sub = submit({ reasons: [TWICE_INTENDED, { path: PIN, verdict: 'intended', quote: '通った' }], mutants: [addMutant()] })
  assert.equal(sub.ok, false, JSON.stringify(sub))
})

test('#327 verify full: e2e の reasons に固定のファイルの行が無い（変わるケースのファイルの判定はある） → 受ける', async (t) => {
  const s = await pinFull(t, { files: { [TWICE]: TWICE_TEST }, units: PIN_AND_TWICE, impl: REFACTOR_TWICE })
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  const sub = submit({ reasons: [TWICE_INTENDED], mutants: [addMutant()] })
  assert.equal(sub.ok, true, JSON.stringify(sub.problems))
})

// ---- 実装の後（after） ----

test('#327 verify after: full で、pins があり after が null → next が step: after を返し、checks より先', async (t) => {
  const s = await pinFull(t)
  assert.equal(status(s).after, null)
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'after', JSON.stringify(n))
})

test('#327 verify after: after で p が 0 → ok: true、続けて step: checks', async (t) => {
  const s = await pinFull(t)
  assert.equal(cli('next', '--state', s.state).step, 'after')
  const rt = cli('run-tests', '--state', s.state)
  assert.equal(rt.code, 0, JSON.stringify(rt))
  const st = status(s)
  const contract = readContract(s.state, KIND.TEST_STATUS)
  const hashOf = Object.fromEntries(contract.units.flatMap((u) => u.tests_hash).map((x) => [x.path, x.hash]))
  assert.equal(st.after.key, st.impl_key)
  assert.equal(st.after.readable, true)
  assert.equal(st.after.baseline.code, 0)
  assert.equal(st.after.results.length, 1)
  const row = afterOf(st, PIN)
  assert.equal(row.unit, 'U1')
  assert.equal(row.hash, hashOf[PIN])
  assert.equal(row.code, 0)
  assert.equal(row.ok, true)
  assert.deepEqual(pinEvents(st, 'after'), [])
  assert.equal(cli('next', '--state', s.state).step, 'checks')
})

test('#327 verify after: after で p が 0 以外 → ok: false、出来事 verify_failed（stage: after、unit は p を持つ単位、ref: p）、checks を流さず complete、checks.key が null', async (t) => {
  const s = await pinFull(t, { impl: BROKEN })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.ok(r.steps.some((x) => x.step === 'after'), JSON.stringify(r.steps.map((x) => x.step || x.next.step)))
  assert.ok(!r.steps.some((x) => x.step === 'checks'), 'checks を流さない')
  const st = status(s)
  const row = afterOf(st, PIN)
  assert.notEqual(row.code, 0)
  assert.equal(row.ok, false)
  const ev = st.events.filter((e) => e.kind === 'verify_failed' && e.stage === 'after')
  assert.equal(ev.length, 1, JSON.stringify(st.events))
  assert.equal(ev[0].unit, 'U1')
  assert.equal(ev[0].ref, PIN)
  assert.equal(plain(ev[0].text), `固定のテストが実装の後に落ちた: ${PIN}`)
  assert.equal(st.checks.key, null)
  assert.equal(st.e2e, null)
})

test('#327 verify after: after の比べる元が 0 以外 → after.readable: false、unseen、checks へ進む', async (t) => {
  // test_uses の既存のテストが、実装の中身に印 BREAK_BASE があると落ちる（T を全て除いた比べる元が落ちる）。
  const smoke = "import { readFileSync } from 'node:fs'\nif (readFileSync('src/app.mjs', 'utf8').includes('BREAK_BASE')) throw new Error('比べる元が落ちる')\n"
  const s = await pinFull(t, {
    files: { 'src/smoke.test.mjs': smoke }, units: [{ tests: [PIN], pins: [PIN], repros: [], test_uses: ['src/smoke.test.mjs'] }], impl: `${REFACTOR}// BREAK_BASE\n`,
  })
  assert.equal(cli('next', '--state', s.state).step, 'after')
  const unseenBefore = status(s).unseen.length
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  const st = status(s)
  assert.equal(st.after.readable, false)
  assert.notEqual(st.after.baseline.code, 0)
  assert.ok(st.unseen.length > unseenBefore, JSON.stringify(st.unseen))
  // after を読めなかったことを、比べる元のログを指して開示する（#326 の before.readable: false と同じ形）。
  assert.ok(unseenText(st).some((x) => x.includes(st.after.baseline.log)), JSON.stringify(st.unseen))
  assert.deepEqual(pinEvents(st, 'after'), [])
  assert.equal(cli('next', '--state', s.state).step, 'checks')
})

test('#327 verify after: after で p が signal で終わる → ok: null、unseen、checks へ進む', async (t) => {
  const s = await pinFull(t, { pin: pinKilledWhen('KILL_PIN'), impl: `${REFACTOR}// KILL_PIN\n` })
  assert.equal(resultOf(status(s), PIN).ok, true, '実装の前は通った')
  assert.equal(cli('next', '--state', s.state).step, 'after')
  const unseenBefore = status(s).unseen.length
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  const st = status(s)
  const row = afterOf(st, PIN)
  assert.equal(row.code, null)
  assert.equal(row.ok, null)
  assert.ok(st.unseen.length > unseenBefore, JSON.stringify(st.unseen))
  assert.ok(unseenText(st).some((x) => x.includes(PIN)), JSON.stringify(st.unseen))
  assert.deepEqual(pinEvents(st, 'after'), [])
  assert.equal(cli('next', '--state', s.state).step, 'checks')
})

test('#327 verify after: pins が空の設計で full → step: after を返さず、after: null（#326 と同じ並び）', async (t) => {
  const s = await toFull(t)
  const r = await s.drive({ e2e: e2eWith({ reasons: [INTENDED], mutants: [mutant('a + b', 'a - b')] }) })
  assert.equal(r.stop.stop, 'complete')
  assert.ok(!r.steps.some((x) => x.step === 'after' || (x.next && x.next.step === 'after')), JSON.stringify(r.steps.map((x) => x.step || x.next.step)))
  const st = status(s)
  assert.equal(st.after, null)
  assert.equal(st.checks.passed, true)
})

test('#327 verify after: テストの argv が無い台帳で full → step: after を返さず、checks へ進む（#326 の順）。after: null、unseen に「テストの argv が無いので、固定のテストと再現のテストを実装の後に流していない」', async (t) => {
  // checks を流す並びかを見るため、--check を 1 つ渡す（テストの argv が無いので T1 は無い）。
  const s = setupPower(t, { files: { 'src/app.mjs': IMPL, [PIN]: PIN_TEST }, units: PIN_ONLY, test: false, criteria: INV_CRITERIA, args: ['--check', CHECK] })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(cli('next', '--state', s.state).step, 'checks')
  // argv が無いので mutants は空で、「変異 1 件以上」の照合はしない（e2e は変異 0 件で受ける）。
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.ok(!r.steps.some((x) => x.step === 'after' || (x.next && x.next.step === 'after')), JSON.stringify(r.steps.map((x) => x.step || x.next.step)))
  const st = status(s)
  assert.equal(st.after, null)
  assert.ok(unseenText(st).some((x) => plain(x).includes('テストの argv が無いので、固定のテストと再現のテストを実装の後に流していない')), JSON.stringify(st.unseen))
})

test('#327 verify after: after の後に実装のファイルが変わる → 次の next が step: after をもう一度返す', async (t) => {
  const s = await pinFull(t)
  assert.equal(cli('next', '--state', s.state).step, 'after')
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  const key1 = status(s).after.key
  s.writeRepo('src/app.mjs', `${REFACTOR}// もう一度作り直した\n`)
  assert.equal(cli('next', '--state', s.state).step, 'after')
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  const st = status(s)
  assert.notEqual(st.after.key, key1)
  assert.equal(st.after.key, st.impl_key)
})

test('#327 verify after: after を流している間に実装のファイルが変わる → 記録せず pending を捨て、次の next から回復する（#326 の run-tests と同じ）', async (t) => {
  // test_uses の既存のテストが、実装の中身に印 REFACTORED があるとき 1 回だけ repo の実装のファイルを書き換える。
  const edit = ({ d, repo }) => {
    const once = path.join(d, 'marker-edited')
    return `import { existsSync, readFileSync, writeFileSync } from 'node:fs'\nif (readFileSync('src/app.mjs', 'utf8').includes('REFACTORED') && !existsSync(${JSON.stringify(once)})) {\n  writeFileSync(${JSON.stringify(once)}, '1')\n  writeFileSync(${JSON.stringify(path.join(repo, 'src', 'app.mjs'))}, ${JSON.stringify(`${REFACTOR}// 流している間に REFACTORED を書き換えた\n`)})\n}\n`
  }
  const s = await pinFull(t, { files: { 'src/edit.test.mjs': edit }, units: [{ tests: [PIN], pins: [PIN], repros: [], test_uses: ['src/edit.test.mjs'] }], impl: `${REFACTOR}// REFACTORED\n` })
  assert.equal(cli('next', '--state', s.state).step, 'after')
  cli('run-tests', '--state', s.state)
  let st = status(s)
  assert.equal(st.after, null, '記録しない')
  assert.equal(st.pending, null, 'pending を捨てる')
  assert.ok(notBlocked(st), JSON.stringify(st.stopped))
  assert.equal(cli('next', '--state', s.state).step, 'after', '次の next から回復する')
  assert.equal(cli('run-tests', '--state', s.state).code, 0)
  st = status(s)
  assert.equal(st.after.key, st.impl_key)
  assert.equal(afterOf(st, PIN).ok, true)
})

// ---- 変異（mutants） ----

test('#327 verify mutants: T が固定のファイルだけの単位で、変異が生き残る → verdict: survived、出来事を残さない', async (t) => {
  const s = await pinFull(t)
  const r = await s.drive({ e2e: e2eWith({ reasons: [], mutants: [labelMutant()] }) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['survived'])
  assert.deepEqual(pinEvents(st, 'mutants'), [])
  assert.deepEqual(testFailed(st), [])
})

test('#327 verify mutants: T に変わるケースのテストと固定のファイルを持つ単位で、変異が生き残る → verdict: survived、出来事 test_failed（#326 のまま）', async (t) => {
  const s = await pinFull(t, { files: { [TWICE]: TWICE_TEST }, units: PIN_AND_TWICE, impl: REFACTOR_TWICE })
  const r = await s.drive({ e2e: e2eWith({ reasons: [TWICE_INTENDED], mutants: [labelMutant()] }) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['survived'])
  const ev = pinEvents(st, 'mutants').filter((e) => e.kind === 'test_failed')
  assert.equal(ev.length, 1, JSON.stringify(st.events))
  assert.equal(ev[0].unit, 'U1')
})

test('#327 verify mutants: T が固定のファイルだけの単位で、変異が落ちる → killed（#326 のまま）', async (t) => {
  const s = await pinFull(t)
  const r = await s.drive({ e2e: e2eWith({ reasons: [], mutants: [addMutant()] }) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.deepEqual(st.mutants.results.map((x) => x.verdict), ['killed'])
  assert.deepEqual(testFailed(st), [])
})

test('#327 verify mutants: T に固定のファイルを持つ単位の変異が 0 件の e2e の提出 → 拒む', async (t) => {
  const s = await pinFull(t)
  await driveUntil(s.state, 'e2e', {}, { out: s.d })
  const { submit } = openE2e(s.state)
  assert.equal(submit({ reasons: [], mutants: [], numeric_reviews: [] }).ok, false)
  const ok = submit({ reasons: [], mutants: [addMutant()] })
  assert.equal(ok.ok, true, JSON.stringify(ok.problems))
})

test('#327 verify mutants: T に固定のファイルを持たない単位の変異が 0 件 → 受け、unseen（#326 のまま）', async (t) => {
  const bTest = "const m = await import('./b.mjs').catch(() => null)\nif (!m || m.twice(2) !== 4) throw new Error('twice(2) が 4 を返さない')\n"
  const units = [
    { id: 'U1', tests: [PIN], pins: [PIN] },
    { id: 'U2', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], depends_on: ['U1'] },
  ]
  const s = await pinFull(t, { files: { 'src/b.test.mjs': bTest }, units, extraImpl: { 'src/b.mjs': "import { add } from './app.mjs'\nexport const twice = (x) => add(x, x)\n" } })
  const r = await s.drive({ e2e: e2eWith({ reasons: [{ path: 'src/b.test.mjs', verdict: 'intended', quote: 'twice(2) が 4 を返さない' }], mutants: [addMutant()] }) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const st = status(s)
  assert.ok(unseenText(st).some((x) => x.includes('U2') && x.includes('変異を当てていない')), JSON.stringify(st.unseen))
})

// U1 は固定のファイルだけ（covers: AC1）、U2 は固定のファイルを持たない単位。
const B_TEST = "const m = await import('./b.mjs').catch(() => null)\nif (!m || m.twice(2) !== 4) throw new Error('twice(2) が 4 を返さない')\n"
const PIN_AND_PLAIN = [
  { id: 'U1', tests: [PIN], pins: [PIN] },
  { id: 'U2', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], depends_on: ['U1'] },
]
async function e2eQuery(t, opts = {}) {
  const s = await pinFull(t, { files: { 'src/b.test.mjs': B_TEST }, units: PIN_AND_PLAIN, extraImpl: { 'src/b.mjs': "import { add } from './app.mjs'\nexport const twice = (x) => add(x, x)\n" }, ...opts })
  const n = await driveUntil(s.state, 'e2e', {}, { out: s.d })
  assert.equal(n.step, 'e2e', JSON.stringify(n))
  const w = n.args.wave.rows[0]
  cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  const q = cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'e2e')
  assert.equal(q.code, 0, q.error)
  return q
}
const designUnitsHaveNoInvariants = (q) => ((q.inputs.design && q.inputs.design.units) || []).every((u) => !Object.hasOwn(u, 'invariants'))

test('#327 verify e2e: e2e の query の、固定のファイルを持つ単位 → inputs.tests.units[] のその単位の invariants が、その単位の振る舞い不変の基準の id と本文。固定のファイルを持たない単位は空の配列', async (t) => {
  const q = await e2eQuery(t)
  const units = q.inputs.tests.units
  const u1 = units.find((u) => u.id === 'U1')
  const u2 = units.find((u) => u.id === 'U2')
  assert.ok(u1 && u2, JSON.stringify(q.inputs.tests))
  assert.deepEqual(u1.invariants, [{ id: 'AC1', text: INV_TEXT }])
  assert.deepEqual(u2.invariants, [])
  assert.ok(designUnitsHaveNoInvariants(q), 'inputs.design.units には足さない')
})

test('#327 verify e2e: goal の契約が無い台帳で e2e の query → 拒まず、全ての単位の invariants が空の配列', async (t) => {
  const q = await e2eQuery(t, { goal: false })
  const units = q.inputs.tests.units
  assert.ok(units.length >= 2, JSON.stringify(q.inputs.tests))
  for (const u of units) assert.deepEqual(u.invariants, [], JSON.stringify(u))
  assert.ok(designUnitsHaveNoInvariants(q))
})

// 設計の写し（design の references/design.md「設計の写し」）: 役の入力の design.arch_file と units[].file は out/design/ の写しの path で、台帳は名前だけを持つ。
test('設計の写し: e2e の入力の設計書は out/design/ の写しの path で、写しを書き換えると query が拒む', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const seen = []
  const r = await s.drive({
    e2e: ({ query, writeEvidence }) => {
      seen.push(query)
      writeEvidence('e2e.log', 'exit 0: ok\n')
      return { outcome: 'passed', summary: 'ok', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: 'log' }], notes: '', reasons: [], mutants: [], numeric_reviews: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(seen[0].code, 0, seen[0].error)
  assert.equal(seen[0].inputs.design.arch_file, path.join(s.docsDir, '_architecture.md'))
  assert.deepEqual(seen[0].inputs.design.units.map((u) => u.file), [path.join(s.docsDir, 'U1.md')])

  const s2 = setup(t)
  writeFileSync(path.join(s2.docsDir, 'U1.md'), '# 照合していない設計書\n')
  const seen2 = []
  await s2.drive({ e2e: ({ query }) => { seen2.push(query); return null } }, { maxSteps: 3 })
  assert.equal(seen2.length >= 1, true)
  assert.notEqual(seen2[0].code, 0)
  assert.match(seen2[0].error, /指紋/)
})

// 設計の契約の無い run（loom の review mode の repro・単独の verify）は、設計の入力を解かずに null と空のまま渡す。
test('設計の写し: 設計の契約が無い repro の run でも query は通り、入力の design は arch_file: null・units: [] のまま', async (t) => {
  const audit = auditStatusFixture([
    { id: 'F1', claim: '空入力で落ちる', layer: '実装', severity: 'high', evidence_level: 2, claim_kind: 'behavior', paths: ['src/app.mjs'], groups: [] },
  ])
  const s = setup(t, { design: null, auditStatus: audit, args: ['--mode', 'repro', '--phase', 'impl'] })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = []
  const r = await s.drive({
    repro: ({ query }) => {
      seen.push(query)
      return { finding_id: 'F1', verdict: 'not_reproduced', evidence_level: 3, command: 'node src/app.mjs', summary: '再現せず', cleanup_done: true, evidence: [], notes: '' }
    },
  })
  assert.equal(seen[0].code, 0, seen[0].error)
  assert.equal(seen[0].inputs.design.arch_file, null)
  assert.deepEqual(seen[0].inputs.design.units, [])
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
})
