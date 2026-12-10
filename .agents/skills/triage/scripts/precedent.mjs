// 先例の入口（旧 precedent.py の list の Node 版）。利用者が渡す過去の stateDir から、過去の run の決定（TRIAGE_DECISIONS）を
// ledger の読み出しで集める。どれを使うかは選ばない（ここで選ぶと、選んだ人の判断が根拠の無いまま先例の範囲を狭める）。
// 分割前の run の W（旧形式）は読まない。convert（旧形式の変換）は移さない（docs/guidelines/agent-work.md の移行コードを書かない規則）。
// 過去の run の裁定（SETTLE_RESOLUTIONS）の読み出しは、種類を登録する settle の段（S6）で足す（rows の kind は 'resolution' を受けられる形にしてある）。
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'

// dirs: 過去の stateDir。opts.self: 今回の stateDir（先例にしない。path.resolve で比べる）。返す rows は stateDir の文字列の昇順→契約の中の順の全件
// （入力の順に依らない。決定の source を残す: 検証の無い default の決定を先例として引かせないため）、skipped はどの契約も持たなかった stateDir。
export function collectPrecedent(dirs, { self } = {}) {
  const selfAbs = self ? path.resolve(self) : null
  const rows = []
  const skipped = []
  for (const dir of [...new Set(dirs)].sort()) {
    if (selfAbs && path.resolve(dir) === selfAbs) continue
    const decisions = readContract(dir, KIND.TRIAGE_DECISIONS)
    if (!decisions) {
      skipped.push(dir)
      continue
    }
    for (const x of decisions.decisions) rows.push({ from: dir, id: x.id, kind: 'decision', topic: x.topic, value: x.value, source: x.source })
  }
  return { rows, skipped }
}
