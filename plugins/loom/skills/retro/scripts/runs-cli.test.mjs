// runs-cli.mjs（直近の複数の run の振り返り。#419）のテスト。CLI は本物のプロセスで流し、対象の run は ledger の本物の口で作る。
// 観測は、設計が形を決めた報告（report.json）・問いの契約・run の記録の行・終了状態だけで行う。
//
// 入力の分割と境界
// - 件数 N: 省略 / 下の境界の内（2）と外（1・0）/ 整数でない / 安全な整数の内と外 / 数の別表記
// - 対象の run: 状態（完了・失敗・取消・入力待ち・開いたまま・再開の後）/ 種類（retro・ほか・不明）/ 開始時刻（違う・同じ）/ 読める・読めない
// - 対象の数: N より多い / 少ない / 読めた run が 0・1・2 件
// - 出来事の出どころ: 行 / 黒板の status の出来事 / audit の確定した指摘 / どちらにも無い
// - 黒板: 特定できる / 絶対 path が無い / 結び直された / 契約が読めない / 2 つの run が共有する
// - 時期: 対象を固定する前 / 固定の途中 / 固定した後の追記
// - probe の判定: supported・refuted・ほか × 確認の agree・disagree・unverifiable・無し / 提案が合う・合わない
// - next: 最初 / 答えの前の再送 / 答えの後 / 終わった後 / 途中で落ちた後
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PREVENT_LEVELS, QUOTE_MIN, norm } from '../../ledger/scripts/api.mjs'
import {
  answer, appending, checkpoint, completed, crashing, dropLocks, ev, finding, initArgv, initRetro, iso, judgment, locateRun, makeSingles, next, ok, on, queries, queryOf,
  readJson, refused, reportFile, retroState, rowsFile, rowsOf, runIn, runRetro, single, statusOf, stopOf, tree, world,
} from './runs-test-harness.mjs'

const ids = (list) => list.map((x) => x.run_id)
const last = (dir) => Math.max(...rowsOf(dir).map((r) => r.seq))
const NONE = '読めた記録の範囲では無い'
const UNSURE = '確かめられない'
const INCOMPARABLE = '比較不能'
const parentDir = (run) => path.dirname(run.dir)
const breakTail = (dir) => appendFileSync(rowsFile(dir), '{壊れた行\n')
const breakHead = (dir) => writeFileSync(rowsFile(dir), `壊れた行\n${readFileSync(rowsFile(dir), 'utf8')}`)
// 失敗の無い 2 つの run（黒板は別）。
const healthy = (w) => makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2]])
// 失敗が 1 件ある 2 つの run。
const failing = (w) => makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [ev(1, 'check_failed', '検査 lint が終了コード 1 で落ちた')] }]])

test('fixture の前提: 本物の口で作った単体の run は受付・手・終わりの行を持ち、検査に落ちた verify も complete で終わって行に失敗が現れない', (t) => {
  const w = world(t)
  const [, v] = failing(w)
  const rows = rowsOf(v.dir)
  assert.deepEqual(rows.map((r) => [r.kind, r.state]), [['accept', 'accepted'], ['start', 'started'], ['settle', 'initialized'], ['start', 'started'], ['settle', 'accepted'], ['end', 'complete']])
  assert.equal(rows[0].at, iso(2))
  assert.equal(readJson(path.join(v.board, 'out', 'verify', 'status.json')).events[0].kind, 'check_failed')
})

// ---------------- 件数 ----------------

for (const n of ['1', '0', '-1', '2.5', 'abc', '', '02', '+2', '2e0', ' 2', '9007199254740992']) {
  test(`init は --count ${JSON.stringify(n)} を終了状態 2 で拒み、何も作らない`, (t) => {
    const w = world(t)
    healthy(w)
    const board = retroState(w)
    const before = tree(w.d)
    refused(w.cli(initArgv(w, board, ['--count', n])))
    assert.deepEqual(tree(w.d), before)
  })
}

test('件数の省略は 2 件で、2・3 は指定どおりの件数を開始の新しい順に選び、安全な整数の上限は在る run の全てと不足を返す', (t) => {
  const w = world(t)
  const runs = makeSingles(w, [['goal', 'a', 1], ['design', 'b', 2], ['test', 'c', 3], ['verify', 'd', 4]])
  const newest = runs.map((r) => r.id).reverse()
  for (const [count, want] of [[undefined, 2], [2, 2], [3, 3], [Number.MAX_SAFE_INTEGER, 4]]) {
    const { report } = runRetro(w, count)
    const requested = count ?? 2
    assert.deepEqual(ids(report.runs), newest.slice(0, want), `count ${count}`)
    assert.deepEqual([report.requested, report.selected, report.readable, report.shortfall, report.comparable], [requested, want, want, requested - want, true], `count ${count}`)
  }
})

// ---------------- 対象の選び方 ----------------

test('完了状態で絞らず（完了・失敗・取消・入力待ち・開いたまま・再開の後）retro だけを除き、再開した run を 1 件と数え、状態と種類を開示する', (t) => {
  const w = world(t)
  const at = (owner, minute) => on(owner, w.board(owner), minute)
  const loomB = (minute) => on('loom', w.board('resumed'), minute)
  const out = w.drive([
    at('goal', 1).init('goal'), at('goal', 1).finish('complete'),
    at('design', 2).init('design'), at('design', 2).finish('failed'),
    at('test', 3).init('test'), at('test', 3).finish('cancelled'),
    at('loom', 4).init('loom'), at('loom', 4).finish('needs_input'),
    at('implement', 5).init('implement'),
    loomB(6).init('resumed'), loomB(6).finish('needs_input'), loomB(20).record({ kind: 'start', subject: 'goal' }), loomB(21).record({ kind: 'settle', subject: 'goal', state: 'done' }), loomB(22).finish('complete'),
    at('retro', 7).init('retro'), at('retro', 7).finish('complete'),
  ])
  const { report } = runRetro(w, 6)
  assert.deepEqual(report.runs.map((r) => [r.run_id, r.run_kind, r.started_at, r.state]), [
    [out.resumed.run_id, 'loom', iso(6), 'complete'],
    [out.implement.run_id, 'implement', iso(5), 'open'],
    [out.loom.run_id, 'loom', iso(4), 'stopped'],
    [out.test.run_id, 'test', iso(3), 'cancelled'],
    [out.design.run_id, 'design', iso(2), 'failed'],
    [out.goal.run_id, 'goal', iso(1), 'complete'],
  ])
  assert.deepEqual(report.runs.map((r) => r.last_seq), report.runs.map((r) => last(path.join(path.dirname(out.goal.run_dir), r.run_id))))
})

