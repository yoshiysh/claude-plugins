// design の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  BOUNDARY_MARK, LedgerError, MAX_ATTEMPTS, UNCERTAINTY, UNIT_MAX_BYTES, addEvent, assignTests, boundaryProblems, boundaryRulesOf, coverIds, attemptsAdvice, adviceOf, canon, isRel, lineOf, mergeBoundaryRules, noAdvice, reworkLimitAdvice, roleAdvice, packUnitsTo, unitFileProblems, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('design-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, QUOTE_MIN, QUOTE_RULE, MAX_UNIT_PATHS, ARCH_INVARIANTS, ID_SHAPE, LINK_PATTERN, VAGUE_WORDS, MAX_SPEC_LINES, isStr, arr, canon, norm, quoteProblem, waves, checkArch, checkSpec, ARCH_SCHEMA, SPEC_SCHEMA, RESULT_SCHEMAS, shapeProblems }`)()

export { MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo }

export const MAX_FAIL_STREAK = 2
export const DEFAULT_CONFIG = { max_agents_total: 200, max_unit_rounds: 2 }

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
export const arr = (a) => (Array.isArray(a) ? a : [])
// 不確かさの段の意味の文（役が付ける手がかり。query の uncertainty_levels で渡す）。段の閉集合の正本は ledger の UNCERTAINTY。
const UNCERTAINTY_MEANINGS = {
  high: '実装して初めて分かることが設計の中心にある（外の部品の振る舞い・性能・互換・前例の無い構造）。外れると他の単位の設計が崩れる',
  medium: '分からない点はあるが、外れても単位の中で直せる',
  low: '分かっている（前例が repo にあるか、入出力が固定されている）',
}
export const uncertaintyLevels = () => UNCERTAINTY.map((level) => ({ level, means: UNCERTAINTY_MEANINGS[level] }))
export const unitList = (L) => Object.values(L.units || {}).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
export const unitFields = (u) => ({
  id: u.id, kind: u.kind, title: u.title, responsibility: u.responsibility,
  paths: [...arr(u.paths)], tests: [...arr(u.tests)], pins: [...arr(u.pins)], repros: [...arr(u.repros)], test_uses: [...arr(u.test_uses)],
  depends_on: [...arr(u.depends_on)], covers: [...arr(u.covers)],
})
export const contractsOf = (L, id) => arr(L.arch && L.arch.contracts).filter((c) => c.producer === id || arr(c.consumers).includes(id))
export const rowIdsOf = (L, id) => contractsOf(L, id).flatMap((c) => arr(c.rows).map((_, i) => `${c.id}-${i + 1}`))
// 仕様の ID を受け持つ run（init --spec）か。そうなら単位の covers は仕様の ID で、ケースはテストの設計が持つ（loom-playbook の変わるもの 17）。
export const specMode = (L) => arr(L.spec_ids).length > 0
// covers に選べる id。仕様の run では仕様の ID と、pins・repros の規則が読む goal の不変・再現の基準。旧 mode は goal の基準・制約（無ければ goal の項目）。
export const coverIdsOf = (L) => {
  if (specMode(L)) {
    const kept = arr(L.goal && L.goal.criteria).filter((c) => c && (c.kind === 'invariant' || c.kind === 'repro')).map((c) => c.id)
    return [...arr(L.spec_ids).map((x) => x.id), ...kept.filter((id) => !arr(L.spec_ids).some((x) => x.id === id))]
  }
  return coverIds(L.goal)
}

export function designHash(u, L) {
  return sha(canon({
    ...unitFields(u),
    spec: u.spec,
    acceptance: u.acceptance,
    behaviors: arr(u.behaviors),
    partitions: arr(u.partitions),
    cases: arr(u.cases),
    premises: arr(u.premises),
    unverified: arr(u.unverified),
    allowed_optional: arr(u.allowed_optional),
    contracts: contractsOf(L, u.id),
    pure: arr(L.arch && L.arch.boundaries && L.arch.boundaries.pure).includes(u.id),
  })).slice(0, 16)
}

