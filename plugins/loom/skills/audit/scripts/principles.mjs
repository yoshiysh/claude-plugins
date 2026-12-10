// audit の観点の種になる原則（plugins/loom/references/audit-principles/<名前>.md）の読み取りと索引（references/design.md「原則の索引と観点の種（#333）」）。
// 原則は 1 原則 1 ファイル。名前は拡張子を除いたファイル名で、先頭の front matter は `use_when`（いつ使うかの 1 行）だけを持つ。
// 原則の名前の一覧はコードにもテストにも書かない。置いたファイルが索引に出る。
// import は node: の組み込みだけにする（INV-1。兄弟のスキルと ledger の api.mjs 以外を読まない）。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export const PRINCIPLE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const PRINCIPLE_KEYS = ['use_when']
export const USE_WHEN_MAX = 120 // 索引の 1 行。文脈に毎回載るので短く保つ
export const BODY_MAX = 6000 // 1 原則の本文の上限（字）。1 回の読みが文脈を食い潰さない大きさ
// テストが置き場を差し替えるための環境変数。未設定なら plugin の references を読む。
export const DIR_ENV = 'LOOM_AUDIT_PRINCIPLES_DIR'

export const defaultDir = () => path.resolve(import.meta.dirname, '..', '..', '..', 'references', 'audit-principles')
export const principlesDir = (env = process.env) => (env[DIR_ENV] ? path.resolve(env[DIR_ENV]) : defaultDir())

// front matter は `---` で囲んだ `key: value` の行だけ。続き行・入れ子・列は持たない（索引の 1 行が崩れる）。
export function parseFrontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(String(text))
  if (!m) return { data: null, body: String(text), problems: ['先頭に --- で囲んだ front matter が無い'] }
  const problems = []
  const data = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (!kv) { problems.push(`key: value の形でない行: ${line.trim()}`); continue }
    if (Object.hasOwn(data, kv[1])) { problems.push(`キー ${kv[1]} が重複している`); continue }
    data[kv[1]] = kv[2].trim()
  }
  return { data, body: m[2].replace(/^\n+/, ''), problems }
}

// 1 ファイルの問題の一覧（空なら合格）。
export function principleProblems(name, text) {
  const p = []
  if (!PRINCIPLE_NAME.test(name)) p.push(`名前が ${PRINCIPLE_NAME} に合わない: ${name}`)
  const { data, body, problems } = parseFrontMatter(text)
  if (!data) return [...p, ...problems]
  p.push(...problems)
  for (const k of Object.keys(data)) if (!PRINCIPLE_KEYS.includes(k)) p.push(`未知のキー ${k}（使えるのは ${PRINCIPLE_KEYS.join('・')} だけ）`)
  if (typeof data.use_when !== 'string' || data.use_when === '') p.push('use_when が無いか空（いつ使うかを 1 行で書く）')
  else if ([...data.use_when].length > USE_WHEN_MAX) p.push(`use_when が ${USE_WHEN_MAX} 字を超える`)
  if (body.trim() === '') p.push('本文が空')
  else if ([...body].length > BODY_MAX) p.push(`本文が ${BODY_MAX} 字を超える`)
  return p
}

// ディレクトリの全原則。問題のあるファイルも problems つきで返し、索引と本文には出さない側で弾く。
export function loadPrinciples(dir = principlesDir()) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const name = f.replace(/\.md$/, '')
    const text = readFileSync(path.join(dir, f), 'utf8')
    const problems = principleProblems(name, text)
    const { data, body } = parseFrontMatter(text)
    return { name, use_when: data && typeof data.use_when === 'string' ? data.use_when : '', body: body.trim(), problems }
  })
}

// 索引（plan の query に渡す）。形の合う原則だけを、名前の順に { name, use_when } で並べる。
export const principleIndex = (list) => list.filter((x) => x.problems.length === 0).map((x) => ({ name: x.name, use_when: x.use_when }))

// 名前から本文を引く。形の合う原則だけが引ける。
export function principleBody(list, name) {
  if (typeof name !== 'string' || !PRINCIPLE_NAME.test(name)) return { ok: false, reason: `名前は ${PRINCIPLE_NAME} に合う原則の名前: ${name ?? '（無い）'}` }
  const x = list.find((y) => y.name === name)
  if (!x) return { ok: false, reason: `知らない原則: ${name}` }
  if (x.problems.length) return { ok: false, reason: `原則 ${name} のファイルに問題がある: ${x.problems.join(' / ')}` }
  return { ok: true, name, body: x.body }
}