test('開始時刻が同じ run は run ID の昇順で選ぶ', (t) => {
  const w = world(t)
  const runs = makeSingles(w, ['a', 'b', 'c', 'd'].map((x) => ['goal', x, 1]))
  assert.deepEqual(ids(runRetro(w, 2).report.runs), runs.map((r) => r.id).sort().slice(0, 2))
})

test('読めない記録も枠を使い（古い run で埋め合わせない）、種類の分からない記録は種類不明として数え、読めない retro は除く', (t) => {
  const w = world(t)
  const [, b, c, d, r] = makeSingles(w, [['goal', 'a', 1], ['design', 'b', 2], ['test', 'c', 3], ['verify', 'd', 4], ['retro', 'e', 5]])
  breakTail(c.dir)
  breakHead(d.dir)
  breakTail(r.dir)
  const { report } = runRetro(w, 3)
  assert.deepEqual(ids(report.runs), [b.id])
  assert.deepEqual(report.unreadable.map((x) => [x.run_id, x.run_kind, x.started_at, x.cause]), [[d.id, null, iso(4), 'run_ref_broken'], [c.id, 'test', iso(3), 'run_ref_broken']])
  assert.ok(report.unreadable.every((x) => x.reason))
  assert.deepEqual([report.requested, report.selected, report.readable, report.shortfall, report.comparable], [3, 3, 1, 0, false])
})

// ---------------- 不足と比較不能 ----------------

for (const [what, specs, damage, want] of [
  ['対象が無い', [], () => {}, [2, 0, 0, 2]],
  ['1 件しか無い', [['verify', 'a', 1, { events: [ev(1, 'check_failed', '検査 lint が終了コード 1 で落ちた')] }]], () => {}, [2, 1, 1, 1]],
  ['2 件のうち 1 件が読めない', [['goal', 'a', 1], ['verify', 'b', 2]], (runs) => breakTail(runs[1].dir), [2, 2, 1, 0]],
]) {
  test(`読めた run が 2 件未満（${what}）なら、出来事の有無によらず probe を呼ばずに比較不能と報告する`, (t) => {
    const w = world(t)
    damage(makeSingles(w, specs))
    const { report, asked } = runRetro(w)
    assert.equal(asked, false)
    assert.deepEqual([report.requested, report.selected, report.readable, report.shortfall], want)
    assert.equal(report.comparable, false)
    assert.ok(report.conclusion.includes(INCOMPARABLE), report.conclusion)
    assert.ok(!report.conclusion.includes(NONE), report.conclusion)
  })
}

// ---------------- 発生ゼロと言える条件 ----------------

test('同じ黒板で単体のスキルを順に流し全て失敗なしで終えた run は欠落でなく、対象でない run の持ち主の失敗も混ぜずに「読めた記録の範囲では無い」とする', (t) => {
  const w = world(t)
  const [old, g, d] = makeSingles(w, [['verify', 'a', 1, { events: [ev(1, 'check_failed', '前の run の検査が落ちた')] }], ['goal', 'a', 2], ['design', 'a', 3]])
  const { report, asked } = runRetro(w, 2)
  assert.equal(asked, false, '出来事が無ければ probe を呼ばない')
  assert.deepEqual(ids(report.runs), [d.id, g.id])
  assert.deepEqual(report.events, [])
  assert.ok(report.conclusion.includes(NONE), report.conclusion)
  for (const r of report.runs) assert.deepEqual([r.board.state, r.missing_seqs, r.missing_evidence, r.unsettled, r.events], ['read', [], [], [], 0])
  // 対象に入れば、その run の失敗として数える。
  assert.deepEqual(runRetro(w, 3).report.events.map((e) => e.run_id), [old.id])
})

test('status を書かない持ち主（本物の locate）の正常に終わった run は欠落と扱わず、「読めた記録の範囲では無い」とする', (t) => {
  const w = world(t)
  const runs = ['a', 'b'].map((name) => locateRun(w, name))
  for (const r of runs) {
    assert.deepEqual([rowsOf(r.dir).at(-1).kind, rowsOf(r.dir).at(-1).state], ['end', 'complete'], 'fixture の前提: 正常に終わっている')
    assert.equal(existsSync(path.join(r.board, 'out', 'locate', 'status.json')), false, 'fixture の前提: status を書いていない')
  }
  const { report, asked } = runRetro(w)
  assert.equal(asked, false)
  assert.deepEqual(ids(report.runs).sort(), runs.map((r) => r.id).sort())
  for (const r of report.runs) assert.deepEqual([r.run_kind, r.board.state, r.missing_seqs, r.missing_evidence], ['locate', 'read', [], []])
  assert.ok(report.conclusion.includes(NONE), report.conclusion)
})