export function newLedger({ goal, repo, mode = 'create', inputs = [], targets = [], baseline = null, roles, config = {}, specIds = [] }) {
  return {
    version: 1,
    rev: 0,
    cycle: 1,
    pending: null,
    calls: [],
    agents: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    mode,
    repo,
    goal: {
      version: goal.version,
      text: goal.text,
      goal: [...arr(goal.goal)],
      criteria: [...arr(goal.criteria)],
      constraints: [...arr(goal.constraints)],
      decisions: [...arr(goal.decisions)],
    },
    inputs: [...inputs],
    targets: [...targets],
    spec_ids: specIds.map((x) => ({ ...x })),
    baseline, // 現状検査の要約・ファイル path（任意）
    arch: null,
    need_arch: true,
    arch_rounds: 0,
    arch_causes: [],
    arch_tries: 0,
    env_tries: { arch: 0, units: {} },
    units: {},
    human: [],
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
}

// phase（着地の束）を契約の形に写す。renderDesign と designContractOf が使う。
export const landingsOf = (L) => arr(L.arch && L.arch.landings).map((l) => ({ id: l.id, purpose: l.purpose, depends_on: [...arr(l.depends_on)], units: [...arr(l.units)] }))

// 方式設計と詳細設計を Markdown に描画する。
// 設計書の鍵（renderDesign の返す object の鍵）と、添付の名前（out/design/ からの相対）の規則。
export const ARCH_KEY = '_architecture.md'
export const unitKey = (id) => `${id}.md`
export const attachedDoc = (key) => `docs/${key}`
// 方式の対案の節。選んだ案と、却下した案とその理由を設計書に残す（契約には載せない）。
function altsSection(L) {
  const alt = L.arch && L.arch.alternatives
  const opts = arr(alt && alt.options)
  if (!opts.length) return ['## 方式の対案', '', '- なし（単位が 1 つ以下で、分ける案が無い）']
  return ['## 方式の対案', '', '| 案 | 選択 | 概要 | 単位 | 切り方 | 状態の持ち主 | 作業のやり方 | 呼び出し側が知ること |', '|---|---|---|---|---|---|---|---|',
    ...opts.map((o) => `| ${o.id} | ${o.id === alt.chosen ? '選んだ' : '却下'} | ${o.summary} | ${arr(o.units).join(', ')} | ${o.split} | ${o.state_owner} | ${o.ways} | ${o.caller_knows} |`),
    '', `却下の理由（負けた基準: ${arr(alt.lost_on).join('・')}）: ${alt.rejected_reason}`]
}
// 依存と分離の節。
function boundariesSection({ test, pure, reason, removes }) {
  return ['## 依存と分離', '', `- 照らすテスト（implement が作る）: ${test || 'なし（照らすものが無い）'}`,
    `- 純粋な単位（pure）: ${pure.join(', ') || 'なし'}${C.isStr(reason) ? `（${reason}）` : ''}`,
    ...removes.map((x) => `- この変更で外す import: ${x.from} → ${x.to}`),
    '- 照合済み: 純粋な単位は、JS/TS のファイルを持つ純粋でない単位に依存しない。repo に既にある JS/TS のファイルの import は、上の「外す import」を除いて単位の依存と純粋さに合う']
}
export function renderDesign(L) {
  if (!L.arch) return {}
  const us = unitList(L)
  const contracts = arr(L.arch.contracts).flatMap((c) => ['', `### ${c.id}: ${c.subject}（${c.producer} → ${arr(c.consumers).join(', ')}）`, '', '| 行 id | 値 | 作る側 | 使う単位ごとの扱い |', '|---|---|---|---|',
    ...arr(c.rows).map((r, i) => `| ${c.id}-${i + 1} | ${r.value} | ${r.producer_does} | ${arr(r.handling).map((h) => `${h.unit}: ${h.does}`).join('<br>')} |`)])
  const copies = arr(L.arch.copies)
  const files = {
    [ARCH_KEY]: ['# 方式設計', '', '| 単位 | 種類 | 責務 | 持つファイル | テスト | 依存 | 効く基準・制約 | テストが前提にするもの |', '|---|---|---|---|---|---|---|---|',
      ...us.map((u) => `| ${u.id} ${u.title} | ${u.kind} | ${u.responsibility} | ${u.paths.join('<br>')} | ${u.tests.join('<br>') || '-'} | ${u.depends_on.join(', ') || '-'} | ${u.covers.join(', ')} | ${arr(u.test_uses).join('<br>') || '-'} |`),
      '', '## phase（着地の束）', '', '| phase | 目的 | 依存する phase | 単位 |', '|---|---|---|---|',
      ...landingsOf(L).map((l) => `| ${l.id} | ${l.purpose} | ${l.depends_on.join(', ') || '-'} | ${l.units.join(', ')} |`),
      '', ...altsSection(L),
      '', ...boundariesSection(L.arch.boundaries),
      '', '## 方式設計の照合が保証すること', '', ...C.ARCH_INVARIANTS.map((x) => `- ${x}`),
      '', '## 境界の約束（作る側の値 × 使う単位ごとの扱い）', ...(contracts.length ? contracts : ['', '- なし']),
      '', '## 写し（同じ規則を置く 2 つ以上のファイル）', '', ...(copies.length ? ['| id | 規則 | 正本 | 写し | 一致を照らすテスト |', '|---|---|---|---|---|', ...copies.map((c) => `| ${c.id} | ${c.rule} | ${c.canonical} | ${arr(c.copies).join('<br>')} | ${c.check} |`)] : ['- なし'])].join('\n') + '\n',
  }
  for (const u of us) {
    const acc = (ns) => arr(ns).map((n) => `${u.id}A${n}`).join(', ')
    const section = (head, xs) => (xs.length ? ['', `**${head}**`, '', ...xs] : [])
    files[unitKey(u.id)] = [`# ${u.id}: ${u.title}`, '', `**責務**: ${u.responsibility}`, '', `**持つファイル**: ${u.paths.join(', ')}`, ...(u.tests.length ? ['', `**テスト（実装より先に別の担当が書く）**: ${u.tests.join(', ')}`] : []),
      '', '**仕様**', '', u.spec || '（未設計）', '', '**受け入れ**', '', ...arr(u.acceptance).map((a) => `- ${a.id}: ${a.text}`),
      ...section('振る舞い', arr(u.behaviors).map((b, i) => `- ${u.id}S${i + 1}: ${b.text}（受け入れ: ${acc(b.accepts)}${arr(b.rows).length ? `／境界: ${b.rows.join(', ')}` : ''}）`)),
      ...(arr(u.cases).length ? ['', '**ケース**', '', '| id | 条件 | 期待 | 受け入れ | 分け方 |', '|---|---|---|---|---|', ...u.cases.map((c, i) => `| ${u.id}C${i + 1} | ${c.condition} | ${c.expect} | ${acc(c.accepts) || '-'} | ${arr(c.covers).join(', ') || '-'} |`)] : []),
      ...section('分け方', arr(u.partitions).map((p) => `- ${p.name}: ${arr(p.values).join(' / ')}`)),
      ...section('前提（script が引用を照らし済み）', arr(u.premises).map((p) => `- ${p.claim}（${p.path}: 「${p.quote}」）`)),
      ...section('確かめていない前提', arr(u.unverified).map((x) => `- ${x.claim} → 崩れたとき: ${x.if_broken}`)),
      ...section('決めきらない語を残した箇所', arr(u.allowed_optional).map((x) => `- 「${x.quote}」: ${x.why}`))].join('\n') + '\n'
  }
  return files
}

// 単位 id と、それに依存する下流の単位（推移的依存元）の集合。
export function dependents(L, id) {
  const out = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const u of unitList(L)) {
      if (!out.has(u.id) && arr(u.depends_on).some((d) => out.has(d))) { out.add(u.id); grew = true }
    }
  }
  return [...out]
}

