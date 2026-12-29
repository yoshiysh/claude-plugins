// draft の保存と段（repo の path・段・put・INDEX・.tbd.json・形式モデル・no_progress・report）のテスト。前段の契約を置くので
// tests/ に置く（INV-1）。check.sh の変異との対応: save_unaudited（I6）→「put は mark-audited の前に拒む」、save_stale（I6）→「put は監査の後に
// 木が変われば拒む」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main } from '../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { seedDraftInputs } from './helpers/draft-seed.mjs'

const REQ = '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n'
const META = { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: 'ログイン' }] }
const SPEC = [
  '# 認証の仕様', '', '## 状態', '', '```mermaid', 'stateDiagram-v2', '    [*] --> 待機', '    待機 --> 認証中 : 送信', '    認証中 --> 完了 : 成功', '    認証中 --> 待機 : 失敗', '    完了 --> [*]', '```', '',
  '## 仕様項目', '', '#### SP-AUTH-001 ログイン', '', 'システムは利用者を認証する。', '',
].join('\n')
const run = (...args) => {
  const r = main(args)
  return { code: r.code, json: r.output, err: r.output && r.output.error }
}
function setup(t, seed = {}) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'draft-put-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ctx = { d, state: path.join(d, 'state'), repo: path.join(d, 'repo'), request: path.join(d, 'request.md') }
  mkdirSync(ctx.repo, { recursive: true })
  writeFileSync(ctx.request, 'ログインと通知を作る')
  seedDraftInputs(ctx.state, { docs: [{ key: 'requirements/auth' }], ...seed })
  return ctx
}
const result = (ctx, unit, o = {}) => {
  const p = path.join(ctx.d, `result-${unit}.json`)
  writeFileSync(p, JSON.stringify({ unit, changed_items: [], resolutions_digest: null, ...o }))
  return p
}
const ingest = (ctx, unit = 'U-1') => run('ingest', '--state', ctx.state, '--unit', unit, '--result', result(ctx, unit))
const repoFile = (ctx, rel) => path.join(ctx.repo, rel)
// begin の writer の入力どおりに書く（文書は返った path、meta は返った meta の path）。
function writeUnit(input, texts) {
  for (const doc of input.docs) {
    mkdirSync(path.dirname(doc.path), { recursive: true })
    writeFileSync(doc.path, texts[doc.key].md)
    mkdirSync(path.dirname(doc.meta), { recursive: true })
    writeFileSync(doc.meta, JSON.stringify(texts[doc.key].meta))
  }
}
// repo の run で初稿を書き、audit の段まで進める。
function drafted(t, { seed, texts = { 'requirements/auth': { md: REQ, meta: META } }, initExtra = [] } = {}) {
  const ctx = setup(t, seed)
  const i = run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, ...initExtra)
  assert.equal(i.code, 0, i.err)
  for (;;) {
    const b = run('begin', '--state', ctx.state)
    assert.equal(b.code, 0, b.err)
    if (b.json.step !== 'writer') break
    for (const u of b.json.units) {
      writeUnit(u, texts)
      const g = ingest(ctx, u.unit)
      assert.equal(g.code, 0, g.err)
      ctx.last = g.json
    }
  }
  return ctx
}

test('repo の run: writer の文書の path は repo の docs/<kind>/<topic>.md、meta は stateDir の自分の台帳の下', (t) => {
  const ctx = setup(t)
  assert.equal(run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request).code, 0)
  const b = run('begin', '--state', ctx.state)
  const doc = b.json.units[0].docs[0]
  assert.equal(doc.path, repoFile(ctx, 'docs/requirements/auth.md'))
  assert.ok(doc.meta.startsWith(path.resolve(ctx.state)), doc.meta)
})

test('init は知らない段を拒む', (t) => {
  const ctx = setup(t)
  const r = run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'x')
  assert.equal(r.code, 2)
  assert.match(r.err, /--stage は/)
})

test('put は mark-audited の前に何も書かずに拒む（save_unaudited）', (t) => {
  const ctx = drafted(t)
  const p = run('put', '--state', ctx.state)
  assert.equal(p.code, 2)
  assert.match(p.err, /mark-audited/)
  assert.equal(existsSync(repoFile(ctx, 'docs/requirements/INDEX.md')), false)
})