// 前の版の loom が残した status（今の loom が書かない mode・cycle_limit と、報告の項目の種類を持つ）。
const PAST_LOOM = {
  '判断待ちで止まった mode の run': {
    ...stopOf('needs_input', '人間が決める項目がある'),
    fields: {
      mode: 'update', cycle_limit: 2, experiments: [],
      report: {
        stop: 'needs_input', headline: '利用者の判断を待って止まっている（1 件）', asked: [], disclosures: [],
        actions: [{
          id: 'baseline:FG1', kind: 'baseline', blocking: true, ask: '目標の層の指摘をどう扱うか', recommendation: '推奨なし（利用者にしか決められない）', has_recommendation: false,
          impact: '判断を反映する', evidence: 'out/loom/status.json', risk: '目標とずれる', answer_with: 'CLI answer',
        }],
      },
    },
  },
  'playbook の run': { ...stopOf('complete'), fields: { mode: null, playbook: 'fix', cycle_limit: 2 } },
}
for (const [what, { fields, ...stopped }] of Object.entries(PAST_LOOM)) {
  test(`前の版の loom の status（${what}）を、欠落と扱わずに読んで出来事を数える`, (t) => {
    const w = world(t)
    const [, past] = makeSingles(w, [['goal', 'a', 1], ['loom', 'b', 2, { stopped }]])
    const { playbook: _p, cycle_limit: _c, ...base } = statusOf('loom', { stopped, events: [ev(1, 'check_failed', '検査 lint が終了コード 1 で落ちた')] })
    writeFileSync(path.join(past.board, 'out', 'loom', 'status.json'), JSON.stringify({ ...base, ...fields }))
    const { report } = runRetro(w)
    const r = runIn(report, past)
    assert.deepEqual([r.run_kind, r.board.state], ['loom', 'read'], JSON.stringify(r))
    assert.deepEqual(report.events.map((e) => e.kind), ['check_failed'])
  })
}

const GAPS = [
  ['連番の抜け', (w) => {
    const [, v] = healthy(w)
    writeFileSync(rowsFile(v.dir), readFileSync(rowsFile(v.dir), 'utf8').split('\n').filter((l) => !l.includes('"seq":2,')).join('\n'))
    return { run: v, see: (r) => assert.deepEqual(r.missing_seqs, [2]) }
  }],
  ['行に絶対 path が無く黒板を特定できない', (w) => ({ run: makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { refs: false }]])[1], see: noBoard })],
  ['黒板が後の run に結び直されている', (w) => ({ run: makeSingles(w, [['verify', 'a', 1], ['verify', 'a', 2, { open: 'rebind' }]])[0], see: noBoard })],
  ['黒板が丸ごと消えている', (w) => {
    const [, v] = healthy(w)
    rmSync(v.board, { recursive: true })
    return { run: v, see: noBoard }
  }],
  ['黒板の status の契約が読めない', (w) => {
    const [, v] = healthy(w)
    writeFileSync(path.join(v.board, 'out', 'verify', 'status.json'), '{"schema":1}')
    return { run: v, see: noBoard }
  }],
]
function noBoard(r) {
  assert.equal(r.board.state, 'missing')
  assert.ok(r.board.reason, '理由がある')
}
for (const [what, make] of GAPS) {
  test(`出来事が 0 件でも証拠の欠落（${what}）があれば「確かめられない」とし、欠けた run の数と箇所を開示する`, (t) => {
    const w = world(t)
    const { run, see } = make(w)
    const { report, asked } = runRetro(w, 2)
    assert.equal(asked, false)
    assert.deepEqual(report.events, [])
    see(runIn(report, run))
    assert.ok(report.conclusion.includes(UNSURE) && !report.conclusion.includes(NONE), report.conclusion)
    assert.match(report.conclusion, /1/)
  })
}

test('読めた run が 2 件あっても、読めない対象があれば出来事 0 件を「確かめられない」とする', (t) => {
  const w = world(t)
  const runs = makeSingles(w, [['goal', 'a', 1], ['design', 'b', 2], ['verify', 'c', 3]])
  breakTail(runs[2].dir)
  const { report } = runRetro(w, 3)
  assert.equal(report.comparable, true)
  assert.ok(report.conclusion.includes(UNSURE) && !report.conclusion.includes(NONE), report.conclusion)
})

test('悪かった出来事の行の refs の絶対 path が無くなっていれば missing_evidence に開示し、在るファイルは挙げない', (t) => {
  const w = world(t)
  const board = w.board('b')
  const [kept, gone] = [w.evidence(board, 'kept.json'), w.evidence(board, 'gone.json')]
  const o = on('verify', board, 2)
  const out = w.drive([single(w, 'goal', 'a', 1), o.init('v'), o.record({ kind: 'reject', subject: 'w1:t1', state: 'rejected', refs: [kept] }), o.record({ kind: 'reject', subject: 'w1:t2', state: 'rejected', refs: [gone] }), o.status({ stopped: stopOf('complete') })])
  rmSync(gone)
  const { report } = runRetro(w)
  const r = report.runs.find((x) => x.run_id === out.v.run_id)
  assert.equal(report.events.length, 2)
  assert.ok(r.missing_evidence.length > 0, '欠けた証拠がある')
  assert.ok(!r.missing_evidence.join('\n').includes(kept), '在るファイルを欠けたと言わない')
  assert.deepEqual(report.runs.find((x) => x.run_id !== out.v.run_id).missing_evidence, [])
})

test('未確定の試行を開示し、再開の後に始め直して確定した手は挙げない', (t) => {
  const w = world(t)
  const o = on('loom', w.board('b'), 2)
  const hand = { kind: 'start', stage: 'impl', round: 2, subject: 'hand:1' }
  const lost = { kind: 'start', stage: 'spec', round: 3, subject: 'hand:2' }
  const out = w.drive([single(w, 'goal', 'a', 1), o.init('l'), o.record(hand), o.finish('blocked', '記録を読めない'), o.record(hand), o.record({ ...hand, kind: 'settle', state: 'done' }), o.record(lost, 'lost')])
  const { report } = runRetro(w)
  assert.deepEqual(report.runs.find((x) => x.run_id === out.l.run_id).unsettled, [{ seq: out.lost.seq, attempt: out.lost.attempt, stage: 'spec', round: 3, subject: 'hand:2' }])
})

// ---------------- 悪かった出来事 ----------------