// 差し戻しの要求（arch / 特定単位の spec）を台帳に適用する（max_unit_rounds 超過は human に積む）。
export function applyRework(L, { arch = false, units = [], causes = {} } = {}) {
  const touched = new Set()
  if (arch) {
    L.need_arch = true
    L.arch_rounds = (L.arch_rounds || 0) + 1
    L.arch_causes = arr(causes.arch)
    L.arch_tries = 0
    if (L.arch_rounds > L.config.max_unit_rounds) {
      const hid = `rounds:arch#${L.cycle}`
      if (!L.human.some((h) => h.id === hid)) {
        L.human.push({ id: hid, reason: `方式設計のやり直しが上限（${L.config.max_unit_rounds} 回）を超えた`, text: L.arch_causes.join(' / ') || '方式設計の差し戻し', ...REWORK_LIMIT_ADVICE })
      }
    }
  }
  const direct = new Set(arr(units))
  for (const id of arr(units)) {
    if (!L.units[id]) continue
    for (const dep of dependents(L, id)) {
      L.units[dep].need_design = true
      L.units[dep].tries = 0
      touched.add(dep)
    }
  }
  for (const id of touched) {
    const u = L.units[id]
    u.rounds = (u.rounds || 0) + 1
    u.causes = arr(causes[id]).length ? arr(causes[id]) : [direct.has(id) ? '差し戻しによる再設計' : '上流の単位の設計がやり直しになった']
    if (u.rounds > L.config.max_unit_rounds) {
      const hid = `rounds:${id}#${L.cycle}`
      if (!L.human.some((h) => h.id === hid)) {
        L.human.push({ id: hid, reason: `単位 ${id} の詳細設計のやり直しが上限（${L.config.max_unit_rounds} 回）を超えた`, text: u.causes.join(' / '), ...REWORK_LIMIT_ADVICE })
      }
    }
  }
  L.cycle += 1
  L.stopped = null
  return { arch: !!arch, touched: [...touched] }
}

