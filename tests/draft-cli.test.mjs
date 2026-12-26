// draft の CLI（init・begin・ingest・check・tree-digest・mark-audited・rework）の流れのテスト。前段（triage・flow・settle）の契約を置くので、
// 複数のスキルのファイルを読む tests/ に置く（INV-1）。prd-graph は本物を呼ぶ（CI の Node のテストの job は Rust の toolchain を置く）。
// 遷移はモデル（tests/formal/prd-spec-split/Reference.tla の Draft・Env の AuditNext・RetroNext）に対応する:
// Draft は phase "next" から runs + 1 で "audit" へ進み、treeDigest を書く。audit の合格は audited に treeDigest を足す（mark-audited）。差し戻しは retro の後（rework は audit の段だけ）。
// check.sh・check-design.sh の変異のうち draft にかかるものとの対応:
//   draft_unprobed（I1）→ 「init は前段が complete でなければ拒む」（settle が complete でない）
//   recount_noop（I3）→ 「init は flow が数えた裁定の台帳の版が今の SETTLE_RESOLUTIONS と違えば拒む」
//   runs_double（RunsStep）→ 「依存の波の順に取り込む」「改稿の周」（全ての波で runs が 1 だけ進む）
//   save_unaudited・save_stale（I6）→ 保存は S9。ここでは前提になる「mark-audited は木が変わっていれば拒む」と「改稿の周」（tree_digest ≠ audited_digest）を見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main } from '../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { seedDraftInputs } from './helpers/draft-seed.mjs'

const REQ = '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n\n#### PR-AUTH-002 通知\n\nシステムは失敗を記録しなければならない。\n'
const META = { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: 'ログイン' }, { item_id: 'PR-AUTH-002', kind: 'input', quote: '通知' }] }
const run = (...args) => {
  const r = main(args)
  return { code: r.code, json: r.output, err: r.output && r.output.error }
}
function setup(t, seed = {}) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'draft-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ctx = { d, state: path.join(d, 'state'), repo: path.join(d, 'repo'), request: path.join(d, 'request.md') }
  mkdirSync(path.join(ctx.repo, 'docs', 'requirements'), { recursive: true })
  writeFileSync(ctx.request, 'ログインと通知を作る')
  seedDraftInputs(ctx.state, { docs: [{ key: 'requirements/auth' }], ...seed })
  return ctx
}
const init = (ctx, ...extra) => run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, ...extra)
// 文書は repo の docs/requirements/<topic>.md、meta は draft の台帳の下（begin が writer に返す path）。
const doc = (ctx, topic = 'auth') => path.join(ctx.repo, 'docs', 'requirements', `${topic}.md`)
const metaOf = (ctx, topic = 'auth') => path.join(ctx.state, 'draft', 'meta', `requirements-${topic}.meta.json`)
const write = (ctx, md = REQ, meta = META, key = 'auth') => {
  writeFileSync(doc(ctx, key), md)
  mkdirSync(path.dirname(metaOf(ctx, key)), { recursive: true })
  writeFileSync(metaOf(ctx, key), JSON.stringify(meta))
}
const result = (ctx, unit, o = {}) => {
  const p = path.join(ctx.d, `result-${unit}.json`)
  writeFileSync(p, JSON.stringify({ unit, changed_items: [], resolutions_digest: null, ...o }))
  return p
}
const ingest = (ctx, unit = 'U-1', o) => run('ingest', '--state', ctx.state, '--unit', unit, '--result', result(ctx, unit, o))
const status = (ctx) => readContract(ctx.state, KIND.DRAFT_STATUS)
// 初稿を書いて audit の段まで進める。
function drafted(t, seed) {
  const ctx = setup(t, seed)
  assert.equal(init(ctx).code, 0)
  assert.equal(run('begin', '--state', ctx.state).json.step, 'writer')
  write(ctx)
  const g = ingest(ctx)
  assert.equal(g.code, 0, g.err)
  return ctx
}

// ---------------- init ----------------