test('単体の verify と audit が失敗を黒板にだけ残して complete で終わった run を発生ゼロとせず、status の出来事と確定した指摘を数える', (t) => {
  const w = world(t)
  const claim = '仕様が入力の上限を決めていない'
  const [v, a] = makeSingles(w, [
    ['verify', 'a', 1, { events: [ev(1, 'check_failed', '検査 lint が終了コード 1 で落ちた')] }],
    ['audit', 'b', 2, { status: { findings: { verdict_counts: [], layer_counts: [], confirmed: [finding('C1', claim)], unverifiable: [finding('C2', '確かめられなかった指摘')] } } }],
  ])
  const { report, asked } = runRetro(w)
  assert.equal(asked, true)
  assert.deepEqual(report.events.map((e) => [e.id, e.source, e.run_id, e.seqs, e.text]).sort(), [
    [`${v.id}@verify/status:E1`, 'board', v.id, [last(v.dir)], '検査 lint が終了コード 1 で落ちた'],
    [`${a.id}@audit/status-design:C1`, 'board', a.id, [last(a.dir)], claim],
  ].sort())
  assert.equal(report.events.find((e) => e.run_id === v.id).kind, 'check_failed')
  assert.deepEqual([runIn(report, v).events, runIn(report, a).events], [1, 1])
})

test('status の出来事のうち今の失敗の種類だけを数え、rejected_output・判断・ほかの種類は数えない', (t) => {
  const w = world(t)
  const counted = [
    'agent_missing', 'not_seen', 'write_outside', 'test_modified', 'import_mismatch', 'input_not_read', 'unit_removed', 'audit_internal', 'launch_mismatch',
    'check_failed', 'test_failed', 'verify_failed', 'build_failed', 'full_review_failed', 'missing_test', 'missing_impl', 'missing_exam', 'missing_plan',
  ]
  const other = ['rejected_output', 'decision_limit', 'missing_file', 'missing_arch', 'missing_spec', 'missing_full_review', 'answered']
  makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [...counted, ...other].map((k, i) => ev(i + 1, k, `${k} の出来事の本文`)) }]])
  assert.deepEqual(runRetro(w).report.events.map((e) => e.kind).sort(), [...counted].sort())
})

test('行は reject・block・limit・rework・redo と、失敗で止まった子と、failed の end を数え、入力待ち・取消・完了の子は数えない', (t) => {
  const w = world(t)
  const board = w.board('b')
  const o = on('loom', board, 2)
  const v = on('verify', board, 2)
  const out = w.drive([
    single(w, 'goal', 'a', 1), single(w, 'design', 'c', 3, { stopped: stopOf('cancelled') }),
    o.init('l'), o.record({ kind: 'start', subject: 'verify', refs: [w.evidence(board)] }), o.attempt('L1'), v.init(),
    v.status({ stopped: stopOf('failed', '子が落ちた') }), v.status({ stopped: stopOf('blocked', '子が止まった') }), v.status({ stopped: stopOf('limit', '子が上限に達した') }),
    v.status({ stopped: stopOf('needs_input', '子の問い') }), v.status({ stopped: stopOf('cancelled', '子の取消') }), v.status({ stopped: stopOf('complete') }),
    o.record({ kind: 'reject', stage: 'impl', round: 4, subject: 'w1:t1', state: 'rejected' }, 'reject'), o.record({ kind: 'rework', subject: 'r', state: 'queued' }), o.record({ kind: 'redo', subject: 'r', state: 'queued' }),
    o.finish('needs_input', '問い'), o.finish('blocked', '止まった'), o.finish('limit', '上限'), o.status({ stopped: stopOf('failed', '回復できない') }),
  ])
  const { report } = runRetro(w, 3)
  const seen = report.events.filter((e) => e.source === 'row')
  assert.equal(seen.length, report.events.length)
  assert.ok(seen.every((e) => e.run_id === out.l.run_id && e.id === `${e.run_id}#${e.seqs[0]}`))
  assert.deepEqual(seen.map((e) => [e.kind, e.state]).sort(), [
    ['block', 'blocked'], ['child', 'blocked'], ['child', 'failed'], ['child', 'limit'], ['end', 'failed'], ['limit', 'limit'], ['redo', 'queued'], ['reject', 'rejected'], ['rework', 'queued'],
  ])
  const { seqs, stage, round, subject } = seen.find((e) => e.kind === 'reject')
  assert.deepEqual([seqs, stage, round, subject], [[out.reject.seq], 'impl', 4, 'w1:t1'], '段・周・対象は行の欄を写す')
})

test('同じ黒板で続けた 2 回目の run の子は、受付の行が無くても status の失敗を数え、前の run の黒板は結び直しとして開示する', (t) => {
  const w = world(t)
  const board = w.board('a')
  const ref = [w.evidence(board)]
  const loom = (m) => on('loom', board, m)
  const verify = (m) => on('verify', board, m)
  const hand = (m) => [verify(m).record({ kind: 'start', subject: `w1:t${m}`, refs: ref }), verify(m).record({ kind: 'settle', subject: `w1:t${m}`, state: 'accepted', refs: ref })]
  const out = w.drive([
    loom(1).init('first'), loom(1).attempt('L1'), verify(1).init(), hand(1), verify(1).status({ stopped: stopOf('complete') }), loom(1).status({ stopped: stopOf('complete') }),
    loom(2).cont('second'), loom(2).attempt('L2'), hand(2), verify(2).status({ events: [ev(1, 'check_failed', '2 回目の検査が落ちた')], stopped: stopOf('complete') }), loom(2).status({ stopped: stopOf('complete') }),
  ])
  const children = rowsOf(out.second.run_dir).filter((r) => r.kind === 'child')
  assert.deepEqual(children.map((r) => r.subject.split(':').slice(0, 2).join(':')), ['verify:complete'], 'fixture の前提: 2 回目の run に子の受付の行が無い')
  const { report } = runRetro(w)
  assert.deepEqual(ids(report.runs), [out.second.run_id, out.first.run_id])
  assert.deepEqual(report.events.map((e) => e.id), [`${out.second.run_id}@verify/status:E1`])
  assert.deepEqual(report.runs.map((r) => r.board.state), ['read', 'missing'])
})

// ---------------- 二重に数えない ----------------

