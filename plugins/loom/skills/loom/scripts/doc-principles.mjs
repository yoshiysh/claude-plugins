// 文書の原則（plugins/loom/references/doc-principles/<名前>.md）の front matter の読み取りと検査。
// 原則は SKILL.md を持たない 1 ファイル 1 原則のファイルで、役の起動プロンプトが名前を挙げたときだけ読まれる。
// 索引（名前・1 行の用途・読む役の表）はこの読み取りから組む（組む側は mode `author` の追加で足す）。
// import は node: の組み込みだけにする（loom の scripts は ledger 以外の repo 内のモジュールを import しない）。
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

// SKILL.md の frontmatter（name・description・disable-model-invocation）と同じキーを置かない。
// 置くと原則がスキルに見え、description の競合や自動の起動の経路に載る。
export const PRINCIPLE_KEYS = ['use_when', 'readers']

// 読む役。audit の観点は implementer・cross-doc・grounding のどれかを `audit:` で付ける。
export const READER_VOCABULARY = [
  'triage', 'flow', 'settle', 'draft', 'audit:implementer', 'audit:cross-doc', 'audit:grounding',
]

export const DEFAULT_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'references', 'doc-principles')

// front matter は `---` で囲んだ `key: value` の行だけ。value は 1 行の文字列か `[a, b]` の列。
// 続き行（先頭が空白の行）・入れ子・引用符は持たない（持つと索引の 1 行の用途が崩れる）。
export function parseFrontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(String(text))
  if (!m) return { data: null, body: String(text), problems: ['先頭に --- で囲んだ front matter が無い'] }
  const problems = []
  const data = {}
  for (const line of m[1].split('\n')) {
    if (/^\s/.test(line)) { problems.push(`続き行は持てない（use_when は 1 行）: ${line.trim()}`); continue }
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (!kv) { problems.push(`key: value の形でない行: ${line}`); continue }
    const [, key, raw] = kv
    if (Object.hasOwn(data, key)) { problems.push(`キー ${key} が重複している`); continue }
    const list = /^\[(.*)\]$/.exec(raw.trim())
    data[key] = list ? list[1].split(',').map((s) => s.trim()).filter(Boolean) : raw.trim()
  }
  return { data, body: m[2], problems }
}

// 問題の一覧を返す（空なら合格）。
export function checkFrontMatter(text) {
  const { data, body, problems: parseProblems } = parseFrontMatter(text)
  if (!data) return parseProblems
  const problems = [...parseProblems]
  for (const key of Object.keys(data)) {
    if (!PRINCIPLE_KEYS.includes(key)) problems.push(`未知のキー ${key}（使えるのは ${PRINCIPLE_KEYS.join('・')} だけ。name・description を置くと SKILL.md と誤認される）`)
  }
  if (typeof data.use_when !== 'string' || data.use_when === '') problems.push('use_when が無いか空（いつ使うかを 1 行で書く）')
  if (!Array.isArray(data.readers)) problems.push('readers が無いか列でない（[a, b] の形）')
  else if (data.readers.length === 0) problems.push('readers が空（読む役を 1 つ以上）')
  else {
    const seen = new Set()
    for (const r of data.readers) {
      if (!READER_VOCABULARY.includes(r)) problems.push(`readers の ${r} は語彙の外（${READER_VOCABULARY.join('・')}）`)
      if (seen.has(r)) problems.push(`readers の ${r} が重複している`)
      seen.add(r)
    }
  }
  if (body.trim() === '') problems.push('本文が空')
  return problems
}

// ディレクトリの全原則を読み、名前・用途・読む役・問題を返す。
export function listPrinciples(dir = DEFAULT_DIR) {
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const text = readFileSync(path.join(dir, f), 'utf8')
    const { data } = parseFrontMatter(text)
    return { name: f.replace(/\.md$/, ''), use_when: data?.use_when, readers: data?.readers, problems: checkFrontMatter(text) }
  })
}
