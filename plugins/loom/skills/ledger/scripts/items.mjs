// 未解決事項の関係（references/api.md「未解決事項の行」）: run の記録の行（類 item）の中身の照合と、行を順に当てて今の関係を導く純関数。
// ファイルに触れない。書くのは runlog.mjs の追記だけで、当てられない行（循環・根拠の無い開き直し）は排他の中で拒まれて残らない。
import path from 'node:path'
import { canon, isStr, norm } from './canon.mjs'
import { causeError } from './store.mjs'

export const ITEM_KINDS = Object.freeze(['item', 'premise', 'split', 'resolve', 'reopen', 'hold', 'release'])
const SOURCES = ['decision', 'fact', 'judgment', 'unverified']
const REASONS = ['evidence', 'version', 'correction']
// 保留が待つもの: 承認（明示の承認が要る外部操作）か証拠。
const WAITS = ['approval', 'evidence']
const EVIDENCE_KINDS = ['quote', 'observation']
const EVIDENCE_VERSIONS = ['basis', 'check']
const RESULT_VERSIONS = ['basis', 'target', 'check']

const invalid = (message) => causeError('run_row_invalid', message)
// 履歴に照らした拒否。rule は docs/design/loom-playbook.md の「拒む規則」か「遷移」の番号。
const refuse = (rule, message) => causeError('run_item_refused', `${message}（${rule}）`, { rule })
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

// ---------------- 行の中身の形 ----------------

function needText(v, what) {
  if (!isStr(v)) throw invalid(`${what} が空でない文字列でない`)
  return v
}
function fieldsOf(v, allowed, what) {
  if (!isObj(v)) throw invalid(`${what} が object でない`)
  const extra = Object.keys(v).filter((k) => v[k] !== undefined && !allowed.includes(k))
  if (extra.length) throw invalid(`${what} に知らない欄: ${extra.join(', ')}`)
  return v
}
function idsOf(v, what) {
  if (v === undefined) return []
  if (!Array.isArray(v) || !v.every(isStr) || new Set(v).size !== v.length) throw invalid(`${what} が重ならない id の配列でない`)
  return [...v]
}
const caseOf = (v, what) => (v === undefined || v === null ? null : needText(v, what))
function evidenceOf(v, what) {
  if (v === undefined) return []
  if (!Array.isArray(v)) throw invalid(`${what} が配列でない`)
  return v.map((e, i) => {
    fieldsOf(e, ['kind', 'at', 'text'], `${what}[${i}]`)
    if (!EVIDENCE_KINDS.includes(e.kind)) throw invalid(`${what}[${i}].kind は ${EVIDENCE_KINDS.join('・')} のどれか: ${e.kind}`)
    return { kind: e.kind, at: needText(e.at, `${what}[${i}].at`), text: needText(e.text, `${what}[${i}].text`) }
  })
}
function needVersions(row, keys) {
  const lack = keys.filter((k) => !isStr(row.versions[k]))
  if (lack.length) throw invalid(`${row.kind} の行の versions に ${lack.join('・')} の版が無い（証拠は確かめたときの版と組で残す）`)
}
function reasonOf(v) {
  if (!REASONS.includes(v)) throw invalid(`reason は ${REASONS.join('・')} のどれか: ${v}`)
  return v
}
const needRefs = (row, what) => { if (!row.refs.some(isStr)) throw invalid(`${row.kind} の行の refs に${what}が無い`) }