test('再開の後の同じ停止は 1 件に畳んで全ての連番を持ち、違う停止は別に数える', (t) => {
  const w = world(t)
  const board = w.board('b')
  const o = on('loom', board, 2)
  const out = w.drive([
    single(w, 'goal', 'a', 1), o.init('l'), o.record({ kind: 'start', subject: 'h1', refs: [w.evidence(board)] }),
    o.finish('blocked', '同じ理由'), o.record({ kind: 'start', subject: 'h2' }), o.finish('blocked', '同じ理由'), o.record({ kind: 'start', subject: 'h3' }), o.finish('blocked', '別の理由'),
  ])
  const blocks = rowsOf(out.l.run_dir).filter((r) => r.kind === 'block').map((r) => r.seq)
  assert.equal(blocks.length, 3, 'fixture の前提: 停止の行が 3 つ')
  const { report } = runRetro(w)
  assert.deepEqual(report.events.map((e) => [e.id, e.seqs]), [[`${out.l.run_id}#${blocks[0]}`, blocks.slice(0, 2)], [`${out.l.run_id}#${blocks[2]}`, [blocks[2]]]])
})

test('audit の段ごとのファイルが持つ同じ出来事は 1 件、id か黒板の違う同じ本文の出来事は別の件に数える', (t) => {
  const w = world(t)
  const text = '担当が結果を返さなかった'
  const same = [ev(1, 'agent_missing', text), ev(2, 'agent_missing', text)]
  const a = on('audit', w.board('a'), 1)
  const out = w.drive([
    a.init('a'), a.record({ kind: 'start', subject: 'w1:t1', refs: [w.evidence(w.board('a'))] }), a.status({ events: same }), a.status({ phase: 'impl', events: same, stopped: stopOf('complete') }, 'status-impl.json'),
    single(w, 'verify', 'b', 2, { events: [ev(1, 'agent_missing', text)] }), single(w, 'verify', 'c', 3, { events: [ev(1, 'agent_missing', text)] }),
  ])
  const { report } = runRetro(w, 3)
  const inAudit = report.events.filter((e) => e.run_id === out.a.run_id).map((e) => e.id)
  assert.deepEqual(inAudit.map((id) => id.replace(/status-(design|impl)/, 'status-*')).sort(), [`${out.a.run_id}@audit/status-*:E1`, `${out.a.run_id}@audit/status-*:E2`])
  assert.equal(report.events.length, 4)
})

test('2 つの対象が同じ黒板の同じ持ち主を指すとき、同じ出来事は開始の新しい run にだけ数える', (t) => {
  const w = world(t)
  const board = w.board('a')
  const e1 = ev(1, 'check_failed', '検査 lint が終了コード 1 で落ちた')
  const loom = on('loom', board, 2)
  const verify = on('verify', board, 2)
  const out = w.drive([
    single(w, 'verify', 'a', 1, { events: [e1] }),
    loom.init('l'), loom.record({ kind: 'start', subject: 'verify', refs: [w.evidence(board)] }), loom.attempt('L1'),
    verify.status({ events: [e1, ev(2, 'test_failed', '単体テストが落ちた')], stopped: stopOf('complete') }), loom.status({ stopped: stopOf('complete') }),
  ])
  const { report } = runRetro(w)
  assert.deepEqual(report.runs.map((r) => [r.run_id, r.board.state, r.events]), [[out.l.run_id, 'read', 2], [out['verify:a:1'].run_id, 'read', 0]])
  assert.deepEqual(report.events.map((e) => e.id), [1, 2].map((n) => `${out.l.run_id}@verify/status:E${n}`))
})

// ---------------- 対象の固定 ----------------

test('対象を固定した後に足された行と黒板の出来事は読まず、次の振り返りが数える', (t) => {
  const w = world(t)
  const board = w.board('b')
  const o = on('loom', board, 2)
  const out = w.drive([single(w, 'goal', 'a', 1), o.init('l'), o.record({ kind: 'start', subject: 'h1', refs: [w.evidence(board)] })])
  const fixed = last(out.l.run_dir)
  const r = initRetro(w)
  w.drive([o.record({ kind: 'reject', subject: 'h1', state: 'rejected' }), o.status({ events: [ev(1, 'build_failed', '固定した後に落ちた')], stopped: stopOf('blocked', '固定した後に止まった') })])
  ok(next(w, r))
  const report = completed(w, r)
  assert.deepEqual(report.events, [])
  assert.equal(runIn(report, { id: out.l.run_id }).last_seq, fixed)
  assert.equal(runIn(report, { id: out.l.run_id }).state, 'open')
  assert.deepEqual(runRetro(w).report.events.map((e) => e.kind).sort(), ['block', 'build_failed', 'reject'])
})

test('黒板を読んだ直後に足された行も最終連番に入る（固定した連番より後の出来事が黒板の証拠に混ざらない順で読む）', (t) => {
  const w = world(t)
  const [, v] = healthy(w)
  const seq = last(v.dir) + 1
  const row = JSON.stringify({ ...rowsOf(v.dir)[3], kind: 'reject', state: 'rejected', subject: 'late', seq })
  const r = initRetro(w, 2, appending(w, { read: path.join(v.board, 'out', 'verify', 'status.json'), rows: rowsFile(v.dir), row }))
  assert.equal(last(v.dir), seq, '前提: status を読んだ直後に行が足された')
  if (ok(next(w, r)).step === 'probe') answer(w, r)
  const report = completed(w, r)
  assert.equal(runIn(report, v).last_seq, seq)
  assert.deepEqual(report.events.map((e) => e.id), [`${v.id}#${seq}`])
})

test('黒板を読んでいる間に記録が壊れて読み直せない run は、読めない記録に移して数える', (t) => {
  const w = world(t)
  const [g, v] = healthy(w)
  const r = initRetro(w, 2, appending(w, { read: path.join(v.board, 'out', 'verify', 'status.json'), rows: rowsFile(v.dir), row: '{壊れた行' }))
  const report = completed(w, r)
  assert.deepEqual([ids(report.runs), report.unreadable.map((x) => [x.run_id, x.run_kind, x.cause])], [[g.id], [[v.id, 'verify', 'run_ref_broken']]])
  assert.deepEqual([report.selected, report.readable, report.comparable], [2, 1, false])
})

