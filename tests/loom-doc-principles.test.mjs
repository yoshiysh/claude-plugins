// `plugins/loom/references/doc-principles/` の原則の集合・front matter・参照。設計: docs/design/prd-spec-split.md の「原則の単位」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  PRINCIPLE_KEYS, READER_VOCABULARY, checkFrontMatter, parseFrontMatter, listPrinciples,
} from '../.agents/skills/loom/scripts/doc-principles.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const PRINCIPLES = path.join(ROOT, 'plugins', 'loom', 'references', 'doc-principles')

// 原則の名前 → 読む役（設計の「原則の単位」の表）。
const READERS = {
  'doc-kinds': ['triage', 'flow', 'settle', 'draft', 'audit:implementer', 'audit:cross-doc', 'audit:grounding'],
  'fixed-premises': ['triage', 'flow'],
  'doc-structure': ['draft'],
  'doc-split': ['triage'],
  'req-writing': ['draft', 'audit:implementer'],
  'io-example': ['draft'],
  'trace-ids': ['draft', 'audit:cross-doc'],
  'domain-check': ['flow', 'settle'],
  'question-policy': ['triage', 'settle'],
  'citation': ['settle', 'draft', 'audit:grounding'],
}

test('doc-principles の集合は設計の 10 つと一致する（余分も欠けも無い）', () => {
  assert.ok(existsSync(PRINCIPLES), 'plugins/loom/references/doc-principles/ が存在する')
  const names = readdirSync(PRINCIPLES).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort()
  assert.deepEqual(names, Object.keys(READERS).sort())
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
  for (const [name, readers] of Object.entries(READERS)) {
    assert.deepEqual(byName.get(name)?.readers, readers, `${name} の readers`)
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

test('原則の中の `doc-principles/<名前>.md` の参照は集合の中で解け、消した prd-spec のファイルを指さない', () => {
  const names = new Set(Object.keys(READERS).map((n) => `${n}.md`))
  for (const name of Object.keys(READERS)) {
    const text = readFileSync(path.join(PRINCIPLES, `${name}.md`), 'utf8')
    for (const gone of ['schemas/', 'doc_check', '[SKILL_DIR]', 'prd-spec', 'workflow-io', 'role-map.md']) assert.ok(!text.includes(gone), `${name} に ${gone} が残っている`)
    for (const m of text.matchAll(/doc-principles\/([A-Za-z0-9_.-]+\.md)/g)) {
      assert.ok(names.has(m[1]), `${name} の参照 doc-principles/${m[1]} が集合の中で解けない`)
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