const SHAPES = {
  item: (d) => {
    fieldsOf(d, ['requirement', 'quote', 'case', 'needs'], 'item')
    if (d.requirement === undefined) {
      if (d.quote !== undefined || d.case !== undefined || d.needs === undefined) throw invalid('要求の無い item の行は needs だけを持つ（新しい子は split で足す）')
      return { needs: idsOf(d.needs, 'item.needs') }
    }
    return { requirement: needText(d.requirement, 'item.requirement'), quote: needText(d.quote, 'item.quote'), case: caseOf(d.case, 'item.case'), needs: idsOf(d.needs, 'item.needs') }
  },
  premise: (d, row) => {
    fieldsOf(d, ['source', 'text', 'needs', 'evidence', 'reason'], 'item')
    if (!SOURCES.includes(d.source)) throw invalid(`前提の source は ${SOURCES.join('・')} のどれか: ${d.source}`)
    needRefs(row, '前提の出典')
    const evidence = evidenceOf(d.evidence, 'item.evidence')
    if (d.source === 'fact' && !evidence.length) throw invalid('確かめた事実（fact）の前提に evidence が無い（未確認なら unverified にする）')
    if (evidence.length) needVersions(row, EVIDENCE_VERSIONS)
    return {
      source: d.source, text: needText(d.text, 'item.text'), needs: idsOf(d.needs, 'item.needs'), evidence,
      ...(d.reason === undefined ? {} : { reason: reasonOf(d.reason) }),
    }
  },
  split: (d) => {
    fieldsOf(d, ['children'], 'item')
    if (!Array.isArray(d.children) || !d.children.length) throw invalid('item.children が空でない配列でない')
    const children = d.children.map((c, i) => {
      fieldsOf(c, ['id', 'quote', 'case'], `item.children[${i}]`)
      return { id: needText(c.id, `item.children[${i}].id`), quote: needText(c.quote, `item.children[${i}].quote`), case: caseOf(c.case, `item.children[${i}].case`) }
    })
    idsOf(children.map((c) => c.id), 'item.children の id')
    return { children }
  },
  resolve: (d, row) => {
    fieldsOf(d, ['evidence'], 'item')
    const evidence = evidenceOf(d.evidence, 'item.evidence')
    if (!evidence.length) throw invalid('resolve の行に evidence が無い（証拠の無い解決は残さない）')
    needVersions(row, RESULT_VERSIONS)
    return { evidence }
  },
  reopen: (d, row) => {
    fieldsOf(d, ['reason', 'evidence'], 'item')
    const reason = reasonOf(d.reason)
    const evidence = evidenceOf(d.evidence, 'item.evidence')
    if (reason === 'correction') needRefs(row, '利用者の訂正の記録')
    else needVersions(row, RESULT_VERSIONS)
    if (evidence.length) needVersions(row, EVIDENCE_VERSIONS)
    return { reason, evidence }
  },
  hold: (d) => {
    fieldsOf(d, ['waits', 'action', 'resume'], 'item')
    if (!WAITS.includes(d.waits)) throw invalid(`hold の waits は ${WAITS.join('・')} のどれか: ${d.waits}`)
    return { waits: d.waits, action: needText(d.action, 'item.action'), resume: needText(d.resume, 'item.resume') }
  },
  release: (d, row) => {
    fieldsOf(d, ['arrived'], 'item')
    needRefs(row, '揃ったものの記録')
    return { arrived: needText(d.arrived, 'item.arrived') }
  },
}
// 呼び手の行の item 欄を照らして揃える（履歴に依らない照合）。
export const itemShape = (row, data) => SHAPES[row.kind](data, row)

// ---------------- 当てる ----------------

const emptyBoard = () => ({ nodes: new Map(), rows: new Map() })
const isPremise = (n) => n.type === 'premise'
const outOf = (n) => [...n.needs, ...(n.children || []).map((c) => c.id)]

function nodeOf(board, id, type) {
  const n = board.nodes.get(id)
  if (!n) throw invalid(`記録に無い id: ${id}`)
  if (type && n.type !== type) throw invalid(`${id} は${isPremise(n) ? '前提' : '事項'}で、この行の対象でない`)
  return n
}
const newItem = (id, seq) => ({ id, type: 'item', state: 'open', requirement: null, needs: [], children: [], evidence: [], versions: null, refs: [], reopened: null, hold: null, seen: [], cited: [], seq })