// ---------------- 証拠と問い ----------------

test('証拠は件数に入れず、同じ本文を回数つきで 1 件に畳み、長い本文を切ったと書いて、出来事と一緒に問いの事実にする', (t) => {
  const w = world(t)
  const board = w.board('b')
  const loom = on('loom', board, 2)
  const verify = on('verify', board, 2)
  const long = 'あ'.repeat(2500)
  const rejected = '提出の引用が合わない'
  const claims = ['仕様が入力の上限を決めていない', '差し戻しに関係の無い指摘の本文']
  const findings = {
    schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', method: 'llm',
    findings: claims.map((claim, i) => ({ id: `F${i + 1}`, layer: 'spec', severity: 'high', claim, path: 'docs/spec.md', quote: '入力の長さは呼び出し元が決める' })),
  }
  const out = w.drive([
    single(w, 'goal', 'a', 1), loom.init('l'), loom.record({ kind: 'start', subject: 'verify', refs: [w.evidence(board)] }), loom.attempt('L1'), verify.init(),
    on('audit', board, 2).contract('findings-1-1-1-4-llm.json', findings, 'impl'), loom.record({ kind: 'rework', stage: 'impl', subject: 'r', state: 'queued', refs: ['impl/findings-1-1-1-4-llm#F1'] }),
    verify.status({ events: [ev(1, 'rejected_output', rejected), ev(2, 'rejected_output', rejected), ev(3, 'check_failed', '落ちた')], stopped: stopOf('limit', '起動数の上限に達した') }),
    loom.status({ events: [ev(1, 'decision_limit', long)], stopped: stopOf('complete', '完了の理由は証拠にしない') }),
  ])
  const r = initRetro(w)
  assert.equal(ok(next(w, r)).step, 'probe')
  const q = queryOf(r)
  answer(w, r)
  const report = completed(w, r)

  assert.deepEqual(report.events.map((e) => e.kind).sort(), ['check_failed', 'child', 'rework'])
  assert.ok(report.evidence.every((x) => x.run_id === out.l.run_id && Number.isInteger(x.seq)), 'どの証拠も run ID と連番を持つ')
  assert.equal(report.evidence.length, 4)
  const find = (part) => { const x = report.evidence.find((y) => y.text.includes(part)); assert.ok(x, `証拠に ${part.slice(0, 20)} がある`); return x }
  assert.deepEqual([find(rejected).owner, find(rejected).kind, find(rejected).count], ['verify', 'rejected_output', 2])
  assert.deepEqual([find('起動数の上限に達した').owner, find('起動数の上限に達した').count], ['verify', 1])
  find(claims[0])
  const cut = find('あ'.repeat(2000))
  assert.ok(!cut.text.includes('あ'.repeat(2001)) && /切/.test(cut.text), '2000 字で切り、切ったと書く')

  assert.deepEqual(q.intents, [])
  assert.deepEqual(q.facts.filter((f) => f.type === 'evidence').map((f) => f.id).sort(), report.evidence.map((x) => x.id).sort())
  assert.deepEqual(q.facts.filter((f) => f.type !== 'evidence').map((f) => f.id).sort(), report.events.map((e) => e.id).sort())
  for (const f of q.facts) assert.ok(f.claim === f.quote && norm(f.quote).length >= QUOTE_MIN, `引用の照合に足りる同じ文: ${JSON.stringify(f)}`)
  assert.match(q.plan_guide, /basis/)
  assert.ok(q.prevention_guide.includes(PREVENT_LEVELS.join(' > ')), '提案の依頼に層の順が載る')
})

// ---------------- 原因と改善案 ----------------

test('supported で確認が agree の判定だけを原因にし、基にした出来事に印を付け、決まらなかった問いを開示する', (t) => {
  const w = world(t)
  makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [ev(1, 'check_failed', '検査 lint が落ちた出来事'), ev(2, 'test_failed', '単体テストが落ちた出来事'), ev(3, 'rejected_output', '提出の引用が合わない')] }]])
  const r = initRetro(w)
  ok(next(w, r))
  const facts = queryOf(r).facts
  const id = (part) => facts.find((f) => f.claim.includes(part)).id
  const [e1, e2, x] = [id('検査 lint'), id('単体テスト'), id('提出の引用')]
  answer(w, r, [
    judgment('I1', [e1], { layer: 'impl' }), judgment('I2', [x]),
    judgment('I3', [e2], { confirm: 'disagree' }), judgment('I4', [e2], { confirm: 'unverifiable' }), judgment('I5', [e2], { confirm: null }),
    judgment('I6', [e2], { verdict: 'refuted' }), judgment('I7', [e2], { verdict: 'partial' }),
  ], [{ intent_id: 'I8', key: 'k8', reason: '試行の上限に達した' }])
  const report = completed(w, r)
  assert.deepEqual(report.causes.map((c) => [c.summary, c.basis]), [['I1 の原因の本文', [e1]], ['I2 の原因の本文', [x]]])
  assert.deepEqual(report.events.map((e) => [e.id, !!e.explained]).sort(), [[e1, true], [e2, false]].sort())
  // 採らなかった判定も、何が足りなかったかの理由つきで残る。
  assert.deepEqual(report.undecided.map((u) => u.intent_id).sort(), ['I3', 'I4', 'I5', 'I6', 'I7', 'I8'])
  const reasonOf = (intent) => report.undecided.find((u) => u.intent_id === intent).reason
  for (const [intent, why] of [['I3', 'disagree'], ['I4', 'unverifiable'], ['I5', '確認'], ['I6', 'refuted'], ['I7', 'partial']]) assert.ok(reasonOf(intent).includes(why), `${intent}: ${reasonOf(intent)}`)
  assert.equal(reasonOf('I8'), '試行の上限に達した')
})

