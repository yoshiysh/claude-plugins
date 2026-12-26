// prd-spec 分割 S2（#355）: `plugins/loom/references/doc-principles/` の原則の front matter と、旧 `prd-spec/references/` との複製の忠実さ。
// 設計: docs/design/prd-spec-split.md の「原則の単位」。旧 references は S12 まで残すので、移動でなく複製を検査する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  PRINCIPLE_KEYS, READER_VOCABULARY, checkFrontMatter, parseFrontMatter, listPrinciples,
} from '../.agents/skills/loom/scripts/doc-principles.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const PRINCIPLES = path.join(ROOT, 'plugins', 'loom', 'references', 'doc-principles')
const OLD_REFS = path.join(ROOT, 'plugins', 'loom', 'skills', 'prd-spec', 'references')

// 旧 14 ファイルの行き先（設計の「原則の単位」の表）。S2 で複製するのは原則の 10 つだけ。
const COPIED = {
  'prd-and-spec.md': { to: 'doc-kinds', readers: ['triage', 'flow', 'settle', 'draft', 'audit:implementer', 'audit:cross-doc', 'audit:grounding'] },
  'fixed-premises.md': { to: 'fixed-premises', readers: ['triage', 'flow'] },
  'document-structure.md': { to: 'doc-structure', readers: ['draft'] },
  'document-splitting.md': { to: 'doc-split', readers: ['triage'] },
  'requirement-writing-rules.md': { to: 'req-writing', readers: ['draft', 'audit:implementer'] },
  'io-example.md': { to: 'io-example', readers: ['draft'] },
  'traceability.md': { to: 'trace-ids', readers: ['draft', 'audit:cross-doc'] },
  'domain-analysis.md': { to: 'domain-check', readers: ['flow', 'settle'] },
  'question-policy.md': { to: 'question-policy', readers: ['triage', 'settle'] },
  'citation-policy.md': { to: 'citation', readers: ['settle', 'draft', 'audit:grounding'] },
}
// 原則でない 4 つ。行き先のスキル・playbook が未作成なので S2 では置かず、担当の S だけを固定する。
const DEFERRED = {
  'permissions.md': 'S9',
  'telemetry.md': 'S10',
  'workflow-io.md': 'S3',
  'quality-checklist.md': 'S12',
}

const renameOld = (text) => {
  let out = text
  for (const [oldName, { to }] of Object.entries(COPIED)) {
    out = out.split(`references/${oldName}`).join(`doc-principles/${to}.md`)
    out = out.split(oldName).join(`${to}.md`)
  }
  return out
}

