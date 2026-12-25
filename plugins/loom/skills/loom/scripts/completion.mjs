// 全体の完了判定（docs/design/loom-playbook.md「未解決事項と完了」の完了の境目と run の判定）。ファイルに触れない純関数。
// 全ての段が合格か外した後、要求から届く事項ごとに、解決の証拠・依る前提・証拠の版を照らし直す。
// - 未解決・保留・子待ちが残る、または R2（証拠の無い解決）・R5（親を早く解決にする）に当たる事項があれば完了にしない。
// - 全て直に確かめた証拠で解決し、依る前提に自律判断（judgment）があれば、完了だが条件付き。
// 形式モデル（Loom_Convergence.thy）との対応: Done ⇒ 未解決 0・解決 n（remaining が空で拒否が無い）、evsafe（解決の証拠の版が今の版）。

// 照らした記録が自律判断か未確認の前提（ledger の premise の id）だけなら、直に確かめた証拠でない（R2）。
const UNCHECKED_SOURCES = new Set(['judgment', 'unverified'])
// 照らした記録が指す follow-up が、検査が流れていないか判定できなかったことを言う区分（R2）。
const NOT_JUDGED = new Set(['undetermined', 'awaiting_repro'])

const arr = (x) => (Array.isArray(x) ? x : [])
export const itemIn = (t, id) => t.items.find((n) => n.id === id) || null
const openChildren = (t, n) => n.children.map((c) => c.id).filter((id) => itemIn(t, id)?.state !== 'resolved')

// audit の再現を待つ指摘を、同じ run・段・入り・周の verify の記録が扱ったか。扱った項の結果は verify の側の区分が言う。
export function reproHandled(followups, { stage, writer, data }, item) {
  if (writer !== 'audit' || item.class !== 'awaiting_repro') return false
  const v = followups.find((r) => r.writer === 'verify' && r.stage === stage && ['run', 'entry', 'round'].every((k) => r.data[k] === data[k]))
  return !!v && (arr(v.data.reproduced).includes(item.key) || arr(v.data.items).some((x) => x.key === item.key))
}

// この run に確かめる手段が無いことのある基準の種類。
const UNPROVABLE_KINDS = new Set(['numeric', 'none'])
const REJECTED = new Set(['not_reproduced', 'reopen_refused'])

// 完了で照らす goal の項目の集合。
export const goalItemsOf = (goal) => [...goal.goal.map((x) => ({ ...x, kind: 'goal' })), ...goal.criteria]

// goal の項目ごとの状態（references/design.md「完了の照合」の表）。record は段の手 4 の LLM の検査の記録（無ければ null）、
// followups は同じ段・入り・周・手 4 の follow-up の記録。detail は判定の理由か、照らせない理由。
export function goalItemStates(goal, record, followups) {
  const judged = record && record.data.goal
  const rows = new Map(judged && judged.version === goal.version ? judged.items.map((i) => [i.id, i]) : [])
  const missing = !judged ? 'LLM の検査の記録に goal の判定が無い' : judged.version !== goal.version ? `判定した goal の版 ${judged.version} が今の版 ${goal.version} と違う` : '判定の行が無い'
  const noted = followups.flatMap((rec) => arr(rec.data.items).map((item) => ({ rec, item })))
  const stateOf = (kind, row) => {
    if (!row) return ['undetermined', missing]
    const { verdict, confirm, findings } = row
    if (verdict === 'supported' && confirm === 'agree') return ['met', row.reason]
    if (verdict === 'gap' && confirm === 'agree') {
      const waiting = noted.filter(({ rec, item }) => findings.includes(item.key) && item.class === 'awaiting_repro' && !reproHandled(followups, rec, item))
      if (waiting.length) return ['undetermined', `再現を待つ指摘が残る（${waiting.map(({ item }) => item.key).join('・')}）`]
      if (findings.length && findings.every((k) => noted.some(({ item }) => item.key === k && REJECTED.has(item.class)))) return ['undetermined', `欠けの指摘が全て反証された（${findings.join('・')}）`]
      return ['unmet', row.reason]
    }
    if (UNPROVABLE_KINDS.has(kind) && (verdict === 'undecided' || confirm === 'unverifiable')) return ['unverified', row.reason]
    return ['undetermined', `判定 ${verdict}・確認 ${confirm ?? '無し'}: ${row.reason}`]
  }
  return goalItemsOf(goal).map(({ id, kind, text }) => {
    const [state, detail] = stateOf(kind, rows.get(id))
    return { id, kind, text, state, detail }
  })
}