test('改善案は層の順に並べ、安い信号は深掘りが要ったときだけ載せ、合わない提案は提案だけを理由つきで落として原因は残す', (t) => {
  const w = world(t)
  failing(w)
  const p = (level, extra = {}) => ({ level, proposal: `${level} で止める`, evidence_event: null, ...(level === 'structure' ? {} : { why_not_higher: '上の層では止められない' }), ...extra })
  const good = [...PREVENT_LEVELS].reverse()
  const { report } = runRetro(w, 2, (q) => {
    const e = q.facts[0].id
    const at = (x) => ({ ...x, evidence_event: x.evidence_event ?? e })
    return [
      ...good.map((level, i) => judgment(`G${i}`, [e], { prevention: at(p(level, { deep_dig: i === 0, cheap_signal: '警告の数' })) })),
      judgment('B1', [e], { prevention: at(p('doc', { evidence_event: '問いに無い出来事' })) }),
      judgment('B2', [e], { prevention: at(p('lint', { why_not_higher: null })) }),
      judgment('B3', [e], { prevention: at(p('structure', { deep_dig: true })) }),
      judgment('N1', [e]),
      judgment('X1', [e], { confirm: 'disagree', prevention: at(p('structure')) }),
    ]
  })
  const causeOf = (id) => report.causes.find((c) => c.summary === `${id} の原因の本文`).id
  assert.equal(report.causes.length, good.length + 4)
  assert.deepEqual(report.improvements.map((x) => [x.level, x.proposal, x.cause, x.evidence_event]), PREVENT_LEVELS.map((l) => [l, `${l} で止める`, causeOf(`G${good.indexOf(l)}`), report.events[0].id]))
  assert.deepEqual(report.improvements.map((x) => x.cheap_signal), PREVENT_LEVELS.map((l) => (l === good[0] ? '警告の数' : null)))
  assert.deepEqual(report.rejected_improvements.map((x) => x.cause).sort(), ['B1', 'B2', 'B3'].map(causeOf).sort())
  assert.ok(report.rejected_improvements.every((x) => [x.reasons].flat().length > 0 && [x.reasons].flat().every(Boolean)))
})

test('報告は設計の形で、retro の記録に根拠の run ID と最終連番を持つ確定の行・complete の終わりの順に残る', (t) => {
  const w = world(t)
  const targets = failing(w)
  const { report, dir } = runRetro(w, 3, (q) => [judgment('I1', [q.facts[0].id], { prevention: { level: 'structure', proposal: '構造で止める', evidence_event: q.facts[0].id } })])
  const keys = (o) => Object.keys(o).sort()
  const same = (o, list) => assert.deepEqual(keys(o), list.split(' ').sort())
  same(report, 'schema run_id conclusion requested selected readable shortfall comparable runs unreadable events evidence causes improvements rejected_improvements undecided')
  same(report.runs[0], 'run_id run_kind playbook started_at state last_seq events missing_seqs unsettled board missing_evidence')
  same(report.events[0], 'id source run_id seqs kind stage round subject state text explained')
  same(report.causes[0], 'id summary basis')
  same(report.improvements[0], 'level proposal evidence_event why_not_higher cheap_signal cause')
  assert.equal(report.schema, 1)
  assert.equal(report.run_id, path.basename(dir))
  const rows = rowsOf(dir)
  const settle = rows.filter((x) => x.kind === 'settle' && x.subject === 'report')
  assert.equal(settle.length, 1)
  assert.ok(settle[0].refs.includes('report:report.json'), JSON.stringify(settle[0].refs))
  assert.deepEqual(settle[0].refs.filter((x) => x.startsWith('run:')).sort(), targets.map((x) => `run:${x.id}#${last(x.dir)}`).sort())
  const end = rows.at(-1)
  assert.deepEqual([end.kind, end.state], ['end', 'complete'])
  assert.ok(settle[0].seq < end.seq)
})

// ---------------- 作用しない ----------------

test('対象の確定から報告まで流しても、対象の run の記録・元の黒板・repo が 1 バイトも変わらない（読めない記録も直さない）', (t) => {
  const w = world(t)
  const [a, b, c] = makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [ev(1, 'check_failed', '検査 lint が落ちた出来事')] }], ['loom', 'c', 3, { stopped: null }]])
  breakTail(a.dir)
  const look = () => [a, b, c].flatMap((r) => [tree(r.dir), tree(r.board)]).concat(tree(w.repo))
  const before = look()
  const { asked } = runRetro(w, 3, (q) => [judgment('I1', [q.facts[0].id])])
  assert.equal(asked, true)
  assert.deepEqual(look(), before)
})

for (const [what, stopped] of [['生きた', null], ['終わった', stopOf('complete')]]) {
  test(`${what} run の参照がある黒板を --state に渡した init は終了状態 2 で拒み、黒板にも記録の置き場にも何も足さない`, (t) => {
    const w = world(t)
    healthy(w)
    const [used] = makeSingles(w, [['loom', 'used', 3, { stopped }]])
    const before = tree(w.d)
    refused(w.cli(initArgv(w, used.board)))
    assert.deepEqual(tree(w.d), before)
  })
}

test('retro が既に使った黒板への 2 回目の init と、--repo の無い init は終了状態 2 で、何も変えない', (t) => {
  const w = world(t)
  healthy(w)
  const { board } = initRetro(w)
  const fresh = retroState(w)
  const before = tree(w.d)
  refused(w.cli(initArgv(w, board)))
  refused(w.cli(['init', '--state', fresh]))
  assert.deepEqual(tree(w.d), before)
})

// ---------------- 記録できなければ始めない ----------------

