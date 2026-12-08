import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { auditStatusFixture, cli, designFixture, putFile, setup, symlinkEvidence, writeResult } from './test-harness.mjs'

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
      return { outcome: 'passed', summary: '実行した', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: '消えたログ' }], notes: '' }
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
      return { outcome: 'passed', summary: 'ok', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: 'log' }], notes: '' }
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
    e2e: () => ({ outcome: 'not_applicable', summary: '文書のみの成果物のため実行の対象なし', commands: [], cleanup_done: true, evidence: [], notes: '' }),
  })
  assert.equal(r1.stop.stop, 'complete')
  assert.equal(readContract(s1.state, KIND.VERIFY_STATUS).e2e.outcome, 'not_applicable')

  const s2 = setup(t)
  const r2 = await s2.drive({
    e2e: ({ writeEvidence }) => {
      writeEvidence('fail.log', 'TypeError: boom\n')
      return { outcome: 'failed', summary: '起動時に TypeError', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/fail.log', description: 'エラーログ' }], notes: '' }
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
    e2e: () => ({ outcome: 'passed', summary: '証拠無し', commands: [], cleanup_done: true, evidence: [], notes: '' }),
  })
  assert.equal(rFail.stop.stop, 'needs_input')
  assert.equal(rFail.stop.questions[0].id, 'attempts:e2e')
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:e2e', '--text', '証拠ファイルを残すこと').code, 0)

  const rFail2 = await s.drive({
    e2e: () => ({ outcome: 'passed', summary: '証拠無し 2', commands: [], cleanup_done: true, evidence: [], notes: '' }),
  })
  assert.equal(rFail2.stop.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', s.state, '--id', 'attempts:e2e', '--reason', 'やり直し許可').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')
})