// 事項・前提から needs を辿って届く前提（推移）。循環は ledger が拒むが、念のため訪れた id で止める。
function premisesOf(t, start) {
  const byId = new Map([...t.items, ...t.premises].map((n) => [n.id, n]))
  const seen = new Set()
  const out = []
  const stack = [...(start.needs || [])]
  while (stack.length) {
    const id = stack.pop()
    if (seen.has(id)) continue
    seen.add(id)
    const n = byId.get(id)
    if (!n) continue
    if (t.premises.includes(n)) out.push(n)
    stack.push(...(n.needs || []))
  }
  return out
}

// 未解決が残るときの分類。進められる事項か証拠待ちが残れば blocked、承認待ちと子待ちの親だけなら needs_input。
function remainingStop(t) {
  const left = t.remaining.map((id) => itemIn(t, id))
  const approval = left.filter((n) => n.state === 'held' && n.hold.waits === 'approval')
  const waiting = left.filter((n) => n.state === 'split' && openChildren(t, n).length)
  const rest = left.filter((n) => !approval.includes(n) && !waiting.includes(n))
  const line = (n) => (approval.includes(n)
    ? `${n.id} が承認待ちで保留`
    : waiting.includes(n)
      ? `${n.id} は分解済みで、子 ${openChildren(t, n).join(', ')} の解決を待つ`
      : n.state === 'held'
        ? `${n.id} が証拠待ちで保留: ${n.hold.action}（再開の条件: ${n.hold.resume}。揃ったら record-hand --release）`
        : n.state === 'split'
          ? `${n.id} は分解済みで子が全て解決した。親の証拠を record-hand --resolve で記録する`
          : `${n.id} が未解決${n.reopened ? `（${n.reopened.reason} で開き直した）` : ''}。証拠を record-hand --resolve で記録する`)
  return { rest, waiting, approval, line }
}