// コードが積む問い（差し戻しの上限）の推奨。続ける費用と残る欠陥の重さの比べは利用者の判断なので、推奨を作らない。
const REWORK_LIMIT_ADVICE = reworkLimitAdvice('out/design/status.json')

// loom が作った依存と分離のテストの本文か。
export const isMarked = (text) => text.split('\n', 1)[0].includes(BOUNDARY_MARK)

// boundaries の宣言の規則（references/design.md「依存と分離の制約」）。JS/TS のファイルを持つかと依存の閉包は、照合の規則（boundaryRulesOf）から読む。
// marked は、repo に既にある、loom が作ったテストの path。
function boundariesProblems(rep, marked) {
  const units = rep.units
  const { test, pure, reason, removes } = rep.boundaries
  const { files } = boundaryRulesOf(rep)
  const scripts = Object.keys(files)
  const ownerOf = (f) => units.find((u) => u.kind === 'code' && u.paths.includes(f)).id
  const p = []
  if (new Set(pure).size !== pure.length) p.push('boundaries.pure に同じ単位が重複している')
  for (const id of new Set(pure)) {
    const mine = scripts.filter((f) => ownerOf(f) === id)
    if (!mine.length) { p.push(`boundaries.pure の ${id} は、JS/TS のファイルを持つ code の単位でない`); continue }
    for (const d of new Set(mine.flatMap((f) => files[f].allow).filter((f) => !files[f].pure).map(ownerOf))) p.push(`${id} は pure なのに、pure でない単位 ${d} に（推移的に）依存している`)
  }
  if (!pure.length && !C.isStr(reason)) p.push('boundaries.pure が空なのに reason（純粋な単位が無い理由）が空')
  for (const x of removes) {
    if (!C.isStr(x.to)) p.push(`boundaries.removes の to が空: ${JSON.stringify(x)}`)
    if (!scripts.includes(x.from)) p.push(`boundaries.removes の from が、今の設計の code の単位の JS/TS のファイルでない: ${x.from}`)
  }
  const owners = new Set(scripts.map(ownerOf)).size
  if (!owners || (owners === 1 && !pure.length && !marked.length)) {
    if (test) p.push(`${owners ? 'JS/TS のファイルを持つ code の単位が 1 つだけで、pure の単位も loom が作った既存のテストも無い' : 'JS/TS のファイルを持つ code の単位が無い'}ので、boundaries.test は空にする: ${test}`)
    return p
  }
  if (!isRel(test) || !test.endsWith('.mjs')) p.push(`boundaries.test が repo からの相対の .mjs の path でない: ${test || '（空）'}`)
  // node --test は path を glob と読み、当たるファイルが無くても 0 で終わる。
  if (/[*?[\]{}()!]/.test(test)) p.push(`boundaries.test に glob の記号（* ? [ ] { } ( ) !）を使えない: ${test}`)
  for (const f of marked) if (f !== test) p.push(`loom が作ったテストが既に ${f} にある。1 つに保つため、boundaries.test をその path にする（使わないなら人がそのファイルを消す）`)
  for (const u of units) if ([...u.paths, ...u.tests, ...u.test_uses].includes(test)) p.push(`boundaries.test が ${u.id} の paths・tests・test_uses と重なる: ${test}`)
  return p
}

// repo に既にあるファイルの import を、前に作ったテストから引き継いだ後の規則に照らす。引き継げなければ、その理由と、今の設計の規則だけの違反を返す。
function existingImportProblems(rep, { readText, isDir }) {
  const { test, removes } = rep.boundaries
  const p = []
  const exists = (f) => readText(f) !== null
  const mine = boundaryRulesOf(rep)
  let { files } = mine
  if (isRel(test) && isDir(test)) p.push(`boundaries.test の path に既にディレクトリがある: ${test}`)
  else if (isRel(test)) {
    const prev = readText(test)
    if (prev !== null && !isMarked(prev)) p.push(`boundaries.test の path に、loom が作ったのではないファイルが既にある。まだファイルの無い path にする: ${test}`)
    else try { ({ files } = mergeBoundaryRules(prev, mine, exists)) } catch (e) {
      if (!(e instanceof LedgerError)) throw e
      p.push(`${test}: ${e.message}`)
    }
  }
  const check = (only) => boundaryProblems(files, readText, { only: only.filter(exists), except: removes })
  p.push(...check(Object.keys(mine.files)).map((x) => `既にある import が設計に反する（残すなら depends_on か pure を直し、依存が循環するなら単位をまとめる。この変更で外すなら boundaries.removes に挙げる）: ${x}`))
  p.push(...check(Object.keys(files).filter((f) => !Object.hasOwn(mine.files, f))).map((x) => `${test} に残る前の設計の規則に反している（相手が今の設計のファイルで、I/O を持たないなら、その単位を分けて pure に挙げる。ほかは、人がそのファイルの RULES を直すか import を直す）: ${x}`))
  return p
}