function reaches(board, from, to) {
  const seen = new Set()
  const stack = [from]
  while (stack.length) {
    const id = stack.pop()
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...outOf(board.nodes.get(id)))
  }
  return false
}
// R1: 足した辺は全て n から出るので、循環があれば n を通る。
function checkCycle(board, n) {
  const back = outOf(n).find((id) => reaches(board, id, n.id))
  if (back !== undefined) throw refuse('R1', `${n.id} から ${back} への辺で、親子と「依る」の辺が循環する`)
}
const scopeKey = (s) => canon([norm(s.quote), s.case === null ? null : norm(s.case)])
// R1: 祖先と同じ範囲（同じ文の同じ場合）を受け持つ子は、分けても問いが小さくならない。
function checkScopes(board) {
  const items = [...board.nodes.values()].filter((n) => !isPremise(n))
  const parentsOf = (id) => items.filter((p) => p.children.some((c) => c.id === id))
  const scopesOf = (n) => [...(n.requirement ? [n.requirement] : []), ...parentsOf(n.id).map((p) => p.children.find((c) => c.id === n.id))].map(scopeKey)
  for (const p of items) {
    if (!p.children.length) continue
    const above = new Set()
    const stack = [p]
    const seen = new Set()
    while (stack.length) {
      const a = stack.pop()
      if (seen.has(a.id)) continue
      seen.add(a.id)
      for (const k of scopesOf(a)) above.add(k)
      stack.push(...parentsOf(a.id))
    }
    const same = p.children.find((c) => above.has(scopeKey(c)))
    if (same) throw refuse('R1', `${p.id} の子 ${same.id} が、祖先と同じ範囲（同じ文の同じ場合）を受け持つ`)
  }
}

// R4: 比べるのは照らす先の文・場合・観測で、指摘の id（refs）は比べない。前の引用の一部だけを引き直しても新しい証拠にしない。
const seenKeys = (row) => row.item.evidence.map((e) => ({ basis: row.versions.basis, check: row.versions.check, kind: e.kind, at: e.kind === 'quote' ? path.posix.normalize(e.at) : norm(e.at), text: norm(e.text) }))
const covers = (old, e) => ['basis', 'check', 'kind', 'at'].every((k) => old[k] === e[k]) && (e.kind === 'quote' ? old.text.includes(e.text) : old.text === e.text)
const hasNewEvidence = (n, row) => seenKeys(row).some((e) => !n.seen.some((old) => covers(old, e)))
// 版を持たない行からの変化は言えない。null との違いを変化に数えると、版を渡すだけで開き直せる。
const comparableVersions = (n, row) => RESULT_VERSIONS.filter((k) => isStr(n.versions[k]) && isStr(row.versions[k]))
const versionChanged = (n, row) => comparableVersions(n, row).some((k) => n.versions[k] !== row.versions[k])
function needGround(n, row) {
  const { reason } = row.item
  if (reason === 'evidence' && !hasNewEvidence(n, row)) {
    throw refuse('R4', `${n.id} の開き直しに、同じ版で照らしていない文も新しい観測も無い`)
  }
  if (reason === 'version') {
    if (!comparableVersions(n, row).length) throw refuse('R4', `${n.id} の開き直しに、前の行と比べられる版が無い（${RESULT_VERSIONS.join('・')} のどれも、両方の行には無い）`)
    if (!versionChanged(n, row)) throw refuse('R4', `${n.id} の開き直しに、記録した版からの変化が無い`)
  }
  if (reason === 'correction' && !row.refs.some((x) => isStr(x) && !n.cited.includes(x))) {
    throw refuse('R4', `${n.id} の開き直しに、まだ使っていない訂正の記録（refs）が無い`)
  }
}
// 次の開き直しと比べるために、この行で照らしたものを残す（使った refs は、証拠を持たない種類の行も含めて applyItem が残す）。
const remember = (n, row) => { n.seen.push(...seenKeys(row)) }

