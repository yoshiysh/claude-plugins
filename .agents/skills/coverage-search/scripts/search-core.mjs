// coverage-search の決定的な照合の正本。列挙・正規化・写しの hash・名前の照合・
// search の順位付け・詰め合わせはここに置き、AI の判断は対応の提案だけに残す。
// 状態の読み書きと lock は search-cli.mjs が持つ。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAP_FORMAT = 'coverage-search.map/2'
export const sha = (buf) => createHash('sha256').update(buf).digest('hex')
export const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// Workflow source の置き場は公開の前後で変わる: 未公開の間は呼ぶ core（metaUrl）の隣、
// 公開した後は plugin の workflows/（skills/<name>/scripts/ から 3 つ上）。先に見つかった方を返す。
// coverage-audit の ledger-core.mjs と同じ規則の写し（写しを保つ理由は search-cli.mjs の
// launcher の写しの注記と同じで、このスキルを独立した配布単位として保つため）。
export function workflowSource(file, metaUrl) {
  const candidates = [file, `../../../workflows/${file}`].map((p) => fileURLToPath(new URL(p, metaUrl)))
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error(`Workflow source ${file} が見つかりません: ${candidates.join(', ')}`)
  return found
}
export const WORKFLOW_SOURCE = workflowSource('coverage-search.js', import.meta.url)
// 1 回の呼び出しの起動数の上限の正は Workflow source の LIMITS で、CLI はここから導く
// （CLI の側に数値の写しを持たない。coverage-audit・coverage-build と同じ形）。
const LIMITS_LITERAL = readFileSync(WORKFLOW_SOURCE, 'utf8').match(/const LIMITS = (\{[^}]*\})/)
if (!LIMITS_LITERAL) throw new Error(`Workflow source ${WORKFLOW_SOURCE} に LIMITS が無い`)
export const WORKFLOW_LIMITS = new Function(`return (${LIMITS_LITERAL[1]})`)()
export const MAX_AGENTS_PER_CALL = WORKFLOW_LIMITS.maxAgents

// 照合キーは NFC → 前後の空白の除去 → 連続する空白の 1 つへの置換 →
// 英字の大文字から小文字への変換の順で作る。
export function normalizeTerm(s) {
  return String(s).normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
}

// 名前の前後がこの文字なら、名前はより大きいトークンの一部で、識別子として現れていない。
// '-' を含めるのは、points-expiry のようなハイフンでつながる名前を 1 つのトークンとして
// 扱うため（points は points-expiry の中でも pointsBalance の中でも識別子として現れていない）。
const isTokenChar = (ch) => ch !== undefined && /[A-Za-z0-9_$-]/.test(ch)

// 名前が内容に識別子として完全一致で現れる回数。前後がトークンの文字なら数えない。
export function countOccurrences(content, name) {
  if (!name) return 0
  let n = 0
  let i = 0
  for (;;) {
    const j = content.indexOf(name, i)
    if (j < 0) return n
    if (!isTokenChar(content[j - 1]) && !isTokenChar(content[j + name.length])) n++
    i = j + 1
  }
}

// パスに対する名前の照合は、名前が完全なパス要素（ディレクトリ名、拡張子つきの
// ファイル名そのもの、または拡張子を除いたファイル名）として現れることを要する。
export function pathElementMatch(relPath, name) {
  const parts = relPath.split('/')
  for (let i = 0; i < parts.length - 1; i++) if (parts[i] === name) return true
  const base = parts[parts.length - 1]
  if (base === name) return true
  const dot = base.lastIndexOf('.')
  return dot > 0 && base.slice(0, dot) === name
}