const IMPORT_SCHEMA = { type: 'object', properties: { units: C.ARCH_SCHEMA.properties.units, boundaries: C.ARCH_SCHEMA.properties.boundaries }, required: ['units', 'boundaries'] }

// 方式設計の照合の入口: 単位とファイルの割り当ての共通の規則と、方式設計だけの規則を合わせる。
export const archProblems = (rep, ctx) => C.checkArch(rep, ctx, unitFileProblems(rep && rep.units, { coverIds: ctx.coverIds, invariants: ctx.invariantIds, repros: ctx.reproIds }))

export function submitArch(L, rep, { coverIds, inputs, readText, isDir, markedTests = () => [], invariantIds = [], reproIds = [], testDesign = null }) {
  const sp = C.shapeProblems(rep, C.ARCH_SCHEMA)
  // ほかの欄の形が違っても、単位と boundaries を読めれば import の照合の結果も返す。
  if (sp.length) return C.shapeProblems(rep, IMPORT_SCHEMA).length ? sp : [...sp, ...existingImportProblems(rep, { readText, isDir })]
  const { test } = rep.boundaries
  const here = isRel(test) ? readText(test) : null
  const marked = [...new Set([...markedTests(), ...(here !== null && isMarked(here) ? [test] : [])])]
  const p = [
    ...archProblems(rep, { coverIds, inputs, invariantIds, reproIds, uncertainty: [...UNCERTAINTY], testsGiven: !!testDesign }),
    ...boundariesProblems(rep, marked),
    ...existingImportProblems(rep, { readText, isDir }),
    ...assignTests(rep.units, testDesign).problems,
  ]
  if (p.length) return p
  for (const u of rep.units) {
    for (const f of [...u.paths, ...u.tests]) if (isDir(f)) p.push(`${u.id}: repo 上に既にディレクトリがある: ${f}`)
  }
  for (const r of rep.inputs_read) {
    const t = readText(r.path)
    if (t === null) { p.push(`入力が読めない: ${r.path}`); continue }
    for (const q of r.quotes) {
      const e = C.quoteProblem(q, t)
      if (e) p.push(`${r.path}: ${e}`)
    }
  }
  if (p.length) return p

  // 利用者や実験が答えた問いを出し直さない（答えを新しい実験が上書きするのを防ぐ）。文面の一致だけを見る（限界は loom.md）。
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim()
  const answeredTexts = new Set(arr(L.answers).map((a) => arr(L.human).find((h) => h.id === a.target)).filter(Boolean).map((h) => norm(h.text)))
  for (const q of rep.questions) if (answeredTexts.has(norm(q.question))) p.push(`質問 ${q.id}: 答え済みの問いを出し直さない（答えは入力の answers にある）: ${q.question}`)
  // 価値判断の問いの推奨の 4 欄（#379）。台帳を変える前に照らし、通らない提出は落とす。
  const advices = new Map()
  for (const q of rep.questions) {
    if (q.kind === 'experiment') continue
    const ra = roleAdvice(q, q.options)
    if (ra.problems.length) p.push(`質問 ${q.id}: ${ra.problems.join(' / ')}`)
    else advices.set(q.id, ra.advice)
  }
  if (p.length) return p

  const nextIds = new Set(rep.units.map((u) => u.id))
  for (const old of unitList(L)) {
    if (!nextIds.has(old.id)) {
      addEvent(L, { stage: 'arch', kind: 'unit_removed', text: `方式設計で単位 ${old.id} が消えた`, unit: old.id })
      delete L.units[old.id]
    }
  }
  for (const u of rep.units) {
    const prev = L.units[u.id]
    L.units[u.id] = {
      ...(prev || { spec: '', acceptance: [], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [], design_hash: null, rounds: 0, causes: [], tries: 0 }),
      ...unitFields(u),
      // 並びだけに使い、unitFields・design_hash・契約の version に入れない（付け替えでテストと実装を古いと判じさせない）。
      uncertainty: u.uncertainty,
      uncertain_about: u.uncertain_about,
      need_design: true,
      tries: 0,
    }
  }
  for (const r of rep.inputs_not_read) {
    addEvent(L, { stage: 'arch', kind: 'input_not_read', text: `入力を読まなかった: ${r.path}（${r.reason}）`, ref: r.path })
  }
  for (const q of rep.questions) {
    const qid = `${q.id}#${L.cycle}`
    if (L.human.some((h) => h.id === qid)) continue
    if (q.kind === 'experiment') {
      L.human.push({ id: qid, reason: q.why_by_run, text: q.question, kind: 'experiment', observation: q.observation, outcomes: q.outcomes, options: q.options, ...noAdvice('動かして決める問いで、利用者に返す問いではない（実験の結果が答える）', 'out/design/status.json の experiments') })
      continue
    }
    L.human.push({ id: qid, reason: q.why_value_judgment, text: q.question, kind: 'value', ...advices.get(q.id) })
  }
  L.arch = {
    alternatives: rep.alternatives,
    contracts: rep.contracts,
    copies: rep.copies,
    boundaries: { test: rep.boundaries.test, pure: rep.boundaries.pure, reason: rep.boundaries.reason, removes: rep.boundaries.removes.map(({ from, to }) => ({ from, to })) },
    landings: rep.landings,
    inputs_read: rep.inputs_read,
    inputs_not_read: rep.inputs_not_read,
    questions: rep.questions,
  }
  L.need_arch = false
  L.arch_tries = 0
  return []
}