// T9: 変わったものに依る先だけを推移的に失効させる。依る前提・事項が変われば未解決に戻し、子が変わっただけの親は分解を残して解決だけを外す。
function invalidate(board, origin, seq) {
  const done = new Set([origin])
  const queue = [origin]
  while (queue.length) {
    const id = queue.shift()
    for (const n of board.nodes.values()) {
      const byNeed = n.needs.includes(id)
      if (!byNeed && !(n.children || []).some((c) => c.id === id)) continue
      if (isPremise(n)) {
        if (!n.stale) Object.assign(n, { stale: true, seq })
      } else if (n.state === 'resolved' || (byNeed && n.state === 'split')) {
        Object.assign(n, { state: byNeed ? 'open' : 'split', reopened: { seq, reason: 'dependency', from: origin }, seq })
      }
      if (!done.has(n.id)) { done.add(n.id); queue.push(n.id) }
    }
  }
}

const REOPENABLE = ['resolved', 'split']
const needState = (n, states, kind) => { if (!states.includes(n.state)) throw refuse('T', `${n.state} の事項 ${n.id} に ${kind} はできない（${states.join('・')} のときだけ）`) }
const setNeeds = (board, n, needs) => {
  for (const id of needs) nodeOf(board, id)
  n.needs = needs
  checkCycle(board, n)
}
const APPLY = {
  item(board, row) {
    const d = row.item
    if (d.requirement === undefined) {
      const n = nodeOf(board, row.subject, 'item')
      needState(n, ['open'], 'item')
      setNeeds(board, n, d.needs)
      n.seq = row.seq
      return
    }
    if (board.nodes.has(row.subject)) throw refuse('T', `${row.subject} は既に在る（要求・引用・場合は変えない）`)
    const n = { ...newItem(row.subject, row.seq), requirement: { id: d.requirement, quote: d.quote, case: d.case } }
    board.nodes.set(n.id, n)
    setNeeds(board, n, d.needs)
  },
  premise(board, row) {
    const d = row.item
    let n = board.nodes.get(row.subject)
    if (n) {
      nodeOf(board, row.subject, 'premise')
      // 依る先の変化で失効した前提の確かめ直しは、その変化が根拠になる。
      if (!n.stale) {
        if (d.reason === undefined) throw refuse('R4', `既に在る前提 ${n.id} を根拠（reason）なしに変えようとした`)
        needGround(n, row)
      }
      invalidate(board, n.id, row.seq)
    } else {
      if (d.reason !== undefined) throw invalid(`初めて記録する前提 ${row.subject} に reason は渡さない`)
      n = { id: row.subject, type: 'premise', needs: [], seen: [], cited: [] }
      board.nodes.set(n.id, n)
    }
    Object.assign(n, { source: d.source, text: d.text, evidence: d.evidence, versions: row.versions, refs: row.refs, stale: false, seq: row.seq })
    remember(n, row)
    setNeeds(board, n, d.needs)
  },
  split(board, row) {
    const n = nodeOf(board, row.subject, 'item')
    needState(n, ['open'], 'split')
    for (const c of row.item.children) {
      if (board.nodes.has(c.id)) nodeOf(board, c.id, 'item')
      else board.nodes.set(c.id, newItem(c.id, row.seq))
    }
    Object.assign(n, { state: 'split', children: row.item.children, versions: row.versions, refs: row.refs, seq: row.seq })
    checkCycle(board, n)
    checkScopes(board)
  },
  resolve(board, row) {
    const n = nodeOf(board, row.subject, 'item')
    needState(n, ['open', 'split'], 'resolve')
    Object.assign(n, { state: 'resolved', evidence: row.item.evidence, versions: row.versions, refs: row.refs, seq: row.seq })
    remember(n, row)
  },
  reopen(board, row) {
    const n = nodeOf(board, row.subject, 'item')
    needState(n, REOPENABLE, 'reopen')
    needGround(n, row)
    remember(n, row)
    Object.assign(n, { state: 'open', reopened: { seq: row.seq, reason: row.item.reason, from: n.id }, seq: row.seq })
    invalidate(board, n.id, row.seq)
  },
  // T7: 未解決の事項を、待つもの（承認か証拠）と再開の条件を持って保留にする。保留の間も依る先の失効は受けない（解決していないため）。
  hold(board, row) {
    const n = nodeOf(board, row.subject, 'item')
    needState(n, ['open'], 'hold')
    Object.assign(n, { state: 'held', hold: { ...row.item, seq: row.seq }, seq: row.seq })
  },
  // T8: 待っていたものが揃ったら未解決に戻す。
  release(board, row) {
    const n = nodeOf(board, row.subject, 'item')
    needState(n, ['held'], 'release')
    Object.assign(n, { state: 'open', hold: null, seq: row.seq })
  },
}
// 行を 1 つ当て、対象の当てた後の状態（前提は出どころの種類）を返す。
export function applyItem(board, row) {
  APPLY[row.kind](board, row)
  board.rows.set(row.seq, row)
  const n = board.nodes.get(row.subject)
  n.cited.push(...row.refs)
  return isPremise(n) ? n.source : n.state
}
// 保存した行を順に当て、当てた後の状態を照らす。行の欄と item の形は、呼ぶ前に runlog.mjs の checkItemRows が照らす。
export function replayItems(rows) {
  const board = emptyBoard()
  for (const r of rows) {
    if (!ITEM_KINDS.includes(r.kind)) continue
    const state = applyItem(board, r)
    if (state !== r.state) throw invalid(`${r.kind} の行の state が当てた後の状態でない（seq ${r.seq}）: ${r.state}（当てると ${state}）`)
  }
  return board
}
// 再送: 同じ中身の行が、対象の今の状態を決めた行であるとき（要求からの登録は、在ればいつでも）。間に開き直しや失効があれば別の遷移になる。
const contentOf = (r) => canon(['attempt', 'kind', 'stage', 'round', 'subject', 'versions', 'refs', 'item'].map((k) => r[k]))
export function resentItem(board, row) {
  const n = board.nodes.get(row.subject)
  if (!n) return null
  const want = contentOf(row)
  const registers = row.kind === 'item' && row.item.requirement !== undefined
  const same = registers ? [...board.rows.values()].find((r) => contentOf(r) === want) : board.rows.get(n.seq)
  return same && contentOf(same) === want ? same.seq : null
}