// 解決した事項 1 つの拒否の理由と、最後に出口の 1 行（拒否が無ければ空）。goalVersion は今の goal の版、notJudged は判定できなかった follow-up の鍵、
// resolvedAt は事項ごとの最後の resolve の行の seq（R5 の前後）。
function resolvedProblems(t, n, { goalVersion, notJudged, resolvedAt }) {
  const p = []
  const unchecked = new Set(t.premises.filter((pr) => UNCHECKED_SOURCES.has(pr.source)).map((pr) => pr.id))
  if (n.refs.length && n.refs.every((r) => unchecked.has(r))) {
    p.push(`${n.id} の解決は自律判断か未確認の前提（${n.refs.join(', ')}）だけを照らし、直に確かめた証拠が無い（R2）`)
  }
  const nj = n.refs.filter((r) => notJudged.has(r))
  if (nj.length) p.push(`${n.id} の解決が照らした検査 ${nj.join(', ')} は流れていないか判定できなかった（R2）`)
  if (goalVersion && n.versions && n.versions.goal && n.versions.goal !== goalVersion) {
    p.push(`${n.id} の証拠は goal の版 ${n.versions.goal} で確かめ、今の版 ${goalVersion} と違う（R2。古い版の証拠）`)
  }
  const premises = premisesOf(t, n)
  const unverified = premises.filter((pr) => pr.source === 'unverified')
  const stale = premises.filter((pr) => pr.source !== 'unverified' && pr.stale)
  for (const pr of unverified) p.push(`${n.id} が未確認の前提 ${pr.id}（${pr.text}）に依る（R2）`)
  for (const pr of stale) p.push(`${n.id} が失効した前提 ${pr.id} に依る（R2）`)
  const kids = openChildren(t, n)
  // 子が今は全て解決していても、親の解決が子の解決より前なら、親を早く解決にした（R5）。親を子の後に解決し直す。
  const early = n.children.map((c) => c.id).filter((id) => !kids.includes(id) && resolvedAt.has(id) && resolvedAt.has(n.id) && resolvedAt.get(id) > resolvedAt.get(n.id))
  if (kids.length || early.length) p.push(`${n.id} は子 ${[...kids, ...early].join(', ')} が解決する前に解決した（R5）`)
  if (!p.length) return p
  // 記録に在る未確認の前提は、新しい根拠なしに置き換えられない（R4）。
  p.push(unverified.length
    ? `${n.id} の解決は、この run の記録では直せない（未確認の前提を確かめた事実に置き換える口が無い）`
    : `${n.id} は${[
      ...(kids.length ? [`子 ${kids.join(', ')} を解決した後に`] : []),
      ...(stale.length ? [`前提 ${stale.map((pr) => pr.id).join(', ')} を同じ id の record-hand --judgment で確かめ直してから`] : []),
      '新しい証拠（前の解決で照らしていない観測か文）を今の版で record-hand --resolve に渡して解決し直す',
    ].join('、')}`)
  return p
}

// t は ledger の trackedOf の見え方（null は事項を記録していない）。返り値:
// - { stop: 'complete', conditional: [{ id, premises }] }（conditional が空なら無条件の完了）
// - { stop: 'blocked' | 'needs_input', ... }（decide の stop の形。reasons に事項ごとの理由と次の手）
export function judgeCompletion(t, { goalVersion = null, followups = [], rows = [] } = {}) {
  if (!t) return { stop: 'complete', conditional: [] }
  const notJudged = new Set(followups.flatMap((rec) => arr(rec.data.items)
    .filter((it) => (NOT_JUDGED.has(it.class) || it.cause === 'not_run') && !reproHandled(followups, rec, it))
    .map((it) => it.key)))
  const resolvedAt = new Map()
  for (const r of rows) if (r.kind === 'resolve') resolvedAt.set(r.subject, r.seq)
  const resolved = t.items.filter((n) => n.attached && n.state === 'resolved')
  const refused = resolved.flatMap((n) => resolvedProblems(t, n, { goalVersion, notJudged, resolvedAt }))

  if (t.remaining.length || refused.length) {
    const { rest, waiting, approval, line } = remainingStop(t)
    if (rest.length || refused.length) {
      return { stop: 'blocked', cause: 'insufficient_evidence', reasons: [...refused, ...[...rest, ...waiting, ...approval].map(line)] }
    }
    return {
      stop: 'needs_input', reasons: ['進められる事項が無く、承認待ちの保留が残る', ...waiting.map(line)],
      // 承認は本人だけが approve で返す。--hold の値は保留の行の seq で、見せた保留と違う保留への承認を拒む。
      questions: approval.map((n) => ({ id: n.id, kind: 'approval', hold: n.hold.seq, reason: '承認待ち', text: `${n.hold.action}（再開の条件: ${n.hold.resume}。本人が承認したときだけ approve --id ${n.id} --hold ${n.hold.seq}。承認しても操作は実行されない）` })),
    }
  }
  const conditional = resolved
    .map((n) => ({ id: n.id, premises: premisesOf(t, n).filter((pr) => pr.source === 'judgment').map((pr) => pr.id) }))
    .filter((c) => c.premises.length)
  return { stop: 'complete', conditional }
}