// 仕様の段（plan に仕様書がある）は flow の後。PRD の段は flow を通らない（tests/loom-p5-integration.test.mjs）。
const SPEC_DOCS = [{ key: 'specifications/auth' }]
test('init は前段（triage・flow・settle）が complete でなければ何も書かずに拒む（仕様の段）', (t) => {
  for (const which of ['triage', 'flow', 'settle']) {
    const ctx = setup(t, { docs: SPEC_DOCS, complete: { [which]: false } })
    const r = init(ctx)
    assert.equal(r.code, 2)
    assert.match(r.err, new RegExp(`${which} が complete でない`))
    assert.equal(status(ctx), null)
  }
})
test('init は flow が数えた裁定の台帳の版が今の SETTLE_RESOLUTIONS と違えば拒む（照合の連鎖・仕様の段）', (t) => {
  const ctx = setup(t, { docs: SPEC_DOCS, digest: 'rd-2', flowDigest: 'rd-1' })
  const r = init(ctx)
  assert.equal(r.code, 2)
  assert.match(r.err, /flow の再計数が先/)
})
test('init は repo を渡さない・stateDir の中の入力・固定の文書の sha の不一致と欠けを、何も書かずに拒む', (t) => {
  const ctx = setup(t)
  assert.match(run('init', '--state', ctx.state, '--request', ctx.request).err, /--repo が要る/)
  assert.match(run('init', '--state', ctx.state, '--repo', path.join(ctx.state, 'r'), '--request', ctx.request).err, /stateDir の中/)
  const inner = path.join(ctx.state, 'request.md')
  writeFileSync(inner, 'x')
  assert.match(run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', inner).err, /stateDir の中/)
  assert.equal(status(ctx), null)
  const f = setup(t)
  writeFileSync(doc(f), REQ)
  seedDraftInputs(f.state, { docs: [{ key: 'requirements/auth', fixed: true, file: doc(f) }] })
  writeFileSync(doc(f), `${REQ}\n`)
  assert.match(init(f).err, /fixed_sha.*requirements\/auth（中身が控えと違う）$/)
  rmSync(doc(f))
  assert.match(init(f).err, /fixed_sha.*requirements\/auth（repo に無い）$/)
  assert.equal(status(f), null)
})
test('init は控え（fixed_sha）にある固定の文書が triage の plan.docs に無い・fixed でないとき、repo にあってもその理由で拒む', (t) => {
  for (const [key, reason] of [['old', /requirements\/old（triage の plan\.docs に無い）$/], ['auth', /requirements\/auth（triage の plan\.docs で fixed でない）$/]]) {
    const ctx = setup(t, { fixedSha: [{ key: `requirements/${key}`, sha256: 'x' }] })
    writeFileSync(doc(ctx, key), REQ)
    const r = init(ctx)
    assert.equal(r.code, 2, key)
    assert.match(r.err, reason)
    assert.equal(status(ctx), null)
  }
})
test('init は plan.docs の固定の文書が控え（fixed_sha）に無いとき、その理由で拒む', (t) => {
  const ctx = setup(t)
  writeFileSync(doc(ctx), REQ)
  seedDraftInputs(ctx.state, { docs: [{ key: 'requirements/auth', fixed: true, file: doc(ctx) }], fixedSha: [] })
  const r = init(ctx)
  assert.equal(r.code, 2)
  assert.match(r.err, /requirements\/auth（控えに無い）$/)
  assert.equal(status(ctx), null)
})
test('--work・--existing・--fixed と put の --repo は、受けない引数として拒む', (t) => {
  const ctx = setup(t)
  for (const [flag, value] of [['--work', path.join(ctx.d, 'w')], ['--existing', `requirements/auth=${doc(ctx)}`], ['--fixed', `requirements/auth=${doc(ctx)}`]]) {
    const r = init(ctx, flag, value)
    assert.equal(r.code, 2, flag)
    assert.match(r.err, new RegExp(`受けない引数: ${flag}`))
  }
  assert.equal(status(ctx), null)
  assert.match(run('put', '--state', ctx.state, '--repo', ctx.repo).err, /受けない引数: --repo/)
})
test('文書を書く repo の控え（run.json）の無い台帳では、木を読み書きするコマンドを拒む', (t) => {
  const NO_RUN = /run\.json/
  const w = setup(t)
  init(w)
  write(w)
  rmSync(path.join(w.state, 'draft', 'run.json'))
  for (const c of ['begin', 'check', 'tree-digest', 'formal-model']) {
    const r = run(c, '--state', w.state)
    assert.equal(r.code, 2, c)
    assert.match(r.err, NO_RUN, c)
  }
  assert.match(ingest(w).err, NO_RUN)
  const a = drafted(t)
  const before = JSON.stringify(status(a))
  rmSync(path.join(a.state, 'draft', 'run.json'))
  for (const args of [['mark-audited'], ['put'], ['rework', '--unit', 'U-1']]) assert.match(run(args[0], '--state', a.state, ...args.slice(1)).err, NO_RUN, args[0])
  assert.equal(JSON.stringify(status(a)), before)
})
test('init は repo の既存の文書を逐語で残し、隣の .tbd.json を meta に写して、入口の基準と引き継ぐ TBD を書く', (t) => {
  const ctx = setup(t)
  writeFileSync(doc(ctx), REQ)
  const carry = { tbd: [{ id: 'TBD-RAUTH-001', text: '保存先。解消: 回答', blocking: true }] }
  writeFileSync(doc(ctx).replace(/\.md$/, '.tbd.json'), JSON.stringify(carry))
  const r = init(ctx)
  assert.equal(r.code, 0, r.err)
  assert.equal(readFileSync(doc(ctx), 'utf8'), REQ)
  assert.deepEqual(JSON.parse(readFileSync(metaOf(ctx), 'utf8')), { tbd: carry.tbd, trace: [] })
  const st = status(ctx)
  assert.equal(st.work, ctx.repo)
  assert.match(st.entry_digest, /^[0-9a-f]{64}$/)
  assert.deepEqual([st.open_tbd, st.new_tbd], [['TBD-RAUTH-001'], ['TBD-RAUTH-001']])
  assert.deepEqual([st.phase, st.runs, st.waves], ['write', 0, [['U-1']]])
  // 新規だけの run は入口の基準を持たない。
  const fresh = setup(t)
  assert.equal(init(fresh).code, 0)
  assert.equal(status(fresh).entry_digest, null)
})

// ---------------- 波と取り込み ----------------

test('begin は writer の入力（文書・根拠の写し・組み立て済みの check と tree_digest）を返す', (t) => {
  const ctx = setup(t)
  init(ctx)
  const b = run('begin', '--state', ctx.state).json
  assert.equal(b.units.length, 1)
  const u = b.units[0]
  assert.equal(u.docs[0].base_digest, null)
  assert.equal(u.docs[0].path, doc(ctx))
  assert.equal(u.docs[0].meta, metaOf(ctx))
  for (const k of ['request', 'plan', 'decisions', 'flow', 'resolutions']) assert.ok(readFileSync(u[k], 'utf8').length > 0, k)
  assert.match(u.check, /'check' '--state' .* '--doc' 'requirements\/auth'/)
  assert.ok(readFileSync(path.join(u.principles, 'req-writing.md'), 'utf8').length > 0)
})
test('依存の波の順に取り込む: 後の波の単位は先に取り込めず、全部済むと audit の段になる', (t) => {
  const ctx = setup(t, { docs: [{ key: 'requirements/auth' }, { key: 'requirements/log' }], units: [{ id: 'U-1', docs: ['requirements/auth'], depends_on: [] }, { id: 'U-2', docs: ['requirements/log'], depends_on: ['U-1'] }] })
  init(ctx)
  assert.deepEqual(status(ctx).waves, [['U-1'], ['U-2']])
  write(ctx)
  write(ctx, REQ.replace(/AUTH/g, 'LOG'), { tbd: [], trace: META.trace.map((x) => ({ ...x, item_id: x.item_id.replace('AUTH', 'LOG') })) }, 'log')
  assert.match(ingest(ctx, 'U-2').err, /今の波/)
  assert.equal(ingest(ctx, 'U-1').json.step, 'writer')
  assert.match(ingest(ctx, 'U-1').err, /今の波/)
  const g = ingest(ctx, 'U-2')
  assert.equal(g.code, 0, g.err)
  assert.deepEqual([status(ctx).phase, status(ctx).runs], ['audit', 1])
})
test('ingest は結果の形・meta の誤り・依頼文に逐語で無い引用を、何も書かずに拒む', (t) => {
  const ctx = setup(t)
  init(ctx)
  write(ctx, REQ, { ...META, trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: '依頼に無い文' }] })
  const r = ingest(ctx)
  assert.equal(r.code, 2)
  assert.match(r.err, /依頼文に逐語で無い/)
  assert.match(ingest(ctx, 'U-1', { extra: 1 }).err, /結果の欄ではない: extra/)
  assert.deepEqual([status(ctx).done, status(ctx).phase], [[], 'write'])
  assert.match(run('ingest', '--state', ctx.state, '--unit', 'U-1', '--unit', 'U-1', '--result', 'x').err, /--unit が 2 つある/)
})
test('全ての波の後、検査の件数・木の digest・版の食い違いを DRAFT_STATUS に書く。plan に無い repo の文書は木に入れない', (t) => {
  const ctx = setup(t, { digest: 'rd-1', resolutions: [] })
  init(ctx)
  write(ctx)
  writeFileSync(doc(ctx, 'auth-v2'), REQ)
  const g = ingest(ctx, 'U-1', { resolutions_digest: 'rd-0' })
  assert.equal(g.code, 0, g.err)
  const st = status(ctx)
  assert.equal(st.tree_digest, run('tree-digest', '--state', ctx.state).json.tree_digest)
  assert.equal(st.integrity.length, 1)
  assert.match(st.integrity[0], /rd-0/)
  assert.equal(typeof st.checks.blocking, 'number')
  assert.deepEqual(st.docs.map((d) => d.key), ['requirements/auth'])
  assert.deepEqual(st.undeclared, [])
})

