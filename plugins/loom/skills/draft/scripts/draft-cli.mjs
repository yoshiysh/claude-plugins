// draft の CLI（docs/design/prd-spec-split.md「スキルの一覧」の draft、「照合の連鎖」）。台帳は ledger の openLedger の手がかりだけで読み書きし、
// stateDir の値を node:fs に渡さない（INV-2）。node:fs が読み書きするのは stateDir の外の repo（--repo）か作業ディレクトリ（--work）と入力ファイルだけ。
// コマンドは名前から関数への表で振り分ける（INV-3(c)）。
// コマンド: init（既存の文書を作業ディレクトリに置き、入口の基準と引き継ぐ TBD を決める）・begin（次の writer の波の入力を返す）・
// ingest（writer の申告と meta を検査して取り込む。波が全て済めば検査と木の digest を DRAFT_STATUS に書く）・check（文書の検査。読むだけ）・
// tree-digest（読むだけ）・mark-audited（監査した木を控える）・rework（差し戻しの単位と原因を受ける）・put（監査した版だけを保存し、INDEX・
// .tbd.json・形式モデルを書く）・report（事後報告）・formal-model（形式モデルの導出。読むだけ）。
// 文書の置き場は 2 通り（init が決め、自分の台帳の run.json に控える）: --repo は文書を repo の path（docs/<kind>/<topic>.md）に直接書き、
// meta は自分の台帳に置く。--work は旧来の作業ディレクトリで、put --repo が repo へ写す（互換）。
// main(argv) は同期で { code, output } を返し、直接起動されたとき runMain が出力と終了状態にする。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import {
  CARRY_SUFFIX, DOC_KEY, answerTextsOf, canonicalJson, carriedTbd, carryFileOf, carryShapeOk, checkDocs, diffItems, digestOf, docFileOf, entryOf,
  fixedMismatch, isPrdPlan, NO_FLOW, keyOfDocFile, ledgersOf, loadDocs, metaFileOf, metaProblems, openIdsOf, settledOf, standingOf, strayOf, treeDigest, undeclaredOf, undeclaredUnion, wavesOf,
} from './draft-core.mjs'
import { deriveDocs, snapshotOf } from './doc-checks.mjs'
import { formalModelOf } from './formal-model.mjs'
import { DIR_DOC, REPO_DIRS, carriesOf, formalDirOf, indexTextsOf, noProgressOf, progressCount, repoCarryOf, repoDocOf, repoIndexOf } from './put-core.mjs'
import { createHash } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const GRAPH_BIN = path.join(HERE, 'prd-graph')
const FILES = { status: 'status.json' }
// 自分の台帳（stateDir/draft/ の下）: 依頼文の写し・入口の基準・監査した木・改稿の基準・申告。
// run: 文書の置き場（mode・repo）と段（stage）。saved: put が書いたもの。progress: 前の周の指摘の件数（no_progress）。report: 事後報告。
const OWN = {
  request: 'request.md', entry: 'entry.json', audited: 'audited.json', base: 'base.json', declared: 'declared.json',
  run: 'run.json', saved: 'saved.json', progress: 'progress.json', report: 'report.md',
}
// repo の run で meta と引き継いだ TBD を置く自分の台帳の下の名前（writer は begin が返す path に meta を書く）。
const ownMetaOf = (key) => `meta/${metaFileOf(key)}`
const ownCarryOf = (key) => `meta/${carryFileOf(key)}`
// 段（loom の prd・spec）。段の run は、その種類の文書を持つ単位だけを書き、他の種類の文書は読むだけの入力にする。
const STAGES = { prd: 'requirements', spec: 'specifications' }
// writer が読む根拠の写し（begin が波ごとに書き直す）。writer は stateDir の契約を直接開かず、この写しをパスで読む。
const CTX = { plan: 'ctx/plan.json', decisions: 'ctx/decisions.json', flow: 'ctx/flow.json', resolutions: 'ctx/resolutions.json' }
// 原則の文書（doc-principles/）は同じ plugin の references/ から読む（triage と同じ）。
function principlesDir() {
  const roots = [path.resolve(HERE, '../../../references/doc-principles')]
  const d = roots.find((r) => existsSync(path.join(r, 'req-writing.md')))
  if (!d) throw fail(`原則の文書（doc-principles/req-writing.md）が無い: ${roots.join(' / ')}`)
  return d
}
// 繰り返してよい引数（コマンドごと）。他は 2 つあれば拒む。
const REPEAT = { init: ['existing', 'fixed'], check: ['doc'], rework: ['unit', 'cause'] }
const FLAGS = {
  init: ['state', 'work', 'repo', 'stage', 'request', 'existing', 'fixed'],
  begin: ['state'],
  ingest: ['state', 'unit', 'result'],
  check: ['state', 'doc'],
  'tree-digest': ['state'],
  'mark-audited': ['state'],
  rework: ['state', 'unit', 'cause', 'file'],
  put: ['state', 'repo'],
  report: ['state'],
  'formal-model': ['state'],
}

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if ((REPEAT[command] || []).includes(m[1])) (o[m[1]] = o[m[1]] || []).push(argv[i + 1])
    else if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    else o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => {
  if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`)
  return o[k]
}
const arr = (v) => (Array.isArray(v) ? v : [])
const uniq = (xs) => [...new Set(xs)].sort()
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const realOr = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}
// 入力ファイルと作業ディレクトリが stateDir の中にあれば（path か realpath で）拒む。stateDir は path.resolve だけで比べる（node:fs に渡さない）。
function rejectInside(stateArg, files) {
  const root = path.resolve(stateArg)
  const bad = files.filter((f) => inside(root, path.resolve(f)) || inside(root, realOr(path.resolve(f))))
  if (bad.length) throw fail('入力ファイルか作業ディレクトリが stateDir の中にある（stateDir の外に置く。何も書いていない）', { inside: bad })
}
const readJson = (f, what) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch (e) {
    throw fail(`${what} を JSON として読めない: ${f}（${e.message}）`)
  }
}
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const statusOf = (o) => readContract(need(o, 'state'), KIND.DRAFT_STATUS)
const ownJson = (H, rel, dflt) => (H.ownExists(rel) ? JSON.parse(H.readOwn(rel)) : dflt)
const statusBase = () => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
  work: '', phase: 'write', runs: 0, waves: [], wave: 0, done: [], rework: [], docs: [], entry_digest: null, open_tbd: [], new_tbd: [], settled_written: [], revised: [],
  checks: { findings: 0, blocking: 0, degraded: 0, fixed_findings: 0, preexisting: 0, not_checked: 0, lint: 0 },
  undeclared: [], stray: [], tree_digest: null, audited_digest: null, resolutions_digest: null, integrity: [],
})

// 前段（triage・flow・settle）の契約を読む。前段の scripts は import しない（INV-1）。
function upstream(state) {
  const tri = readContract(state, KIND.TRIAGE)
  const decs = readContract(state, KIND.TRIAGE_DECISIONS)
  if (!tri || !decs) throw fail('前段の契約（TRIAGE・TRIAGE_DECISIONS）が無い')
  // PRD の段（plan の文書が要求文書だけ）は flow を通らない。仕様の段から差し戻したときに残る古い FLOW も読まない。
  const prd = isPrdPlan(tri.plan)
  const flow = prd ? NO_FLOW : readContract(state, KIND.FLOW)
  if (!flow) throw fail('前段の契約（FLOW）が無い（仕様の段は flow の後）')
  const sr = readContract(state, KIND.SETTLE_RESOLUTIONS)
  const ss = readContract(state, KIND.SETTLE_STATUS)
  return {
    tri, decisions: decs.decisions, flow, prd,
    resolutions: sr ? sr.resolutions : [], resolutionsDigest: sr ? sr.resolutions_digest : null, items: ss ? ss.items : [],
  }
}

// ---------------- 作業ディレクトリ（stateDir の外） ----------------

const docsDir = (work) => path.join(work, 'docs')
function readTree(work) {
  const dir = docsDir(work)
  if (!existsSync(dir)) throw fail(`作業ディレクトリに docs/ が無い（init が先）: ${dir}`)
  const names = readdirSync(dir).sort()
  const files = {}
  for (const n of names) if (statSync(path.join(dir, n)).isFile() && /\.(md|json)$/.test(n)) files[n] = readFileSync(path.join(dir, n), 'utf8')
  return { names, files, wsDocs: loadDocs(files) }
}
const graphRun = (cmd, facts) => {
  const r = spawnSync(GRAPH_BIN, [cmd], { input: JSON.stringify(facts), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error || r.status !== 0) throw Object.assign(new Error(`prd-graph ${cmd} が失敗した（exit ${r.status}）: ${(r.error && r.error.message) || String(r.stderr || '').trim()}`), { graph: true })
  return JSON.parse(r.stdout)
}
const planKeys = (up) => arr(up.tri.plan.docs).map((d) => d.key)
const unitsOf = (up) => arr(up.tri.units)
const runOf = (H) => ownJson(H, OWN.run, { mode: 'work', repo: null, stage: null })
// stageUnitsOf: 段の run で書く単位。単位の文書をその段の種類に絞り（他の種類は inputs に移す）、文書が残らない単位と、外した単位への依存を落とす。
function stageUnitsOf(up, run) {
  const all = unitsOf(up)
  const kind = run.stage ? STAGES[run.stage] : null
  if (!kind) return all
  const mine = (k) => String(k).startsWith(`${kind}/`)
  const kept = all.map((u) => ({ ...u, docs: arr(u.docs).filter(mine), inputs: arr(u.docs).filter((k) => !mine(k)) })).filter((u) => u.docs.length)
  const ids = new Set(kept.map((u) => u.id))
  return kept.map((u) => ({ ...u, depends_on: arr(u.depends_on).filter((d) => ids.has(d)) }))
}
// locOf: writer が書く文書と meta の path。repo の run は文書が repo の path、meta が自分の台帳の下。
const locOf = (H, st, run) => run.mode === 'repo'
  ? { doc: (key) => path.join(run.repo, repoDocOf(key)), meta: (key) => H.ownPath(ownMetaOf(key)) }
  : { doc: (key) => path.join(docsDir(st.work), docFileOf(key)), meta: (key) => path.join(docsDir(st.work), metaFileOf(key)) }
// treeOf: 木を読む。repo の run は plan.docs の文書だけを読む（repo の他のファイルと put が書く INDEX・.tbd.json・形式モデルは木に入れない。
// 入れると他の topic のファイルが stray になり、put の出力が監査した版の digest を変える）。
function treeOf(H, st, up) {
  const run = runOf(H)
  if (run.mode !== 'repo') return readTree(st.work)
  const files = {}
  for (const key of planKeys(up)) {
    const p = path.join(run.repo, repoDocOf(key))
    if (existsSync(p)) files[docFileOf(key)] = readFileSync(p, 'utf8')
    for (const rel of [ownMetaOf(key), ownCarryOf(key)]) if (H.ownExists(rel)) files[path.basename(rel)] = H.readOwn(rel)
  }
  return { names: Object.keys(files).sort(), files, wsDocs: loadDocs(files) }
}

// fixedDrift: 固定の文書が triage の控え（fixed_sha）と今も合うか。init の後に書き換え・削除された固定の文書を、取り込み・監査の控え・保存の前に拒む。
function fixedDrift(H, st, state) {
  const tst = readContract(state, KIND.TRIAGE_STATUS)
  const loc = locOf(H, st, runOf(H))
  return arr(tst && tst.fixed_sha).filter((x) => {
    const p = loc.doc(x.key)
    return !existsSync(p) || sha256(readFileSync(p)) !== x.sha256
  }).map((x) => x.key)
}
function rejectFixedDrift(H, st, state) {
  const bad = fixedDrift(H, st, state)
  if (bad.length) throw fail(`固定の文書が triage の控え（fixed_sha）と合わない（init の後に変わった。何も書いていない）: ${bad.join(', ')}`, { fixed_drift: bad })
}

// ---------------- init ----------------

// init: 既存の文書（--existing は書き直す、--fixed は書き換えない）を作業ディレクトリの docs/ に逐語で置き、隣の `.tbd.json` があれば一緒に置いて
// meta の tbd に写す（旧 place と reset）。入口の基準（旧 checks/entry.json）は自分の台帳に置き、entry_digest を DRAFT_STATUS に書く。
function cmdInit(o) {
  const stateArg = need(o, 'state')
  if (Boolean(o.work) === Boolean(o.repo)) throw fail('--work か --repo のどちらか 1 つが要る')
  const stage = o.stage ?? null
  if (stage !== null && !Object.hasOwn(STAGES, stage)) throw fail(`--stage は ${Object.keys(STAGES).join(' か ')}: ${stage}`)
  const repo = o.repo ? path.resolve(o.repo) : null
  const work = o.work ? path.resolve(o.work) : null
  if (repo && (o.existing || o.fixed)) throw fail('--repo の run は既存の文書を repo の path から読む（--existing・--fixed は受けない）')
  const request = need(o, 'request')
  const keyed = (flag) => arr(o[flag]).map((s) => {
    const i = s.indexOf('=')
    if (i < 1) throw fail(`--${flag} は <文書のキー>=<ファイル> の形: ${s}`)
    return { key: s.slice(0, i), file: path.resolve(s.slice(i + 1)), fixed: flag === 'fixed' }
  })
  let given = [...keyed('fixed'), ...keyed('existing')]
  rejectInside(stateArg, [work || repo, request, ...given.map((f) => f.file)])
  if (!existsSync(request)) throw fail(`--request のファイルが無い: ${request}`)
  const tst = readContract(stateArg, KIND.TRIAGE_STATUS)
  const sst = readContract(stateArg, KIND.SETTLE_STATUS)
  for (const [name, st] of [['triage', tst], ['settle', sst]]) {
    if (!st || !st.stopped || st.stopped.stop !== 'complete') throw fail(`${name} が complete でない（draft は triage・settle の後）`)
  }
  const up = upstream(stateArg)
  // PRD の段は FLOW_STATUS を読まない（仕様の段から戻したときに残る古い・壊れた契約で止めない）。
  const fst = up.prd ? null : readContract(stateArg, KIND.FLOW_STATUS)
  if (!up.prd && (!fst || !fst.stopped || fst.stopped.stop !== 'complete')) throw fail('flow が complete でない（仕様の段の draft は triage・flow・settle の後）')
  // 照合の連鎖: flow が数えた裁定の台帳の版と、今の台帳が違えば、flow の再計数が先（設計「照合の連鎖」）。PRD の段は flow を通らないので照らさない。
  if (!up.prd && fst.resolutions_digest !== up.resolutionsDigest) throw fail(`flow が数えた SETTLE_RESOLUTIONS の版（${fst.resolutions_digest}）が今の台帳（${up.resolutionsDigest}）と違う（flow の再計数が先。何も書いていない）`)
  const plan = new Map(arr(up.tri.plan.docs).map((d) => [d.key, d]))
  if (repo) given = [...plan.values()].map((d) => ({ key: d.key, file: path.join(repo, repoDocOf(d.key)), fixed: Boolean(d.fixed) })).filter((f) => existsSync(f.file))
  for (const f of given) {
    if (!DOC_KEY.test(f.key)) throw fail(`文書のキー（${DOC_KEY.source}）でない: ${f.key}`)
    if (!plan.has(f.key)) throw fail(`TRIAGE の plan.docs に無い文書: ${f.key}`)
    if (Boolean(plan.get(f.key).fixed) !== f.fixed) throw fail(`plan.docs の fixed（${Boolean(plan.get(f.key).fixed)}）と渡し方（--${f.fixed ? 'fixed' : 'existing'}）が違う: ${f.key}`)
    if (!existsSync(f.file)) throw fail(`既存の文書のファイルが無い: ${f.file}`)
  }
  const dup = given.map((f) => f.key).filter((k, i, a) => a.indexOf(k) !== i)
  if (dup.length) throw fail(`既存の文書のキーが重なる: ${uniq(dup).join(', ')}`)
  const fixedSha = new Map(arr(tst.fixed_sha).map((x) => [x.key, x.sha256]))
  const fixedGiven = given.filter((f) => f.fixed)
  const shaBad = fixedGiven.filter((f) => fixedSha.get(f.key) !== sha256(readFileSync(f.file)))
  const shaMissing = [...fixedSha.keys()].filter((k) => !fixedGiven.some((f) => f.key === k))
  if (shaBad.length || shaMissing.length) throw fail(`固定の文書が triage の控え（fixed_sha）と合わない（何も書いていない）: ${[...shaBad.map((f) => f.key), ...shaMissing.map((k) => `${k}（渡されていない）`)].join(', ')}`)
  // 何かを消す前に全部読む（読めない入力で止まったとき、前の run の作業ディレクトリと status を半端に残さない）。
  const carries = given.map((f) => {
    const src = f.file.replace(/\.md$/, CARRY_SUFFIX)
    if (!existsSync(src)) return { ...f, carry: null }
    const carry = readJson(src, '引き継ぐ TBD')
    if (!carryShapeOk(carry)) throw fail(`引き継ぐ TBD の形が違う（{ tbd: [...] }。何も書いていない）: ${src}`)
    return { ...f, carry }
  })
  const requestText = readFileSync(request, 'utf8')
  const H = ledgerOf(o)
  const run = { mode: repo ? 'repo' : 'work', repo, stage }
  const metaText = (c) => `${JSON.stringify({ tbd: c.carry ? c.carry.tbd : [], trace: [], ...(c.fixed ? { fixed: true } : {}) }, null, 1)}\n`
  return H.withLock(() => {
    for (const rel of Object.values(OWN)) if (H.ownExists(rel)) H.removeOwn(rel)
    for (const key of plan.keys()) for (const rel of [ownMetaOf(key), ownCarryOf(key)]) if (H.ownExists(rel)) H.removeOwn(rel)
    H.writeOwn(OWN.run, JSON.stringify(run))
    if (repo) {
      // 文書は repo の path にあるまま。引き継ぐ TBD の写しと meta だけを自分の台帳に置く（init の時点の .tbd.json。put が書き直しても木は変わらない）。
      for (const c of carries) {
        if (c.carry) H.writeOwn(ownCarryOf(c.key), `${JSON.stringify(c.carry, null, 1)}\n`)
        if (c.fixed || c.carry) H.writeOwn(ownMetaOf(c.key), metaText(c))
      }
    } else {
      const dir = docsDir(work)
      mkdirSync(dir, { recursive: true })
      // 前の run が置いた文書・meta・写しだけを消す（他のファイルは stray として残して見せる）。
      for (const n of readdirSync(dir)) if (keyOfDocFile(n) || /\.(meta|tbd)\.json$/.test(n)) rmSync(path.join(dir, n), { force: true })
      for (const c of carries) {
        copyFileSync(c.file, path.join(dir, docFileOf(c.key)))
        if (c.carry) writeFileSync(path.join(dir, carryFileOf(c.key)), `${JSON.stringify(c.carry, null, 1)}\n`)
        if (c.fixed || c.carry) writeFileSync(path.join(dir, metaFileOf(c.key)), metaText(c))
      }
    }
    const tree = treeOf(H, { work }, up)
    const revise = given.filter((f) => !f.fixed).map((f) => f.key)
    const entry = entryOf(tree.wsDocs, revise)
    const keys = Object.keys(entry)
    const tbd = carriedTbd(carries.filter((c) => c.carry).map((c) => ({ fixed: c.fixed, tbd: c.carry.tbd })))
    H.writeOwn(OWN.request, requestText)
    H.writeOwn(OWN.entry, JSON.stringify(entry))
    const units = stageUnitsOf(up, run)
    let waves
    try {
      waves = wavesOf(units)
    } catch (e) {
      throw fail(`TRIAGE の units から波を作れない: ${e.message}`)
    }
    H.writeContract(FILES.status, {
      ...statusBase(), work: repo || work, waves, entry_digest: keys.length ? digestOf(entry) : null, ...tbd, resolutions_digest: up.resolutionsDigest,
      stray: strayOf(tree.names, planKeys(up)), ...(stage ? { stage } : {}),
    })
    return { ok: true, work: repo || work, mode: run.mode, stage, docs: carries.map((c) => c.key).sort(), entry: keys.sort(), waves: waves.length, ...tbd }
  })
}

// ---------------- begin ----------------

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
function writerInput(H, st, up, unit, tree, state) {
  const cmd = (...args) => [sq(process.execPath), sq(CLI_PATH), ...args.map(sq)].join(' ')
  const docOf = new Map(arr(up.tri.plan.docs).map((d) => [d.key, d]))
  const loc = locOf(H, st, runOf(H))
  const docEntry = (key) => ({ key, path: loc.doc(key), meta: loc.meta(key), fixed: Boolean(docOf.get(key) && docOf.get(key).fixed), concern: (docOf.get(key) || {}).concern ?? '', base_digest: (arr(st.docs).find((d) => d.key === key) || {}).digest ?? null })
  // 依存は段で絞る前の単位から引く（段の run で外した単位の文書と、同じ単位の他の種類の文書は読むだけの入力）。
  const dependsOn = arr((unitsOf(up).find((u) => u.id === unit.id) || unit).depends_on)
  const deps = [...unitsOf(up).filter((u) => dependsOn.includes(u.id)).flatMap((u) => arr(u.docs)), ...arr(unit.inputs)]
  const openTbd = uniq(tree.wsDocs.flatMap((d) => arr(d.meta && d.meta.tbd).map((t) => t && t.id).filter(Boolean)))
  const rw = st.rework.find((r) => r.unit === unit.id)
  return {
    unit: unit.id,
    docs: arr(unit.docs).map(docEntry),
    depends_docs: uniq(deps).map(docEntry),
    request: H.ownPath(OWN.request),
    plan: H.ownPath(CTX.plan),
    decisions: H.ownPath(CTX.decisions),
    flow: H.ownPath(CTX.flow),
    resolutions: H.ownPath(CTX.resolutions),
    invalid_decisions: standingOf({ decisions: up.decisions, resolutions: up.resolutions, items: up.items }).invalid,
    principles: principlesDir(),
    open: openIdsOf(up.tri.open, up.flow.open),
    open_tbd: openTbd,
    settled: settledOf(up.resolutions, up.items),
    resolutions_digest: up.resolutionsDigest,
    causes: rw ? rw.causes : [],
    result: H.ownPath(`result-${unit.id}.json`),
    // writer が自分で流す読むだけのコマンド（組み立て済み）。check は単位の文書に絞る。
    check: cmd('check', '--state', state, ...arr(unit.docs).flatMap((k) => ['--doc', k])),
    tree_digest: cmd('tree-digest', '--state', state),
  }
}

function cmdBegin(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
    if (st.phase !== 'write') return { step: null, phase: st.phase, tree_digest: st.tree_digest }
    const up = upstream(state)
    const tree = treeOf(H, st, up)
    // 周の最初の begin で、改稿の基準（書き始める前の木）を控える。申告漏れはこの木からの差でなく、監査した木からの差で数える（ingest）。
    if (st.wave === 0 && st.done.length === 0 && !H.ownExists(OWN.base)) H.writeOwn(OWN.base, JSON.stringify(snapshotOf(tree.wsDocs)))
    H.writeOwn(CTX.plan, JSON.stringify(up.tri.plan, null, 1))
    H.writeOwn(CTX.decisions, JSON.stringify({ decisions: up.decisions }, null, 1))
    H.writeOwn(CTX.flow, JSON.stringify(up.flow, null, 1))
    H.writeOwn(CTX.resolutions, JSON.stringify({ resolutions: up.resolutions, resolutions_digest: up.resolutionsDigest }, null, 1))
    const wave = arr(st.waves[st.wave]).filter((u) => !st.done.includes(u))
    const units = stageUnitsOf(up, runOf(H)).filter((u) => wave.includes(u.id))
    return { step: 'writer', wave: st.wave, of: st.waves.length, units: units.map((u) => writerInput(H, st, up, u, tree, path.resolve(state))) }
  })
}

// ---------------- ingest ----------------

const RESULT_KEYS = ['unit', 'changed_items', 'resolutions_digest']
function resultProblems(r, unit) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['結果が object でない']
  const bad = []
  for (const k of Object.keys(r)) if (!RESULT_KEYS.includes(k)) bad.push(`結果の欄ではない: ${k}（欄は ${RESULT_KEYS.join(' / ')}）`)
  if (r.unit !== unit) bad.push(`unit が --unit（${unit}）と違う: ${JSON.stringify(r.unit)}`)
  if (!Array.isArray(r.changed_items) || r.changed_items.some((x) => typeof x !== 'string' || !x)) bad.push('changed_items は空でない文字列の配列')
  if (r.resolutions_digest !== null && typeof r.resolutions_digest !== 'string') bad.push('resolutions_digest は文字列か null')
  return bad
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  const unitId = need(o, 'unit')
  const r = readJson(need(o, 'result'), '結果')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
    if (st.phase !== 'write') throw fail(`今は書く段でない（phase: ${st.phase}）。rework が先`)
    const wave = arr(st.waves[st.wave])
    if (!wave.includes(unitId)) throw fail(`単位 ${unitId} は今の波（${wave.join(', ')}）に無い`)
    if (st.done.includes(unitId)) throw fail(`単位 ${unitId} は取り込み済み`)
    const up = upstream(state)
    const unit = stageUnitsOf(up, runOf(H)).find((u) => u.id === unitId)
    rejectFixedDrift(H, st, state)
    const tree = treeOf(H, st, up)
    const problems = resultProblems(r, unitId)
    const fixedKeys = fixedKeysOf(up)
    const answers = answerTextsOf(up.resolutions)
    const request = H.readOwn(OWN.request)
    for (const key of arr(unit.docs).filter((k) => !fixedKeys.has(k))) {
      const d = tree.wsDocs.find((x) => x.key === key)
      if (!d) {
        problems.push(`${key}: 文書が無い（${docFileOf(key)}）`)
        continue
      }
      if (d.meta === null) problems.push(`${key}: meta が無い（${locOf(H, st, runOf(H)).meta(key)}）`)
      else problems.push(...metaProblems(d.meta, { request, answers }).map((p) => `${key}: ${p}`))
    }
    for (const key of fixedMismatch(tree.wsDocs, up.tri.plan)) problems.push(`${key}: meta の fixed が plan.docs と違う（固定かどうかは plan.docs が決める。writer は fixed を書かない）`)
    if (problems.length) throw fail(`writer の結果を受けない（何も書いていない）: ${problems.join(' / ')}`, { problems })
    const declared = ownJson(H, OWN.declared, {})
    declared[unitId] = uniq(r.changed_items)
    H.writeOwn(OWN.declared, JSON.stringify(declared))
    const integrity = r.resolutions_digest === up.resolutionsDigest ? st.integrity : [...st.integrity, `draft:${unitId}: writer が読んだ resolutions_digest（${r.resolutions_digest}）が今の SETTLE_RESOLUTIONS（${up.resolutionsDigest}）と違う`]
    const done = [...st.done, unitId]
    const waveDone = wave.every((u) => done.includes(u))
    const next = { ...st, done, integrity, wave: waveDone ? st.wave + 1 : st.wave }
    if (next.wave < next.waves.length) {
      H.writeContract(FILES.status, next)
      return { ok: true, step: 'writer', wave: next.wave, done: done.length }
    }
    return finish(H, next, up, tree, declared)
  })
}

// finish: 全ての波を書き終えた。検査と木の digest を DRAFT_STATUS に書き、audit の段に進める（設計の Draft: runs + 1、phase audit）。
function finish(H, st, up, tree, declared) {
  let res
  try {
    res = runChecks(H, st, up, tree)
  } catch (e) {
    if (e.graph) throw e
    throw fail(`検査できない（何も書いていない）: ${e.message}`)
  }
  const snap = snapshotOf(tree.wsDocs)
  const base = ownJson(H, OWN.base, {})
  const audited = ownJson(H, OWN.audited, null)
  const said = Object.values(declared).flat()
  const openNow = uniq(tree.wsDocs.flatMap((d) => arr(d.meta && d.meta.tbd).map((t) => t && t.id).filter(Boolean)))
  const carriedOpen = new Set(st.open_tbd)
  const out = {
    ...st,
    phase: 'audit', runs: st.runs + 1, done: [], wave: 0, rework: [],
    docs: tree.wsDocs.map((d) => ({ key: d.key, fixed: fixedKeysOf(up).has(d.key), digest: digestOf(snap[d.key]) })),
    open_tbd: openNow,
    new_tbd: uniq([...st.new_tbd.filter((id) => openNow.includes(id)), ...openNow.filter((id) => !carriedOpen.has(id))]),
    settled_written: settledOf(up.resolutions, up.items),
    revised: Object.keys(diffItems(base, snap)).sort(),
    checks: res.counts,
    // 申告漏れは監査した木（前の周）からの差で数える。初稿の周は監査した木が無く、全てが新しいので数えない（旧と同じ）。
    // 周をまたいで積む: retro の R5 が run 全体の申告漏れを 1 回の記録で読むため。
    undeclared: audited ? undeclaredUnion(st.undeclared, undeclaredOf(diffItems(audited, snap), said)) : st.undeclared,
    stray: strayOf(tree.names, planKeys(up)),
    tree_digest: treeDigest(tree.wsDocs),
    resolutions_digest: up.resolutionsDigest,
  }
  // no_progress: 改稿の周で指摘が前の周より減らない。DRAFT_STATUS の欄に無いので、自分の台帳に控えて出力で返す（読むのは段の driver）。
  const prev = ownJson(H, OWN.progress, null)
  const noProgress = noProgressOf(prev ? prev.count : null, res.counts, out.runs)
  H.writeOwn(OWN.progress, JSON.stringify({ runs: out.runs, count: progressCount(res.counts), no_progress: noProgress }))
  H.removeOwn(OWN.declared)
  if (H.ownExists(OWN.base)) H.removeOwn(OWN.base)
  H.writeContract(FILES.status, out)
  return { ok: true, step: null, phase: 'audit', runs: out.runs, tree_digest: out.tree_digest, checks: out.checks, undeclared: out.undeclared, stray: out.stray, integrity: out.integrity, no_progress: noProgress }
}

const fixedKeysOf = (up) => new Set(arr(up.tri.plan.docs).filter((d) => d && d.fixed).map((d) => d.key))

function runChecks(H, st, up, tree, selected = []) {
  const entry = ownJson(H, OWN.entry, {})
  return checkDocs({
    wsDocs: tree.wsDocs, selected, plan: up.tri.plan, units: unitsOf(up), flow: up.flow,
    ledgers: ledgersOf({ decisions: up.decisions, resolutions: up.resolutions, items: up.items }),
    entry: Object.keys(entry).length ? entry : null, graphRun,
  })
}

// ---------------- 読むだけのコマンド ----------------

// check: writer の内部ループと司令塔が使う検査。指摘・lint・meta の拒否をそのまま返す（何も書かない）。
function cmdCheck(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
  const up = upstream(need(o, 'state'))
  const tree = treeOf(H, st, up)
  const selected = uniq(arr(o.doc))
  for (const k of selected) if (!DOC_KEY.test(k)) throw fail(`文書のキー（${DOC_KEY.source}）でない: ${k}`)
  let res
  try {
    res = runChecks(H, st, up, tree, selected)
  } catch (e) {
    // prd-graph が起動できないのは環境の欠け（終了コード 1）。それ以外（docs/ に無い文書など）は入力の誤りとして拒む。
    if (e.graph) throw e
    throw fail(e.message)
  }
  const request = H.readOwn(OWN.request)
  const answers = answerTextsOf(up.resolutions)
  const shown = (k) => !selected.length || selected.includes(k)
  const meta = [
    ...tree.wsDocs.filter((d) => shown(d.key)).flatMap((d) => metaProblems(d.meta, { request, answers }).map((p) => ({ doc: d.key, problem: p }))),
    ...fixedMismatch(tree.wsDocs, up.tri.plan).filter(shown).map((k) => ({ doc: k, problem: 'meta の fixed が plan.docs と違う（固定かどうかは plan.docs が決める。writer は fixed を書かない）' })),
  ]
  return { ok: true, ...res.counts, meta_problems: meta, findings: res.findings, not_checked: res.not_checked, lint: res.lint, flow_refs: res.flow_refs, tree_digest: treeDigest(tree.wsDocs) }
}

function cmdTreeDigest(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
  const up = upstream(need(o, 'state'))
  const tree = treeOf(H, st, up)
  const snap = snapshotOf(tree.wsDocs)
  const progress = ownJson(H, OWN.progress, null)
  return { ok: true, tree_digest: treeDigest(tree.wsDocs), docs: Object.fromEntries(Object.keys(snap).map((k) => [k, digestOf(snap[k])])), stray: strayOf(tree.names, planKeys(up)), no_progress: Boolean(progress && progress.no_progress) }
}

// ---------------- 監査と差し戻し ----------------

// mark-audited: audit が complete を返した後に、監査した木を控える。木が draft の書き終わりから変わっていれば拒む（監査した版と書いた版を結ぶ）。
function cmdMarkAudited(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
    if (st.phase !== 'audit') throw fail(`監査の段でない（phase: ${st.phase}）`)
    rejectFixedDrift(H, st, need(o, 'state'))
    const tree = treeOf(H, st, upstream(need(o, 'state')))
    const now = treeDigest(tree.wsDocs)
    if (now !== st.tree_digest) throw fail(`木が draft の書き終わり（${st.tree_digest}）から変わった（${now}）。監査した版を控えない`)
    H.writeOwn(OWN.audited, JSON.stringify(snapshotOf(tree.wsDocs)))
    H.writeContract(FILES.status, { ...st, audited_digest: now })
    return { ok: true, audited_digest: now }
  })
}

// rework: retro の行き先（arch・unit_design・unit_test・unit_impl）から loom が呼ぶ。単位は TRIAGE の単位の ID か、文書の単位の名前（<kind>-<topic>。
// retro の --units に渡す id）で受け、TRIAGE の単位に引き直す。差し戻す単位とそれが依存する単位の順で波を組み直し、書く段に戻す。
function cmdRework(o) {
  let req
  if (o.file) {
    const parsed = readJson(path.resolve(o.file), '--file')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('--file は { units: [...], causes: { 単位: [...] } } の object')
    req = { units: arr(parsed.units), causes: parsed.causes && typeof parsed.causes === 'object' ? parsed.causes : {} }
  } else {
    const units = arr(o.unit)
    req = { units, causes: Object.fromEntries(units.map((u) => [u, arr(o.cause)])) }
  }
  if (!req.units.length) throw fail('差し戻しの単位が 1 つも無い（--unit か --file）')
  const H = ledgerOf(o)
  const state = need(o, 'state')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
    // 差し戻しは監査の後（retro の行き先）だけに受ける（tests/formal/prd-spec-split の Draft は phase "audit" に進み、rework は retro の後）。
    // 複数の単位は 1 回の rework に --unit の繰り返しか --file で渡す。
    if (st.phase !== 'audit') throw fail(`差し戻しを受ける段でない（phase: ${st.phase}。書いている途中）`)
    const up = upstream(state)
    const units = stageUnitsOf(up, runOf(H))
    const byDoc = new Map(units.flatMap((u) => arr(u.docs).map((k) => [docFileOf(k).replace(/\.md$/, ''), u.id])))
    const resolve = (name) => (units.some((u) => u.id === name) ? name : byDoc.get(name))
    const bad = req.units.filter((n) => !resolve(n))
    if (bad.length) throw fail(`TRIAGE の単位にも文書の単位にも無い: ${bad.join(', ')}`)
    const merged = new Map()
    for (const n of req.units) {
      const id = resolve(n)
      merged.set(id, uniq([...(merged.get(id) || []), ...arr(req.causes[n]).map(String)]))
    }
    const ids = [...merged.keys()].sort()
    const subset = units.filter((u) => ids.includes(u.id)).map((u) => ({ ...u, depends_on: arr(u.depends_on).filter((d) => ids.includes(d)) }))
    const waves = wavesOf(subset)
    const rework = ids.map((unit) => ({ unit, causes: merged.get(unit) }))
    H.writeContract(FILES.status, { ...st, phase: 'write', waves, wave: 0, done: [], rework })
    return { ok: true, phase: 'write', rework, waves }
  })
}

// ---------------- 保存と報告 ----------------

// put: 監査した版だけを保存する（I6）。phase が audit で、mark-audited が控えた版（audited_digest）が書き終わりの版（tree_digest）と今の木の
// 両方に一致し、stray が無いときだけ書く。書くもの: 文書の隣の開いている TBD（.tbd.json。無ければ消す）・種類ごとの INDEX.md・仕様書の状態遷移図から
// 導出した形式モデル（tests/formal/<topic>/）。作業ディレクトリの run（互換）は、固定でない文書も --repo の保存先へ写す。repo の run の文書は
// writer が repo の path に書いたもの（ここでは写さない）。何も書かずに拒むとき、repo のファイルには触れない。
function cmdPut(o) {
  const H = ledgerOf(o)
  const state = need(o, 'state')
  return H.withLock(() => {
    const st = statusOf(o)
    if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
    const run = runOf(H)
    if (st.phase !== 'audit') throw fail(`監査の段でない（phase: ${st.phase}）。保存するのは監査した版だけ（何も書いていない）`)
    if (!st.audited_digest) throw fail('監査した版が無い（audit の合格の後の mark-audited が先。何も書いていない）')
    const up = upstream(state)
    rejectFixedDrift(H, st, state)
    const tree = treeOf(H, st, up)
    const now = treeDigest(tree.wsDocs)
    if (now !== st.audited_digest || st.tree_digest !== st.audited_digest) throw fail(`今の木（${now}）が監査した版（${st.audited_digest}）と違う（監査の後に変わった。何も書いていない）`)
    const stray = strayOf(tree.names, planKeys(up))
    if (stray.length) throw fail('plan.docs に無いファイルが木にある（何も書いていない）', { stray })
    if (run.mode === 'repo' && o.repo && path.resolve(o.repo) !== run.repo) throw fail(`--repo（${path.resolve(o.repo)}）が init の repo（${run.repo}）と違う`)
    const repo = run.mode === 'repo' ? run.repo : o.repo ? path.resolve(o.repo) : null
    if (!repo) throw fail('作業ディレクトリの run は保存先の --repo が要る')
    rejectInside(state, [repo])
    const fixed = fixedKeysOf(up)
    const docs = deriveDocs(tree.wsDocs).map((d) => ({ ...d, fixed: fixed.has(d.key) }))
    const own = docs.filter((d) => !d.fixed)
    const writes = []
    if (run.mode !== 'repo') for (const d of own) writes.push([repoDocOf(d.key), d.markdown])
    for (const c of carriesOf(own)) writes.push([repoCarryOf(c.key), c.text])
    // INDEX はディレクトリの全ての文書を載せる。plan の文書は監査した木の版、他は repo の現物（木と digest には入れない）。
    const dirFiles = {}
    for (const kind of Object.keys(REPO_DIRS)) {
      const dir = path.join(repo, REPO_DIRS[kind])
      if (!existsSync(dir)) continue
      for (const n of readdirSync(dir).filter((x) => DIR_DOC.test(x) && x !== 'INDEX.md')) {
        const key = `${kind}/${n.slice(0, -3)}`
        dirFiles[docFileOf(key)] = readFileSync(path.join(dir, n), 'utf8')
        const carry = path.join(dir, n.replace(/\.md$/, CARRY_SUFFIX))
        if (existsSync(carry)) dirFiles[metaFileOf(key)] = JSON.stringify({ tbd: arr(readJson(carry, '保存済みの TBD').tbd), trace: [] })
      }
    }
    const indexDocs = deriveDocs(loadDocs({ ...dirFiles, ...tree.files }))
    for (const [kind, text] of Object.entries(indexTextsOf(indexDocs))) writes.push([repoIndexOf(kind), text])
    const models = []
    for (const d of own.filter((x) => x.kind === 'specifications')) {
      const m = formalModelOf(d)
      if (!m) continue
      models.push({ doc: m.key, model: m.model, dir: formalDirOf(d.topic), states: m.states, transitions: m.transitions })
      for (const [name, text] of Object.entries(m.files)) writes.push([`${formalDirOf(d.topic)}/${name}`, text])
    }
    const written = []
    const removed = []
    for (const [rel, text] of writes) {
      const p = path.join(repo, rel)
      if (text === null) {
        if (existsSync(p)) {
          rmSync(p)
          removed.push(rel)
        }
        continue
      }
      mkdirSync(path.dirname(p), { recursive: true })
      writeFileSync(p, text)
      written.push({ path: rel, sha256: sha256(text) })
    }
    H.writeOwn(OWN.saved, JSON.stringify({ audited_digest: now, repo, written, removed }))
    return { ok: true, saved_digest: now, repo, mode: run.mode, written, removed, formal_models: models }
  })
}

// formal-model: 形式モデルを導出して返す（読むだけ。書くのは put）。
function cmdFormalModel(o) {
  const H = ledgerOf(o)
  const st = statusOf(o)
  if (!st) throw fail('init が先（DRAFT_STATUS が無い）')
  const tree = treeOf(H, st, upstream(need(o, 'state')))
  const models = deriveDocs(tree.wsDocs).filter((d) => d.kind === 'specifications').map(formalModelOf).filter(Boolean)
  return { ok: true, formal_models: models.map((m) => ({ doc: m.key, model: m.model, dir: formalDirOf(m.topic), states: m.states, transitions: m.transitions, files: Object.keys(m.files) })) }
}

// report: 事後報告（旧 prd-spec の report）。SETTLE_RESOLUTIONS の method・answered_by・measured・hold・upstream_revision から導出する
// （手で書くと裁定と 2 か所に持つ）。自分の台帳の report.md に書き、その path を返す。
const fenceOf = (text) => '`'.repeat(Math.max(4, ...(String(text).match(/`+/g) || []).map((m) => m.length + 1)))
function cmdReport(o) {
  const H = ledgerOf(o)
  const up = upstream(need(o, 'state'))
  const rs = arr(up.resolutions).filter((r) => r && typeof r === 'object')
  const by = (ruling) => rs.filter((r) => r.ruling === ruling)
  const cited = (r) => arr(r.evidence).map((e) => `${(e && e.file) || ''}#L${e && e.line}「${(e && e.quote) ?? ''}」`).join('、')
  const block = (label, text) => {
    const fence = fenceOf(text)
    return [`**${label}**:`, '', `${fence}markdown`, String(text ?? ''), fence, '']
  }
  const none = (xs, lines) => (xs.length ? lines : ['0 件。', ''])
  const method = by('method')
  const answeredBy = by('answered_by')
  const measured = by('measured')
  const holds = by('hold')
  const upstreamRev = rs.filter((r) => r.upstream_revision != null)
  const md = [
    '# 事後報告', '',
    '## 方法論として決めたこと', '', ...none(method, [...method.map((r) => `- ${r.id}: ${r.value ?? ''}（${r.why ?? ''}）`), '']),
    '## 依頼文と回答から決めたこと（覆せる）', '', ...none(answeredBy, [...answeredBy.map((r) => `- ${r.id}: ${r.value ?? ''}（${r.why ?? ''}。出典: ${cited(r)}）`), '']),
    '## 現物で決めたこと', '', ...none(measured, [...measured.map((r) => `- ${r.id}: ${r.value ?? ''}（出典: ${cited(r)}）`), '']),
    '## 保持規則と Issue の文案', '',
    ...none(holds, holds.flatMap((r) => {
      const h = r.hold || {}
      return [`### ${r.id}`, '', `**保持規則**: ${h.rule ?? ''}`, '', `**触れる項目**: ${arr(h.item_ids).join('、') || '（なし）'}`, '', ...block('Issue の文案', h.issue_draft)]
    })),
    '## 上位文書の改訂の文案', '', ...none(upstreamRev, upstreamRev.flatMap((r) => [`### ${r.id}`, '', ...block('改訂の文案', r.upstream_revision)])),
  ].join('\n')
  H.writeOwn(OWN.report, md)
  return { ok: true, path: H.ownPath(OWN.report), method: method.length, answered_by: answeredBy.length, measured: measured.length, holds: holds.length, upstream_revisions: upstreamRev.length, sha256: sha256(md) }
}

const COMMANDS = {
  init: cmdInit, begin: cmdBegin, ingest: cmdIngest, check: cmdCheck, 'tree-digest': cmdTreeDigest, 'mark-audited': cmdMarkAudited, rework: cmdRework,
  put: cmdPut, report: cmdReport, 'formal-model': cmdFormalModel,
}

// 終了状態: 成功 0、拒否 2（{ ok: false, error, ...extra }）、lock の待ち切れ 3、それ以外 1。
export function main(argv) {
  const [command, ...rest] = argv
  try {
    if (!Object.hasOwn(COMMANDS, command)) throw fail(`知らないコマンド: ${command}（${Object.keys(COMMANDS).join('・')}）`)
    return { code: 0, output: COMMANDS[command](parse(command, rest)) }
  } catch (e) {
    if (e instanceof LedgerError) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}
export function runMain(argv) {
  const r = main(argv)
  if (r.code === 0) process.stdout.write(`${JSON.stringify(r.output)}\n`)
  else {
    process.stderr.write(`${r.output.error}\n`)
    process.stdout.write(`${JSON.stringify(r.output)}\n`)
  }
  process.exitCode = r.code
}
if (process.argv[1] && realOr(process.argv[1]) === CLI_PATH) runMain(process.argv.slice(2))
