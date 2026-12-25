// loom が組む行動項目の静的な表と、欄を埋める関数（loom-core の status と loom-report の報告が同じ表から出す。ファイル I/O を持たない）。

export const NONE = '推奨なし'
export const UNKNOWN = '不明'

// loom が組む行動項目の静的な表。項の種類ごと。recommendation を null にした項は「推奨なし（理由）」にする。
export const ACTION_ADVICE = Object.freeze({
  limit: {
    kind: 'limit',
    ask: '起動数の上限に達した。上限を上げて続けるか、ここで打ち切るか',
    recommendation: null, why_none: '予算を足す判断で、残りの作業量は loom の status から見積もれない',
    impact: '上限を上げて CLI next に戻ると続きから進む。打ち切るとここまでの成果と未完了を報告して終える',
    risk: '上げた分だけ起動数と費用が増える',
    answer_with: 'CLI config --state <stateDir> --max-agents-total <N>（子スキルが止まっていれば子の config も）',
  },
  approval: {
    kind: 'approval',
    ask: '保留した外部操作を承認するか',
    recommendation: null, why_none: '外部操作をしてよいかは利用者にしか決められない',
    impact: '承認しても操作は実行されず、事項が未解決に戻るだけ。承認しないなら何も流さず、保留のまま残る',
    risk: '承認の後に行う外部操作は、取り消せないことがある',
    answer_with: 'CLI approve --state <stateDir> --id <id> --hold <seq>',
  },
  // 子スキルの問い。推奨・根拠・リスクは問いを出した役かスキルが書き（ledger の「問いの推奨」）、ここは持たない（ask・impact・answer_with だけ）。
  child: {
    kind: 'child',
    ask: '止まった子スキルの問いに答える',
    impact: '答えは止まった子スキルの台帳に入り、CLI next で続きから進む',
    answer_with: '止まったスキルの CLI の answer / dismiss',
  },
  failed: {
    kind: 'failed',
    ask: '終わる返しで run が終了した。同じ黒板で続けるか、goal を直して新しい黒板でやり直すか',
    recommendation: null, why_none: '残る指摘を受け入れて同じ黒板で続けるか、goal を直すかは利用者の判断',
    impact: '同じ黒板で続けると新しい run（todo-<n+1>.json）が始まる。goal を直す場合は新しい stateDir でやり直す',
    risk: '根本原因を残したまま続けると下流の段で同じ欠陥が再発する',
    answer_with: '同じ黒板で続けるなら CLI expand-todo --state <stateDir> [--playbook <id>]、やり直すなら新しい stateDir で CLI init',
  },
})

export const filled = (kind, p) => {
  const a = ACTION_ADVICE[kind]
  const recommendation = p.recommendation !== undefined ? p.recommendation : a.recommendation
  const has = typeof recommendation === 'string' && recommendation.length > 0
  return {
    id: p.id,
    kind,
    blocking: true,
    ask: p.ask || a.ask,
    recommendation: has ? recommendation : `${NONE}（${p.why_none !== undefined ? p.why_none : a.why_none || UNKNOWN}）`,
    has_recommendation: has,
    impact: p.impact || a.impact,
    evidence: p.evidence,
    risk: p.risk || a.risk,
    answer_with: p.answer_with || a.answer_with,
  }
}

export const LOOM_STATUS_PATH = 'out/loom/status.json'
// 承認待ちの保留（完了の判定が返す問い）から報告の項を作る。
export function approvalAction(q) {
  const a = ACTION_ADVICE.approval
  return filled('approval', {
    id: q.id, ask: `${a.ask}: ${q.text}`, evidence: `run の記録の保留の行（事項 ${q.id}、seq ${q.hold}）`,
    answer_with: a.answer_with.replace('<seq>', () => q.hold).replace('<id>', () => q.id),
  })
}
// status の questions の 1 項。報告の項から推奨の 4 欄を取り出す。
const questionOf = (f, text) => ({ id: f.id, text, recommendation: f.recommendation, has_recommendation: f.has_recommendation, evidence: f.evidence, risk: f.risk })
// 承認待ちの問いは台帳に持たないので、停止の報告の項から作る。
export const approvalQuestions = (report) => report.actions.filter((a) => a.kind === 'approval').map((a) => questionOf(a, a.ask))