test('put は監査の後に木が変われば何も書かずに拒む（save_stale）', (t) => {
  const ctx = drafted(t)
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  writeFileSync(repoFile(ctx, 'docs/requirements/auth.md'), REQ.replace('認証しなければ', '確かめなければ'))
  const p = run('put', '--state', ctx.state)
  assert.equal(p.code, 2)
  assert.match(p.err, /監査した版と違う|監査した版（/)
  assert.equal(existsSync(repoFile(ctx, 'docs/requirements/INDEX.md')), false)
})

test('put は監査した版の INDEX を書き、自分の出力で木を変えない（2 回目の put も通る）', (t) => {
  const ctx = drafted(t)
  // repo の他の topic のファイルは木に入らない。
  writeFileSync(repoFile(ctx, 'docs/requirements/other.md'), '# 他\n')
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  const p = run('put', '--state', ctx.state)
  assert.equal(p.code, 0, p.err)
  const index = readFileSync(repoFile(ctx, 'docs/requirements/INDEX.md'), 'utf8')
  assert.match(index, /PR-AUTH-001/)
  assert.match(index, /docs\/requirements\/auth\.md/)
  // INDEX はディレクトリの全ての文書の目次（plan に無い既存の topic を落とさない）。
  assert.match(index, /docs\/requirements\/other\.md/)
  assert.equal(existsSync(repoFile(ctx, 'docs/requirements/auth.tbd.json')), false)
  assert.equal(readFileSync(repoFile(ctx, 'docs/requirements/auth.md'), 'utf8'), REQ)
  const again = run('put', '--state', ctx.state)
  assert.equal(again.code, 0, again.err)
  assert.equal(again.json.saved_digest, p.json.saved_digest)
  assert.equal(p.json.repo, ctx.repo)
})

test('開いている TBD は put が文書の隣の .tbd.json に書き、次の run の init が meta に写す', (t) => {
  const tbd = [{ id: 'TBD-AUTH-001', text: '上限の回数', blocking: true, candidates: [] }]
  const ctx = drafted(t, { texts: { 'requirements/auth': { md: `${REQ}\n上限は TBD-AUTH-001 で決める。\n`, meta: { ...META, tbd } } } })
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  assert.equal(run('put', '--state', ctx.state).code, 0)
  const carry = JSON.parse(readFileSync(repoFile(ctx, 'docs/requirements/auth.tbd.json'), 'utf8'))
  assert.deepEqual(carry.tbd.map((x) => x.id), ['TBD-AUTH-001'])
  assert.match(readFileSync(repoFile(ctx, 'docs/requirements/INDEX.md'), 'utf8'), /TBD-AUTH-001/)
  const i = run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request)
  assert.equal(i.code, 0, i.err)
  assert.deepEqual(i.json.open_tbd, ['TBD-AUTH-001'])
  assert.deepEqual(i.json.docs, ['requirements/auth'])
})

