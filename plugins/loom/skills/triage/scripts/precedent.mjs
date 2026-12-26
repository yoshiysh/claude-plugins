// 先例の入口（旧 precedent.py の list の Node 版）。利用者が渡す過去の stateDir から、過去の run の決定（TRIAGE_DECISIONS）と
// 裁定（SETTLE_RESOLUTIONS）を ledger の読み出しで集める。どれを使うかは選ばない（ここで選ぶと、選んだ人の判断が根拠の無いまま先例の範囲を狭める）。
// 分割前の run の W（旧形式）は読まない。convert（旧形式の変換）は移さない（docs/guidelines/agent-work.md の移行コードを書かない規則）。
// 裁定は検証の状態（SETTLE_STATUS）を見ずに全部並べる。旧 precedent.py も verifications.json を絞らずに並べていた。
// answer を持つ裁定（ruling を問わない。裁定に出どころが残らないので、自律判断の答えも含む）と answered_by の裁定だけ source を input にし、それ以外は source を付けない
// （intake は source が input の行だけを先例に使う。triage の agents/intake.md）。
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'

// 裁定の行。topic は論点（問いの見出しか about の指す先）、value は裁定の値（自由記述の回答を当てはめた裁定も、回答の文でなくこの値）か回答（どちらも無ければ空）。about の鍵の一覧と pair の並べ替えは settle の topicOf（settle-core.mjs）の写し
// （settle の scripts は import しない: INV-1。鍵の一覧は ledger の contracts.mjs の about スキーマにもあり、変えるときは 3 箇所を揃える）。
const ABOUT = ['open', 'element', 'decision', 'pair', 'finding']
function resolutionRow(dir, r) {
  const key = ABOUT.find((k) => r.about && r.about[k] !== undefined)
  const topic = r.question ? r.question.header : key ? `${key}:${Array.isArray(r.about[key]) ? [...r.about[key]].sort().join('+') : r.about[key]}` : ''
  const row = { from: dir, id: r.id, kind: 'resolution', topic, value: r.value ?? r.answer ?? '' }
  if (r.answer !== undefined || r.ruling === 'answered_by') row.source = 'input'
  return row
}

// dirs: 過去の stateDir。opts.self: 今回の stateDir（先例にしない。path.resolve で比べる）。返す rows は stateDir の文字列の昇順→契約の中の順の全件
// （入力の順に依らない。決定の source を残す: 検証の無い default の決定を先例として引かせないため）、skipped はどの契約も持たなかった stateDir。
export function collectPrecedent(dirs, { self } = {}) {
  const selfAbs = self ? path.resolve(self) : null
  const rows = []
  const skipped = []
  for (const dir of [...new Set(dirs)].sort()) {
    if (selfAbs && path.resolve(dir) === selfAbs) continue
    const decisions = readContract(dir, KIND.TRIAGE_DECISIONS)
    const settled = readContract(dir, KIND.SETTLE_RESOLUTIONS)
    if (!decisions && !settled) {
      skipped.push(dir)
      continue
    }
    for (const x of decisions ? decisions.decisions : []) rows.push({ from: dir, id: x.id, kind: 'decision', topic: x.topic, value: x.value, source: x.source })
    for (const r of settled ? settled.resolutions : []) rows.push(resolutionRow(dir, r))
  }
  return { rows, skipped }
}