export function submitSpec(L, unitId, rep, { readable, readText }) {
  const u = L.units[unitId]
  if (!u) return [`存在しない単位: ${unitId}`]
  if (!u.need_design) return [`単位 ${unitId} は設計済み`]
  const sp = C.shapeProblems(rep, C.SPEC_SCHEMA)
  if (sp.length) return sp
  const p = C.checkSpec(rep, u, { rowIds: rowIdsOf(L, u.id), readable, casesInTest: specMode(L) })
  if (p.length) return p
  for (const pr of rep.premises) {
    const t = readText(pr.path)
    if (t === null) { p.push(`前提のファイルが読めない: ${pr.path}`); continue }
    const e = C.quoteProblem(pr.quote, t)
    if (e) p.push(`前提 ${pr.path}: ${e}`)
  }
  if (p.length) return p

  u.spec = rep.spec
  u.acceptance = rep.acceptance.map((text, i) => ({ id: `${u.id}A${i + 1}`, text }))
  u.behaviors = rep.behaviors
  u.partitions = rep.partitions
  u.cases = rep.cases
  u.premises = rep.premises
  u.unverified = rep.unverified
  u.allowed_optional = rep.allowed_optional
  u.need_design = false
  u.tries = 0
  u.design_hash = designHash(u, L)
  return []
}

export const openHuman = (L) => {
  const answered = new Set(arr(L.answers).map((a) => a.target))
  return arr(L.human).filter((h) => !answered.has(h.id))
}

// 決まらなかった実験の問いは利用者へ返る。提出時の「利用者に返さない」の理由を、事実に合う推奨なしへ替える（#379）。
const undecide = (h, why) => { h.undecided = true; Object.assign(h, noAdvice(`実験で決まらなかった。${why}`, 'out/verify/experiments.json の結果と out/design/status.json の問い')) }
// 実験で決まる問い（#330）: 答えも undecided も無い experiment の項、答えが experiment の項。
const isOpenExperiment = (h, answered) => h.kind === 'experiment' && !h.undecided && !answered.has(h.id)
export function experimentsOf(L) {
  const answered = new Set(arr(L.answers).map((a) => a.target))
  return arr(L.human).filter((h) => isOpenExperiment(h, answered)).map((h) => ({ id: h.id, question: h.text, observation: h.observation, outcomes: h.outcomes }))
}
export function experimentAnswersOf(L) {
  return arr(L.answers).filter((a) => a.by === 'experiment').map((a) => {
    const h = arr(L.human).find((x) => x.id === a.target)
    return { id: a.target, question: h ? h.text : '', answer: a.text, observed: a.observed, evidence: a.evidence }
  })
}