for (const [what, block, unblock] of [
  ['共通の親を列挙できない', (x) => { rmSync(x.parent, { recursive: true }); writeFileSync(x.parent, 'ディレクトリでない') }, () => {}],
  ['記録の場所を作れない', (x) => chmodSync(x.parent, 0o555), (x) => chmodSync(x.parent, 0o755)],
  // status の場所を塞ぎ、init の失敗の後に空けて、書きかけの status も残っていないことまで見る。
  ['開始を永続化できない（status を書けない）', (x) => mkdirSync(path.join(x.board, 'out', 'retro', 'status.json'), { recursive: true }), (x) => rmSync(path.join(x.board, 'out', 'retro', 'status.json'), { recursive: true, force: true })],
]) {
  test(`${what}とき init は終了状態 2 で台帳・status・束縛を残さず、next も分析に進まない`, (t) => {
    const w = world(t)
    const x = { parent: parentDir(failing(w)[0]), board: retroState(w) }
    block(x)
    try { refused(w.cli(initArgv(w, x.board))) } finally { unblock(x) }
    for (const f of ['retro/ledger.json', 'out/retro/status.json', 'out/run/self-retro.json', 'out/run/parent.json']) assert.equal(existsSync(path.join(x.board, f)), false, `${f} が残らない`)
    const out = ok(w.cli(['next', '--state', x.board]))
    assert.deepEqual([out.stop, out.cause, out.step], ['blocked', 'run_ref_missing', undefined])
    assert.deepEqual(queries(x), [])
  })
}

test('問いの手を記録できない next は blocked を返して問いを書かず、直して流し直すと同じ run で続く', (t) => {
  const w = world(t)
  failing(w)
  const r = initRetro(w)
  chmodSync(rowsFile(r.dir), 0o444)
  const out = ok(next(w, r))
  assert.deepEqual([out.stop, out.cause], ['blocked', 'run_record_failed'])
  assert.deepEqual(queries(r), [])
  chmodSync(rowsFile(r.dir), 0o644)
  assert.equal(ok(next(w, r)).step, 'probe')
  answer(w, r)
  assert.equal(completed(w, r).run_id, r.id)
})

for (const [what, breakIt, cause] of [
  ['記録の場所が無い', (r) => rmSync(r.dir, { recursive: true }), 'run_ref_broken'],
  ['台帳が壊れた', (r) => writeFileSync(path.join(r.board, 'retro', 'ledger.json'), '{'), 'ledger_load'],
]) {
  test(`${what}黒板の next は blocked（${cause}）を返し、問いを書かず新しい run も開かない`, (t) => {
    const w = world(t)
    failing(w)
    const r = initRetro(w)
    breakIt(r)
    const runs = readdirSync(parentDir(r))
    const out = ok(next(w, r))
    assert.deepEqual([out.stop, out.cause, out.step], ['blocked', cause, undefined])
    assert.deepEqual([queries(r), readdirSync(parentDir(r))], [[], runs])
  })
}

test('問いの手は、束の違う答えの next（終了状態 2）では確定せず、合う答えの next で 1 度だけ確定する', (t) => {
  const w = world(t)
  failing(w)
  const r = initRetro(w)
  const { bundle_id, answer_file } = ok(next(w, r))
  const hand = () => rowsOf(r.dir).filter((x) => x.subject === `probe:${bundle_id}`).map((x) => [x.kind, x.state])
  w.drive([on('probe', r.board, 0).contract(answer_file, { schema: 1, bundle_id: 'other', judgments: [], undecided: [], groups: null })])
  refused(next(w, r))
  assert.deepEqual(hand(), [['start', 'asked']])
  answer(w, r)
  completed(w, r)
  assert.deepEqual(hand(), [['start', 'asked'], ['settle', 'imported']])
})

// ---------------- 流し直し ----------------

test('答えの前の next は同じ問いをもう一度返して行も問いも増やさず、終わった後の next は同じ結果を返して何も書かない', (t) => {
  const w = world(t)
  failing(w)
  const r = initRetro(w)
  const asked = ok(next(w, r))
  const once = [rowsOf(r.dir), queries(r)]
  assert.deepEqual(ok(next(w, r)), asked)
  assert.deepEqual([rowsOf(r.dir), queries(r)], once)
  answer(w, r)
  const done = ok(next(w, r))
  assert.equal(done.stop, 'complete')
  const before = tree(w.d)
  assert.deepEqual(ok(next(w, r)), done)
  assert.deepEqual(tree(w.d), before)
})

// 行のうち、流し直しで変わってよい時刻を除いた中身。
const rowsLook = (dir) => rowsOf(dir).map(({ at, ...rest }) => rest)
test('next を書き込みのどの切れ目で落として流し直しても、行と報告が重ならず、落ちなかったときと同じになる', (t) => {
  const w = world(t)
  failing(w)
  const r = initRetro(w)
  const judge = () => answer(w, r, [judgment('I1', [queryOf(r).facts[0].id])])
  const look = () => ({ rows: rowsLook(r.dir), report: existsSync(reportFile(r)) ? readFileSync(reportFile(r), 'utf8') : null, queries: queries(r), runs: readdirSync(parentDir(r)).sort() })

  for (const [phase, prepare, want] of [['問いを出す', () => {}, 'probe'], ['答えを取り込む', () => { ok(next(w, r)); judge() }, 'complete']]) {
    prepare()
    const restore = checkpoint(w, r)
    const probe = crashing(w, 0)
    const whole = ok(next(w, r, probe.opts))
    assert.equal(whole.step || whole.stop, want)
    const points = probe.count()
    assert.ok(points > 0, `${phase} next の書き込みを数えられた`)
    const reference = look()
    for (let at = 1; at <= points; at++) {
      restore()
      const cut = next(w, r, crashing(w, at).opts)
      assert.equal(cut.signal, 'SIGKILL', `${phase} next が ${at} 番目の書き込みの前で落ちた`)
      if (rowsOf(r.dir).some((x) => x.subject === 'report' || x.kind === 'end')) assert.ok(existsSync(reportFile(r)), `${at} 番目で落ちた記録に報告の行があれば、報告が在る`)
      dropLocks(r)
      assert.deepEqual(ok(next(w, r)), whole, `${phase} next を ${at}/${points} の切れ目から流し直した返り値`)
      assert.deepEqual(look(), reference, `${phase} next を ${at}/${points} の切れ目から流し直した記録`)
    }
    restore()
  }
})