// 列挙は .git/ と node_modules/ の下と 0 バイトのファイルを除き、パスの辞書順。
// symlink は、ディレクトリを指すものは辿らない（循環を避けるため。その下のファイルは
// 列挙されない）。ファイルを指すものは辿り、リンクの path で列挙する。壊れた symlink
// など通常のファイルに解決しないものは捨てる。同じツリーでは毎回同じ結果になる。
const SKIP_DIRS = new Set(['.git', 'node_modules'])
export function enumerateTree(repo) {
  const rels = []
  const walk = (dir, rel) => {
    const ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), r)
      } else if (e.isFile() || e.isSymbolicLink()) {
        let st = null
        try { st = statSync(path.join(dir, e.name)) } catch { st = null }
        if (st && st.isFile() && st.size > 0) rels.push(r)
      }
    }
  }
  walk(repo, '')
  rels.sort(cmpStr)
  return rels.map((p) => {
    const buf = readFileSync(path.join(repo, p))
    return { path: p, hash: sha(buf), size: buf.length, content: buf.toString('utf8') }
  })
}

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/g

// 候補になる名前の一覧: パスの要素（区切り文字で割った断片も含む）と、内容に現れる
// 識別子。決定的に作り、辞書順に返す。対応付け役へ渡す候補文脈の材料。
export function extractNames(files) {
  const set = new Set()
  for (const f of files) {
    for (const el of f.path.split('/')) {
      set.add(el)
      for (const part of el.split(/[._-]+/)) if (part) set.add(part)
    }
    for (const m of f.content.matchAll(IDENT)) set.add(m[0])
  }
  return [...set].sort(cmpStr)
}

// 第 1 にパス要素の一致（パスの短い順、同点は辞書順）、
// 第 2 に内容の識別子の完全一致（出現回数の多い順、同数は辞書順）。limit 以下だけ返す。
export function rankCandidates(files, name, limit = 20) {
  const tier1 = []
  const tier2 = []
  for (const f of files) {
    if (pathElementMatch(f.path, name)) tier1.push({ path: f.path, tier: 1 })
    else {
      const n = countOccurrences(f.content, name)
      if (n > 0) tier2.push({ path: f.path, tier: 2, count: n })
    }
  }
  tier1.sort((a, b) => a.path.length - b.path.length || cmpStr(a.path, b.path))
  tier2.sort((a, b) => b.count - a.count || cmpStr(a.path, b.path))
  return [...tier1, ...tier2].slice(0, Math.max(0, limit))
}

// 裏取り役の判定に先立つ決定的な照合。対応の名前のいずれかが、
// search の候補の基準と同じ基準で、対応先ファイルのどれかに現れること。
export function nameAppearsIn(names, paths, byPath) {
  return names.some((name) => paths.some((p) => {
    const f = byPath.get(p)
    return f !== undefined && (pathElementMatch(p, name) || countOccurrences(f.content, name) > 0)
  }))
}

// 詰め合わせ。バイト数の和が線に収まる所まで、順序を保って詰める。
// 1 件が線を超えるときは、その 1 件だけで 1 つの詰め合わせにする。
export function packBundles(items, bytesOf, line) {
  const bundles = []
  let cur = []
  let curBytes = 0
  for (const it of items) {
    const b = bytesOf(it)
    if (cur.length && curBytes + b > line) { bundles.push(cur); cur = []; curBytes = 0 }
    cur.push(it)
    curBytes += b
  }
  if (cur.length) bundles.push(cur)
  return bundles
}

// 候補文脈の共通分のバイト数。全ファイルの一覧と全 names は、担当の用語によらず
// 全ての提案役が claim で受け取る。詰め合わせの見積もりでは、この共通分は用語ごとに
// 重ねて数えず、1 回だけ数えて線から差し引く（差し引いた残りに収まるのは用語そのもの
// の分だけ）。共通分だけで線を超えるときは、線から差し引いた残りが 0 以下になり、
// packBundles は用語 1 件ずつの詰め合わせにする。分けても役が受け取る共通分は
// 減らないので、用語 1 件が最小の単位になる。
export function commonContextBytes(filePaths, names) {
  return Buffer.byteLength(JSON.stringify({ files: filePaths, names }))
}

// 用語 1 件分のバイト数。共通分を差し引いた線に対して、用語ごとに数えるのは
// 用語そのものだけ。
export function termBytes(term) {
  return Buffer.byteLength(JSON.stringify({ term }))
}