// verify の結果（out/verify/experiments.json の results）を台帳へ入れる。形は ledger の契約が照らし済みで、ここは台帳との突き合わせ。
// 返り値: { applied: [{ id, option }], undecided: [id], skipped: [id], rejected: [{ id, reason }] }。rejected は答えにできず undecided と同じに扱う結果。skipped は台帳に無い・実験の問いでない id と、入れ直しで閉じた入れ直しで閉じた前の周の問い（結果は verify の契約に残り続けるので飛ばす）。
export function applyExperimentResults(L, results) {
  const out = { applied: [], undecided: [], skipped: [], rejected: [] }
  const answered = new Set(arr(L.answers).map((a) => a.target))
  for (const r of arr(results)) {
    const h = arr(L.human).find((x) => x.id === r.id)
    if (!h && arr(L.closed_human).includes(r.id)) { out.skipped.push(r.id); continue }
    if (!h || h.kind !== 'experiment') { out.skipped.push(r.id); continue } // 台帳に無い・実験の問いでない id は答えにしない（飛ばす）
    if (answered.has(r.id) || h.undecided) continue
    if (r.status === 'undecided') { undecide(h, `動かす役が決まらないと返した（${String(r.summary || '理由の記載なし').slice(0, 200)}）`); out.undecided.push(r.id); continue }
    // 答えにできない結果（選択肢が登録外・証拠が無い）は undecided と同じく利用者へ返す。全体を拒むと、loom が同じ結果で呼び直し続けて進まない。
    if (!arr(h.options).includes(r.option)) { undecide(h, `結果の選択肢（${r.option}）が登録済みの選択肢にない`); out.undecided.push(r.id); out.rejected.push({ id: r.id, reason: `option が登録済みの選択肢でない: ${r.option}` }); continue }
    if (!arr(r.evidence).length) { undecide(h, '結果に証拠が付いていない'); out.undecided.push(r.id); out.rejected.push({ id: r.id, reason: '証拠が無い' }); continue }
    out.applied.push({ id: r.id, option: r.option })
    L.answers.push({ target: r.id, kind: 'answer', text: r.option, by: 'experiment', observed: r.observed, evidence: r.evidence })
    answered.add(r.id)
  }
  return out
}

