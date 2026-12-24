// put の純関数（node:fs を使わない）: 保存する文書の INDEX と、文書の隣に置く開いている TBD（.tbd.json）を導出する（旧 prd-spec の
// doc_check.mjs index の移植）。INDEX は本体の写しなので手で書くと drift する。導出だけにし、put が逐語で書く。
import { headingWalk, idRanges, itemSections } from './doc-checks.mjs'

export const REPO_DIRS = Object.freeze({ requirements: 'docs/requirements', specifications: 'docs/specifications' })
// repo の中の保存先（文書・TBD・INDEX）。キーは <kind>/<topic>。
export const repoDocOf = (key) => {
  const [kind, topic] = String(key).split('/')
  return `${REPO_DIRS[kind]}/${topic}.md`
}
export const repoCarryOf = (key) => repoDocOf(key).replace(/\.md$/, '.tbd.json')
export const repoIndexOf = (kind) => `${REPO_DIRS[kind]}/INDEX.md`
export const formalDirOf = (topic) => `tests/formal/${topic}`

const cellOf = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
function docSummary(d) {
  const { sections } = headingWalk(d.markdown, d.kind)
  const tail = [...idRanges(d.ids), `${d.ids.length} 件`].join('／')
  return sections.length ? `${sections.join('／')}（${tail}）` : tail
}

// indexTextsOf: docs は deriveDocs の結果。種類ごとの INDEX.md の本文（文書の無い種類は載せない）。
export function indexTextsOf(docs) {
  const pathOf = (d) => repoDocOf(d.key)
  const headings = (d) => {
    const out = {}
    for (const sec of itemSections(d.markdown, d.kind)) {
      if (sec.id && !(sec.id in out)) out[sec.id] = String(sec.lines[0] || '').replace(/^#+\s*/, '').replace(sec.id, '').trim()
    }
    return out
  }
  const specs = docs.filter((d) => d.kind === 'specifications')
  const links = specs.flatMap((s) => s.traceability.map((l) => ({ ...l, spec: s })))
  const out = {}
  for (const kind of ['requirements', 'specifications']) {
    const target = docs.filter((d) => d.kind === kind)
    if (!target.length) continue
    const label = kind === 'requirements' ? '要求' : '仕様項目'
    const lines = [`# ${REPO_DIRS[kind]} 目次`, '', 'この INDEX は draft が文書から導出したものである。本体を直したら導出し直す（手書きしない）。', '']
    lines.push('## 文書一覧', '', `| パス | 扱う関心事 | どういう${label}が書かれているか |`, '|---|---|---|')
    for (const d of target) lines.push(`| \`${pathOf(d)}\` | ${cellOf(headingWalk(d.markdown, d.kind).title ?? '（見出し 1 なし）')} | ${cellOf(docSummary(d))} |`)
    lines.push('', `## ${label}一覧`, '', '| ID | 見出し | 所在文書 |', '|---|---|---|')
    for (const d of target) {
      const hs = headings(d)
      for (const id of d.ids) lines.push(`| ${cellOf(id)} | ${cellOf(hs[id])} | \`${pathOf(d)}\` |`)
    }
    lines.push('')
    const seen = {}
    for (const d of target) for (const id of d.ids) seen[id] = (seen[id] || 0) + 1
    const dup = Object.values(seen).filter((n) => n > 1).length
    if (kind === 'requirements') {
      lines.push('## 関連する仕様文書', '', '| 要求文書 | 対応する仕様文書 |', '|---|---|')
      for (const d of target) {
        const own = new Set(d.ids)
        const related = [...new Set(links.filter((l) => own.has(l.requirement_id)).map((l) => `\`${pathOf(l.spec)}\``))]
        lines.push(`| \`${pathOf(d)}\` | ${related.join(' / ') || '（対応する仕様文書なし）'} |`)
      }
      lines.push('', '## 未解決（着手を止める未確定事項）', '')
      const blocking = target.flatMap((d) => d.tbd_items.filter((t) => t && t.id && t.blocking).map((t) => ({ ...t, doc: pathOf(d) })))
      if (!blocking.length) lines.push('着手を止める未確定事項は 0 件である。', '')
      else {
        lines.push('| ID | 内容 | 所在 |', '|---|---|---|')
        for (const t of blocking) lines.push(`| ${cellOf(t.id)} | ${cellOf(t.text)} | \`${t.doc}\` |`)
        lines.push('')
      }
      const realized = new Set(links.map((l) => l.requirement_id))
      const orphan = specs.length ? `${target.flatMap((d) => d.ids).filter((id) => !realized.has(id)).length} 件` : '仕様書が無いので数えていない'
      lines.push('## 検査結果', '', `- ID の重複: ${dup} 件`, `- 実現する仕様項目が無い要求: ${orphan}`, '')
    } else lines.push('## 検査結果', '', `- ID の重複: ${dup} 件`, '')
    out[kind] = lines.join('\n')
  }
  return out
}

// carriesOf: 固定でない文書ごとの開いている TBD。無ければ null（保存先の .tbd.json を消す。残すと閉じた TBD が次の run の未解決に戻る）。
// 固定の文書は保存しないので、保存先の写しをそのまま残す（ここに載せない）。
// 書式は旧 doc_check の ledgerText（鍵を再帰的に並べ、字下げ 1、末尾に改行）と同じにする（保存済みの .tbd.json と差分を出さない）。
const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v)
export const ledgerText = (value) => `${JSON.stringify(sortDeep(value), null, 1)}\n`
export const carriesOf = (docs) => docs.filter((d) => !d.fixed).map((d) => {
  const open = d.tbd_items.filter((t) => t && t.id)
  return { key: d.key, text: open.length ? ledgerText({ tbd: open }) : null }
})
// INDEX はディレクトリの全ての文書の目次（旧と同じ）。plan に無い文書は repo の現物と隣の .tbd.json から読む。
export const DIR_DOC = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/

// noProgressOf: 改稿の周（runs ≥ 2）で、検査の指摘（findings + blocking + lint）が前の周より減らなければ改善していない。
export const progressCount = (checks) => (checks.findings || 0) + (checks.blocking || 0) + (checks.lint || 0)
export const noProgressOf = (prev, checks, runs) => runs >= 2 && prev !== null && progressCount(checks) >= prev