test('仕様書の状態遷移図から put が tests/formal/<topic>/ に形式モデルを書き、導出した検査が通る', (t) => {
  const ctx = drafted(t, {
    seed: { docs: [{ key: 'specifications/auth' }] },
    texts: { 'specifications/auth': { md: SPEC, meta: { tbd: [], trace: [] } } },
  })
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  const f = run('formal-model', '--state', ctx.state)
  assert.equal(f.code, 0, f.err)
  assert.equal(f.json.formal_models[0].model, 'Auth')
  const p = run('put', '--state', ctx.state)
  assert.equal(p.code, 0, p.err)
  assert.deepEqual(p.json.formal_models.map((m) => m.dir), ['tests/formal/auth'])
  const dir = repoFile(ctx, 'tests/formal/auth')
  for (const n of ['Auth.tla', 'Auth.cfg', 'README.md', 'check.test.mjs']) assert.ok(existsSync(path.join(dir, n)), n)
  assert.match(readFileSync(path.join(dir, 'Auth.tla'), 'utf8'), /state' = "認証中"/)
  const r = spawnSync(process.execPath, ['--test', path.join(dir, 'check.test.mjs')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(existsSync(repoFile(ctx, 'docs/specifications/INDEX.md')))
})

// ---------------- 形式モデルの警告（#260） ----------------

const specRun = (t, md) => drafted(t, { seed: { docs: [{ key: 'specifications/auth' }] }, texts: { 'specifications/auth': { md, meta: { tbd: [], trace: [] } } } })
const MARKED = SPEC.replace('#### SP-AUTH-001 ログイン', '#### SP-AUTH-001 [不変条件] ログイン')
for (const [name, md, want] of [
  ['警告のある仕様書', `${SPEC.replace('    [*] --> 待機\n', '')}\n## 別の状態\n\n\`\`\`mermaid\nstateDiagram-v2\n    [*] --> 停止\n    停止 --> [*]\n\`\`\`\n`, ['diagram_skipped', 'initial_missing', 'invariant_unmarked']],
  ['警告の無い仕様書', MARKED, []],
]) {
  test(`formal-model と put は同じ warnings を返し、put は止まらずに全て書き終える: ${name}`, (t) => {
    const ctx = specRun(t, md)
    assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
    const f = run('formal-model', '--state', ctx.state)
    assert.equal(f.code, 0, f.err)
    const p = run('put', '--state', ctx.state)
    assert.equal(p.code, 0, p.err)
    for (const rel of ['docs/specifications/INDEX.md', ...['Auth.tla', 'Auth.cfg', 'README.md', 'check.test.mjs'].map((n) => `tests/formal/auth/${n}`)]) {
      assert.ok(existsSync(repoFile(ctx, rel)), rel)
      assert.ok(p.json.written.some((w) => w.path === rel), `written に無い: ${rel}`)
    }
    for (const [cmd, r] of [['formal-model', f], ['put', p]]) {
      assert.equal(r.json.formal_models.length, 1, cmd)
      assert.ok(Array.isArray(r.json.formal_models[0].warnings), `${cmd} の formal_models[] に warnings が無い`)
      assert.deepEqual(r.json.formal_models[0].warnings.map((w) => w.code).sort(), want, cmd)
    }
    assert.deepEqual(p.json.formal_models[0].warnings, f.json.formal_models[0].warnings)
    const readme = readFileSync(repoFile(ctx, 'tests/formal/auth/README.md'), 'utf8')
    assert.equal(/^## 警告$/m.test(readme), want.length > 0)
    for (const w of p.json.formal_models[0].warnings) assert.ok(readme.includes(w.text), w.code)
  })
}

test('図の無い仕様書は、形式モデルも警告も返さずに put が通る', (t) => {
  const ctx = specRun(t, SPEC.replace(/```mermaid[\s\S]*?```/, '状態は持たない。'))
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  for (const c of ['formal-model', 'put']) {
    const r = run(c, '--state', ctx.state)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(r.json.formal_models, [], c)
  }
})

test('仕様項目の見出しに [不変条件] の印を付けても、draft の検査の指摘と meta の誤りは増えない', (t) => {
  const [plain, marked] = [SPEC, MARKED].map((md) => {
    const r = run('check', '--state', specRun(t, md).state)
    assert.equal(r.code, 0, r.err)
    return { ids: r.json.findings.map((f) => f.id).sort(), meta: r.json.meta_problems }
  })
  assert.notEqual(MARKED, SPEC)
  assert.deepEqual(marked, plain)
})

test('段の run（--stage prd）は要求文書を持つ単位だけを書き、仕様書は読むだけの入力にする', (t) => {
  const ctx = setup(t, {
    docs: [{ key: 'requirements/auth' }, { key: 'specifications/auth' }],
    units: [{ id: 'U-1', docs: ['requirements/auth'], depends_on: [] }, { id: 'U-2', docs: ['specifications/auth'], depends_on: ['U-1'] }],
  })
  assert.equal(run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'prd').code, 0)
  const b = run('begin', '--state', ctx.state)
  assert.deepEqual(b.json.units.map((u) => u.unit), ['U-1'])
  assert.deepEqual(b.json.units[0].docs.map((d) => d.key), ['requirements/auth'])
  writeUnit(b.json.units[0], { 'requirements/auth': { md: REQ, meta: META } })
  const g = ingest(ctx)
  assert.equal(g.code, 0, g.err)
  assert.equal(g.json.phase, 'audit')
})

test('no_progress: 改稿の周で指摘が前の周より減らなければ ingest が true を返す', (t) => {
  // 曖昧語を残した初稿（指摘が出る）を、差し戻しの周でも直さない。
  const vague = REQ.replace('認証しなければならない', 'できるだけ速く認証しなければならない')
  const ctx = drafted(t, { texts: { 'requirements/auth': { md: vague, meta: META } } })
  assert.equal(ctx.last.no_progress, false)
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  assert.equal(run('rework', '--state', ctx.state, '--unit', 'U-1', '--cause', '曖昧語').code, 0)
  const b = run('begin', '--state', ctx.state)
  writeUnit(b.json.units[0], { 'requirements/auth': { md: vague, meta: META } })
  const g = ingest(ctx)
  assert.equal(g.code, 0, g.err)
  assert.equal(g.json.no_progress, true)
  assert.equal(run('tree-digest', '--state', ctx.state).json.no_progress, true)
})

test('report は裁定の台帳から事後報告を導出し、自分の台帳に書く', (t) => {
  const resolutions = [
    { id: 'RS-1', about: { open: 'O-1' }, cycle: 0, ruling: 'method', value: '方法', why: '理由' },
    { id: 'RS-2', about: { open: 'O-2' }, cycle: 0, ruling: 'hold', hold: { rule: '規則', item_ids: ['PR-AUTH-001'], issue_draft: '文案' } },
  ]
  const ctx = drafted(t, { seed: { resolutions, digest: 'd1' } })
  const r = run('report', '--state', ctx.state)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.method, 1)
  assert.equal(r.json.holds, 1)
  const md = readFileSync(r.json.path, 'utf8')
  assert.match(md, /RS-1: 方法/)
  assert.match(md, /### RS-2/)
})

test('report の出典は、行のある引用にだけ行番号を付ける（依頼文と回答の引用は行を持たないことがある）', (t) => {
  const answered = (n, evidence) => ({ id: `RS-${n}`, about: { open: `O-${n}` }, cycle: 0, ruling: 'answered_by', value: `値${n}`, why: '理由', evidence })
  const resolutions = [answered(1, [{ file: 'request.md', quote: '行なし' }]), answered(2, [{ file: 'request.md', line: 3, quote: '行あり' }])]
  const ctx = drafted(t, { seed: { resolutions, digest: 'd1' } })
  const r = run('report', '--state', ctx.state)
  assert.equal(r.code, 0, r.err)
  const line = (id) => readFileSync(r.json.path, 'utf8').split('\n').find((l) => l.includes(`${id}:`))
  assert.ok(line('RS-2').includes('request.md#L3') && line('RS-2').includes('行あり'), line('RS-2'))
  assert.ok(line('RS-1').includes('request.md') && line('RS-1').includes('行なし'), line('RS-1'))
  assert.ok(!line('RS-1').includes('#L'), line('RS-1'))
})

test('put は meta だけが監査の後に変わっても拒む（meta も監査した版の digest に入る）', (t) => {
  const ctx = drafted(t)
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  // meta の置き場は自分の台帳（stateDir/draft/）の下（begin が writer に返した path）。
  const m = path.join(ctx.state, 'draft', 'meta', 'requirements-auth.meta.json')
  assert.ok(existsSync(m), m)
  writeFileSync(m, JSON.stringify({ ...META, tbd: [{ id: 'TBD-AUTH-009', text: '後から', blocking: false, candidates: [] }] }))
  assert.equal(run('put', '--state', ctx.state).code, 2)
})

// repo の run の固定の文書: init の後に書き換え・削除されたら、ingest・mark-audited・put が何も書かずに拒む（fixed_sha は init だけでなく後の段でも照らす）。
function fixedCtx(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'draft-fixed-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ctx = { d, state: path.join(d, 'state'), repo: path.join(d, 'repo'), request: path.join(d, 'request.md') }
  const base = path.join(ctx.repo, 'docs/requirements/base.md')
  mkdirSync(path.dirname(base), { recursive: true })
  writeFileSync(base, '# 基盤\n')
  writeFileSync(ctx.request, 'ログインを作る')
  seedDraftInputs(ctx.state, { docs: [{ key: 'requirements/auth' }, { key: 'requirements/base', fixed: true, file: base }], units: [{ id: 'U-1', docs: ['requirements/auth'], depends_on: [] }] })
  ctx.base = base
  assert.equal(run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request).code, 0)
  writeUnit(run('begin', '--state', ctx.state).json.units[0], { 'requirements/auth': { md: REQ, meta: META } })
  return ctx
}
const mutations = { edit: (c) => writeFileSync(c.base, '# 基盤（改）\n'), remove: (c) => rmSync(c.base) }
for (const [name, mutate] of Object.entries(mutations)) {
  test(`固定の文書が init の後に変われば ingest は拒む（${name}）`, (t) => {
    const ctx = fixedCtx(t)
    mutate(ctx)
    const g = ingest(ctx)
    assert.equal(g.code, 2)
    assert.match(g.err, /fixed_sha/)
  })
  test(`固定の文書が書き終わりの後に変われば mark-audited は拒む（${name}）`, (t) => {
    const ctx = fixedCtx(t)
    assert.equal(ingest(ctx).code, 0)
    mutate(ctx)
    const m = run('mark-audited', '--state', ctx.state)
    assert.equal(m.code, 2)
    assert.match(m.err, /fixed_sha/)
  })
  test(`固定の文書が監査の後に変われば put は何も書かずに拒む（${name}）`, (t) => {
    const ctx = fixedCtx(t)
    assert.equal(ingest(ctx).code, 0)
    assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
    mutate(ctx)
    const p = run('put', '--state', ctx.state)
    assert.equal(p.code, 2)
    assert.match(p.err, /fixed_sha/)
    assert.equal(existsSync(repoFile(ctx, 'docs/requirements/INDEX.md')), false)
  })
}
test('固定の文書が変わらなければ put まで通る', (t) => {
  const ctx = fixedCtx(t)
  assert.equal(ingest(ctx).code, 0)
  assert.equal(run('mark-audited', '--state', ctx.state).code, 0)
  const p = run('put', '--state', ctx.state)
  assert.equal(p.code, 0, p.err)
})

test('init --stage は DRAFT_STATUS に段を書き、段の無い run は stage の欄を持たない（旧い status も通る）', (t) => {
  const ctx = setup(t)
  assert.equal(run('init', '--state', ctx.state, '--repo', ctx.repo, '--request', ctx.request, '--stage', 'prd').code, 0)
  assert.equal(readContract(ctx.state, KIND.DRAFT_STATUS).stage, 'prd')
  const ctx2 = setup(t)
  assert.equal(run('init', '--state', ctx2.state, '--repo', ctx2.repo, '--request', ctx2.request).code, 0)
  assert.equal(Object.hasOwn(readContract(ctx2.state, KIND.DRAFT_STATUS), 'stage'), false)
  // begin が status を読み直して書くので、欄の無い旧い形も schema を通る。
  assert.equal(run('begin', '--state', ctx2.state).code, 0)
})

const statusOf = (ctx) => readContract(ctx.state, KIND.DRAFT_STATUS)
const okRun = (...args) => {
  const r = run(...args)
  assert.equal(r.code, 0, r.err)
  return r.json
}

test('段の run は put の結果と report を DRAFT_STATUS に残し、put のし直しは report を、rework は両方を null に戻す', (t) => {
  const ctx = drafted(t, { initExtra: ['--stage', 'prd'] })
  const at = ['--state', ctx.state]
  const { audited_digest: digest } = okRun('mark-audited', ...at)
  // 保存の前の report は、監査済みでも status を変えない。
  const before = statusOf(ctx)
  okRun('report', ...at)
  assert.deepEqual(statusOf(ctx), before)
  const put = okRun('put', ...at)
  assert.deepEqual(statusOf(ctx).saved, { digest, repo: ctx.repo, written: put.written, removed: put.removed, formal_models: [] })
  assert.equal(statusOf(ctx).report, null)
  const rep = okRun('report', ...at)
  assert.deepEqual([statusOf(ctx).report.digest, statusOf(ctx).report.sha256, statusOf(ctx).report.markdown], [digest, rep.sha256, readFileSync(rep.path, 'utf8')])
  okRun('put', ...at)
  assert.deepEqual([statusOf(ctx).saved.digest, statusOf(ctx).report], [digest, null])
  okRun('report', ...at)
  assert.equal(statusOf(ctx).report.digest, digest)
  okRun('rework', ...at, '--unit', 'U-1')
  assert.deepEqual([statusOf(ctx).saved, statusOf(ctx).report], [null, null])
})

test('段の無い run の put・report・rework は DRAFT_STATUS に saved・report の欄を作らない', (t) => {
  const ctx = drafted(t)
  const at = ['--state', ctx.state]
  okRun('mark-audited', ...at)
  for (const step of [['put'], ['report'], ['rework', '--unit', 'U-1']]) {
    okRun(step[0], ...at, ...step.slice(1))
    assert.deepEqual(Object.keys(statusOf(ctx)).filter((k) => ['saved', 'report'].includes(k)), [], step[0])
  }
})