export function questionsOf(L) {
  const qs = openHuman(L).map((h) => ({ id: h.id, text: `${h.text}（${h.reason}）`, ...adviceOf(h) }))
  const attempts = (what) => attemptsAdvice(what, 'out/design/status.json')
  if (L.need_arch && (L.arch_tries || 0) >= MAX_ATTEMPTS) {
    qs.push({ id: 'attempts:arch', text: '方式設計が試行上限に達した。answer で方針を補足して再開する', ...attempts('方針') })
  }
  for (const u of unitList(L)) {
    if (u.need_design && (u.tries || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${u.id}`, text: `単位 ${u.id} の詳細設計が試行上限に達した。answer で補足して再開する`, ...attempts('単位の受け持ち') })
    }
  }
  return qs
}

// 完了の条件: 割り当てが今のテストの契約と合う。提出の後にテストの設計が変わることがあるので、完了の時にも照らす。
// blocked で止めず、方式設計のやり直しにする（やり直しの上限の問いもここを通る）。
export function redoStaleAssignment(L, testDesign) {
  const { problems } = assignTests(unitList(L), testDesign)
  if (!problems.length) return false
  applyRework(L, { arch: true, causes: { arch: problems } })
  addEvent(L, { stage: 'rework', kind: 'rework_requested', text: `今のテストの契約と割り当てが合わない: ${problems.join(' / ')}` })
  return true
}

export function decide(L) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const hs = openHuman(L)
  if (hs.length) return { stop: 'needs_input', reasons: ['方式設計の質問または設計やり直し上限への判断が要る'], questions: questionsOf(L) }

  if (L.need_arch) {
    if ((L.arch_tries || 0) >= MAX_ATTEMPTS) return { stop: 'needs_input', reasons: ['方式設計の提出が試行上限まで照合に落ちた'], questions: questionsOf(L) }
    return { step: 'arch' }
  }

  const need = unitList(L).filter((u) => u.need_design)
  const stuck = need.filter((u) => (u.tries || 0) >= MAX_ATTEMPTS)
  if (stuck.length) {
    return {
      stop: 'needs_input',
      reasons: ['詳細設計の提出が試行上限まで照合に落ちた単位がある'],
      questions: questionsOf(L),
    }
  }
  if (need.length) return { step: 'spec' }

  return { stop: 'complete', reasons: ['方式設計と全単位の詳細設計が完了した'] }
}

// DESIGN_SCHEMA 契約の組み立て。files は ledger の attach が返した添付の { name, hash }（references/design.md「設計の写し」）。
// arch_file と units[].file は out/design/ からの添付の名前。renderDesign の鍵（ARCH_KEY・unitKey）を attachedDoc で添付の名前にする、の 1 つの規則で作る。
export const ARCH_DOC = attachedDoc(ARCH_KEY)
export const unitDoc = (id) => attachedDoc(unitKey(id))
export function designContractOf(L, files) {
  const us = unitList(L)
  const contracts = arr(L.arch && L.arch.contracts).map((c) => ({
    id: c.id,
    subject: c.subject,
    producer: c.producer,
    consumers: [...arr(c.consumers)],
    rows: arr(c.rows).map((r, i) => ({
      id: `${c.id}-${i + 1}`,
      value: r.value,
      producer_does: r.producer_does,
      handling: arr(r.handling).map((h) => ({ unit: h.unit, does: h.does })),
    })),
  }))
  const copies = arr(L.arch && L.arch.copies).map((c) => ({
    id: c.id, rule: c.rule, canonical: c.canonical, copies: [...arr(c.copies)], check: c.check,
  }))
  const units = us.map((u) => ({
    ...unitFields(u),
    uncertainty: u.uncertainty,
    uncertain_about: u.uncertain_about || '',
    design_hash: u.design_hash || designHash(u, L),
    file: unitDoc(u.id),
    rounds: u.rounds || 0,
  }))
  // phase の束ね方と不確かさは version に入れない（付け替えだけの変更で test・implement を古いと判じさせない）。
  const versioned = units.map(({ uncertainty, uncertain_about, ...rest }) => rest)
  const version = sha(canon({ goal_version: L.goal.version, units: versioned, contracts, copies, boundaries: L.arch.boundaries })).slice(0, 16)
  const landings = landingsOf(L)
  return {
    schema: 1,
    goal_version: L.goal.version,
    version,
    link_pattern: C.LINK_PATTERN,
    arch_file: ARCH_DOC,
    files,
    units,
    contracts,
    copies,
    boundaries: L.arch.boundaries,
    landings,
    landings_version: sha(canon(landings)).slice(0, 16),
  }
}

export function statusOf(L) {
  const unseen = [
    ...(L.need_arch ? [{ what: 'arch', why: '方式設計が未完了' }] : []),
    ...unitList(L).filter((u) => u.need_design).map((u) => ({ what: u.id, why: '詳細設計が未完了' })),
  ]
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: questionsOf(L),
    experiments: experimentsOf(L),
    experiment_answers: experimentAnswersOf(L),
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (!isObj(L.goal) || !C.isStr(L.goal.version)) p.push('goal が不正')
  if (!C.isStr(L.repo)) p.push('repo が空')
  if (L.arch !== null) {
    if (!isObj(L.arch)) p.push('arch が object でない')
    else {
      if (!Array.isArray(L.arch.contracts)) p.push('arch.contracts が配列でない')
      if (!Array.isArray(L.arch.copies)) p.push('arch.copies が配列でない')
      if (!Array.isArray(L.arch.landings)) p.push('arch.landings が配列でない')
      if (!isObj(L.arch.boundaries) || !Array.isArray(L.arch.boundaries.pure)) p.push('arch.boundaries が object でないか pure が配列でない')
      if (!isObj(L.arch.alternatives) || !Array.isArray(L.arch.alternatives.options)) p.push('arch.alternatives が object でないか options が配列でない')
    }
  }
  if (L.arch_tries === undefined || !Number.isInteger(L.arch_tries)) p.push('arch_tries が整数でない')
  if (!isObj(L.units)) p.push('units が object でない')
  for (const k of ['inputs', 'targets', 'human', 'answers']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (L.spec_ids !== undefined && !Array.isArray(L.spec_ids)) p.push('spec_ids が配列でない')
  if (!isObj(L.roles) || !['architect', 'unit_designer'].every((r) => isObj(L.roles[r]))) p.push('roles に architect・unit_designer が揃っていない')
  return p
}

// 機械検査 design_spec（loom-playbook「実装の設計」: 仕様の全ての ID を単位が受け持つこと）の指摘。設計の契約の units だけを読む。
// 返り値は loom の --findings-file にそのまま渡せる形（id は F<n>、層は design）。
export function designSpecFindings(design, specIds) {
  const units = arr(design && design.units)
  const known = new Set(specIds.map((x) => x.id))
  const out = []
  const push = (claim, at) => out.push({ id: `F${out.length + 1}`, layer: 'design', severity: 'block', claim, path: at ? at.path : null, quote: at ? at.quote : '' })
  for (const s of specIds) if (!units.some((u) => arr(u.covers).includes(s.id))) push(`仕様の ID ${s.id} を受け持つ単位が無い`, s)
  for (const u of units) for (const c of arr(u.covers)) {
    if (!known.has(c) && /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+$/.test(c)) push(`${u.id} の covers の ${c} が仕様に無い`, null)
  }
  return out
}