// ---------------- 監査と差し戻し ----------------

test('mark-audited は書き終わりの木だけを控え、木が変わっていれば拒む', (t) => {
  const ctx = drafted(t)
  writeFileSync(doc(ctx), `${REQ}\n追記`)
  assert.match(run('mark-audited', '--state', ctx.state).err, /変わった/)
  assert.equal(status(ctx).audited_digest, null)
  writeFileSync(doc(ctx), REQ)
  const m = run('mark-audited', '--state', ctx.state)
  assert.equal(m.code, 0, m.err)
  assert.equal(status(ctx).audited_digest, status(ctx).tree_digest)
})
test('rework は audit の段だけで受け、文書の単位の名前を TRIAGE の単位に引き直す', (t) => {
  const ctx = setup(t)
  init(ctx)
  assert.match(run('rework', '--state', ctx.state, '--unit', 'U-1').err, /差し戻しを受ける段でない/)
  const a = drafted(t)
  assert.match(run('rework', '--state', a.state, '--unit', 'requirements-nothing').err, /単位にも文書の単位にも無い/)
  const r = run('rework', '--state', a.state, '--unit', 'requirements-auth', '--cause', '語尾を直す')
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(status(a).rework, [{ unit: 'U-1', causes: ['語尾を直す'] }])
  assert.equal(status(a).phase, 'write')
  const u = run('begin', '--state', a.state).json.units[0]
  assert.deepEqual(u.causes, ['語尾を直す'])
  // 改稿前の文書の digest（writer が tree_digest の docs と比べて、前の試行の途中の直しを見つける基準）。
  assert.equal(u.docs[0].base_digest, run('tree-digest', '--state', a.state).json.docs['requirements/auth'])
})
test('改稿の周: 監査した木から変わった項目のうち申告に無いものを undeclared に数え、runs を進める', (t) => {
  const ctx = drafted(t)
  run('mark-audited', '--state', ctx.state)
  run('rework', '--state', ctx.state, '--unit', 'U-1')
  run('begin', '--state', ctx.state)
  const md = REQ.replace('失敗を記録', '失敗を必ず記録') + '\n#### PR-AUTH-003 追加\n\nシステムは通知しなければならない。\n'
  write(ctx, md, { ...META, trace: [...META.trace, { item_id: 'PR-AUTH-003', kind: 'input', quote: '通知' }] })
  const g = ingest(ctx, 'U-1', { changed_items: ['PR-AUTH-002'] })
  assert.equal(g.code, 0, g.err)
  const st = status(ctx)
  assert.deepEqual(st.undeclared, [{ doc: 'requirements/auth', items: ['PR-AUTH-003'] }])
  assert.equal(st.runs, 2)
  assert.notEqual(st.tree_digest, st.audited_digest)
  assert.deepEqual(st.revised, ['requirements/auth'])
})
// 依頼者の決定（2026-12-14）: undeclared は周をまたいで積む。文書ごとに items の和集合（重複なし・昇順）、doc も昇順。
// 2 周目に PR-AUTH-001 の申告漏れ、3 周目は漏れ無しか PR-AUTH-002 の漏れ。
const UNDECLARED_ACROSS = [
  ['3 周目に漏れが無くても 2 周目の漏れが残る', { changed_items: ['PR-AUTH-002'] }, ['PR-AUTH-001']],
  ['3 周目に別の項目の漏れがあれば両方を積む', { changed_items: [] }, ['PR-AUTH-001', 'PR-AUTH-002']],
]
for (const [name, third, items] of UNDECLARED_ACROSS) {
  test(`改稿の周をまたいで undeclared を積む: ${name}`, (t) => {
    const ctx = drafted(t)
    const round = (md, o) => {
      assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
      assert.equal(run('rework', '--state', ctx.state, '--unit', 'U-1').code, 0)
      run('begin', '--state', ctx.state)
      write(ctx, md)
      const g = ingest(ctx, 'U-1', o)
      assert.equal(g.code, 0, g.err)
      return status(ctx)
    }
    const md2 = REQ.replace('利用者を認証', '利用者を必ず認証')
    const st2 = round(md2, { changed_items: [] })
    assert.deepEqual(st2.undeclared, [{ doc: 'requirements/auth', items: ['PR-AUTH-001'] }])
    const st3 = round(md2.replace('失敗を記録', '失敗を必ず記録'), third)
    assert.equal(st3.runs, 3)
    assert.deepEqual(st3.undeclared, [{ doc: 'requirements/auth', items }])
  })
}
test('check は読むだけで、知らない文書のキーを拒む', (t) => {
  const ctx = drafted(t)
  const before = JSON.stringify(status(ctx))
  const c = run('check', '--state', ctx.state, '--doc', 'requirements/auth')
  assert.equal(c.code, 0, c.err)
  assert.deepEqual(c.json.meta_problems, [])
  assert.match(run('check', '--state', ctx.state, '--doc', 'requirements/none').err, /docs\/ に無い文書/)
  assert.equal(JSON.stringify(status(ctx)), before)
})