// 複製のあとで足した部分。名前の置き換えのあとの本文から、この 9 つを除けば旧と一致する。
// 節の追加は見出しから次の見出しの前まで、文の途中と表の行の追加は足した文字列だけを、[足した部分, 旧の文字列] で 1 つずつ戻す。
const ADDITIONS = {
  'doc-structure': [
    [/\n### 外の事情で変わる結果と上限[\s\S]*?(?=\n## 2\.6 )/, ''],
    [/\n### どの遷移の後でも成り立つこと（不変条件）[\s\S]*?(?=\n### なぜ表にするか)/, ''],
    // 固定した場合の行の例外（3 つ。req-writing に 2 つ）。
    ['当たらない例外である。例外はほかに §4「固定した場合の行」だけがある）', '当たらない唯一の例外である）'],
    ['| 固定した場合の行（下記） | 「C-1: 鍵が無ければ → 拒む（根拠 RS-1）」 |\n', ''],
    [/\n### 固定した場合の行\n[\s\S]*?(?=\n### 決まっていないことは保持規則として書く\n)/, ''],
  ],
  'doc-kinds': [[/\n## 節ごとの読む役[\s\S]*?(?=\n## 1\. )/, '']],
  'req-writing': [
    [/\n- \*\*冗長な記述の見分け\*\*[\s\S]*?(?=\n- \*\*|\n\n## )/, ''],
    ['例外は固定した場合の行だけである（`doc-structure.md` §4）。', ''],
    ['本文に置いてよいものの一覧と、固定した場合の行の例外は', '本文に置いてよいものの一覧は'],
  ],
}
const stripAdditions = (name, text) => (ADDITIONS[name] || []).reduce((out, [added, old]) => out.replace(added, old), text)

test('旧 references の 14 ファイルは、複製か担当の S のどちらかに全て振られている', () => {
  const old = readdirSync(OLD_REFS).filter((f) => f.endsWith('.md')).sort()
  assert.deepEqual(old, [...Object.keys(COPIED), ...Object.keys(DEFERRED)].sort())
})

test('doc-principles の集合は設計の 10 つと一致する（余分も欠けも無い）', () => {
  assert.ok(existsSync(PRINCIPLES), 'plugins/loom/references/doc-principles/ が存在する')
  const names = readdirSync(PRINCIPLES).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort()
  assert.deepEqual(names, Object.values(COPIED).map((c) => c.to).sort())
  assert.deepEqual(readdirSync(PRINCIPLES).filter((f) => !f.endsWith('.md')), [], 'md 以外のファイルを置かない')
})

test('front matter は use_when（1 行）と readers（閉じた語彙の空でない列）だけを持つ', () => {
  assert.deepEqual(PRINCIPLE_KEYS, ['use_when', 'readers'])
  for (const p of listPrinciples(PRINCIPLES)) {
    assert.deepEqual(p.problems, [], `${p.name}: ${p.problems.join(' / ')}`)
  }
})

test('各原則の読む役は設計の表と同じ', () => {
  const byName = new Map(listPrinciples(PRINCIPLES).map((p) => [p.name, p]))
  for (const { to, readers } of Object.values(COPIED)) {
    assert.deepEqual(byName.get(to)?.readers, readers, `${to} の readers`)
  }
})

test('SKILL.md と誤認される name・description を front matter に置かない', () => {
  for (const key of ['name', 'description', 'disable-model-invocation']) {
    const probs = checkFrontMatter(`---\nuse_when: x\nreaders: [draft]\n${key}: y\n---\n本文\n`)
    assert.ok(probs.some((m) => m.includes(key)), `${key} を拒む`)
  }
})

test('front matter の検査は、欠け・形の誤り・語彙の外を 1 件ずつ拒む', () => {
  const bad = {
    'front matter が無い': '本文だけ\n',
    'use_when が無い': '---\nreaders: [draft]\n---\n本文\n',
    'use_when が空': '---\nuse_when:\nreaders: [draft]\n---\n本文\n',
    'use_when が複数行': '---\nuse_when: a\n  b\nreaders: [draft]\n---\n本文\n',
    'readers が無い': '---\nuse_when: x\n---\n本文\n',
    'readers が空': '---\nuse_when: x\nreaders: []\n---\n本文\n',
    'readers が語彙の外': '---\nuse_when: x\nreaders: [writer]\n---\n本文\n',
    'readers が重複': '---\nuse_when: x\nreaders: [draft, draft]\n---\n本文\n',
    '本文が空': '---\nuse_when: x\nreaders: [draft]\n---\n',
    '未知のキー': '---\nuse_when: x\nreaders: [draft]\nextra: 1\n---\n本文\n',
    'キーの重複': '---\nuse_when: x\nuse_when: y\nreaders: [draft]\n---\n本文\n',
  }
  for (const [label, text] of Object.entries(bad)) {
    assert.ok(checkFrontMatter(text).length > 0, `${label} を拒む`)
  }
  assert.deepEqual(checkFrontMatter('---\nuse_when: 要求の線を引くとき\nreaders: [triage, audit:implementer]\n---\n本文\n'), [])
  assert.ok(READER_VOCABULARY.includes('audit:cross-doc'))
  assert.deepEqual(parseFrontMatter('---\nuse_when: a\nreaders: [x, y]\n---\nB\n').data, { use_when: 'a', readers: ['x', 'y'] })
})

test('複製の本文は旧と同じ（名前の置き換えと、足した 9 か所を除く）', () => {
  for (const [oldFile, { to }] of Object.entries(COPIED)) {
    const oldBody = renameOld(readFileSync(path.join(OLD_REFS, oldFile), 'utf8'))
    const raw = readFileSync(path.join(PRINCIPLES, `${to}.md`), 'utf8')
    const body = stripAdditions(to, parseFrontMatter(raw).body)
    assert.equal(body.replace(/^\n+/, ''), oldBody, `${to} の本文が旧 ${oldFile} と違う`)
  }
})

test('複製の中の `doc-principles/<名前>.md` の参照は、複製の集合の中で解ける（旧名・存在しない原則を残さない）', () => {
  const names = new Set(Object.values(COPIED).map((c) => `${c.to}.md`))
  const oldNames = Object.entries(COPIED).filter(([o, c]) => o !== `${c.to}.md`).map(([o]) => o)
  for (const { to } of Object.values(COPIED)) {
    const text = readFileSync(path.join(PRINCIPLES, `${to}.md`), 'utf8')
    for (const o of oldNames) assert.ok(!text.includes(o), `${to} に旧名 ${o} が残っている`)
    for (const m of text.matchAll(/doc-principles\/([A-Za-z0-9_.-]+\.md)/g)) {
      assert.ok(names.has(m[1]), `${to} の参照 doc-principles/${m[1]} が集合の中で解けない`)
    }
  }
})

test('doc-kinds は節の読み手の表を持ち、req-writing は #12 の較正の知見を持つ', () => {
  const kinds = readFileSync(path.join(PRINCIPLES, 'doc-kinds.md'), 'utf8')
  assert.match(kinds, /## 節ごとの読む役/)
  for (const sec of ['§4', '§5', '§7', '§10', '§11.1', '§11.4', '§11.7']) {
    assert.ok(kinds.split('## 節ごとの読む役')[1].split('\n## 1. ')[0].includes(sec), `節の表に ${sec} がある`)
  }
  const req = readFileSync(path.join(PRINCIPLES, 'req-writing.md'), 'utf8')
  assert.match(req, /冗長な記述の見分け/)
  assert.match(req, /89%/)
  assert.ok(!req.includes('check_unlinked_prose'), '消える script を名指ししない')
})