// 記録の行から、事項 id を証拠 evidence・版 versions で開き直す根拠を答える関数を作る。行は書かない。needGround と同じ判定を使い、
// 新しい証拠があれば 'evidence'、無くても版の変化があれば 'version'、どちらも無ければ null。開き直せる状態でない事項は、reopen の行と同じく拒む。
export function reopenGroundOf(rows) {
  const board = replayItems(rows)
  return (id, { evidence, versions }) => {
    const n = nodeOf(board, id, 'item')
    needState(n, REOPENABLE, 'reopen')
    const row = { versions, item: { evidence } }
    if (hasNewEvidence(n, row)) return 'evidence'
    return versionChanged(n, row) ? 'version' : null
  }
}

// 今の関係の見え方。item の行が 1 つも無い記録は null（残件が無いのでなく、記録していない）。
export function trackedOf(rows) {
  const board = replayItems(rows)
  if (!board.nodes.size) return null
  const all = [...board.nodes.values()]
  const items = all.filter((n) => !isPremise(n))
  const attached = new Set()
  const stack = items.filter((n) => n.requirement).map((n) => n.id)
  while (stack.length) {
    const id = stack.pop()
    if (attached.has(id)) continue
    attached.add(id)
    stack.push(...board.nodes.get(id).children.map((c) => c.id))
  }
  return {
    items: items.map(({ id, state, requirement, children, needs, evidence, versions, refs, reopened, hold }) => ({
      id, state, requirement, attached: attached.has(id), parents: items.filter((p) => p.children.some((c) => c.id === id)).map((p) => p.id), children, needs,
      // 失効した証拠を今の証拠に見せない（元の行は rows に残る）。
      ...(state === 'resolved' ? { evidence, versions, refs } : { evidence: [], versions: null, refs: [] }), reopened, hold,
    })),
    premises: all.filter(isPremise).map(({ id, source, text, needs, evidence, versions, refs, stale }) => ({ id, source, text, needs, evidence, versions, refs, stale })),
    remaining: items.filter((n) => attached.has(n.id) && n.state !== 'resolved').map((n) => n.id),
  }
}