// 決定の適用と ID の略記は、draft が作る事実を本物の prd-graph に渡して見る（検出の規則は crates/prd-graph/tests/checks.rs が持つ）。
const checkedIds = (t, { md = REQ, meta = META, decisions } = {}) => {
  const ctx = setup(t, { decisions })
  assert.equal(init(ctx).code, 0)
  write(ctx, md, meta)
  const c = run('check', '--state', ctx.state)
  assert.equal(c.code, 0, c.err)
  return c.json.findings.map((f) => f.id)
}
test('決定が名指した項目に、その決定の根拠の申告が無ければ DECISION_UNAPPLIED を出し、申告があれば出さない', (t) => {
  const decisions = [{ id: 'D-1', topic: 't', value: 'PR-AUTH-001 は 5 回で止める', why: 'w', source: 'input', quote: 'q' }]
  const applied = { ...META, trace: [...META.trace, { item_id: 'PR-AUTH-001', kind: 'decision', ref: 'D-1' }] }
  const hits = (o) => checkedIds(t, { decisions, ...o }).filter((id) => id.startsWith('ST-DECISION-UNAPPLIED-'))
  assert.deepEqual([hits({}), hits({ meta: applied })], [['ST-DECISION-UNAPPLIED-D-1'], []])
})
test('本文の略記が 1 つの項目 ID に当たれば ABBREV_ID を出し、当たる ID が無ければ出さない', (t) => {
  const hits = (word) => checkedIds(t, { md: REQ.replace('失敗を記録', `${word} の失敗を記録`) }).filter((id) => id.startsWith('ST-ABBREV-ID-'))
  assert.deepEqual([hits('AUTH001'), hits('AUTH099')], [['ST-ABBREV-ID-PR-AUTH-002-AUTH001'], []])
})

test('ingest は固定でない文書の meta に fixed: true を書いた結果を拒み、check も食い違いを返す', (t) => {
  const ctx = setup(t)
  init(ctx)
  write(ctx, REQ, { ...META, fixed: true })
  const r = ingest(ctx)
  assert.equal(r.code, 2)
  assert.match(r.err, /meta の fixed が plan.docs と違う/)
  assert.equal(status(ctx).phase, 'write')
  assert.ok(run('check', '--state', ctx.state).json.meta_problems.some((p) => /fixed が plan.docs と違う/.test(p.problem)))
})
test('begin の invalid_decisions は、覆された決定と、about.decision だけで覆われた検証に落ちた決定を持つ', (t) => {
  const ctx = setup(t, {
    decisions: [{ id: 'D-1', topic: 't', value: 'v', why: 'w', source: 'input', quote: 'q' }, { id: 'D-2', topic: 't', value: 'v', why: 'w', source: 'input', quote: 'q' }],
    items: [{ kind: 'decision', id: 'D-1', state: 'failed' }],
  })
  assert.equal(init(ctx).code, 0)
  assert.deepEqual(run('begin', '--state', ctx.state).json.units[0].invalid_decisions, ['D-1'])
})
